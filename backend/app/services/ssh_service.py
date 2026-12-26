"""Agentless SSH/SFTP engine driver: probe, drift detection, Runtime Socket drain, atomic canary publish, rollback, cert sync, and log tailing."""

from datetime import datetime, timezone
import io
import json
import logging
import posixpath
import re
import shlex
import threading
import time
from typing import Dict, List, Optional, Set, Tuple
import uuid

import paramiko
from sqlalchemy.orm import Session

from ..models import (
    AlertEvent,
    BackendServer,
    ConfigSnapshot,
    Credential,
    LBCluster,
    LBNode,
    ListenerRoute,
    PortMetricSample,
    SSLCertificate,
    UpstreamPool,
)
from .acl_service import resolve_listener_acl
from .cert_service import build_engine_cert_files
from .crypto_service import crypto_service
from .notify_service import dispatch_alert
from .renderer_service import (
    _safe_ident,
    build_haproxy_acl_lines,
    build_unified_diff,
    merge_haproxy_managed_block,
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
    parse_keepalived_conf,
    render_haproxy_config,
    render_haproxy_managed_sections,
    render_keepalived_config,
    render_nginx_configs,
    render_nginx_stream_config,
    sha256_text,
)

logging.getLogger("paramiko").setLevel(logging.CRITICAL)

_COUNTER_LOCK = threading.Lock()
_DISCOVERY_LOCK = threading.Lock()
_CLUSTER_LOCKS_GUARD = threading.Lock()
_CLUSTER_PUBLISH_LOCKS: Dict[int, threading.RLock] = {}
_COUNTER_CACHE: Dict[str, Tuple[float, int, int, int]] = {}
_SCALAR_COUNTER_CACHE: Dict[str, int] = {}


def _get_cluster_lock(cluster_id: int) -> threading.RLock:
    with _CLUSTER_LOCKS_GUARD:
        lock = _CLUSTER_PUBLISH_LOCKS.get(cluster_id)
        if lock is None:
            lock = threading.RLock()
            _CLUSTER_PUBLISH_LOCKS[cluster_id] = lock
        return lock


def prune_counter_caches(active_node_ids: Set[int], active_listener_ids: Set[int]) -> None:
    """Remove stale in-memory rate/delta cache entries for deleted nodes or listeners."""
    with _COUNTER_LOCK:
        for cache in (_COUNTER_CACHE, _SCALAR_COUNTER_CACHE):
            stale_keys = []
            for k in list(cache.keys()):
                parts = k.split(":")
                # Patterns: hap:{nid}:{lid}, hap:2xx:{nid}:{lid}, hap_total:{nid}, ngx_vts:5xx:{nid}, nic:{nid}
                nums = [int(p) for p in parts if p.isdigit()]
                if len(nums) >= 2:
                    if nums[0] not in active_node_ids or nums[1] not in active_listener_ids:
                        stale_keys.append(k)
                elif len(nums) == 1:
                    if nums[0] not in active_node_ids:
                        stale_keys.append(k)
            for sk in stale_keys:
                cache.pop(sk, None)


def _compute_scalar_delta(cache_key: str, current_val: int) -> int:
    """Return non-negative delta since previous sample for monotonic counters (preserves post-reload counts)."""
    val = max(0, int(current_val or 0))
    with _COUNTER_LOCK:
        prev = _SCALAR_COUNTER_CACHE.get(cache_key)
        _SCALAR_COUNTER_CACHE[cache_key] = val
    if prev is None:
        return 0
    if val < prev:
        # Counter reset due to daemon reload/restart: treat new count since reset as delta
        return val
    return val - prev


def _compute_delta_rates(
    cache_key: str, bin_bytes: int, bout_bytes: int, total_reqs: int = 0
) -> Tuple[float, float, int]:
    """Compute inbound Mbps, outbound Mbps, and delta QPS from monotonically increasing counters."""
    now_ts = time.monotonic()
    with _COUNTER_LOCK:
        prev = _COUNTER_CACHE.get(cache_key)
        _COUNTER_CACHE[cache_key] = (now_ts, bin_bytes, bout_bytes, total_reqs)
    if not prev:
        return 0.0, 0.0, 0
    dt = max(now_ts - prev[0], 0.5)
    d_in = bin_bytes if (0 <= bin_bytes < prev[1] and bin_bytes < 10_000_000_000) else max(0, bin_bytes - prev[1])
    d_out = bout_bytes if (0 <= bout_bytes < prev[2] and bout_bytes < 10_000_000_000) else max(0, bout_bytes - prev[2])
    d_req = total_reqs if (0 <= total_reqs < prev[3] and total_reqs < 100_000_000) else max(0, total_reqs - prev[3])
    in_mbps = round((d_in * 8.0) / (dt * 1_000_000.0), 2)
    out_mbps = round((d_out * 8.0) / (dt * 1_000_000.0), 2)
    qps = int(round(d_req / dt))
    return in_mbps, out_mbps, qps


def _ensure_ip_nonlocal_bind(client: paramiko.SSHClient) -> None:
    """Ensure Linux kernel allows binding Keepalived VIPs on backup nodes that do not currently hold the VIP."""
    cmd = (
        "if [ \"$(sysctl -n net.ipv4.ip_nonlocal_bind 2>/dev/null || echo 1)\" != \"1\" ]; then "
        "sysctl -w net.ipv4.ip_nonlocal_bind=1 >/dev/null 2>&1 || true; "
        "mkdir -p /etc/sysctl.d 2>/dev/null || true; "
        "echo 'net.ipv4.ip_nonlocal_bind = 1' > /etc/sysctl.d/99-openlb-nonlocal.conf 2>/dev/null || true; "
        "fi"
    )
    _exec(client, cmd, timeout=5)


def _safe_haproxy_reload_cmd(hap_bin: str, main_path: str) -> str:
    """Reload HAProxy cleanly without blindly sending SIGUSR2 to non-master-worker daemons."""
    q_bin = shlex.quote(hap_bin)
    q_cfg = shlex.quote(main_path)
    return (
        "systemctl reload haproxy 2>&1 || "
        "if p=$(pgrep -xo haproxy 2>/dev/null) && tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -Eq '(^| )(-W|-Ws)( |$)'; then "
        "kill -USR2 \"$p\" 2>&1; "
        f"else systemctl restart haproxy 2>&1 || ({q_bin} -f {q_cfg} -sf $(pgrep -x haproxy | tr '\\n' ' ') 2>&1); fi"
    )


def _haproxy_socket_cmd(sock_path: str, payload: str) -> str:
    """Build portable shell command to query HAProxy Unix socket via socat, nc -U, or python3."""
    safe_sock = sock_path.replace("'", "")
    safe_payload = payload.replace("'", "")
    return (
        f"if command -v socat >/dev/null 2>&1; then "
        f"printf '%s\\n' '{safe_payload}' | socat stdio '{safe_sock}' 2>/dev/null; "
        f"elif nc -h 2>&1 | grep -q -- '-U'; then "
        f"printf '%s\\n' '{safe_payload}' | nc -U -w 2 '{safe_sock}' 2>/dev/null; "
        f"elif command -v python3 >/dev/null 2>&1; then "
        f"python3 -c \"import socket; s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); "
        f"s.settimeout(2); s.connect('{safe_sock}'); s.sendall(b'{safe_payload}\\n'); "
        f"chunks=[]; "
        f"exec('while True:\\n d=s.recv(65536)\\n if not d: break\\n chunks.append(d)'); "
        f"print(b''.join(chunks).decode('utf-8','replace'))\" 2>/dev/null; "
        f"fi || true"
    )


def resolve_node_auth(db: Session, node: LBNode) -> Dict[str, Optional[str]]:
    username = node.ssh_user or "root"
    password = None
    private_key = None
    passphrase = None

    if node.auth_method == "credential" and node.credential_id:
        cred = db.get(Credential, node.credential_id)
        if cred:
            if cred.username:
                username = cred.username
            if cred.cred_type == "ssh_password":
                password = crypto_service.decrypt(cred.secret_enc)
            elif cred.cred_type == "ssh_key":
                private_key = crypto_service.decrypt(cred.secret_enc)
                passphrase = crypto_service.decrypt(cred.passphrase_enc)
    elif node.auth_method == "password":
        password = crypto_service.decrypt(node.password_enc)
    elif node.auth_method == "key":
        private_key = crypto_service.decrypt(node.private_key_enc)

    return {
        "username": username,
        "password": password,
        "private_key": private_key,
        "passphrase": passphrase,
    }


def _load_pkey(key_text: str, passphrase: Optional[str]) -> paramiko.PKey:
    for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
        try:
            return cls.from_private_key(io.StringIO(key_text), password=passphrase)
        except Exception:
            continue
    raise ValueError("Unsupported or invalid SSH private key format")


def _connect_node(db: Session, node: LBNode, timeout: int = 6) -> paramiko.SSHClient:
    auth = resolve_node_auth(db, node)
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    kwargs: Dict = {
        "hostname": node.address,
        "port": node.ssh_port or 22,
        "username": auth["username"] or "root",
        "timeout": timeout,
        "banner_timeout": timeout,
        "auth_timeout": timeout,
        "look_for_keys": False,
        "allow_agent": False,
    }
    if auth["private_key"]:
        kwargs["pkey"] = _load_pkey(auth["private_key"], auth["passphrase"])
    elif auth["password"]:
        kwargs["password"] = auth["password"]
    else:
        kwargs["look_for_keys"] = True

    client.connect(**kwargs)
    return client


def _exec(client: paramiko.SSHClient, cmd: str, timeout: int = 12) -> Tuple[int, str, str]:
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    code = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", errors="replace")
    err = stderr.read().decode("utf-8", errors="replace")
    return code, out, err


def _sftp_write_text(client: paramiko.SSHClient, remote_path: str, content: str, mode: int = 0o644) -> None:
    parent = posixpath.dirname(remote_path)
    if parent:
        _exec(client, f"mkdir -p {shlex.quote(parent)}", timeout=6)
    sftp = client.open_sftp()
    try:
        with sftp.file(remote_path, "wb") as fp:
            fp.write(content.encode("utf-8"))
        sftp.chmod(remote_path, mode)
    finally:
        sftp.close()


def _parse_haproxy_stat_csv(
    csv_text: str,
) -> Tuple[int, int, int, Dict[str, Dict], Dict[Tuple[str, str], Dict]]:
    """Parse HAProxy `show stat` CSV into aggregate metrics, per-frontend/backend stats, and per-server stats."""
    active_conns = 0
    req_rate = 0
    err_5xx = 0
    fe_stats: Dict[str, Dict] = {}
    be_stats: Dict[str, Dict] = {}
    srv_stats: Dict[Tuple[str, str], Dict] = {}

    headers: List[str] = []
    for raw_line in csv_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("# "):
            headers = [h.strip() for h in line[2:].split(",")]
            continue
        if not headers:
            continue
        cols = line.split(",")
        row = dict(zip(headers, cols))
        pxname = row.get("pxname", "")
        svname = row.get("svname", "")
        if svname == "FRONTEND":
            scur = int(row.get("scur") or 0)
            qps_rate = int(row.get("req_rate") or row.get("rate") or 0)
            cps_rate = int(row.get("rate") or 0)
            h2xx = int(row.get("hrsp_2xx") or 0)
            h3xx = int(row.get("hrsp_3xx") or 0)
            h4xx = int(row.get("hrsp_4xx") or 0)
            e5xx = int(row.get("hrsp_5xx") or 0)
            ereq = int(row.get("ereq") or 0)
            bin_b = int(row.get("bin") or 0)
            bout_b = int(row.get("bout") or 0)
            slim = int(row.get("slim") or 0)
            active_conns += scur
            req_rate += qps_rate
            err_5xx += e5xx
            fe_stats[pxname] = {
                "scur": scur,
                "rate": qps_rate,
                "cps": cps_rate,
                "hrsp_2xx": h2xx,
                "hrsp_3xx": h3xx,
                "hrsp_4xx": h4xx,
                "err_5xx": e5xx,
                "ereq": ereq,
                "bin": bin_b,
                "bout": bout_b,
                "slim": slim,
            }
        elif svname == "BACKEND":
            be_stats[pxname] = {
                "econ": int(row.get("econ") or 0),
                "wretr": int(row.get("wretr") or 0),
                "qcur": int(row.get("qcur") or 0),
                "ctime": int(row.get("ctime") or 0),
                "rtime": int(row.get("rtime") or 0),
                "ttime": int(row.get("ttime") or 0),
                "hrsp_2xx": int(row.get("hrsp_2xx") or 0),
                "hrsp_3xx": int(row.get("hrsp_3xx") or 0),
                "hrsp_4xx": int(row.get("hrsp_4xx") or 0),
                "err_5xx": int(row.get("hrsp_5xx") or 0),
            }
        elif svname not in ("BACKEND", "FRONTEND", ""):
            srv_stats[(pxname, svname)] = {
                "status": row.get("status", "UNKNOWN"),
                "scur": int(row.get("scur") or 0),
                "check_duration": int(row.get("check_duration") or row.get("rtime") or 0),
                "check_status": row.get("check_status", ""),
                "weight": int(row.get("weight") or 0),
                "bin": int(row.get("bin") or 0),
                "bout": int(row.get("bout") or 0),
            }
    if be_stats:
        fe_stats["__backends__"] = be_stats
    return active_conns, req_rate, err_5xx, fe_stats, srv_stats


def _parse_proc_net_dev_ext(text: str) -> Tuple[int, int, int, int]:
    """Sum rx_bytes, tx_bytes, rx_drop, tx_drop across non-loopback interfaces from /proc/net/dev."""
    rx_total = 0
    tx_total = 0
    rx_drop = 0
    tx_drop = 0
    for line in text.splitlines():
        if ":" not in line:
            continue
        iface, rest = line.split(":", 1)
        iface = iface.strip()
        if iface in ("lo", "") or iface.startswith("docker") or iface.startswith("veth"):
            continue
        parts = rest.split()
        if len(parts) >= 12:
            try:
                rx_total += int(parts[0])
                rx_drop += int(parts[3])
                tx_total += int(parts[8])
                tx_drop += int(parts[11])
            except ValueError:
                continue
    return rx_total, tx_total, rx_drop, tx_drop


def _parse_proc_net_dev(text: str) -> Tuple[int, int]:
    """Sum rx_bytes and tx_bytes across non-loopback interfaces from /proc/net/dev."""
    rx_total, tx_total, _, _ = _parse_proc_net_dev_ext(text)
    return rx_total, tx_total


def _parse_host_os_telemetry(raw_text: str) -> Dict:
    """Parse batched Linux host OS & kernel network telemetry payload."""
    sections: Dict[str, List[str]] = {}
    cur_sec = ""
    for line in (raw_text or "").splitlines():
        s = line.strip()
        if s.startswith("===SEC:") and s.endswith("==="):
            cur_sec = s[7:-3]
            sections.setdefault(cur_sec, [])
        elif cur_sec:
            sections[cur_sec].append(line)

    # 1. CPU & softirq % from 2 /proc/stat snapshots
    cpu_pct = 0.0
    cpu_si_pct = 0.0

    def _cpu_nums(lines: List[str]) -> Optional[List[int]]:
        for ln in lines:
            if ln.startswith("cpu "):
                toks = ln.split()[1:]
                vals = []
                for t in toks[:8]:
                    try:
                        vals.append(int(t))
                    except ValueError:
                        vals.append(0)
                while len(vals) < 8:
                    vals.append(0)
                return vals
        return None

    c1 = _cpu_nums(sections.get("CPU1", []))
    c2 = _cpu_nums(sections.get("CPU2", []))
    if c1 and c2:
        d = [max(0, b - a) for a, b in zip(c1, c2)]
        total_d = sum(d)
        if total_d > 0:
            idle_d = d[3] + d[4]
            cpu_pct = round(max(0.0, min(100.0, ((total_d - idle_d) / total_d) * 100.0)), 1)
            cpu_si_pct = round(max(0.0, min(100.0, (d[6] / total_d) * 100.0)), 1)

    # 2. Memory from /proc/meminfo
    mem_kv: Dict[str, int] = {}
    for ln in sections.get("MEM", []):
        m = re.match(r"^(\w+):\s+(\d+)", ln)
        if m:
            mem_kv[m.group(1)] = int(m.group(2))
    mem_total_kb = mem_kv.get("MemTotal", 0)
    mem_avail_kb = mem_kv.get(
        "MemAvailable",
        mem_kv.get("MemFree", 0) + mem_kv.get("Buffers", 0) + mem_kv.get("Cached", 0),
    )
    mem_used_kb = max(0, mem_total_kb - mem_avail_kb)
    mem_total_mb = int(round(mem_total_kb / 1024.0)) if mem_total_kb > 0 else 0
    mem_used_mb = int(round(mem_used_kb / 1024.0)) if mem_total_kb > 0 else 0
    mem_pct = round((mem_used_kb / mem_total_kb) * 100.0, 1) if mem_total_kb > 0 else 0.0

    # 3. Loadavg
    load_1m = 0.0
    load_5m = 0.0
    load_lines = sections.get("LOAD", [])
    if load_lines:
        lp = load_lines[0].split()
        if len(lp) >= 2:
            try:
                load_1m = round(float(lp[0]), 2)
                load_5m = round(float(lp[1]), 2)
            except ValueError:
                pass

    # 4. TCP connection states + established port counts from `ss -Htan`
    tcp_established = 0
    tcp_time_wait = 0
    tcp_syn_recv = 0
    estab_lines: List[str] = []
    for ln in sections.get("SS", []):
        parts = ln.split()
        if len(parts) < 4:
            continue
        st_tok = parts[0].upper()
        if st_tok == "ESTAB":
            tcp_established += 1
            estab_lines.append(ln)
        elif st_tok == "TIME-WAIT":
            tcp_time_wait += 1
        elif st_tok in ("SYN-RECV", "SYN_RECV"):
            tcp_syn_recv += 1

    # 5. nf_conntrack count / max
    ct_used = 0
    ct_max = 0
    ct_lines = [x.strip() for x in sections.get("CONNTRACK", []) if x.strip()]
    if ct_lines:
        cp = ct_lines[0].split()
        if len(cp) >= 2:
            try:
                ct_used = int(cp[0])
                ct_max = int(cp[1])
            except ValueError:
                pass

    # 6. Process FD used / limit
    fd_used = 0
    fd_limit = 0
    fd_lines = [x.strip() for x in sections.get("FD", []) if x.strip()]
    if fd_lines:
        fp = fd_lines[0].split()
        if len(fp) >= 2:
            try:
                fd_used = int(fp[0])
                fd_limit = int(fp[1])
            except ValueError:
                pass

    # 7. /proc/net/dev bytes & drops
    rx_bytes, tx_bytes, rx_drop, tx_drop = _parse_proc_net_dev_ext("\n".join(sections.get("NET", [])))

    return {
        "cpu_pct": cpu_pct,
        "cpu_si_pct": cpu_si_pct,
        "mem_pct": mem_pct,
        "mem_used_mb": mem_used_mb,
        "mem_total_mb": mem_total_mb,
        "load_1m": load_1m,
        "load_5m": load_5m,
        "tcp_established": tcp_established,
        "tcp_time_wait": tcp_time_wait,
        "tcp_syn_recv": tcp_syn_recv,
        "conntrack_used": ct_used,
        "conntrack_max": ct_max,
        "fd_used": fd_used,
        "fd_limit": fd_limit,
        "rx_bytes": rx_bytes,
        "tx_bytes": tx_bytes,
        "net_rx_drop": rx_drop,
        "net_tx_drop": tx_drop,
        "estab_port_conns": _parse_ss_port_conns("\n".join(estab_lines)),
    }


def _collect_host_os_telemetry(client: paramiko.SSHClient, engine: str) -> Dict:
    """Collect Linux CPU/softirq, memory, load, TCP states, conntrack, FD, and NIC metrics in a single SSH call."""
    proc_pat = "haproxy" if engine == "haproxy" else "nginx"
    cmd = (
        "echo '===SEC:CPU1==='; head -n 1 /proc/stat 2>/dev/null; "
        "sleep 0.2; "
        "echo '===SEC:CPU2==='; head -n 1 /proc/stat 2>/dev/null; "
        "echo '===SEC:MEM==='; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo 2>/dev/null; "
        "echo '===SEC:LOAD==='; cat /proc/loadavg 2>/dev/null; "
        "echo '===SEC:CONNTRACK==='; "
        "ct_c=$(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo 0); "
        "ct_m=$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null || echo 0); "
        "echo \"$ct_c $ct_m\"; "
        "echo '===SEC:FD==='; "
        f"fd_u=0; fd_l=0; for p in $(pgrep -x {proc_pat} 2>/dev/null); do "
        "c=$(ls -1 /proc/$p/fd 2>/dev/null | wc -l); fd_u=$((fd_u + c)); "
        "l=$(awk '/Max open files/{print $4}' /proc/$p/limits 2>/dev/null | head -n 1); "
        "if [ -n \"$l\" ] && [ \"$l\" -gt \"$fd_l\" ] 2>/dev/null; then fd_l=$l; fi; "
        "done; echo \"$fd_u $fd_l\"; "
        "echo '===SEC:NET==='; cat /proc/net/dev 2>/dev/null; "
        "echo '===SEC:SS==='; ss -Htan 2>/dev/null || true"
    )
    _, raw, _ = _exec(client, cmd, timeout=6)
    return _parse_host_os_telemetry(raw)


