"""Unit tests for listener port conflict validation on HAProxy and Nginx clusters."""


def _mock_hot_apply(db, cluster, triggered_by, reason="", sync_keepalived=False):
    return {"applied": True, "status": "published", "version": cluster.config_version + 1, "message": "ok", "log": ""}


def test_haproxy_listener_port_conflict_create_and_update(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _mock_hot_apply)

    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "hap-port-check", "engine": "haproxy", "environment": "prod"},
    ).json()

    # 1. Create first listener on 10.20.30.163:80 -> OK
    r1 = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "harbor-80",
            "protocol": "http",
            "bind_address": "10.20.30.163",
            "bind_port": 80,
        },
    )
    assert r1.status_code == 201, r1.text
    lr1 = r1.json()

    # 2. Duplicate exact same VIP + port (10.20.30.163:80) -> 409 Conflict
    r_dup = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "dup-80",
            "protocol": "http",
            "bind_address": "10.20.30.163",
            "bind_port": 80,
        },
    )
    assert r_dup.status_code == 409, r_dup.text
    assert "端口冲突" in r_dup.json()["detail"]
    assert "harbor-80" in r_dup.json()["detail"]

    # 3. Wildcard 0.0.0.0:80 overlaps 10.20.30.163:80 -> 409 Conflict
    r_wild = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "wild-80",
            "protocol": "http",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
        },
    )
    assert r_wild.status_code == 409, r_wild.text
    assert "通配地址重叠" in r_wild.json()["detail"]

    # 4. Different specific VIP on same port (10.20.30.136:80) -> ALLOWED
    r_other_vip = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "rmq-web-80",
            "protocol": "http",
            "bind_address": "10.20.30.136",
            "bind_port": 80,
        },
    )
    assert r_other_vip.status_code == 201, r_other_vip.text
    lr2 = r_other_vip.json()

    # 5. Editing lr2 to bind 10.20.30.163:80 -> 409 Conflict
    r_upd_conflict = client.put(
        f"/api/routing/listeners/{lr2['id']}",
        headers=admin_headers,
        json={"bind_address": "10.20.30.163", "bind_port": 80},
    )
    assert r_upd_conflict.status_code == 409, r_upd_conflict.text

    # 6. Editing lr1 itself (same port, change name) -> ALLOWED
    r_upd_self = client.put(
        f"/api/routing/listeners/{lr1['id']}",
        headers=admin_headers,
        json={"name": "harbor-80-renamed", "bind_address": "10.20.30.163", "bind_port": 80},
    )
    assert r_upd_self.status_code == 200, r_upd_self.text

    # 7. Stopping lr1 still reserves its port against new duplicates
    assert client.put(f"/api/routing/listeners/{lr1['id']}", headers=admin_headers, json={"enabled": False}).status_code == 200
    r_dup_stopped = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "dup-stopped-80",
            "protocol": "http",
            "bind_address": "10.20.30.163",
            "bind_port": 80,
        },
    )
    assert r_dup_stopped.status_code == 409
    assert "已停止" in r_dup_stopped.json()["detail"]

    # Cleanup
    assert client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers).status_code == 200


def test_nginx_listener_port_conflict_and_vhost_domains(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.routers.routing.hot_apply_cluster_config", _mock_hot_apply)

    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "ngx-port-check", "engine": "nginx", "environment": "prod"},
    ).json()

    # 1. Nginx HTTP:80 with explicit domain a.example.com -> OK
    r1 = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "site-a",
            "protocol": "http",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
            "domains": "a.example.com",
        },
    )
    assert r1.status_code == 201, r1.text

    # 2. Nginx HTTP:80 with empty domain (catch-all) -> 409 Conflict
    r_empty = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "site-any",
            "protocol": "http",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
            "domains": "",
        },
    )
    assert r_empty.status_code == 409, r_empty.text

    # 3. Nginx HTTP:80 with overlapping domain a.example.com -> 409 Conflict
    r_same_dom = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "site-a-dup",
            "protocol": "http",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
            "domains": "a.example.com, extra.example.com",
        },
    )
    assert r_same_dom.status_code == 409, r_same_dom.text

    # 4. Nginx HTTP:80 with distinct explicit domain b.example.com -> ALLOWED
    r_b = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "site-b",
            "protocol": "http",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
            "domains": "b.example.com",
        },
    )
    assert r_b.status_code == 201, r_b.text

    # 5. Nginx TCP:80 colliding with HTTP:80 -> 409 Conflict
    r_tcp = client.post(
        "/api/routing/listeners",
        headers=admin_headers,
        json={
            "cluster_id": cl["id"],
            "name": "tcp-80",
            "protocol": "tcp",
            "bind_address": "0.0.0.0",
            "bind_port": 80,
        },
    )
    assert r_tcp.status_code == 409, r_tcp.text

    assert client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers).status_code == 200
