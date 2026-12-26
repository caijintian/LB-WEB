"""Comprehensive regression tests for OpenLB full-site bug audit & fixes."""

from types import SimpleNamespace

from app.database import SessionLocal
from app.models import LBCluster, ListenerRoute, UpstreamPool
from app.services.renderer_service import (
    render_haproxy_managed_sections,
    render_keepalived_config,
    render_nginx_configs,
)
from app.services.ssh_service import (
    rewrite_haproxy_external_backend,
    rewrite_haproxy_external_section,
    rewrite_nginx_external_server_block,
    sync_discovered_routing,
)


def _noop_hot_apply(db, cluster, triggered_by, reason="", sync_keepalived=False):
    return {
        "applied": True,
        "status": "published",
        "version": cluster.config_version + 1,
        "message": "ok",
        "log": "",
    }


def test_topology_endpoints_both_paths_work(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _noop_hot_apply)

    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "topo-audit-cl", "engine": "haproxy", "environment": "prod"},
    ).json()
    pool = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "topo-pool", "protocol": "http"},
    ).json()
    client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool["id"], "name": "s1", "address": "10.20.30.70", "port": 15672},
    )
    client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "topo-lsn",
            "protocol": "http",
            "bind_port": 18080,
            "default_pool_id": pool["id"],
        },
    )

    r_canonical = client.get(f"/api/clusters/{cl['id']}/topology", headers=admin_headers)
    r_alias = client.get(f"/api/metrics/topology/{cl['id']}", headers=admin_headers)
    assert r_canonical.status_code == 200, r_canonical.text
    assert r_alias.status_code == 200, r_alias.text
    assert r_canonical.json()["cluster"]["id"] == cl["id"]
    assert len(r_alias.json()["listeners"]) == 1
    assert len(r_alias.json()["pools"]) == 1
    assert len(r_alias.json()["pools"][0]["servers"]) == 1

    assert client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers).status_code == 200


def test_multi_vip_keepalived_rendering_and_cluster_duplicate_name_guard(
    client, admin_headers, monkeypatch
):
    monkeypatch.setattr("app.routers.clusters.hot_apply_cluster_config", _noop_hot_apply)

    cl1 = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={
            "name": "multi-vip-hap",
            "engine": "haproxy",
            "keepalived_enabled": True,
            "vip_addresses": ["10.20.30.136/24", "10.20.30.163/24"],
            "vrrp_router_id": 66,
            "vrrp_interface": "ens18",
        },
    )
    assert cl1.status_code == 201, cl1.text
    cl1_data = cl1.json()
    assert cl1_data["vip_address"] == "10.20.30.136"
    assert cl1_data["vip_addresses"] == ["10.20.30.136/24", "10.20.30.163/24"]

    ka_preview = client.get(
        f"/api/clusters/{cl1_data['id']}/keepalived-preview", headers=admin_headers
    )
    assert ka_preview.status_code == 200
    master_cfg = ka_preview.json()["master"]
    assert "10.20.30.136/24" in master_cfg
    assert "10.20.30.163/24" in master_cfg

    # Adding a third VIP via PUT keeps all 3 VIPs intact
    upd = client.put(
        f"/api/clusters/{cl1_data['id']}",
        headers=admin_headers,
        json={"vip_addresses": ["10.20.30.136/24", "10.20.30.163/24", "10.20.30.164/24"]},
    )
    assert upd.status_code == 200, upd.text
    assert len(upd.json()["vip_addresses"]) == 3

    # Cluster rename collision returns 409 instead of 500
    cl2 = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "other-hap-cl", "engine": "haproxy"},
    ).json()
    dup_upd = client.put(
        f"/api/clusters/{cl2['id']}",
        headers=admin_headers,
        json={"name": "multi-vip-hap"},
    )
    assert dup_upd.status_code == 409

    client.delete(f"/api/clusters/{cl1_data['id']}", headers=admin_headers)
    client.delete(f"/api/clusters/{cl2['id']}", headers=admin_headers)


