"""Dual-engine config renderer (HAProxy, Nginx, Keepalived), unified diff, and legacy config parser."""

import difflib
import hashlib
import json
import re
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from ..models import BackendServer, LBCluster, LBNode, ListenerRoute, SSLCertificate, UpstreamPool
from .acl_service import resolve_listener_acl

_WILDCARD_ADDRS = {"", "0.0.0.0", "*", "::", "[::]"}


def _norm_addr(addr: Optional[str]) -> str:
    raw = (addr or "").strip()
    return "0.0.0.0" if raw in _WILDCARD_ADDRS else raw


def _addrs_overlap(a: Optional[str], b: Optional[str]) -> bool:
    na, nb = _norm_addr(a), _norm_addr(b)
    if na == "0.0.0.0" or nb == "0.0.0.0":
        return True
    return na == nb


def _domain_set(raw: Optional[str]) -> Set[str]:
    if not raw:
        return set()
    return {
        t.strip().lower()
        for t in raw.replace(",", " ").split()
        if t.strip() and t.strip() not in ("*", "_")
    }


def _haproxy_listener_overlaps_external(lr: ListenerRoute, ext_bindings: List[Dict]) -> bool:
    for eb in ext_bindings:
        if int(eb.get("bind_port", 0)) != int(lr.bind_port):
            continue
        if _addrs_overlap(lr.bind_address, eb.get("bind_address")):
            return True
    return False


def _nginx_listener_overlaps_external(lr: ListenerRoute, ext_bindings: List[Dict]) -> bool:
    lr_proto = (lr.protocol or "http").strip().lower()
    lr_doms = _domain_set(lr.domains)
    for eb in ext_bindings:
        if int(eb.get("bind_port", 0)) != int(lr.bind_port):
            continue
        if not _addrs_overlap(lr.bind_address, eb.get("bind_address")):
            continue
        eb_proto = (eb.get("protocol") or "http").strip().lower()
        if lr_proto in ("http", "https") and eb_proto == lr_proto:
            eb_doms = _domain_set(eb.get("domains"))
            if lr_doms and eb_doms and lr_doms.isdisjoint(eb_doms):
                continue
        return True
    return False


def _chunk_list(items: List[str], size: int = 30) -> List[List[str]]:
    return [items[i : i + size] for i in range(0, len(items), size)]


def _format_bind_endpoint(bind_address: Optional[str], bind_port: int, default_host: str = "") -> str:
    """Format IPv4/IPv6/wildcard bind address + port safely (wrapping IPv6 literals in brackets)."""
    addr = (bind_address or "").strip()
    port = int(bind_port)
    if addr in ("", "0.0.0.0", "*"):
        return f"{default_host}:{port}" if default_host else str(port)
    if addr in ("::", "[::]"):
        return f"[::]:{port}"
    if ":" in addr and not addr.startswith("["):
        return f"[{addr}]:{port}"
    return f"{addr}:{port}"


def _haproxy_http_deny_line(deny_status: int, condition: str = "") -> str:
    cond_part = f" if {condition}" if condition else ""
    if deny_status == 444:
        return f"    http-request silent-drop{cond_part}"
    if deny_status == 404:
        return f"    http-request deny deny_status 404{cond_part}"
    return f"    http-request deny deny_status 403{cond_part}"


def build_haproxy_acl_lines(acl: Dict, mode: str) -> List[str]:
    """Render HAProxy L4 (tcp) or L7 (http) IP ACL directives with 30-CIDR chunking (Fail-Closed)."""
    if not acl or acl.get("effective_mode", "none") == "none":
        return []
    lines: List[str] = []
    if mode == "tcp":
        if acl["deny_cidrs"]:
            for chunk in _chunk_list(acl["deny_cidrs"], 30):
                lines.append(f"    acl openlb_block src {' '.join(chunk)}")
            lines.append("    tcp-request connection reject if openlb_block")
        if acl["effective_mode"] == "whitelist":
            if acl["allow_cidrs"]:
                for chunk in _chunk_list(acl["allow_cidrs"], 30):
                    lines.append(f"    acl openlb_allow src {' '.join(chunk)}")
                lines.append("    tcp-request connection reject if !openlb_allow")
            else:
                lines.append("    tcp-request connection reject")
        return lines

    path_cond = ""
    if acl["protected_paths"]:
        lines.append(f"    acl openlb_prot_path path_beg {' '.join(acl['protected_paths'])}")
        path_cond = "openlb_prot_path "
    d_st = acl["deny_status"]
    if acl["client_ip_source"] == "xff":
        if acl["trusted_proxies"]:
            for chunk in _chunk_list(acl["trusted_proxies"], 30):
                lines.append(f"    acl openlb_trusted_proxy src {' '.join(chunk)}")
            proxy_cond = "openlb_trusted_proxy"
        else:
            lines.append("    acl openlb_has_xff req.hdr(X-Forwarded-For) -m found")
            proxy_cond = "openlb_has_xff"
        if acl["deny_cidrs"]:
            for chunk in _chunk_list(acl["deny_cidrs"], 30):
                lines.append(f"    acl openlb_block_xff req.hdr_ip(X-Forwarded-For,-1) {' '.join(chunk)}")
                lines.append(f"    acl openlb_block_direct src {' '.join(chunk)}")
            lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}{proxy_cond} openlb_block_xff"))
            lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}!{proxy_cond} openlb_block_direct"))
        if acl["effective_mode"] == "whitelist":
            if acl["allow_cidrs"]:
                for chunk in _chunk_list(acl["allow_cidrs"], 30):
                    lines.append(f"    acl openlb_allow_xff req.hdr_ip(X-Forwarded-For,-1) {' '.join(chunk)}")
                    lines.append(f"    acl openlb_allow_direct src {' '.join(chunk)}")
                lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}{proxy_cond} !openlb_allow_xff"))
                lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}!{proxy_cond} !openlb_allow_direct"))
            else:
                lines.append(_haproxy_http_deny_line(d_st, path_cond.strip()))
    else:
        if acl["deny_cidrs"]:
            for chunk in _chunk_list(acl["deny_cidrs"], 30):
                lines.append(f"    acl openlb_block src {' '.join(chunk)}")
            lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}openlb_block"))
        if acl["effective_mode"] == "whitelist":
            if acl["allow_cidrs"]:
                for chunk in _chunk_list(acl["allow_cidrs"], 30):
                    lines.append(f"    acl openlb_allow src {' '.join(chunk)}")
                lines.append(_haproxy_http_deny_line(d_st, f"{path_cond}!openlb_allow"))
            else:
                lines.append(_haproxy_http_deny_line(d_st, path_cond.strip()))
    return lines


def _build_nginx_acl_directives(acl: Dict, listener_id: int, indent: str = "    ") -> List[str]:
    """Build Nginx server/location level IP access control directives (Fail-Closed for empty whitelist)."""
    if acl["effective_mode"] == "none":
        return []
    out: List[str] = []
    if acl["deny_status"] == 444:
        out.append(f"{indent}if ($openlb_acl_{listener_id} = 0) {{ return 444; }}")
        return out
    for ip in acl["deny_cidrs"]:
        out.append(f"{indent}deny {ip};")
    if acl["effective_mode"] == "whitelist":
        for ip in acl["allow_cidrs"]:
            out.append(f"{indent}allow {ip};")
        out.append(f"{indent}deny all;")
    if acl["deny_status"] == 404:
        out.append(f"{indent}error_page 403 =404 @openlb_acl_404;")
    return out


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_unified_diff(old_text: str, new_text: str, label: str = "config") -> str:
    diff_lines = difflib.unified_diff(
        (old_text or "").splitlines(),
        (new_text or "").splitlines(),
        fromfile=f"a/{label} (current)",
        tofile=f"b/{label} (staged)",
        lineterm="",
    )
    return "\n".join(diff_lines)


