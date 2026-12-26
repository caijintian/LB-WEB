"""Full-stack port, node OS, HTTP status code, latency, certificate, and HA event monitoring aggregation service."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import math
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from ..database import SessionLocal
from ..models import (
    AlertEvent,
    BackendServer,
    LBCluster,
    LBNode,
    ListenerRoute,
    PortMetricSample,
    SSLCertificate,
    UpstreamPool,
)
from .alert_service import evaluate_alert_rules
from .ssh_service import format_clean_engine_version, probe_node, prune_counter_caches, reconcile_cluster_ha_state

RANGE_MINUTES: Dict[str, int] = {
    "5m": 5,
    "15m": 15,
    "1h": 60,
    "6h": 360,
    "24h": 1440,
    "7d": 10080,
}

MAX_CUSTOM_SPAN_SECONDS = 7 * 24 * 3600
MAX_BUCKETS = 240
MIN_STEP_SECONDS = 15


def _parse_query_datetime(raw: str) -> datetime:
    """Parse ISO-8601 or 'YYYY-MM-DD HH:mm:ss' datetime string into timezone-aware UTC datetime."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("时间参数不能为空")
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ValueError(f"时间格式无效: {raw}") from exc
    if dt.tzinfo is None:
        local_tz = datetime.now().astimezone().tzinfo or timezone.utc
        dt = dt.replace(tzinfo=local_tz)
    return dt.astimezone(timezone.utc)


def _resolve_bucket_plan(
    span_sec: float, requested_step_sec: Optional[int] = None
) -> Tuple[int, int]:
    """Choose Grafana-style (buckets, effective_step_sec) based on span and optional user granularity."""
    safe_span = max(span_sec, 30.0)
    if requested_step_sec is not None and requested_step_sec > 0:
        eff_step = max(MIN_STEP_SECONDS, int(requested_step_sec))
        buckets = max(2, int(math.ceil(safe_span / eff_step)))
        if buckets > MAX_BUCKETS:
            eff_step = max(MIN_STEP_SECONDS, int(math.ceil(safe_span / MAX_BUCKETS)))
            buckets = max(2, int(math.ceil(safe_span / eff_step)))
        return buckets, eff_step

    if safe_span <= 300:  # <= 5m -> native 15s
        eff_step = 15
    elif safe_span <= 900:  # <= 15m -> native 15s (60 pts)
        eff_step = 15
    elif safe_span <= 1800:  # <= 30m -> 30s (60 pts)
        eff_step = 30
    elif safe_span <= 3600:  # <= 1h -> 60s (60 pts)
        eff_step = 60
    elif safe_span <= 21600:  # <= 6h -> 5m (72 pts)
        eff_step = 300
    elif safe_span <= 86400:  # <= 24h -> 20m (72 pts)
        eff_step = 1200
    else:  # up to 7d -> 2h (84 pts)
        eff_step = 7200

    buckets = max(2, min(MAX_BUCKETS, int(math.ceil(safe_span / eff_step))))
    return buckets, eff_step


def collect_all_port_metrics() -> int:
    """Background/manual collector that probes all registered LB nodes, reconciles HA VIP state, evaluates alert rules, and prunes stale samples."""
    db = SessionLocal()
    try:
        node_ids = [n.id for n in db.query(LBNode.id).all()]
        cluster_ids = [c.id for c in db.query(LBCluster.id).all()]
        listener_ids = [lr.id for lr in db.query(ListenerRoute.id).all()]
        prune_counter_caches(set(node_ids), set(listener_ids))
        now_utc = datetime.now(timezone.utc)
        cutoff = now_utc - timedelta(days=7)
        db.query(PortMetricSample).filter(PortMetricSample.sampled_at < cutoff).delete(
            synchronize_session=False
        )
        ev_cutoff = now_utc - timedelta(days=90)
        db.query(AlertEvent).filter(AlertEvent.created_at < ev_cutoff).delete(
            synchronize_session=False
        )
        db.commit()
    finally:
        db.close()

    if not node_ids:
        return 0

    def _run_probe(nid: int) -> None:
        local_db = SessionLocal()
        try:
            node = local_db.get(LBNode, nid)
            if node:
                probe_node(local_db, node)
        except Exception:
            pass
        finally:
            local_db.close()

    with ThreadPoolExecutor(max_workers=min(6, len(node_ids))) as pool:
        list(pool.map(_run_probe, node_ids))

    rec_db = SessionLocal()
    try:
        for cid in cluster_ids:
            reconcile_cluster_ha_state(rec_db, cid)
        evaluate_alert_rules(rec_db)
    finally:
        rec_db.close()

    return len(node_ids)


