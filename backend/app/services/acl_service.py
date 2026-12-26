"""IP/CIDR validation, normalization, ACL resolution, match evaluation, and temporary entry expiry reclamation."""

from datetime import datetime, timezone
import ipaddress
import json
import re
from typing import Dict, List, Optional, Set, Tuple

from sqlalchemy.orm import Session

from ..database import SessionLocal
from ..models import IPACLEntry, IPACLGroup, LBCluster, ListenerRoute
from .audit_service import write_audit

VALID_DENY_STATUSES = {403, 404, 444}


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def is_entry_expired(entry: IPACLEntry, now: Optional[datetime] = None) -> bool:
    exp = _as_utc(entry.expires_at)
    if exp is None:
        return False
    ref = now or datetime.now(timezone.utc)
    return exp <= ref


def is_entry_active(entry: IPACLEntry, now: Optional[datetime] = None) -> bool:
    return bool(entry.enabled) and not is_entry_expired(entry, now)


def normalize_cidr(raw: str) -> str:
    """Validate and normalize IPv4/IPv6 address or CIDR network string."""
    token = (raw or "").strip()
    if not token:
        raise ValueError("IP 或 CIDR 不能为空")
    if any(ch in token for ch in (";", "{", "}", "\n", "\r", "'", '"', "`", "$")):
        raise ValueError(f"非法 IP/CIDR 字符：{token}")
    try:
        net = ipaddress.ip_network(token, strict=False)
    except ValueError as exc:
        raise ValueError(f"无效的 IP 或 CIDR 格式：{token}") from exc
    if "/" not in token and net.prefixlen == net.max_prefixlen:
        return str(net.network_address)
    if net.prefixlen == net.max_prefixlen:
        return str(net.network_address)
    return str(net)


def parse_cidr_list(raw: Optional[str], strict: bool = True) -> List[str]:
    """Parse newline/comma/space-separated IP/CIDR string into deduplicated normalized list."""
    text = (raw or "").strip()
    if not text:
        return []
    tokens = re.split(r"[\s,;，；]+", text)
    out: List[str] = []
    seen: Set[str] = set()
    for tok in tokens:
        t = tok.strip()
        if not t or t.startswith("#"):
            continue
        try:
            norm = normalize_cidr(t)
        except ValueError:
            if strict:
                raise
            continue
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
    return out


def parse_batch_entries_text(raw_text: str, default_comment: str = "") -> List[Tuple[str, str]]:
    """Parse multi-line CIDR batch text supporting `cidr # comment`, `cidr comment`, or comma-separated lists."""
    results: List[Tuple[str, str]] = []
    seen: Set[str] = set()
    for raw_ln in (raw_text or "").splitlines():
        line = raw_ln.strip()
        if not line or line.startswith("#"):
            continue
        comment = default_comment.strip()
        if "#" in line:
            left, right = line.split("#", 1)
            line = left.strip()
            if right.strip():
                comment = right.strip()[:255]
        if not line:
            continue

        # Comma or semicolon separated multiple CIDRs on one line
        if re.search(r"[,;，；]", line):
            for part in re.split(r"[,;，；]+", line):
                p = part.strip()
                if not p:
                    continue
                norm = normalize_cidr(p)
                if norm not in seen:
                    seen.add(norm)
                    results.append((norm, comment))
            continue

        # Single line: either `cidr` or `cidr comment text` or space-separated CIDRs
        parts = line.split()
        if len(parts) == 1:
            norm = normalize_cidr(parts[0])
            if norm not in seen:
                seen.add(norm)
                results.append((norm, comment))
        else:
            # Check whether all tokens are valid CIDRs; if not, treat first token as CIDR and rest as comment
            all_valid = True
            norms: List[str] = []
            for p in parts:
                try:
                    norms.append(normalize_cidr(p))
                except ValueError:
                    all_valid = False
                    break
            if all_valid:
                for norm in norms:
                    if norm not in seen:
                        seen.add(norm)
                        results.append((norm, comment))
            else:
                norm = normalize_cidr(parts[0])
                inline_cmt = " ".join(parts[1:]).strip()[:255]
                if norm not in seen:
                    seen.add(norm)
                    results.append((norm, inline_cmt or comment))
    return results