def test_external_bindings_and_remote_sync_preserve_multi_vip_and_multi_domain():
    db = SessionLocal()
    try:
        hap_cl = LBCluster(name="ext-multi-vip-hap", engine="haproxy")
        ngx_cl = LBCluster(name="ext-multi-dom-ngx", engine="nginx")
        db.add_all([hap_cl, ngx_cl])
        db.commit()
        db.refresh(hap_cl)
        db.refresh(ngx_cl)

        # 1. Remote HAProxy config with 2 listeners on port 80 bound to different VIPs
        raw_hap = """
frontend rmq_web
    bind 10.20.30.136:80
    mode http
    default_backend rmq_be

frontend harbor_web
    bind 10.20.30.163:80
    mode http
    default_backend harbor_be

backend rmq_be
    mode http
    server r1 10.20.30.70:15672 check

backend harbor_be
    mode http
    option httpchk GET /api/v2.0/ping
    server h1 10.20.30.160:80 check
"""
        stats_hap = sync_discovered_routing(db, hap_cl, raw_hap)
        db.commit()
        assert stats_hap["created_listeners"] == 2
        assert stats_hap["created_pools"] == 2

        # Verify health check faithfully inferred (rmq_be -> tcp check, harbor_be -> http /api/v2.0/ping)
        rmq_pool = db.query(UpstreamPool).filter_by(cluster_id=hap_cl.id, name="rmq_be").one()
        harbor_pool = db.query(UpstreamPool).filter_by(cluster_id=hap_cl.id, name="harbor_be").one()
        assert rmq_pool.health_check_type == "tcp"
        assert harbor_pool.health_check_type == "http"
        assert harbor_pool.health_check_uri == "/api/v2.0/ping"

        # External -f file holds ONLY 10.20.30.136:80 -> 10.20.30.163:80 MUST still render in managed block!
        ext_hap_bindings = [
            {"name": "rmq_web", "bind_address": "10.20.30.136", "bind_port": 80, "protocol": "http"}
        ]
        rendered_hap = render_haproxy_managed_sections(
            db, hap_cl, exclude_names={"rmq_web", "rmq_be"}, exclude_bindings=ext_hap_bindings
        )
        assert "10.20.30.163:80" in rendered_hap
        assert "10.20.30.136:80" not in rendered_hap

        # 2. Remote Nginx config with 2 virtual hosts on port 80 with distinct server_names
        raw_ngx = """
http {
    upstream app_a { server 10.20.30.81:8080; }
    upstream app_b { server 10.20.30.82:8080; }
    server {
        listen 80;
        server_name a.k8s.com;
        location / { proxy_pass http://app_a; }
    }
    server {
        listen 80;
        server_name b.k8s.com;
        location / { proxy_pass http://app_b; }
    }
}
"""
        stats_ngx = sync_discovered_routing(db, ngx_cl, raw_ngx)
        db.commit()
        assert stats_ngx["created_listeners"] == 2

        # If external conf holds only a.k8s.com on port 80, b.k8s.com on port 80 MUST render in openlb_routes.conf
        ext_ngx_bindings = [
            {
                "name": "app_a-80",
                "bind_address": "0.0.0.0",
                "bind_port": 80,
                "protocol": "http",
                "domains": "a.k8s.com",
            }
        ]
        routes_cfg, _ = render_nginx_configs(db, ngx_cl, exclude_bindings=ext_ngx_bindings)
        assert "server_name b.k8s.com;" in routes_cfg
        assert "server_name a.k8s.com;" not in routes_cfg

        db.delete(hap_cl)
        db.delete(ngx_cl)
        db.commit()
    finally:
        db.close()