def _bucket_series(
    samples: List[PortMetricSample],
    start_dt: datetime,
    end_dt: datetime,
    buckets: int = 60,
) -> Dict[str, List]:
    """Bucket PortMetricSample rows into uniform fine-grained intervals with exact second-level timestamps."""
    buckets = max(2, int(buckets))
    span_sec = max((end_dt - start_dt).total_seconds(), 30.0)
    step = span_sec / buckets

    labels: List[str] = []
    full_labels: List[str] = []
    iso_points: List[str] = []
    in_buckets: List[List[float]] = [[] for _ in range(buckets)]
    out_buckets: List[List[float]] = [[] for _ in range(buckets)]
    qps_buckets: List[List[int]] = [[] for _ in range(buckets)]
    cps_buckets: List[List[int]] = [[] for _ in range(buckets)]
    conns_buckets: List[List[int]] = [[] for _ in range(buckets)]
    load_buckets: List[List[int]] = [[] for _ in range(buckets)]
    h2xx_buckets: List[List[int]] = [[] for _ in range(buckets)]
    h3xx_buckets: List[List[int]] = [[] for _ in range(buckets)]
    h4xx_buckets: List[List[int]] = [[] for _ in range(buckets)]
    err_buckets: List[List[int]] = [[] for _ in range(buckets)]
    econ_buckets: List[List[int]] = [[] for _ in range(buckets)]
    wretr_buckets: List[List[int]] = [[] for _ in range(buckets)]
    qcur_buckets: List[List[int]] = [[] for _ in range(buckets)]
    ctime_buckets: List[List[int]] = [[] for _ in range(buckets)]
    rtime_buckets: List[List[int]] = [[] for _ in range(buckets)]
    ttime_buckets: List[List[int]] = [[] for _ in range(buckets)]

    local_tz = datetime.now().astimezone().tzinfo or timezone.utc
    for i in range(buckets):
        ts = start_dt + timedelta(seconds=(i + 1) * step)
        if i == buckets - 1:
            ts = end_dt
        local_ts = ts.astimezone(local_tz)
        labels.append(local_ts.strftime("%m-%d %H:%M:%S"))
        full_labels.append(local_ts.strftime("%Y-%m-%d %H:%M:%S"))
        iso_points.append(ts.astimezone(timezone.utc).isoformat())

    for s in samples:
        st = s.sampled_at
        if st is None:
            continue
        if st.tzinfo is None:
            st = st.replace(tzinfo=timezone.utc)
        if st < start_dt or st > end_dt:
            continue
        idx = int((st - start_dt).total_seconds() / step)
        idx = max(0, min(buckets - 1, idx))
        in_buckets[idx].append(float(s.in_mbps or 0.0))
        out_buckets[idx].append(float(s.out_mbps or 0.0))
        qps_buckets[idx].append(int(s.qps or 0))
        cps_buckets[idx].append(int(s.cps or 0))
        conns_buckets[idx].append(int(s.active_conns or 0))
        load_buckets[idx].append(int(s.load_pct or 0))
        h2xx_buckets[idx].append(int(s.hrsp_2xx or 0))
        h3xx_buckets[idx].append(int(s.hrsp_3xx or 0))
        h4xx_buckets[idx].append(int(s.hrsp_4xx or 0))
        err_buckets[idx].append(int(s.err_5xx or 0))
        econ_buckets[idx].append(int(s.conn_errors or 0))
        wretr_buckets[idx].append(int(s.retries or 0))
        qcur_buckets[idx].append(int(s.queue_cur or 0))
        if (s.ctime_ms or 0) > 0:
            ctime_buckets[idx].append(int(s.ctime_ms))
        if (s.rtime_ms or 0) > 0:
            rtime_buckets[idx].append(int(s.rtime_ms))
        if (s.ttime_ms or 0) > 0:
            ttime_buckets[idx].append(int(s.ttime_ms))

    # Gauge metrics carry forward across sparse buckets within Prometheus-style staleness window
    # (prevents artificial sawtooth drops to 0 when viewing historical 60s samples at 15s resolution)
    max_gap_buckets = max(1, min(6, int(math.ceil(75.0 / max(step, 1.0)))))

    def _fill_gauge_float(raw_buckets: List[List[float]]) -> List[float]:
        out: List[float] = []
        last_val: Optional[float] = None
        last_idx = -999
        for i, b in enumerate(raw_buckets):
            if b:
                v = round(sum(b) / len(b), 2)
                last_val = v
                last_idx = i
                out.append(v)
            elif last_val is not None and (i - last_idx) <= max_gap_buckets:
                out.append(last_val)
            else:
                out.append(0.0)
        return out

    def _fill_gauge_int(raw_buckets: List[List[int]]) -> List[int]:
        out: List[int] = []
        last_val: Optional[int] = None
        last_idx = -999
        for i, b in enumerate(raw_buckets):
            if b:
                v = int(round(sum(b) / len(b)))
                last_val = v
                last_idx = i
                out.append(v)
            elif last_val is not None and (i - last_idx) <= max_gap_buckets:
                out.append(last_val)
            else:
                out.append(0)
        return out

    return {
        "labels": labels,
        "full_labels": full_labels,
        "iso_points": iso_points,
        "in_series": _fill_gauge_float(in_buckets),
        "out_series": _fill_gauge_float(out_buckets),
        "qps_series": _fill_gauge_int(qps_buckets),
        "cps_series": _fill_gauge_int(cps_buckets),
        "conns_series": _fill_gauge_int(conns_buckets),
        "spark": _fill_gauge_int(load_buckets),
        "hrsp_2xx_series": [sum(b) for b in h2xx_buckets],
        "hrsp_3xx_series": [sum(b) for b in h3xx_buckets],
        "hrsp_4xx_series": [sum(b) for b in h4xx_buckets],
        "err_5xx_series": [sum(b) for b in err_buckets],
        "conn_errors_series": [sum(b) for b in econ_buckets],
        "retries_series": [sum(b) for b in wretr_buckets],
        "queue_cur_series": [max(b) if b else 0 for b in qcur_buckets],
        "ctime_series": _fill_gauge_int(ctime_buckets),
        "rtime_series": _fill_gauge_int(rtime_buckets),
        "ttime_series": _fill_gauge_int(ttime_buckets),
    }


