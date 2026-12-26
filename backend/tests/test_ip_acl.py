"""Comprehensive automated tests for HAProxy & Nginx IP Whitelist / Access Control (ACL)."""

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
import pytest

from app.database import SessionLocal
from app.models import BackendServer, IPACLEntry, IPACLGroup, LBCluster, ListenerRoute, UpstreamPool
from app.services.acl_service import (
    normalize_cidr,
    parse_batch_entries_text,
    reclaim_expired_acl_entries,
)
from app.services.renderer_service import (
    parse_existing_haproxy_cfg,
    parse_existing_nginx_conf,
    render_haproxy_config,
    render_nginx_configs,
    render_nginx_stream_config,
)
from app.services.ssh_service import (
    OPENLB_ACL_BEGIN,
    OPENLB_STATE_BEGIN,
    rewrite_haproxy_external_section,
    rewrite_nginx_external_server_block,
    rewrite_nginx_server_acl_block,
)


def test_cidr_normalization_and_batch_parser():
    assert normalize_cidr("10.20.30.1") == "10.20.30.1"
    assert normalize_cidr("10.20.30.1/32") == "10.20.30.1"
    assert normalize_cidr("10.20.30.55/24") == "10.20.30.0/24"
    assert normalize_cidr("2001:db8::1/64") == "2001:db8::/64"

    for bad in ("10.20.30.999", "192.168.1.0/33", "all", "10.0.0.1; rm -rf /"):
        with pytest.raises(ValueError):
            normalize_cidr(bad)

    raw = """
    # pure comment
    10.20.20.0/24 # 办公网段
    10.20.30.5/24 生产K8s
    192.168.10.1, 192.168.10.2
    10.20.20.0/24 # duplicate ignored
    """
    parsed = parse_batch_entries_text(raw, default_comment="默认备注")
    assert parsed == [
        ("10.20.20.0/24", "办公网段"),
        ("10.20.30.0/24", "生产K8s"),
        ("192.168.10.1", "默认备注"),
        ("192.168.10.2", "默认备注"),
    ]


def test_acl_group_crud_evaluate_and_expiry_reclaim(client: TestClient, admin_headers: dict):
    # 0. Starts cleanly with zero demo ACL groups
    init_groups = client.get("/api/acls/groups", headers=admin_headers)
    assert init_groups.status_code == 200

    # 1. Create reusable ACL group with initial batch entries
    g_res = client.post(
        "/api/acls/groups",
        headers=admin_headers,
        json={
            "name": "office-egress-test",
            "description": "办公出口与运维跳板",
            "initial_entries_text": "10.20.20.0/24 # 办公内网\n10.20.30.5/32 # 跳板机",
        },
    )
    assert g_res.status_code == 201, g_res.text
    gid = g_res.json()["id"]
    assert g_res.json()["active_count"] == 2

    # 2. Batch add with duplicate skip + temporary expiring entry
    past_exp = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    b_res = client.post(
        f"/api/acls/groups/{gid}/entries/batch",
        headers=admin_headers,
        json={
            "raw_text": "10.20.20.0/24\n172.16.8.10 # 临时联调",
            "expires_at": past_exp,
        },
    )
    assert b_res.status_code == 201, b_res.text
    assert b_res.json()["added_count"] == 1
    assert "10.20.20.0/24" in b_res.json()["skipped_duplicates"]

    # 3. Create HAProxy & Nginx clusters and bind listeners to the ACL group
    c_hap = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "acl-test-hap", "engine": "haproxy"},
    )
    assert c_hap.status_code == 201
    hap_cid = c_hap.json()["id"]

    l_hap = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": hap_cid,
            "name": "admin-web",
            "protocol": "http",
            "bind_port": 18080,
            "acl_mode": "whitelist",
            "acl_group_ids": [gid],
            "ip_whitelist": "198.51.100.7",
            "acl_protected_paths": "/admin, /actuator",
            "acl_deny_status": 403,
        },
    )
    assert l_hap.status_code == 201, l_hap.text
    lid = l_hap.json()["id"]
    assert l_hap.json()["acl_summary"]["effective_mode"] == "whitelist"
    # Active count excludes already-expired 172.16.8.10: 2 from group + 1 inline = 3
    assert l_hap.json()["acl_summary"]["active_cidr_count"] == 3

    # 4. Reject invalid CIDR on listener update
    bad_up = client.put(
        f"/api/routing/listeners/{lid}",
        headers=admin_headers,
        json={"ip_whitelist": "999.999.1.1"},
    )
    assert bad_up.status_code == 400

    # 5. Evaluate IP match against listener (allowed on protected path, denied on protected path, allowed on public path)
    ev1 = client.post(
        "/api/acls/evaluate",
        headers=admin_headers,
        json={"listener_id": lid, "test_ip": "10.20.20.88", "request_path": "/admin/users"},
    )
    assert ev1.status_code == 200
    assert ev1.json()["allowed"] is True
    assert ev1.json()["matched_cidr"] == "10.20.20.0/24"
    assert ev1.json()["matched_group"] == "office-egress-test"

    ev2 = client.post(
        "/api/acls/evaluate",
        headers=admin_headers,
        json={"listener_id": lid, "test_ip": "203.0.113.99", "request_path": "/admin/users"},
    )
    assert ev2.status_code == 200
    assert ev2.json()["allowed"] is False

    ev3 = client.post(
        "/api/acls/evaluate",
        headers=admin_headers,
        json={"listener_id": lid, "test_ip": "203.0.113.99", "request_path": "/public/health"},
    )
    assert ev3.status_code == 200
    assert ev3.json()["allowed"] is True

    # 6. Deleting referenced group without force=true returns 409
    del_blk = client.delete(f"/api/acls/groups/{gid}", headers=admin_headers)
    assert del_blk.status_code == 409

    # 7. Background expiry reclaimer disables expired entry and logs audit
    db = SessionLocal()
    try:
        reclaim_res = reclaim_expired_acl_entries(db)
        assert reclaim_res["reclaimed"] >= 1
        ent_exp = db.query(IPACLEntry).filter(IPACLEntry.group_id == gid, IPACLEntry.cidr == "172.16.8.10").first()
        assert ent_exp is not None
        assert ent_exp.enabled is False
        assert ent_exp.expired_reclaimed is True
    finally:
        db.close()

    # 8. Prometheus /metrics exports ACL metrics
    m_res = client.get("/metrics")
    assert m_res.status_code == 200
    assert "openlb_acl_groups_total" in m_res.text
    assert "openlb_acl_entries_active" in m_res.text
    assert "openlb_listener_acl_enabled" in m_res.text

    # 9. Force delete unbinds cleanly
    del_ok = client.delete(f"/api/acls/groups/{gid}?force=true", headers=admin_headers)
    assert del_ok.status_code == 200
    client.delete(f"/api/clusters/{hap_cid}", headers=admin_headers)