def _parse_ss_port_conns(text: str) -> Dict[int, int]:
    """Count established TCP connections grouped by local bind port from `ss -Htan state established`."""
    counts: Dict[int, int] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        # `ss -Htan state established` omits the State column (Recv-Q Send-Q Local Peer);
        # unfiltered `ss -Htan` includes State at index 0 (State Recv-Q Send-Q Local Peer).
        local_addr = parts[2] if parts[0].isdigit() else parts[3]
        m = re.search(r":(\d+)$", local_addr)
        if m:
            port = int(m.group(1))
            counts[port] = counts.get(port, 0) + 1
    return counts


def _record_port_samples(
    db: Session,
    cluster: LBCluster,
    node: LBNode,
    now: datetime,
    fe_stats: Dict[str, Dict],
    node_in_mbps: float,
    node_out_mbps: float,
    node_qps: int,
    node_conns: int,
    node_err_5xx: int,
    port_conns_map: Dict[int, int],
    node_extra: Optional[Dict] = None,
) -> None:
    """Persist per-listener port load/bandwidth/status-code/latency samples for real-time & time-series charts."""
    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id, ListenerRoute.enabled.is_(True))
        .all()
    )
    if not listeners:
        return

    # Strictly record from the live VIP holder in Keepalived HA clusters to prevent 1/N dilution or failover blackout
    if cluster.keepalived_enabled and cluster.vip_address:
        other_vip_online = any(
            n.vip_holder and n.status == "online" for n in cluster.nodes if n.id != node.id
        )
        if not node.vip_holder and other_vip_online:
            return
        if not node.vip_holder and not other_vip_online and node.role == "backup" and any(
            n.role == "master" and n.status == "online" for n in cluster.nodes if n.id != node.id
        ):
            return
    elif node.role == "backup" and any(
        n.role == "master" and n.status == "online" for n in cluster.nodes if n.id != node.id
    ):
        return

    be_stats_map: Dict[str, Dict] = fe_stats.get("__backends__", {}) if isinstance(fe_stats, dict) else {}
    pool_name_map = {p.id: p.name for p in cluster.pools}
    extra = node_extra or {}

    if cluster.engine == "haproxy" and fe_stats:
        for lr in listeners:
            key_a = f"fe_{_safe_ident(lr.name)}"
            st = fe_stats.get(key_a) or fe_stats.get(lr.name)
            if not st:
                port_suffix_re = re.compile(rf"(?:^|[_:-]){int(lr.bind_port)}$")
                for px, pval in fe_stats.items():
                    if px == "__backends__":
                        continue
                    if port_suffix_re.search(px):
                        st = pval
                        break
            p_name = pool_name_map.get(lr.default_pool_id or -1, "")
            be_st = None
            if p_name and be_stats_map:
                be_st = be_stats_map.get(f"be_{_safe_ident(p_name)}") or be_stats_map.get(p_name)
            if not be_st and be_stats_map:
                be_st = be_stats_map.get(f"be_{_safe_ident(lr.name)}") or be_stats_map.get(lr.name)

            if st:
                in_m, out_m, _ = _compute_delta_rates(
                    f"hap:{node.id}:{lr.id}", st["bin"], st["bout"], 0
                )
                scur = st["scur"]
                slim = st["slim"] or 2000
                load_pct = min(100, int(round((scur / max(slim, 1)) * 100)))
                if load_pct == 0 and (in_m + out_m) > 0:
                    load_pct = min(100, max(1, int(round((in_m + out_m) / 2.0))))

                raw_2xx = st.get("hrsp_2xx", 0) or (be_st.get("hrsp_2xx", 0) if be_st else 0)
                raw_3xx = st.get("hrsp_3xx", 0) or (be_st.get("hrsp_3xx", 0) if be_st else 0)
                raw_4xx = st.get("hrsp_4xx", 0) or (be_st.get("hrsp_4xx", 0) if be_st else 0)
                raw_5xx = st.get("err_5xx", 0) or (be_st.get("err_5xx", 0) if be_st else 0)
                raw_econ = (be_st.get("econ", 0) if be_st else 0) + st.get("ereq", 0)
                raw_wretr = be_st.get("wretr", 0) if be_st else 0

                d_2xx = _compute_scalar_delta(f"hap:2xx:{node.id}:{lr.id}", raw_2xx)
                d_3xx = _compute_scalar_delta(f"hap:3xx:{node.id}:{lr.id}", raw_3xx)
                d_4xx = _compute_scalar_delta(f"hap:4xx:{node.id}:{lr.id}", raw_4xx)
                d_5xx = _compute_scalar_delta(f"hap:5xx:{node.id}:{lr.id}", raw_5xx)
                d_econ = _compute_scalar_delta(f"hap:econ:{node.id}:{lr.id}", raw_econ)
                d_wretr = _compute_scalar_delta(f"hap:wretr:{node.id}:{lr.id}", raw_wretr)

                db.add(
                    PortMetricSample(
                        cluster_id=cluster.id,
                        listener_id=lr.id,
                        listener_name=lr.name,
                        bind_port=lr.bind_port,
                        protocol=lr.protocol,
                        in_mbps=in_m,
                        out_mbps=out_m,
                        qps=st["rate"],
                        cps=st.get("cps", st["rate"]),
                        active_conns=scur,
                        hrsp_2xx=d_2xx,
                        hrsp_3xx=d_3xx,
                        hrsp_4xx=d_4xx,
                        err_5xx=d_5xx,
                        conn_errors=d_econ,
                        retries=d_wretr,
                        queue_cur=be_st.get("qcur", 0) if be_st else 0,
                        ctime_ms=be_st.get("ctime", 0) if be_st else 0,
                        rtime_ms=be_st.get("rtime", 0) if be_st else 0,
                        ttime_ms=be_st.get("ttime", 0) if be_st else 0,
                        load_pct=load_pct,
                        sampled_at=now,
                    )
                )
                continue

            # Fallback zero/socket-unmatched sample
            p_conns = port_conns_map.get(lr.bind_port, 0)
            db.add(
                PortMetricSample(
                    cluster_id=cluster.id,
                    listener_id=lr.id,
                    listener_name=lr.name,
                    bind_port=lr.bind_port,
                    protocol=lr.protocol,
                    in_mbps=0.0,
                    out_mbps=0.0,
                    qps=0,
                    cps=0,
                    active_conns=p_conns,
                    err_5xx=0,
                    load_pct=min(100, int(round(p_conns / 20.0))) if p_conns > 0 else 0,
                    sampled_at=now,
                )
            )
    else:
        # Distribute node bandwidth proportionally across active listener ports by connection count,
        # and attribute HTTP-only metrics (QPS/status codes/rtime) strictly to enabled L7 HTTP/HTTPS listeners.
        port_listener_counts: Dict[int, int] = {}
        l7_listeners = [lr for lr in listeners if (lr.protocol or "http").lower() != "tcp"]
        l7_port_counts: Dict[int, int] = {}
        for lr in listeners:
            bp = int(lr.bind_port)
            port_listener_counts[bp] = port_listener_counts.get(bp, 0) + 1
            if (lr.protocol or "http").lower() != "tcp":
                l7_port_counts[bp] = l7_port_counts.get(bp, 0) + 1
        port_seen_idx: Dict[int, int] = {}
        total_unique_conns = sum(port_conns_map.get(bp, 0) for bp in port_listener_counts)
        total_l7_conns = sum(port_conns_map.get(bp, 0) for bp in l7_port_counts)
        n_count = max(len(listeners), 1)
        l7_count = max(len(l7_listeners), 1)
        node_cps = int(extra.get("cps", 0))
        node_2xx = int(extra.get("hrsp_2xx", 0))
        node_3xx = int(extra.get("hrsp_3xx", 0))
        node_4xx = int(extra.get("hrsp_4xx", 0))
        node_rtime = int(extra.get("rtime_ms", 0))
        for lr in listeners:
            bp = int(lr.bind_port)
            is_tcp = (lr.protocol or "http").lower() == "tcp"
            raw_p_conns = port_conns_map.get(bp, 0)
            share_n = port_listener_counts[bp]
            idx_in_port = port_seen_idx.get(bp, 0)
            port_seen_idx[bp] = idx_in_port + 1
            p_conns = (raw_p_conns // share_n) + (1 if idx_in_port < (raw_p_conns % share_n) else 0)
            bw_ratio = (p_conns / total_unique_conns) if total_unique_conns > 0 else (1.0 / n_count)
            in_m = round(node_in_mbps * bw_ratio, 2)
            out_m = round(node_out_mbps * bw_ratio, 2)
            if is_tcp:
                qps_v = 0
                cps_v = 0
                h2_v = h3_v = h4_v = h5_v = 0
                rt_v = 0
            else:
                l7_ratio = (p_conns / total_l7_conns) if total_l7_conns > 0 else (1.0 / l7_count)
                qps_v = int(round(node_qps * l7_ratio))
                cps_v = int(round(node_cps * l7_ratio))
                h2_v = int(round(node_2xx * l7_ratio))
                h3_v = int(round(node_3xx * l7_ratio))
                h4_v = int(round(node_4xx * l7_ratio))
                h5_v = int(round(node_err_5xx * l7_ratio))
                rt_v = node_rtime
            conns_v = p_conns
            load_pct = min(100, max(int(round(conns_v / 20.0)), int(round((in_m + out_m) / 2.5))))
            db.add(
                PortMetricSample(
                    cluster_id=cluster.id,
                    listener_id=lr.id,
                    listener_name=lr.name,
                    bind_port=lr.bind_port,
                    protocol=lr.protocol,
                    in_mbps=in_m,
                    out_mbps=out_m,
                    qps=qps_v,
                    cps=cps_v,
                    active_conns=conns_v,
                    hrsp_2xx=h2_v,
                    hrsp_3xx=h3_v,
                    hrsp_4xx=h4_v,
                    err_5xx=h5_v,
                    rtime_ms=rt_v,
                    ttime_ms=rt_v,
                    load_pct=load_pct,
                    sampled_at=now,
                )
            )


def _parse_nginx_stub_status(text: str) -> Tuple[int, int]:
    active = 0
    reqs = 0
    m_act = re.search(r"Active connections:\s*(\d+)", text)
    if m_act:
        active = int(m_act.group(1))
    m_req = re.search(r"^\s*(\d+)\s+(\d+)\s+(\d+)\s*$", text, re.MULTILINE)
    if m_req:
        reqs = int(m_req.group(3))
    return active, reqs


def format_clean_engine_version(engine: str, raw_ver: str) -> str:
    """Normalize verbose CLI version banners into clean display strings and strip shell errors."""
    txt = (raw_ver or "").strip()
    if not txt or "command not found" in txt.lower() or "no such file" in txt.lower():
        return ""
    if engine == "haproxy":
        m = re.search(r"HA-?Proxy\s+version\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)", txt, re.IGNORECASE)
        if m:
            return f"HAProxy {m.group(1)}"
    else:
        m_or = re.search(r"openresty/([0-9]+\.[0-9]+(?:\.[0-9.]+)?)", txt, re.IGNORECASE)
        if m_or:
            return f"OpenResty {m_or.group(1)}"
        m_tg = re.search(r"Tengine/([0-9]+\.[0-9]+(?:\.[0-9.]+)?)", txt, re.IGNORECASE)
        if m_tg:
            return f"Tengine {m_tg.group(1)}"
        m_ng = re.search(r"nginx/([0-9]+\.[0-9]+(?:\.[0-9]+)?)", txt, re.IGNORECASE)
        if m_ng:
            return f"Nginx {m_ng.group(1)}"
    first_ln = txt.splitlines()[0].strip()
    return first_ln[:80]


def _discover_remote_engine_env(client: paramiko.SSHClient, engine: str) -> Dict[str, str]:
    """Universal remote binary, config path, version, and service state auto-detector (works outside default $PATH)."""
    if engine == "haproxy":
        script = r"""
HAP_BIN=""
for p in $(pgrep -x haproxy 2>/dev/null); do
  exe=$(readlink -f /proc/$p/exe 2>/dev/null || true)
  if [ -n "$exe" ] && [ -x "$exe" ]; then HAP_BIN="$exe"; break; fi
done
if [ -z "$HAP_BIN" ]; then
  HAP_BIN=$(systemctl cat haproxy 2>/dev/null | sed -n 's/^ExecStart=[-@]*\([^ ;]*haproxy\).*/\1/p' | head -n 1)
fi
if [ -z "$HAP_BIN" ] || [ ! -x "$HAP_BIN" ]; then
  for c in "$(command -v haproxy 2>/dev/null)" /usr/sbin/haproxy /usr/local/sbin/haproxy /usr/local/haproxy/sbin/haproxy /opt/haproxy/sbin/haproxy /apps/haproxy/sbin/haproxy; do
    if [ -n "$c" ] && [ -x "$c" ]; then HAP_BIN="$c"; break; fi
  done
fi
ACTIVE=0
if systemctl is-active haproxy 2>/dev/null | grep -qx active || pgrep -x haproxy >/dev/null 2>&1; then
  ACTIVE=1
fi
MAIN_CFG=""
for p in $(pgrep -x haproxy 2>/dev/null); do
  cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-f"{print; exit} {prev=$0}')
  if [ -n "$cmd" ] && [ -f "$cmd" ]; then MAIN_CFG="$cmd"; break; fi
done
if [ -z "$MAIN_CFG" ]; then
  for cf in /etc/haproxy/haproxy.cfg /usr/local/haproxy/conf/haproxy.cfg /usr/local/etc/haproxy/haproxy.cfg; do
    if [ -f "$cf" ]; then MAIN_CFG="$cf"; break; fi
  done
fi
[ -z "$MAIN_CFG" ] && MAIN_CFG="/etc/haproxy/haproxy.cfg"
VER=""
if [ -n "$HAP_BIN" ] && [ -x "$HAP_BIN" ]; then
  VER=$("$HAP_BIN" -v 2>&1 | head -n 1)
fi
OTHER_ACTIVE=0
if systemctl is-active nginx 2>/dev/null | grep -qx active || pgrep -x nginx >/dev/null 2>&1; then
  OTHER_ACTIVE=1
fi
echo "BIN=$HAP_BIN"
echo "ACTIVE=$ACTIVE"
echo "MAIN_CFG=$MAIN_CFG"
echo "VER=$VER"
echo "OTHER_ACTIVE=$OTHER_ACTIVE"
"""
    else:
        script = r"""
NGX_BIN=""
for p in $(pgrep -f 'nginx: master' 2>/dev/null) $(pgrep -x nginx 2>/dev/null); do
  exe=$(readlink -f /proc/$p/exe 2>/dev/null || true)
  if [ -n "$exe" ] && [ -x "$exe" ]; then NGX_BIN="$exe"; break; fi
done
if [ -z "$NGX_BIN" ]; then
  NGX_BIN=$(ps -eo args 2>/dev/null | awk '/nginx: master process/ {for(i=1;i<=NF;i++) if ($i ~ /nginx$/) {print $i; exit}}')
fi
if [ -z "$NGX_BIN" ] || [ ! -x "$NGX_BIN" ]; then
  NGX_BIN=$(systemctl cat nginx openresty 2>/dev/null | sed -n 's/^ExecStart=[-@]*\([^ ;]*nginx\).*/\1/p' | head -n 1)
fi
if [ -z "$NGX_BIN" ] || [ ! -x "$NGX_BIN" ]; then
  for c in "$(command -v nginx 2>/dev/null)" /usr/sbin/nginx /usr/local/nginx/sbin/nginx /usr/local/openresty/nginx/sbin/nginx /usr/local/tengine/sbin/nginx /opt/nginx/sbin/nginx /apps/nginx/sbin/nginx /data/nginx/sbin/nginx; do
    if [ -n "$c" ] && [ -x "$c" ]; then NGX_BIN="$c"; break; fi
  done
fi
ACTIVE=0
if systemctl is-active nginx 2>/dev/null | grep -qx active || systemctl is-active openresty 2>/dev/null | grep -qx active || pgrep -x nginx >/dev/null 2>&1; then
  ACTIVE=1
fi
MAIN_CFG=""
for p in $(pgrep -f 'nginx: master' 2>/dev/null) $(pgrep -x nginx 2>/dev/null); do
  cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-c"{print; exit} {prev=$0}')
  if [ -n "$cmd" ] && [ -f "$cmd" ]; then MAIN_CFG="$cmd"; break; fi
done
VER=""
HAS_STREAM=0
HAS_REALIP=0
PREFIX_DIR=""
if [ -n "$NGX_BIN" ] && [ -x "$NGX_BIN" ]; then
  V_ALL=$("$NGX_BIN" -V 2>&1)
  VER=$(printf '%s\n' "$V_ALL" | grep -i 'version:' | head -n 1)
  if printf '%s\n' "$V_ALL" | grep -q -- '--with-stream'; then HAS_STREAM=1; fi
  if printf '%s\n' "$V_ALL" | grep -q -- '--with-http_realip_module'; then HAS_REALIP=1; fi
  PREFIX_DIR=$(printf '%s\n' "$V_ALL" | sed -n 's/.*--prefix=\([^ ]*\).*/\1/p' | head -n 1)
  if [ -z "$MAIN_CFG" ]; then
    CONF_ARG=$(printf '%s\n' "$V_ALL" | sed -n 's/.*--conf-path=\([^ ]*\).*/\1/p' | head -n 1)
    if [ -n "$CONF_ARG" ] && [ -f "$CONF_ARG" ]; then MAIN_CFG="$CONF_ARG"; fi
  fi
  if [ -z "$MAIN_CFG" ]; then
    MAIN_CFG=$("$NGX_BIN" -t 2>&1 | sed -n 's/.*configuration file \([^ ]*\) syntax.*/\1/p' | head -n 1)
  fi
fi
if [ -z "$MAIN_CFG" ]; then
  for cf in /usr/local/nginx/conf/nginx.conf /etc/nginx/nginx.conf /usr/local/openresty/nginx/conf/nginx.conf; do
    if [ -f "$cf" ]; then MAIN_CFG="$cf"; break; fi
  done
fi
[ -z "$MAIN_CFG" ] && MAIN_CFG="/etc/nginx/nginx.conf"
if [ -z "$PREFIX_DIR" ]; then
  PREFIX_DIR=$(dirname "$(dirname "$MAIN_CFG")")
fi
OTHER_ACTIVE=0
if systemctl is-active haproxy 2>/dev/null | grep -qx active || pgrep -x haproxy >/dev/null 2>&1; then
  OTHER_ACTIVE=1
fi
echo "BIN=$NGX_BIN"
echo "ACTIVE=$ACTIVE"
echo "MAIN_CFG=$MAIN_CFG"
echo "PREFIX=$PREFIX_DIR"
echo "HAS_STREAM=$HAS_STREAM"
echo "HAS_REALIP=$HAS_REALIP"
echo "VER=$VER"
echo "OTHER_ACTIVE=$OTHER_ACTIVE"
"""
    _, out, _ = _exec(client, script, timeout=8)
    info: Dict[str, str] = {}
    for ln in out.splitlines():
        if "=" in ln:
            k, v = ln.split("=", 1)
            info[k.strip()] = v.strip()
    return info


def detect_nginx_include_dirs(
    main_cfg_path: str, main_cfg_text: str, prefix_dir: str = ""
) -> Tuple[str, str, bool, bool]:
    """Parse nginx.conf top-level http{} and stream{} blocks to locate exact modular *.conf include dirs."""
    conf_base = posixpath.dirname(main_cfg_path or "/etc/nginx/nginx.conf")
    root_base = prefix_dir or posixpath.dirname(conf_base)
    skip_tokens = ("mime.types", "fastcgi", "uwsgi", "scgi", "koi-", "win-utf", "proxy_params")

    http_inc_dir = ""
    stream_inc_dir = ""
    has_http_inc = False
    has_stream_inc = False

    current_top = ""
    pending_top = ""
    depth = 0

    for raw_ln in (main_cfg_text or "").splitlines():
        ln = raw_ln.split("#", 1)[0].strip()
        if not ln:
            continue
        if depth == 0:
            m_blk = re.match(r"^(http|stream|events|mail)\b", ln)
            if m_blk:
                pending_top = m_blk.group(1)

        if depth == 1 and current_top in ("http", "stream"):
            for m_inc in re.finditer(r"\binclude\s+([^;]+);", ln):
                pat = m_inc.group(1).strip().strip("\"'")
                if any(tok in pat for tok in skip_tokens):
                    continue
                if pat.endswith("*.conf"):
                    raw_dir = pat[: -len("*.conf")].rstrip("/") or "."
                    if not posixpath.isabs(raw_dir):
                        cand1 = posixpath.normpath(posixpath.join(conf_base, raw_dir))
                        cand2 = posixpath.normpath(posixpath.join(root_base, raw_dir))
                        inc_dir = cand1 if not raw_dir.startswith("conf.d") or main_cfg_path.startswith("/etc/") else cand1
                        if raw_dir == "conf.d" and not main_cfg_path.startswith("/etc/") and root_base != conf_base:
                            # Nginx resolves relative includes against conf_base (dirname of nginx.conf)
                            inc_dir = cand1
                        else:
                            inc_dir = cand1
                        _ = cand2
                    else:
                        inc_dir = posixpath.normpath(raw_dir)
                    if current_top == "http" and not http_inc_dir:
                        http_inc_dir = inc_dir
                        has_http_inc = True
                    elif current_top == "stream" and not stream_inc_dir:
                        stream_inc_dir = inc_dir
                        has_stream_inc = True

        opens = ln.count("{")
        closes = ln.count("}")
        if depth == 0 and opens > 0 and pending_top:
            current_top = pending_top
            pending_top = ""
        depth = max(0, depth + opens - closes)
        if depth == 0:
            current_top = ""
            pending_top = ""

    if not http_inc_dir:
        if main_cfg_path.startswith("/etc/nginx"):
            http_inc_dir = "/etc/nginx/conf.d"
        else:
            http_inc_dir = posixpath.normpath(posixpath.join(root_base, "conf.d"))
    if not stream_inc_dir:
        stream_inc_dir = posixpath.normpath(posixpath.join(http_inc_dir, "stream"))

    return http_inc_dir, stream_inc_dir, has_http_inc, has_stream_inc


def rewrite_nginx_upstream_block(
    cfg_text: str,
    upstream_name: str,
    servers: List[BackendServer],
    balance_algo: Optional[str] = None,
    keepalive_conns: Optional[int] = None,
    is_stream: bool = False,
    pool: Optional[UpstreamPool] = None,
) -> Tuple[str, bool]:
    """Non-destructively sync server list, weights (weight=0 -> down), algo, health-check params, and keepalive inside an existing Nginx upstream block."""
    if not cfg_text or not upstream_name:
        return cfg_text, False

    m_head = re.search(
        rf"(^\s*upstream\s+{re.escape(upstream_name)}\s*\{{)",
        cfg_text,
        re.MULTILINE,
    )
    if not m_head:
        return cfg_text, False

    brace_open_idx = cfg_text.find("{", m_head.start())
    if brace_open_idx < 0:
        return cfg_text, False

    depth = 0
    brace_close_idx = -1
    for idx in range(brace_open_idx, len(cfg_text)):
        ch = cfg_text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                brace_close_idx = idx
                break
    if brace_close_idx < 0:
        return cfg_text, False

    inner = cfg_text[brace_open_idx + 1 : brace_close_idx]
    preserved_directives: List[str] = []
    existing_extra_by_ep: Dict[str, List[str]] = {}
    algo_directive_re = re.compile(r"^(?:least_conn|ip_hash|hash\s+[^;]+)\s*;$")
    keepalive_re = re.compile(r"^keepalive\s+\d+\s*;$")

    for raw_ln in inner.splitlines():
        stripped = raw_ln.strip()
        if not stripped:
            continue
        if stripped.startswith("#"):
            preserved_directives.append(f"    {stripped}")
            continue
        m_srv = re.match(r"^server\s+([^\s;]+)\s*([^;]*);", stripped)
        if m_srv:
            ep = m_srv.group(1).strip()
            rest_tokens = m_srv.group(2).split()
            extras = [
                t
                for t in rest_tokens
                if not t.startswith("weight=")
                and t not in ("down", "backup")
                and not (pool is not None and (t.startswith("max_fails=") or t.startswith("fail_timeout=")))
            ]
            existing_extra_by_ep[ep] = extras
            continue
        if balance_algo is not None and algo_directive_re.match(stripped):
            continue
        if keepalive_conns is not None and not is_stream and keepalive_re.match(stripped):
            continue
        preserved_directives.append(f"    {stripped}")

    new_lines: List[str] = []
    if balance_algo is not None:
        if balance_algo == "leastconn":
            new_lines.append("    least_conn;")
        elif balance_algo == "source":
            new_lines.append("    hash $remote_addr consistent;" if is_stream else "    ip_hash;")
        elif balance_algo == "uri" and not is_stream:
            new_lines.append("    hash $request_uri consistent;")
    new_lines.extend(preserved_directives)

    if servers:
        for srv in servers:
            ep = f"{srv.address}:{srv.port}"
            raw_w = int(srv.weight or 0)
            flags = [f"weight={max(1, raw_w)}"]
            if pool is not None and pool.health_check_type != "none" and srv.check_enabled:
                fail_sec = max(1, int(pool.health_check_interval or 3000) // 1000)
                flags.append(f"max_fails={int(pool.health_check_fall or 3)} fail_timeout={fail_sec}s")
            extras = existing_extra_by_ep.get(ep, [])
            if extras:
                flags.extend(extras)
            if srv.is_backup:
                flags.append("backup")
            if srv.state in ("maint", "drain") or raw_w == 0:
                flags.append("down")
            new_lines.append(f"    server {ep} {' '.join(flags)};")
    else:
        new_lines.append("    server 127.0.0.1:1 down;")

    if keepalive_conns is not None and not is_stream and int(keepalive_conns) > 0:
        new_lines.append(f"    keepalive {int(keepalive_conns)};")

    rebuilt_inner = "\n" + "\n".join(new_lines) + "\n"
    updated_cfg = cfg_text[: brace_open_idx + 1] + rebuilt_inner + cfg_text[brace_close_idx:]
    return updated_cfg, (updated_cfg != cfg_text)


def rewrite_haproxy_external_backend(
    cfg_text: str,
    pool: UpstreamPool,
    servers: List[BackendServer],
) -> Tuple[str, bool, bool]:
    """Non-destructively sync balance algo and server list/weights/ports/states inside an external HAProxy backend/listen section."""
    if not cfg_text or not pool or not pool.name:
        return cfg_text, False, False

    target_names = {pool.name.strip(), f"be_{_safe_ident(pool.name)}"}
    sec_re = re.compile(r"^[ \t]*(global|defaults|frontend|backend|listen)\b(.*)$")
    raw_lines = cfg_text.splitlines(keepends=True)

    sections: List[Tuple[str, str, List[str]]] = []
    cur_kind = ""
    cur_name = ""
    cur_buf: List[str] = []
    for ln in raw_lines:
        m = sec_re.match(ln)
        if m:
            if cur_buf:
                sections.append((cur_kind, cur_name, cur_buf))
            cur_kind = m.group(1)
            rest = m.group(2).strip()
            cur_name = rest.split()[0] if rest else ""
            cur_buf = [ln]
        else:
            cur_buf.append(ln)
    if cur_buf:
        sections.append((cur_kind, cur_name, cur_buf))

    matched = False
    changed = False
    out_parts: List[str] = []
    algo_map = {
        "roundrobin": "roundrobin",
        "leastconn": "leastconn",
        "source": "source",
        "uri": "uri",
    }
    target_algo = algo_map.get(pool.balance_algo, "roundrobin")

    for kind, name, buf in sections:
        if kind not in ("backend", "listen") or name not in target_names:
            out_parts.extend(buf)
            continue

        matched = True
        orig_sec = "".join(buf)
        eol = "\r\n" if (buf and buf[0].endswith("\r\n")) else "\n"
        sec_mode = "tcp" if pool.protocol == "tcp" else "http"
        for ln in buf[1:]:
            m_m = re.match(r"^[ \t]*mode[ \t]+(\S+)", ln)
            if m_m:
                sec_mode = m_m.group(1).strip().lower()
                break
        eff_algo = "roundrobin" if (sec_mode == "tcp" and target_algo == "uri") else target_algo

        has_explicit_hc_uri = hasattr(pool, "health_check_uri") and getattr(pool, "health_check_uri") is not None
        kept_lines: List[str] = [buf[0]]
        has_balance = False
        for ln in buf[1:]:
            st = ln.strip()
            if re.match(r"^server[ \t]+\S+[ \t]+\S+", st):
                continue
            if has_explicit_hc_uri and (
                re.match(r"^option[ \t]+(?:httpchk|tcp-check)\b", st) or re.match(r"^http-check\b", st)
            ):
                continue
            if re.match(r"^balance[ \t]+\S+", st):
                kept_lines.append(f"    balance {eff_algo}{eol}")
                has_balance = True
                continue
            kept_lines.append(ln)

        if not has_balance:
            kept_lines.append(f"    balance {eff_algo}{eol}")

        if has_explicit_hc_uri:
            if pool.health_check_type == "http" and sec_mode == "http":
                uri = str(getattr(pool, "health_check_uri", "/") or "/").strip() or "/"
                kept_lines.append(f"    option httpchk GET {uri}{eol}")
                kept_lines.append(f"    http-check expect rstatus (2|3)[0-9][0-9]{eol}")
            elif pool.health_check_type in ("tcp", "http") and sec_mode == "tcp":
                kept_lines.append(f"    option tcp-check{eol}")

        for srv in servers:
            srv_ident = _safe_ident(srv.name)
            opts = [f"weight {int(srv.weight or 0)}"]
            if (srv.maxconn or 0) > 0:
                opts.append(f"maxconn {int(srv.maxconn)}")
            if srv.check_enabled and pool.health_check_type != "none":
                opts.append(
                    f"check inter {pool.health_check_interval}ms fall {pool.health_check_fall} rise {pool.health_check_rise}"
                )
            if srv.is_backup:
                opts.append("backup")
            if srv.state == "maint":
                opts.append("disabled")
            elif srv.state == "drain":
                opts.append("weight 0")
            kept_lines.append(f"    server {srv_ident} {srv.address}:{srv.port} {' '.join(opts)}{eol}")

        new_sec = "".join(kept_lines)
        if new_sec != orig_sec:
            changed = True
        out_parts.append(new_sec)

    return "".join(out_parts), changed, matched


OPENLB_ACL_BEGIN = "# >>> OPENLB ACL BEGIN"
OPENLB_ACL_END = "# <<< OPENLB ACL END"
OPENLB_STATE_BEGIN = "# >>> OPENLB STATE BEGIN"
OPENLB_STATE_END = "# <<< OPENLB STATE END"


def rewrite_haproxy_external_section(
    cfg_text: str,
    listener: ListenerRoute,
    acl_lines: List[str],
    default_pool_name: Optional[str] = None,
    cert_slug: Optional[str] = None,
) -> Tuple[str, bool, bool]:
    """Non-destructively update bind address/port/ssl/proxy-protocol, default_backend, rate-limit/redirect, enabled state, and ACL block in an external HAProxy frontend/listen section.

    Returns (updated_text, changed, matched_section).
    """
    if not cfg_text or not listener or not listener.name:
        return cfg_text, False, False

    target_names = {
        listener.name.strip(),
        f"fe_{_safe_ident(listener.name)}",
    }
    sec_re = re.compile(r"^[ \t]*(global|defaults|frontend|backend|listen)\b(.*)$")
    raw_lines = cfg_text.splitlines(keepends=True)

    # Split file into top-level sections while preserving exact line endings and spacing
    sections: List[Tuple[str, str, List[str]]] = []
    cur_kind = ""
    cur_name = ""
    cur_buf: List[str] = []
    for ln in raw_lines:
        m = sec_re.match(ln)
        if m:
            if cur_buf:
                sections.append((cur_kind, cur_name, cur_buf))
            cur_kind = m.group(1)
            rest = m.group(2).strip()
            cur_name = rest.split()[0] if rest else ""
            cur_buf = [ln]
        else:
            cur_buf.append(ln)
    if cur_buf:
        sections.append((cur_kind, cur_name, cur_buf))

    matched = False
    changed = False
    out_parts: List[str] = []

    bind_host = (listener.bind_address or "0.0.0.0").strip()
    bind_port = int(listener.bind_port)

    for kind, name, buf in sections:
        if kind not in ("frontend", "listen") or name not in target_names:
            out_parts.extend(buf)
            continue

        matched = True
        orig_sec = "".join(buf)

        # Strip existing OpenLB-managed ACL and STATE blocks inside this section
        cleaned_lines: List[str] = []
        skip_mode = ""
        for ln in buf:
            st = ln.strip()
            if st == OPENLB_ACL_BEGIN:
                skip_mode = "acl"
                continue
            if skip_mode == "acl":
                if st == OPENLB_ACL_END:
                    skip_mode = ""
                continue
            if st == OPENLB_STATE_BEGIN:
                skip_mode = "state"
                continue
            if skip_mode == "state":
                if st == OPENLB_STATE_END:
                    skip_mode = ""
                continue
            cleaned_lines.append(ln)

        # Update first `bind <addr>:<port> [options]` and `default_backend` lines in-place
        bind_updated = False
        bind_idx = -1
        mode_idx = -1
        sec_mode = "tcp" if listener.protocol == "tcp" else "http"
        for idx, ln in enumerate(cleaned_lines):
            if idx == 0:
                continue
            st = ln.strip()
            if not st or st.startswith("#"):
                continue
            eol = "\r\n" if ln.endswith("\r\n") else "\n"
            if mode_idx < 0 and st.startswith("mode "):
                mode_idx = idx
                cleaned_lines[idx] = f"    mode {sec_mode}{eol}"
                continue
            if not bind_updated:
                m_b = re.match(r"^([ \t]*bind[ \t]+)(\S+)(.*)$", ln.rstrip("\r\n"))
                if m_b:
                    prefix, old_ep, trailing = m_b.group(1), m_b.group(2), m_b.group(3)
                    new_ep = f"{bind_host}:{bind_port}" if bind_host not in ("", "*") else f"*:{bind_port}"
                    if old_ep.startswith(":") and bind_host in ("", "0.0.0.0", "*"):
                        new_ep = f":{bind_port}"
                    # Sync proxy_protocol & SSL cert options cleanly while preserving custom tokens
                    clean_tail = re.sub(r"\baccept-proxy\b", "", trailing)
                    if listener.protocol == "https" and cert_slug:
                        clean_tail = re.sub(r"\bssl\s+crt\s+\S+", "", clean_tail)
                        clean_tail = re.sub(r"\balpn\s+\S+", "", clean_tail)
                        clean_tail = f" ssl crt /etc/haproxy/certs/{cert_slug}.pem" + (
                            " alpn h2,http/1.1" if listener.http2_enabled else ""
                        ) + " " + clean_tail
                    elif listener.protocol != "https":
                        clean_tail = re.sub(r"\bssl\s+crt\s+\S+", "", clean_tail)
                        clean_tail = re.sub(r"\balpn\s+\S+", "", clean_tail)
                    if listener.proxy_protocol:
                        clean_tail = clean_tail + " accept-proxy"
                    norm_tail = " ".join(clean_tail.split())
                    tail_str = f" {norm_tail}" if norm_tail else ""
                    cleaned_lines[idx] = f"{prefix}{new_ep}{tail_str}{eol}"
                    bind_updated = True
                    bind_idx = idx
                    continue
            if kind == "frontend" and default_pool_name is not None and st.startswith("default_backend "):
                old_be = st.split()[1] if len(st.split()) >= 2 else ""
                next_be = (
                    default_pool_name
                    if not old_be.startswith("be_")
                    else f"be_{_safe_ident(default_pool_name)}"
                )
                if next_be:
                    cleaned_lines[idx] = f"    default_backend {next_be}{eol}"

        # Determine insertion point for STATE and ACL/feature blocks (right after `mode`, else after `bind`, else after header)
        insert_idx = (mode_idx + 1) if mode_idx >= 0 else ((bind_idx + 1) if bind_idx >= 0 else 1)
        inject: List[str] = []
        state_lines: List[str] = []
        if not listener.enabled:
            state_lines.append("    disabled\n")
        if sec_mode == "http" and listener.ssl_redirect and listener.protocol == "http":
            state_lines.append("    http-request redirect scheme https code 301 unless { ssl_fc }\n")
        if sec_mode == "http" and (listener.rate_limit_rps or 0) > 0:
            state_lines.append("    stick-table type ip size 100k expire 30s store http_req_rate(10s)\n")
            state_lines.append("    http-request track-sc0 src\n")
            state_lines.append(
                f"    http-request deny deny_status 429 if {{ sc_http_req_rate(0) gt {int(listener.rate_limit_rps) * 10} }}\n"
            )
        if state_lines:
            inject.append(f"    {OPENLB_STATE_BEGIN}\n")
            inject.extend(state_lines)
            inject.append(f"    {OPENLB_STATE_END}\n")
        if acl_lines:
            inject.append(f"    {OPENLB_ACL_BEGIN}\n")
            for al in acl_lines:
                inject.append(f"{al}\n")
            inject.append(f"    {OPENLB_ACL_END}\n")

        if inject:
            cleaned_lines[insert_idx:insert_idx] = inject

        new_sec = "".join(cleaned_lines)
        if new_sec != orig_sec:
            changed = True
        out_parts.append(new_sec)

    return "".join(out_parts), changed, matched


def rewrite_nginx_external_server_block(
    cfg_text: str,
    bind_port: int,
    bind_address: str,
    acl_directives: List[str],
    match_pool_name: str = "",
    enabled: bool = True,
    is_stream: bool = False,
    domains: Optional[str] = None,
    proxy_protocol: Optional[bool] = None,
    protocol: Optional[str] = None,
) -> Tuple[str, bool, bool]:
    """Non-destructively update listen port/address, server_name, enabled/disabled state, and OpenLB ACL block inside an external Nginx server {} block.

    Matches accurately by domain / upstream pool / listen port so sibling virtual hosts on the same port are never cross-overwritten.
    Returns (updated_text, changed, matched).
    """
    if not cfg_text or not bind_port:
        return cfg_text, False, False

    pattern_acl = re.compile(
        rf"\n?[ \t]*{re.escape(OPENLB_ACL_BEGIN)}.*?{re.escape(OPENLB_ACL_END)}[ \t]*\n?",
        re.DOTALL,
    )
    pattern_state = re.compile(
        rf"\n?[ \t]*{re.escape(OPENLB_STATE_BEGIN)}.*?{re.escape(OPENLB_STATE_END)}[ \t]*\n?",
        re.DOTALL,
    )
    server_re = re.compile(r"\bserver\s*\{", re.MULTILINE)
    listen_port_re = re.compile(rf"\blisten\s+(?:[^\s;]*:)?{int(bind_port)}(?:\s|;)")
    pool_re = (
        re.compile(rf"\bproxy_pass\s+(?:https?://)?(?:up_|stream_)?{re.escape(match_pool_name)}(?:[/;\s]|$)")
        if match_pool_name
        else None
    )
    target_doms = {
        d.strip().lower()
        for d in (domains or "").replace(",", " ").split()
        if d.strip() and d.strip() not in ("*", "_", "localhost")
    }

    pos = 0
    matched = False
    changed = False
    out_parts: List[str] = []
    last_emit = 0

    new_listen_ep = (
        f"{bind_address}:{int(bind_port)}"
        if bind_address and bind_address not in ("0.0.0.0", "*")
        else str(int(bind_port))
    )

    # Pre-scan all server {} blocks so exact port+proto matches win over pool-only fallback (supports both multi-port disambiguation and in-place port changes)
    blocks: List[Tuple[int, int, str, bool, bool, bool, bool, Optional[re.Match]]] = []
    scan_pos = 0
    while True:
        m = server_re.search(cfg_text, scan_pos)
        if not m:
            break
        b_open = cfg_text.find("{", m.start())
        depth = 0
        b_close = -1
        for i in range(b_open, len(cfg_text)):
            if cfg_text[i] == "{":
                depth += 1
            elif cfg_text[i] == "}":
                depth -= 1
                if depth == 0:
                    b_close = i
                    break
        if b_close < 0:
            break
        inner = cfg_text[b_open + 1 : b_close]
        m_sn = re.search(r"\bserver_name\s+([^;]+);", inner)
        blk_doms = {
            d.strip().lower()
            for d in (m_sn.group(1).split() if m_sn else [])
            if d.strip() and d.strip() not in ("*", "_", "localhost")
        }
        has_port = bool(listen_port_re.search(inner))
        has_pool = bool(pool_re and pool_re.search(inner))
        m_first_listen = re.search(r"\blisten\s+([^;]+);", inner)
        blk_is_ssl = bool(m_first_listen and re.search(r"\bssl\b", m_first_listen.group(1)))
        proto_ok = True
        if not is_stream and protocol in ("http", "https"):
            proto_ok = (protocol == "https") == blk_is_ssl
        if not is_stream and domains is not None and (target_doms or blk_doms):
            if target_doms and blk_doms:
                dom_compatible = not target_doms.isdisjoint(blk_doms)
            else:
                dom_compatible = has_pool
        else:
            dom_compatible = True
        blocks.append((b_open, b_close, inner, proto_ok, dom_compatible, has_port, has_pool, m_sn))
        scan_pos = b_close + 1

    any_exact_port_match = any(
        proto_ok and dom_compatible and has_port
        for _, _, _, proto_ok, dom_compatible, has_port, _, _ in blocks
    )

    for b_open, b_close, inner, proto_ok, dom_compatible, has_port, has_pool, m_sn in blocks:
        if any_exact_port_match:
            is_match = proto_ok and dom_compatible and has_port
        else:
            is_match = proto_ok and dom_compatible and has_pool

        if is_match:
            matched = True
            cleaned_inner = pattern_state.sub("\n", pattern_acl.sub("\n", inner))

            # Update first `listen <addr:port> [flags];` line while preserving ssl / http2 flags and syncing proxy_protocol
            def _repl_listen(ml: re.Match) -> str:
                lead, rest = ml.group(1), ml.group(3)
                if proxy_protocol is not None:
                    rest = re.sub(r"\bproxy_protocol\b", "", rest)
                    if proxy_protocol:
                        rest = rest + " proxy_protocol"
                    norm_r = " ".join(rest.split())
                    rest = f" {norm_r}" if norm_r else ""
                return f"{lead}{new_listen_ep}{rest};"

            cleaned_inner = re.sub(
                r"([ \t]*listen[ \t]+)([^\s;]+)([^;]*);",
                _repl_listen,
                cleaned_inner,
                count=1,
            )

            if not is_stream and domains is not None:
                new_sn = " ".join(d.strip() for d in (domains or "").replace(",", " ").split() if d.strip()) or "_"
                if m_sn:
                    cleaned_inner = re.sub(
                        r"([ \t]*server_name[ \t]+)([^;]+);",
                        lambda ms: f"{ms.group(1)}{new_sn};",
                        cleaned_inner,
                        count=1,
                    )

            injected_blocks = ""
            if not enabled:
                stop_dir = "    deny all;" if is_stream else "    return 503;"
                injected_blocks += (
                    f"\n    {OPENLB_STATE_BEGIN}\n"
                    f"{stop_dir}\n"
                    f"    {OPENLB_STATE_END}\n"
                )
            if acl_directives:
                injected_blocks += (
                    f"\n    {OPENLB_ACL_BEGIN}\n"
                    + "\n".join(acl_directives)
                    + f"\n    {OPENLB_ACL_END}\n"
                )

            if injected_blocks:
                m_listen = re.search(r"([ \t]*listen\s+[^;]+;[ \t]*\n?)", cleaned_inner)
                if m_listen:
                    ins_at = m_listen.end()
                    new_inner = cleaned_inner[:ins_at] + injected_blocks + cleaned_inner[ins_at:]
                else:
                    new_inner = injected_blocks + cleaned_inner
            else:
                new_inner = cleaned_inner

            if new_inner != inner:
                out_parts.append(cfg_text[last_emit : b_open + 1])
                out_parts.append(new_inner)
                last_emit = b_close
                changed = True

    if not changed:
        return cfg_text, False, matched
    out_parts.append(cfg_text[last_emit:])
    return "".join(out_parts), True, matched


def rewrite_nginx_server_acl_block(
    cfg_text: str, bind_port: int, acl_directives: List[str]
) -> Tuple[str, bool]:
    """Backward-compatible wrapper to inject or remove OpenLB-managed ACL directives in an external Nginx server {} block."""
    updated, changed, _ = rewrite_nginx_external_server_block(
        cfg_text, bind_port, "0.0.0.0", acl_directives
    )
    return updated, changed


def _fetch_remote_lb_bundle(
    client: paramiko.SSHClient,
    engine: str,
    node: LBNode,
    env_info: Optional[Dict[str, str]] = None,
) -> Tuple[str, str]:
    """Fetch primary config (for SHA256) and full expanded config (including conf.d / stream) + auto-fix paths."""
    env = env_info or _discover_remote_engine_env(client, engine)
    if engine == "haproxy":
        detected_main = env.get("MAIN_CFG") or "/etc/haproxy/haproxy.cfg"
        if (not node.config_path or node.config_path == "/etc/haproxy/haproxy.cfg") and detected_main:
            node.config_path = detected_main
        cfg_file = node.config_path or detected_main
        _, primary_cfg, _ = _exec(client, f"cat {shlex.quote(cfg_file)} 2>/dev/null || true", timeout=8)
        extra_files, _, _ = _discover_haproxy_extra_files(client, cfg_file)
        extra_glob_cmd = (
            "for f in /etc/haproxy/conf.d/*.cfg /etc/haproxy/conf.d/*.conf; do "
            "[ -f \"$f\" ] && printf '\\n# --- FILE: %s ---\\n' \"$f\" && cat \"$f\"; "
            "done 2>/dev/null || true"
        )
        _, extra_cfg, _ = _exec(client, extra_glob_cmd, timeout=8)
        extra_parts = [primary_cfg or "", extra_cfg or ""]
        for ef in extra_files:
            if not ef.startswith("/etc/haproxy/conf.d/"):
                _, raw_ef, _ = _exec(client, f"cat {shlex.quote(ef)} 2>/dev/null || true", timeout=5)
                if raw_ef.strip():
                    extra_parts.append(raw_ef)
        full_cfg = "\n".join(extra_parts)

        # Auto-detect active HAProxy Unix admin socket from config or well-known paths
        detected_sock = ""
        for raw_ln in full_cfg.splitlines():
            ln = raw_ln.strip()
            if not ln or ln.startswith("#"):
                continue
            m_sk = re.match(r"^stats\s+socket\s+(\S+)", ln)
            if m_sk and m_sk.group(1).startswith("/"):
                detected_sock = m_sk.group(1)
                break
        check_sock_cmd = (
            f"for s in {shlex.quote(node.admin_socket or '')} {shlex.quote(detected_sock)} /var/lib/haproxy/haproxy.sock "
            f"/run/haproxy/admin.sock /var/run/haproxy.sock; do "
            f"[ -n \"$s\" ] && [ -S \"$s\" ] && echo \"$s\" && break; done 2>/dev/null || true"
        )
        _, found_sock, _ = _exec(client, check_sock_cmd, timeout=5)
        real_sock = found_sock.strip().splitlines()[0].strip() if found_sock.strip() else ""
        if real_sock and real_sock != node.admin_socket:
            node.admin_socket = real_sock
        return primary_cfg, full_cfg

    # Nginx: use discovered running nginx.conf & prefix to auto-align conf.d / stream / status endpoints
    main_cfg_path = env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
    prefix_dir = env.get("PREFIX") or posixpath.dirname(posixpath.dirname(main_cfg_path))
    _, main_cfg_raw, _ = _exec(client, f"cat {shlex.quote(main_cfg_path)} 2>/dev/null || true", timeout=6)
    http_inc_dir, stream_inc_dir, _, _ = detect_nginx_include_dirs(
        main_cfg_path, main_cfg_raw, prefix_dir
    )

    if not node.snippets_dir or (
        node.snippets_dir == "/etc/nginx/conf.d" and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.snippets_dir = http_inc_dir
    if not node.config_path or (
        node.config_path == "/etc/nginx/conf.d/openlb_routes.conf"
        and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.config_path = posixpath.join(node.snippets_dir, "openlb_routes.conf")

    cfg_target = node.config_path or main_cfg_path
    q_target = shlex.quote(cfg_target)
    q_main = shlex.quote(main_cfg_path)
    q_http = shlex.quote(http_inc_dir)
    q_stream = shlex.quote(stream_inc_dir)
    _, primary_cfg, _ = _exec(
        client,
        f"if [ -f {q_target} ]; then cat {q_target}; else cat {q_main}; fi 2>/dev/null || true",
        timeout=8,
    )

    # Expand main nginx.conf with included http & stream conf files in-place (excluding openlb_*.conf artifacts)
    sh_fallback = (
        f"(cat {q_main} 2>/dev/null; "
        f"printf '\\nhttp {{\\n'; for f in {q_http}/*.conf; do [ -f \"$f\" ] || continue; case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; cat \"$f\" && printf '\\n'; done; printf '}}\\n'; "
        f"if [ -d {q_stream} ]; then printf '\\nstream {{\\n'; for f in {q_stream}/*.conf; do [ -f \"$f\" ] || continue; case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; cat \"$f\" && printf '\\n'; done; printf '}}\\n'; fi) 2>/dev/null || true"
    )
    expand_py = f"""python3 -c '
import glob, os, re
main_p = {json.dumps(main_cfg_path)}
if not os.path.isfile(main_p):
    raise SystemExit(1)
base_d = os.path.dirname(main_p)
root_d = {json.dumps(prefix_dir)} or os.path.dirname(base_d)
txt = open(main_p, encoding="utf-8", errors="replace").read()
skip = ("mime.types", "fastcgi", "uwsgi", "scgi", "koi-", "win-utf")
def repl(m):
    pat = m.group(1).strip().strip("\\"\\x27")
    if any(k in pat for k in skip):
        return ""
    if not os.path.isabs(pat):
        c1 = os.path.join(base_d, pat)
        c2 = os.path.join(root_d, pat)
        pat = c1 if glob.glob(c1) else c2
    out = []
    for fp in sorted(glob.glob(pat)):
        bname = os.path.basename(fp)
        if os.path.isfile(fp) and not fp.endswith(".bak") and not bname.startswith("openlb_"):
            out.append(open(fp, encoding="utf-8", errors="replace").read())
    return "\\n".join(out)
print(re.sub(r"\\binclude\\s+([^;]+);", repl, txt))
' 2>/dev/null || {sh_fallback}"""
    _, full_cfg, _ = _exec(client, expand_py, timeout=10)
    if "vhost_traffic_status" in full_cfg and node.stub_status_url == "http://127.0.0.1/nginx_status":
        node.stub_status_url = "http://127.0.0.1/status/format/json"
    return primary_cfg, full_cfg


def _auto_detect_keepalived_and_vip(
    client: paramiko.SSHClient,
    cluster: LBCluster,
    node: LBNode,
    ip_out: str,
) -> bool:
    """Auto-detect running Keepalived VIP/VRID/interface/priority during initial onboarding without hijacking user edits."""
    ka_discover_cmd = r"""
KA_PIDS=$(pgrep -x keepalived 2>/dev/null || true)
if [ -n "$KA_PIDS" ]; then
  KA_CFG=""
  for p in $KA_PIDS; do
    cmd=$(tr '\0' '\n' < /proc/$p/cmdline 2>/dev/null | awk 'prev=="-f" || prev=="--use-file"{print; exit} {prev=$0}')
    if [ -n "$cmd" ] && [ -f "$cmd" ]; then KA_CFG="$cmd"; break; fi
  done
  if [ -z "$KA_CFG" ]; then
    for cf in /etc/keepalived/keepalived.conf /usr/local/keepalived/etc/keepalived/keepalived.conf /usr/local/etc/keepalived/keepalived.conf; do
      if [ -f "$cf" ]; then KA_CFG="$cf"; break; fi
    done
  fi
  [ -n "$KA_CFG" ] && cat "$KA_CFG" 2>/dev/null || true
fi
"""
    _, ka_raw, _ = _exec(client, ka_discover_cmd, timeout=5)
    ka = parse_keepalived_conf(ka_raw) if ka_raw.strip() else None
    allow_auto_enable = (
        (not cluster.keepalived_enabled)
        and (not (cluster.vip_address or "").strip())
        and int(cluster.config_version or 1) <= 1
    )
    detected_vips: List[str] = []
    if ka:
        if allow_auto_enable or node.last_checked_at is None:
            node.vrrp_priority = ka["vrrp_priority"]
        detected_vips = list(ka.get("vip_addresses") or [])
        if not detected_vips and ka.get("vip_address"):
            detected_vips = [f"{ka['vip_address']}/{ka.get('vip_cidr', 24)}"]

        if allow_auto_enable:
            cluster.keepalived_enabled = True
            cluster.vip_addresses_json = json.dumps(detected_vips)
            cluster.vip_address = ka["vip_address"]
            cluster.vip_cidr = ka["vip_cidr"]
            if ka.get("vrrp_interface"):
                cluster.vrrp_interface = ka["vrrp_interface"]
            if ka.get("vrrp_router_id"):
                cluster.vrrp_router_id = ka["vrrp_router_id"]
        elif cluster.keepalived_enabled:
            if detected_vips:
                cluster.vip_addresses_json = json.dumps(detected_vips)
            if not (cluster.vip_address or "").strip():
                cluster.vip_address = ka["vip_address"]
                cluster.vip_cidr = ka["vip_cidr"]
            if not (cluster.vrrp_interface or "").strip() and ka.get("vrrp_interface"):
                cluster.vrrp_interface = ka["vrrp_interface"]
    elif ip_out and (allow_auto_enable or cluster.keepalived_enabled):
        # Fallback: scan `ip -o -4 addr show` for secondary VIPs mounted on node's primary NIC
        primary_iface = ""
        parsed_ips: List[Tuple[str, str, int, bool]] = []
        for ln in ip_out.splitlines():
            m_ip = re.search(r"^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)/(\d+)", ln.strip())
            if not m_ip:
                continue
            iface, addr, cidr = m_ip.group(1), m_ip.group(2), int(m_ip.group(3))
            if iface.startswith(("lo", "docker", "veth", "br-", "cni", "flannel", "calico", "virbr")):
                continue
            is_sec = " secondary " in f" {ln} "
            parsed_ips.append((iface, addr, cidr, is_sec))
            if addr == node.address:
                primary_iface = iface

        sec_vips: List[Tuple[str, str, int]] = []
        for iface, sec_ip, sec_cidr, is_sec in parsed_ips:
            if sec_ip != node.address and (is_sec or (primary_iface and iface == primary_iface)):
                sec_vips.append((iface, sec_ip, sec_cidr))

        if sec_vips:
            detected_vips = [f"{ip}/{c}" for _, ip, c in sec_vips]
            if allow_auto_enable:
                cluster.keepalived_enabled = True
            if cluster.keepalived_enabled:
                cluster.vip_addresses_json = json.dumps(detected_vips)
                if not (cluster.vip_address or "").strip():
                    cluster.vrrp_interface, cluster.vip_address, cluster.vip_cidr = sec_vips[0]

    check_vip_ips: List[str] = []
    try:
        stored_vips = json.loads(cluster.vip_addresses_json or "[]")
        if isinstance(stored_vips, list):
            for v in stored_vips:
                ip_part = str(v).split("/")[0].strip()
                if ip_part and ip_part not in check_vip_ips:
                    check_vip_ips.append(ip_part)
    except Exception:
        pass
    if cluster.vip_address and cluster.vip_address not in check_vip_ips:
        check_vip_ips.insert(0, cluster.vip_address)

    holds_vip = False
    if cluster.keepalived_enabled and check_vip_ips and ip_out:
        holds_vip = any(
            re.search(rf"\binet\s+{re.escape(vip_ip)}(?:/\d+)?\b", ip_out)
            for vip_ip in check_vip_ips
        )

    if holds_vip:
        node.role = "master"
    elif ka:
        node.role = ka["role"]
    elif cluster.keepalived_enabled and cluster.vip_address:
        node.role = "backup"
    else:
        node.role = "standalone"

    return holds_vip


def reconcile_cluster_ha_state(db: Session, cluster_id: int) -> None:
    """Reconcile master/backup/standalone roles and VIP ownership consistently across all nodes in a cluster."""
    cluster = db.get(LBCluster, cluster_id)
    if not cluster:
        return
    nodes = (
        db.query(LBNode)
        .filter(LBNode.cluster_id == cluster_id)
        .order_by(LBNode.id.asc())
        .all()
    )
    if not nodes:
        return

    for n in nodes:
        if n.status == "offline":
            n.vip_holder = False

    if cluster.keepalived_enabled and cluster.vip_address:
        holders = [n for n in nodes if n.vip_holder and n.status != "offline"]
        if holders:
            active_master = sorted(
                holders, key=lambda n: (-int(n.vrrp_priority or 0), n.id)
            )[0]
            for n in nodes:
                if n.id == active_master.id:
                    n.role = "master"
                    n.vip_holder = True
                else:
                    n.role = "backup"
                    if len(holders) > 1:
                        n.vip_holder = False
        else:
            # No node currently holds the VIP on its NIC; keep highest-priority node as nominal master (vip_holder=False)
            nominal = sorted(
                nodes,
                key=lambda n: (
                    0 if n.status == "online" else 1,
                    -int(n.vrrp_priority or 0),
                    n.id,
                ),
            )[0]
            for n in nodes:
                n.vip_holder = False
                n.role = "master" if n.id == nominal.id else "backup"
    else:
        for n in nodes:
            n.vip_holder = False
            n.role = "standalone"

    db.commit()


def _norm_sync_addr(addr: Optional[str]) -> str:
    raw = (addr or "").strip()
    return "0.0.0.0" if raw in ("", "0.0.0.0", "*", "::", "[::]") else raw


def _norm_sync_domains(raw: Optional[str]) -> Tuple[str, ...]:
    if not raw:
        return ()
    return tuple(
        sorted(
            {
                t.strip().lower()
                for t in raw.replace(",", " ").split()
                if t.strip() and t.strip() not in ("*", "_", "localhost")
            }
        )
    )


def sync_discovered_routing(db: Session, cluster: LBCluster, raw_config: str) -> Dict[str, int]:
    """Idempotently merge discovered pools, backend servers, and listeners from raw HAProxy/Nginx config."""
    if not raw_config or not raw_config.strip():
        return {"created_pools": 0, "created_servers": 0, "created_listeners": 0}

    existing_pools = {
        p.name: p
        for p in db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).all()
    }
    existing_listeners = (
        db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).all()
    )
    existing_lr_names = {lr.name for lr in existing_listeners}
    existing_hap_bindings = {
        (_norm_sync_addr(lr.bind_address), int(lr.bind_port)): lr for lr in existing_listeners
    }
    existing_ngx_bindings = {
        (
            _norm_sync_addr(lr.bind_address),
            int(lr.bind_port),
            (lr.protocol or "http").lower(),
            _norm_sync_domains(lr.domains),
        ): lr
        for lr in existing_listeners
    }

    created_pools = 0
    created_servers = 0
    created_listeners = 0
    has_existing_rules = bool(existing_pools or existing_listeners)

    if cluster.engine == "haproxy":
        parsed = parse_existing_haproxy_cfg(raw_config, ignore_openlb_managed=has_existing_rules)
        for be in parsed["backends"]:
            base_be_name = re.sub(r"^(?:be_)+", "", be["name"]) or be["name"]
            pool = existing_pools.get(be["name"]) or existing_pools.get(base_be_name)
            if not pool:
                algo = (
                    be["balance"]
                    if be["balance"] in ("roundrobin", "leastconn", "source", "uri")
                    else "roundrobin"
                )
                discovered_hc = be.get("health_check_type") or ("tcp" if be["protocol"] == "tcp" else "tcp")
                if be["protocol"] == "tcp" and discovered_hc == "http":
                    discovered_hc = "tcp"
                pool = UpstreamPool(
                    cluster_id=cluster.id,
                    name=be["name"],
                    protocol=be["protocol"],
                    balance_algo=algo,
                    health_check_type=discovered_hc,
                    health_check_uri=be.get("health_check_uri") or "/",
                )
                db.add(pool)
                db.flush()
                existing_pools[pool.name] = pool
                created_pools += 1

            cur_srvs = {
                (s.address, s.port)
                for s in db.query(BackendServer).filter(BackendServer.pool_id == pool.id).all()
            }
            for srv in be["servers"]:
                if (srv["address"], srv["port"]) not in cur_srvs:
                    db.add(
                        BackendServer(
                            pool_id=pool.id,
                            name=srv["name"],
                            address=srv["address"],
                            port=srv["port"],
                            weight=max(0, min(1000, int(srv["weight"]))),
                            state=srv["state"],
                            is_backup=srv["is_backup"],
                        )
                    )
                    cur_srvs.add((srv["address"], srv["port"]))
                    created_servers += 1

        for fe in parsed["frontends"]:
            b_port = int(fe["bind_port"])
            b_addr = _norm_sync_addr(fe.get("bind_address", "0.0.0.0"))
            raw_def_be = fe.get("default_backend", "")
            base_def_be = re.sub(r"^(?:be_)+", "", raw_def_be) or raw_def_be
            target_pool = existing_pools.get(raw_def_be) or existing_pools.get(base_def_be)

            matched_lr = (
                existing_hap_bindings.get((b_addr, b_port))
                or existing_hap_bindings.get(("0.0.0.0", b_port))
            )
            if fe["name"] in existing_lr_names or matched_lr is not None:
                if matched_lr and not matched_lr.default_pool_id and target_pool:
                    matched_lr.default_pool_id = target_pool.id
                continue

            lr = ListenerRoute(
                cluster_id=cluster.id,
                name=fe["name"],
                protocol=fe["protocol"],
                bind_address=fe.get("bind_address", "0.0.0.0"),
                bind_port=b_port,
                default_pool_id=target_pool.id if target_pool else None,
                ip_whitelist=fe.get("ip_whitelist", ""),
                ip_blacklist=fe.get("ip_blacklist", ""),
                acl_mode=fe.get("acl_mode", "none"),
                enabled=True,
            )
            db.add(lr)
            existing_lr_names.add(lr.name)
            existing_hap_bindings[(b_addr, b_port)] = lr
            created_listeners += 1
    else:
        parsed = parse_existing_nginx_conf(raw_config)
        for up in parsed["upstreams"]:
            pool = existing_pools.get(up["name"])
            if not pool:
                proto = up.get("protocol", "http")
                pool = UpstreamPool(
                    cluster_id=cluster.id,
                    name=up["name"],
                    protocol=proto,
                    balance_algo=up["balance"],
                    health_check_type="tcp" if proto == "tcp" else "http",
                )
                db.add(pool)
                db.flush()
                existing_pools[pool.name] = pool
                created_pools += 1

            cur_srvs = {
                (s.address, s.port)
                for s in db.query(BackendServer).filter(BackendServer.pool_id == pool.id).all()
            }
            for srv in up["servers"]:
                if (srv["address"], srv["port"]) not in cur_srvs:
                    db.add(
                        BackendServer(
                            pool_id=pool.id,
                            name=srv["name"],
                            address=srv["address"],
                            port=srv["port"],
                            weight=max(0, min(1000, int(srv["weight"]))),
                            state=srv["state"],
                            is_backup=srv["is_backup"],
                        )
                    )
                    cur_srvs.add((srv["address"], srv["port"]))
                    created_servers += 1

        for site in parsed["servers"]:
            b_port = int(site["bind_port"])
            b_addr = _norm_sync_addr(site.get("bind_address", "0.0.0.0"))
            b_proto = (site.get("protocol") or "http").lower()
            b_doms = _norm_sync_domains(site.get("domains", ""))
            sig = (b_addr, b_port, b_proto, b_doms)
            wild_sig = ("0.0.0.0", b_port, b_proto, b_doms)
            if sig in existing_ngx_bindings or wild_sig in existing_ngx_bindings:
                continue

            base_name = site["name"]
            unique_name = base_name
            idx_suffix = 2
            while unique_name in existing_lr_names:
                dom_tag = b_doms[0].replace(".", "-") if b_doms else str(idx_suffix)
                cand = f"{base_name}-{dom_tag}" if idx_suffix == 2 and b_doms else f"{base_name}-{idx_suffix}"
                unique_name = cand[:120]
                idx_suffix += 1

            target_pool = existing_pools.get(site.get("upstream", ""))
            lr = ListenerRoute(
                cluster_id=cluster.id,
                name=unique_name,
                protocol=site["protocol"],
                bind_address=site.get("bind_address", "0.0.0.0"),
                bind_port=b_port,
                domains=site.get("domains", ""),
                default_pool_id=target_pool.id if target_pool else None,
                websocket_enabled=bool(site.get("websocket_enabled", False)),
                ip_whitelist=site.get("ip_whitelist", ""),
                ip_blacklist=site.get("ip_blacklist", ""),
                acl_mode=site.get("acl_mode", "none"),
                enabled=True,
            )
            db.add(lr)
            existing_lr_names.add(unique_name)
            existing_ngx_bindings[sig] = lr
            created_listeners += 1

    db.flush()
    return {
        "created_pools": created_pools,
        "created_servers": created_servers,
        "created_listeners": created_listeners,
    }


def _probe_nginx_backends_via_node(
    client: paramiko.SSHClient,
    db: Session,
    cluster: LBCluster,
    now: datetime,
    vts_upstreams: Optional[Dict] = None,
) -> None:
    """Actively probe backend server reachability & RTT from the active Nginx node + merge VTS stats."""
    all_servers: List[Tuple[UpstreamPool, BackendServer]] = []
    for pool in cluster.pools:
        for srv in pool.servers:
            all_servers.append((pool, srv))
    if not all_servers:
        return

    vts_map: Dict[Tuple[str, str], Dict] = {}
    if isinstance(vts_upstreams, dict):
        for zone_name, items in vts_upstreams.items():
            if not isinstance(items, list):
                continue
            for item in items:
                if isinstance(item, dict) and item.get("server"):
                    vts_map[(str(zone_name), str(item["server"]))] = item

    targets = [
        {"id": srv.id, "addr": srv.address, "port": int(srv.port)}
        for _, srv in all_servers
    ]
    probe_py = f"""python3 -c '
import concurrent.futures, json, socket, time
targets = {json.dumps(targets)}
def chk(t):
    t0 = time.monotonic()
    try:
        with socket.create_connection((t["addr"], t["port"]), timeout=1.2):
            ms = int(round((time.monotonic() - t0) * 1000))
            return str(t["id"]), {{"ok": True, "ms": max(1, ms), "reason": "TCP OK"}}
    except Exception as e:
        ms = int(round((time.monotonic() - t0) * 1000))
        return str(t["id"]), {{"ok": False, "ms": ms, "reason": type(e).__name__}}
with concurrent.futures.ThreadPoolExecutor(max_workers=min(16, max(1, len(targets)))) as ex:
    res = dict(ex.map(chk, targets))
print(json.dumps(res))
' 2>/dev/null || true"""
    _, raw_res, _ = _exec(client, probe_py, timeout=8)
    probe_map: Dict[str, Dict] = {}
    if raw_res.strip().startswith("{"):
        try:
            probe_map = json.loads(raw_res.strip().splitlines()[-1])
        except Exception:
            probe_map = {}

    for pool, srv in all_servers:
        ep = f"{srv.address}:{srv.port}"
        vts_info = (
            vts_map.get((pool.name, ep))
            or vts_map.get((f"up_{_safe_ident(pool.name)}", ep))
            or vts_map.get((f"stream_{_safe_ident(pool.name)}", ep))
        )
        p_info = probe_map.get(str(srv.id))

        if srv.state == "maint":
            srv.runtime_status = "MAINT"
        elif srv.state == "drain":
            srv.runtime_status = "DRAIN"
        elif vts_info and vts_info.get("down") is True:
            srv.runtime_status = "MAINT"
        elif p_info is not None:
            srv.runtime_status = "UP" if p_info.get("ok") else "DOWN"
            srv.check_duration_ms = int(p_info.get("ms", 0))
            srv.last_check_reason = str(p_info.get("reason", ""))[:60]
        elif vts_info is not None:
            srv.runtime_status = "UP"
            srv.check_duration_ms = int(vts_info.get("responseMsec", 0) or 0)
            srv.last_check_reason = "VTS OK"

        if vts_info and srv.check_duration_ms == 0 and vts_info.get("responseMsec"):
            srv.check_duration_ms = int(vts_info.get("responseMsec", 0))
        srv.updated_at = now


def probe_node(db: Session, node: LBNode, force_sync_routing: bool = False) -> Dict:
    """Inspect remote HAProxy/Nginx node, auto-detect binary/version/VIP/configs, and sample live telemetry."""
    cluster = db.get(LBCluster, node.cluster_id)
    if not cluster:
        return {"id": node.id, "status": "error", "error": "Cluster not found"}

    now = datetime.now(timezone.utc)
    try:
        client = _connect_node(db, node, timeout=6)
    except Exception as exc:
        node.status = "offline"
        node.service_active = False
        node.vip_holder = False
        node.active_conns = 0
        node.req_rate = 0
        node.err_5xx_count = 0
        node.in_mbps = 0.0
        node.out_mbps = 0.0
        node.cpu_pct = 0.0
        node.cpu_si_pct = 0.0
        node.mem_pct = 0.0
        node.load_1m = 0.0
        node.load_5m = 0.0
        node.last_error = str(exc)[:480]
        node.last_checked_at = now
        db.commit()
        reconcile_cluster_ha_state(db, cluster.id)
        return {"id": node.id, "name": node.name, "status": "offline", "error": str(exc)}

    try:
        engine = cluster.engine
        env_info = _discover_remote_engine_env(client, engine)

        # Auto-correct cluster engine if user created a brand-new 1-node empty cluster with the opposite engine selected
        if not env_info.get("BIN") and env_info.get("OTHER_ACTIVE") == "1":
            with _DISCOVERY_LOCK:
                db.refresh(cluster)
                node_cnt = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).count()
                lr_cnt = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).count()
                pl_cnt = db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).count()
                if node_cnt <= 1 and lr_cnt == 0 and pl_cnt == 0:
                    flipped = "nginx" if engine == "haproxy" else "haproxy"
                    cluster.engine = flipped
                    engine = flipped
                    node.config_path = (
                        "/etc/haproxy/haproxy.cfg"
                        if flipped == "haproxy"
                        else "/etc/nginx/conf.d/openlb_routes.conf"
                    )
                    db.commit()
                    env_info = _discover_remote_engine_env(client, engine)

        bin_path = env_info.get("BIN", "")
        is_active = env_info.get("ACTIVE") == "1" and bool(bin_path)
        clean_ver = format_clean_engine_version(engine, env_info.get("VER", ""))
        engine_label = "HAProxy" if engine == "haproxy" else "Nginx"

        # Auto-detect Keepalived VIP & check current VIP ownership
        _, ip_out, _ = _exec(client, "ip -o -4 addr show 2>/dev/null || ip -o addr show 2>/dev/null", timeout=6)
        prev_holder = node.vip_holder
        had_prev_check = node.last_checked_at is not None
        vip_holder = _auto_detect_keepalived_and_vip(client, cluster, node, ip_out)
        if cluster.keepalived_enabled and cluster.vip_address and had_prev_check and prev_holder != vip_holder:
            if prev_holder and not vip_holder:
                ev_title = f"VIP 主备切换：节点 {node.name} 失去 VIP"
                ev_detail = f"集群 {cluster.name} 节点 {node.name} ({node.address}) 已释放虚拟 IP {cluster.vip_address}。"
                dispatch_alert(db, "failover", f"VIP Failover Detected ({cluster.name})", ev_detail)
                sev = "critical"
            else:
                ev_title = f"VIP 主备接管：节点 {node.name} 持有 VIP"
                ev_detail = f"集群 {cluster.name} 节点 {node.name} ({node.address}) 已接管虚拟 IP {cluster.vip_address}。"
                sev = "info"
            db.add(
                AlertEvent(
                    event_type="vip_failover",
                    severity=sev,
                    cluster_id=cluster.id,
                    cluster_name=cluster.name,
                    target=f"{node.name} ({node.address})",
                    metric_value=cluster.vip_address,
                    title=ev_title,
                    detail=ev_detail,
                    notified=bool(prev_holder and not vip_holder),
                )
            )

        # Fetch primary config & full expanded config (conf.d / stream) + auto-align socket/paths
        remote_cfg, full_cfg = _fetch_remote_lb_bundle(client, engine, node, env_info=env_info)
        remote_sha = sha256_text(remote_cfg) if remote_cfg else ""
        drift = bool(node.expected_sha256 and remote_sha and remote_sha != node.expected_sha256)
        if drift and not node.drift_detected:
            cfg_file = node.config_path or ""
            ev_detail = f"节点 {node.name} ({node.address}) 配置文件 {cfg_file} 与平台预期指纹不一致。"
            dispatch_alert(
                db,
                "drift",
                f"Config Drift Detected ({cluster.name})",
                f"Node {node.name} ({node.address}) file {cfg_file} modified outside OpenLB.",
            )
            db.add(
                AlertEvent(
                    event_type="config_drift",
                    severity="warning",
                    cluster_id=cluster.id,
                    cluster_name=cluster.name,
                    target=f"{node.name} ({node.address})",
                    metric_value=cfg_file,
                    title=f"配置漂移预警：{node.name}",
                    detail=ev_detail,
                    notified=True,
                )
            )

        # Persist auto-detected Keepalived VIP & admin_socket/snippets paths before discovery lock
        db.commit()

        # Auto-discover existing listeners & upstream pools on empty cluster (or when explicitly requested)
        sync_stats = {"created_pools": 0, "created_servers": 0, "created_listeners": 0}
        with _DISCOVERY_LOCK:
            db.refresh(cluster)
            has_existing = (
                db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).count() > 0
                or db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).count() > 0
            )
            if force_sync_routing or not has_existing:
                sync_stats = sync_discovered_routing(db, cluster, full_cfg)
                db.commit()
                db.refresh(cluster)

        # Collect live telemetry (OS CPU/Mem/TCP/conntrack/FD + HAProxy socket / Nginx stub_status + VTS)
        active_conns = 0
        req_rate = 0
        err_5xx = 0
        in_mbps = 0.0
        out_mbps = 0.0
        fe_stats: Dict[str, Dict] = {}
        node_extra: Dict[str, int] = {}

        os_tel = _collect_host_os_telemetry(client, engine)
        rx_bytes = os_tel["rx_bytes"]
        tx_bytes = os_tel["tx_bytes"]
        nic_in_mbps, nic_out_mbps, _ = _compute_delta_rates(
            f"nic:{node.id}", rx_bytes, tx_bytes, 0
        )

        raw_port_conns = os_tel["estab_port_conns"]
        ssh_p = int(node.ssh_port or 22)
        listener_ports = {
            int(lr.bind_port)
            for lr in db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).all()
        }
        port_conns_map = {
            p: cnt
            for p, cnt in raw_port_conns.items()
            if p != ssh_p and (not listener_ports or p in listener_ports)
        }

        is_passive_backup = (not vip_holder) and any(
            n.vip_holder and n.status == "online"
            for n in cluster.nodes
            if n.id != node.id
        )

        if engine == "haproxy":
            sock_path = node.admin_socket or "/run/haproxy/admin.sock"
            stat_cmd = _haproxy_socket_cmd(sock_path, "show stat")
            _, stat_csv, _ = _exec(client, stat_cmd, timeout=6)
            if stat_csv.strip():
                active_conns, req_rate, raw_err_5xx, fe_stats, srv_stats = _parse_haproxy_stat_csv(
                    stat_csv
                )
                err_5xx = _compute_scalar_delta(f"hap_node_5xx:{node.id}", raw_err_5xx)
                total_fe_in = sum(v["bin"] for k, v in fe_stats.items() if k != "__backends__")
                total_fe_out = sum(v["bout"] for k, v in fe_stats.items() if k != "__backends__")
                fe_in_m, fe_out_m, _ = _compute_delta_rates(
                    f"hap_total:{node.id}", total_fe_in, total_fe_out, 0
                )
                in_mbps = fe_in_m if (fe_in_m > 0 or total_fe_in > 0) else nic_in_mbps
                out_mbps = fe_out_m if (fe_out_m > 0 or total_fe_out > 0) else nic_out_mbps
                if not is_passive_backup:
                    for pool in cluster.pools:
                        be_key = f"be_{_safe_ident(pool.name)}"
                        for srv in pool.servers:
                            sv_key = _safe_ident(srv.name)
                            info = (
                                srv_stats.get((be_key, sv_key))
                                or srv_stats.get((pool.name, srv.name))
                                or srv_stats.get((pool.name, f"{srv.address}:{srv.port}"))
                                or srv_stats.get((pool.name, srv.address))
                            )
                            if info:
                                srv.runtime_status = info["status"]
                                srv.active_sessions = info["scur"]
                                srv.check_duration_ms = info["check_duration"]
                                srv.last_check_reason = info["check_status"]
                                srv.updated_at = now
            else:
                in_mbps = nic_in_mbps
                out_mbps = nic_out_mbps
                active_conns = sum(port_conns_map.values())
                if not is_passive_backup and is_active:
                    _probe_nginx_backends_via_node(
                        client=client,
                        db=db,
                        cluster=cluster,
                        now=now,
                        vts_upstreams=None,
                    )
        else:
            status_url = node.stub_status_url or "http://127.0.0.1/nginx_status"
            _, stub_out, _ = _exec(client, f"curl -fsS --max-time 2 {shlex.quote(status_url)} 2>/dev/null || true", timeout=5)
            total_reqs = 0
            vts_upstreams = None
            if stub_out.strip():
                if stub_out.lstrip().startswith("{"):
                    try:
                        vts = json.loads(stub_out)
                        conns_obj = vts.get("connections", {})
                        vts_active = int(conns_obj.get("active", 0))
                        active_conns = (
                            sum(port_conns_map.values()) if listener_ports else max(0, vts_active - 1)
                        )
                        total_reqs = int(conns_obj.get("requests", 0))
                        server_zones = vts.get("serverZones", {})
                        vts_upstreams = vts.get("upstreamZones", {})
                        vts_in = sum(int(z.get("inBytes", 0)) for z in server_zones.values())
                        vts_out = sum(int(z.get("outBytes", 0)) for z in server_zones.values())
                        raw_2xx = sum(int(z.get("responses", {}).get("2xx", 0)) for z in server_zones.values())
                        raw_3xx = sum(int(z.get("responses", {}).get("3xx", 0)) for z in server_zones.values())
                        raw_4xx = sum(int(z.get("responses", {}).get("4xx", 0)) for z in server_zones.values())
                        raw_5xx = sum(int(z.get("responses", {}).get("5xx", 0)) for z in server_zones.values())
                        err_5xx = _compute_scalar_delta(f"ngx_vts:5xx:{node.id}", raw_5xx)
                        node_extra["hrsp_2xx"] = _compute_scalar_delta(f"ngx_vts:2xx:{node.id}", raw_2xx)
                        node_extra["hrsp_3xx"] = _compute_scalar_delta(f"ngx_vts:3xx:{node.id}", raw_3xx)
                        node_extra["hrsp_4xx"] = _compute_scalar_delta(f"ngx_vts:4xx:{node.id}", raw_4xx)
                        rt_list = [
                            int(z.get("requestMsec", 0) or 0)
                            for z in server_zones.values()
                            if int(z.get("requestMsec", 0) or 0) > 0
                        ]
                        node_extra["rtime_ms"] = int(round(sum(rt_list) / len(rt_list))) if rt_list else 0
                        in_mbps, out_mbps, req_rate = _compute_delta_rates(
                            f"ngx_vts:{node.id}", vts_in, vts_out, total_reqs
                        )
                        node_extra["cps"] = req_rate
                    except Exception:
                        in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
                        active_conns = sum(port_conns_map.values())
                else:
                    stub_active, total_reqs = _parse_nginx_stub_status(stub_out)
                    active_conns = (
                        sum(port_conns_map.values()) if listener_ports else max(0, stub_active - 1)
                    )
                    _, _, req_rate = _compute_delta_rates(
                        f"ngx_stub:{node.id}", rx_bytes, tx_bytes, total_reqs
                    )
                    in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
            else:
                in_mbps, out_mbps = nic_in_mbps, nic_out_mbps
                active_conns = sum(port_conns_map.values())

            if not is_passive_backup and is_active:
                _probe_nginx_backends_via_node(
                    client=client,
                    db=db,
                    cluster=cluster,
                    now=now,
                    vts_upstreams=vts_upstreams,
                )

        if not bin_path:
            other_label = "Nginx" if engine == "haproxy" else "HAProxy"
            node.engine_version = "未安装"
            node.last_error = (
                f"主机未安装 {engine_label}（检测到正在运行 {other_label}）"
                if env_info.get("OTHER_ACTIVE") == "1"
                else f"未在主机检测到 {engine_label} 可执行程序"
            )
        elif not is_active:
            node.engine_version = clean_ver or engine_label
            node.last_error = f"{engine_label} 服务未运行"
        else:
            node.engine_version = clean_ver or engine_label
            node.last_error = ""

        if not is_active:
            active_conns = 0
            req_rate = 0
            err_5xx = 0
            in_mbps = 0.0
            out_mbps = 0.0

        node.service_active = is_active
        node.vip_holder = vip_holder
        node.config_sha256 = remote_sha
        node.drift_detected = drift
        node.drift_remote_content = remote_cfg[:20000] if drift else ""
        node.active_conns = active_conns
        node.req_rate = req_rate
        node.err_5xx_count = err_5xx
        node.in_mbps = in_mbps
        node.out_mbps = out_mbps
        node.cpu_pct = os_tel["cpu_pct"]
        node.cpu_si_pct = os_tel["cpu_si_pct"]
        node.mem_pct = os_tel["mem_pct"]
        node.mem_used_mb = os_tel["mem_used_mb"]
        node.mem_total_mb = os_tel["mem_total_mb"]
        node.load_1m = os_tel["load_1m"]
        node.load_5m = os_tel["load_5m"]
        node.tcp_established = os_tel["tcp_established"]
        node.tcp_time_wait = os_tel["tcp_time_wait"]
        node.tcp_syn_recv = os_tel["tcp_syn_recv"]
        node.fd_used = os_tel["fd_used"]
        node.fd_limit = os_tel["fd_limit"]
        node.conntrack_used = os_tel["conntrack_used"]
        node.conntrack_max = os_tel["conntrack_max"]
        node.net_rx_drop = os_tel["net_rx_drop"]
        node.net_tx_drop = os_tel["net_tx_drop"]
        node.status = "online" if is_active else "degraded"
        node.last_checked_at = now
        _record_port_samples(
            db=db,
            cluster=cluster,
            node=node,
            now=now,
            fe_stats=fe_stats,
            node_in_mbps=in_mbps,
            node_out_mbps=out_mbps,
            node_qps=req_rate,
            node_conns=active_conns,
            node_err_5xx=err_5xx,
            port_conns_map=port_conns_map,
            node_extra=node_extra,
        )
        db.commit()
        reconcile_cluster_ha_state(db, cluster.id)
        db.refresh(node)

        return {
            "id": node.id,
            "name": node.name,
            "role": node.role,
            "status": node.status,
            "engine_version": node.engine_version,
            "service_active": node.service_active,
            "vip_holder": node.vip_holder,
            "vip_address": cluster.vip_address,
            "drift_detected": node.drift_detected,
            "active_conns": node.active_conns,
            "synced": sync_stats,
        }
    finally:
        client.close()