def parse_acl_group_ids(raw: Optional[str]) -> List[int]:
    if not raw:
        return []
    try:
        arr = json.loads(raw)
        if not isinstance(arr, list):
            return []
        out: List[int] = []
        seen: Set[int] = set()
        for v in arr:
            try:
                iv = int(v)
                if iv > 0 and iv not in seen:
                    seen.add(iv)
                    out.append(iv)
            except (TypeError, ValueError):
                continue
        return out
    except Exception:
        return []


def parse_protected_paths(raw: Optional[str]) -> List[str]:
    """Parse comma/newline/space-separated L7 path prefixes for path-scoped ACL."""
    text = (raw or "").strip()
    if not text:
        return []
    out: List[str] = []
    seen: Set[str] = set()
    for tok in re.split(r"[\s,;，；]+", text):
        p = tok.strip()
        if not p:
            continue
        if any(ch in p for ch in ("{", "}", "\n", "\r", "'", '"', "`", "$")):
            raise ValueError(f"受保护路径包含非法字符：{p}")
        if not p.startswith("/"):
            p = "/" + p
        if p == "/":
            # Protecting "/" is equivalent to listener-wide ACL
            return []
        if p not in seen:
            seen.add(p)
            out.append(p)
    return out


def validate_deny_status(status_code: Optional[int]) -> int:
    code = int(status_code or 403)
    if code not in VALID_DENY_STATUSES:
        raise ValueError("拦截响应码仅支持 403、404 或 444")
    return code


def resolve_listener_acl(
    db: Session,
    lr: ListenerRoute,
    now: Optional[datetime] = None,
) -> Dict:
    """Resolve effective ACL policy (mode, merged CIDRs, source metadata, paths, deny status) for a listener."""
    ref_now = now or datetime.now(timezone.utc)
    group_ids = parse_acl_group_ids(getattr(lr, "acl_group_ids_json", "[]"))
    inline_allow = parse_cidr_list(getattr(lr, "ip_whitelist", ""), strict=False)
    inline_deny = parse_cidr_list(getattr(lr, "ip_blacklist", ""), strict=False)
    trusted_proxies = parse_cidr_list(getattr(lr, "trusted_proxies", ""), strict=False)

    raw_mode = (getattr(lr, "acl_mode", "") or "").strip().lower()
    if raw_mode not in ("", "none", "whitelist", "blacklist"):
        raw_mode = ""

    # Backward compatibility: legacy ORM objects with unset acl_mode ("") infer from inline lists
    if raw_mode == "":
        if group_ids or inline_allow:
            raw_mode = "whitelist"
        elif inline_deny:
            raw_mode = "blacklist"
        else:
            raw_mode = "none"

    groups: List[IPACLGroup] = []
    if group_ids:
        g_rows = db.query(IPACLGroup).filter(IPACLGroup.id.in_(group_ids)).all()
        g_map = {g.id: g for g in g_rows}
        groups = [g_map[gid] for gid in group_ids if gid in g_map]

    group_cidrs: List[str] = []
    group_seen: Set[str] = set()
    sources_by_cidr: Dict[str, List[Dict[str, str]]] = {}
    group_summaries: List[Dict] = []

    for grp in groups:
        active_cnt = 0
        for ent in sorted(grp.entries, key=lambda x: x.id):
            if not is_entry_active(ent, ref_now):
                continue
            try:
                norm = normalize_cidr(ent.cidr)
            except ValueError:
                continue
            active_cnt += 1
            sources_by_cidr.setdefault(norm, []).append(
                {"group_name": grp.name, "comment": ent.comment or "", "source": "group"}
            )
            if norm not in group_seen:
                group_seen.add(norm)
                group_cidrs.append(norm)
        group_summaries.append(
            {
                "id": grp.id,
                "name": grp.name,
                "active_count": active_cnt,
                "total_count": len(grp.entries),
            }
        )

    allow_cidrs: List[str] = []
    deny_cidrs: List[str] = []

    if raw_mode == "whitelist":
        seen_a: Set[str] = set()
        for c in group_cidrs:
            if c not in seen_a:
                seen_a.add(c)
                allow_cidrs.append(c)
        for c in inline_allow:
            sources_by_cidr.setdefault(c, []).append(
                {"group_name": "监听独立配置", "comment": "", "source": "inline"}
            )
            if c not in seen_a:
                seen_a.add(c)
                allow_cidrs.append(c)
        # Optional explicit blacklist override even under whitelist mode
        for c in inline_deny:
            if c not in deny_cidrs:
                deny_cidrs.append(c)
    elif raw_mode == "blacklist":
        seen_d: Set[str] = set()
        for c in group_cidrs:
            if c not in seen_d:
                seen_d.add(c)
                deny_cidrs.append(c)
        for c in inline_deny:
            sources_by_cidr.setdefault(c, []).append(
                {"group_name": "监听独立配置", "comment": "", "source": "inline"}
            )
            if c not in seen_d:
                seen_d.add(c)
                deny_cidrs.append(c)

    try:
        protected_paths = parse_protected_paths(getattr(lr, "acl_protected_paths", ""))
    except ValueError:
        protected_paths = []
    if lr.protocol == "tcp":
        protected_paths = []

    client_ip_source = (getattr(lr, "client_ip_source", "socket") or "socket").strip().lower()
    if client_ip_source not in ("socket", "xff") or lr.protocol == "tcp":
        client_ip_source = "socket"

    deny_status = int(getattr(lr, "acl_deny_status", 403) or 403)
    if deny_status not in VALID_DENY_STATUSES:
        deny_status = 403

    # Fail-Closed: explicit whitelist mode NEVER silently degrades to "none" (allow-all) even if all temporary entries expire.
    has_effective_rules = (
        raw_mode == "whitelist"
        or (raw_mode == "blacklist" and bool(deny_cidrs))
    )

    return {
        "acl_mode": raw_mode,
        "effective_mode": raw_mode if has_effective_rules else "none",
        "group_ids": [g.id for g in groups],
        "group_summaries": group_summaries,
        "allow_cidrs": allow_cidrs,
        "deny_cidrs": deny_cidrs,
        "sources_by_cidr": sources_by_cidr,
        "client_ip_source": client_ip_source,
        "trusted_proxies": trusted_proxies,
        "deny_status": deny_status,
        "protected_paths": protected_paths,
        "active_cidr_count": len(allow_cidrs) if raw_mode == "whitelist" else len(deny_cidrs),
    }