def test_duplicate_names_and_duplicate_backend_servers_blocked_409(
    client, admin_headers, monkeypatch
):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _noop_hot_apply)
    monkeypatch.setattr("app.routers.routing.runtime_set_server_state", lambda **kw: {"applied_live": True, "logs": []})

    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "dup-guard-cl", "engine": "haproxy"},
    ).json()

    # Duplicate pool name -> 409
    p1 = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "web-pool", "protocol": "http"},
    )
    assert p1.status_code == 201
    p_dup = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "web-pool", "protocol": "http"},
    )
    assert p_dup.status_code == 409

    pool_id = p1.json()["id"]

    # Duplicate backend server IP:Port or name -> 409
    s1 = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool_id, "name": "node-1", "address": "10.20.30.70", "port": 5672},
    )
    assert s1.status_code == 201
    s_dup_ep = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool_id, "name": "node-2", "address": "10.20.30.70", "port": 5672},
    )
    assert s_dup_ep.status_code == 409
    s_dup_name = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool_id, "name": "node-1", "address": "10.20.30.71", "port": 5672},
    )
    assert s_dup_name.status_code == 409

    # Same IP on different port -> 201, but changing port to collide -> 409
    s2 = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool_id, "name": "node-1b", "address": "10.20.30.70", "port": 5673},
    )
    assert s2.status_code == 201
    rt_collide = client.post(
        f"/api/routing/servers/{s2.json()['id']}/runtime",
        headers=admin_headers,
        json={"port": 5672, "apply_live": True},
    )
    assert rt_collide.status_code == 409

    # Duplicate listener name -> 409
    l1 = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "main-http", "protocol": "http", "bind_port": 8081},
    )
    assert l1.status_code == 201
    l_dup = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "main-http", "protocol": "http", "bind_port": 8082},
    )
    assert l_dup.status_code == 409

    # AlertRule rename duplicate -> 409 instead of 500
    ar1 = client.post(
        "/api/monitoring/alert-rules",
        headers=admin_headers,
        json={"name": "rule-a", "metric_key": "cpu_pct", "operator": ">=", "threshold": 85},
    ).json()
    ar2 = client.post(
        "/api/monitoring/alert-rules",
        headers=admin_headers,
        json={"name": "rule-b", "metric_key": "mem_pct", "operator": ">=", "threshold": 85},
    ).json()
    assert (
        client.put(
            f"/api/monitoring/alert-rules/{ar2['id']}",
            headers=admin_headers,
            json={"name": "rule-a"},
        ).status_code
        == 409
    )
    client.delete(f"/api/monitoring/alert-rules/{ar1['id']}", headers=admin_headers)
    client.delete(f"/api/monitoring/alert-rules/{ar2['id']}", headers=admin_headers)
    client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers)


def test_https_cert_required_cross_cluster_pool_guard_and_credential_in_use_guard(
    client, admin_headers, monkeypatch
):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _noop_hot_apply)
    monkeypatch.setattr("app.routers.certificates.hot_apply_cluster_config", _noop_hot_apply)
    monkeypatch.setattr("app.routers.clusters.probe_node", lambda db, node, **kw: {"status": "online"})

    cl1 = client.post("/api/clusters", headers=admin_headers, json={"name": "https-cl-1", "engine": "haproxy"}).json()
    cl2 = client.post("/api/clusters", headers=admin_headers, json={"name": "https-cl-2", "engine": "nginx"}).json()
    other_pool = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl2["id"], "name": "other-pool", "protocol": "http"},
    ).json()

    # Cross-cluster pool binding -> 400
    r_cross = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl1["id"],
            "name": "cross-pool-lsn",
            "protocol": "http",
            "bind_port": 8090,
            "default_pool_id": other_pool["id"],
        },
    )
    assert r_cross.status_code == 400

    # HTTPS listener without certificate_id -> 400
    r_no_cert = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl1["id"],
            "name": "https-no-cert",
            "protocol": "https",
            "bind_port": 8443,
        },
    )
    assert r_no_cert.status_code == 400
    assert "SSL 证书" in r_no_cert.json()["detail"]

    # Credential bound to a node cannot be deleted (409) until node switches auth_method
    cred = client.post(
        "/api/credentials",
        headers=admin_headers,
        json={"name": "prod-ssh-cred", "cred_type": "ssh_password", "username": "root", "secret": "secret123"},
    ).json()
    nd = client.post(
        "/api/clusters/nodes",
        headers=admin_headers,
        json={
            "cluster_id": cl1["id"],
            "name": "hap-node-1",
            "address": "10.20.30.134",
            "auth_method": "credential",
            "credential_id": cred["id"],
        },
    ).json()
    del_cred_blocked = client.delete(f"/api/credentials/{cred['id']}", headers=admin_headers)
    assert del_cred_blocked.status_code == 409
    assert "hap-node-1" in del_cred_blocked.json()["detail"]

    client.delete(f"/api/clusters/nodes/{nd['id']}", headers=admin_headers)
    assert client.delete(f"/api/credentials/{cred['id']}", headers=admin_headers).status_code == 200
    client.delete(f"/api/clusters/{cl1['id']}", headers=admin_headers)
    client.delete(f"/api/clusters/{cl2['id']}", headers=admin_headers)