def runtime_set_server_state(
    db: Session,
    cluster: LBCluster,
    pool: UpstreamPool,
    server: BackendServer,
    target_state: Optional[str],
    target_weight: Optional[int],
    apply_live: bool = True,
) -> Dict:
    """Apply zero-downtime drain/maint/ready or weight change to HAProxy socket or Nginx modular/external upstream."""
    with _get_cluster_lock(cluster.id):
        if target_state is not None:
            server.state = target_state
            server.runtime_status = (
                "MAINT" if target_state == "maint" else "DRAIN" if target_state == "drain" else "UP"
            )
        if target_weight is not None:
            server.weight = target_weight
        server.updated_at = datetime.now(timezone.utc)
        db.commit()

        node_logs: List[str] = []
        if not apply_live:
            return {"applied_live": False, "logs": ["Updated desired state in control plane database"]}

        nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
        if not nodes:
            return {"applied_live": False, "logs": ["No nodes registered in cluster; desired state saved"]}

        tx_id = uuid.uuid4().hex[:8]
        if cluster.engine == "haproxy":
            be_name = f"be_{_safe_ident(pool.name)}"
            sv_name = _safe_ident(server.name)
            ep_name = f"{server.address}:{server.port}"
            for node in nodes:
                try:
                    client = _connect_node(db, node, timeout=5)
                    try:
                        sock = node.admin_socket or "/run/haproxy/admin.sock"
                        _, found_sock, _ = _exec(
                            client,
                            f"for s in {shlex.quote(sock)} /var/lib/haproxy/haproxy.sock /run/haproxy/admin.sock /var/run/haproxy.sock; do "
                            f"[ -S \"$s\" ] && echo \"$s\" && break; done 2>/dev/null || true",
                            timeout=4,
                        )
                        if found_sock.strip():
                            sock = found_sock.strip().splitlines()[0].strip()
                        candidates = [
                            f"{be_name}/{sv_name}",
                            f"{pool.name}/{server.name}",
                            f"{pool.name}/{ep_name}",
                        ]
                        seen_c: Set[str] = set()
                        shell_parts: List[str] = []
                        for tgt in candidates:
                            if tgt in seen_c:
                                continue
                            seen_c.add(tgt)
                            if target_state is not None:
                                shell_parts.append(_haproxy_socket_cmd(sock, f"set server {tgt} state {target_state}"))
                            if target_weight is not None:
                                shell_parts.append(_haproxy_socket_cmd(sock, f"set server {tgt} weight {target_weight}"))
                        shell_cmd = " ; ".join(shell_parts)
                        code, out, err = _exec(client, shell_cmd, timeout=8)
                        node_logs.append(
                            f"[{node.name}] socket rc={code} out={out.strip()} err={err.strip()}"
                        )
                    finally:
                        client.close()
                except Exception as exc:
                    node_logs.append(f"[{node.name}] skipped ({exc})")
        else:
            pool_servers = (
                db.query(BackendServer)
                .filter(BackendServer.pool_id == pool.id)
                .order_by(BackendServer.id.asc())
                .all()
            )
            for node in nodes:
                try:
                    client = _connect_node(db, node, timeout=6)
                    try:
                        (
                            ngx_bin,
                            main_cfg,
                            up_dir,
                            stream_dir,
                            has_stream_dir,
                            ext_bindings,
                            ext_ups,
                        ) = _discover_nginx_runtime_and_externals(
                            client,
                            node,
                            ensure_includes=True,
                            need_stream=(pool.protocol == "tcp"),
                        )
                        rolled_files: List[Tuple[str, str]] = []
                        q_bin = shlex.quote(ngx_bin)
                        q_main = shlex.quote(main_cfg)

                        if pool.name in ext_ups:
                            # Update server weights/down flags directly inside the imported external .conf file
                            list_cmd = (
                                f"for f in {shlex.quote(up_dir)}/*.conf {shlex.quote(stream_dir)}/*.conf {q_main}; do "
                                f"[ -f \"$f\" ] || continue; "
                                f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; "
                                f"grep -Eq '^[[:space:]]*upstream[[:space:]]+{re.escape(pool.name)}[[:space:]{{]' \"$f\" && echo \"$f\"; "
                                f"done 2>/dev/null || true"
                            )
                            _, matched_files, _ = _exec(client, list_cmd, timeout=5)
                            for mf in [x.strip() for x in matched_files.splitlines() if x.strip()]:
                                _, orig_txt, _ = _exec(client, f"cat {shlex.quote(mf)} 2>/dev/null || true", timeout=5)
                                mf_is_stream = (mf.startswith(stream_dir + "/") or mf == stream_dir or pool.protocol == "tcp")
                                new_txt, changed = rewrite_nginx_upstream_block(
                                    orig_txt,
                                    pool.name,
                                    pool_servers,
                                    balance_algo=pool.balance_algo,
                                    keepalive_conns=pool.keepalive_conns,
                                    is_stream=mf_is_stream,
                                    pool=pool,
                                )
                                if changed:
                                    bak_mf = f"{mf}.openlb.{tx_id}.bak"
                                    _exec(client, f"rm -f {shlex.quote(mf)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(mf)} {shlex.quote(bak_mf)} 2>/dev/null || true")
                                    _sftp_write_text(client, mf, new_txt)
                                    rolled_files.append((bak_mf, mf))
                        else:
                            _, upstreams_conf = render_nginx_configs(
                                db, cluster, exclude_bindings=ext_bindings, exclude_upstreams=ext_ups
                            )
                            target_path = posixpath.join(up_dir, "openlb_upstreams.conf")
                            backup_path = f"{target_path}.openlb.{tx_id}.bak"
                            _exec(client, f"rm -f {shlex.quote(target_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(target_path)} {shlex.quote(backup_path)} 2>/dev/null || true")
                            _sftp_write_text(client, target_path, upstreams_conf)
                            rolled_files.append((backup_path, target_path))
                            if has_stream_dir:
                                st_conf = render_nginx_stream_config(db, cluster, exclude_bindings=ext_bindings)
                                st_path = posixpath.join(stream_dir, "openlb_stream.conf")
                                st_bak = f"{st_path}.openlb.{tx_id}.bak"
                                _exec(client, f"rm -f {shlex.quote(st_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(st_path)} {shlex.quote(st_bak)} 2>/dev/null || true")
                                _sftp_write_text(client, st_path, st_conf)
                                rolled_files.append((st_bak, st_path))

                        code, out, err = _exec(client, f"{q_bin} -t -c {q_main} 2>&1", timeout=8)
                        if code != 0:
                            for bak_f, cur_f in rolled_files:
                                _exec(client, f"if [ -f {shlex.quote(bak_f)} ]; then mv -f {shlex.quote(bak_f)} {shlex.quote(cur_f)}; fi 2>/dev/null || true")
                            node_logs.append(f"[{node.name}] nginx -t failed, rolled back: {out}{err}")
                        else:
                            rc2, o2, e2 = _exec(
                                client,
                                f"{q_bin} -s reload -c {q_main} 2>&1 || systemctl reload nginx 2>&1",
                                timeout=8,
                            )
                            node_logs.append(f"[{node.name}] upstream hot-reloaded rc={rc2} {o2}{e2}".strip())
                    finally:
                        client.close()
                except Exception as exc:
                    node_logs.append(f"[{node.name}] skipped ({exc})")

        return {"applied_live": True, "logs": node_logs}


