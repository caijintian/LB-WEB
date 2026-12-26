"""L4/L7 Listeners, Upstream Pools, Backend Servers, and zero-downtime Runtime Drain/Weight routes."""

from datetime import datetime, timezone
import ipaddress
import json
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import (
    BackendServer,
    IPACLGroup,
    LBCluster,
    ListenerRoute,
    SSLCertificate,
    UpstreamPool,
    User,
)
from app.schemas import (
    BackendRuntimeAction,
    BackendServerCreate,
    BatchListenersRequest,
    BatchPoolsDeleteRequest,
    BatchServersActionRequest,
    ListenerCreate,
    ListenerUpdate,
    PoolCreate,
    PoolUpdate,
)
from app.security import (
    check_cluster_scope,
    get_allowed_cluster_ids,
    get_client_ip,
    require_permissions,
)
from app.services.acl_service import (
    parse_acl_group_ids,
    parse_cidr_list,
    parse_protected_paths,
    resolve_listener_acl,
    validate_deny_status,
)
from app.services.audit_service import write_audit
from app.services.renderer_service import _safe_ident
from app.services.ssh_service import hot_apply_cluster_config, runtime_set_server_state

router = APIRouter(prefix="/api/routing", tags=["routing"])

_WILDCARD_BIND_ADDRS = {"", "0.0.0.0", "*", "::", "[::]"}


def _norm_bind_addr(addr: Optional[str]) -> str:
    raw = (addr or "").strip()
    return "0.0.0.0" if raw in _WILDCARD_BIND_ADDRS else raw


def _is_wildcard_addr(addr: Optional[str]) -> bool:
    return (addr or "").strip() in _WILDCARD_BIND_ADDRS


def _parse_domain_set(raw: Optional[str]) -> set:
    if not raw:
        return set()
    tokens = [d.strip().lower() for d in raw.replace(",", " ").split() if d.strip()]
    return {t for t in tokens if t not in ("*", "_")}


def _validate_listener_port_conflict(
    db: Session,
    cluster: LBCluster,
    bind_address: str,
    bind_port: int,
    protocol: str,
    domains: str = "",
    exclude_listener_id: Optional[int] = None,
) -> None:
    """Reject duplicate or overlapping bind_address:bind_port within the same LB cluster."""
    q = db.query(ListenerRoute).filter(
        ListenerRoute.cluster_id == cluster.id,
        ListenerRoute.bind_port == int(bind_port),
    )
    if exclude_listener_id is not None:
        q = q.filter(ListenerRoute.id != exclude_listener_id)

    target_addr = _norm_bind_addr(bind_address)
    target_wild = _is_wildcard_addr(bind_address)
    target_proto = (protocol or "http").strip().lower()
    target_domains = _parse_domain_set(domains)

    for existing in q.order_by(ListenerRoute.id.asc()).all():
        ex_addr = _norm_bind_addr(existing.bind_address)
        ex_wild = _is_wildcard_addr(existing.bind_address)
        if not target_wild and not ex_wild and target_addr != ex_addr:
            # Distinct specific VIPs on the same port (e.g. 10.20.30.163:80 vs 10.20.30.136:80) do not collide.
            continue

        stopped_note = "，已停止" if not existing.enabled else ""
        ex_proto = (existing.protocol or "http").strip().lower()
        ex_desc = f"「{existing.name}」({ex_proto.upper()} : {existing.bind_port}{stopped_note})"

        if cluster.engine == "nginx" and target_proto in ("http", "https") and ex_proto == target_proto:
            ex_domains = _parse_domain_set(existing.domains)
            # Nginx L7 allows same IP:port only when both listeners specify non-overlapping explicit domains
            if target_domains and ex_domains and target_domains.isdisjoint(ex_domains):
                continue
            if target_addr != ex_addr:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"端口冲突：{target_addr}:{bind_port} 与实例 {cluster.name} 已有监听"
                        f"{ex_desc}（绑定 {ex_addr}:{existing.bind_port}）存在通配地址重叠，"
                        "请更换监听端口、指定不冲突的 VIP，或为双方配置不重复的匹配域名。"
                    ),
                )
            raise HTTPException(
                status_code=409,
                detail=(
                    f"端口冲突：实例 {cluster.name} 的 {target_addr}:{bind_port} 已被监听"
                    f"{ex_desc}占用（域名未区分或存在重叠），请更换监听端口或配置不重复的匹配域名。"
                ),
            )

        if target_addr != ex_addr:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"端口冲突：{target_addr}:{bind_port} 与实例 {cluster.name} 已有监听"
                    f"{ex_desc}（绑定 {ex_addr}:{existing.bind_port}）存在通配地址重叠，"
                    "请更换监听端口或指定不冲突的 VIP。"
                ),
            )
        raise HTTPException(
            status_code=409,
            detail=(
                f"端口冲突：实例 {cluster.name} 的 {target_addr}:{bind_port} 已被监听"
                f"{ex_desc}占用，请更换监听端口或绑定其他 VIP。"
            ),
        )


def _validate_pool_name_unique(
    db: Session,
    cluster_id: int,
    name: str,
    exclude_pool_id: Optional[int] = None,
) -> None:
    clean = (name or "").strip()
    if not clean:
        raise HTTPException(status_code=400, detail="服务器组名称不能为空")
    target_ident = _safe_ident(clean).lower()
    q = db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster_id)
    if exclude_pool_id is not None:
        q = q.filter(UpstreamPool.id != exclude_pool_id)
    for existing in q.all():
        if existing.name.strip().lower() == clean.lower() or _safe_ident(existing.name).lower() == target_ident:
            raise HTTPException(
                status_code=409,
                detail=f"名称冲突：当前实例下已存在同名或标识相同的服务器组「{existing.name}」",
            )