def test_tcp_pool_normalization_and_external_section_full_sync(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _noop_hot_apply)

    cl = client.post("/api/clusters", headers=admin_headers, json={"name": "tcp-norm-cl", "engine": "haproxy"}).json()

    # Creating TCP pool with leftover health_check_type='http' & balance_algo='uri' auto-normalizes
    p = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "rmq-amqp",
            "protocol": "tcp",
            "balance_algo": "uri",
            "health_check_type": "http",
            "health_check_uri": "/healthz",
        },
    )
    assert p.status_code == 201
    assert p.json()["health_check_type"] == "tcp"
    assert p.json()["balance_algo"] == "roundrobin"

    # External HAProxy backend rewrite updates/clears `option httpchk` cleanly
    ext_be = """backend rmq_web
    mode http
    balance roundrobin
    option httpchk GET /healthz
    http-check expect rstatus (2|3)[0-9][0-9]
    server mq1 10.20.30.70:15672 weight 100 check
"""
    pool_tcp_hc = SimpleNamespace(
        name="rmq_web",
        protocol="http",
        balance_algo="leastconn",
        health_check_type="tcp",
        health_check_uri="/",
        health_check_interval=3000,
        health_check_fall=3,
        health_check_rise=2,
    )
    srvs = [
        SimpleNamespace(
            name="mq1",
            address="10.20.30.70",
            port=15672,
            weight=100,
            maxconn=1000,
            check_enabled=True,
            is_backup=False,
            state="ready",
        )
    ]
    rewritten_be, chg, _ = rewrite_haproxy_external_backend(ext_be, pool_tcp_hc, srvs)
    assert chg is True
    assert "option httpchk" not in rewritten_be
    assert "http-check expect" not in rewritten_be
    assert "balance leastconn" in rewritten_be

    # External HAProxy frontend rewrite syncs default_backend, proxy_protocol, ssl_redirect, and rate_limit_rps
    ext_fe = """frontend web_in
    bind 10.20.30.136:80
    mode http
    default_backend old_pool
"""
    lr_obj = ListenerRoute(
        name="web_in",
        protocol="http",
        bind_address="10.20.30.136",
        bind_port=80,
        proxy_protocol=True,
        ssl_redirect=True,
        rate_limit_rps=50,
        enabled=True,
    )
    rewritten_fe, chg_fe, matched_fe = rewrite_haproxy_external_section(
        ext_fe, lr_obj, [], default_pool_name="new_pool"
    )
    assert matched_fe and chg_fe
    assert "bind 10.20.30.136:80 accept-proxy" in rewritten_fe
    assert "default_backend new_pool" in rewritten_fe
    assert "redirect scheme https" in rewritten_fe
    assert "deny_status 429" in rewritten_fe

    # External Nginx multi-vhost file only modifies the matching server_name block
    ext_ngx_vhosts = """server {
    listen 80;
    server_name a.k8s.com;
    location / { proxy_pass http://pool_a; }
}
server {
    listen 80;
    server_name b.k8s.com;
    location / { proxy_pass http://pool_b; }
}
"""
    updated_ngx, chg_ngx, matched_ngx = rewrite_nginx_external_server_block(
        ext_ngx_vhosts,
        80,
        "0.0.0.0",
        ["    allow 10.20.20.0/24;", "    deny all;"],
        match_pool_name="pool_b",
        enabled=False,
        is_stream=False,
        domains="b.k8s.com",
    )
    assert matched_ngx and chg_ngx
    first_block, second_block = updated_ngx.split("}\nserver {")
    assert "return 503;" not in first_block
    assert "10.20.20.0/24" not in first_block
    assert "listen 80;\n" in first_block
    assert "server_name a.k8s.com;" in first_block
    assert "listen 80;\n" in second_block
    assert "return 503;" in second_block
    assert "10.20.20.0/24" in second_block
    assert "server_name b.k8s.com;" in second_block

    # Regression: external Nginx stream block with `listen 8514;` (no space before `;`) must NOT swallow next line `proxy_pass`
    ext_ngx_stream = """upstream logstash_servers {
    server 10.20.30.225:5044;
    server 10.20.30.226:5044;
}

server {
    listen 8514;
    proxy_pass logstash_servers;
    proxy_timeout 20s;
    proxy_connect_timeout 5s;
}
"""
    updated_st, chg_st, matched_st = rewrite_nginx_external_server_block(
        ext_ngx_stream,
        8514,
        "0.0.0.0",
        [],
        match_pool_name="logstash_servers",
        enabled=True,
        is_stream=True,
        proxy_protocol=False,
    )
    assert matched_st is True
    assert "listen 8514;\n    proxy_pass logstash_servers;" in updated_st
    assert "listen 8514 proxy_pass" not in updated_st

    updated_st_pp, chg_st_pp, _ = rewrite_nginx_external_server_block(
        ext_ngx_stream,
        8514,
        "0.0.0.0",
        [],
        match_pool_name="logstash_servers",
        enabled=True,
        is_stream=True,
        proxy_protocol=True,
    )
    assert chg_st_pp is True
    assert "listen 8514 proxy_protocol;\n    proxy_pass logstash_servers;" in updated_st_pp

    client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers)


