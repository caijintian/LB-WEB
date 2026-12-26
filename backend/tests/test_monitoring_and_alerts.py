"""Unit & integration tests for full-stack host telemetry, HAProxy HTTP/latency parsing, and alert rules."""

from app.services.ssh_service import _parse_haproxy_stat_csv, _parse_host_os_telemetry


def test_parse_host_os_telemetry_full():
    raw = """
===SEC:CPU1===
cpu  1000 0 200 8000 100 0 50 0 0 0
===SEC:CPU2===
cpu  1120 0 230 8400 100 0 100 0 0 0
===SEC:MEM===
MemTotal:        4096000 kB
MemFree:          512000 kB
MemAvailable:    1024000 kB
Buffers:          100000 kB
Cached:           400000 kB
===SEC:LOAD===
0.42 0.35 0.28 1/240 12345
===SEC:CONNTRACK===
1280 131072
===SEC:FD===
164 65535
===SEC:NET===
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 500000 500 0 3 0 0 0 0 900000 900 0 1 0 0 0 0
===SEC:SS===
ESTAB      0      0      10.20.30.136:80       10.20.30.20:51234
ESTAB      0      0      10.20.30.136:80       10.20.30.21:51235
TIME-WAIT  0      0      10.20.30.136:443      10.20.30.22:51236
SYN-RECV   0      0      10.20.30.136:80       10.20.30.23:51237
"""
    res = _parse_host_os_telemetry(raw)
    assert res["cpu_pct"] == 33.3
    assert res["cpu_si_pct"] == 8.3
    assert res["mem_total_mb"] == 4000
    assert res["mem_used_mb"] == 3000
    assert res["mem_pct"] == 75.0
    assert res["load_1m"] == 0.42
    assert res["load_5m"] == 0.35
    assert res["conntrack_used"] == 1280
    assert res["conntrack_max"] == 131072
    assert res["fd_used"] == 164
    assert res["fd_limit"] == 65535
    assert res["tcp_established"] == 2
    assert res["tcp_time_wait"] == 1
    assert res["tcp_syn_recv"] == 1
    assert res["net_rx_drop"] == 3
    assert res["net_tx_drop"] == 1
    assert res["estab_port_conns"].get(80) == 2


def test_parse_haproxy_stat_csv_extended_codes_and_latencies():
    headers = [
        "pxname", "svname", "qcur", "scur", "slim", "bin", "bout", "ereq", "econ", "wretr",
        "status", "weight", "rate", "check_status", "check_duration",
        "hrsp_2xx", "hrsp_3xx", "hrsp_4xx", "hrsp_5xx", "req_rate", "ctime", "rtime", "ttime",
    ]
    def _row(**kw):
        return ",".join(str(kw.get(h, "")) for h in headers)

    csv_text = "\n".join([
        "# " + ",".join(headers),
        _row(pxname="fe_web", svname="FRONTEND", scur=12, slim=2000, bin=120000, bout=450000, ereq=2, status="OPEN", rate=18, hrsp_2xx=820, hrsp_3xx=30, hrsp_4xx=45, hrsp_5xx=5, req_rate=24),
        _row(pxname="be_web", svname="BACKEND", qcur=3, scur=12, slim=2000, bin=120000, bout=450000, econ=4, wretr=2, status="UP", weight=100, rate=18, hrsp_2xx=820, hrsp_3xx=30, hrsp_4xx=45, hrsp_5xx=5, ctime=6, rtime=28, ttime=35),
        _row(pxname="be_web", svname="srv1", scur=7, slim=1000, bin=60000, bout=220000, econ=1, wretr=1, status="UP", weight=50, check_status="L7OK", check_duration=11, ctime=5, rtime=25, ttime=31),
    ])
    conns, qps, e5xx, fe_stats, srv_stats = _parse_haproxy_stat_csv(csv_text)
    assert conns == 12
    assert qps == 24
    assert e5xx == 5
    assert fe_stats["fe_web"]["cps"] == 18
    assert fe_stats["fe_web"]["hrsp_2xx"] == 820
    assert fe_stats["fe_web"]["hrsp_4xx"] == 45
    assert fe_stats["fe_web"]["ereq"] == 2
    be = fe_stats["__backends__"]["be_web"]
    assert be["econ"] == 4
    assert be["wretr"] == 2
    assert be["qcur"] == 3
    assert be["ctime"] == 6
    assert be["rtime"] == 28
    assert be["ttime"] == 35
    assert srv_stats[("be_web", "srv1")]["check_duration"] == 11