def _validate_listener_name_unique(
    db: Session,
    cluster_id: int,
    name: str,
    exclude_listener_id: Optional[int] = None,
) -> None:
    clean = (name or "").strip()
    if not clean:
        raise HTTPException(status_code=400, detail="监听名称不能为空")
    target_ident = _safe_ident(clean).lower()
    q = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster_id)
    if exclude_listener_id is not None:
        q = q.filter(ListenerRoute.id != exclude_listener_id)
    for existing in q.all():
        if existing.name.strip().lower() == clean.lower() or _safe_ident(existing.name).lower() == target_ident:
            raise HTTPException(
                status_code=409,
                detail=f"名称冲突：当前实例下已存在同名或标识相同的监听「{existing.name}」",
            )


def _validate_backend_server_unique(
    db: Session,
    pool_id: int,
    address: str,
    port: int,
    name: Optional[str] = None,
    exclude_server_id: Optional[int] = None,
) -> None:
    clean_addr = (address or "").strip()
    target_ident = _safe_ident(name).lower() if name else None
    q = db.query(BackendServer).filter(BackendServer.pool_id == pool_id)
    if exclude_server_id is not None:
        q = q.filter(BackendServer.id != exclude_server_id)
    for existing in q.all():
        if existing.address.strip() == clean_addr and int(existing.port) == int(port):
            raise HTTPException(
                status_code=409,
                detail=f"成员冲突：该服务器组内已存在相同的后端端点 {clean_addr}:{port}（{existing.name}）",
            )
        if target_ident and _safe_ident(existing.name).lower() == target_ident:
            raise HTTPException(
                status_code=409,
                detail=f"名称冲突：该服务器组内已存在同名或标识相同的服务器「{existing.name}」",
            )


def _validate_bind_address(addr: Optional[str]) -> str:
    raw = (addr or "").strip()
    if not raw or raw in _WILDCARD_BIND_ADDRS:
        return "0.0.0.0" if raw in ("", "0.0.0.0", "*") else "::"
    if "/" in raw or any(ch in raw for ch in (";", "{", "}", "\n", "\r", "'", '"', " ")):
        raise HTTPException(status_code=400, detail=f"无效的绑定地址（请勿包含掩码、端口或非法字符）：{raw}")
    stripped = raw.strip("[]")
    try:
        ip_obj = ipaddress.ip_address(stripped)
        return str(ip_obj)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=f"无效的绑定地址（请输入合法 IPv4/IPv6 或 0.0.0.0，请勿拼接端口）：{raw}",
        ) from exc