def test_atomic_batch_endpoints_single_reload_and_port_collision_guard(
    client, admin_headers, monkeypatch
):
    calls = []

    def track_hot_apply(db, cluster, triggered_by, reason="", sync_keepalived=False):
        calls.append(reason)
        return {"applied": True, "status": "published", "version": 2, "message": "ok", "log": ""}

    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", track_hot_apply)
    monkeypatch.setattr("app.routers.routing.runtime_set_server_state", lambda **kw: {"applied_live": True, "logs": []})

    cl = client.post("/api/clusters", headers=admin_headers, json={"name": "batch-cl", "engine": "haproxy"}).json()
    p1 = client.post("/api/routing/pools", headers=admin_headers, json={"cluster_id": cl["id"], "name": "bp1", "protocol": "tcp"}).json()
    p2 = client.post("/api/routing/pools", headers=admin_headers, json={"cluster_id": cl["id"], "name": "bp2", "protocol": "tcp"}).json()

    s1 = client.post("/api/routing/servers", headers=admin_headers, json={"pool_id": p1["id"], "name": "m1", "address": "10.20.30.70", "port": 5672}).json()
    s2 = client.post("/api/routing/servers", headers=admin_headers, json={"pool_id": p1["id"], "name": "m2", "address": "10.20.30.70", "port": 5673}).json()
    s3 = client.post("/api/routing/servers", headers=admin_headers, json={"pool_id": p1["id"], "name": "m3", "address": "10.20.30.71", "port": 5672}).json()

    # Batch setting same port on two servers sharing IP 10.20.30.70 -> 409 atomic rejection
    calls.clear()
    r_collide = client.post(
        "/api/routing/servers/batch",
        headers=admin_headers,
        json={"action": "port", "ids": [s1["id"], s2["id"]], "port": 5679},
    )
    assert r_collide.status_code == 409
    assert len(calls) == 0

    # Batch setting weight on s1 & s3 -> 200 with ONLY ONE hot_apply_cluster_config call
    r_weight = client.post(
        "/api/routing/servers/batch",
        headers=admin_headers,
        json={"action": "weight", "ids": [s1["id"], s3["id"]], "weight": 50},
    )
    assert r_weight.status_code == 200
    assert len(calls) == 1

    # Batch listeners disable/enable/delete -> ONLY ONE hot_apply_cluster_config call each
    l1 = client.post("/api/routing/listeners", headers=admin_headers, json={"cluster_id": cl["id"], "name": "bl1", "protocol": "tcp", "bind_port": 15671}).json()
    l2 = client.post("/api/routing/listeners", headers=admin_headers, json={"cluster_id": cl["id"], "name": "bl2", "protocol": "tcp", "bind_port": 15672}).json()
    calls.clear()
    r_lbatch = client.post(
        "/api/routing/listeners/batch",
        headers=admin_headers,
        json={"action": "disable", "ids": [l1["id"], l2["id"]]},
    )
    assert r_lbatch.status_code == 200
    assert len(calls) == 1

    # Batch pools delete -> ONLY ONE hot_apply_cluster_config call
    calls.clear()
    r_pbatch = client.post(
        "/api/routing/pools/batch-delete",
        headers=admin_headers,
        json={"ids": [p1["id"], p2["id"]]},
    )
    assert r_pbatch.status_code == 200
    assert len(calls) == 1

    client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers)


def test_spa_path_traversal_blocked(client):
    for bad_path in ("/%2e%2e/.env", "/%2e%2e/app/config.py", "/..%2fapp%2fconfig.py"):
        r = client.get(bad_path)
        assert "MASTER_KEY" not in r.text
        assert "class Settings" not in r.text
        assert r.status_code in (400, 404)


def test_crypto_invalid_tag_and_fallback_key():
    from app.services.crypto_service import CryptoService

    old_svc = CryptoService("old-master-key-001")
    new_svc_no_fb = CryptoService("new-master-key-002")
    new_svc_with_fb = CryptoService("new-master-key-002", fallback_keys=["old-master-key-001"])

    ct = old_svc.encrypt("super-secret-password")
    assert ct is not None
    # Wrong key must gracefully return None instead of crashing with InvalidTag
    assert new_svc_no_fb.decrypt(ct) is None
    # Fallback key seamlessly decrypts historical ciphertexts
    assert new_svc_with_fb.decrypt(ct) == "super-secret-password"


