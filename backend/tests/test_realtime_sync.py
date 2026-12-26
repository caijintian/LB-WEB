"""Regression tests verifying 100% immediate disk-config synchronization for all LB WEB mutations."""

from types import SimpleNamespace

from app.services.ssh_service import (
    rewrite_haproxy_external_backend,
    rewrite_nginx_external_server_block,
    rewrite_nginx_upstream_block,
)


def test_runtime_weight_pool_cluster_and_cert_mutations_always_hot_apply(client, admin_headers, monkeypatch):
    calls = []

    def fake_hot_apply(db, cluster, triggered_by, reason="", sync_keepalived=False):
        calls.append(
            {
                "cluster_id": cluster.id,
                "engine": cluster.engine,
                "reason": reason,
                "sync_keepalived": sync_keepalived,
            }
        )
        return {
            "applied": True,
            "status": "published",
            "version": cluster.config_version + 1,
            "message": "mock synced",
            "log": "",
        }

    def fake_runtime_set(db, cluster, pool, server, target_state, target_weight, apply_live=True):
        if target_state is not None:
            server.state = target_state
        if target_weight is not None:
            server.weight = target_weight
        db.commit()
        return {"applied_live": apply_live, "logs": ["mock socket"]}

    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", fake_hot_apply)
    monkeypatch.setattr("app.routers.routing.runtime_set_server_state", fake_runtime_set)
    monkeypatch.setattr("app.routers.clusters.hot_apply_cluster_config", fake_hot_apply)
    monkeypatch.setattr("app.routers.certificates.hot_apply_cluster_config", fake_hot_apply)

    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "sync-check-hap", "engine": "haproxy", "environment": "prod"},
    ).json()

    # 1. Creating a pool must trigger hot_apply_cluster_config
    calls.clear()
    pool_resp = client.post(
        "/api/routing/pools",
        headers=admin_headers,
        json={"cluster_id": cl["id"], "name": "harbor-sync", "protocol": "http"},
    )
    assert pool_resp.status_code == 201, pool_resp.text
    assert len(calls) == 1 and "创建服务器组" in calls[0]["reason"]
    pool = pool_resp.json()

    # 2. Adding a server triggers hot_apply_cluster_config
    calls.clear()
    srv = client.post(
        "/api/routing/servers",
        headers=admin_headers,
        json={"pool_id": pool["id"], "name": "h161", "address": "10.20.30.161", "port": 80, "weight": 0},
    ).json()
    assert len(calls) == 1

    # 3. Changing ONLY weight (0 -> 100) via /runtime MUST also persist to disk via hot_apply_cluster_config
    calls.clear()
    rt = client.post(
        f"/api/routing/servers/{srv['id']}/runtime",
        headers=admin_headers,
        json={"weight": 100, "apply_live": True},
    )
    assert rt.status_code == 200, rt.text
    assert rt.json()["weight"] == 100
    assert rt.json()["apply_result"]["applied"] is True
    assert len(calls) == 1 and "weight=100" in calls[0]["reason"]

    # 4. Updating cluster Keepalived VIP / global snippet triggers hot_apply_cluster_config with sync_keepalived=True
    calls.clear()
    upd = client.put(
        f"/api/clusters/{cl['id']}",
        headers=admin_headers,
        json={
            "keepalived_enabled": True,
            "vip_address": "10.20.30.163",
            "global_custom_snippet": "maxconn 50000",
        },
    )
    assert upd.status_code == 200, upd.text
    assert len(calls) == 1 and calls[0]["sync_keepalived"] is True

    # 5. Deleting a certificate bound to a listener triggers hot_apply_cluster_config on referencing cluster
    cert = client.post(
        "/api/certificates/self-signed",
        headers=admin_headers,
        json={"name": "sync-test-cert", "common_name": "harbor.k8s.com", "valid_days": 365},
    ).json()
    client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "https-sync",
            "protocol": "https",
            "bind_port": 8443,
            "default_pool_id": pool["id"],
            "certificate_id": cert["id"],
        },
    )
    calls.clear()
    # Default delete blocks while bound to an active HTTPS listener (409 guard)
    d_block = client.delete(f"/api/certificates/{cert['id']}", headers=admin_headers)
    assert d_block.status_code == 409
    assert "HTTPS" in d_block.json()["detail"]

    # Force-deleting unbinds & safely disables the HTTPS listener, triggering hot_apply_cluster_config
    d_cert = client.delete(f"/api/certificates/{cert['id']}?force=true", headers=admin_headers)
    assert d_cert.status_code == 200
    assert len(calls) == 1 and "删除证书" in calls[0]["reason"]

    # Cleanup
    assert client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers).status_code == 200