def test_alert_rule_crud_and_evaluation(client, admin_headers):
    # Create a cluster and an offline node to trigger node_offline alert rule
    cl = client.post(
        "/api/clusters",
        headers=admin_headers,
        json={"name": "alert-test-lb", "engine": "haproxy", "environment": "prod"},
    ).json()
    rule_resp = client.post(
        "/api/monitoring/alert-rules",
        headers=admin_headers,
        json={
            "name": "CPU 水位测试规则",
            "metric_key": "cpu_pct",
            "operator": ">=",
            "threshold": 80,
            "severity": "critical",
            "cluster_id": cl["id"],
            "cooldown_minutes": 5,
            "notify_enabled": False,
        },
    )
    assert rule_resp.status_code == 201, rule_resp.text
    rule = rule_resp.json()
    assert rule["metric_key"] == "cpu_pct"
    assert rule["cluster_name"] == "alert-test-lb"

    listed = client.get("/api/monitoring/alert-rules", headers=admin_headers).json()
    assert any(r["id"] == rule["id"] for r in listed)

    upd = client.put(
        f"/api/monitoring/alert-rules/{rule['id']}",
        headers=admin_headers,
        json={"enabled": False, "threshold": 90},
    )
    assert upd.status_code == 200
    assert upd.json()["enabled"] is False
    assert upd.json()["threshold"] == 90

    eval_resp = client.post("/api/monitoring/alert-rules/evaluate", headers=admin_headers)
    assert eval_resp.status_code == 200
    assert "triggered_count" in eval_resp.json()

    metrics = client.get("/api/metrics/ports", headers=admin_headers).json()
    assert "nodes" in metrics
    assert "certs_expiring" in metrics
    assert "alert_events" in metrics
    assert "hrsp_2xx" in metrics["summary"]

    assert client.delete(f"/api/monitoring/alert-rules/{rule['id']}", headers=admin_headers).status_code == 200
    assert client.delete(f"/api/clusters/{cl['id']}", headers=admin_headers).status_code == 200


def test_metrics_second_granularity_and_custom_window(client, admin_headers):
    import re
    from datetime import datetime, timedelta, timezone

    # 5m quick range should yield native 15s step and MM-DD HH:mm:ss labels
    r5 = client.get("/api/metrics/ports?range=5m", headers=admin_headers)
    assert r5.status_code == 200, r5.text
    d5 = r5.json()
    assert d5["range"] == "5m"
    assert d5["step_sec"] == 15
    assert d5["bucket_count"] == 20
    assert len(d5["time_labels"]) == 20
    assert len(d5["time_full_labels"]) == 20
    assert len(d5["time_iso_points"]) == 20
    assert re.match(r"^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", d5["time_labels"][0])
    assert re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", d5["time_full_labels"][0])

    # Custom exact second-level window with explicit 15s step
    end_dt = datetime.now(timezone.utc).replace(microsecond=0)
    start_dt = end_dt - timedelta(minutes=3, seconds=30)
    rc = client.get(
        "/api/metrics/ports",
        params={
            "range": "custom",
            "start": start_dt.isoformat(),
            "end": end_dt.isoformat(),
            "step_sec": 15,
        },
        headers=admin_headers,
    )
    assert rc.status_code == 200, rc.text
    dc = rc.json()
    assert dc["is_custom_range"] is True
    assert dc["range"] == "custom"
    assert dc["step_sec"] == 15
    assert dc["bucket_count"] == 14
    assert len(dc["time_labels"]) == 14

    # Invalid reversed window must return 400
    bad = client.get(
        "/api/metrics/ports",
        params={"range": "custom", "start": end_dt.isoformat(), "end": start_dt.isoformat()},
        headers=admin_headers,
    )
    assert bad.status_code == 400
