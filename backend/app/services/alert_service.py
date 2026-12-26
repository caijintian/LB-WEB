"""Automated monitoring alert rule evaluator, auto-resolution tracker, and Webhook dispatcher."""

from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from ..models import (
    AlertEvent,
    AlertRule,
    BackendServer,
    LBCluster,
    LBNode,
    ListenerRoute,
    NotifyChannel,
    PortMetricSample,
    SSLCertificate,
    UpstreamPool,
)
from .crypto_service import crypto_service
from .notify_service import send_webhook_sync

ALERT_METRIC_LABELS: Dict[str, str] = {
    "node_offline": "节点离线或服务异常数量",
    "backend_unhealthy": "异常后端服务器数",
    "config_drift": "配置漂移节点数",
    "cpu_pct": "节点 CPU 使用率 (%)",
    "mem_pct": "节点内存使用率 (%)",
    "conntrack_pct": "Conntrack 占用率 (%)",
    "fd_pct": "进程文件句柄占用率 (%)",
    "err_5xx": "单周期 5xx 响应数",
    "rtime_ms": "后端真实响应耗时 (ms)",
    "cert_expire_days": "SSL 证书剩余天数",
}


def _compare(val: float, op: str, threshold: float) -> bool:
    if op == ">=":
        return val >= threshold
    if op == ">":
        return val > threshold
    if op == "<=":
        return val <= threshold
    if op == "<":
        return val < threshold
    if op == "==":
        return abs(val - threshold) < 1e-6
    return False


def _notify_matching_channels(db: Session, metric_key: str, title: str, body: str) -> bool:
    channels = db.query(NotifyChannel).filter(NotifyChannel.enabled.is_(True)).all()
    if not channels:
        return False
    sent = False
    for ch in channels:
        if metric_key == "config_drift" and not ch.on_drift:
            continue
        url = crypto_service.decrypt(ch.webhook_url_enc)
        if not url:
            continue
        ok, _ = send_webhook_sync(ch.channel_type, url, title, body)
        if ok:
            sent = True
    return sent