def _safe_ident(raw: str) -> str:
    """Convert arbitrary display names into safe ASCII config/file identifiers without Chinese collisions or '..' traversal."""
    s = (raw or "").strip()
    if not s:
        return "default"
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "_", s)
    cleaned = re.sub(r"\.{2,}", "_", cleaned).strip(".")
    if not cleaned or not re.search(r"[A-Za-z0-9]", cleaned):
        return f"id_{hashlib.sha256(s.encode('utf-8')).hexdigest()[:8]}"
    if any(ord(ch) > 127 for ch in s):
        return f"{cleaned}_{hashlib.sha256(s.encode('utf-8')).hexdigest()[:6]}"
    return cleaned


OPENLB_BEGIN_MARKER = "# >>> OPENLB MANAGED BEGIN"
OPENLB_END_MARKER = "# <<< OPENLB MANAGED END"


def render_haproxy_managed_sections(
    db: Session,
    cluster: LBCluster,
    exclude_ports: Optional[Set[int]] = None,
    exclude_names: Optional[Set[str]] = None,
    exclude_bindings: Optional[List[Dict]] = None,
) -> str:
    """Render OpenLB-managed HAProxy frontend/backend blocks (HAProxy 2.0+ compatible, mode-harmonized)."""
    ex_ports = exclude_ports or set()
    ex_names = exclude_names or set()

    pools = (
        db.query(UpstreamPool)
        .filter(UpstreamPool.cluster_id == cluster.id)
        .order_by(UpstreamPool.id.asc())
        .all()
    )
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id, ListenerRoute.enabled.is_(True))
        .order_by(ListenerRoute.id.asc())
        .all()
    )
    pool_map = {p.id: p for p in pools}
    cert_map = {c.id: c for c in db.query(SSLCertificate).all()}

    def _is_excluded_hap_lr(lr: ListenerRoute) -> bool:
        if lr.name in ex_names or f"fe_{_safe_ident(lr.name)}" in ex_names:
            return True
        if exclude_bindings is not None:
            return _haproxy_listener_overlaps_external(lr, exclude_bindings)
        return lr.bind_port in ex_ports

    active_listeners = [lr for lr in listeners if not _is_excluded_hap_lr(lr)]

    # Harmonize backend mode with referencing frontends so HAProxy never errors on TCP/HTTP mismatch
    pool_mode_overrides: Dict[int, str] = {}
    referenced_pool_ids: Set[int] = set()
    for lr in active_listeners:
        if lr.default_pool_id and lr.default_pool_id in pool_map:
            referenced_pool_ids.add(lr.default_pool_id)
            fe_mode = "tcp" if lr.protocol == "tcp" else "http"
            # If any referencing frontend is tcp, force tcp mode so HAProxy stays valid
            if lr.default_pool_id not in pool_mode_overrides or fe_mode == "tcp":
                pool_mode_overrides[lr.default_pool_id] = fe_mode

    lines: List[str] = []

    for lr in active_listeners:
        fe_name = f"fe_{_safe_ident(lr.name)}"
        mode = "tcp" if lr.protocol == "tcp" else "http"
        bind_parts = [_format_bind_endpoint(lr.bind_address, lr.bind_port, default_host="0.0.0.0")]
        if lr.protocol == "https":
            cert_obj = cert_map.get(lr.certificate_id) if lr.certificate_id else None
            cert_slug = _safe_ident(cert_obj.name) if cert_obj else "default"
            bind_parts.append(f"ssl crt /etc/haproxy/certs/{cert_slug}.pem")
            if lr.http2_enabled:
                bind_parts.append("alpn h2,http/1.1")
        if lr.proxy_protocol:
            bind_parts.append("accept-proxy")

        lines.append(f"frontend {fe_name}")
        lines.append(f"    bind {' '.join(bind_parts)}")
        lines.append(f"    mode {mode}")
        if mode == "tcp":
            lines.append("    option tcplog")
        else:
            lines.append("    option forwardfor")

        # IP Access Control (evaluated BEFORE ssl_redirect & rate limiting)
        acl = resolve_listener_acl(db, lr)
        lines.extend(build_haproxy_acl_lines(acl, mode))

        if mode == "http" and lr.ssl_redirect and lr.protocol == "http":
            lines.append("    http-request redirect scheme https code 301 unless { ssl_fc }")

        # Rate limit via stick-table
        if lr.rate_limit_rps > 0 and mode == "http":
            lines.append("    stick-table type ip size 100k expire 30s store http_req_rate(10s)")
            lines.append("    http-request track-sc0 src")
            lines.append(f"    http-request deny deny_status 429 if {{ sc_http_req_rate(0) gt {lr.rate_limit_rps * 10} }}")

        # Domain / path routing ACLs (actively bound to use_backend so restrictions take real effect)
        route_conds: List[str] = []
        if mode == "http" and lr.domains.strip():
            dom_list = " ".join(
                d.strip()
                for d in lr.domains.replace(",", " ").split()
                if d.strip() and d.strip() not in ("*", "_")
            )
            if dom_list:
                lines.append(f"    acl host_match req.hdr(host),field(1,:) -i {dom_list}")
                route_conds.append("host_match")
        if mode == "http" and lr.path_prefix.strip() and lr.path_prefix.strip() != "/":
            lines.append(f"    acl path_match path_beg {lr.path_prefix.strip()}")
            route_conds.append("path_match")

        if lr.acl_rules.strip():
            for rule_ln in lr.acl_rules.strip().splitlines():
                lines.append(f"    {rule_ln}")

        if lr.custom_directives.strip():
            for cust_ln in lr.custom_directives.strip().splitlines():
                lines.append(f"    {cust_ln}")

        if lr.default_pool_id and lr.default_pool_id in pool_map:
            be_name = f"be_{_safe_ident(pool_map[lr.default_pool_id].name)}"
            if route_conds and not lr.acl_rules.strip():
                lines.append(f"    use_backend {be_name} if {' '.join(route_conds)}")
                lines.append("    http-request deny deny_status 404")
            else:
                lines.append(f"    default_backend {be_name}")
        lines.append("")

    for pool in pools:
        if ex_names and pool.id not in referenced_pool_ids and (
            pool.name in ex_names or f"be_{_safe_ident(pool.name)}" in ex_names
        ):
            continue
        be_name = f"be_{_safe_ident(pool.name)}"
        mode = pool_mode_overrides.get(pool.id, "tcp" if pool.protocol == "tcp" else "http")
        algo_map = {
            "roundrobin": "roundrobin",
            "leastconn": "leastconn",
            "source": "source",
            "uri": "uri",
        }
        algo = algo_map.get(pool.balance_algo, "roundrobin")
        if mode == "tcp" and algo == "uri":
            algo = "roundrobin"

        lines.append(f"backend {be_name}")
        lines.append(f"    mode {mode}")
        lines.append(f"    balance {algo}")
        if pool.health_check_type == "http" and mode == "http":
            uri = pool.health_check_uri.strip() or "/"
            lines.append(f"    option httpchk GET {uri}")
            lines.append("    http-check expect rstatus (2|3)[0-9][0-9]")
        elif pool.health_check_type in ("tcp", "http") and mode == "tcp":
            lines.append("    option tcp-check")

        if pool.extra_options.strip():
            for opt_ln in pool.extra_options.strip().splitlines():
                lines.append(f"    {opt_ln}")

        servers = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == pool.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        for srv in servers:
            srv_ident = _safe_ident(srv.name)
            eff_weight = 0 if srv.state == "drain" else max(0, min(256, int(srv.weight or 0)))
            opts = [f"weight {eff_weight}"]
            if srv.maxconn > 0:
                opts.append(f"maxconn {srv.maxconn}")
            if srv.check_enabled and pool.health_check_type != "none":
                opts.append(
                    f"check inter {pool.health_check_interval}ms fall {pool.health_check_fall} rise {pool.health_check_rise}"
                )
            if srv.is_backup:
                opts.append("backup")
            if srv.state == "maint":
                opts.append("disabled")
            lines.append(f"    server {srv_ident} {srv.address}:{srv.port} {' '.join(opts)}")
        lines.append("")

    return "\n".join(lines).strip()


