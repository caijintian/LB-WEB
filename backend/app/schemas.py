"""Pydantic request and response schemas for OpenLB API."""

from datetime import datetime
from typing import List, Optional

from pydantic import BaseModel, Field


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=128)


class ChangeOwnPasswordRequest(BaseModel):
    old_password: str = Field(..., min_length=1, max_length=128)
    new_password: str = Field(..., min_length=4, max_length=128)


class UserCreate(BaseModel):
    username: str = Field(..., min_length=2, max_length=64)
    display_name: str = ""
    password: str = Field(..., min_length=4, max_length=128)
    role: str = Field(default="sre_ops", min_length=1, max_length=64)
    scope_type: str = Field(default="all", pattern="^(all|groups|instances)$")
    scope_values: List[str] = Field(default_factory=list)


class UserUpdate(BaseModel):
    display_name: Optional[str] = None
    role: Optional[str] = Field(default=None, min_length=1, max_length=64)
    scope_type: Optional[str] = Field(default=None, pattern="^(all|groups|instances)$")
    scope_values: Optional[List[str]] = None
    is_active: Optional[bool] = None
    password: Optional[str] = Field(default=None, min_length=4, max_length=128)


class RoleCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    code: str = Field(default="", max_length=64)
    description: str = Field(default="", max_length=255)
    permissions: List[str] = Field(default_factory=list)


class RoleUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    description: Optional[str] = Field(default=None, max_length=255)
    permissions: Optional[List[str]] = None


class UserOut(BaseModel):
    id: int
    username: str
    display_name: str
    role: str
    role_name: str = ""
    permissions: List[str] = Field(default_factory=list)
    scope_type: str = "all"
    scope_values: List[str] = Field(default_factory=list)
    is_active: bool
    last_login_at: Optional[datetime]
    created_at: datetime

    model_config = {"from_attributes": True}


class CredentialCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    cred_type: str = Field(default="ssh_password", pattern="^(ssh_password|ssh_key)$")
    username: str = "root"
    secret: str = Field(..., min_length=1)
    passphrase: Optional[str] = None
    description: str = ""


class CredentialOut(BaseModel):
    id: int
    name: str
    cred_type: str
    username: str
    has_secret: bool
    description: str
    created_by: str
    created_at: datetime


class ClusterCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    engine: str = Field(default="haproxy", pattern="^(haproxy|nginx)$")
    environment: str = Field(default="", max_length=64)
    description: str = ""
    keepalived_enabled: bool = False
    vip_address: str = ""
    vip_cidr: int = Field(default=24, ge=8, le=32)
    vip_addresses: Optional[List[str]] = None
    vrrp_router_id: int = Field(default=51, ge=1, le=255)
    vrrp_interface: str = "eth0"
    vrrp_auth_pass: Optional[str] = None
    global_custom_snippet: str = ""


class ClusterUpdate(BaseModel):
    name: Optional[str] = None
    environment: Optional[str] = Field(default=None, max_length=64)
    description: Optional[str] = None
    keepalived_enabled: Optional[bool] = None
    vip_address: Optional[str] = None
    vip_cidr: Optional[int] = Field(default=None, ge=8, le=32)
    vip_addresses: Optional[List[str]] = None
    vrrp_router_id: Optional[int] = Field(default=None, ge=1, le=255)
    vrrp_interface: Optional[str] = None
    vrrp_auth_pass: Optional[str] = None
    global_custom_snippet: Optional[str] = None


class NodeCreate(BaseModel):
    cluster_id: int
    name: str = Field(..., min_length=1, max_length=128)
    address: str = Field(..., min_length=1, max_length=255)
    ssh_port: int = Field(default=22, ge=1, le=65535)
    ssh_user: str = "root"
    auth_method: str = Field(default="password", pattern="^(password|key|credential)$")
    password: Optional[str] = None
    private_key: Optional[str] = None
    credential_id: Optional[int] = None
    role: str = Field(default="master", pattern="^(master|backup|standalone)$")
    vrrp_priority: int = Field(default=100, ge=1, le=254)
    config_path: str = ""
    snippets_dir: str = ""
    admin_socket: str = "/run/haproxy/admin.sock"
    stub_status_url: str = "http://127.0.0.1/nginx_status"
    dataplane_api_url: str = ""


class NodeUpdate(BaseModel):
    name: Optional[str] = None
    address: Optional[str] = None
    ssh_port: Optional[int] = Field(default=None, ge=1, le=65535)
    ssh_user: Optional[str] = None
    auth_method: Optional[str] = Field(default=None, pattern="^(password|key|credential)$")
    password: Optional[str] = None
    private_key: Optional[str] = None
    credential_id: Optional[int] = None
    role: Optional[str] = Field(default=None, pattern="^(master|backup|standalone)$")
    vrrp_priority: Optional[int] = Field(default=None, ge=1, le=254)
    config_path: Optional[str] = None
    snippets_dir: Optional[str] = None
    admin_socket: Optional[str] = None
    stub_status_url: Optional[str] = None