def test_haproxy_and_nginx_l4_l7_acl_rendering_and_parsing():
    db = SessionLocal()
    try:
        grp = IPACLGroup(name="render-acl-grp", description="test")
        db.add(grp)
        db.flush()
        # Add 35 CIDRs to verify HAProxy 30-item chunking
        for i in range(1, 36):
            db.add(IPACLEntry(group_id=grp.id, cidr=f"10.50.{i}.0/24", enabled=True))
        db.flush()

        # --- HAProxy cluster ---
        hap_cl = LBCluster(name="render-hap-acl", engine="haproxy")
        db.add(hap_cl)
        db.flush()
        hap_pool_http = UpstreamPool(cluster_id=hap_cl.id, name="web_pool", protocol="http")
        hap_pool_tcp = UpstreamPool(cluster_id=hap_cl.id, name="db_pool", protocol="tcp")
        db.add_all([hap_pool_http, hap_pool_tcp])
        db.flush()
        db.add(BackendServer(pool_id=hap_pool_http.id, name="web1", address="10.1.1.10", port=8080))
        db.add(BackendServer(pool_id=hap_pool_tcp.id, name="db1", address="10.1.1.20", port=3306))

        lr_hap_l7 = ListenerRoute(
            cluster_id=hap_cl.id,
            name="site_80",
            protocol="http",
            bind_port=80,
            default_pool_id=hap_pool_http.id,
            ssl_redirect=True,
            acl_mode="whitelist",
            acl_group_ids_json=f"[{grp.id}]",
            client_ip_source="xff",
            trusted_proxies="172.16.0.0/12",
            acl_deny_status=404,
            acl_protected_paths="/admin",
            enabled=True,
        )
        lr_hap_l4 = ListenerRoute(
            cluster_id=hap_cl.id,
            name="mysql_3306",
            protocol="tcp",
            bind_port=3306,
            default_pool_id=hap_pool_tcp.id,
            acl_mode="whitelist",
            ip_whitelist="10.20.30.0/24",
            enabled=True,
        )
        db.add_all([lr_hap_l7, lr_hap_l4])
        db.commit()

        hap_cfg = render_haproxy_config(db, hap_cl)
        # Chunking produces >= 2 acl lines for 35 CIDRs
        assert hap_cfg.count("acl openlb_allow_xff req.hdr_ip(X-Forwarded-For,-1)") == 2
        assert "acl openlb_trusted_proxy src 172.16.0.0/12" in hap_cfg
        assert "acl openlb_prot_path path_beg /admin" in hap_cfg
        assert "http-request deny deny_status 404 if openlb_prot_path openlb_trusted_proxy !openlb_allow_xff" in hap_cfg
        # ACL must appear BEFORE ssl_redirect
        assert hap_cfg.index("http-request deny deny_status 404") < hap_cfg.index("http-request redirect scheme https")
        # L4 TCP reject
        assert "acl openlb_allow src 10.20.30.0/24" in hap_cfg
        assert "tcp-request connection reject if !openlb_allow" in hap_cfg

        # Reverse parse HAProxy ACLs
        parsed_hap = parse_existing_haproxy_cfg(hap_cfg)
        tcp_fe = next(fe for fe in parsed_hap["frontends"] if fe["bind_port"] == 3306)
        assert tcp_fe["acl_mode"] == "whitelist"
        assert "10.20.30.0/24" in tcp_fe["ip_whitelist"]

        # --- Nginx cluster ---
        ngx_cl = LBCluster(name="render-ngx-acl", engine="nginx")
        db.add(ngx_cl)
        db.flush()
        ngx_pool_http = UpstreamPool(cluster_id=ngx_cl.id, name="api_up", protocol="http")
        ngx_pool_tcp = UpstreamPool(cluster_id=ngx_cl.id, name="redis_up", protocol="tcp")
        db.add_all([ngx_pool_http, ngx_pool_tcp])
        db.flush()
        db.add(BackendServer(pool_id=ngx_pool_http.id, name="api1", address="10.2.1.10", port=8000))
        db.add(BackendServer(pool_id=ngx_pool_tcp.id, name="rds1", address="10.2.1.20", port=6379))

        lr_ngx_l7 = ListenerRoute(
            cluster_id=ngx_cl.id,
            name="api_80",
            protocol="http",
            bind_port=8088,
            default_pool_id=ngx_pool_http.id,
            ssl_redirect=True,
            acl_mode="whitelist",
            ip_whitelist="10.20.20.0/24, 10.20.30.10",
            client_ip_source="xff",
            trusted_proxies="172.16.0.0/12",
            acl_deny_status=403,
            enabled=True,
        )
        lr_ngx_444 = ListenerRoute(
            cluster_id=ngx_cl.id,
            name="admin_8089",
            protocol="http",
            bind_port=8089,
            default_pool_id=ngx_pool_http.id,
            acl_mode="whitelist",
            ip_whitelist="10.20.20.1",
            acl_deny_status=444,
            acl_protected_paths="/admin",
            enabled=True,
        )
        lr_ngx_l4 = ListenerRoute(
            cluster_id=ngx_cl.id,
            name="redis_6379",
            protocol="tcp",
            bind_port=6379,
            default_pool_id=ngx_pool_tcp.id,
            acl_mode="whitelist",
            ip_whitelist="10.20.30.0/24",
            enabled=True,
        )
        db.add_all([lr_ngx_l7, lr_ngx_444, lr_ngx_l4])
        db.commit()

        routes_cfg, _ = render_nginx_configs(db, ngx_cl)
        stream_cfg = render_nginx_stream_config(db, ngx_cl)

        # Nginx L7: realip + allow/deny BEFORE return 301
        assert "set_real_ip_from 172.16.0.0/12;" in routes_cfg
        assert "real_ip_header X-Forwarded-For;" in routes_cfg
        assert "allow 10.20.20.0/24;" in routes_cfg
        assert "allow 10.20.30.10;" in routes_cfg
        assert routes_cfg.index("deny all;") < routes_cfg.index("return 301 https://$host$request_uri;")

        # Nginx L7 444 silent-drop + path-scoped location ^~ /admin
        assert f"geo $openlb_acl_{lr_ngx_444.id}" in routes_cfg
        assert "location ^~ /admin {" in routes_cfg
        assert f"if ($openlb_acl_{lr_ngx_444.id} = 0) {{ return 444; }}" in routes_cfg

        # Nginx L4 stream whitelist
        assert "listen 6379;" in stream_cfg
        assert "allow 10.20.30.0/24;" in stream_cfg
        assert "deny all;" in stream_cfg

        # Reverse parse Nginx L4 + L7 ACLs
        parsed_ngx = parse_existing_nginx_conf(routes_cfg + "\nstream {\n" + stream_cfg + "\n}")
        p_8088 = next(s for s in parsed_ngx["servers"] if s["bind_port"] == 8088)
        assert p_8088["acl_mode"] == "whitelist"
        assert "10.20.20.0/24" in p_8088["ip_whitelist"]
        p_6379 = next(s for s in parsed_ngx["servers"] if s["bind_port"] == 6379)
        assert p_6379["acl_mode"] == "whitelist"
        assert "10.20.30.0/24" in p_6379["ip_whitelist"]

        # External Nginx .conf non-destructive ACL rewrite & clean removal
        ext_conf = """server {
    listen 8000 ssl;
    server_name ceph01;
    location / {
        proxy_pass https://ceph;
    }
}
"""
        rewritten, changed = rewrite_nginx_server_acl_block(
            ext_conf, 8000, ["    allow 10.20.30.0/24;", "    deny all;"]
        )
        assert changed is True
        assert OPENLB_ACL_BEGIN in rewritten
        assert "allow 10.20.30.0/24;" in rewritten
        assert "proxy_pass https://ceph;" in rewritten

        cleared, changed2 = rewrite_nginx_server_acl_block(rewritten, 8000, [])
        assert changed2 is True
        assert OPENLB_ACL_BEGIN not in cleared
        assert "allow 10.20.30.0/24;" not in cleared

        # Cleanup test records
        db.delete(hap_cl)
        db.delete(ngx_cl)
        db.delete(grp)
        db.commit()
    finally:
        db.close()