def merge_haproxy_managed_block(
    existing_main_cfg: str, managed_sections: str, fallback_full_cfg: str
) -> str:
    """Non-destructively inject OpenLB managed sections into existing haproxy.cfg while preserving host global/stats."""
    if not existing_main_cfg or not re.search(r"^\s*global\b", existing_main_cfg, re.MULTILINE):
        return fallback_full_cfg

    pattern = re.compile(
        rf"\n?{re.escape(OPENLB_BEGIN_MARKER)}.*?{re.escape(OPENLB_END_MARKER)}\n?",
        re.DOTALL,
    )
    base_clean = pattern.sub("\n", existing_main_cfg).rstrip()
    if not managed_sections.strip():
        return base_clean + "\n"

    return (
        f"{base_clean}\n\n"
        f"{OPENLB_BEGIN_MARKER}\n"
        f"{managed_sections.rstrip()}\n"
        f"{OPENLB_END_MARKER}\n"
    )


def render_haproxy_config(db: Session, cluster: LBCluster) -> str:
    """Render full standalone haproxy.cfg (used for preview & brand-new nodes without existing global block)."""
    header_lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Cluster: {cluster.name} ({cluster.environment})",
        f"# Revision: v{cluster.config_version}",
        "",
        "global",
        "    log /dev/log local0",
        "    log /dev/log local1 notice",
        "    maxconn 65535",
        "    stats socket /var/lib/haproxy/haproxy.sock mode 600 level admin expose-fd listeners",
        "    stats timeout 30s",
        "    master-worker",
        "    daemon",
        "    ssl-default-bind-ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384",
        "    ssl-default-bind-options ssl-min-ver TLSv1.2 no-tls-tickets",
    ]
    if cluster.global_custom_snippet.strip():
        for extra_ln in cluster.global_custom_snippet.strip().splitlines():
            header_lines.append(f"    {extra_ln}")

    header_lines.extend(
        [
            "",
            "defaults",
            "    log     global",
            "    mode    http",
            "    option  httplog",
            "    option  dontlognull",
            "    option  redispatch",
            "    retries 3",
            "    timeout connect 5s",
            "    timeout client  60s",
            "    timeout server  60s",
            "    timeout http-keep-alive 15s",
            "",
            "listen openlb_stats",
            "    bind 127.0.0.1:8404",
            "    mode http",
            "    stats enable",
            "    stats uri /stats",
            "    stats refresh 10s",
            "",
        ]
    )

    body = render_haproxy_managed_sections(db, cluster)
    if body:
        header_lines.append(OPENLB_BEGIN_MARKER)
        header_lines.append(body)
        header_lines.append(OPENLB_END_MARKER)

    return "\n".join(header_lines).rstrip() + "\n"


