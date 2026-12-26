"""SQLAlchemy engine, session management, and non-destructive SQLite schema migrations."""

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from .config import settings

is_sqlite = settings.database_url.startswith("sqlite")
connect_args = {"check_same_thread": False, "timeout": 30} if is_sqlite else {}
engine = create_engine(settings.database_url, connect_args=connect_args, future=True)

if is_sqlite:
    @event.listens_for(engine, "connect")
    def _configure_sqlite_pragmas(dbapi_conn, _connection_record):
        cur = dbapi_conn.cursor()
        try:
            cur.execute("PRAGMA journal_mode=WAL")
            cur.execute("PRAGMA synchronous=NORMAL")
            cur.execute("PRAGMA busy_timeout=30000")
        finally:
            cur.close()

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine, future=True)


class Base(DeclarativeBase):
    pass


def ensure_schema_migrations() -> None:
    """Safely add newly introduced columns on existing SQLite databases without losing any live records."""
    if not settings.database_url.startswith("sqlite"):
        return
    with engine.begin() as conn:
        user_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
        if user_cols:
            if "scope_type" not in user_cols:
                conn.execute(text("ALTER TABLE users ADD COLUMN scope_type VARCHAR(32) DEFAULT 'all'"))
            if "scope_values_json" not in user_cols:
                conn.execute(text("ALTER TABLE users ADD COLUMN scope_values_json TEXT DEFAULT '[]'"))

        node_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(lb_nodes)")).fetchall()}
        if node_cols:
            node_additions = [
                ("in_mbps", "FLOAT DEFAULT 0.0"),
                ("out_mbps", "FLOAT DEFAULT 0.0"),
                ("cpu_pct", "FLOAT DEFAULT 0.0"),
                ("cpu_si_pct", "FLOAT DEFAULT 0.0"),
                ("mem_pct", "FLOAT DEFAULT 0.0"),
                ("mem_used_mb", "INTEGER DEFAULT 0"),
                ("mem_total_mb", "INTEGER DEFAULT 0"),
                ("load_1m", "FLOAT DEFAULT 0.0"),
                ("load_5m", "FLOAT DEFAULT 0.0"),
                ("tcp_established", "INTEGER DEFAULT 0"),
                ("tcp_time_wait", "INTEGER DEFAULT 0"),
                ("tcp_syn_recv", "INTEGER DEFAULT 0"),
                ("fd_used", "INTEGER DEFAULT 0"),
                ("fd_limit", "INTEGER DEFAULT 0"),
                ("conntrack_used", "INTEGER DEFAULT 0"),
                ("conntrack_max", "INTEGER DEFAULT 0"),
                ("net_rx_drop", "INTEGER DEFAULT 0"),
                ("net_tx_drop", "INTEGER DEFAULT 0"),
            ]
            for col_name, col_def in node_additions:
                if col_name not in node_cols:
                    conn.execute(text(f"ALTER TABLE lb_nodes ADD COLUMN {col_name} {col_def}"))

        sample_cols = {
            row[1] for row in conn.execute(text("PRAGMA table_info(port_metric_samples)")).fetchall()
        }
        if sample_cols:
            sample_additions = [
                ("cps", "INTEGER DEFAULT 0"),
                ("hrsp_2xx", "INTEGER DEFAULT 0"),
                ("hrsp_3xx", "INTEGER DEFAULT 0"),
                ("hrsp_4xx", "INTEGER DEFAULT 0"),
                ("conn_errors", "INTEGER DEFAULT 0"),
                ("retries", "INTEGER DEFAULT 0"),
                ("queue_cur", "INTEGER DEFAULT 0"),
                ("ctime_ms", "INTEGER DEFAULT 0"),
                ("rtime_ms", "INTEGER DEFAULT 0"),
                ("ttime_ms", "INTEGER DEFAULT 0"),
            ]
            for col_name, col_def in sample_additions:
                if col_name not in sample_cols:
                    conn.execute(
                        text(f"ALTER TABLE port_metric_samples ADD COLUMN {col_name} {col_def}")
                    )

        cluster_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(lb_clusters)")).fetchall()}
        if cluster_cols and "vip_addresses_json" not in cluster_cols:
            conn.execute(text("ALTER TABLE lb_clusters ADD COLUMN vip_addresses_json TEXT DEFAULT '[]'"))

        pool_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(upstream_pools)")).fetchall()}
        if pool_cols:
            conn.execute(
                text(
                    "UPDATE upstream_pools SET health_check_type = 'tcp' "
                    "WHERE protocol = 'tcp' AND health_check_type = 'http'"
                )
            )
            conn.execute(
                text(
                    "UPDATE upstream_pools SET balance_algo = 'roundrobin' "
                    "WHERE protocol = 'tcp' AND balance_algo = 'uri'"
                )
            )

        lr_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(listener_routes)")).fetchall()}
        if lr_cols:
            added_acl_mode = False
            if "acl_mode" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN acl_mode VARCHAR(16) DEFAULT 'none'"))
                added_acl_mode = True
            if "acl_group_ids_json" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN acl_group_ids_json TEXT DEFAULT '[]'"))
            if "client_ip_source" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN client_ip_source VARCHAR(16) DEFAULT 'socket'"))
            if "trusted_proxies" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN trusted_proxies TEXT DEFAULT ''"))
            if "acl_deny_status" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN acl_deny_status INTEGER DEFAULT 403"))
            if "acl_protected_paths" not in lr_cols:
                conn.execute(text("ALTER TABLE listener_routes ADD COLUMN acl_protected_paths VARCHAR(512) DEFAULT ''"))
            if added_acl_mode:
                conn.execute(
                    text(
                        "UPDATE listener_routes SET acl_mode = 'whitelist' "
                        "WHERE TRIM(COALESCE(ip_whitelist, '')) != ''"
                    )
                )
                conn.execute(
                    text(
                        "UPDATE listener_routes SET acl_mode = 'blacklist' "
                        "WHERE TRIM(COALESCE(ip_whitelist, '')) = '' AND TRIM(COALESCE(ip_blacklist, '')) != ''"
                    )
                )

        snap_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(config_snapshots)")).fetchall()}
        if snap_cols:
            if "rendered_stream" not in snap_cols:
                conn.execute(text("ALTER TABLE config_snapshots ADD COLUMN rendered_stream TEXT DEFAULT ''"))
            if "topology_state_json" not in snap_cols:
                conn.execute(text("ALTER TABLE config_snapshots ADD COLUMN topology_state_json TEXT DEFAULT ''"))

        ev_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(alert_events)")).fetchall()}
        if ev_cols:
            if "resolved" not in ev_cols:
                conn.execute(text("ALTER TABLE alert_events ADD COLUMN resolved BOOLEAN DEFAULT 0"))
            if "resolved_at" not in ev_cols:
                conn.execute(text("ALTER TABLE alert_events ADD COLUMN resolved_at DATETIME"))


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