def _validate_backend_address(addr: Optional[str]) -> str:
    raw = (addr or "").strip()
    if not raw or any(ch in raw for ch in (";", "{", "}", "\n", "\r", "'", '"', " ", "/")):
        raise HTTPException(status_code=400, detail=f"无效的后端服务器地址：{raw}")
    stripped = raw.strip("[]")
    try:
        ipaddress.ip_address(stripped)
        return stripped
    except ValueError:
        pass
    if ":" in raw:
        raise HTTPException(status_code=400, detail=f"后端地址请勿拼接端口（端口请在端口列填写）：{raw}")
    if not re.match(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$", raw):
        raise HTTPException(status_code=400, detail=f"无效的后端主机名或 IP 地址：{raw}")
    return raw


def _validate_safe_single_line(val: Optional[str], field_label: str, forbid_semi: bool = True) -> str:
    s = (val or "").strip()
    bad = ("\n", "\r", "{", "}", "'", '"', "`", "$") + ((";",) if forbid_semi else ())
    if any(ch in s for ch in bad):
        raise HTTPException(status_code=400, detail=f"{field_label}包含非法配置字符：{s[:60]}")
    return s


def _validate_listener_relations(
    db: Session,
    cluster_id: int,
    protocol: str,
    default_pool_id: Optional[int],
    certificate_id: Optional[int],
    enabled: bool = True,
) -> None:
    proto = (protocol or "http").strip().lower()
    if default_pool_id is not None:
        pool = db.get(UpstreamPool, int(default_pool_id))
        if not pool:
            raise HTTPException(status_code=404, detail="所选默认服务器组不存在")
        if pool.cluster_id != cluster_id:
            raise HTTPException(status_code=400, detail="默认服务器组必须属于当前负载均衡实例")
        p_proto = (pool.protocol or "http").strip().lower()
        if proto == "tcp" and p_proto != "tcp":
            raise HTTPException(status_code=400, detail="TCP 四层监听只能绑定 TCP 协议的服务器组")
        if proto in ("http", "https") and p_proto == "tcp":
            raise HTTPException(status_code=400, detail="HTTP/HTTPS 七层监听不能绑定 TCP 四层服务器组")

    if certificate_id is not None:
        cert = db.get(SSLCertificate, int(certificate_id))
        if not cert:
            raise HTTPException(status_code=404, detail="所选 SSL 证书不存在")

    if proto == "https" and enabled and not certificate_id:
        raise HTTPException(
            status_code=400,
            detail="HTTPS 监听必须绑定有效的 SSL 证书（可在表单内点击一键签发证书）",
        )


def _normalize_pool_protocol_fields(protocol: str, hc_type: str, balance_algo: str) -> tuple[str, str]:
    proto = (protocol or "http").strip().lower()
    eff_hc = (hc_type or "http").strip().lower()
    eff_algo = (balance_algo or "roundrobin").strip().lower()
    if proto == "tcp":
        if eff_hc == "http":
            eff_hc = "tcp"
        if eff_algo == "uri":
            eff_algo = "roundrobin"
    return eff_hc, eff_algo


def _serialize_pool(p: UpstreamPool) -> dict:
    return {
        "id": p.id,
        "cluster_id": p.cluster_id,
        "name": p.name,
        "protocol": p.protocol,
        "balance_algo": p.balance_algo,
        "health_check_type": p.health_check_type,
        "health_check_uri": p.health_check_uri,
        "health_check_interval": p.health_check_interval,
        "health_check_fall": p.health_check_fall,
        "health_check_rise": p.health_check_rise,
        "keepalive_conns": p.keepalive_conns,
        "extra_options": p.extra_options,
        "servers": [
            {
                "id": s.id,
                "pool_id": s.pool_id,
                "name": s.name,
                "address": s.address,
                "port": s.port,
                "weight": s.weight,
                "maxconn": s.maxconn,
                "state": s.state,
                "is_backup": s.is_backup,
                "check_enabled": s.check_enabled,
                "runtime_status": s.runtime_status,
                "active_sessions": s.active_sessions,
                "check_duration_ms": s.check_duration_ms,
                "last_check_reason": s.last_check_reason,
            }
            for s in sorted(p.servers, key=lambda x: x.id)
        ],
    }


def _serialize_listener(db: Session, lr: ListenerRoute) -> dict:
    resolved = resolve_listener_acl(db, lr)
    return {
        "id": lr.id,
        "cluster_id": lr.cluster_id,
        "name": lr.name,
        "protocol": lr.protocol,
        "bind_address": lr.bind_address,
        "bind_port": lr.bind_port,
        "domains": lr.domains,
        "path_prefix": lr.path_prefix,
        "acl_rules": lr.acl_rules,
        "default_pool_id": lr.default_pool_id,
        "certificate_id": lr.certificate_id,
        "ssl_redirect": lr.ssl_redirect,
        "http2_enabled": lr.http2_enabled,
        "websocket_enabled": lr.websocket_enabled,
        "proxy_protocol": lr.proxy_protocol,
        "rate_limit_rps": lr.rate_limit_rps,
        "ip_whitelist": lr.ip_whitelist,
        "ip_blacklist": lr.ip_blacklist,
        "acl_mode": resolved["acl_mode"],
        "acl_group_ids": parse_acl_group_ids(lr.acl_group_ids_json),
        "client_ip_source": resolved["client_ip_source"],
        "trusted_proxies": lr.trusted_proxies or "",
        "acl_deny_status": resolved["deny_status"],
        "acl_protected_paths": lr.acl_protected_paths or "",
        "acl_summary": {
            "effective_mode": resolved["effective_mode"],
            "active_cidr_count": resolved["active_cidr_count"],
            "group_summaries": resolved["group_summaries"],
            "protected_paths": resolved["protected_paths"],
        },
        "custom_directives": lr.custom_directives,
        "enabled": lr.enabled,
    }


@router.get("/pools")
def list_pools(
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(require_permissions("pool:view", "lb:view", "listener:view")),
    db: Session = Depends(get_db),
):
    q = db.query(UpstreamPool)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
        q = q.filter(UpstreamPool.cluster_id == cluster_id)
    elif allowed_ids is not None:
        if not allowed_ids:
            return []
        q = q.filter(UpstreamPool.cluster_id.in_(allowed_ids))
    return [_serialize_pool(p) for p in q.order_by(UpstreamPool.id.asc()).all()]


@router.post("/pools", status_code=201)
def create_pool(
    payload: PoolCreate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, payload.cluster_id)
    if not db.get(LBCluster, payload.cluster_id):
        raise HTTPException(status_code=404, detail="Cluster not found")
    clean_name = payload.name.strip()
    _validate_pool_name_unique(db, payload.cluster_id, clean_name)
    hc_uri = _validate_safe_single_line(payload.health_check_uri, "健康检查路径") or "/"
    eff_hc, eff_algo = _normalize_pool_protocol_fields(
        payload.protocol, payload.health_check_type, payload.balance_algo
    )
    pool = UpstreamPool(
        cluster_id=payload.cluster_id,
        name=clean_name,
        protocol=payload.protocol,
        balance_algo=eff_algo,
        health_check_type=eff_hc,
        health_check_uri=hc_uri,
        health_check_interval=payload.health_check_interval,
        health_check_fall=payload.health_check_fall,
        health_check_rise=payload.health_check_rise,
        keepalive_conns=payload.keepalive_conns,
        extra_options=payload.extra_options,
    )
    db.add(pool)
    db.commit()
    db.refresh(pool)
    cluster = db.get(LBCluster, pool.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"创建服务器组 {pool.name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "pool.create", f"pool:{pool.name}", f"cluster={pool.cluster_id}", "success", get_client_ip(request))
    out = _serialize_pool(pool)
    out["apply_result"] = apply_result
    return out


@router.put("/pools/{pool_id}")
def update_pool(
    pool_id: int,
    payload: PoolUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    if payload.name is not None:
        _validate_pool_name_unique(db, pool.cluster_id, payload.name.strip(), exclude_pool_id=pool.id)
    if payload.health_check_uri is not None:
        _validate_safe_single_line(payload.health_check_uri, "健康检查路径")
    if payload.protocol is not None and payload.protocol != pool.protocol:
        bound_lrs = db.query(ListenerRoute).filter(ListenerRoute.default_pool_id == pool.id).all()
        for blr in bound_lrs:
            blr_proto = (blr.protocol or "http").lower()
            if payload.protocol == "tcp" and blr_proto in ("http", "https"):
                raise HTTPException(
                    status_code=400,
                    detail=f"该服务器组已被七层监听「{blr.name}」({blr_proto.upper()}) 引用，无法改为 TCP 协议",
                )
            if payload.protocol == "http" and blr_proto == "tcp":
                raise HTTPException(
                    status_code=400,
                    detail=f"该服务器组已被四层监听「{blr.name}」(TCP) 引用，无法改为 HTTP 协议",
                )
    for field in (
        "name",
        "protocol",
        "balance_algo",
        "health_check_type",
        "health_check_uri",
        "health_check_interval",
        "health_check_fall",
        "health_check_rise",
        "keepalive_conns",
        "extra_options",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(pool, field, val.strip() if isinstance(val, str) and field != "extra_options" else val)
    pool.health_check_type, pool.balance_algo = _normalize_pool_protocol_fields(
        pool.protocol, pool.health_check_type, pool.balance_algo
    )
    pool.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(pool)
    cluster = db.get(LBCluster, pool.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"更新服务器组 {pool.name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "pool.update", f"pool:{pool.name}", "", "success", get_client_ip(request))
    out = _serialize_pool(pool)
    out["apply_result"] = apply_result
    return out


@router.delete("/pools/{pool_id}")
def delete_pool(
    pool_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    db.query(ListenerRoute).filter(ListenerRoute.default_pool_id == pool_id).update(
        {ListenerRoute.default_pool_id: None}, synchronize_session=False
    )
    name = pool.name
    cluster_id = pool.cluster_id
    db.delete(pool)
    db.commit()
    cluster = db.get(LBCluster, cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"删除服务器组 {name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "pool.delete", f"pool:{name}", "", "success", get_client_ip(request))
    return {"message": "Pool deleted", "apply_result": apply_result}


@router.post("/servers", status_code=201)
def add_backend_server(
    payload: BackendServerCreate,
    request: Request,
    current_user: User = Depends(require_permissions("pool:member")),
    db: Session = Depends(get_db),
):
    pool = db.get(UpstreamPool, payload.pool_id)
    if not pool:
        raise HTTPException(status_code=404, detail="Pool not found")
    check_cluster_scope(db, current_user, pool.cluster_id)
    clean_name = payload.name.strip()
    clean_addr = _validate_backend_address(payload.address)
    _validate_backend_server_unique(db, pool.id, clean_addr, payload.port, name=clean_name)
    srv = BackendServer(
        pool_id=pool.id,
        name=clean_name,
        address=clean_addr,
        port=payload.port,
        weight=payload.weight,
        maxconn=payload.maxconn,
        state=payload.state,
        is_backup=payload.is_backup,
        check_enabled=payload.check_enabled,
        runtime_status="UP" if payload.state == "ready" else payload.state.upper(),
    )
    db.add(srv)
    db.commit()
    db.refresh(srv)
    cluster = db.get(LBCluster, pool.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"添加后端成员 {srv.name}")
        if cluster
        else None
    )
    write_audit(
        db,
        current_user.username,
        "server.create",
        f"server:{srv.name}",
        f"{srv.address}:{srv.port} weight={srv.weight}",
        "success",
        get_client_ip(request),
    )
    return {
        "id": srv.id,
        "name": srv.name,
        "address": srv.address,
        "port": srv.port,
        "state": srv.state,
        "weight": srv.weight,
        "apply_result": apply_result,
    }


@router.post("/servers/{server_id}/runtime")
def control_backend_runtime(
    server_id: int,
    payload: BackendRuntimeAction,
    request: Request,
    current_user: User = Depends(require_permissions("pool:traffic")),
    db: Session = Depends(get_db),
):
    """Switch backend server state (ready/drain/maint) or adjust weight live without process disruption."""
    srv = db.get(BackendServer, server_id)
    if not srv:
        raise HTTPException(status_code=404, detail="Backend server not found")
    pool = db.get(UpstreamPool, srv.pool_id)
    cluster = db.get(LBCluster, pool.cluster_id) if pool else None
    if not pool or not cluster:
        raise HTTPException(status_code=404, detail="Parent pool or cluster missing")
    check_cluster_scope(db, current_user, cluster.id)

    if payload.port is not None and payload.port != srv.port:
        _validate_backend_server_unique(
            db, pool.id, srv.address, payload.port, exclude_server_id=srv.id
        )
        srv.port = payload.port
    if payload.is_backup is not None and payload.is_backup != srv.is_backup:
        srv.is_backup = payload.is_backup
    db.commit()
    db.refresh(srv)

    # For HAProxy: apply instant socket change first, then ALWAYS persist to haproxy.cfg via hot_apply_cluster_config.
    # For Nginx: update DB state via runtime_set_server_state(apply_live=False) and perform single atomic reload via hot_apply_cluster_config.
    res = runtime_set_server_state(
        db=db,
        cluster=cluster,
        pool=pool,
        server=srv,
        target_state=payload.state,
        target_weight=payload.weight,
        apply_live=bool(payload.apply_live and cluster.engine == "haproxy"),
    )
    apply_res = None
    if payload.apply_live:
        apply_res = hot_apply_cluster_config(
            db,
            cluster,
            current_user.username,
            f"更新后端成员 {srv.name} ({srv.address}:{srv.port} weight={srv.weight} state={srv.state})",
        )
        res["apply_result"] = apply_res
        res["applied_live"] = bool(apply_res.get("applied") or res.get("applied_live"))
        if apply_res.get("log"):
            res.setdefault("logs", []).append(apply_res["log"])
    write_audit(
        db,
        current_user.username,
        "server.runtime_control",
        f"{cluster.name}/{pool.name}/{srv.name}",
        f"state={srv.state}, weight={srv.weight}, port={srv.port}, backup={srv.is_backup}, live={payload.apply_live}, persisted={bool(apply_res and apply_res.get('applied'))}",
        "success" if not apply_res or apply_res.get("status") != "failed" else "failed",
        get_client_ip(request),
    )
    return {
        "server_id": srv.id,
        "port": srv.port,
        "is_backup": srv.is_backup,
        "state": srv.state,
        "weight": srv.weight,
        "runtime_status": srv.runtime_status,
        **res,
    }


@router.delete("/servers/{server_id}")
def remove_backend_server(
    server_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("pool:member")),
    db: Session = Depends(get_db),
):
    srv = db.get(BackendServer, server_id)
    if not srv:
        raise HTTPException(status_code=404, detail="Backend server not found")
    label = f"{srv.name}({srv.address}:{srv.port})"
    pool = db.get(UpstreamPool, srv.pool_id)
    cluster_id = pool.cluster_id if pool else None
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
    db.delete(srv)
    db.commit()
    cluster = db.get(LBCluster, cluster_id) if cluster_id else None
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"移除后端成员 {label}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "server.delete", f"server:{label}", "", "success", get_client_ip(request))
    return {"message": "Server deleted", "apply_result": apply_result}


@router.get("/listeners")
def list_listeners(
    cluster_id: Optional[int] = Query(default=None),
    current_user: User = Depends(require_permissions("listener:view", "lb:view")),
    db: Session = Depends(get_db),
):
    q = db.query(ListenerRoute)
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    if cluster_id is not None:
        check_cluster_scope(db, current_user, cluster_id)
        q = q.filter(ListenerRoute.cluster_id == cluster_id)
    elif allowed_ids is not None:
        if not allowed_ids:
            return []
        q = q.filter(ListenerRoute.cluster_id.in_(allowed_ids))
    return [_serialize_listener(db, lr) for lr in q.order_by(ListenerRoute.id.asc()).all()]


@router.post("/listeners", status_code=201)
def create_listener(
    payload: ListenerCreate,
    request: Request,
    current_user: User = Depends(require_permissions("listener:write")),
    db: Session = Depends(get_db),
):
    check_cluster_scope(db, current_user, payload.cluster_id)
    cluster = db.get(LBCluster, payload.cluster_id)
    if not cluster:
        raise HTTPException(status_code=404, detail="Cluster not found")

    clean_name = payload.name.strip()
    clean_bind_addr = _validate_bind_address(payload.bind_address)
    clean_domains = _validate_safe_single_line(payload.domains, "匹配域名")
    clean_path = _validate_safe_single_line(payload.path_prefix, "路径前缀") or "/"
    _validate_listener_name_unique(db, cluster.id, clean_name)
    _validate_listener_relations(
        db=db,
        cluster_id=cluster.id,
        protocol=payload.protocol,
        default_pool_id=payload.default_pool_id,
        certificate_id=payload.certificate_id,
        enabled=payload.enabled,
    )
    _validate_listener_port_conflict(
        db=db,
        cluster=cluster,
        bind_address=clean_bind_addr,
        bind_port=payload.bind_port,
        protocol=payload.protocol,
        domains=clean_domains,
    )

    try:
        wl_norm = ", ".join(parse_cidr_list(payload.ip_whitelist, strict=True))
        bl_norm = ", ".join(parse_cidr_list(payload.ip_blacklist, strict=True))
        tp_norm = ", ".join(parse_cidr_list(payload.trusted_proxies, strict=True))
        deny_status = validate_deny_status(payload.acl_deny_status)
        prot_paths = ", ".join(parse_protected_paths(payload.acl_protected_paths))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    group_ids = list(dict.fromkeys(int(g) for g in (payload.acl_group_ids or []) if int(g) > 0))
    if group_ids:
        found_cnt = db.query(IPACLGroup).filter(IPACLGroup.id.in_(group_ids)).count()
        if found_cnt != len(group_ids):
            raise HTTPException(status_code=404, detail="所选访问控制策略组不存在")

    acl_mode = payload.acl_mode
    if acl_mode is None:
        if group_ids or wl_norm:
            acl_mode = "whitelist"
        elif bl_norm:
            acl_mode = "blacklist"
        else:
            acl_mode = "none"

    eff_ip_source = "socket" if payload.protocol == "tcp" else payload.client_ip_source
    if acl_mode != "none" and eff_ip_source == "xff" and not tp_norm:
        raise HTTPException(
            status_code=400,
            detail="启用 X-Forwarded-For 源 IP 识别时必须配置受信任代理网段 (trusted_proxies)，防止客户端伪造请求头绕过访问控制",
        )

    lr = ListenerRoute(
        cluster_id=payload.cluster_id,
        name=clean_name,
        protocol=payload.protocol,
        bind_address=clean_bind_addr,
        bind_port=payload.bind_port,
        domains="" if payload.protocol == "tcp" else clean_domains,
        path_prefix="/" if payload.protocol == "tcp" else clean_path,
        acl_rules=payload.acl_rules,
        default_pool_id=payload.default_pool_id,
        certificate_id=payload.certificate_id if payload.protocol == "https" else None,
        ssl_redirect=payload.ssl_redirect if payload.protocol == "http" else False,
        http2_enabled=payload.http2_enabled if payload.protocol == "https" else False,
        websocket_enabled=payload.websocket_enabled if payload.protocol != "tcp" else False,
        proxy_protocol=payload.proxy_protocol,
        rate_limit_rps=0 if payload.protocol == "tcp" else payload.rate_limit_rps,
        ip_whitelist=wl_norm,
        ip_blacklist=bl_norm,
        acl_mode=acl_mode,
        acl_group_ids_json=json.dumps(group_ids),
        client_ip_source=eff_ip_source,
        trusted_proxies=tp_norm,
        acl_deny_status=deny_status,
        acl_protected_paths="" if payload.protocol == "tcp" else prot_paths,
        custom_directives=payload.custom_directives,
        enabled=payload.enabled,
    )
    db.add(lr)
    db.commit()
    db.refresh(lr)
    apply_result = hot_apply_cluster_config(
        db, cluster, current_user.username, f"创建监听 {lr.name} ({lr.protocol}:{lr.bind_port})"
    )
    write_audit(
        db,
        current_user.username,
        "listener.create",
        f"listener:{lr.name}",
        f"{lr.protocol}:{lr.bind_port}, synced={apply_result.get('applied')}",
        "success" if apply_result.get("status") != "failed" else "failed",
        get_client_ip(request),
    )
    out = _serialize_listener(db, lr)
    out["apply_result"] = apply_result
    return out


@router.put("/listeners/{listener_id}")
def update_listener(
    listener_id: int,
    payload: ListenerUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("listener:write")),
    db: Session = Depends(get_db),
):
    lr = db.get(ListenerRoute, listener_id)
    if not lr:
        raise HTTPException(status_code=404, detail="Listener not found")
    check_cluster_scope(db, current_user, lr.cluster_id)
    cluster = db.get(LBCluster, lr.cluster_id)

    if payload.name is not None:
        _validate_listener_name_unique(
            db, lr.cluster_id, payload.name.strip(), exclude_listener_id=lr.id
        )

    next_bind_address = (
        _validate_bind_address(payload.bind_address)
        if payload.bind_address is not None
        else (lr.bind_address or "0.0.0.0")
    )
    next_bind_port = payload.bind_port if payload.bind_port is not None else lr.bind_port
    next_protocol = payload.protocol if payload.protocol is not None else lr.protocol
    next_domains = (
        _validate_safe_single_line(payload.domains, "匹配域名")
        if payload.domains is not None
        else lr.domains
    )
    if payload.path_prefix is not None:
        _validate_safe_single_line(payload.path_prefix, "路径前缀")
    next_enabled = payload.enabled if payload.enabled is not None else lr.enabled
    next_pool_id = (
        payload.default_pool_id
        if "default_pool_id" in payload.model_fields_set
        else lr.default_pool_id
    )
    next_cert_id = (
        payload.certificate_id
        if "certificate_id" in payload.model_fields_set
        else lr.certificate_id
    )
    if next_protocol != "https":
        next_cert_id = None
    _validate_listener_relations(
        db=db,
        cluster_id=lr.cluster_id,
        protocol=next_protocol,
        default_pool_id=next_pool_id,
        certificate_id=next_cert_id,
        enabled=next_enabled,
    )
    binding_changed = any(
        getattr(payload, f) is not None for f in ("bind_address", "bind_port", "protocol", "domains")
    )
    # Always validate when binding fields change or listener is active/re-enabled; allow pure stop (enabled=False).
    if cluster and (binding_changed or next_enabled):
        _validate_listener_port_conflict(
            db=db,
            cluster=cluster,
            bind_address=next_bind_address.strip() or "0.0.0.0",
            bind_port=next_bind_port,
            protocol=next_protocol,
            domains=(next_domains or "").strip(),
            exclude_listener_id=lr.id,
        )

    try:
        if payload.ip_whitelist is not None:
            lr.ip_whitelist = ", ".join(parse_cidr_list(payload.ip_whitelist, strict=True))
        if payload.ip_blacklist is not None:
            lr.ip_blacklist = ", ".join(parse_cidr_list(payload.ip_blacklist, strict=True))
        if payload.trusted_proxies is not None:
            lr.trusted_proxies = ", ".join(parse_cidr_list(payload.trusted_proxies, strict=True))
        if payload.acl_deny_status is not None:
            lr.acl_deny_status = validate_deny_status(payload.acl_deny_status)
        if payload.acl_protected_paths is not None:
            lr.acl_protected_paths = ", ".join(parse_protected_paths(payload.acl_protected_paths))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if payload.acl_group_ids is not None:
        group_ids = list(dict.fromkeys(int(g) for g in payload.acl_group_ids if int(g) > 0))
        if group_ids:
            found_cnt = db.query(IPACLGroup).filter(IPACLGroup.id.in_(group_ids)).count()
            if found_cnt != len(group_ids):
                raise HTTPException(status_code=404, detail="所选访问控制策略组不存在")
        lr.acl_group_ids_json = json.dumps(group_ids)

    for field in (
        "name",
        "protocol",
        "bind_address",
        "bind_port",
        "domains",
        "path_prefix",
        "acl_rules",
        "ssl_redirect",
        "http2_enabled",
        "websocket_enabled",
        "proxy_protocol",
        "rate_limit_rps",
        "client_ip_source",
        "custom_directives",
        "enabled",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(lr, field, val)

    if payload.acl_mode is not None:
        lr.acl_mode = payload.acl_mode
    elif (lr.acl_mode or "") in ("", "none"):
        if (payload.ip_whitelist and lr.ip_whitelist) or (payload.acl_group_ids and parse_acl_group_ids(lr.acl_group_ids_json)):
            lr.acl_mode = "whitelist"
        elif payload.ip_blacklist and lr.ip_blacklist:
            lr.acl_mode = "blacklist"

    if payload.bind_address is not None:
        lr.bind_address = next_bind_address
    if payload.domains is not None:
        lr.domains = next_domains
    if lr.protocol == "tcp":
        lr.client_ip_source = "socket"
        lr.acl_protected_paths = ""
        lr.domains = ""
        lr.path_prefix = "/"
        lr.websocket_enabled = False
        lr.rate_limit_rps = 0
    if lr.protocol != "http":
        lr.ssl_redirect = False
    if lr.protocol != "https":
        lr.certificate_id = None
        lr.http2_enabled = False

    if (lr.acl_mode or "none") != "none" and lr.client_ip_source == "xff" and not (lr.trusted_proxies or "").strip():
        raise HTTPException(
            status_code=400,
            detail="启用 X-Forwarded-For 源 IP 识别时必须配置受信任代理网段 (trusted_proxies)",
        )

    if "default_pool_id" in payload.model_fields_set:
        lr.default_pool_id = payload.default_pool_id or None
    if "certificate_id" in payload.model_fields_set and lr.protocol == "https":
        lr.certificate_id = payload.certificate_id or None
    lr.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(lr)
    cluster = db.get(LBCluster, lr.cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"修改监听 {lr.name}")
        if cluster
        else None
    )
    write_audit(
        db,
        current_user.username,
        "listener.update",
        f"listener:{lr.name}",
        f"enabled={lr.enabled}, synced={bool(apply_result and apply_result.get('applied'))}",
        "success" if not apply_result or apply_result.get("status") != "failed" else "failed",
        get_client_ip(request),
    )
    out = _serialize_listener(db, lr)
    out["apply_result"] = apply_result
    return out


@router.delete("/listeners/{listener_id}")
def delete_listener(
    listener_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("listener:delete")),
    db: Session = Depends(get_db),
):
    lr = db.get(ListenerRoute, listener_id)
    if not lr:
        raise HTTPException(status_code=404, detail="Listener not found")
    check_cluster_scope(db, current_user, lr.cluster_id)
    name = lr.name
    cluster_id = lr.cluster_id
    db.delete(lr)
    db.commit()
    cluster = db.get(LBCluster, cluster_id)
    apply_result = (
        hot_apply_cluster_config(db, cluster, current_user.username, f"删除监听 {name}")
        if cluster
        else None
    )
    write_audit(db, current_user.username, "listener.delete", f"listener:{name}", "", "success", get_client_ip(request))
    return {"message": "Listener deleted", "apply_result": apply_result}


@router.post("/listeners/batch")
def batch_operate_listeners(
    payload: BatchListenersRequest,
    request: Request,
    current_user: User = Depends(require_permissions("listener:write", "listener:delete")),
    db: Session = Depends(get_db),
):
    """Atomically enable, disable, or delete multiple listeners with a single hot-apply per affected cluster."""
    perm_set = set()
    from app.security import serialize_user_with_rbac

    perm_set = set(serialize_user_with_rbac(db, current_user).get("permissions", []))
    if payload.action == "delete" and "listener:delete" not in perm_set:
        raise HTTPException(status_code=403, detail="缺少监听删除权限 (listener:delete)")
    if payload.action in ("enable", "disable") and "listener:write" not in perm_set:
        raise HTTPException(status_code=403, detail="缺少监听修改权限 (listener:write)")

    unique_ids = list(dict.fromkeys(int(x) for x in payload.ids))
    rows = db.query(ListenerRoute).filter(ListenerRoute.id.in_(unique_ids)).order_by(ListenerRoute.id.asc()).all()
    if not rows:
        raise HTTPException(status_code=404, detail="未找到选中的监听")

    affected_cluster_ids: set[int] = set()
    names: list[str] = []
    for lr in rows:
        check_cluster_scope(db, current_user, lr.cluster_id)
        cluster = db.get(LBCluster, lr.cluster_id)
        if payload.action == "enable" and cluster:
            _validate_listener_relations(
                db, lr.cluster_id, lr.protocol, lr.default_pool_id, lr.certificate_id, enabled=True
            )
            _validate_listener_port_conflict(
                db,
                cluster,
                lr.bind_address or "0.0.0.0",
                lr.bind_port,
                lr.protocol,
                lr.domains or "",
                exclude_listener_id=lr.id,
            )
        affected_cluster_ids.add(lr.cluster_id)
        names.append(lr.name)

    now = datetime.now(timezone.utc)
    for lr in rows:
        if payload.action == "delete":
            db.delete(lr)
        else:
            lr.enabled = payload.action == "enable"
            lr.updated_at = now
    db.commit()

    sync_results = []
    for cid in sorted(affected_cluster_ids):
        cl = db.get(LBCluster, cid)
        if cl:
            res = hot_apply_cluster_config(
                db, cl, current_user.username, f"批量{payload.action}监听 ({len(rows)} 条)"
            )
            sync_results.append({"cluster_id": cl.id, "cluster_name": cl.name, **res})

    write_audit(
        db,
        current_user.username,
        f"listener.batch_{payload.action}",
        f"listeners:{len(rows)}",
        ", ".join(names[:10]),
        "success",
        get_client_ip(request),
    )
    return {"affected_count": len(rows), "sync_results": sync_results}


@router.post("/pools/batch-delete")
def batch_delete_pools(
    payload: BatchPoolsDeleteRequest,
    request: Request,
    current_user: User = Depends(require_permissions("pool:manage")),
    db: Session = Depends(get_db),
):
    """Atomically delete multiple server groups with a single hot-apply per affected cluster."""
    unique_ids = list(dict.fromkeys(int(x) for x in payload.ids))
    rows = db.query(UpstreamPool).filter(UpstreamPool.id.in_(unique_ids)).order_by(UpstreamPool.id.asc()).all()
    if not rows:
        raise HTTPException(status_code=404, detail="未找到选中的服务器组")

    affected_cluster_ids: set[int] = set()
    names: list[str] = []
    for p in rows:
        check_cluster_scope(db, current_user, p.cluster_id)
        affected_cluster_ids.add(p.cluster_id)
        names.append(p.name)

    db.query(ListenerRoute).filter(ListenerRoute.default_pool_id.in_(unique_ids)).update(
        {ListenerRoute.default_pool_id: None}, synchronize_session=False
    )
    for p in rows:
        db.delete(p)
    db.commit()

    sync_results = []
    for cid in sorted(affected_cluster_ids):
        cl = db.get(LBCluster, cid)
        if cl:
            res = hot_apply_cluster_config(
                db, cl, current_user.username, f"批量删除服务器组 ({len(rows)} 个)"
            )
            sync_results.append({"cluster_id": cl.id, "cluster_name": cl.name, **res})

    write_audit(
        db,
        current_user.username,
        "pool.batch_delete",
        f"pools:{len(rows)}",
        ", ".join(names[:10]),
        "success",
        get_client_ip(request),
    )
    return {"affected_count": len(rows), "sync_results": sync_results}


@router.post("/servers/batch")
def batch_operate_servers(
    payload: BatchServersActionRequest,
    request: Request,
    current_user: User = Depends(require_permissions("pool:member", "pool:traffic")),
    db: Session = Depends(get_db),
):
    """Atomically delete or update port/weight/state on multiple backend servers with one hot-apply per cluster."""
    from app.security import serialize_user_with_rbac

    perm_set = set(serialize_user_with_rbac(db, current_user).get("permissions", []))
    if payload.action == "delete" and "pool:member" not in perm_set:
        raise HTTPException(status_code=403, detail="缺少后端成员管理权限 (pool:member)")
    if payload.action in ("port", "weight", "state") and "pool:traffic" not in perm_set:
        raise HTTPException(status_code=403, detail="缺少流量调度权限 (pool:traffic)")

    unique_ids = list(dict.fromkeys(int(x) for x in payload.ids))
    rows = db.query(BackendServer).filter(BackendServer.id.in_(unique_ids)).order_by(BackendServer.id.asc()).all()
    if not rows:
        raise HTTPException(status_code=404, detail="未找到选中的后端服务器")

    pools_by_id: dict[int, UpstreamPool] = {}
    affected_cluster_ids: set[int] = set()
    for srv in rows:
        p = pools_by_id.get(srv.pool_id) or db.get(UpstreamPool, srv.pool_id)
        if not p:
            raise HTTPException(status_code=404, detail="所属服务器组不存在")
        pools_by_id[p.id] = p
        check_cluster_scope(db, current_user, p.cluster_id)
        affected_cluster_ids.add(p.cluster_id)

    if payload.action == "weight" and payload.weight is None:
        raise HTTPException(status_code=400, detail="请指定目标权重值")
    if payload.action == "state" and payload.state is None:
        raise HTTPException(status_code=400, detail="请指定目标运行状态")
    if payload.action == "port":
        if payload.port is None:
            raise HTTPException(status_code=400, detail="请指定目标端口号")
        target_port = int(payload.port)
        selected_set = {s.id for s in rows}
        # Pre-check same-pool IP collisions among selected rows themselves AND against unselected rows
        for pid, pool in pools_by_id.items():
            all_pool_srvs = db.query(BackendServer).filter(BackendServer.pool_id == pid).all()
            final_eps: dict[tuple[str, int], str] = {}
            for ps in all_pool_srvs:
                ep = (ps.address.strip(), target_port if ps.id in selected_set else int(ps.port))
                if ep in final_eps:
                    raise HTTPException(
                        status_code=409,
                        detail=f"端口冲突：批量修改后服务器组「{pool.name}」内将出现重复端点 {ep[0]}:{ep[1]}（{final_eps[ep]} 与 {ps.name}）",
                    )
                final_eps[ep] = ps.name

    now = datetime.now(timezone.utc)
    for srv in rows:
        if payload.action == "delete":
            db.delete(srv)
        elif payload.action == "port" and payload.port is not None:
            srv.port = int(payload.port)
            srv.updated_at = now
        elif payload.action == "weight" and payload.weight is not None:
            srv.weight = int(payload.weight)
            srv.updated_at = now
        elif payload.action == "state" and payload.state is not None:
            srv.state = payload.state
            srv.runtime_status = "UP" if payload.state == "ready" else payload.state.upper()
            srv.updated_at = now
    db.commit()

    # For HAProxy weight/state batch changes, also issue instant admin-socket commands before persisting config
    if payload.action in ("weight", "state"):
        for srv in rows:
            pool = pools_by_id[srv.pool_id]
            cl = db.get(LBCluster, pool.cluster_id)
            if cl and cl.engine == "haproxy":
                runtime_set_server_state(
                    db=db,
                    cluster=cl,
                    pool=pool,
                    server=srv,
                    target_state=payload.state if payload.action == "state" else None,
                    target_weight=payload.weight if payload.action == "weight" else None,
                    apply_live=True,
                )

    sync_results = []
    for cid in sorted(affected_cluster_ids):
        cl = db.get(LBCluster, cid)
        if cl:
            res = hot_apply_cluster_config(
                db, cl, current_user.username, f"批量{payload.action}后端服务器 ({len(rows)} 台)"
            )
            sync_results.append({"cluster_id": cl.id, "cluster_name": cl.name, **res})

    write_audit(
        db,
        current_user.username,
        f"server.batch_{payload.action}",
        f"servers:{len(rows)}",
        f"port={payload.port}, weight={payload.weight}, state={payload.state}",
        "success",
        get_client_ip(request),
    )
    return {"affected_count": len(rows), "sync_results": sync_results}