def evaluate_alert_rules(db: Session) -> List[AlertEvent]:
    """Evaluate all enabled AlertRule definitions against live DB telemetry, enforce per-cluster cooldown, auto-resolve cleared alerts, and dispatch webhooks."""
    rules = db.query(AlertRule).filter(AlertRule.enabled.is_(True)).all()
    if not rules:
        return []

    now = datetime.now(timezone.utc)
    clusters = {c.id: c for c in db.query(LBCluster).all()}
    all_nodes = db.query(LBNode).all()
    all_pools = db.query(UpstreamPool).all()
    pool_cluster_map = {p.id: p.cluster_id for p in all_pools}
    all_servers = db.query(BackendServer).all()
    all_certs = db.query(SSLCertificate).all()
    all_listeners = db.query(ListenerRoute).all()

    certs_by_cluster: Dict[int, Set[int]] = {}
    for lr in all_listeners:
        if lr.certificate_id:
            certs_by_cluster.setdefault(lr.cluster_id, set()).add(int(lr.certificate_id))

    recent_cutoff = now - timedelta(minutes=2)
    recent_samples = (
        db.query(PortMetricSample)
        .filter(PortMetricSample.sampled_at >= recent_cutoff)
        .order_by(PortMetricSample.sampled_at.desc())
        .all()
    )
    latest_sample_by_lr: Dict[int, PortMetricSample] = {}
    for sp in recent_samples:
        if sp.listener_id and sp.listener_id not in latest_sample_by_lr:
            latest_sample_by_lr[sp.listener_id] = sp

    triggered: List[AlertEvent] = []
    dirty = False

    for rule in rules:
        cooldown_delta = timedelta(minutes=max(1, int(rule.cooldown_minutes or 10)))

        scoped_nodes = [
            n for n in all_nodes if rule.cluster_id is None or n.cluster_id == rule.cluster_id
        ]
        scoped_servers = [
            s
            for s in all_servers
            if rule.cluster_id is None or pool_cluster_map.get(s.pool_id) == rule.cluster_id
        ]
        scoped_samples = [
            sp
            for sp in latest_sample_by_lr.values()
            if rule.cluster_id is None or sp.cluster_id == rule.cluster_id
        ]

        # Group hits by cluster_id (or None for global certs) so per-cluster cooldown & reporting stay independent
        hits_by_cluster: Dict[Optional[int], List[Tuple[str, str, float, str]]] = {}
        mk = rule.metric_key
        is_gt_op = rule.operator in (">", ">=")

        if mk == "node_offline":
            by_cl: Dict[int, List[LBNode]] = {}
            for n in scoped_nodes:
                by_cl.setdefault(n.cluster_id, []).append(n)
            for cid, cl_nodes in by_cl.items():
                off_nodes = [
                    n for n in cl_nodes if n.status in ("offline", "degraded") or not n.service_active
                ]
                cnt = len(off_nodes)
                if _compare(float(cnt), rule.operator, rule.threshold) and (not is_gt_op or cnt > 0):
                    names = ", ".join(f"{n.name}({n.address})" for n in off_nodes[:5]) or clusters.get(cid).name
                    hits_by_cluster.setdefault(cid, []).append(
                        (clusters[cid].name if cid in clusters else "", names, float(cnt), f"{cnt} 台")
                    )
        elif mk == "config_drift":
            by_cl = {}
            for n in scoped_nodes:
                by_cl.setdefault(n.cluster_id, []).append(n)
            for cid, cl_nodes in by_cl.items():
                drift_nodes = [n for n in cl_nodes if n.drift_detected]
                cnt = len(drift_nodes)
                if _compare(float(cnt), rule.operator, rule.threshold) and (not is_gt_op or cnt > 0):
                    names = ", ".join(f"{n.name}({n.address})" for n in drift_nodes[:5]) or clusters.get(cid).name
                    hits_by_cluster.setdefault(cid, []).append(
                        (clusters[cid].name if cid in clusters else "", names, float(cnt), f"{cnt} 台")
                    )
        elif mk == "backend_unhealthy":
            by_cl_srvs: Dict[int, List[BackendServer]] = {}
            for s in scoped_servers:
                cid = pool_cluster_map.get(s.pool_id)
                if cid is not None:
                    by_cl_srvs.setdefault(cid, []).append(s)
            for cid, cl_srvs in by_cl_srvs.items():
                # Exclude intentionally paused/maintenance servers (s.state == "maint") to avoid false alarms
                bad_srvs = [
                    s
                    for s in cl_srvs
                    if s.state != "maint" and (s.runtime_status or "").upper().startswith(("DOWN", "MAINT"))
                ]
                cnt = len(bad_srvs)
                if _compare(float(cnt), rule.operator, rule.threshold) and (not is_gt_op or cnt > 0):
                    names = ", ".join(f"{s.address}:{s.port}" for s in bad_srvs[:5]) or clusters.get(cid).name
                    hits_by_cluster.setdefault(cid, []).append(
                        (clusters[cid].name if cid in clusters else "", names, float(cnt), f"{cnt} 台")
                    )
        elif mk == "cpu_pct":
            for n in scoped_nodes:
                if n.status in ("online", "degraded") and _compare(float(n.cpu_pct or 0.0), rule.operator, rule.threshold):
                    hits_by_cluster.setdefault(n.cluster_id, []).append(
                        (clusters[n.cluster_id].name if n.cluster_id in clusters else "", f"{n.name} ({n.address})", float(n.cpu_pct), f"{n.cpu_pct:.1f}%")
                    )
        elif mk == "mem_pct":
            for n in scoped_nodes:
                if n.status in ("online", "degraded") and _compare(float(n.mem_pct or 0.0), rule.operator, rule.threshold):
                    hits_by_cluster.setdefault(n.cluster_id, []).append(
                        (clusters[n.cluster_id].name if n.cluster_id in clusters else "", f"{n.name} ({n.address})", float(n.mem_pct), f"{n.mem_pct:.1f}%")
                    )
        elif mk == "conntrack_pct":
            for n in scoped_nodes:
                if n.status in ("online", "degraded") and (n.conntrack_max or 0) > 0:
                    pct = round((n.conntrack_used / n.conntrack_max) * 100.0, 1)
                    if _compare(pct, rule.operator, rule.threshold):
                        hits_by_cluster.setdefault(n.cluster_id, []).append(
                            (clusters[n.cluster_id].name if n.cluster_id in clusters else "", f"{n.name} ({n.address})", pct, f"{pct:.1f}% ({n.conntrack_used}/{n.conntrack_max})")
                        )
        elif mk == "fd_pct":
            for n in scoped_nodes:
                if n.status in ("online", "degraded") and (n.fd_limit or 0) > 0:
                    pct = round((n.fd_used / n.fd_limit) * 100.0, 1)
                    if _compare(pct, rule.operator, rule.threshold):
                        hits_by_cluster.setdefault(n.cluster_id, []).append(
                            (clusters[n.cluster_id].name if n.cluster_id in clusters else "", f"{n.name} ({n.address})", pct, f"{pct:.1f}% ({n.fd_used}/{n.fd_limit})")
                        )
        elif mk == "err_5xx":
            for sp in scoped_samples:
                val = int(sp.err_5xx or 0)
                if _compare(float(val), rule.operator, rule.threshold) and (not is_gt_op or val > 0):
                    hits_by_cluster.setdefault(sp.cluster_id, []).append(
                        (clusters[sp.cluster_id].name if sp.cluster_id in clusters else "", f"{sp.listener_name}:{sp.bind_port}", float(val), f"{val} 次")
                    )
        elif mk == "rtime_ms":
            for sp in scoped_samples:
                val = int(sp.rtime_ms or 0)
                if _compare(float(val), rule.operator, rule.threshold) and (not is_gt_op or val > 0):
                    hits_by_cluster.setdefault(sp.cluster_id, []).append(
                        (clusters[sp.cluster_id].name if sp.cluster_id in clusters else "", f"{sp.listener_name}:{sp.bind_port}", float(val), f"{val} ms")
                    )
        elif mk == "cert_expire_days":
            allowed_cert_ids = certs_by_cluster.get(rule.cluster_id, set()) if rule.cluster_id is not None else None
            for cert in all_certs:
                if allowed_cert_ids is not None and cert.id not in allowed_cert_ids:
                    continue
                if not cert.not_after:
                    continue
                exp = cert.not_after if cert.not_after.tzinfo else cert.not_after.replace(tzinfo=timezone.utc)
                days_left = (exp - now).days
                if _compare(float(days_left), rule.operator, rule.threshold):
                    target_cid = rule.cluster_id
                    cname = clusters[target_cid].name if (target_cid and target_cid in clusters) else "SSL 证书"
                    hits_by_cluster.setdefault(target_cid, []).append(
                        (cname, f"{cert.name} ({cert.domains})", float(days_left), f"剩余 {days_left} 天")
                    )

        # Auto-resolve open AlertEvent records for clusters that are no longer breaching this rule
        active_cids = set(hits_by_cluster.keys())
        open_evs = (
            db.query(AlertEvent)
            .filter(AlertEvent.rule_id == rule.id, AlertEvent.resolved.is_(False))
            .all()
        )
        for oev in open_evs:
            if oev.cluster_id not in active_cids:
                oev.resolved = True
                oev.resolved_at = now
                dirty = True

        for cid, cl_hits in hits_by_cluster.items():
            # Enforce independent cooldown per (rule.id, cluster_id)
            ev_cd_q = db.query(AlertEvent).filter(AlertEvent.rule_id == rule.id)
            if cid is None:
                ev_cd_q = ev_cd_q.filter(AlertEvent.cluster_id.is_(None))
            else:
                ev_cd_q = ev_cd_q.filter(AlertEvent.cluster_id == cid)
            last_ev = ev_cd_q.order_by(AlertEvent.id.desc()).first()
            if last_ev and last_ev.created_at:
                last_ts = last_ev.created_at if last_ev.created_at.tzinfo else last_ev.created_at.replace(tzinfo=timezone.utc)
                if (now - last_ts) < cooldown_delta:
                    continue

            cname, target, _, val_txt = cl_hits[0]
            metric_lbl = ALERT_METRIC_LABELS.get(mk, mk)
            extra_cnt = f" 等 {len(cl_hits)} 项" if len(cl_hits) > 1 else ""
            title = f"[{rule.name}] {metric_lbl} 触发阈值 ({val_txt})"
            detail = (
                f"规则「{rule.name}」条件 {metric_lbl} {rule.operator} {rule.threshold:g} 已命中；"
                f"触发对象：{target}{extra_cnt}；当前观测值：{val_txt}。"
            )
            notified = False
            if rule.notify_enabled:
                notified = _notify_matching_channels(db, mk, f"LB WEB 监控告警: {title}", detail)

            ev = AlertEvent(
                rule_id=rule.id,
                event_type="cert_expiring" if mk == "cert_expire_days" else "threshold",
                severity=rule.severity,
                cluster_id=cid,
                cluster_name=cname,
                target=f"{target}{extra_cnt}",
                metric_value=val_txt,
                title=title,
                detail=detail,
                notified=notified,
                resolved=False,
            )
            db.add(ev)
            rule.last_triggered_at = now
            triggered.append(ev)
            dirty = True

    if dirty:
        db.commit()
    return triggered