def _iso_utc(dt: Optional[datetime]) -> Optional[str]:
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def query_port_metrics(
    db: Session,
    range_key: str = "1h",
    cluster_id: Optional[int] = None,
    allowed_cluster_ids: Optional[Set[int]] = None,
    start_iso: Optional[str] = None,
    end_iso: Optional[str] = None,
    step_sec: Optional[int] = None,
) -> Dict:
    """Aggregate listener-port bandwidth, QPS, CPS, status codes, latencies, node OS metrics, certs, and HA events."""
    now = datetime.now(timezone.utc)
    is_custom_range = False
    if start_iso and end_iso:
        start_dt = _parse_query_datetime(start_iso)
        end_dt = _parse_query_datetime(end_iso)
        if end_dt <= start_dt:
            raise ValueError("结束时间必须晚于开始时间")
        if (end_dt - start_dt).total_seconds() > MAX_CUSTOM_SPAN_SECONDS:
            raise ValueError("单次查询时间跨度不能超过 7 天")
        is_custom_range = True
        effective_range_key = "custom"
    else:
        minutes = RANGE_MINUTES.get(range_key, 60)
        end_dt = now
        start_dt = end_dt - timedelta(minutes=minutes)
        effective_range_key = range_key if range_key in RANGE_MINUTES else "1h"

    span_sec = max((end_dt - start_dt).total_seconds(), 30.0)
    buckets, effective_step_sec = _resolve_bucket_plan(span_sec, step_sec)

    cl_q = db.query(LBCluster)
    if allowed_cluster_ids is not None:
        if not allowed_cluster_ids:
            clusters = []
            total_clusters = 0
        else:
            cl_q = cl_q.filter(LBCluster.id.in_(allowed_cluster_ids))
            total_clusters = cl_q.count()
            if cluster_id is not None:
                cl_q = cl_q.filter(LBCluster.id == cluster_id)
            clusters = cl_q.order_by(LBCluster.id.asc()).all()
    else:
        total_clusters = db.query(LBCluster).count()
        if cluster_id is not None:
            cl_q = cl_q.filter(LBCluster.id == cluster_id)
        clusters = cl_q.order_by(LBCluster.id.asc()).all()

    empty_axis = _bucket_series([], start_dt, end_dt, buckets)
    empty_labels = empty_axis["labels"]
    empty_full_labels = empty_axis["full_labels"]
    empty_iso_points = empty_axis["iso_points"]

    # Certificate expiry monitoring (global asset check)
    certs_expiring: List[Dict] = []
    for cert in db.query(SSLCertificate).all():
        days_left: Optional[int] = None
        if cert.not_after:
            exp = cert.not_after if cert.not_after.tzinfo else cert.not_after.replace(tzinfo=timezone.utc)
            days_left = (exp - now).days
        certs_expiring.append(
            {
                "id": cert.id,
                "name": cert.name,
                "domains": cert.domains or "-",
                "issuer": cert.issuer or "-",
                "not_after": cert.not_after.isoformat()[:10] if cert.not_after else None,
                "days_remaining": days_left,
                "level": (
                    "expired"
                    if days_left is not None and days_left <= 0
                    else "critical"
                    if days_left is not None and days_left <= 7
                    else "warning"
                    if days_left is not None and days_left <= 30
                    else "ok"
                ),
            }
        )
    certs_expiring.sort(key=lambda c: c["days_remaining"] if c["days_remaining"] is not None else 99999)
    expiring_cert_cnt = sum(1 for c in certs_expiring if c["level"] in ("expired", "critical", "warning"))

    # Recent HA failover / drift / alert events (enforce allowed_cluster_ids independently of cluster_id)
    ev_q = db.query(AlertEvent)
    if allowed_cluster_ids is not None:
        id_list = list(allowed_cluster_ids) if allowed_cluster_ids else [-1]
        ev_q = ev_q.filter((AlertEvent.cluster_id.in_(id_list)) | (AlertEvent.cluster_id.is_(None)))
    if cluster_id is not None:
        ev_q = ev_q.filter((AlertEvent.cluster_id == cluster_id) | (AlertEvent.cluster_id.is_(None)))
    recent_events = ev_q.order_by(AlertEvent.id.desc()).limit(50).all()
    alert_events_payload = [
        {
            "id": e.id,
            "rule_id": e.rule_id,
            "event_type": e.event_type,
            "severity": e.severity,
            "cluster_id": e.cluster_id,
            "cluster_name": e.cluster_name,
            "target": e.target,
            "metric_value": e.metric_value,
            "title": e.title,
            "detail": e.detail,
            "notified": bool(e.notified),
            "acknowledged": bool(e.acknowledged),
            "resolved": bool(getattr(e, "resolved", False)),
            "resolved_at": _iso_utc(getattr(e, "resolved_at", None)),
            "created_at": _iso_utc(e.created_at),
        }
        for e in recent_events
    ]
    unack_events_cnt = sum(1 for e in alert_events_payload if not e["acknowledged"])

    if not clusters:
        return {
            "range": effective_range_key,
            "is_custom_range": is_custom_range,
            "effective_start": _iso_utc(start_dt),
            "effective_end": _iso_utc(end_dt),
            "step_sec": effective_step_sec,
            "bucket_count": buckets,
            "cluster_count": total_clusters,
            "time_labels": empty_labels,
            "time_full_labels": empty_full_labels,
            "time_iso_points": empty_iso_points,
            "summary": {
                "in_mbps": 0.0,
                "out_mbps": 0.0,
                "qps": 0,
                "cps": 0,
                "active_conns": 0,
                "hrsp_2xx": 0,
                "hrsp_3xx": 0,
                "hrsp_4xx": 0,
                "err_5xx": 0,
                "conn_errors": 0,
                "retries": 0,
                "queue_cur": 0,
                "avg_rt_ms": 0,
                "avg_ctime_ms": 0,
                "avg_rtime_ms": 0,
                "avg_ttime_ms": 0,
                "ok_rate": "100%",
                "expiring_certs": expiring_cert_cnt,
                "unack_alerts": unack_events_cnt,
                "in_series": [0.0] * buckets,
                "out_series": [0.0] * buckets,
                "qps_series": [0] * buckets,
                "cps_series": [0] * buckets,
                "conns_series": [0] * buckets,
                "hrsp_2xx_series": [0] * buckets,
                "hrsp_3xx_series": [0] * buckets,
                "hrsp_4xx_series": [0] * buckets,
                "err_5xx_series": [0] * buckets,
                "conn_errors_series": [0] * buckets,
                "retries_series": [0] * buckets,
                "queue_cur_series": [0] * buckets,
                "ctime_series": [0] * buckets,
                "rtime_series": [0] * buckets,
                "ttime_series": [0] * buckets,
                "load_series": [0] * buckets,
            },
            "ports": [],
            "instances": {},
            "nodes": [],
            "unhealthy_servers": [],
            "certs_expiring": certs_expiring,
            "alert_events": alert_events_payload,
        }

    cl_ids = [c.id for c in clusters]
    cl_map = {c.id: c for c in clusters}
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id.in_(cl_ids))
        .order_by(ListenerRoute.cluster_id.asc(), ListenerRoute.bind_port.asc())
        .all()
    )
    pools = db.query(UpstreamPool).filter(UpstreamPool.cluster_id.in_(cl_ids)).all()
    pool_map = {p.id: p for p in pools}
    servers = (
        db.query(BackendServer)
        .filter(BackendServer.pool_id.in_([p.id for p in pools]))
        .order_by(BackendServer.id.asc())
        .all()
        if pools
        else []
    )
    servers_by_pool: Dict[int, List[BackendServer]] = {}
    for srv in servers:
        servers_by_pool.setdefault(srv.pool_id, []).append(srv)

    # Broad SQL filter (+/- 2s) handles SQLite naive/aware ISO string format variance; exact bounds enforced in _bucket_series
    start_db = (start_dt - timedelta(seconds=2)).replace(tzinfo=None)
    end_db = (end_dt + timedelta(seconds=2)).replace(tzinfo=None)
    samples = (
        db.query(PortMetricSample)
        .filter(
            PortMetricSample.cluster_id.in_(cl_ids),
            PortMetricSample.sampled_at >= start_db,
            PortMetricSample.sampled_at <= end_db,
        )
        .order_by(PortMetricSample.sampled_at.asc())
        .all()
    )
    samples_by_listener: Dict[int, List[PortMetricSample]] = {}
    for sp in samples:
        if sp.listener_id is not None:
            samples_by_listener.setdefault(sp.listener_id, []).append(sp)

    port_items: List[Dict] = []
    agg_in = [0.0] * buckets
    agg_out = [0.0] * buckets
    agg_qps = [0] * buckets
    agg_cps = [0] * buckets
    agg_conns = [0] * buckets
    agg_2xx = [0] * buckets
    agg_3xx = [0] * buckets
    agg_4xx = [0] * buckets
    agg_err_5xx = [0] * buckets
    agg_econ = [0] * buckets
    agg_wretr = [0] * buckets
    agg_qcur = [0] * buckets
    agg_ctime_acc: List[List[int]] = [[] for _ in range(buckets)]
    agg_rtime_acc: List[List[int]] = [[] for _ in range(buckets)]
    agg_ttime_acc: List[List[int]] = [[] for _ in range(buckets)]
    agg_load = [0] * buckets

    node_items: List[Dict] = []
    unhealthy_items: List[Dict] = []
    seen_unhealthy_ids: Set[int] = set()
    all_rt_values: List[int] = []
    all_ctime_values: List[int] = []
    all_rtime_values: List[int] = []
    all_ttime_values: List[int] = []

    inst_map: Dict[int, Dict] = {}
    for cl in clusters:
        for n in cl.nodes:
            ct_u = int(n.conntrack_used or 0)
            ct_m = int(n.conntrack_max or 0)
            fd_u = int(n.fd_used or 0)
            fd_l = int(n.fd_limit or 0)
            node_items.append(
                {
                    "id": n.id,
                    "cluster_id": cl.id,
                    "cluster_name": cl.name,
                    "engine": cl.engine,
                    "name": n.name,
                    "address": n.address,
                    "role": n.role,
                    "vip_holder": bool(n.vip_holder),
                    "keepalived_enabled": bool(cl.keepalived_enabled),
                    "status": n.status or "unknown",
                    "service_active": bool(n.service_active),
                    "engine_version": format_clean_engine_version(cl.engine, n.engine_version or "") or cl.engine.upper(),
                    "drift_detected": bool(n.drift_detected),
                    "active_conns": int(n.active_conns or 0),
                    "req_rate": int(n.req_rate or 0),
                    "err_5xx_count": int(n.err_5xx_count or 0),
                    "in_mbps": round(float(n.in_mbps or 0.0), 2),
                    "out_mbps": round(float(n.out_mbps or 0.0), 2),
                    "cpu_pct": round(float(n.cpu_pct or 0.0), 1),
                    "cpu_si_pct": round(float(n.cpu_si_pct or 0.0), 1),
                    "mem_pct": round(float(n.mem_pct or 0.0), 1),
                    "mem_used_mb": int(n.mem_used_mb or 0),
                    "mem_total_mb": int(n.mem_total_mb or 0),
                    "load_1m": round(float(n.load_1m or 0.0), 2),
                    "load_5m": round(float(n.load_5m or 0.0), 2),
                    "tcp_established": int(n.tcp_established or 0),
                    "tcp_time_wait": int(n.tcp_time_wait or 0),
                    "tcp_syn_recv": int(n.tcp_syn_recv or 0),
                    "fd_used": fd_u,
                    "fd_limit": fd_l,
                    "fd_pct": round((fd_u / fd_l) * 100.0, 1) if fd_l > 0 else 0.0,
                    "conntrack_used": ct_u,
                    "conntrack_max": ct_m,
                    "conntrack_pct": round((ct_u / ct_m) * 100.0, 1) if ct_m > 0 else 0.0,
                    "net_rx_drop": int(n.net_rx_drop or 0),
                    "net_tx_drop": int(n.net_tx_drop or 0),
                    "last_checked_at": _iso_utc(n.last_checked_at),
                    "last_error": n.last_error or "",
                }
            )
        active_nodes = [
            n
            for n in cl.nodes
            if not (
                (not n.vip_holder and any(x.vip_holder and x.status == "online" for x in cl.nodes))
                or (
                    n.role == "backup"
                    and any(x.role == "master" and x.status == "online" for x in cl.nodes)
                )
            )
        ]
        inst_in = round(sum(float(n.in_mbps or 0.0) for n in active_nodes), 2)
        inst_out = round(sum(float(n.out_mbps or 0.0) for n in active_nodes), 2)
        inst_qps = sum(int(n.req_rate or 0) for n in active_nodes)
        inst_conns = sum(int(n.active_conns or 0) for n in active_nodes)
        inst_map[cl.id] = {
            "in_mbps": inst_in,
            "out_mbps": inst_out,
            "qps": inst_qps,
            "active_conns": inst_conns,
            "spark": [0] * buckets,
        }

    for lr in listeners:
        cl = cl_map[lr.cluster_id]
        lr_samples = samples_by_listener.get(lr.id, [])
        series = _bucket_series(lr_samples, start_dt, end_dt, buckets)
        latest = lr_samples[-1] if lr_samples else None

        in_mbps = round(float(latest.in_mbps), 2) if latest else 0.0
        out_mbps = round(float(latest.out_mbps), 2) if latest else 0.0
        qps = int(latest.qps) if latest else 0
        cps = int(latest.cps or 0) if latest else 0
        conns = int(latest.active_conns) if latest else 0
        hrsp_2xx = sum(series["hrsp_2xx_series"])
        hrsp_3xx = sum(series["hrsp_3xx_series"])
        hrsp_4xx = sum(series["hrsp_4xx_series"])
        err_5xx = sum(series["err_5xx_series"])
        conn_errors = sum(series["conn_errors_series"])
        retries = sum(series["retries_series"])
        queue_cur = int(latest.queue_cur or 0) if latest else 0
        ctime_ms = int(latest.ctime_ms or 0) if latest else 0
        rtime_ms = int(latest.rtime_ms or 0) if latest else 0
        ttime_ms = int(latest.ttime_ms or 0) if latest else 0
        load_pct = int(latest.load_pct) if latest else 0

        if ctime_ms > 0:
            all_ctime_values.append(ctime_ms)
        if rtime_ms > 0:
            all_rtime_values.append(rtime_ms)
        if ttime_ms > 0:
            all_ttime_values.append(ttime_ms)

        for i in range(buckets):
            agg_in[i] = round(agg_in[i] + series["in_series"][i], 2)
            agg_out[i] = round(agg_out[i] + series["out_series"][i], 2)
            agg_qps[i] += series["qps_series"][i]
            agg_cps[i] += series["cps_series"][i]
            agg_conns[i] += series["conns_series"][i]
            agg_2xx[i] += series["hrsp_2xx_series"][i]
            agg_3xx[i] += series["hrsp_3xx_series"][i]
            agg_4xx[i] += series["hrsp_4xx_series"][i]
            agg_err_5xx[i] += series["err_5xx_series"][i]
            agg_econ[i] += series["conn_errors_series"][i]
            agg_wretr[i] += series["retries_series"][i]
            agg_qcur[i] += series["queue_cur_series"][i]
            if series["ctime_series"][i] > 0:
                agg_ctime_acc[i].append(series["ctime_series"][i])
            if series["rtime_series"][i] > 0:
                agg_rtime_acc[i].append(series["rtime_series"][i])
            if series["ttime_series"][i] > 0:
                agg_ttime_acc[i].append(series["ttime_series"][i])
            agg_load[i] = max(agg_load[i], series["spark"][i])
            inst_map[cl.id]["spark"][i] = min(
                100, inst_map[cl.id]["spark"][i] + series["spark"][i]
            )

        raw_bind = (lr.bind_address or "").strip()
        if raw_bind and raw_bind not in ("0.0.0.0", "*", "::", "[::]", "127.0.0.1"):
            bind_host = raw_bind.split("/")[0]
        elif cl.keepalived_enabled and cl.vip_address:
            bind_host = cl.vip_address.split("/")[0]
        elif cl.nodes:
            bind_host = cl.nodes[0].address
        else:
            bind_host = raw_bind or "0.0.0.0"
        endpoint = f"{bind_host}:{lr.bind_port}"

        pool_obj = pool_map.get(lr.default_pool_id or -1)
        pool_servers = servers_by_pool.get(lr.default_pool_id or -1, [])
        active_servers = [s for s in pool_servers if s.state == "ready"]
        total_weight = sum(max(s.weight, 1) for s in active_servers) or 1
        total_srv_sess = sum(max(s.active_sessions, 0) for s in pool_servers)
        members = []
        port_rt_vals: List[int] = []
        for srv in pool_servers:
            if srv.state != "ready":
                share = 0
            elif total_srv_sess > 0:
                share = int(round((srv.active_sessions / total_srv_sess) * 100))
            else:
                share = int(round((max(srv.weight, 1) / total_weight) * 100))
            srv_bw = round(out_mbps * (share / 100.0), 2)
            st_upper = (srv.runtime_status or srv.state.upper()).upper()
            rt_ms = int(srv.check_duration_ms or 0)
            if rt_ms > 0:
                port_rt_vals.append(rt_ms)
                all_rt_values.append(rt_ms)
            if (st_upper.startswith("DOWN") or st_upper.startswith("MAINT")) and srv.id not in seen_unhealthy_ids:
                seen_unhealthy_ids.add(srv.id)
                unhealthy_items.append(
                    {
                        "id": srv.id,
                        "cluster_id": cl.id,
                        "cluster_name": cl.name,
                        "engine": cl.engine,
                        "pool_id": srv.pool_id,
                        "pool_name": pool_obj.name if pool_obj else "-",
                        "listener_name": lr.name,
                        "endpoint": endpoint,
                        "server_name": srv.name,
                        "address": srv.address,
                        "port": srv.port,
                        "status": st_upper,
                        "rt_ms": rt_ms,
                        "reason": srv.last_check_reason or "健康检查失败",
                    }
                )
            members.append(
                {
                    "id": srv.id,
                    "name": f"{srv.name} ({srv.address}:{srv.port})",
                    "share": share,
                    "bw_mbps": srv_bw,
                    "conns": srv.active_sessions,
                    "rt_ms": rt_ms,
                    "status": st_upper,
                }
            )

        avg_rt_ms = int(round(sum(port_rt_vals) / len(port_rt_vals))) if port_rt_vals else 0
        total_http_resp = hrsp_2xx + hrsp_3xx + hrsp_4xx + err_5xx
        total_failed = err_5xx + conn_errors
        total_denom = total_http_resp + conn_errors
        if total_denom > 0:
            ok_rate = f"{max(0.0, ((total_denom - total_failed) / total_denom) * 100.0):.2f}%"
        else:
            ok_rate = "100%"

        port_items.append(
            {
                "key": f"lr-{lr.id}",
                "listener_id": lr.id,
                "cluster_id": cl.id,
                "cluster_name": cl.name,
                "engine": cl.engine,
                "group": cl.environment or "",
                "listener_name": lr.name,
                "protocol": lr.protocol.upper(),
                "endpoint": endpoint,
                "pool_id": lr.default_pool_id,
                "pool_name": pool_obj.name if pool_obj else "-",
                "in_mbps": in_mbps,
                "out_mbps": out_mbps,
                "qps": qps,
                "cps": cps,
                "active_conns": conns,
                "hrsp_2xx": hrsp_2xx,
                "hrsp_3xx": hrsp_3xx,
                "hrsp_4xx": hrsp_4xx,
                "err_5xx": err_5xx,
                "conn_errors": conn_errors,
                "retries": retries,
                "queue_cur": queue_cur,
                "ctime_ms": ctime_ms,
                "rtime_ms": rtime_ms,
                "ttime_ms": ttime_ms,
                "ok_rate": ok_rate,
                "avg_rt_ms": avg_rt_ms,
                "load_pct": load_pct,
                "spark": series["spark"],
                "in_series": series["in_series"],
                "out_series": series["out_series"],
                "qps_series": series["qps_series"],
                "cps_series": series["cps_series"],
                "conns_series": series["conns_series"],
                "hrsp_2xx_series": series["hrsp_2xx_series"],
                "hrsp_3xx_series": series["hrsp_3xx_series"],
                "hrsp_4xx_series": series["hrsp_4xx_series"],
                "err_5xx_series": series["err_5xx_series"],
                "conn_errors_series": series["conn_errors_series"],
                "retries_series": series["retries_series"],
                "queue_cur_series": series["queue_cur_series"],
                "ctime_series": series["ctime_series"],
                "rtime_series": series["rtime_series"],
                "ttime_series": series["ttime_series"],
                "members": members,
            }
        )

    ports_by_cl: Dict[int, List[Dict]] = {}
    for p_item in port_items:
        ports_by_cl.setdefault(p_item["cluster_id"], []).append(p_item)
    for cid, cl_ports in ports_by_cl.items():
        if cid in inst_map and cl_ports:
            p_in = round(sum(x["in_mbps"] for x in cl_ports), 2)
            p_out = round(sum(x["out_mbps"] for x in cl_ports), 2)
            p_qps = sum(x["qps"] for x in cl_ports)
            p_conns = sum(x["active_conns"] for x in cl_ports)
            if p_in > 0 or p_out > 0 or p_qps > 0 or p_conns > 0:
                inst_map[cid]["in_mbps"] = p_in
                inst_map[cid]["out_mbps"] = p_out
                inst_map[cid]["qps"] = p_qps
                inst_map[cid]["active_conns"] = p_conns

    total_in = round(sum(v["in_mbps"] for v in inst_map.values()), 2)
    total_out = round(sum(v["out_mbps"] for v in inst_map.values()), 2)
    total_qps = sum(v["qps"] for v in inst_map.values())
    total_cps = sum(x["cps"] for x in port_items)
    total_conns = sum(v["active_conns"] for v in inst_map.values())
    total_2xx = sum(x["hrsp_2xx"] for x in port_items)
    total_3xx = sum(x["hrsp_3xx"] for x in port_items)
    total_4xx = sum(x["hrsp_4xx"] for x in port_items)
    total_err_5xx = sum(x["err_5xx"] for x in port_items)
    total_econ = sum(x["conn_errors"] for x in port_items)
    total_wretr = sum(x["retries"] for x in port_items)
    total_qcur = sum(x["queue_cur"] for x in port_items)
    global_avg_rt = int(round(sum(all_rt_values) / len(all_rt_values))) if all_rt_values else 0
    global_avg_ctime = int(round(sum(all_ctime_values) / len(all_ctime_values))) if all_ctime_values else 0
    global_avg_rtime = int(round(sum(all_rtime_values) / len(all_rtime_values))) if all_rtime_values else 0
    global_avg_ttime = int(round(sum(all_ttime_values) / len(all_ttime_values))) if all_ttime_values else 0

    tot_http = total_2xx + total_3xx + total_4xx + total_err_5xx
    tot_failed = total_err_5xx + total_econ
    tot_denom = tot_http + total_econ
    if tot_denom > 0:
        global_ok_rate = f"{max(0.0, ((tot_denom - tot_failed) / tot_denom) * 100.0):.2f}%"
    else:
        global_ok_rate = "100%"

    return {
        "range": effective_range_key,
        "is_custom_range": is_custom_range,
        "effective_start": _iso_utc(start_dt),
        "effective_end": _iso_utc(end_dt),
        "step_sec": effective_step_sec,
        "bucket_count": buckets,
        "cluster_count": total_clusters,
        "time_labels": empty_labels,
        "time_full_labels": empty_full_labels,
        "time_iso_points": empty_iso_points,
        "summary": {
            "in_mbps": total_in,
            "out_mbps": total_out,
            "qps": total_qps,
            "cps": total_cps,
            "active_conns": total_conns,
            "hrsp_2xx": total_2xx,
            "hrsp_3xx": total_3xx,
            "hrsp_4xx": total_4xx,
            "err_5xx": total_err_5xx,
            "conn_errors": total_econ,
            "retries": total_wretr,
            "queue_cur": total_qcur,
            "avg_rt_ms": global_avg_rt,
            "avg_ctime_ms": global_avg_ctime,
            "avg_rtime_ms": global_avg_rtime,
            "avg_ttime_ms": global_avg_ttime,
            "ok_rate": global_ok_rate,
            "expiring_certs": expiring_cert_cnt,
            "unack_alerts": unack_events_cnt,
            "in_series": agg_in,
            "out_series": agg_out,
            "qps_series": agg_qps,
            "cps_series": agg_cps,
            "conns_series": agg_conns,
            "hrsp_2xx_series": agg_2xx,
            "hrsp_3xx_series": agg_3xx,
            "hrsp_4xx_series": agg_4xx,
            "err_5xx_series": agg_err_5xx,
            "conn_errors_series": agg_econ,
            "retries_series": agg_wretr,
            "queue_cur_series": agg_qcur,
            "ctime_series": [int(round(sum(b) / len(b))) if b else 0 for b in agg_ctime_acc],
            "rtime_series": [int(round(sum(b) / len(b))) if b else 0 for b in agg_rtime_acc],
            "ttime_series": [int(round(sum(b) / len(b))) if b else 0 for b in agg_ttime_acc],
            "load_series": agg_load,
        },
        "ports": port_items,
        "instances": {str(k): v for k, v in inst_map.items()},
        "nodes": node_items,
        "unhealthy_servers": unhealthy_items,
        "certs_expiring": certs_expiring,
        "alert_events": alert_events_payload,
    }
