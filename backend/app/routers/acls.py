"""Global reusable IP Access Control (ACL) policy groups, batch CIDR entries, and match evaluator routes."""

from datetime import datetime, timezone
import json
from typing import Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import IPACLEntry, IPACLGroup, LBCluster, ListenerRoute, User
from app.schemas import (
    ACLEntryBatchRequest,
    ACLEntryUpdate,
    ACLEvaluateRequest,
    ACLGroupCreate,
    ACLGroupUpdate,
)
from app.security import (
    check_cluster_scope,
    get_allowed_cluster_ids,
    get_client_ip,
    require_permissions,
)
from app.services.acl_service import (
    evaluate_ip_match,
    find_clusters_referencing_group,
    is_entry_active,
    is_entry_expired,
    normalize_cidr,
    parse_acl_group_ids,
    parse_batch_entries_text,
    parse_cidr_list,
    parse_protected_paths,
    resolve_listener_acl,
)
from app.services.audit_service import write_audit
from app.services.ssh_service import hot_apply_cluster_config

router = APIRouter(prefix="/api/acls", tags=["acls"])


def _serialize_entry(ent: IPACLEntry, now: datetime) -> Dict:
    expired = is_entry_expired(ent, now)
    active = is_entry_active(ent, now)
    return {
        "id": ent.id,
        "group_id": ent.group_id,
        "cidr": ent.cidr,
        "comment": ent.comment,
        "enabled": ent.enabled,
        "expired": expired,
        "active": active,
        "expires_at": ent.expires_at.isoformat() if ent.expires_at else None,
        "created_at": ent.created_at.isoformat() if ent.created_at else None,
    }


def _serialize_group(
    db: Session,
    grp: IPACLGroup,
    cluster_map: Dict[int, LBCluster],
    all_listeners: List[ListenerRoute],
    allowed_cluster_ids: Optional[set],
    now: datetime,
) -> Dict:
    entries = sorted(grp.entries, key=lambda x: x.id)
    serialized_entries = [_serialize_entry(e, now) for e in entries]
    active_count = sum(1 for e in serialized_entries if e["active"])
    expired_count = sum(1 for e in serialized_entries if e["expired"])

    bound_listeners = []
    total_bound_count = 0
    for lr in all_listeners:
        gids = parse_acl_group_ids(lr.acl_group_ids_json)
        if grp.id not in gids:
            continue
        total_bound_count += 1
        if allowed_cluster_ids is not None and lr.cluster_id not in allowed_cluster_ids:
            continue
        cl = cluster_map.get(lr.cluster_id)
        bound_listeners.append(
            {
                "id": lr.id,
                "name": lr.name,
                "cluster_id": lr.cluster_id,
                "cluster_name": cl.name if cl else f"实例#{lr.cluster_id}",
                "engine": cl.engine if cl else "",
                "protocol": lr.protocol,
                "bind_port": lr.bind_port,
                "acl_mode": lr.acl_mode or "whitelist",
            }
        )

    return {
        "id": grp.id,
        "name": grp.name,
        "description": grp.description,
        "created_by": grp.created_by,
        "created_at": grp.created_at.isoformat() if grp.created_at else None,
        "updated_at": grp.updated_at.isoformat() if grp.updated_at else None,
        "total_count": len(serialized_entries),
        "active_count": active_count,
        "expired_count": expired_count,
        "bound_listener_count": total_bound_count,
        "bound_listeners": bound_listeners,
        "entries": serialized_entries,
    }


def _sync_referencing_clusters(
    db: Session,
    group_id: int,
    username: str,
    reason: str,
) -> List[Dict]:
    clusters, _ = find_clusters_referencing_group(db, group_id)
    results: List[Dict] = []
    for cl in clusters:
        res = hot_apply_cluster_config(db, cl, triggered_by=username, reason=reason)
        results.append(
            {
                "cluster_id": cl.id,
                "cluster_name": cl.name,
                "engine": cl.engine,
                **res,
            }
        )
    return results


@router.get("/my-ip")
def get_my_client_ip(
    request: Request,
    _: User = Depends(require_permissions("acl:view", "listener:view")),
):
    return {"client_ip": get_client_ip(request)}


@router.get("/groups")
def list_acl_groups(
    current_user: User = Depends(require_permissions("acl:view", "listener:view")),
    db: Session = Depends(get_db),
):
    now = datetime.now(timezone.utc)
    groups = db.query(IPACLGroup).order_by(IPACLGroup.id.asc()).all()
    clusters = db.query(LBCluster).all()
    cluster_map = {c.id: c for c in clusters}
    all_listeners = db.query(ListenerRoute).order_by(ListenerRoute.id.asc()).all()
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    return [
        _serialize_group(db, g, cluster_map, all_listeners, allowed_ids, now)
        for g in groups
    ]