def _discover_haproxy_extra_files(client: paramiko.SSHClient, main_path: str) -> Tuple[List[str], Set[int], Set[str]]:
    """Inspect remote haproxy systemd unit & live process cmdline for extra `-f` config files."""
    _, unit_txt, _ = _exec(
        client,
        "systemctl cat haproxy 2>/dev/null || true; "
        "for p in $(pgrep -x haproxy 2>/dev/null); do "
        "printf '\\nExecStart='; tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null; "
        "done 2>/dev/null || true",
        timeout=5,
    )
    extra_files: List[str] = []
    norm_main = posixpath.normpath(main_path)
    for ln in unit_txt.splitlines():
        s = ln.strip()
        if not s.startswith("ExecStart="):
            continue
        for m in re.finditer(r"-f\s+(\S+)", s):
            fp = m.group(1).strip("'\"")
            if fp.startswith("$"):
                continue
            fp_norm = re.sub(r"^/+", "/", posixpath.normpath(fp))
            if fp_norm != norm_main and fp_norm not in extra_files:
                extra_files.append(fp_norm)

    ext_bindings: List[Dict] = []
    ext_names: Set[str] = set()
    for ef in extra_files:
        _, raw_ef, _ = _exec(client, f"cat '{ef}' 2>/dev/null || true", timeout=5)
        if not raw_ef.strip():
            continue
        parsed = parse_existing_haproxy_cfg(raw_ef)
        for fe in parsed["frontends"]:
            ext_bindings.append(
                {
                    "name": fe["name"],
                    "bind_address": fe.get("bind_address", "0.0.0.0"),
                    "bind_port": int(fe["bind_port"]),
                    "protocol": fe.get("protocol", "http"),
                }
            )
            ext_names.add(fe["name"])
        for be in parsed["backends"]:
            ext_names.add(be["name"])
    return extra_files, ext_bindings, ext_names