def render_nginx_configs(
    db: Session,
    cluster: LBCluster,
    exclude_ports: Optional[Set[int]] = None,
    exclude_upstreams: Optional[Set[str]] = None,
    exclude_bindings: Optional[List[Dict]] = None,
    exclude_listener_ids: Optional[Set[int]] = None,
) -> Tuple[str, str]:
    """Render modular Nginx L7 configs: (openlb_routes.conf, openlb_upstreams.conf)."""
    ex_ports = exclude_ports or set()
    ex_ups = exclude_upstreams or set()
    ex_ids = exclude_listener_ids or set()
    pools = (
        db.query(UpstreamPool)
        .filter(UpstreamPool.cluster_id == cluster.id)
        .order_by(UpstreamPool.id.asc())
        .all()
    )
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id, ListenerRoute.enabled.is_(True))
        .order_by(ListenerRoute.id.asc())
        .all()
    )
    pool_map = {p.id: p for p in pools}
    cert_map = {c.id: c for c in db.query(SSLCertificate).all()}

    def _is_excluded_ngx_l7(lr: ListenerRoute) -> bool:
        if lr.id in ex_ids:
            return True
        if exclude_bindings is not None:
            l7_ext = [b for b in exclude_bindings if (b.get("protocol") or "http").lower() != "tcp"]
            return _nginx_listener_overlaps_external(lr, l7_ext)
        return lr.bind_port in ex_ports

    active_l7 = [lr for lr in listeners if lr.protocol != "tcp" and not _is_excluded_ngx_l7(lr)]
    ref_l7_pools = {lr.default_pool_id for lr in active_l7 if lr.default_pool_id}

    up_lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Nginx Upstreams | Cluster: {cluster.name}",
        f"# Revision: v{cluster.config_version}",
        "",
    ]

    for pool in pools:
        if pool.protocol != "http" and pool.id not in ref_l7_pools:
            continue
        up_name = f"up_{_safe_ident(pool.name)}"
        if pool.name in ex_ups and pool.id not in ref_l7_pools:
            continue
        servers = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == pool.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        if not servers:
            if pool.id not in ref_l7_pools:
                continue
            # Emit a syntactically valid down placeholder so referencing proxy_pass never crashes `nginx -t`
            up_lines.append(f"upstream {up_name} {{")
            up_lines.append("    server 127.0.0.1:1 down;")
            up_lines.append("}")
            up_lines.append("")
            continue
        up_lines.append(f"upstream {up_name} {{")
        if pool.balance_algo == "leastconn":
            up_lines.append("    least_conn;")
        elif pool.balance_algo == "source":
            up_lines.append("    ip_hash;")
        elif pool.balance_algo == "uri":
            up_lines.append("    hash $request_uri consistent;")

        for srv in servers:
            raw_w = int(srv.weight or 0)
            flags = [f"weight={max(1, raw_w)}"]
            if pool.health_check_type != "none" and srv.check_enabled:
                fail_sec = max(1, pool.health_check_interval // 1000)
                flags.append(f"max_fails={pool.health_check_fall} fail_timeout={fail_sec}s")
            if srv.is_backup:
                flags.append("backup")
            if srv.state in ("maint", "drain") or raw_w == 0:
                flags.append("down")
            up_lines.append(f"    server {srv.address}:{srv.port} {' '.join(flags)};")

        if pool.keepalive_conns > 0:
            up_lines.append(f"    keepalive {pool.keepalive_conns};")
        if pool.extra_options.strip():
            for ex in pool.extra_options.strip().splitlines():
                up_lines.append(f"    {ex}")
        up_lines.append("}")
        up_lines.append("")

    route_lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Nginx Routes | Cluster: {cluster.name}",
        f"# Revision: v{cluster.config_version}",
        "",
    ]
    if cluster.global_custom_snippet.strip():
        route_lines.extend(cluster.global_custom_snippet.strip().splitlines())
        route_lines.append("")

    # Pre-resolve ACL policies for active L7 listeners and emit geo blocks when silent-drop (444) is used
    acl_by_lr: Dict[int, Dict] = {lr.id: resolve_listener_acl(db, lr) for lr in active_l7}
    emitted_geo = False
    for lr in active_l7:
        acl = acl_by_lr[lr.id]
        if acl["effective_mode"] != "none" and acl["deny_status"] == 444:
            emitted_geo = True
            route_lines.append(f"geo $openlb_acl_{lr.id} {{")
            if acl["effective_mode"] == "whitelist":
                route_lines.append("    default 0;")
                for ip in acl["allow_cidrs"]:
                    route_lines.append(f"    {ip} 1;")
                for ip in acl["deny_cidrs"]:
                    route_lines.append(f"    {ip} 0;")
            else:
                route_lines.append("    default 1;")
                for ip in acl["deny_cidrs"]:
                    route_lines.append(f"    {ip} 0;")
            route_lines.append("}")
            route_lines.append("")
    _ = emitted_geo

    # Rate limit zones
    for lr in active_l7:
        if lr.rate_limit_rps > 0:
            zone = f"rl_{_safe_ident(lr.name)}"
            route_lines.append(
                f"limit_req_zone $binary_remote_addr zone={zone}:10m rate={lr.rate_limit_rps}r/s;"
            )
    if any(lr.rate_limit_rps > 0 for lr in active_l7):
        route_lines.append("")

    def _append_nginx_location_body(target: List[str], lr_obj: ListenerRoute) -> None:
        if lr_obj.rate_limit_rps > 0:
            zone = f"rl_{_safe_ident(lr_obj.name)}"
            target.append(f"        limit_req zone={zone} burst={max(5, lr_obj.rate_limit_rps * 2)} nodelay;")

        if lr_obj.default_pool_id and lr_obj.default_pool_id in pool_map:
            up_name = f"up_{_safe_ident(pool_map[lr_obj.default_pool_id].name)}"
            target.append(f"        proxy_pass http://{up_name};")
            target.append("        proxy_http_version 1.1;")
            target.append("        proxy_set_header Host $host;")
            if lr_obj.proxy_protocol:
                target.append("        proxy_set_header X-Real-IP $proxy_protocol_addr;")
                target.append("        proxy_set_header X-Forwarded-For $proxy_protocol_addr;")
            else:
                target.append("        proxy_set_header X-Real-IP $remote_addr;")
                target.append("        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;")
            target.append("        proxy_set_header X-Forwarded-Proto $scheme;")
            if lr_obj.websocket_enabled:
                target.append("        proxy_set_header Upgrade $http_upgrade;")
                target.append('        proxy_set_header Connection "upgrade";')
            else:
                target.append('        proxy_set_header Connection "";')

        if lr_obj.custom_directives.strip():
            for cust in lr_obj.custom_directives.strip().splitlines():
                target.append(f"        {cust}")

    for lr in active_l7:
        acl = acl_by_lr[lr.id]
        listen_addr = _format_bind_endpoint(lr.bind_address, lr.bind_port)
        listen_flags = []
        if lr.protocol == "https":
            listen_flags.append("ssl")
            if lr.http2_enabled:
                listen_flags.append("http2")
        if lr.proxy_protocol:
            listen_flags.append("proxy_protocol")
        listen_directive = f"listen {listen_addr}" + (f" {' '.join(listen_flags)}" if listen_flags else "") + ";"

        server_names = " ".join(d.strip() for d in lr.domains.replace(",", " ").split() if d.strip()) or "_"
        route_lines.append("server {")
        route_lines.append(f"    {listen_directive}")
        route_lines.append(f"    server_name {server_names};")

        if lr.protocol == "https":
            cert_obj = cert_map.get(lr.certificate_id) if lr.certificate_id else None
            cert_slug = _safe_ident(cert_obj.name) if cert_obj else "default"
            route_lines.append(f"    ssl_certificate /etc/nginx/certs/{cert_slug}.fullchain.pem;")
            route_lines.append(f"    ssl_certificate_key /etc/nginx/certs/{cert_slug}.privkey.pem;")
            route_lines.append("    ssl_protocols TLSv1.2 TLSv1.3;")
            route_lines.append("    ssl_prefer_server_ciphers on;")

        if acl["effective_mode"] != "none" and acl["client_ip_source"] == "xff":
            for tp in (acl["trusted_proxies"] or ["127.0.0.1/32"]):
                route_lines.append(f"    set_real_ip_from {tp};")
            route_lines.append("    real_ip_header X-Forwarded-For;")
            route_lines.append("    real_ip_recursive on;")
        elif lr.proxy_protocol and acl["effective_mode"] != "none" and acl["trusted_proxies"]:
            for tp in acl["trusted_proxies"]:
                route_lines.append(f"    set_real_ip_from {tp};")
            route_lines.append("    real_ip_header proxy_protocol;")

        # Listener-wide ACL evaluated BEFORE ssl_redirect
        if acl["effective_mode"] != "none" and not acl["protected_paths"]:
            route_lines.extend(_build_nginx_acl_directives(acl, lr.id, indent="    "))

        if acl["effective_mode"] != "none" and acl["deny_status"] == 404:
            route_lines.append("    location @openlb_acl_404 {")
            route_lines.append("        return 404;")
            route_lines.append("    }")

        if lr.ssl_redirect and lr.protocol == "http":
            route_lines.append("    return 301 https://$host$request_uri;")
            route_lines.append("}")
            route_lines.append("")
            continue

        loc_path = lr.path_prefix.strip() or "/"
        main_loc_needs_acl = False

        # Path-scoped ACL: protect sensitive path prefixes while preventing duplicate location directives
        if acl["effective_mode"] != "none" and acl["protected_paths"]:
            for p_path in acl["protected_paths"]:
                if p_path.rstrip("/") == loc_path.rstrip("/"):
                    main_loc_needs_acl = True
                    continue
                route_lines.append(f"    location ^~ {p_path} {{")
                route_lines.extend(_build_nginx_acl_directives(acl, lr.id, indent="        "))
                _append_nginx_location_body(route_lines, lr)
                route_lines.append("    }")

        route_lines.append(f"    location {loc_path} {{")
        if main_loc_needs_acl:
            route_lines.extend(_build_nginx_acl_directives(acl, lr.id, indent="        "))
        _append_nginx_location_body(route_lines, lr)
        route_lines.append("    }")
        route_lines.append("}")
        route_lines.append("")

    return "\n".join(route_lines).rstrip() + "\n", "\n".join(up_lines).rstrip() + "\n"