@router.post("/groups", status_code=201)
def create_acl_group(
    payload: ACLGroupCreate,
    request: Request,
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    name = payload.name.strip()
    if db.query(IPACLGroup).filter(IPACLGroup.name == name).first():
        raise HTTPException(status_code=400, detail=f"访问控制策略组名称已存在：{name}")

    parsed_entries = []
    if payload.initial_entries_text.strip():
        try:
            parsed_entries = parse_batch_entries_text(payload.initial_entries_text)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    grp = IPACLGroup(
        name=name,
        description=payload.description.strip(),
        created_by=current_user.username,
    )
    db.add(grp)
    db.flush()
    for cidr, cmt in parsed_entries:
        db.add(
            IPACLEntry(
                group_id=grp.id,
                cidr=cidr,
                comment=cmt,
                enabled=True,
            )
        )
    db.commit()
    db.refresh(grp)
    write_audit(
        db,
        current_user.username,
        "acl.group.create",
        f"acl:{grp.name}",
        f"entries={len(parsed_entries)}",
        "success",
        get_client_ip(request),
    )
    now = datetime.now(timezone.utc)
    return _serialize_group(db, grp, {}, [], None, now)


@router.put("/groups/{group_id}")
def update_acl_group(
    group_id: int,
    payload: ACLGroupUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    grp = db.get(IPACLGroup, group_id)
    if not grp:
        raise HTTPException(status_code=404, detail="访问控制策略组不存在")
    ref_clusters, _ = find_clusters_referencing_group(db, group_id)
    for cl in ref_clusters:
        check_cluster_scope(db, current_user, cl.id)
    if payload.name is not None:
        new_name = payload.name.strip()
        conflict = (
            db.query(IPACLGroup)
            .filter(IPACLGroup.name == new_name, IPACLGroup.id != group_id)
            .first()
        )
        if conflict:
            raise HTTPException(status_code=400, detail=f"访问控制策略组名称已存在：{new_name}")
        grp.name = new_name
    if payload.description is not None:
        grp.description = payload.description.strip()
    grp.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(grp)
    write_audit(
        db,
        current_user.username,
        "acl.group.update",
        f"acl:{grp.name}",
        "",
        "success",
        get_client_ip(request),
    )
    now = datetime.now(timezone.utc)
    clusters = {c.id: c for c in db.query(LBCluster).all()}
    listeners = db.query(ListenerRoute).order_by(ListenerRoute.id.asc()).all()
    allowed_ids = get_allowed_cluster_ids(db, current_user)
    return _serialize_group(db, grp, clusters, listeners, allowed_ids, now)


@router.delete("/groups/{group_id}")
def delete_acl_group(
    group_id: int,
    request: Request,
    force: bool = Query(default=False),
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    grp = db.get(IPACLGroup, group_id)
    if not grp:
        raise HTTPException(status_code=404, detail="访问控制策略组不存在")

    clusters, ref_listeners = find_clusters_referencing_group(db, group_id)
    if ref_listeners and not force:
        names = "、".join(lr.name for lr in ref_listeners[:5])
        suffix = f" 等 {len(ref_listeners)} 条监听" if len(ref_listeners) > 5 else ""
        raise HTTPException(
            status_code=409,
            detail=f"该策略组仍被监听器引用（{names}{suffix}），请先在监听器中解绑后再删除",
        )

    for cl in clusters:
        check_cluster_scope(db, current_user, cl.id)

    grp_name = grp.name
    if ref_listeners and force:
        for lr in ref_listeners:
            gids = [g for g in parse_acl_group_ids(lr.acl_group_ids_json) if g != group_id]
            lr.acl_group_ids_json = json.dumps(gids)
            lr.updated_at = datetime.now(timezone.utc)

    db.delete(grp)
    db.commit()

    sync_results = []
    if clusters:
        for cl in clusters:
            res = hot_apply_cluster_config(
                db, cl, triggered_by=current_user.username, reason=f"删除访问控制策略组 {grp_name}"
            )
            sync_results.append({"cluster_id": cl.id, "cluster_name": cl.name, **res})

    write_audit(
        db,
        current_user.username,
        "acl.group.delete",
        f"acl:{grp_name}",
        f"unbound={len(ref_listeners)}",
        "success",
        get_client_ip(request),
    )
    return {"message": "策略组已删除", "sync_results": sync_results}


@router.post("/groups/{group_id}/entries/batch", status_code=201)
def batch_add_acl_entries(
    group_id: int,
    payload: ACLEntryBatchRequest,
    request: Request,
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    grp = db.get(IPACLGroup, group_id)
    if not grp:
        raise HTTPException(status_code=404, detail="访问控制策略组不存在")

    clusters, _ = find_clusters_referencing_group(db, group_id)
    for cl in clusters:
        check_cluster_scope(db, current_user, cl.id)

    to_insert: List[Dict] = []
    try:
        if payload.raw_text.strip():
            for cidr, cmt in parse_batch_entries_text(payload.raw_text, payload.default_comment):
                to_insert.append(
                    {
                        "cidr": cidr,
                        "comment": cmt,
                        "enabled": True,
                        "expires_at": payload.expires_at,
                    }
                )
        for item in payload.items:
            norm = normalize_cidr(item.cidr)
            to_insert.append(
                {
                    "cidr": norm,
                    "comment": (item.comment or payload.default_comment).strip()[:255],
                    "enabled": item.enabled,
                    "expires_at": item.expires_at or payload.expires_at,
                }
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not to_insert:
        raise HTTPException(status_code=400, detail="请至少输入一个有效的 IP 或 CIDR 网段")

    existing_cidrs = {e.cidr for e in grp.entries}
    added: List[IPACLEntry] = []
    skipped: List[str] = []

    for row in to_insert:
        if row["cidr"] in existing_cidrs:
            skipped.append(row["cidr"])
            continue
        ent = IPACLEntry(
            group_id=grp.id,
            cidr=row["cidr"],
            comment=row["comment"],
            enabled=row["enabled"],
            expires_at=row["expires_at"],
            expired_reclaimed=False,
        )
        db.add(ent)
        existing_cidrs.add(row["cidr"])
        added.append(ent)

    grp.updated_at = datetime.now(timezone.utc)
    db.commit()
    for ent in added:
        db.refresh(ent)

    sync_results = (
        _sync_referencing_clusters(
            db, grp.id, current_user.username, f"策略组 {grp.name} 新增 {len(added)} 条白名单"
        )
        if added
        else []
    )
    write_audit(
        db,
        current_user.username,
        "acl.entry.batch_add",
        f"acl:{grp.name}",
        f"added={len(added)}, skipped={len(skipped)}, clusters={len(sync_results)}",
        "success",
        get_client_ip(request),
    )
    now = datetime.now(timezone.utc)
    return {
        "added_count": len(added),
        "skipped_duplicates": skipped,
        "entries": [_serialize_entry(e, now) for e in added],
        "sync_results": sync_results,
    }


@router.put("/entries/{entry_id}")
def update_acl_entry(
    entry_id: int,
    payload: ACLEntryUpdate,
    request: Request,
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    ent = db.get(IPACLEntry, entry_id)
    if not ent:
        raise HTTPException(status_code=404, detail="地址条目不存在")
    grp = db.get(IPACLGroup, ent.group_id)
    if not grp:
        raise HTTPException(status_code=404, detail="所属策略组不存在")

    clusters, _ = find_clusters_referencing_group(db, grp.id)
    for cl in clusters:
        check_cluster_scope(db, current_user, cl.id)

    if payload.cidr is not None:
        try:
            norm = normalize_cidr(payload.cidr)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        dup = (
            db.query(IPACLEntry)
            .filter(IPACLEntry.group_id == grp.id, IPACLEntry.cidr == norm, IPACLEntry.id != ent.id)
            .first()
        )
        if dup:
            raise HTTPException(status_code=400, detail=f"策略组中已存在相同条目：{norm}")
        ent.cidr = norm

    if payload.comment is not None:
        ent.comment = payload.comment.strip()[:255]
    if payload.enabled is not None:
        ent.enabled = payload.enabled
        if payload.enabled:
            ent.expired_reclaimed = False
    if payload.clear_expires:
        ent.expires_at = None
        ent.expired_reclaimed = False
    elif "expires_at" in payload.model_fields_set and payload.expires_at is not None:
        ent.expires_at = payload.expires_at
        ent.expired_reclaimed = False

    grp.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(ent)

    sync_results = _sync_referencing_clusters(
        db, grp.id, current_user.username, f"更新策略组 {grp.name} 条目 {ent.cidr}"
    )
    write_audit(
        db,
        current_user.username,
        "acl.entry.update",
        f"acl:{grp.name}",
        f"cidr={ent.cidr}, enabled={ent.enabled}, clusters={len(sync_results)}",
        "success",
        get_client_ip(request),
    )
    now = datetime.now(timezone.utc)
    out = _serialize_entry(ent, now)
    out["sync_results"] = sync_results
    return out


@router.delete("/entries/{entry_id}")
def delete_acl_entry(
    entry_id: int,
    request: Request,
    current_user: User = Depends(require_permissions("acl:manage")),
    db: Session = Depends(get_db),
):
    ent = db.get(IPACLEntry, entry_id)
    if not ent:
        raise HTTPException(status_code=404, detail="地址条目不存在")
    grp = db.get(IPACLGroup, ent.group_id)
    grp_id = ent.group_id
    grp_name = grp.name if grp else f"group#{grp_id}"
    cidr_str = ent.cidr

    clusters, _ = find_clusters_referencing_group(db, grp_id)
    for cl in clusters:
        check_cluster_scope(db, current_user, cl.id)

    db.delete(ent)
    if grp:
        grp.updated_at = datetime.now(timezone.utc)
    db.commit()

    sync_results = _sync_referencing_clusters(
        db, grp_id, current_user.username, f"策略组 {grp_name} 删除条目 {cidr_str}"
    )
    write_audit(
        db,
        current_user.username,
        "acl.entry.delete",
        f"acl:{grp_name}",
        f"cidr={cidr_str}, clusters={len(sync_results)}",
        "success",
        get_client_ip(request),
    )
    return {"message": "条目已删除", "sync_results": sync_results}


@router.post("/evaluate")
def evaluate_acl_endpoint(
    payload: ACLEvaluateRequest,
    current_user: User = Depends(require_permissions("acl:view", "listener:view")),
    db: Session = Depends(get_db),
):
    if payload.listener_id is not None:
        lr = db.get(ListenerRoute, payload.listener_id)
        if not lr:
            raise HTTPException(status_code=404, detail="监听器不存在")
        check_cluster_scope(db, current_user, lr.cluster_id)
        resolved = resolve_listener_acl(db, lr)
        try:
            return evaluate_ip_match(
                test_ip=payload.test_ip,
                acl_mode=resolved["effective_mode"],
                allow_cidrs=resolved["allow_cidrs"],
                deny_cidrs=resolved["deny_cidrs"],
                sources_by_cidr=resolved["sources_by_cidr"],
                protected_paths=resolved["protected_paths"],
                request_path=payload.request_path,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    # Ad-hoc evaluation against group IDs + inline IP lists
    try:
        inline_allow = parse_cidr_list(payload.ip_whitelist, strict=True)
        inline_deny = parse_cidr_list(payload.ip_blacklist, strict=True)
        prot_paths = parse_protected_paths(payload.acl_protected_paths)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    mode = payload.acl_mode or ("whitelist" if (payload.acl_group_ids or inline_allow) else ("blacklist" if inline_deny else "none"))
    now = datetime.now(timezone.utc)
    sources: Dict[str, List[Dict[str, str]]] = {}
    grp_cidrs: List[str] = []
    if payload.acl_group_ids:
        groups = db.query(IPACLGroup).filter(IPACLGroup.id.in_(payload.acl_group_ids)).all()
        g_map = {g.id: g for g in groups}
        for gid in payload.acl_group_ids:
            g = g_map.get(gid)
            if not g:
                continue
            for ent in g.entries:
                if not is_entry_active(ent, now):
                    continue
                if ent.cidr not in grp_cidrs:
                    grp_cidrs.append(ent.cidr)
                sources.setdefault(ent.cidr, []).append(
                    {"group_name": g.name, "comment": ent.comment or "", "source": "group"}
                )

    allow_cidrs: List[str] = []
    deny_cidrs: List[str] = []
    if mode == "whitelist":
        allow_cidrs = list(dict.fromkeys(grp_cidrs + inline_allow))
        for c in inline_allow:
            sources.setdefault(c, []).append({"group_name": "监听独立配置", "comment": "", "source": "inline"})
        deny_cidrs = inline_deny
    elif mode == "blacklist":
        deny_cidrs = list(dict.fromkeys(grp_cidrs + inline_deny))
        for c in inline_deny:
            sources.setdefault(c, []).append({"group_name": "监听独立配置", "comment": "", "source": "inline"})

    try:
        return evaluate_ip_match(
            test_ip=payload.test_ip,
            acl_mode=mode,
            allow_cidrs=allow_cidrs,
            deny_cidrs=deny_cidrs,
            sources_by_cidr=sources,
            protected_paths=prot_paths,
            request_path=payload.request_path,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