def test_external_haproxy_and_nginx_in_place_port_acl_and_state_rewrite():
    jms_cfg = """listen jms-web
    bind 10.20.30.136:80
    mode http
    stick-table type ip size 200k expire 30m
    stick on src
    balance leastconn
    server 10.20.30.210 10.20.30.210:80 weight 1 cookie web01 check inter 2s rise 2 fall 3
    server 10.20.30.211 10.20.30.211:80 weight 1 cookie web02 check inter 2s rise 2 fall 3

listen jms-ssh
    bind 10.20.30.136:2222
    mode tcp
    server 10.20.30.210 10.20.30.210:2222 weight 1 check
"""
    lr_port = ListenerRoute(
        name="jms-web",
        protocol="http",
        bind_address="10.20.30.136",
        bind_port=3456,
        enabled=True,
    )
    acl_lines = [
        "    acl openlb_allow src 10.20.20.0/24",
        "    http-request deny deny_status 403 if !openlb_allow",
    ]
    updated, changed, matched = rewrite_haproxy_external_section(jms_cfg, lr_port, acl_lines)
    assert matched is True and changed is True
    assert "bind 10.20.30.136:3456" in updated
    assert "bind 10.20.30.136:80" not in updated
    assert "bind 10.20.30.136:2222" in updated
    assert "stick-table type ip size 200k expire 30m" in updated
    assert "server 10.20.30.210 10.20.30.210:80 weight 1 cookie web01" in updated
    assert OPENLB_ACL_BEGIN in updated
    assert "acl openlb_allow src 10.20.20.0/24" in updated

    # Disable listener -> adds native HAProxy `disabled` block, clears ACL when empty
    lr_off = ListenerRoute(
        name="jms-web",
        protocol="http",
        bind_address="10.20.30.136",
        bind_port=3456,
        enabled=False,
    )
    off_txt, chg2, m2 = rewrite_haproxy_external_section(updated, lr_off, [])
    assert m2 is True and chg2 is True
    assert OPENLB_STATE_BEGIN in off_txt
    assert "    disabled\n" in off_txt
    assert OPENLB_ACL_BEGIN not in off_txt

    # Re-enable and revert port to 80
    lr_back = ListenerRoute(
        name="jms-web",
        protocol="http",
        bind_address="10.20.30.136",
        bind_port=80,
        enabled=True,
    )
    back_txt, chg3, _ = rewrite_haproxy_external_section(off_txt, lr_back, [])
    assert chg3 is True
    assert "bind 10.20.30.136:80" in back_txt
    assert OPENLB_STATE_BEGIN not in back_txt

    # External Nginx server {} port change matched via upstream name + ssl flag preserved
    ngx_ext = """server {
    listen 8000 ssl;
    server_name ceph01;
    location / {
        proxy_pass https://ceph;
    }
}
"""
    n_upd, n_chg, n_mat = rewrite_nginx_external_server_block(
        ngx_ext,
        bind_port=8443,
        bind_address="0.0.0.0",
        acl_directives=["    allow 10.20.30.0/24;", "    deny all;"],
        match_pool_name="ceph",
    )
    assert n_mat is True and n_chg is True
    assert "listen 8443 ssl;" in n_upd
    assert "listen 8000 ssl;" not in n_upd
    assert "allow 10.20.30.0/24;" in n_upd
    assert "proxy_pass https://ceph;" in n_upd