def _discover_nginx_runtime_and_externals(
    client: paramiko.SSHClient,
    node: LBNode,
    ensure_includes: bool = False,
    need_stream: bool = False,
) -> Tuple[str, str, str, str, bool, Set[int], Set[str]]:
    """Discover real nginx binary, main nginx.conf, http/stream include dirs, auto-wire includes, and scan external ports."""
    env = _discover_remote_engine_env(client, "nginx")
    ngx_bin = env.get("BIN") or "nginx"
    main_cfg = env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
    prefix_dir = env.get("PREFIX") or posixpath.dirname(posixpath.dirname(main_cfg))
    has_stream_mod = env.get("HAS_STREAM") == "1"

    _, main_raw, _ = _exec(client, f"cat '{main_cfg}' 2>/dev/null || true", timeout=5)
    http_inc_dir, stream_inc_dir, has_http_inc, has_stream_inc = detect_nginx_include_dirs(
        main_cfg, main_raw, prefix_dir
    )

    if not node.snippets_dir or (
        node.snippets_dir == "/etc/nginx/conf.d" and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.snippets_dir = http_inc_dir
    if not node.config_path or (
        node.config_path == "/etc/nginx/conf.d/openlb_routes.conf"
        and http_inc_dir != "/etc/nginx/conf.d"
    ):
        node.config_path = posixpath.join(http_inc_dir, "openlb_routes.conf")

    snippets_dir = node.snippets_dir or http_inc_dir

    if ensure_includes and main_raw.strip():
        _exec(client, f"mkdir -p '{snippets_dir}'", timeout=4)
        updated_main = main_raw
        changed_main = False

        if not has_http_inc:
            # Inject modular include right before closing brace of http {} block
            m_http = re.search(r"\bhttp\s*\{", updated_main)
            if m_http:
                b_open = updated_main.find("{", m_http.start())
                depth = 0
                b_close = -1
                for idx in range(b_open, len(updated_main)):
                    if updated_main[idx] == "{":
                        depth += 1
                    elif updated_main[idx] == "}":
                        depth -= 1
                        if depth == 0:
                            b_close = idx
                            break
                if b_close > 0:
                    updated_main = (
                        updated_main[:b_close].rstrip()
                        + f"\n    include {snippets_dir}/*.conf;\n"
                        + updated_main[b_close:]
                    )
                    changed_main = True

        if need_stream and has_stream_mod and not has_stream_inc:
            _exec(client, f"mkdir -p '{stream_inc_dir}'", timeout=4)
            updated_main = (
                updated_main.rstrip()
                + f"\n\nstream {{\n    include {stream_inc_dir}/*.conf;\n}}\n"
            )
            changed_main = True
            has_stream_inc = True

        if changed_main:
            main_bak = f"{main_cfg}.openlb.bak"
            _exec(client, f"cp -f '{main_cfg}' '{main_bak}' 2>/dev/null || true")
            _sftp_write_text(client, main_cfg, updated_main)
            rc_m, _, _ = _exec(client, f"'{ngx_bin}' -t -c '{main_cfg}' 2>&1", timeout=8)
            if rc_m != 0:
                _exec(client, f"mv -f '{main_bak}' '{main_cfg}' 2>/dev/null || true")
                has_stream_inc = False

    _, st_chk, _ = _exec(client, f"[ -d '{stream_inc_dir}' ] && echo YES || echo NO", timeout=4)
    has_stream_dir = (st_chk.strip() == "YES") and (has_stream_inc or has_stream_mod)

    # Gather ports/upstreams in non-OpenLB conf files so we never conflict on listen port
    scan_cmd = (
        f"for f in '{snippets_dir}'/*.conf '{stream_inc_dir}'/*.conf; do "
        f"[ -f \"$f\" ] || continue; "
        f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; "
        f"cat \"$f\"; printf '\\n'; done 2>/dev/null || true"
    )
    _, ext_raw, _ = _exec(client, scan_cmd, timeout=6)
    ext_bindings: List[Dict] = []
    ext_ups: Set[str] = set()
    if ext_raw.strip():
        parsed = parse_existing_nginx_conf(ext_raw)
        for s in parsed["servers"]:
            ext_bindings.append(
                {
                    "name": s["name"],
                    "bind_address": s.get("bind_address", "0.0.0.0"),
                    "bind_port": int(s["bind_port"]),
                    "protocol": s.get("protocol", "http"),
                    "domains": s.get("domains", ""),
                }
            )
        for u in parsed["upstreams"]:
            ext_ups.add(u["name"])
    return ngx_bin, main_cfg, snippets_dir, stream_inc_dir, has_stream_dir, ext_bindings, ext_ups


def hot_apply_cluster_config(
    db: Session,
    cluster: LBCluster,
    triggered_by: str,
    reason: str = "",
    sync_keepalived: bool = False,
) -> Dict:
    """Cloud-style automatic zero-downtime hot reload whenever routing/cluster rules change in UI."""
    nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
    if not nodes:
        return {
            "applied": False,
            "status": "no_nodes",
            "version": cluster.config_version,
            "message": "配置已保存，接入计算节点后将自动热加载生效",
            "log": "",
        }

    snap = publish_cluster_transaction(
        db=db,
        cluster=cluster,
        triggered_by=triggered_by,
        canary_backup_first=True,
        dry_run=False,
        override_config=None,
        sync_keepalived=sync_keepalived,
        comment=reason or "Auto hot-apply on control plane change",
    )
    if snap.status == "published":
        return {
            "applied": True,
            "status": "published",
            "version": snap.version,
            "message": f"配置已实时落盘并热加载生效（已同步 {len(nodes)} 台节点）",
            "log": snap.publish_log,
        }
    err_lines = [ln for ln in (snap.publish_log or "").splitlines() if "ERROR:" in ln]
    err_brief = err_lines[-1].replace("ERROR:", "").strip() if err_lines else "节点语法校验或连接失败"
    return {
        "applied": False,
        "status": snap.status,
        "version": snap.version,
        "message": f"配置已保存，但同步落盘失败（已自动回滚）：{err_brief[:160]}",
        "log": snap.publish_log,
    }


def serialize_cluster_topology_snapshot(db: Session, cluster: LBCluster) -> str:
    """Serialize structured cluster pools, backend servers, and listeners so snapshot rollback restores DB + nodes cleanly."""
    pools = (
        db.query(UpstreamPool)
        .filter(UpstreamPool.cluster_id == cluster.id)
        .order_by(UpstreamPool.id.asc())
        .all()
    )
    pool_name_by_id = {p.id: p.name for p in pools}
    pools_data = []
    for p in pools:
        srvs = (
            db.query(BackendServer)
            .filter(BackendServer.pool_id == p.id)
            .order_by(BackendServer.id.asc())
            .all()
        )
        pools_data.append(
            {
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
                        "name": s.name,
                        "address": s.address,
                        "port": s.port,
                        "weight": s.weight,
                        "maxconn": s.maxconn,
                        "state": s.state,
                        "is_backup": bool(s.is_backup),
                        "check_enabled": bool(s.check_enabled),
                    }
                    for s in srvs
                ],
            }
        )

    listeners = (
        db.query(ListenerRoute)
        .filter(ListenerRoute.cluster_id == cluster.id)
        .order_by(ListenerRoute.id.asc())
        .all()
    )
    listeners_data = [
        {
            "name": lr.name,
            "protocol": lr.protocol,
            "bind_address": lr.bind_address,
            "bind_port": lr.bind_port,
            "domains": lr.domains,
            "path_prefix": lr.path_prefix,
            "acl_rules": lr.acl_rules,
            "default_pool_name": pool_name_by_id.get(lr.default_pool_id or 0, ""),
            "certificate_id": lr.certificate_id,
            "ssl_redirect": bool(lr.ssl_redirect),
            "http2_enabled": bool(lr.http2_enabled),
            "websocket_enabled": bool(lr.websocket_enabled),
            "proxy_protocol": bool(lr.proxy_protocol),
            "rate_limit_rps": int(lr.rate_limit_rps or 0),
            "ip_whitelist": lr.ip_whitelist,
            "ip_blacklist": lr.ip_blacklist,
            "acl_mode": lr.acl_mode,
            "acl_group_ids_json": lr.acl_group_ids_json,
            "client_ip_source": lr.client_ip_source,
            "trusted_proxies": lr.trusted_proxies,
            "acl_deny_status": int(lr.acl_deny_status or 403),
            "acl_protected_paths": lr.acl_protected_paths,
            "custom_directives": lr.custom_directives,
            "enabled": bool(lr.enabled),
        }
        for lr in listeners
    ]
    return json.dumps({"version": 1, "pools": pools_data, "listeners": listeners_data}, ensure_ascii=False)