class PoolCreate(BaseModel):
    cluster_id: int
    name: str = Field(..., min_length=1, max_length=128)
    protocol: str = Field(default="http", pattern="^(http|tcp)$")
    balance_algo: str = Field(
        default="roundrobin", pattern="^(roundrobin|leastconn|source|uri)$"
    )
    health_check_type: str = Field(default="http", pattern="^(http|tcp|none)$")
    health_check_uri: str = "/health"
    health_check_interval: int = Field(default=3000, ge=500, le=60000)
    health_check_fall: int = Field(default=3, ge=1, le=20)
    health_check_rise: int = Field(default=2, ge=1, le=20)
    keepalive_conns: int = Field(default=32, ge=0, le=10000)
    extra_options: str = ""


class PoolUpdate(BaseModel):
    name: Optional[str] = None
    protocol: Optional[str] = Field(default=None, pattern="^(http|tcp)$")
    balance_algo: Optional[str] = Field(
        default=None, pattern="^(roundrobin|leastconn|source|uri)$"
    )
    health_check_type: Optional[str] = Field(default=None, pattern="^(http|tcp|none)$")
    health_check_uri: Optional[str] = None
    health_check_interval: Optional[int] = Field(default=None, ge=500, le=60000)
    health_check_fall: Optional[int] = Field(default=None, ge=1, le=20)
    health_check_rise: Optional[int] = Field(default=None, ge=1, le=20)
    keepalive_conns: Optional[int] = Field(default=None, ge=0, le=10000)
    extra_options: Optional[str] = None


class BackendServerCreate(BaseModel):
    pool_id: int
    name: str = Field(..., min_length=1, max_length=128)
    address: str = Field(..., min_length=1, max_length=255)
    port: int = Field(..., ge=1, le=65535)
    weight: int = Field(default=100, ge=0, le=1000)
    maxconn: int = Field(default=1000, ge=0, le=1000000)
    state: str = Field(default="ready", pattern="^(ready|drain|maint)$")
    is_backup: bool = False
    check_enabled: bool = True


class BackendRuntimeAction(BaseModel):
    state: Optional[str] = Field(default=None, pattern="^(ready|drain|maint)$")
    weight: Optional[int] = Field(default=None, ge=0, le=1000)
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    is_backup: Optional[bool] = None
    apply_live: bool = True


class ListenerCreate(BaseModel):
    cluster_id: int
    name: str = Field(..., min_length=1, max_length=128)
    protocol: str = Field(default="http", pattern="^(http|https|tcp)$")
    bind_address: str = "0.0.0.0"
    bind_port: int = Field(..., ge=1, le=65535)
    domains: str = ""
    path_prefix: str = "/"
    acl_rules: str = ""
    default_pool_id: Optional[int] = None
    certificate_id: Optional[int] = None
    ssl_redirect: bool = False
    http2_enabled: bool = True
    websocket_enabled: bool = False
    proxy_protocol: bool = False
    rate_limit_rps: int = Field(default=0, ge=0, le=100000)
    ip_whitelist: str = ""
    ip_blacklist: str = ""
    acl_mode: Optional[str] = Field(default=None, pattern="^(none|whitelist|blacklist)$")
    acl_group_ids: List[int] = Field(default_factory=list)
    client_ip_source: str = Field(default="socket", pattern="^(socket|xff)$")
    trusted_proxies: str = ""
    acl_deny_status: int = Field(default=403)
    acl_protected_paths: str = ""
    custom_directives: str = ""
    enabled: bool = True


class ListenerUpdate(BaseModel):
    name: Optional[str] = None
    protocol: Optional[str] = Field(default=None, pattern="^(http|https|tcp)$")
    bind_address: Optional[str] = None
    bind_port: Optional[int] = Field(default=None, ge=1, le=65535)
    domains: Optional[str] = None
    path_prefix: Optional[str] = None
    acl_rules: Optional[str] = None
    default_pool_id: Optional[int] = None
    certificate_id: Optional[int] = None
    ssl_redirect: Optional[bool] = None
    http2_enabled: Optional[bool] = None
    websocket_enabled: Optional[bool] = None
    proxy_protocol: Optional[bool] = None
    rate_limit_rps: Optional[int] = Field(default=None, ge=0, le=100000)
    ip_whitelist: Optional[str] = None
    ip_blacklist: Optional[str] = None
    acl_mode: Optional[str] = Field(default=None, pattern="^(none|whitelist|blacklist)$")
    acl_group_ids: Optional[List[int]] = None
    client_ip_source: Optional[str] = Field(default=None, pattern="^(socket|xff)$")
    trusted_proxies: Optional[str] = None
    acl_deny_status: Optional[int] = None
    acl_protected_paths: Optional[str] = None
    custom_directives: Optional[str] = None
    enabled: Optional[bool] = None


class BatchListenersRequest(BaseModel):
    action: str = Field(..., pattern="^(enable|disable|delete)$")
    ids: List[int] = Field(..., min_length=1)


class BatchPoolsDeleteRequest(BaseModel):
    ids: List[int] = Field(..., min_length=1)


