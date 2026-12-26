"""Dashboard overview, Prometheus metrics endpoint, Webhook notifications, and audit logs."""

from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import (
    AlertEvent,
    AlertRule,
    AuditLog,
    BackendServer,
    ConfigSnapshot,
    LBCluster,
    LBNode,
    ListenerRoute,
    NotifyChannel,
    SSLCertificate,
    UpstreamPool,
    User,
)
from app.schemas import AlertRuleCreate, AlertRuleUpdate, NotifyChannelCreate, NotifyChannelUpdate
from app.services.alert_service import ALERT_METRIC_LABELS, evaluate_alert_rules
from app.security import (
    check_cluster_scope,
    get_allowed_cluster_ids,
    get_client_ip,
    get_user_permissions,
    require_permissions,
    verify_metrics_access,
)
from app.services.audit_service import (
    ACTION_LABELS,
    format_audit_action,
    format_audit_detail,
    format_audit_resource,
    write_audit,
)
from app.services.crypto_service import crypto_service
from app.services.metrics_service import collect_all_port_metrics, query_port_metrics
from app.services.notify_service import send_webhook_sync, validate_webhook_url
from app.services.telemetry_service import render_prometheus_metrics

router = APIRouter(prefix="/api", tags=["observability"])


def _mask_url(url: str) -> str:
    if len(url) <= 24:
        return "***"
    return f"{url[:18]}...{url[-8:]}"


@router.get("/dashboard/summary")
def get_dashboard_summary(
    current_user: User = Depends(require_permissions("monitor:view", "lb:view")),
    db: Session = Depends(get_db),
):
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    cl_q = db.query(LBCluster)
    node_q = db.query(LBNode)
    pool_q = db.query(UpstreamPool)
    lr_q = db.query(ListenerRoute)
    snap_q = db.query(ConfigSnapshot)
    if allowed_ids is not None:
        id_list = list(allowed_ids) if allowed_ids else [-1]
        cl_q = cl_q.filter(LBCluster.id.in_(id_list))
        node_q = node_q.filter(LBNode.cluster_id.in_(id_list))
        pool_q = pool_q.filter(UpstreamPool.cluster_id.in_(id_list))
        lr_q = lr_q.filter(ListenerRoute.cluster_id.in_(id_list))
        snap_q = snap_q.filter(ConfigSnapshot.cluster_id.in_(id_list))

    total_clusters = cl_q.count()
    haproxy_clusters = cl_q.filter(LBCluster.engine == "haproxy").count()
    nginx_clusters = cl_q.filter(LBCluster.engine == "nginx").count()

    all_nodes = node_q.all()
    total_nodes = len(all_nodes)
    online_nodes = sum(1 for n in all_nodes if n.status == "online")
    drift_nodes = sum(1 for n in all_nodes if n.drift_detected)
    nodes_by_cl: dict = {}
    for n in all_nodes:
        nodes_by_cl.setdefault(n.cluster_id, []).append(n)
    total_conns = 0
    for cl_nodes in nodes_by_cl.values():
        online_cl = [n for n in cl_nodes if n.status == "online"]
        has_vip_holder = any(n.vip_holder for n in online_cl)
        has_master = any(n.role == "master" for n in online_cl)
        for n in online_cl:
            if has_vip_holder and not n.vip_holder:
                continue
            if not has_vip_holder and has_master and n.role == "backup":
                continue
            total_conns += int(n.active_conns or 0)

    pool_ids = [p.id for p in pool_q.all()]
    total_pools = len(pool_ids)
    srv_q = db.query(BackendServer).filter(BackendServer.pool_id.in_(pool_ids if pool_ids else [-1]))
    total_servers = srv_q.count()
    ready_servers = srv_q.filter(BackendServer.state == "ready").count()
    drained_servers = srv_q.filter(BackendServer.state == "drain").count()
    maint_servers = srv_q.filter(BackendServer.state == "maint").count()
    total_listeners = lr_q.count()

    now = datetime.now(timezone.utc)
    certs = db.query(SSLCertificate).all()
    expiring_certs = 0
    for c in certs:
        if c.not_after:
            exp = c.not_after if c.not_after.tzinfo else c.not_after.replace(tzinfo=timezone.utc)
            if (exp - now).days <= 30:
                expiring_certs += 1

    recent_snaps = snap_q.order_by(ConfigSnapshot.id.desc()).limit(8).all()
    cluster_names = {c.id: c.name for c in cl_q.all()}
    recent_audits = (
        db.query(AuditLog).order_by(AuditLog.id.desc()).limit(8).all()
        if "audit:view" in get_user_permissions(db, current_user)
        else []
    )

    return {
        "counts": {
            "total_clusters": total_clusters,
            "haproxy_clusters": haproxy_clusters,
            "nginx_clusters": nginx_clusters,
            "total_nodes": total_nodes,
            "online_nodes": online_nodes,
            "drift_nodes": drift_nodes,
            "total_active_conns": int(total_conns),
            "total_pools": total_pools,
            "total_servers": total_servers,
            "ready_servers": ready_servers,
            "drained_servers": drained_servers,
            "maint_servers": maint_servers,
            "total_listeners": total_listeners,
            "total_certs": len(certs),
            "expiring_certs": expiring_certs,
        },
        "recent_releases": [
            {
                "id": s.id,
                "cluster_id": s.cluster_id,
                "cluster_name": cluster_names.get(s.cluster_id, str(s.cluster_id)),
                "engine": s.engine,
                "version": s.version,
                "status": s.status,
                "triggered_by": s.triggered_by,
                "created_at": s.created_at.isoformat() if s.created_at else None,
            }
            for s in recent_snaps
        ],
        "recent_audits": [
            {
                "id": a.id,
                "username": a.username,
                "action": a.action,
                "resource": a.resource,
                "status": a.status,
                "client_ip": a.client_ip,
                "created_at": a.created_at.isoformat() if a.created_at else None,
            }
            for a in recent_audits
        ],
    }