def restore_cluster_topology_snapshot(db: Session, cluster: LBCluster, raw_json: str) -> bool:
    """Restore structured pools, servers, and listeners from a snapshot JSON payload inside the current DB session."""
    try:
        data = json.loads(raw_json or "")
        if not isinstance(data, dict) or "pools" not in data or "listeners" not in data:
            return False
    except Exception:
        return False

    valid_cert_ids = {c.id for c in db.query(SSLCertificate.id).all()}

    # Replace listeners first (they hold FK references to upstream_pools)
    db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cluster.id).delete(synchronize_session=False)
    old_pool_ids = [p.id for p in db.query(UpstreamPool.id).filter(UpstreamPool.cluster_id == cluster.id).all()]
    if old_pool_ids:
        db.query(BackendServer).filter(BackendServer.pool_id.in_(old_pool_ids)).delete(synchronize_session=False)
        db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cluster.id).delete(synchronize_session=False)
    db.flush()
    db.expire_all()

    pool_id_by_name: Dict[str, int] = {}
    for p_item in data.get("pools") or []:
        pool = UpstreamPool(
            cluster_id=cluster.id,
            name=p_item["name"],
            protocol=p_item.get("protocol", "http"),
            balance_algo=p_item.get("balance_algo", "roundrobin"),
            health_check_type=p_item.get("health_check_type", "http"),
            health_check_uri=p_item.get("health_check_uri", "/health"),
            health_check_interval=int(p_item.get("health_check_interval", 3000)),
            health_check_fall=int(p_item.get("health_check_fall", 3)),
            health_check_rise=int(p_item.get("health_check_rise", 2)),
            keepalive_conns=int(p_item.get("keepalive_conns", 32)),
            extra_options=p_item.get("extra_options", ""),
        )
        db.add(pool)
        db.flush()
        pool_id_by_name[pool.name] = pool.id
        for s_item in p_item.get("servers") or []:
            db.add(
                BackendServer(
                    pool_id=pool.id,
                    name=s_item["name"],
                    address=s_item["address"],
                    port=int(s_item.get("port", 80)),
                    weight=int(s_item.get("weight", 100)),
                    maxconn=int(s_item.get("maxconn", 1000)),
                    state=s_item.get("state", "ready"),
                    is_backup=bool(s_item.get("is_backup", False)),
                    check_enabled=bool(s_item.get("check_enabled", True)),
                )
            )

    for lr_item in data.get("listeners") or []:
        cid = lr_item.get("certificate_id")
        if cid is not None and cid not in valid_cert_ids:
            cid = None
        pname = lr_item.get("default_pool_name") or ""
        db.add(
            ListenerRoute(
                cluster_id=cluster.id,
                name=lr_item["name"],
                protocol=lr_item.get("protocol", "http"),
                bind_address=lr_item.get("bind_address", "0.0.0.0"),
                bind_port=int(lr_item.get("bind_port", 80)),
                domains=lr_item.get("domains", ""),
                path_prefix=lr_item.get("path_prefix", "/"),
                acl_rules=lr_item.get("acl_rules", ""),
                default_pool_id=pool_id_by_name.get(pname) if pname else None,
                certificate_id=cid,
                ssl_redirect=bool(lr_item.get("ssl_redirect", False)),
                http2_enabled=bool(lr_item.get("http2_enabled", True)),
                websocket_enabled=bool(lr_item.get("websocket_enabled", False)),
                proxy_protocol=bool(lr_item.get("proxy_protocol", False)),
                rate_limit_rps=int(lr_item.get("rate_limit_rps", 0)),
                ip_whitelist=lr_item.get("ip_whitelist", ""),
                ip_blacklist=lr_item.get("ip_blacklist", ""),
                acl_mode=lr_item.get("acl_mode", ""),
                acl_group_ids_json=lr_item.get("acl_group_ids_json", "[]"),
                client_ip_source=lr_item.get("client_ip_source", "socket"),
                trusted_proxies=lr_item.get("trusted_proxies", ""),
                acl_deny_status=int(lr_item.get("acl_deny_status", 403)),
                acl_protected_paths=lr_item.get("acl_protected_paths", ""),
                custom_directives=lr_item.get("custom_directives", ""),
                enabled=bool(lr_item.get("enabled", True)),
            )
        )
    db.flush()
    db.expire(cluster, ["pools", "listeners"])
    return True