def evaluate_ip_match(
    test_ip: str,
    acl_mode: str,
    allow_cidrs: List[str],
    deny_cidrs: List[str],
    sources_by_cidr: Optional[Dict[str, List[Dict[str, str]]]] = None,
    protected_paths: Optional[List[str]] = None,
    request_path: str = "/",
) -> Dict:
    """Simulate whether a given test IP + request path is allowed or denied by the resolved ACL."""
    ip_str = (test_ip or "").strip()
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError as exc:
        raise ValueError(f"无效的测试 IP 地址：{ip_str}") from exc

    src_map = sources_by_cidr or {}
    paths = protected_paths or []
    req_p = (request_path or "/").strip() or "/"
    if not req_p.startswith("/"):
        req_p = "/" + req_p

    if acl_mode == "none" or (acl_mode != "whitelist" and not allow_cidrs and not deny_cidrs):
        return {
            "test_ip": str(addr),
            "request_path": req_p,
            "allowed": True,
            "action": "allow",
            "effective_mode": "none",
            "matched_cidr": "",
            "matched_group": "",
            "matched_comment": "",
            "reason": "未启用访问控制策略，默认放行",
        }

    if paths and not any(req_p.startswith(pp) for pp in paths):
        return {
            "test_ip": str(addr),
            "request_path": req_p,
            "allowed": True,
            "action": "allow",
            "effective_mode": acl_mode,
            "matched_cidr": "",
            "matched_group": "",
            "matched_comment": "",
            "reason": f"请求路径 {req_p} 不在受控路径前缀（{', '.join(paths)}）内，默认放行",
        }

    def _find_match(cidrs: List[str]) -> Optional[Tuple[str, Dict[str, str]]]:
        for c in cidrs:
            try:
                net = ipaddress.ip_network(c, strict=False)
            except ValueError:
                continue
            if addr.version == net.version and addr in net:
                meta_list = src_map.get(c) or []
                meta = meta_list[0] if meta_list else {"group_name": "", "comment": ""}
                return c, meta
        return None

    # Explicit blacklist check takes precedence
    deny_hit = _find_match(deny_cidrs)
    if deny_hit:
        cidr, meta = deny_hit
        grp_lbl = f"（来自 {meta['group_name']}）" if meta.get("group_name") else ""
        return {
            "test_ip": str(addr),
            "request_path": req_p,
            "allowed": False,
            "action": "deny",
            "effective_mode": acl_mode,
            "matched_cidr": cidr,
            "matched_group": meta.get("group_name", ""),
            "matched_comment": meta.get("comment", ""),
            "reason": f"命中黑名单条目 {cidr}{grp_lbl}，拦截访问",
        }

    if acl_mode == "whitelist":
        allow_hit = _find_match(allow_cidrs)
        if allow_hit:
            cidr, meta = allow_hit
            grp_lbl = f"（来自 {meta['group_name']}）" if meta.get("group_name") else ""
            cmt_lbl = f" - {meta['comment']}" if meta.get("comment") else ""
            return {
                "test_ip": str(addr),
                "request_path": req_p,
                "allowed": True,
                "action": "allow",
                "effective_mode": "whitelist",
                "matched_cidr": cidr,
                "matched_group": meta.get("group_name", ""),
                "matched_comment": meta.get("comment", ""),
                "reason": f"命中白名单条目 {cidr}{grp_lbl}{cmt_lbl}，允许放行",
            }
        return {
            "test_ip": str(addr),
            "request_path": req_p,
            "allowed": False,
            "action": "deny",
            "effective_mode": "whitelist",
            "matched_cidr": "",
            "matched_group": "",
            "matched_comment": "",
            "reason": "未命中任何白名单网段，默认拒绝访问",
        }

    return {
        "test_ip": str(addr),
        "request_path": req_p,
        "allowed": True,
        "action": "allow",
        "effective_mode": "blacklist",
        "matched_cidr": "",
        "matched_group": "",
        "matched_comment": "",
        "reason": "未命中黑名单，允许放行",
    }