def test_empty_whitelist_fail_closed_in_acl_and_renderers():
    from app.services.acl_service import evaluate_ip_match, resolve_listener_acl
    from app.services.renderer_service import build_haproxy_acl_lines, render_nginx_configs

    db = SessionLocal()
    try:
        cl = LBCluster(name="acl-failclosed-ngx", engine="nginx")
        db.add(cl)
        db.flush()
        pool = UpstreamPool(cluster_id=cl.id, name="fc_pool", protocol="http")
        db.add(pool)
        db.flush()
        lr = ListenerRoute(
            cluster_id=cl.id,
            name="fc-wl-empty",
            protocol="http",
            bind_address="0.0.0.0",
            bind_port=18999,
            default_pool_id=pool.id,
            acl_mode="whitelist",
            ip_whitelist="",
            enabled=True,
        )
        db.add(lr)
        db.commit()

        acl = resolve_listener_acl(db, lr)
        assert acl["effective_mode"] == "whitelist"
        ev = evaluate_ip_match(
            test_ip="10.20.30.50",
            acl_mode=acl["effective_mode"],
            allow_cidrs=acl["allow_cidrs"],
            deny_cidrs=acl["deny_cidrs"],
            request_path="/",
        )
        assert ev["allowed"] is False

        hap_http_lines = build_haproxy_acl_lines(acl, "http")
        assert any("http-request deny" in ln for ln in hap_http_lines)
        hap_tcp_lines = build_haproxy_acl_lines(acl, "tcp")
        assert any("tcp-request connection reject" in ln for ln in hap_tcp_lines)

        routes_cfg, up_cfg = render_nginx_configs(db, cl)
        assert "deny all;" in routes_cfg
        # Empty referenced Nginx upstream emits valid down placeholder instead of crashing nginx -t
        assert "server 127.0.0.1:1 down;" in up_cfg

        db.delete(cl)
        db.commit()
    finally:
        db.close()


def test_safe_ident_chinese_disambiguation_and_no_traversal():
    from app.services.renderer_service import _safe_ident

    s1 = _safe_ident("生产证书")
    s2 = _safe_ident("测试证书")
    assert s1 != s2
    assert ".." not in _safe_ident("../../etc/passwd")
    assert "/" not in _safe_ident("../../etc/passwd")
    # Pure ASCII preserves exact identifier
    assert _safe_ident("jms-web") == "jms-web"


def test_cert_key_mismatch_rejected_chinese_download_and_rotate(client, admin_headers):
    from app.services.cert_service import generate_self_signed_cert

    c1, k1, _ = generate_self_signed_cert("a.example.com")
    c2, k2, _ = generate_self_signed_cert("b.example.com")

    # Mismatched cert/key must return 400
    r_bad = client.post(
        "/api/certificates/upload",
        headers=admin_headers,
        json={"name": "mismatch-cert", "cert_pem": c1, "key_pem": k2},
    )
    assert r_bad.status_code == 400

    # Chinese certificate upload + download must succeed with RFC 5987 UTF-8 filename
    r_ok = client.post(
        "/api/certificates/upload",
        headers=admin_headers,
        json={"name": "华润核心证书", "cert_pem": c1, "key_pem": k1},
    )
    assert r_ok.status_code == 201, r_ok.text
    cid = r_ok.json()["id"]

    r_dl = client.get(f"/api/certificates/{cid}/download?kind=combined", headers=admin_headers)
    assert r_dl.status_code == 200
    assert "filename*=UTF-8''" in r_dl.headers.get("content-disposition", "")

    # In-place certificate rotation via PUT
    r_rot = client.put(
        f"/api/certificates/{cid}",
        headers=admin_headers,
        json={"cert_pem": c2, "key_pem": k2, "auto_sync": False},
    )
    assert r_rot.status_code == 200, r_rot.text
    assert "b.example.com" in r_rot.json()["domains"]

    assert client.delete(f"/api/certificates/{cid}", headers=admin_headers).status_code == 200