def publish_cluster_transaction(
    db: Session,
    cluster: LBCluster,
    triggered_by: str,
    canary_backup_first: bool = True,
    dry_run: bool = False,
    override_config: Optional[str] = None,
    override_upstreams: Optional[str] = None,
    override_stream: Optional[str] = None,
    sync_keepalived: bool = False,
    comment: str = "",
) -> ConfigSnapshot:
    """Non-destructive 4-stage atomic cluster hot-apply: merge host baseline -> pre-flight check -> backup-first canary -> auto-rollback."""
    with _get_cluster_lock(cluster.id):
        last_snap = (
            db.query(ConfigSnapshot)
            .filter(
                ConfigSnapshot.cluster_id == cluster.id,
                ConfigSnapshot.status.in_(["published", "rolled_back"]),
            )
            .order_by(ConfigSnapshot.id.desc())
            .first()
        )
        prev_cfg = last_snap.rendered_config if last_snap else ""

        if cluster.engine == "haproxy":
            rendered_main = override_config if override_config is not None else render_haproxy_config(db, cluster)
            rendered_upstreams = ""
            rendered_stream = ""
        else:
            gen_routes, gen_upstreams = render_nginx_configs(db, cluster)
            rendered_main = override_config if override_config is not None else gen_routes
            rendered_upstreams = override_upstreams if override_upstreams is not None else gen_upstreams
            rendered_stream = (
                override_stream
                if override_stream is not None
                else render_nginx_stream_config(db, cluster)
            )

        topology_json = serialize_cluster_topology_snapshot(db, cluster)
        vrrp_pass = crypto_service.decrypt(cluster.vrrp_auth_pass_enc) or "openlb88"
        ka_master = render_keepalived_config(cluster, "master", 110, vrrp_pass) if cluster.keepalived_enabled else ""
        ka_backup = render_keepalived_config(cluster, "backup", 90, vrrp_pass) if cluster.keepalived_enabled else ""

        diff_txt = build_unified_diff(prev_cfg, rendered_main, label=f"{cluster.name}.{cluster.engine}")
        logs: List[str] = []
        if comment:
            logs.append(f"Comment: {comment}")

        nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
        if canary_backup_first:
            role_order = {"backup": 0, "standalone": 1, "master": 2}
            nodes.sort(key=lambda n: (role_order.get(n.role, 1), n.id))

        need_nonlocal_bind = bool(cluster.keepalived_enabled) or any(
            lr.enabled and (lr.bind_address or "").strip() not in ("", "0.0.0.0", "*", "::", "[::]")
            for lr in cluster.listeners
        )

        if dry_run or not nodes:
            dry_failed = False
            if not nodes:
                logs.append("No remote nodes bound to cluster; snapshot saved in staged mode.")
            else:
                logs.append("Dry-run pre-flight mode enabled; remote configs left unchanged.")
                for node in nodes:
                    try:
                        client = _connect_node(db, node, timeout=6)
                        try:
                            if need_nonlocal_bind:
                                _ensure_ip_nonlocal_bind(client)
                            if cluster.engine == "haproxy":
                                hap_env = _discover_remote_engine_env(client, "haproxy")
                                hap_bin = hap_env.get("BIN") or "haproxy"
                                main_path = hap_env.get("MAIN_CFG") or node.config_path or "/etc/haproxy/haproxy.cfg"
                                extra_files, ext_bindings, ext_names = _discover_haproxy_extra_files(client, main_path)
                                _, remote_cur, _ = _exec(client, f"cat {shlex.quote(main_path)} 2>/dev/null || true", timeout=6)
                                if override_config is not None:
                                    node_cfg = override_config
                                else:
                                    managed_blk = render_haproxy_managed_sections(
                                        db, cluster, exclude_names=ext_names, exclude_bindings=ext_bindings
                                    )
                                    node_cfg = merge_haproxy_managed_block(remote_cur, managed_blk, rendered_main)
                                tmp_path = f"/tmp/openlb_check_{uuid.uuid4().hex[:8]}.cfg"
                                _sftp_write_text(client, tmp_path, node_cfg)
                                extra_flags = " ".join(f"-f {shlex.quote(ef)}" for ef in extra_files)
                                rc, out, err = _exec(client, f"{shlex.quote(hap_bin)} -c -f {shlex.quote(tmp_path)} {extra_flags} 2>&1", timeout=10)
                                _exec(client, f"rm -f {shlex.quote(tmp_path)}")
                                if rc != 0:
                                    dry_failed = True
                                logs.append(f"[{node.name}] dry-run check rc={rc}: {(out + err).strip()}")
                            else:
                                need_stream = any(lr.enabled and lr.protocol == "tcp" for lr in cluster.listeners)
                                (
                                    ngx_bin,
                                    main_cfg,
                                    snippets_dir,
                                    stream_dir,
                                    has_stream_dir,
                                    ext_bindings,
                                    ext_ups,
                                ) = _discover_nginx_runtime_and_externals(client, node, ensure_includes=False, need_stream=need_stream)
                                if need_stream and not has_stream_dir:
                                    dry_failed = True
                                    logs.append(f"[{node.name}] dry-run failed: 目标节点 Nginx 未启用 stream 模块，无法承载 TCP 四层监听")
                                else:
                                    stage_root = f"/tmp/openlb_ngx_dry_{uuid.uuid4().hex[:8]}"
                                    stage_http = f"{stage_root}/conf.d"
                                    stage_stream = f"{stage_root}/stream"
                                    stage_main = f"{stage_root}/nginx.conf"
                                    _exec(
                                        client,
                                        f"mkdir -p {shlex.quote(stage_http)} {shlex.quote(stage_stream)}; "
                                        f"for f in {shlex.quote(snippets_dir)}/*.conf; do [ -f \"$f\" ] || continue; "
                                        f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; cp -f \"$f\" {shlex.quote(stage_http)}/; done; "
                                        f"for f in {shlex.quote(stream_dir)}/*.conf; do [ -f \"$f\" ] || continue; "
                                        f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; cp -f \"$f\" {shlex.quote(stage_stream)}/; done 2>/dev/null || true",
                                        timeout=8,
                                    )
                                    _, main_raw, _ = _exec(client, f"cat {shlex.quote(main_cfg)} 2>/dev/null || true", timeout=5)
                                    # Rewrite include paths inside staged nginx.conf so nginx -t validates the candidate configs in isolation
                                    staged_main_txt = main_raw.replace(snippets_dir, stage_http).replace(stream_dir, stage_stream)
                                    if stage_http not in staged_main_txt and re.search(r"\bhttp\s*\{", staged_main_txt):
                                        m_h = re.search(r"\bhttp\s*\{", staged_main_txt)
                                        if m_h:
                                            b0 = staged_main_txt.find("{", m_h.start())
                                            d = 0
                                            b1 = -1
                                            for ii in range(b0, len(staged_main_txt)):
                                                if staged_main_txt[ii] == "{":
                                                    d += 1
                                                elif staged_main_txt[ii] == "}":
                                                    d -= 1
                                                    if d == 0:
                                                        b1 = ii
                                                        break
                                            if b1 > 0:
                                                staged_main_txt = staged_main_txt[:b1].rstrip() + f"\n    include {stage_http}/*.conf;\n" + staged_main_txt[b1:]
                                    cand_routes, cand_upstreams = (
                                        (override_config, rendered_upstreams)
                                        if override_config is not None
                                        else render_nginx_configs(db, cluster, exclude_upstreams=ext_ups, exclude_bindings=ext_bindings)
                                    )
                                    cand_stream = (
                                        override_stream
                                        if override_stream is not None
                                        else render_nginx_stream_config(db, cluster, exclude_bindings=ext_bindings)
                                    )
                                    _sftp_write_text(client, f"{stage_http}/openlb_upstreams.conf", cand_upstreams)
                                    _sftp_write_text(client, f"{stage_http}/openlb_routes.conf", cand_routes)
                                    if has_stream_dir:
                                        _sftp_write_text(client, f"{stage_stream}/openlb_stream.conf", cand_stream)
                                    _sftp_write_text(client, stage_main, staged_main_txt)
                                    rc, out, err = _exec(client, f"{shlex.quote(ngx_bin)} -t -c {shlex.quote(stage_main)} 2>&1", timeout=10)
                                    _exec(client, f"rm -rf {shlex.quote(stage_root)} 2>/dev/null || true", timeout=5)
                                    if rc != 0:
                                        dry_failed = True
                                    logs.append(f"[{node.name}] dry-run check rc={rc}: {(out + err).strip()}")
                        finally:
                            client.close()
                    except Exception as exc:
                        dry_failed = True
                        logs.append(f"[{node.name}] dry-run skipped (unreachable: {exc})")

            snap = ConfigSnapshot(
                cluster_id=cluster.id,
                version=cluster.config_version,
                engine=cluster.engine,
                rendered_config=rendered_main,
                rendered_upstreams=rendered_upstreams,
                rendered_stream=rendered_stream,
                topology_state_json=topology_json,
                keepalived_master_cfg=ka_master,
                keepalived_backup_cfg=ka_backup,
                diff_summary=diff_txt,
                status="failed" if dry_failed else "staged",
                canary_mode=canary_backup_first,
                publish_log="\n".join(logs),
                triggered_by=triggered_by,
            )
            db.add(snap)
            db.commit()
            db.refresh(snap)
            return snap

        # Pre-sync any bound SSL certificates onto cluster nodes before validating HAProxy/Nginx syntax
        if override_config is None:
            bound_cert_ids = sorted(
                {
                    int(lr.certificate_id)
                    for lr in db.query(ListenerRoute)
                    .filter(
                        ListenerRoute.cluster_id == cluster.id,
                        ListenerRoute.enabled.is_(True),
                        ListenerRoute.protocol == "https",
                        ListenerRoute.certificate_id.isnot(None),
                    )
                    .all()
                    if lr.certificate_id
                }
            )
            for cid in bound_cert_ids:
                cert_obj = db.get(SSLCertificate, cid)
                if cert_obj:
                    try:
                        c_res = sync_certificate_to_cluster(db, cert_obj, cluster)
                        logs.append(f"Pre-synced SSL certificate '{cert_obj.name}' to {len(c_res.get('results', []))} nodes.")
                    except Exception as exc:
                        logs.append(f"WARN: SSL pre-sync for '{cert_obj.name}' encountered error: {exc}")

        # Real transactional hot-apply with non-destructive host merge, external -f/.conf sync & auto-rollback
        # Each entry: (node, old_exp_sha, old_cfg_sha, old_drift, [(bak_file, orig_file), ...], reload_cmd)
        tx_id = uuid.uuid4().hex[:8]
        updated_nodes: List[Tuple[LBNode, str, str, bool, List[Tuple[str, str]], str]] = []
        failed_reason = ""
        last_deployed_main = rendered_main

        for node in nodes:
            logs.append(f"--- Hot-applying to {node.name} ({node.address}, role={node.role}) ---")
            try:
                client = _connect_node(db, node, timeout=8)
            except Exception as exc:
                failed_reason = f"SSH connection to {node.name} failed: {exc}"
                logs.append(f"ERROR: {failed_reason}")
                break

            old_expected_sha = node.expected_sha256 or ""
            old_config_sha = node.config_sha256 or ""
            old_drift = bool(node.drift_detected)

            try:
                if need_nonlocal_bind:
                    _ensure_ip_nonlocal_bind(client)

                if cluster.engine == "haproxy":
                    hap_env = _discover_remote_engine_env(client, "haproxy")
                    hap_bin = hap_env.get("BIN") or "haproxy"
                    main_path = hap_env.get("MAIN_CFG") or node.config_path or "/etc/haproxy/haproxy.cfg"
                    node.config_path = main_path
                    extra_files, ext_bindings, ext_names = _discover_haproxy_extra_files(client, main_path)
                    _, remote_cur, _ = _exec(client, f"cat {shlex.quote(main_path)} 2>/dev/null || true", timeout=6)

                    # Stage in-place updates for any listeners & backends originating from external HAProxy `-f` files
                    all_cluster_lrs = (
                        db.query(ListenerRoute)
                        .filter(ListenerRoute.cluster_id == cluster.id)
                        .order_by(ListenerRoute.id.asc())
                        .all()
                    )
                    all_cluster_pools = (
                        db.query(UpstreamPool)
                        .filter(UpstreamPool.cluster_id == cluster.id)
                        .order_by(UpstreamPool.id.asc())
                        .all()
                    )
                    hap_pool_name_by_id = {p.id: p.name for p in all_cluster_pools}
                    hap_cert_map = {c.id: _safe_ident(c.name) for c in db.query(SSLCertificate).all()}
                    servers_by_pool_id = {
                        p.id: db.query(BackendServer)
                        .filter(BackendServer.pool_id == p.id)
                        .order_by(BackendServer.id.asc())
                        .all()
                        for p in all_cluster_pools
                    }
                    staged_extra: List[Tuple[str, str, str]] = []  # (orig_ef, tmp_ef, bak_ef)
                    check_extra_paths: List[str] = []
                    if override_config is None and extra_files:
                        for ef in extra_files:
                            _, orig_ef, _ = _exec(client, f"cat {shlex.quote(ef)} 2>/dev/null || true", timeout=5)
                            cur_ef = orig_ef
                            ef_changed = False
                            for lr in all_cluster_lrs:
                                mode = "tcp" if lr.protocol == "tcp" else "http"
                                acl = resolve_listener_acl(db, lr)
                                acl_lines = build_haproxy_acl_lines(acl, mode)
                                next_ef, chg, matched_sec = rewrite_haproxy_external_section(
                                    cur_ef,
                                    lr,
                                    acl_lines,
                                    default_pool_name=hap_pool_name_by_id.get(lr.default_pool_id or 0),
                                    cert_slug=hap_cert_map.get(lr.certificate_id or 0),
                                )
                                if matched_sec:
                                    ext_names.add(lr.name)
                                if chg:
                                    cur_ef = next_ef
                                    ef_changed = True
                            for pl in all_cluster_pools:
                                next_ef, chg, _ = rewrite_haproxy_external_backend(
                                    cur_ef, pl, servers_by_pool_id.get(pl.id, [])
                                )
                                if chg:
                                    cur_ef = next_ef
                                    ef_changed = True
                            if ef_changed:
                                tmp_ef = f"/tmp/openlb_ext_{uuid.uuid4().hex[:8]}.cfg"
                                _sftp_write_text(client, tmp_ef, cur_ef)
                                staged_extra.append((ef, tmp_ef, f"{ef}.openlb.{tx_id}.bak"))
                                check_extra_paths.append(tmp_ef)
                            else:
                                check_extra_paths.append(ef)
                    else:
                        check_extra_paths = list(extra_files)

                    if override_config is not None:
                        node_cfg = override_config
                    else:
                        active_ext_bindings: List[Dict] = []
                        if extra_files:
                            for ef in extra_files:
                                matched_tmp = next((x[1] for x in staged_extra if x[0] == ef), None)
                                read_p = matched_tmp or ef
                                _, raw_after, _ = _exec(client, f"cat {shlex.quote(read_p)} 2>/dev/null || true", timeout=4)
                                if raw_after.strip():
                                    for fe in parse_existing_haproxy_cfg(raw_after)["frontends"]:
                                        active_ext_bindings.append(
                                            {
                                                "name": fe["name"],
                                                "bind_address": fe.get("bind_address", "0.0.0.0"),
                                                "bind_port": int(fe["bind_port"]),
                                                "protocol": fe.get("protocol", "http"),
                                            }
                                        )
                        else:
                            active_ext_bindings = ext_bindings
                        managed_blk = render_haproxy_managed_sections(
                            db, cluster, exclude_names=ext_names, exclude_bindings=active_ext_bindings
                        )
                        node_cfg = merge_haproxy_managed_block(remote_cur, managed_blk, rendered_main)

                    last_deployed_main = node_cfg
                    tmp_path = f"/tmp/openlb_haproxy_{uuid.uuid4().hex[:8]}.cfg"
                    bak_path = f"{main_path}.openlb.{tx_id}.bak"
                    _sftp_write_text(client, tmp_path, node_cfg)
                    extra_flags = " ".join(f"-f {shlex.quote(ef)}" for ef in check_extra_paths)
                    rc_chk, out_chk, err_chk = _exec(
                        client, f"{shlex.quote(hap_bin)} -c -f {shlex.quote(tmp_path)} {extra_flags} 2>&1", timeout=10
                    )
                    if rc_chk != 0:
                        cleanup_tmps = " ".join(shlex.quote(p) for p in [tmp_path] + [x[1] for x in staged_extra])
                        _exec(client, f"rm -f {cleanup_tmps}")
                        failed_reason = f"HAProxy syntax check failed on {node.name}: {(out_chk + err_chk).strip()}"
                        logs.append(f"ERROR: {failed_reason}")
                        break

                    node_backups: List[Tuple[str, str]] = [(bak_path, main_path)]
                    _exec(client, f"rm -f {shlex.quote(main_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(main_path)} {shlex.quote(bak_path)} 2>/dev/null || true")
                    _exec(client, f"mv -f {shlex.quote(tmp_path)} {shlex.quote(main_path)}")
                    for orig_ef, tmp_ef, bak_ef in staged_extra:
                        _exec(client, f"rm -f {shlex.quote(orig_ef)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(orig_ef)} {shlex.quote(bak_ef)} 2>/dev/null || true")
                        _exec(client, f"mv -f {shlex.quote(tmp_ef)} {shlex.quote(orig_ef)}")
                        node_backups.append((bak_ef, orig_ef))

                    hap_rel_cmd = _safe_haproxy_reload_cmd(hap_bin, main_path)
                    rc_rel, out_rel, err_rel = _exec(client, hap_rel_cmd, timeout=12)
                    if rc_rel != 0:
                        rb_parts = [f"if [ -f {shlex.quote(bk)} ]; then mv -f {shlex.quote(bk)} {shlex.quote(og)}; fi" for bk, og in node_backups]
                        _exec(client, "; ".join(rb_parts) + f"; ({hap_rel_cmd}) || true")
                        failed_reason = f"HAProxy reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                        logs.append(f"ERROR: {failed_reason}")
                        break
                    updated_nodes.append((node, old_expected_sha, old_config_sha, old_drift, node_backups, f"({hap_rel_cmd}) || true"))
                    new_sha = sha256_text(node_cfg)
                    ext_note = (
                        f" (external updated: {', '.join(x[0] for x in staged_extra)})"
                        if staged_extra
                        else ""
                    )
                    logs.append(f"[{node.name}] HAProxy syntax validated and hot-reloaded cleanly.{ext_note}")
                else:
                    need_stream = any(
                        lr.enabled and lr.protocol == "tcp" for lr in cluster.listeners
                    )
                    (
                        ngx_bin,
                        ngx_main_cfg,
                        snippets_dir,
                        stream_dir,
                        has_stream_dir,
                        ext_bindings,
                        ext_ups,
                    ) = _discover_nginx_runtime_and_externals(
                        client, node, ensure_includes=True, need_stream=need_stream
                    )
                    if need_stream and not has_stream_dir:
                        failed_reason = f"目标节点 {node.name} 的 Nginx 未启用 stream 模块，无法承载 TCP 四层监听"
                        logs.append(f"ERROR: {failed_reason}")
                        break

                    # Non-destructively sync listen port/address, enabled state, ACL directives & upstreams onto imported external Nginx .conf files
                    all_ngx_pools = (
                        db.query(UpstreamPool)
                        .filter(UpstreamPool.cluster_id == cluster.id)
                        .order_by(UpstreamPool.id.asc())
                        .all()
                    )
                    pool_name_by_id = {p.id: p.name for p in all_ngx_pools}
                    ngx_servers_by_pool = {
                        p.id: db.query(BackendServer)
                        .filter(BackendServer.pool_id == p.id)
                        .order_by(BackendServer.id.asc())
                        .all()
                        for p in all_ngx_pools
                    }
                    all_ngx_lrs = (
                        db.query(ListenerRoute)
                        .filter(ListenerRoute.cluster_id == cluster.id)
                        .order_by(ListenerRoute.id.asc())
                        .all()
                    )
                    ext_acl_backups: List[Tuple[str, str]] = []
                    ext_matched_lr_ids: Set[int] = set()
                    if override_config is None and (all_ngx_lrs or all_ngx_pools):
                        list_ext_cmd = (
                            f"for f in {shlex.quote(snippets_dir)}/*.conf {shlex.quote(stream_dir)}/*.conf {shlex.quote(ngx_main_cfg)}; do "
                            f"[ -f \"$f\" ] || continue; "
                            f"case \"$(basename \"$f\")\" in openlb_*.conf) continue ;; esac; "
                            f"echo \"$f\"; done 2>/dev/null || true"
                        )
                        _, ext_files_out, _ = _exec(client, list_ext_cmd, timeout=5)
                        ext_file_list = list(dict.fromkeys(x.strip() for x in ext_files_out.splitlines() if x.strip()))
                        for ef in ext_file_list:
                            _, orig_ef, _ = _exec(client, f"cat {shlex.quote(ef)} 2>/dev/null || true", timeout=5)
                            cur_ef = orig_ef
                            ef_changed = False
                            ef_is_stream = (ef.startswith(stream_dir + "/") or ef == stream_dir)
                            for pl in all_ngx_pools:
                                if pl.name in ext_ups or re.search(rf"\bupstream\s+{re.escape(pl.name)}\s*\{{", cur_ef):
                                    next_ef, chg_u = rewrite_nginx_upstream_block(
                                        cur_ef,
                                        pl.name,
                                        ngx_servers_by_pool.get(pl.id, []),
                                        balance_algo=pl.balance_algo,
                                        keepalive_conns=pl.keepalive_conns,
                                        is_stream=(ef_is_stream or pl.protocol == "tcp"),
                                        pool=pl,
                                    )
                                    if chg_u:
                                        cur_ef = next_ef
                                        ef_changed = True
                            if ef != ngx_main_cfg:
                                for lr in all_ngx_lrs:
                                    acl = resolve_listener_acl(db, lr)
                                    directives: List[str] = []
                                    if acl["effective_mode"] != "none":
                                        if lr.protocol != "tcp" and acl["client_ip_source"] == "xff":
                                            for tp in (acl["trusted_proxies"] or ["0.0.0.0/0"]):
                                                directives.append(f"    set_real_ip_from {tp};")
                                            directives.append("    real_ip_header X-Forwarded-For;")
                                            directives.append("    real_ip_recursive on;")
                                        for ip in acl["deny_cidrs"]:
                                            directives.append(f"    deny {ip};")
                                        if acl["effective_mode"] == "whitelist":
                                            for ip in acl["allow_cidrs"]:
                                                directives.append(f"    allow {ip};")
                                            directives.append("    deny all;")
                                    pname = pool_name_by_id.get(lr.default_pool_id or 0, "")
                                    next_ef, chg, matched_ext = rewrite_nginx_external_server_block(
                                        cur_ef,
                                        lr.bind_port,
                                        lr.bind_address or "0.0.0.0",
                                        directives,
                                        match_pool_name=pname,
                                        enabled=bool(lr.enabled),
                                        is_stream=(ef_is_stream or lr.protocol == "tcp"),
                                        domains=lr.domains if lr.protocol != "tcp" else None,
                                        proxy_protocol=bool(lr.proxy_protocol),
                                        protocol=lr.protocol,
                                    )
                                    if matched_ext:
                                        ext_matched_lr_ids.add(int(lr.id))
                                    if chg:
                                        cur_ef = next_ef
                                        ef_changed = True
                            if ef_changed:
                                ef_bak = f"{ef}.openlb.{tx_id}.bak"
                                _exec(client, f"rm -f {shlex.quote(ef)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(ef)} {shlex.quote(ef_bak)} 2>/dev/null || true")
                                _sftp_write_text(client, ef, cur_ef)
                                ext_acl_backups.append((ef_bak, ef))

                    node_routes, node_upstreams = (
                        (override_config, rendered_upstreams)
                        if override_config is not None
                        else render_nginx_configs(
                            db,
                            cluster,
                            exclude_upstreams=ext_ups,
                            exclude_bindings=ext_bindings,
                            exclude_listener_ids=ext_matched_lr_ids,
                        )
                    )
                    if has_stream_dir:
                        node_stream = (
                            override_stream
                            if override_stream is not None
                            else render_nginx_stream_config(
                                db,
                                cluster,
                                exclude_bindings=ext_bindings,
                                exclude_listener_ids=ext_matched_lr_ids,
                            )
                        )
                    else:
                        node_stream = ""
                    main_path = posixpath.join(snippets_dir, "openlb_routes.conf")
                    up_path = posixpath.join(snippets_dir, "openlb_upstreams.conf")
                    st_path = posixpath.join(stream_dir, "openlb_stream.conf")
                    bak_path = f"{main_path}.openlb.{tx_id}.bak"
                    bak_up = f"{up_path}.openlb.{tx_id}.bak"
                    bak_st = f"{st_path}.openlb.{tx_id}.bak"

                    _exec(client, f"rm -f {shlex.quote(main_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(main_path)} {shlex.quote(bak_path)} 2>/dev/null || true")
                    _exec(client, f"rm -f {shlex.quote(up_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(up_path)} {shlex.quote(bak_up)} 2>/dev/null || true")
                    if has_stream_dir:
                        _exec(client, f"rm -f {shlex.quote(st_path)}.openlb.*.bak 2>/dev/null || true; cp -f {shlex.quote(st_path)} {shlex.quote(bak_st)} 2>/dev/null || true")

                    _sftp_write_text(client, up_path, node_upstreams)
                    _sftp_write_text(client, main_path, node_routes)
                    if has_stream_dir:
                        _sftp_write_text(client, st_path, node_stream)

                    node_ngx_backups: List[Tuple[str, str]] = [(bak_path, main_path), (bak_up, up_path)]
                    if has_stream_dir:
                        node_ngx_backups.append((bak_st, st_path))
                    node_ngx_backups.extend(ext_acl_backups)

                    q_bin = shlex.quote(ngx_bin)
                    q_main = shlex.quote(ngx_main_cfg)
                    rc_chk, out_chk, err_chk = _exec(
                        client, f"{q_bin} -t -c {q_main} 2>&1", timeout=10
                    )
                    if rc_chk != 0:
                        rb_cmd = (
                            f"if [ -f {shlex.quote(bak_path)} ]; then mv -f {shlex.quote(bak_path)} {shlex.quote(main_path)}; else rm -f {shlex.quote(main_path)}; fi; "
                            f"if [ -f {shlex.quote(bak_up)} ]; then mv -f {shlex.quote(bak_up)} {shlex.quote(up_path)}; else rm -f {shlex.quote(up_path)}; fi"
                        )
                        if has_stream_dir:
                            rb_cmd += f"; if [ -f {shlex.quote(bak_st)} ]; then mv -f {shlex.quote(bak_st)} {shlex.quote(st_path)}; else rm -f {shlex.quote(st_path)}; fi"
                        for ef_bak, ef_orig in ext_acl_backups:
                            rb_cmd += f"; if [ -f {shlex.quote(ef_bak)} ]; then mv -f {shlex.quote(ef_bak)} {shlex.quote(ef_orig)}; fi"
                        _exec(client, rb_cmd, timeout=8)
                        raw_ngx_err = (out_chk + err_chk).strip()
                        if "set_real_ip_from" in raw_ngx_err or "real_ip_header" in raw_ngx_err:
                            raw_ngx_err = (
                                f"目标节点 Nginx 未编译 --with-http_realip_module，无法启用 X-Forwarded-For 源 IP 识别（{raw_ngx_err}）"
                            )
                        failed_reason = f"Nginx syntax check failed on {node.name}: {raw_ngx_err}"
                        logs.append(f"ERROR: {failed_reason}")
                        break

                    rc_rel, out_rel, err_rel = _exec(
                        client,
                        f"{q_bin} -s reload -c {q_main} 2>&1 || systemctl reload nginx 2>&1",
                        timeout=10,
                    )
                    if rc_rel != 0:
                        rb_parts = [f"if [ -f {shlex.quote(bk)} ]; then mv -f {shlex.quote(bk)} {shlex.quote(og)}; fi" for bk, og in node_ngx_backups]
                        _exec(
                            client,
                            "; ".join(rb_parts) + f"; {q_bin} -s reload -c {q_main} 2>&1 || true",
                        )
                        failed_reason = f"Nginx reload failed on {node.name}: {(out_rel + err_rel).strip()}"
                        logs.append(f"ERROR: {failed_reason}")
                        break
                    updated_nodes.append(
                        (node, old_expected_sha, old_config_sha, old_drift, node_ngx_backups, f"{q_bin} -s reload -c {q_main} 2>&1 || true")
                    )
                    last_deployed_main = node_routes
                    new_sha = sha256_text(node_routes)
                    ext_note = (
                        f" (external updated: {', '.join(x[1] for x in ext_acl_backups)})"
                        if ext_acl_backups
                        else ""
                    )
                    logs.append(f"[{node.name}] Nginx modular configs validated and hot-reloaded cleanly.{ext_note}")

                if sync_keepalived:
                    if cluster.keepalived_enabled:
                        ka_cfg = render_keepalived_config(cluster, node.role, node.vrrp_priority, vrrp_pass)
                        _sftp_write_text(client, "/etc/keepalived/keepalived.conf", ka_cfg)
                        rc_ka, out_ka, err_ka = _exec(client, "systemctl enable keepalived 2>/dev/null || true; systemctl reload keepalived 2>&1 || systemctl restart keepalived 2>&1", timeout=10)
                        logs.append(f"[{node.name}] Keepalived synced rc={rc_ka} {(out_ka + err_ka).strip()}")
                    else:
                        rc_ka, out_ka, err_ka = _exec(client, "systemctl disable --now keepalived 2>&1 || true", timeout=10)
                        logs.append(f"[{node.name}] Keepalived stopped/disabled rc={rc_ka} {(out_ka + err_ka).strip()}")

                node.expected_sha256 = new_sha
                node.config_sha256 = new_sha
                node.drift_detected = False
                node.drift_remote_content = ""
            finally:
                client.close()

        # Auto-rollback any already updated nodes if a later node failed (including restoring ORM fingerprints)
        if failed_reason and updated_nodes:
            logs.append("=== Triggering automatic rollback on previously updated nodes ===")
            for prev_node, old_exp, old_cfg, old_dr, prev_backups, rel_cmd in updated_nodes:
                prev_node.expected_sha256 = old_exp
                prev_node.config_sha256 = old_cfg
                prev_node.drift_detected = old_dr
                try:
                    rb_client = _connect_node(db, prev_node, timeout=6)
                    try:
                        rb_parts = [f"if [ -f {shlex.quote(bk)} ]; then mv -f {shlex.quote(bk)} {shlex.quote(og)}; fi" for bk, og in prev_backups]
                        _exec(rb_client, "; ".join(rb_parts) + f"; {rel_cmd}", timeout=10)
                        logs.append(f"[{prev_node.name}] Rolled back to previous backup cleanly.")
                    finally:
                        rb_client.close()
                except Exception as exc:
                    logs.append(f"[{prev_node.name}] Rollback warning: {exc}")

        next_ver = cluster.config_version + 1
        if not failed_reason:
            cluster.config_version = next_ver
        else:
            dispatch_alert(
                db,
                "publish_fail",
                f"LB Hot-Apply Failed ({cluster.name})",
                failed_reason,
            )

        snap = ConfigSnapshot(
            cluster_id=cluster.id,
            version=next_ver if not failed_reason else cluster.config_version,
            engine=cluster.engine,
            rendered_config=last_deployed_main,
            rendered_upstreams=rendered_upstreams,
            rendered_stream=rendered_stream,
            topology_state_json=topology_json,
            keepalived_master_cfg=ka_master,
            keepalived_backup_cfg=ka_backup,
            diff_summary=diff_txt,
            status="failed" if failed_reason else "published",
            canary_mode=canary_backup_first,
            publish_log="\n".join(logs),
            triggered_by=triggered_by,
        )
        db.add(snap)
        db.commit()
        db.refresh(snap)
        return snap