class BatchServersActionRequest(BaseModel):
    action: str = Field(..., pattern="^(delete|port|weight|state)$")
    ids: List[int] = Field(..., min_length=1)
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    weight: Optional[int] = Field(default=None, ge=0, le=1000)
    state: Optional[str] = Field(default=None, pattern="^(ready|drain|maint)$")


class ACLGroupCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    description: str = Field(default="", max_length=255)
    initial_entries_text: str = ""


class ACLGroupUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    description: Optional[str] = Field(default=None, max_length=255)


class ACLEntryItemInput(BaseModel):
    cidr: str = Field(..., min_length=1, max_length=64)
    comment: str = Field(default="", max_length=255)
    enabled: bool = True
    expires_at: Optional[datetime] = None


class ACLEntryBatchRequest(BaseModel):
    raw_text: str = ""
    items: List[ACLEntryItemInput] = Field(default_factory=list)
    default_comment: str = Field(default="", max_length=255)
    expires_at: Optional[datetime] = None


class ACLEntryUpdate(BaseModel):
    cidr: Optional[str] = Field(default=None, min_length=1, max_length=64)
    comment: Optional[str] = Field(default=None, max_length=255)
    enabled: Optional[bool] = None
    expires_at: Optional[datetime] = None
    clear_expires: bool = False


class ACLEvaluateRequest(BaseModel):
    test_ip: str = Field(..., min_length=1, max_length=64)
    listener_id: Optional[int] = None
    acl_mode: Optional[str] = Field(default=None, pattern="^(none|whitelist|blacklist)$")
    acl_group_ids: List[int] = Field(default_factory=list)
    ip_whitelist: str = ""
    ip_blacklist: str = ""
    request_path: str = "/"
    acl_protected_paths: str = ""


class CertUploadRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    cert_pem: str = Field(..., min_length=20)
    key_pem: str = Field(..., min_length=20)
    chain_pem: str = ""
    auto_renew: bool = False


class CertUpdateRequest(BaseModel):
    cert_pem: str = Field(..., min_length=20)
    key_pem: str = Field(..., min_length=20)
    chain_pem: str = ""
    auto_renew: Optional[bool] = None
    auto_sync: bool = True


class CertSelfSignedRequest(BaseModel):
    name: str = Field(default="", max_length=128)
    common_name: str = Field(..., min_length=1, max_length=255)
    san_domains: str = ""
    valid_days: int = Field(default=3650, ge=7, le=3650)


class CertQuickIssueRequest(BaseModel):
    domain_or_ip: str = Field(default="", max_length=255)
    san_domains: str = Field(default="", max_length=512)
    name: str = Field(default="", max_length=128)
    valid_days: int = Field(default=3650, ge=7, le=3650)
    cluster_id: Optional[int] = None
    auto_sync: bool = False


class PublishClusterRequest(BaseModel):
    canary_backup_first: bool = True
    dry_run: bool = False
    override_config: Optional[str] = None
    sync_keepalived: bool = False
    comment: str = ""


class ParseImportRequest(BaseModel):
    raw_config: str = Field(..., min_length=10)


class NotifyChannelCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    channel_type: str = Field(default="wecom", pattern="^(wecom|dingtalk|feishu|webhook)$")
    webhook_url: str = Field(..., min_length=8, max_length=1024)
    enabled: bool = True
    on_drift: bool = True
    on_failover: bool = True
    on_publish_fail: bool = True


class NotifyChannelUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    channel_type: Optional[str] = Field(default=None, pattern="^(wecom|dingtalk|feishu|webhook)$")
    webhook_url: Optional[str] = Field(default=None, min_length=8, max_length=1024)
    enabled: Optional[bool] = None
    on_drift: Optional[bool] = None
    on_failover: Optional[bool] = None
    on_publish_fail: Optional[bool] = None


class AlertRuleCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    metric_key: str = Field(
        ...,
        pattern="^(node_offline|backend_unhealthy|config_drift|cpu_pct|mem_pct|conntrack_pct|fd_pct|err_5xx|rtime_ms|cert_expire_days)$",
    )
    operator: str = Field(default=">=", pattern="^(>=|>|<=|<|==)$")
    threshold: float = Field(default=80.0, ge=0.0, le=1000000.0)
    severity: str = Field(default="warning", pattern="^(critical|warning|info)$")
    cluster_id: Optional[int] = None
    cooldown_minutes: int = Field(default=10, ge=1, le=1440)
    notify_enabled: bool = True
    enabled: bool = True


class AlertRuleUpdate(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    operator: Optional[str] = Field(default=None, pattern="^(>=|>|<=|<|==)$")
    threshold: Optional[float] = Field(default=None, ge=0.0, le=1000000.0)
    severity: Optional[str] = Field(default=None, pattern="^(critical|warning|info)$")
    cluster_id: Optional[int] = None
    cooldown_minutes: Optional[int] = Field(default=None, ge=1, le=1440)
    notify_enabled: Optional[bool] = None
    enabled: Optional[bool] = None