def test_jwt_revoked_on_password_change_and_iam_privilege_escalation_blocked(client, admin_headers):
    # Create a custom role with iam:manage (NOT super_admin)
    r_role = client.post(
        "/api/auth/roles",
        headers=admin_headers,
        json={"name": "次级权限管理员", "description": "test", "permissions": ["iam:manage", "lb:view"]},
    )
    assert r_role.status_code == 201
    sub_role_code = r_role.json()["code"]

    r_usr = client.post(
        "/api/auth/users",
        headers=admin_headers,
        json={
            "username": "sub_iam_mgr",
            "password": "OldPassword123",
            "display_name": "Sub Mgr",
            "role": sub_role_code,
            "scope_type": "all",
        },
    )
    assert r_usr.status_code == 201
    uid = r_usr.json()["id"]

    tok1 = client.post(
        "/api/auth/login", json={"username": "sub_iam_mgr", "password": "OldPassword123"}
    ).json()["access_token"]
    sub_headers = {"Authorization": f"Bearer {tok1}"}

    # Non-super_admin iam:manage user MUST NOT be able to create a super_admin
    r_esc = client.post(
        "/api/auth/users",
        headers=sub_headers,
        json={"username": "rogue_sa", "password": "Password123", "role": "super_admin"},
    )
    assert r_esc.status_code == 403

    # Self-service password change immediately invalidates tok1
    r_pwd = client.post(
        "/api/auth/me/password",
        headers=sub_headers,
        json={"old_password": "OldPassword123", "new_password": "NewPassword456"},
    )
    assert r_pwd.status_code == 200
    assert client.get("/api/auth/me", headers=sub_headers).status_code == 401

    # New password login works
    r_login2 = client.post(
        "/api/auth/login", json={"username": "sub_iam_mgr", "password": "NewPassword456"}
    )
    assert r_login2.status_code == 200

    client.delete(f"/api/auth/users/{uid}", headers=admin_headers)
    client.delete(f"/api/auth/roles/{r_role.json()['id']}", headers=admin_headers)


def test_metrics_ports_empty_node_version_ok_rate_and_utc_timestamps(client, admin_headers):
    from datetime import datetime, timezone
    from app.models import LBNode, PortMetricSample

    db = SessionLocal()
    try:
        cl = LBCluster(name="metrics-emptyver-cl", engine="haproxy")
        db.add(cl)
        db.flush()
        node = LBNode(
            cluster_id=cl.id,
            name="m-node-1",
            address="10.20.30.222",
            engine_version="",  # formerly triggered AttributeError on cl.detected_engine_version
            status="online",
            service_active=True,
        )
        lr = ListenerRoute(
            cluster_id=cl.id,
            name="tcp-err-lsn",
            protocol="tcp",
            bind_address="0.0.0.0",
            bind_port=19999,
            enabled=True,
        )
        db.add_all([node, lr])
        db.flush()
        db.add(
            PortMetricSample(
                cluster_id=cl.id,
                listener_id=lr.id,
                listener_name=lr.name,
                bind_port=lr.bind_port,
                conn_errors=10,
                hrsp_3xx=3,
                sampled_at=datetime.now(timezone.utc),
            )
        )
        db.commit()
        cid = cl.id
    finally:
        db.close()

    resp = client.get(f"/api/metrics/ports?range=1h&cluster_id={cid}", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["nodes"][0]["engine_version"] == "HAPROXY"
    assert "hrsp_3xx_series" in body["summary"]
    assert body["ports"][0]["ok_rate"] != "100%"
    assert body["effective_start"].endswith("+00:00") or body["effective_start"].endswith("Z")

    client.delete(f"/api/clusters/{cid}", headers=admin_headers)


def test_alert_rules_degraded_node_maint_exclusion_and_auto_resolve():
    from app.models import AlertEvent, AlertRule, BackendServer, LBNode
    from app.services.alert_service import evaluate_alert_rules

    db = SessionLocal()
    try:
        cl = LBCluster(name="alert-eval-cl", engine="haproxy")
        db.add(cl)
        db.flush()
        node = LBNode(
            cluster_id=cl.id,
            name="deg-node",
            address="10.20.30.223",
            status="degraded",
            service_active=False,
        )
        pool = UpstreamPool(cluster_id=cl.id, name="alert-pool", protocol="http")
        db.add_all([node, pool])
        db.flush()
        # Intentionally paused server (state='maint') must NOT trigger backend_unhealthy
        srv = BackendServer(
            pool_id=pool.id,
            name="planned-maint",
            address="10.20.30.224",
            port=8080,
            state="maint",
            runtime_status="MAINT",
        )
        r_off = AlertRule(
            name="test-deg-off-rule",
            metric_key="node_offline",
            operator=">=",
            threshold=1,
            cluster_id=cl.id,
            notify_enabled=False,
            enabled=True,
        )
        r_be = AlertRule(
            name="test-planned-maint-rule",
            metric_key="backend_unhealthy",
            operator=">=",
            threshold=1,
            cluster_id=cl.id,
            notify_enabled=False,
            enabled=True,
        )
        db.add_all([srv, r_off, r_be])
        db.commit()

        fired = evaluate_alert_rules(db)
        fired_rule_ids = {ev.rule_id for ev in fired}
        assert r_off.id in fired_rule_ids
        assert r_be.id not in fired_rule_ids

        # Recover node -> next evaluation auto-resolves the alert event
        node.status = "online"
        node.service_active = True
        db.commit()
        evaluate_alert_rules(db)
        ev_after = db.query(AlertEvent).filter(AlertEvent.rule_id == r_off.id).first()
        assert ev_after is not None and ev_after.resolved is True and ev_after.resolved_at is not None

        db.query(AlertEvent).filter(AlertEvent.cluster_id == cl.id).delete()
        db.query(AlertRule).filter(AlertRule.id.in_([r_off.id, r_be.id])).delete()
        db.delete(cl)
        db.commit()
    finally:
        db.close()


def test_haproxy_domains_routing_and_cross_layer_pool_guard(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _noop_hot_apply)

    cl = client.post(
        "/api/clusters", headers=admin_headers, json={"name": "hap-dom-cl", "engine": "haproxy"}
    ).json()
    tcp_pool = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "tcp-only-pool", "protocol": "tcp"},
    ).json()
    http_pool = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "http-api-pool", "protocol": "http"},
    ).json()

    # Cross-layer mismatch: HTTP listener binding TCP pool -> 400
    r_bad = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "bad-cross-lsn",
            "protocol": "http",
            "bind_port": 18088,
            "default_pool_id": tcp_pool["id"],
        },
    )
    assert r_bad.status_code == 400

    # Valid HTTP listener with domain + path_prefix renders explicit HAProxy host/path ACL routing
    r_ok = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "api-dom-lsn",
            "protocol": "http",
            "bind_port": 18089,
            "domains": "api.example.com",
            "path_prefix": "/v1",
            "default_pool_id": http_pool["id"],
        },
    )
    assert r_ok.status_code == 201
    prev = client.get(f"/api/releases/{cl['id']}/preview", headers=admin_headers).json()
    assert "req.hdr(host),field(1,:) -i api.example.com" in prev["rendered_config"]
    assert "path_beg /v1" in prev["rendered_config"]
    assert "use_backend be_http-api-pool" in prev["rendered_config"]
    assert "deny_status 404" in prev["rendered_config"]

    client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers)