def test_nginx_external_upstream_weight_zero_algo_and_listener_stop_sync():
    raw_up = """upstream harbor_pool {
    ip_hash;
    server 10.20.30.160:80 weight=100 max_fails=3;
    server 10.20.30.161:80 weight=100;
    keepalive 32;
}
"""
    servers = [
        SimpleNamespace(address="10.20.30.160", port=80, weight=100, is_backup=False, state="ready"),
        SimpleNamespace(address="10.20.30.161", port=80, weight=0, is_backup=False, state="ready"),
    ]
    updated, changed = rewrite_nginx_upstream_block(
        raw_up, "harbor_pool", servers, balance_algo="leastconn", keepalive_conns=64, is_stream=False
    )
    assert changed is True
    assert "least_conn;" in updated
    assert "ip_hash;" not in updated
    assert "server 10.20.30.160:80 weight=100 max_fails=3;" in updated
    assert "server 10.20.30.161:80 weight=1 down;" in updated
    assert "keepalive 64;" in updated

    # Re-enabling weight to 50 removes `down`
    servers[1].weight = 50
    updated2, changed2 = rewrite_nginx_upstream_block(
        updated, "harbor_pool", servers, balance_algo="leastconn", keepalive_conns=64, is_stream=False
    )
    assert changed2 is True
    assert "server 10.20.30.161:80 weight=50;" in updated2
    assert "down;" not in updated2

    # External Nginx server block pause (enabled=False) injects return 503 (HTTP) / deny all (stream)
    raw_http = """server {
    listen 8080;
    server_name demo.local;
    location / {
        proxy_pass http://harbor_pool;
    }
}
"""
    paused, chg_p, matched_p = rewrite_nginx_external_server_block(
        raw_http, 8080, "0.0.0.0", [], match_pool_name="harbor_pool", enabled=False, is_stream=False
    )
    assert matched_p and chg_p and "return 503;" in paused
    resumed, chg_r, _ = rewrite_nginx_external_server_block(
        paused, 8080, "0.0.0.0", [], match_pool_name="harbor_pool", enabled=True, is_stream=False
    )
    assert chg_r and "return 503;" not in resumed

    raw_stream = """server {
    listen 8514;
    proxy_pass logstash_servers;
}
"""
    paused_st, chg_st, _ = rewrite_nginx_external_server_block(
        raw_stream, 8514, "0.0.0.0", [], match_pool_name="logstash_servers", enabled=False, is_stream=True
    )
    assert chg_st and "deny all;" in paused_st


def test_haproxy_external_backend_sync():
    raw_hap = """backend harbor-server
    mode http
    balance roundrobin
    server s1 10.20.30.160:80 weight 100 check
    server s2 10.20.30.161:80 weight 0 check
"""
    pool = SimpleNamespace(
        name="harbor-server",
        protocol="http",
        balance_algo="leastconn",
        health_check_type="http",
        health_check_interval=3000,
        health_check_fall=3,
        health_check_rise=2,
    )
    servers = [
        SimpleNamespace(name="10.20.30.160", address="10.20.30.160", port=80, weight=100, maxconn=10240, check_enabled=True, is_backup=False, state="ready"),
        SimpleNamespace(name="10.20.30.161", address="10.20.30.161", port=80, weight=100, maxconn=10240, check_enabled=True, is_backup=False, state="ready"),
    ]
    out, chg, matched = rewrite_haproxy_external_backend(raw_hap, pool, servers)
    assert matched and chg
    assert "balance leastconn" in out
    assert "10.20.30.161:80 weight 100" in out