@router.get("/metrics/prometheus")
def prometheus_metrics(request: Request, db: Session = Depends(get_db)):
    """Expose Prometheus text metrics for Nightingale / Prometheus scraping."""
    verify_metrics_access(request)
    return PlainTextResponse(
        content=render_prometheus_metrics(db),
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )


@router.get("/metrics/topology/{cluster_id}")
def get_metrics_topology_alias(
    cluster_id: int,
    current_user: User = Depends(require_permissions("lb:view", "monitor:view")),
    db: Session = Depends(get_db),
):
    """Backward-compatible topology alias forwarding to cluster topology builder."""
    from app.routers.clusters import get_cluster_topology

    return get_cluster_topology(cluster_id=cluster_id, current_user=current_user, db=db)


@router.get("/metrics/ports")
def get_port_metrics(
    range_key: str = Query(default="1h", alias="range", pattern="^(5m|15m|1h|6h|24h|7d|custom)$"),
    start: Optional[str] = Query(default=None),
    end: Optional[str] = Query(default=None),
    step_sec: Optional[int] = Query(default=None, ge=15, le=3600),
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(require_permissions("monitor:view", "lb:view")),
    db: Session = Depends(get_db),
):
    """Return real-time & fine-grained time-series LB listener port bandwidth, QPS, concurrency, and member share."""
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    try:
        return query_port_metrics(
            db,
            range_key=range_key,
            cluster_id=cluster_id,
            allowed_cluster_ids=allowed_ids,
            start_iso=start,
            end_iso=end,
            step_sec=step_sec,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/metrics/ports/collect")
def trigger_port_metrics_collect(
    current_user: User = Depends(require_permissions("node:manage", "lb:create")),
):
    """Immediately probe managed LB nodes to sample port bandwidth and load metrics."""
    probed = collect_all_port_metrics()
    return {"probed_nodes": probed}


@router.get("/governance/notifications")
def list_notifications(
    current_user: User = Depends(require_permissions("notify:manage", "iam:manage")),
    db: Session = Depends(get_db),
):
    items = db.query(NotifyChannel).order_by(NotifyChannel.id.desc()).all()
    return [
        {
            "id": ch.id,
            "name": ch.name,
            "channel_type": ch.channel_type,
            "masked_url": _mask_url(crypto_service.decrypt(ch.webhook_url_enc) or ""),
            "enabled": ch.enabled,
            "on_drift": ch.on_drift,
            "on_failover": ch.on_failover,
            "on_publish_fail": ch.on_publish_fail,
        }
        for ch in items
    ]


@router.post("/governance/notifications", status_code=201)
def create_notification(
    payload: NotifyChannelCreate,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage")),
    db: Session = Depends(get_db),
):
    clean_name = payload.name.strip()
    if db.query(NotifyChannel).filter(NotifyChannel.name == clean_name).first():
        raise HTTPException(status_code=409, detail=f"通知渠道名称已存在：{clean_name}")
    try:
        safe_url = validate_webhook_url(payload.webhook_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    ch = NotifyChannel(
        name=clean_name,
        channel_type=payload.channel_type,
        webhook_url_enc=crypto_service.encrypt(safe_url) or "",
        enabled=payload.enabled,
        on_drift=payload.on_drift,
        on_failover=payload.on_failover,
        on_publish_fail=payload.on_publish_fail,
    )
    db.add(ch)
    db.commit()
    db.refresh(ch)
    write_audit(db, current_user.username, "notify.create", f"notify:{ch.name}", ch.channel_type, "success", get_client_ip(request))
    return {"id": ch.id, "name": ch.name, "channel_type": ch.channel_type}


@router.put("/governance/notifications/{channel_id}")
def update_notification(
    channel_id: int,
    payload: NotifyChannelUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage")),
    db: Session = Depends(get_db),
):
    ch = db.get(NotifyChannel, channel_id)
    if not ch:
        raise HTTPException(status_code=404, detail="Channel not found")
    if payload.name is not None:
        clean_name = payload.name.strip()
        if (
            clean_name != ch.name
            and db.query(NotifyChannel).filter(NotifyChannel.name == clean_name, NotifyChannel.id != ch.id).first()
        ):
            raise HTTPException(status_code=409, detail=f"通知渠道名称已存在：{clean_name}")
        ch.name = clean_name
    if payload.channel_type is not None:
        ch.channel_type = payload.channel_type
    if payload.webhook_url is not None and payload.webhook_url.strip():
        try:
            safe_url = validate_webhook_url(payload.webhook_url)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        ch.webhook_url_enc = crypto_service.encrypt(safe_url) or ""
    for field in ("enabled", "on_drift", "on_failover", "on_publish_fail"):
        val = getattr(payload, field)
        if val is not None:
            setattr(ch, field, val)
    db.commit()
    db.refresh(ch)
    write_audit(db, current_user.username, "notify.update", f"notify:{ch.name}", f"enabled={ch.enabled}", "success", get_client_ip(request))
    return {
        "id": ch.id,
        "name": ch.name,
        "channel_type": ch.channel_type,
        "masked_url": _mask_url(crypto_service.decrypt(ch.webhook_url_enc) or ""),
        "enabled": ch.enabled,
        "on_drift": ch.on_drift,
        "on_failover": ch.on_failover,
        "on_publish_fail": ch.on_publish_fail,
    }


@router.post("/governance/notifications/{channel_id}/test")
def test_notification(
    channel_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage")),
    db: Session = Depends(get_db),
):
    ch = db.get(NotifyChannel, channel_id)
    if not ch:
        raise HTTPException(status_code=404, detail="Channel not found")
    url = crypto_service.decrypt(ch.webhook_url_enc)
    if not url:
        raise HTTPException(status_code=400, detail="Invalid webhook URL")
    ok, detail = send_webhook_sync(ch.channel_type, url, "OpenLB Webhook Test", f"Triggered by {current_user.username}")
    write_audit(
        db,
        current_user.username,
        "notify.test",
        f"notify:{ch.name}",
        detail[:200],
        "success" if ok else "failed",
        get_client_ip(request),
    )
    if not ok:
        raise HTTPException(status_code=502, detail=f"Webhook 测试投递失败：{detail}")
    return {"message": "Dispatched", "detail": detail}


@router.delete("/governance/notifications/{channel_id}")
def delete_notification(
    channel_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage")),
    db: Session = Depends(get_db),
):
    ch = db.get(NotifyChannel, channel_id)
    if not ch:
        raise HTTPException(status_code=404, detail="Channel not found")
    name = ch.name
    db.delete(ch)
    db.commit()
    write_audit(db, current_user.username, "notify.delete", f"notify:{name}", "", "success", get_client_ip(request))
    return {"message": "Deleted"}


@router.get("/audit/logs")
def list_audit_logs(
    username: Optional[str] = Query(default=None),
    action: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    current_user: User = Depends(require_permissions("audit:view")),
    db: Session = Depends(get_db),
):
    q = db.query(AuditLog)
    if username:
        q = q.filter(AuditLog.username.ilike(f"%{username.strip()}%"))
    if action:
        act_kw = action.strip()
        matched_codes = [k for k, lbl in ACTION_LABELS.items() if act_kw in lbl or act_kw.lower() in k]
        if matched_codes:
            q = q.filter(AuditLog.action.in_(matched_codes))
        else:
            q = q.filter(AuditLog.action.ilike(f"%{act_kw}%"))
    if status:
        q = q.filter(AuditLog.status == status.strip())
    total = q.count()
    items = q.order_by(AuditLog.id.desc()).offset(offset).limit(limit).all()

    def _iso_utc(dt: Optional[datetime]) -> Optional[str]:
        if not dt:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.isoformat()

    return {
        "total": total,
        "items": [
            {
                "id": a.id,
                "username": a.username,
                "client_ip": a.client_ip,
                "action": a.action,
                "action_label": format_audit_action(a.action),
                "resource": a.resource,
                "resource_label": format_audit_resource(a.resource),
                "detail": a.detail,
                "detail_label": format_audit_detail(a.action, a.detail),
                "status": a.status,
                "created_at": _iso_utc(a.created_at),
            }
            for a in items
        ],
    }


def _serialize_alert_rule(r: AlertRule, cl_map: dict) -> dict:
    def _iso(dt: Optional[datetime]) -> Optional[str]:
        if not dt:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.isoformat()

    return {
        "id": r.id,
        "name": r.name,
        "metric_key": r.metric_key,
        "metric_label": ALERT_METRIC_LABELS.get(r.metric_key, r.metric_key),
        "operator": r.operator,
        "threshold": r.threshold,
        "severity": r.severity,
        "cluster_id": r.cluster_id,
        "cluster_name": cl_map.get(r.cluster_id, f"已删除实例#{r.cluster_id}") if r.cluster_id is not None else "全部实例",
        "cooldown_minutes": r.cooldown_minutes,
        "notify_enabled": bool(r.notify_enabled),
        "enabled": bool(r.enabled),
        "last_triggered_at": _iso(r.last_triggered_at),
        "created_by": r.created_by,
        "created_at": _iso(r.created_at),
    }


@router.get("/monitoring/alert-rules")
def list_alert_rules(
    current_user: User = Depends(require_permissions("monitor:view", "lb:view")),
    db: Session = Depends(get_db),
):
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    cl_map = {c.id: c.name for c in db.query(LBCluster).all()}
    q = db.query(AlertRule)
    if allowed_ids is not None:
        id_list = list(allowed_ids) if allowed_ids else [-1]
        q = q.filter((AlertRule.cluster_id.in_(id_list)) | (AlertRule.cluster_id.is_(None)))
    rules = q.order_by(AlertRule.id.desc()).all()
    return [_serialize_alert_rule(r, cl_map) for r in rules]


@router.post("/monitoring/alert-rules", status_code=201)
def create_alert_rule(
    payload: AlertRuleCreate,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage", "lb:create")),
    db: Session = Depends(get_db),
):
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if payload.cluster_id is not None:
        if not db.get(LBCluster, payload.cluster_id):
            raise HTTPException(status_code=404, detail="目标负载均衡实例不存在")
        check_cluster_scope(db, current_user, payload.cluster_id)
    elif allowed_ids is not None:
        raise HTTPException(status_code=403, detail="受限数据范围账号仅可创建所属实例级别的告警规则")

    exists = db.query(AlertRule).filter(AlertRule.name == payload.name.strip()).first()
    if exists:
        raise HTTPException(status_code=400, detail="告警规则名称已存在")
    rule = AlertRule(
        name=payload.name.strip(),
        metric_key=payload.metric_key,
        operator=payload.operator,
        threshold=payload.threshold,
        severity=payload.severity,
        cluster_id=payload.cluster_id,
        cooldown_minutes=payload.cooldown_minutes,
        notify_enabled=payload.notify_enabled,
        enabled=payload.enabled,
        created_by=current_user.username,
    )
    db.add(rule)
    db.commit()
    db.refresh(rule)
    write_audit(
        db,
        current_user.username,
        "alert_rule.create",
        f"alert_rule:{rule.name}",
        f"{rule.metric_key} {rule.operator} {rule.threshold}",
        "success",
        get_client_ip(request),
    )
    cl_map = {c.id: c.name for c in db.query(LBCluster).all()}
    return _serialize_alert_rule(rule, cl_map)


@router.put("/monitoring/alert-rules/{rule_id}")
def update_alert_rule(
    rule_id: int,
    payload: AlertRuleUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage", "lb:create")),
    db: Session = Depends(get_db),
):
    rule = db.get(AlertRule, rule_id)
    if not rule:
        raise HTTPException(status_code=404, detail="告警规则不存在")
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if rule.cluster_id is not None:
        check_cluster_scope(db, current_user, rule.cluster_id)
    elif allowed_ids is not None:
        raise HTTPException(status_code=403, detail="受限数据范围账号无权修改全局告警规则")

    update_data = payload.model_dump(exclude_unset=True)
    if "cluster_id" in update_data:
        new_cid = update_data["cluster_id"]
        if new_cid is not None:
            if not db.get(LBCluster, new_cid):
                raise HTTPException(status_code=404, detail="目标负载均衡实例不存在")
            check_cluster_scope(db, current_user, new_cid)
        elif allowed_ids is not None:
            raise HTTPException(status_code=403, detail="受限数据范围账号无权将规则提升为全局规则")

    if payload.name is not None:
        new_name = payload.name.strip()
        if (
            new_name != rule.name
            and db.query(AlertRule).filter(AlertRule.name == new_name, AlertRule.id != rule.id).first()
        ):
            raise HTTPException(status_code=409, detail=f"告警规则名称已存在：{new_name}")
    for field in ("name", "operator", "threshold", "severity", "cluster_id", "cooldown_minutes", "notify_enabled", "enabled"):
        if field in update_data:
            val = update_data[field]
            if field != "cluster_id" and val is None:
                continue
            setattr(rule, field, val.strip() if isinstance(val, str) else val)
    db.commit()
    db.refresh(rule)
    write_audit(
        db,
        current_user.username,
        "alert_rule.update",
        f"alert_rule:{rule.name}",
        f"enabled={rule.enabled}, threshold={rule.threshold}",
        "success",
        get_client_ip(request),
    )
    cl_map = {c.id: c.name for c in db.query(LBCluster).all()}
    return _serialize_alert_rule(rule, cl_map)


@router.delete("/monitoring/alert-rules/{rule_id}")
def delete_alert_rule(
    rule_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("notify:manage", "lb:create")),
    db: Session = Depends(get_db),
):
    rule = db.get(AlertRule, rule_id)
    if not rule:
        raise HTTPException(status_code=404, detail="告警规则不存在")
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if rule.cluster_id is not None:
        check_cluster_scope(db, current_user, rule.cluster_id)
    elif allowed_ids is not None:
        raise HTTPException(status_code=403, detail="受限数据范围账号无权删除全局告警规则")
    name = rule.name
    db.delete(rule)
    db.commit()
    write_audit(db, current_user.username, "alert_rule.delete", f"alert_rule:{name}", "", "success", get_client_ip(request))
    return {"message": "Deleted"}


@router.post("/monitoring/alert-rules/evaluate")
def run_alert_evaluation_now(
    current_user: User = Depends(require_permissions("notify:manage", "lb:create")),
    db: Session = Depends(get_db),
):
    triggered = evaluate_alert_rules(db)
    return {"triggered_count": len(triggered)}


@router.post("/monitoring/alert-events/{event_id}/ack")
def acknowledge_alert_event(
    event_id: int,
    request: Request,
    current_user: User = Depends(
        require_permissions("notify:manage", "node:manage", "lb:create", "pool:traffic", "listener:write")
    ),
    db: Session = Depends(get_db),
):
    ev = db.get(AlertEvent, event_id)
    if not ev:
        raise HTTPException(status_code=404, detail="告警事件不存在")
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if ev.cluster_id is not None:
        check_cluster_scope(db, current_user, ev.cluster_id)
    elif allowed_ids is not None:
        raise HTTPException(status_code=403, detail="无权确认全局告警事件")
    ev.acknowledged = True
    db.commit()
    write_audit(db, current_user.username, "alert_event.ack", f"alert_event:{ev.id}", ev.title[:160], "success", get_client_ip(request))
    return {"id": ev.id, "acknowledged": True}


@router.post("/monitoring/alert-events/ack-all")
def acknowledge_all_alert_events(
    request: Request,
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(
        require_permissions("notify:manage", "node:manage", "lb:create", "pool:traffic", "listener:write")
    ),
    db: Session = Depends(get_db),
):
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    q = db.query(AlertEvent).filter(AlertEvent.acknowledged.is_(False))
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
        q = q.filter(AlertEvent.cluster_id == cluster_id)
    elif allowed_ids is not None:
        id_list = list(allowed_ids) if allowed_ids else [-1]
        q = q.filter(AlertEvent.cluster_id.in_(id_list))
    cnt = q.update({"acknowledged": True}, synchronize_session=False)
    db.commit()
    write_audit(
        db,
        current_user.username,
        "alert_event.ack_all",
        f"cluster:{cluster_id}" if cluster_id is not None else "alert_event:all",
        f"count={cnt}",
        "success",
        get_client_ip(request),
    )
    return {"acknowledged_count": cnt}