def render_nginx_stream_config(
    db: Session,
    cluster: LBCluster,
    exclude_ports: Optional[Set[int]] = None,
    exclude_bindings: Optional[List[Dict]] = None,
    exclude_listener_ids: Optional[Set[int]] = None,
) -> str:
    """Render live Nginx L4 TCP stream config for conf.d/stream/openlb_stream.conf."""
    ex_ports = exclude_ports or set()
    ex_ids = exclude_listener_ids or set()
    pools = {
        p.id: p
        for p in db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).all()
    }

    def _is_excluded_ngx_tcp(lr: ListenerRoute) -> bool:
        if lr.id in ex_ids:
            return True
        if exclude_bindings is not None:
            tcp_ext = [b for b in exclude_bindings if (b.get("protocol") or "").lower() == "tcp"]
            return _nginx_listener_overlaps_external(lr, tcp_ext)
        return lr.bind_port in ex_ports

    tcp_listeners = [
        lr
        for lr in db.query(ListenerRoute)
        .filter(
            ListenerRoute.cluster_id == cluster.id,
            ListenerRoute.enabled.is_(True),
            ListenerRoute.protocol == "tcp",
        )
        .order_by(ListenerRoute.id.asc())
        .all()
        if not _is_excluded_ngx_tcp(lr)
    ]
    if not tcp_listeners:
        return "# Managed by OpenLB Control Plane | Nginx L4 Stream (No managed TCP listeners)\n"

    lines: List[str] = [
        f"# Managed by OpenLB Control Plane | Nginx L4 Stream | Cluster: {cluster.name}",
        f"# Revision: v{cluster.config_version}",
        "",
    ]
    emitted_pools: Set[int] = set()
    for lr in tcp_listeners:
        if lr.default_pool_id and lr.default_pool_id in pools and lr.default_pool_id not in emitted_pools:
            pool = pools[lr.default_pool_id]
            servers = (
                db.query(BackendServer)
                .filter(BackendServer.pool_id == pool.id)
                .order_by(BackendServer.id.asc())
                .all()
            )
            up_name = f"stream_{_safe_ident(pool.name)}"
            lines.append(f"upstream {up_name} {{")
            if pool.balance_algo == "leastconn":
                lines.append("    least_conn;")
            elif pool.balance_algo == "source":
                lines.append("    hash $remote_addr consistent;")
            if servers:
                for srv in servers:
                    raw_w = int(srv.weight or 0)
                    flags = [f"weight={max(1, raw_w)}"]
                    if pool.health_check_type != "none" and srv.check_enabled:
                        fail_sec = max(1, int(pool.health_check_interval or 3000) // 1000)
                        flags.append(f"max_fails={int(pool.health_check_fall or 3)} fail_timeout={fail_sec}s")
                    if srv.is_backup:
                        flags.append("backup")
                    if srv.state in ("maint", "drain") or raw_w == 0:
                        flags.append("down")
                    lines.append(f"    server {srv.address}:{srv.port} {' '.join(flags)};")
            else:
                lines.append("    server 127.0.0.1:1 down;")
            if pool.extra_options.strip():
                for ex in pool.extra_options.strip().splitlines():
                    lines.append(f"    {ex}")
            lines.append("}")
            lines.append("")
            emitted_pools.add(pool.id)

    for lr in tcp_listeners:
        if not lr.default_pool_id or lr.default_pool_id not in emitted_pools:
            continue
        up_name = f"stream_{_safe_ident(pools[lr.default_pool_id].name)}"
        bind_s = _format_bind_endpoint(lr.bind_address, lr.bind_port)
        pp_flag = " proxy_protocol" if lr.proxy_protocol else ""
        acl = resolve_listener_acl(db, lr)
        lines.append("server {")
        lines.append(f"    listen {bind_s}{pp_flag};")
        if acl["effective_mode"] != "none":
            for ip in acl["deny_cidrs"]:
                lines.append(f"    deny {ip};")
            if acl["effective_mode"] == "whitelist":
                for ip in acl["allow_cidrs"]:
                    lines.append(f"    allow {ip};")
                lines.append("    deny all;")
        lines.append(f"    proxy_pass {up_name};")
        lines.append("    proxy_connect_timeout 5s;")
        lines.append("    proxy_timeout 10m;")
        lines.append("}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def render_keepalived_config(
    cluster: LBCluster,
    role: str,
    priority: int,
    auth_pass: str = "openlb88",
) -> str:
    """Render production keepalived.conf with local LB health check script and full multi-VIP support."""
    proc_name = "haproxy" if cluster.engine == "haproxy" else "nginx"
    state = "MASTER" if role == "master" else "BACKUP"

    vip_list: List[str] = []
    seen_ips: Set[str] = set()
    try:
        raw_vips = json.loads(getattr(cluster, "vip_addresses_json", "[]") or "[]")
        if isinstance(raw_vips, list):
            for item in raw_vips:
                s = str(item or "").strip()
                if not s:
                    continue
                ip_part = s.split("/", 1)[0].strip()
                val = s if "/" in s else f"{ip_part}/{cluster.vip_cidr or 24}"
                if ip_part and ip_part not in seen_ips:
                    seen_ips.add(ip_part)
                    vip_list.append(val)
    except Exception:
        vip_list = []

    if cluster.vip_address:
        primary_ip = cluster.vip_address.strip()
        if primary_ip and primary_ip not in seen_ips:
            vip_list.insert(0, f"{primary_ip}/{cluster.vip_cidr or 24}")
            seen_ips.add(primary_ip)

    if not vip_list:
        vip_list = ["10.20.30.250/24"]

    vip_block = "\n        ".join(vip_list)
    iface = cluster.vrrp_interface or "eth0"
    router_id = cluster.vrrp_router_id or 51
    safe_pass = (auth_pass or "openlb88")[:8]

    return f"""# Managed by OpenLB Control Plane | Keepalived ({state}) | Cluster: {cluster.name}
global_defs {{
    router_id OPENLB_{_safe_ident(cluster.name).upper()}_{state}
    enable_script_security
    script_user root
}}

vrrp_script chk_{proc_name} {{
    script "/usr/bin/pgrep -x {proc_name}"
    interval 2
    weight -30
    fall 2
    rise 2
}}

vrrp_instance VI_{router_id} {{
    state {state}
    interface {iface}
    virtual_router_id {router_id}
    priority {priority}
    advert_int 1
    authentication {{
        auth_type PASS
        auth_pass {safe_pass}
    }}
    virtual_ipaddress {{
        {vip_block}
    }}
    track_script {{
        chk_{proc_name}
    }}
}}
"""


def parse_keepalived_conf(raw_cfg: str) -> Optional[Dict]:
    """Extract all VIPs, CIDR, VRID, interface, role, and priority from keepalived.conf."""
    if not raw_cfg or "vrrp_instance" not in raw_cfg:
        return None

    clean_lines = []
    for raw_ln in raw_cfg.splitlines():
        ln = raw_ln.strip()
        if not ln or ln.startswith("#") or ln.startswith("!"):
            continue
        # Strip inline comments
        ln = re.split(r"\s+[#!]", ln, maxsplit=1)[0].strip()
        if ln:
            clean_lines.append(ln)
    clean_text = "\n".join(clean_lines)

    vip_blocks = re.findall(r"virtual_ipaddress\s*\{([^}]*)\}", clean_text, re.DOTALL)
    if not vip_blocks:
        return None

    vip_entries: List[Tuple[str, int]] = []
    seen_ips: Set[str] = set()
    for blk in vip_blocks:
        for ln in blk.splitlines():
            m_ip = re.search(r"(\d+\.\d+\.\d+\.\d+)(?:/(\d+))?", ln)
            if m_ip:
                ip_str = m_ip.group(1)
                cidr_val = int(m_ip.group(2)) if m_ip.group(2) else 24
                if ip_str not in seen_ips:
                    seen_ips.add(ip_str)
                    vip_entries.append((ip_str, cidr_val))

    if not vip_entries:
        return None

    vip_address, vip_cidr = vip_entries[0]
    vip_addresses = [f"{ip}/{c}" for ip, c in vip_entries]

    m_iface = re.search(r"\binterface\s+(\S+)", clean_text)
    m_vrid = re.search(r"\bvirtual_router_id\s+(\d+)", clean_text)
    m_prio = re.search(r"\bpriority\s+(\d+)", clean_text)
    m_state = re.search(r"\bstate\s+(MASTER|BACKUP)", clean_text, re.IGNORECASE)

    return {
        "vip_address": vip_address,
        "vip_cidr": vip_cidr,
        "vip_addresses": vip_addresses,
        "vrrp_interface": m_iface.group(1) if m_iface else "eth0",
        "vrrp_router_id": int(m_vrid.group(1)) if m_vrid else 51,
        "vrrp_priority": int(m_prio.group(1)) if m_prio else 100,
        "role": "master" if (m_state and m_state.group(1).upper() == "MASTER") else "backup",
    }


def _strip_haproxy_managed_prefix(name: str, prefix: str) -> str:
    """Normalize OpenLB-generated `fe_` / `be_` prefixes to prevent recursive `be_be_*` duplication."""
    out = (name or "").strip()
    pat = rf"^(?:{re.escape(prefix)})+"
    stripped = re.sub(pat, "", out)
    return stripped or out


def parse_existing_haproxy_cfg(raw_cfg: str, ignore_openlb_managed: bool = False) -> Dict:
    """Parse existing haproxy.cfg (including merged `listen` blocks and conf.d files) into frontends & backends."""
    if ignore_openlb_managed and raw_cfg:
        managed_pat = re.compile(
            rf"{re.escape(OPENLB_BEGIN_MARKER)}.*?{re.escape(OPENLB_END_MARKER)}",
            re.DOTALL,
        )
        raw_cfg = managed_pat.sub("\n", raw_cfg)

    frontends: List[Dict] = []
    backends: List[Dict] = []
    section_type = ""
    default_mode = "http"
    current_fe: Optional[Dict] = None
    current_be: Optional[Dict] = None
    ignore_current = False
    in_openlb_managed = False

    for raw_line in raw_cfg.splitlines():
        line = raw_line.strip()
        if line == OPENLB_BEGIN_MARKER:
            in_openlb_managed = True
            continue
        if line == OPENLB_END_MARKER:
            in_openlb_managed = False
            continue
        if not line or line.startswith("#"):
            continue
        # Strip inline # comment outside quotes
        if " #" in line:
            line = line.split(" #", 1)[0].strip()

        m_sec = re.match(r"^(global|defaults|frontend|backend|listen)\s*(\S*)", line)
        if m_sec:
            section_type = m_sec.group(1)
            sec_name = m_sec.group(2).strip()
            current_fe = None
            current_be = None
            ignore_current = False

            low_name = sec_name.lower()
            if section_type in ("frontend", "listen") and low_name in (
                "stats",
                "openlb_stats",
                "prometheus",
                "haproxy_stats",
                "monitor",
            ):
                ignore_current = True
                continue

            if section_type == "frontend" and sec_name:
                fe_clean = (
                    _strip_haproxy_managed_prefix(sec_name, "fe_")
                    if in_openlb_managed or sec_name.startswith("fe_fe_")
                    else sec_name
                )
                current_fe = {
                    "name": fe_clean,
                    "bind_address": "0.0.0.0",
                    "bind_port": 0,
                    "protocol": default_mode,
                    "default_backend": "",
                    "ip_whitelist": "",
                    "ip_blacklist": "",
                    "acl_mode": "none",
                    "_src_acls": {},
                    "_allow_list": [],
                    "_deny_list": [],
                    "_ignore": False,
                }
                frontends.append(current_fe)
            elif section_type == "backend" and sec_name:
                be_clean = (
                    _strip_haproxy_managed_prefix(sec_name, "be_")
                    if in_openlb_managed or sec_name.startswith("be_be_")
                    else sec_name
                )
                current_be = {
                    "name": be_clean,
                    "protocol": default_mode,
                    "balance": "roundrobin",
                    "health_check_type": "none",
                    "health_check_uri": "/",
                    "servers": [],
                    "_ignore": False,
                }
                backends.append(current_be)
            elif section_type == "listen" and sec_name:
                current_be = {
                    "name": sec_name,
                    "protocol": default_mode,
                    "balance": "roundrobin",
                    "health_check_type": "none",
                    "health_check_uri": "/",
                    "servers": [],
                    "_ignore": False,
                }
                current_fe = {
                    "name": sec_name,
                    "bind_address": "0.0.0.0",
                    "bind_port": 0,
                    "protocol": default_mode,
                    "default_backend": sec_name,
                    "ip_whitelist": "",
                    "ip_blacklist": "",
                    "acl_mode": "none",
                    "_src_acls": {},
                    "_allow_list": [],
                    "_deny_list": [],
                    "_ignore": False,
                }
                backends.append(current_be)
                frontends.append(current_fe)
            continue

        if ignore_current:
            continue

        if section_type == "defaults":
            m_dm = re.match(r"^mode\s+(tcp|http)", line)
            if m_dm:
                default_mode = m_dm.group(1)
            continue

        # Detect internal stats or prometheus exporter directives inside any block
        if line.startswith("stats enable") or "prometheus-exporter" in line or line.startswith("stats uri"):
            if current_fe:
                current_fe["_ignore"] = True
            if current_be:
                current_be["_ignore"] = True
            continue

        if current_fe is not None:
            m_bind = re.match(r"^bind\s+(\S+)", line)
            if m_bind:
                addr_port = m_bind.group(1).rstrip(",")
                if ":" in addr_port:
                    b_host, b_port_s = addr_port.rsplit(":", 1)
                    b_host = b_host.strip().strip("[]")
                    if b_host in ("", "*"):
                        b_host = "0.0.0.0"
                    m_p = re.match(r"(\d+)", b_port_s)
                    if m_p:
                        p_num = int(m_p.group(1))
                        is_ssl_bind = bool(re.search(r"\bssl\b", line))
                        if current_fe["bind_port"] == 0:
                            current_fe["bind_port"] = p_num
                            current_fe["bind_address"] = b_host
                            if is_ssl_bind:
                                current_fe["protocol"] = "https"
                        elif p_num != current_fe["bind_port"]:
                            # Additional bind line in same frontend (e.g. 80 + 443 ssl): emit distinct listener entry
                            extra_fe = dict(current_fe)
                            extra_fe["name"] = f"{current_fe['name']}-{p_num}"
                            extra_fe["bind_address"] = b_host
                            extra_fe["bind_port"] = p_num
                            extra_fe["protocol"] = "https" if is_ssl_bind else current_fe["protocol"]
                            extra_fe["_src_acls"] = current_fe["_src_acls"]
                            extra_fe["_allow_list"] = current_fe["_allow_list"]
                            extra_fe["_deny_list"] = current_fe["_deny_list"]
                            frontends.append(extra_fe)
            elif line.startswith("mode "):
                mode_val = line.split()[1].lower()
                if mode_val == "tcp":
                    current_fe["protocol"] = "tcp"
                elif mode_val == "http" and current_fe["protocol"] != "https":
                    current_fe["protocol"] = "http"
            elif line.startswith("default_backend ") or line.startswith("use_backend "):
                parts = line.split()
                if len(parts) >= 2 and (line.startswith("default_backend") or not current_fe["default_backend"]):
                    raw_be = parts[1]
                    current_fe["default_backend"] = (
                        _strip_haproxy_managed_prefix(raw_be, "be_")
                        if in_openlb_managed or raw_be.startswith("be_be_")
                        else raw_be
                    )
            else:
                m_acl_src = re.match(r"^acl\s+(\S+)\s+(?:src|req\.hdr_ip\([^)]+\))\s+(.+)$", line)
                if m_acl_src:
                    acl_name = m_acl_src.group(1)
                    tokens = [t for t in m_acl_src.group(2).split() if not t.startswith("-")]
                    current_fe["_src_acls"].setdefault(acl_name, []).extend(tokens)
                else:
                    m_deny_if = re.match(
                        r"^(?:http-request\s+(?:deny|silent-drop)|tcp-request\s+connection\s+reject)\b.*\bif\s+(.+)$",
                        line,
                    )
                    if m_deny_if:
                        for cond_tok in m_deny_if.group(1).split():
                            if cond_tok.startswith("!"):
                                ref_name = cond_tok[1:]
                                if ref_name in current_fe["_src_acls"]:
                                    current_fe["_allow_list"].extend(current_fe["_src_acls"][ref_name])
                            elif cond_tok in current_fe["_src_acls"]:
                                current_fe["_deny_list"].extend(current_fe["_src_acls"][cond_tok])

        if current_be is not None:
            if line.startswith("mode "):
                mode_val = line.split()[1].lower()
                if mode_val in ("tcp", "http"):
                    current_be["protocol"] = mode_val
            elif line.startswith("balance "):
                algo = line.split()[1].lower()
                if algo in ("roundrobin", "leastconn", "source", "uri"):
                    current_be["balance"] = algo
            elif line.startswith("option httpchk"):
                current_be["health_check_type"] = "http"
                hc_parts = line.split()
                if len(hc_parts) >= 4:
                    current_be["health_check_uri"] = hc_parts[3]
                elif len(hc_parts) == 3 and hc_parts[2].startswith("/"):
                    current_be["health_check_uri"] = hc_parts[2]
            elif line.startswith("option tcp-check"):
                if current_be["health_check_type"] != "http":
                    current_be["health_check_type"] = "tcp"
            elif line.startswith("server "):
                parts = line.split()
                if len(parts) >= 3 and ":" in parts[2]:
                    if "check" in parts[3:] and current_be["health_check_type"] == "none":
                        current_be["health_check_type"] = "tcp"
                    srv_name = parts[1]
                    host_p = parts[2].rsplit(":", 1)
                    m_sp = re.match(r"(\d+)", host_p[1])
                    port = int(m_sp.group(1)) if m_sp else 80
                    weight = 100
                    m_w = re.search(r"\bweight\s+(\d+)", line)
                    if m_w:
                        weight = int(m_w.group(1))
                    state = "maint" if "disabled" in parts[3:] else "ready"
                    current_be["servers"].append(
                        {
                            "name": srv_name,
                            "address": host_p[0],
                            "port": port,
                            "weight": weight,
                            "state": state,
                            "is_backup": "backup" in parts[3:],
                        }
                    )

    for fe in frontends:
        allows = list(dict.fromkeys(fe.get("_allow_list") or []))
        denies = list(dict.fromkeys(fe.get("_deny_list") or []))
        if allows:
            fe["ip_whitelist"] = ", ".join(allows)
            fe["acl_mode"] = "whitelist"
        if denies:
            fe["ip_blacklist"] = ", ".join(denies)
            if not allows:
                fe["acl_mode"] = "blacklist"

    clean_frontends = [
        {k: v for k, v in fe.items() if not k.startswith("_")}
        for fe in frontends
        if not fe.get("_ignore") and fe.get("bind_port", 0) > 0
    ]
    referenced_bes = {fe["default_backend"] for fe in clean_frontends if fe.get("default_backend")}
    clean_backends = [
        {k: v for k, v in be.items() if not k.startswith("_")}
        for be in backends
        if not be.get("_ignore") and (be.get("servers") or be["name"] in referenced_bes)
    ]
    return {"frontends": clean_frontends, "backends": clean_backends}


def _strip_nginx_comments(raw_cfg: str) -> str:
    out: List[str] = []
    for raw_ln in raw_cfg.splitlines():
        s = raw_ln.strip()
        if not s or s.startswith("#"):
            continue
        idx = raw_ln.find("#")
        if idx > 0 and raw_ln[idx - 1].isspace():
            raw_ln = raw_ln[:idx]
        out.append(raw_ln)
    return "\n".join(out)


def _extract_brace_blocks(text: str, header_pattern: str) -> List[Tuple[re.Match, str]]:
    """Find blocks matching `header_pattern { ... }` with balanced nested braces."""
    results: List[Tuple[re.Match, str]] = []
    pos = 0
    regex = re.compile(header_pattern + r"\s*\{", re.MULTILINE)
    while True:
        m = regex.search(text, pos)
        if not m:
            break
        brace_start = m.end() - 1
        depth = 0
        end_idx = len(text)
        for i in range(brace_start, len(text)):
            ch = text[i]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end_idx = i
                    break
        body = text[brace_start + 1 : end_idx]
        results.append((m, body))
        pos = end_idx + 1
    return results


def parse_existing_nginx_conf(raw_cfg: str) -> Dict:
    """Parse existing Nginx http + stream upstream and server blocks into structured records."""
    clean_cfg = _strip_nginx_comments(raw_cfg)
    upstreams: List[Dict] = []
    servers: List[Dict] = []
    seen_upstreams: Dict[Tuple[bool, str], Dict] = {}

    def _parse_section(section_text: str, is_stream: bool) -> None:
        proto_default = "tcp" if is_stream else "http"
        for m_up, body in _extract_brace_blocks(section_text, r"\bupstream\s+([A-Za-z0-9_.-]+)"):
            raw_up_name = m_up.group(1)
            up_name = re.sub(r"^(?:up_|stream_)+", "", raw_up_name) or raw_up_name
            if (is_stream, up_name) in seen_upstreams:
                continue
            algo = "roundrobin"
            if "least_conn" in body:
                algo = "leastconn"
            elif "ip_hash" in body or re.search(r"\bhash\s+\$remote_addr", body):
                algo = "source"
            nodes = []
            for idx, m_srv in enumerate(re.finditer(r"\bserver\s+([^\s;]+)([^;]*);", body)):
                addr_port = m_srv.group(1)
                flags = m_srv.group(2)
                if ":" in addr_port:
                    host, port_str = addr_port.rsplit(":", 1)
                    port = int(port_str) if port_str.isdigit() else 80
                else:
                    host, port = addr_port, 80
                m_w = re.search(r"weight=(\d+)", flags)
                nodes.append(
                    {
                        "name": f"{up_name}-{idx + 1}",
                        "address": host.strip("[]"),
                        "port": port,
                        "weight": int(m_w.group(1)) if m_w else 100,
                        "state": "maint" if re.search(r"\bdown\b", flags) else "ready",
                        "is_backup": bool(re.search(r"\bbackup\b", flags)),
                    }
                )
            up_obj = {
                "name": up_name,
                "raw_name": raw_up_name,
                "protocol": proto_default,
                "balance": algo,
                "servers": nodes,
            }
            seen_upstreams[(is_stream, up_name)] = up_obj
            upstreams.append(up_obj)

        for _, body in _extract_brace_blocks(section_text, r"\bserver"):
            # Skip internal monitoring-only status blocks without proxy_pass
            if (
                "vhost_traffic_status_display" in body or "stub_status" in body
            ) and "proxy_pass" not in body:
                continue

            listen_matches = list(re.finditer(r"\blisten\s+([^;]+);", body))
            if not listen_matches:
                continue

            m_sname = re.search(r"\bserver_name\s+([^;]+);", body)
            domains = ""
            if m_sname:
                raw_doms = [
                    d.strip()
                    for d in m_sname.group(1).split()
                    if d.strip() and d.strip() not in ("_", "localhost")
                ]
                domains = ",".join(raw_doms)

            # Match both L7 `proxy_pass http(s)://target` and L4 stream `proxy_pass target;`
            target_up = ""
            m_l7 = re.search(r"\bproxy_pass\s+https?://([^/;\s]+)", body)
            m_l4 = re.search(r"\bproxy_pass\s+([A-Za-z0-9_.:-]+)\s*;", body) if is_stream else None
            raw_target = m_l7.group(1) if m_l7 else (m_l4.group(1) if m_l4 else "")

            # Strip nested location blocks cleanly using index spans instead of raw string replace
            loc_spans: List[Tuple[int, int]] = []
            for m_loc, loc_b in _extract_brace_blocks(body, r"\blocation\b[^{]*"):
                s_idx = m_loc.start()
                e_idx = m_loc.end() + len(loc_b) + 1
                loc_spans.append((s_idx, e_idx))
            if loc_spans:
                parts_top: List[str] = []
                cur_p = 0
                for s_i, e_i in sorted(loc_spans):
                    if s_i > cur_p:
                        parts_top.append(body[cur_p:s_i])
                    cur_p = max(cur_p, e_i)
                parts_top.append(body[cur_p:])
                top_body = "".join(parts_top)
            else:
                top_body = body

            allow_ips: List[str] = []
            deny_ips: List[str] = []
            has_deny_all = False
            for m_ad in re.finditer(r"\b(allow|deny)\s+([^;\s]+)\s*;", top_body):
                kind = m_ad.group(1).lower()
                val = m_ad.group(2).strip()
                if kind == "allow" and val != "all":
                    if val not in allow_ips:
                        allow_ips.append(val)
                elif kind == "deny":
                    if val == "all":
                        has_deny_all = True
                    elif val not in deny_ips:
                        deny_ips.append(val)
            acl_mode = "none"
            if allow_ips and has_deny_all:
                acl_mode = "whitelist"
            elif deny_ips:
                acl_mode = "blacklist"
            websocket = "Upgrade" in body or "upgrade" in body

            emitted_ports: Set[Tuple[str, int, str]] = set()
            for m_listen in listen_matches:
                lt = m_listen.group(1).strip()
                bind_addr = "0.0.0.0"
                port = 80
                m_v6 = re.search(r"\[([0-9a-fA-F:]+)\]:(\d+)", lt)
                if m_v6:
                    v6_h = m_v6.group(1)
                    bind_addr = "0.0.0.0" if v6_h == "::" else v6_h
                    port = int(m_v6.group(2))
                else:
                    m_ap = re.search(r"(?:(\d+\.\d+\.\d+\.\d+|\*):)?(\d+)", lt)
                    if m_ap:
                        if m_ap.group(1) and m_ap.group(1) != "*":
                            bind_addr = m_ap.group(1)
                        port = int(m_ap.group(2))

                proto = "tcp" if is_stream else ("https" if re.search(r"\bssl\b", lt) else "http")
                if (bind_addr, port, proto) in emitted_ports:
                    continue
                emitted_ports.add((bind_addr, port, proto))

                eff_target_up = target_up
                if raw_target:
                    if re.match(r"^\d+\.\d+\.\d+\.\d+(?::\d+)?$", raw_target):
                        if ":" in raw_target:
                            t_host, t_port_s = raw_target.rsplit(":", 1)
                            t_port = int(t_port_s) if t_port_s.isdigit() else 80
                        else:
                            t_host, t_port = raw_target, 80
                        syn_name = f"direct_{port}"
                        if (is_stream, syn_name) not in seen_upstreams:
                            up_obj = {
                                "name": syn_name,
                                "raw_name": syn_name,
                                "protocol": proto_default,
                                "balance": "roundrobin",
                                "servers": [
                                    {
                                        "name": f"{syn_name}-1",
                                        "address": t_host,
                                        "port": t_port,
                                        "weight": 100,
                                        "state": "ready",
                                        "is_backup": False,
                                    }
                                ],
                            }
                            seen_upstreams[(is_stream, syn_name)] = up_obj
                            upstreams.append(up_obj)
                        eff_target_up = syn_name
                    else:
                        eff_target_up = re.sub(r"^(?:up_|stream_)+", "", raw_target) or raw_target

                base_label = eff_target_up or (domains.split(",")[0] if domains else f"{proto}_{port}")
                lr_name = f"{base_label}-{port}" if str(port) not in base_label else base_label
                servers.append(
                    {
                        "name": lr_name,
                        "bind_address": bind_addr,
                        "bind_port": port,
                        "protocol": proto,
                        "domains": domains,
                        "upstream": eff_target_up,
                        "websocket_enabled": websocket,
                        "ip_whitelist": ", ".join(allow_ips) if acl_mode == "whitelist" else "",
                        "ip_blacklist": ", ".join(deny_ips),
                        "acl_mode": acl_mode,
                    }
                )

    stream_blocks = _extract_brace_blocks(clean_cfg, r"\bstream")
    http_blocks = _extract_brace_blocks(clean_cfg, r"\bhttp")

    if stream_blocks or http_blocks:
        for _, s_body in stream_blocks:
            _parse_section(s_body, is_stream=True)
        for _, h_body in http_blocks:
            _parse_section(h_body, is_stream=False)
        # Also parse any top-level snippet blocks outside `http {}` / `stream {}` (e.g. pasted conf.d file)
        stripped_top = clean_cfg
        for m_blk, b_body in stream_blocks + http_blocks:
            stripped_top = stripped_top.replace(b_body, "")
        if "upstream" in stripped_top or "server" in stripped_top:
            _parse_section(stripped_top, is_stream=False)
    else:
        # Snippet file: auto-detect stream if proxy_pass has no http://
        is_stream_snip = bool(
            re.search(r"\bproxy_pass\s+[A-Za-z0-9_.-]+\s*;", clean_cfg)
            and "http://" not in clean_cfg
            and "https://" not in clean_cfg
        )
        _parse_section(clean_cfg, is_stream=is_stream_snip)

    return {"upstreams": upstreams, "servers": servers}