def find_clusters_referencing_group(db: Session, group_id: int) -> Tuple[List[LBCluster], List[ListenerRoute]]:
    """Return all unique LBClusters and ListenerRoutes that currently bind the given IPACLGroup."""
    listeners = db.query(ListenerRoute).order_by(ListenerRoute.id.asc()).all()
    matched_lrs: List[ListenerRoute] = []
    cluster_ids: List[int] = []
    seen_cids: Set[int] = set()
    for lr in listeners:
        gids = parse_acl_group_ids(getattr(lr, "acl_group_ids_json", "[]"))
        if group_id in gids:
            matched_lrs.append(lr)
            if lr.cluster_id not in seen_cids:
                seen_cids.add(lr.cluster_id)
                cluster_ids.append(lr.cluster_id)
    clusters = (
        db.query(LBCluster).filter(LBCluster.id.in_(cluster_ids)).order_by(LBCluster.id.asc()).all()
        if cluster_ids
        else []
    )
    return clusters, matched_lrs


def reclaim_expired_acl_entries(db_session: Optional[Session] = None) -> Dict:
    """Disable expired temporary whitelist/blacklist entries and hot-reload all affected LB clusters."""
    from .ssh_service import hot_apply_cluster_config

    own_session = db_session is None
    db = db_session or SessionLocal()
    try:
        now = datetime.now(timezone.utc)
        candidates = (
            db.query(IPACLEntry)
            .filter(
                IPACLEntry.enabled.is_(True),
                IPACLEntry.expires_at.isnot(None),
                IPACLEntry.expired_reclaimed.is_(False),
            )
            .all()
        )
        expired_items = [e for e in candidates if is_entry_expired(e, now)]
        if not expired_items:
            return {"reclaimed": 0, "clusters": []}

        affected_group_ids: Set[int] = set()
        reclaimed_labels: List[str] = []
        for ent in expired_items:
            ent.enabled = False
            ent.expired_reclaimed = True
            affected_group_ids.add(ent.group_id)
            grp_name = ent.group.name if ent.group else f"group#{ent.group_id}"
            reclaimed_labels.append(f"{grp_name}:{ent.cidr}")
        db.commit()

        affected_clusters: Dict[int, LBCluster] = {}
        for gid in affected_group_ids:
            cls_list, _ = find_clusters_referencing_group(db, gid)
            for cl in cls_list:
                affected_clusters[cl.id] = cl

        sync_results = []
        for cl in affected_clusters.values():
            res = hot_apply_cluster_config(
                db,
                cl,
                triggered_by="system",
                reason=f"临时 IP 白名单到期自动回收（{len(expired_items)} 条）",
            )
            sync_results.append({"cluster_id": cl.id, "cluster_name": cl.name, **res})

        write_audit(
            db,
            "system",
            "acl.expire_reclaim",
            f"acl:expired({len(expired_items)})",
            f"reclaimed={'; '.join(reclaimed_labels[:10])}",
            "success",
            "127.0.0.1",
        )
        return {"reclaimed": len(expired_items), "clusters": sync_results}
    finally:
        if own_session:
            db.close()