def sync_certificate_to_cluster(db: Session, cert: SSLCertificate, cluster: LBCluster) -> Dict:
    """Convert and push SSL certificate to all nodes in cluster using engine-native PEM layout with rollback on failure."""
    with _get_cluster_lock(cluster.id):
        cert_pem = crypto_service.decrypt(cert.cert_pem_enc) or ""
        key_pem = crypto_service.decrypt(cert.key_pem_enc) or ""
        chain_pem = crypto_service.decrypt(cert.chain_pem_enc) or ""
        artifacts = build_engine_cert_files(cert_pem, key_pem, chain_pem)
        slug = _safe_ident(cert.name)
        tx_id = uuid.uuid4().hex[:8]

        nodes = db.query(LBNode).filter(LBNode.cluster_id == cluster.id).all()
        results = []
        for node in nodes:
            try:
                client = _connect_node(db, node, timeout=8)
                try:
                    if cluster.engine == "haproxy":
                        hap_env = _discover_remote_engine_env(client, "haproxy")
                        hap_bin = hap_env.get("BIN") or "haproxy"
                        main_path = hap_env.get("MAIN_CFG") or node.config_path or "/etc/haproxy/haproxy.cfg"
                        extra_files, _, _ = _discover_haproxy_extra_files(client, main_path)
                        dest = f"/etc/haproxy/certs/{slug}.pem"
                        bak = f"{dest}.openlb.{tx_id}.bak"
                        _exec(client, f"if [ -f {shlex.quote(dest)} ]; then cp -f {shlex.quote(dest)} {shlex.quote(bak)}; fi 2>/dev/null || true", timeout=4)
                        _sftp_write_text(client, dest, artifacts["haproxy_combined"], mode=0o600)
                        extra_flags = " ".join(f"-f {shlex.quote(ef)}" for ef in extra_files)
                        rc_chk, out_chk, err_chk = _exec(
                            client, f"{shlex.quote(hap_bin)} -c -f {shlex.quote(main_path)} {extra_flags} 2>&1", timeout=10
                        )
                        if rc_chk != 0:
                            _exec(client, f"if [ -f {shlex.quote(bak)} ]; then mv -f {shlex.quote(bak)} {shlex.quote(dest)}; else rm -f {shlex.quote(dest)}; fi", timeout=4)
                            results.append({"node": node.name, "ok": False, "dest": dest, "detail": f"HAProxy 校验失败已回滚: {(out_chk + err_chk).strip()}"})
                            continue
                        rc, out, err = _exec(client, _safe_haproxy_reload_cmd(hap_bin, main_path), timeout=10)
                        _exec(client, f"rm -f {shlex.quote(bak)} 2>/dev/null || true", timeout=4)
                        results.append({"node": node.name, "ok": rc == 0, "dest": dest, "detail": (out + err).strip()})
                    else:
                        ngx_env = _discover_remote_engine_env(client, "nginx")
                        ngx_bin = ngx_env.get("BIN") or "nginx"
                        ngx_cfg = ngx_env.get("MAIN_CFG") or "/etc/nginx/nginx.conf"
                        fc_dest = f"/etc/nginx/certs/{slug}.fullchain.pem"
                        pk_dest = f"/etc/nginx/certs/{slug}.privkey.pem"
                        fc_bak = f"{fc_dest}.openlb.{tx_id}.bak"
                        pk_bak = f"{pk_dest}.openlb.{tx_id}.bak"
                        _exec(
                            client,
                            f"if [ -f {shlex.quote(fc_dest)} ]; then cp -f {shlex.quote(fc_dest)} {shlex.quote(fc_bak)}; fi; "
                            f"if [ -f {shlex.quote(pk_dest)} ]; then cp -f {shlex.quote(pk_dest)} {shlex.quote(pk_bak)}; fi 2>/dev/null || true",
                            timeout=4,
                        )
                        _sftp_write_text(client, fc_dest, artifacts["nginx_fullchain"], mode=0o644)
                        _sftp_write_text(client, pk_dest, artifacts["nginx_privkey"], mode=0o600)
                        q_bin = shlex.quote(ngx_bin)
                        q_cfg = shlex.quote(ngx_cfg)
                        rc_t, out_t, err_t = _exec(client, f"{q_bin} -t -c {q_cfg} 2>&1", timeout=10)
                        if rc_t != 0:
                            _exec(
                                client,
                                f"if [ -f {shlex.quote(fc_bak)} ]; then mv -f {shlex.quote(fc_bak)} {shlex.quote(fc_dest)}; else rm -f {shlex.quote(fc_dest)}; fi; "
                                f"if [ -f {shlex.quote(pk_bak)} ]; then mv -f {shlex.quote(pk_bak)} {shlex.quote(pk_dest)}; else rm -f {shlex.quote(pk_dest)}; fi",
                                timeout=4,
                            )
                            results.append({"node": node.name, "ok": False, "dest": fc_dest, "detail": f"Nginx 校验失败已回滚: {(out_t + err_t).strip()}"})
                            continue
                        rc, out, err = _exec(
                            client,
                            f"{q_bin} -s reload -c {q_cfg} 2>&1 || systemctl reload nginx 2>&1",
                            timeout=10,
                        )
                        _exec(client, f"rm -f {shlex.quote(fc_bak)} {shlex.quote(pk_bak)} 2>/dev/null || true", timeout=4)
                        results.append({"node": node.name, "ok": rc == 0, "dest": fc_dest, "detail": (out + err).strip()})
                finally:
                    client.close()
            except Exception as exc:
                results.append({"node": node.name, "ok": False, "dest": "", "detail": str(exc)})
        return {"cluster": cluster.name, "engine": cluster.engine, "results": results}


def tail_node_logs(
    db: Session,
    node: LBNode,
    log_type: str = "access",
    status_filter: str = "",
    lines: int = 80,
) -> Dict:
    """Auto-discover remote HAProxy/Nginx log files (standard, /usr/local/nginx, or journalctl) and tail lines."""
    cluster = db.get(LBCluster, node.cluster_id)
    if not cluster:
        return {"ok": False, "content": "Cluster not found"}

    safe_lines = max(10, min(500, lines))
    has_filter = bool(status_filter and re.match(r"^[0-9A-Za-z_|:.-]+$", status_filter))
    grep_pipe = f" | grep -E '{status_filter}' | tail -n {safe_lines}" if has_filter else ""
    read_lines = safe_lines * 3 if has_filter else safe_lines

    try:
        client = _connect_node(db, node, timeout=6)
        try:
            if cluster.engine == "haproxy":
                cmd = (
                    f"FOUND=''; "
                    f"for f in /var/log/haproxy.log /var/log/haproxy/haproxy.log /var/log/messages /var/log/syslog; do "
                    f"  if [ -s \"$f\" ]; then FOUND=\"$FOUND $f\"; fi; "
                    f"done; "
                    f"if [ -n \"$FOUND\" ]; then tail -n {read_lines} $FOUND 2>/dev/null{grep_pipe}; "
                    f"else journalctl -u haproxy -n {read_lines} --no-pager 2>/dev/null{grep_pipe}; fi"
                )
            else:
                ngx_env = _discover_remote_engine_env(client, "nginx")
                prefix = ngx_env.get("PREFIX") or "/usr/local/nginx"
                fname = "error.log" if log_type == "error" else "access.log"
                cmd = (
                    f"FOUND=''; "
                    f"for f in '{prefix}/logs/{fname}' '/usr/local/nginx/logs/{fname}' '/var/log/nginx/{fname}' "
                    f"'/usr/local/openresty/nginx/logs/{fname}' '/data/logs/nginx/{fname}'; do "
                    f"  if [ -f \"$f\" ] && ! printf '%s ' \"$FOUND\" | grep -Fq \"$f \"; then FOUND=\"$FOUND $f\"; fi; "
                    f"done; "
                    f"if [ -n \"$FOUND\" ]; then tail -n {read_lines} $FOUND 2>/dev/null{grep_pipe}; "
                    f"else journalctl -u nginx -u openresty -n {read_lines} --no-pager 2>/dev/null{grep_pipe}; fi"
                )
            _, out, err = _exec(client, cmd, timeout=10)
            return {"ok": True, "content": (out or err).strip() or "(当前暂无匹配的日志记录)"}
        finally:
            client.close()
    except Exception as exc:
        return {"ok": False, "content": f"SSH 拉取日志失败: {exc}"}