def test_topology_snapshot_restore_and_webhook_ssrf_guard(client, admin_headers):
    from app.services.ssh_service import (
        restore_cluster_topology_snapshot,
        serialize_cluster_topology_snapshot,
    )

    # SSRF guard on webhook notification creation
    for bad_url in (
        "http://127.0.0.1:8060/api/health",
        "http://169.254.169.254/latest/meta-data/",
        "file:///etc/passwd",
    ):
        r = client.post(
            "/api/governance/notifications",
            headers=admin_headers,
            json={"name": "ssrf-test", "channel_type": "webhook", "webhook_url": bad_url},
        )
        assert r.status_code == 400

    # Topology snapshot serialize -> mutate -> restore roundtrip
    db = SessionLocal()
    try:
        cl = LBCluster(name="topo-snap-cl", engine="nginx")
        db.add(cl)
        db.flush()
        p = UpstreamPool(cluster_id=cl.id, name="snap-pool", protocol="http")
        db.add(p)
        db.flush()
        lr = ListenerRoute(
            cluster_id=cl.id,
            name="snap-lsn",
            protocol="http",
            bind_address="0.0.0.0",
            bind_port=18111,
            default_pool_id=p.id,
            enabled=True,
        )
        db.add(lr)
        db.commit()

        snap_json = serialize_cluster_topology_snapshot(db, cl)
        # Mutate topology: delete listener and add bogus pool
        db.delete(lr)
        db.add(UpstreamPool(cluster_id=cl.id, name="bogus-pool", protocol="http"))
        db.commit()

        assert restore_cluster_topology_snapshot(db, cl, snap_json) is True
        db.commit()
        restored_lrs = db.query(ListenerRoute).filter(ListenerRoute.cluster_id == cl.id).all()
        restored_pools = db.query(UpstreamPool).filter(UpstreamPool.cluster_id == cl.id).all()
        assert len(restored_lrs) == 1 and restored_lrs[0].name == "snap-lsn"
        assert len(restored_pools) == 1 and restored_pools[0].name == "snap-pool"

        db.delete(cl)
        db.commit()
    finally:
        db.close()
