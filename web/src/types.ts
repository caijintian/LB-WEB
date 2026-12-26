export interface User {
  id: number
  username: string
  display_name: string
  role: string
  role_name: string
  permissions: string[]
  scope_type: 'all' | 'groups' | 'instances'
  scope_values: string[]
  is_active: boolean
  last_login_at: string | null
  created_at: string
}

export interface PermissionItem {
  code: string
  label: string
}

export interface PermissionGroup {
  group: string
  items: PermissionItem[]
}

export interface RoleItem {
  id: number
  code: string
  name: string
  description: string
  is_builtin: boolean
  permissions: string[]
  user_count: number
  created_at: string | null
}

export interface CredentialItem {
  id: number
  name: string
  cred_type: 'ssh_password' | 'ssh_key'
  username: string
  has_secret: boolean
  description: string
  created_by: string
  created_at: string
}

export interface LBNodeItem {
  id: number
  cluster_id: number
  name: string
  address: string
  ssh_port: number
  ssh_user: string
  auth_method: 'password' | 'key' | 'credential'
  has_secret: boolean
  credential_id: number | null
  role: 'master' | 'backup' | 'standalone'
  vrrp_priority: number
  config_path: string
  snippets_dir: string
  admin_socket: string
  stub_status_url: string
  status: string
  engine_version: string
  service_active: boolean
  vip_holder: boolean
  config_sha256: string
  drift_detected: boolean
  drift_remote_content: string
  active_conns: number
  req_rate: number
  err_5xx_count: number
  in_mbps: number
  out_mbps: number
  last_error: string
  last_checked_at: string | null
}

export interface LBClusterItem {
  id: number
  name: string
  engine: 'haproxy' | 'nginx'
  detected_engine_version?: string
  environment: string
  description: string
  keepalived_enabled: boolean
  vip_address: string
  vip_cidr: number
  vip_addresses?: string[]
  vrrp_router_id: number
  vrrp_interface: string
  vip_holder_node: string
  vip_failover_active?: boolean
  global_custom_snippet: string
  config_version: number
  node_count: number
  online_node_count: number
  drift_node_count: number
  pool_count: number
  listener_count: number
  nodes: LBNodeItem[]
  created_at: string | null
}

export interface BackendServerItem {
  id: number
  pool_id: number
  name: string
  address: string
  port: number
  weight: number
  maxconn: number
  state: 'ready' | 'drain' | 'maint'
  is_backup: boolean
  check_enabled: boolean
  runtime_status: string
  active_sessions: number
  check_duration_ms: number
  last_check_reason: string
}

export interface UpstreamPoolItem {
  id: number
  cluster_id: number
  name: string
  protocol: 'http' | 'tcp'
  balance_algo: 'roundrobin' | 'leastconn' | 'source' | 'uri'
  health_check_type: 'http' | 'tcp' | 'none'
  health_check_uri: string
  health_check_interval: number
  health_check_fall: number
  health_check_rise: number
  keepalive_conns: number
  extra_options: string
  servers: BackendServerItem[]
}

export interface ListenerAclGroupBrief {
  id: number
  name: string
  active_count: number
  total_count: number
}

export interface ListenerAclSummary {
  effective_mode: 'none' | 'whitelist' | 'blacklist'
  active_cidr_count: number
  group_summaries: ListenerAclGroupBrief[]
  protected_paths: string[]
}

export interface ListenerRouteItem {
  id: number
  cluster_id: number
  name: string
  protocol: 'http' | 'https' | 'tcp'
  bind_address: string
  bind_port: number
  domains: string
  path_prefix: string
  acl_rules: string
  default_pool_id: number | null
  certificate_id: number | null
  ssl_redirect: boolean
  http2_enabled: boolean
  websocket_enabled: boolean
  proxy_protocol: boolean
  rate_limit_rps: number
  ip_whitelist: string
  ip_blacklist: string
  acl_mode: 'none' | 'whitelist' | 'blacklist'
  acl_group_ids: number[]
  client_ip_source: 'socket' | 'xff'
  trusted_proxies: string
  acl_deny_status: number
  acl_protected_paths: string
  acl_summary?: ListenerAclSummary
  custom_directives: string
  enabled: boolean
}

export interface IPACLEntryItem {
  id: number
  group_id: number
  cidr: string
  comment: string
  enabled: boolean
  expired: boolean
  active: boolean
  expires_at: string | null
  created_at: string | null
}

export interface IPACLBoundListener {
  id: number
  name: string
  cluster_id: number
  cluster_name: string
  engine: string
  protocol: string
  bind_port: number
  acl_mode: string
}

export interface IPACLGroupItem {
  id: number
  name: string
  description: string
  created_by: string
  created_at: string | null
  updated_at: string | null
  total_count: number
  active_count: number
  expired_count: number
  bound_listener_count: number
  bound_listeners: IPACLBoundListener[]
  entries: IPACLEntryItem[]
}

export interface ACLEvaluateResult {
  test_ip: string
  request_path: string
  allowed: boolean
  action: 'allow' | 'deny'
  effective_mode: string
  matched_cidr: string
  matched_group: string
  matched_comment: string
  reason: string
}

export interface SSLCertificateItem {
  id: number
  name: string
  domains: string
  issuer: string
  not_before: string | null
  not_after: string | null
  days_remaining: number | null
  source: string
  auto_renew: boolean
  created_by: string
  created_at: string | null
}

export interface SnapshotItem {
  id: number
  cluster_id: number
  version: number
  engine: string
  status: string
  canary_mode: boolean
  diff_summary: string
  publish_log: string
  rendered_config: string
  triggered_by: string
  created_at: string | null
}

export interface NotifyChannelItem {
  id: number
  name: string
  channel_type: 'wecom' | 'dingtalk' | 'feishu' | 'webhook'
  masked_url: string
  enabled: boolean
  on_drift: boolean
  on_failover: boolean
  on_publish_fail: boolean
}

export interface AuditLogItem {
  id: number
  username: string
  client_ip: string
  action: string
  action_label?: string
  resource: string
  resource_label?: string
  detail: string
  detail_label?: string
  status: string
  created_at: string | null
}

export interface PortMetricMember {
  id: number
  name: string
  share: number
  bw_mbps: number
  conns: number
  rt_ms: number
  status: string
}

export interface PortMetricItem {
  key: string
  listener_id: number
  cluster_id: number
  cluster_name: string
  engine: string
  group: string
  listener_name: string
  protocol: string
  endpoint: string
  pool_id?: number | null
  pool_name?: string
  in_mbps: number
  out_mbps: number
  qps: number
  cps?: number
  active_conns: number
  hrsp_2xx?: number
  hrsp_3xx?: number
  hrsp_4xx?: number
  err_5xx: number
  conn_errors?: number
  retries?: number
  queue_cur?: number
  ctime_ms?: number
  rtime_ms?: number
  ttime_ms?: number
  ok_rate: string
  avg_rt_ms?: number
  load_pct: number
  spark: number[]
  in_series: number[]
  out_series: number[]
  qps_series: number[]
  cps_series?: number[]
  conns_series?: number[]
  hrsp_2xx_series?: number[]
  hrsp_4xx_series?: number[]
  err_5xx_series?: number[]
  conn_errors_series?: number[]
  retries_series?: number[]
  queue_cur_series?: number[]
  ctime_series?: number[]
  rtime_series?: number[]
  ttime_series?: number[]
  members: PortMetricMember[]
}

export interface NodeMetricItem {
  id: number
  cluster_id: number
  cluster_name: string
  engine: string
  name: string
  address: string
  role: string
  vip_holder: boolean
  keepalived_enabled: boolean
  status: string
  service_active: boolean
  engine_version: string
  drift_detected: boolean
  active_conns: number
  req_rate: number
  err_5xx_count: number
  in_mbps: number
  out_mbps: number
  cpu_pct?: number
  cpu_si_pct?: number
  mem_pct?: number
  mem_used_mb?: number
  mem_total_mb?: number
  load_1m?: number
  load_5m?: number
  tcp_established?: number
  tcp_time_wait?: number
  tcp_syn_recv?: number
  fd_used?: number
  fd_limit?: number
  fd_pct?: number
  conntrack_used?: number
  conntrack_max?: number
  conntrack_pct?: number
  net_rx_drop?: number
  net_tx_drop?: number
  last_checked_at: string | null
  last_error: string
}

export interface UnhealthyServerAlertItem {
  id: number
  cluster_id: number
  cluster_name: string
  engine: string
  pool_id: number
  pool_name: string
  listener_name: string
  endpoint: string
  server_name: string
  address: string
  port: number
  status: string
  rt_ms: number
  reason: string
}

export interface CertExpiryAlertItem {
  id: number
  name: string
  domains: string
  issuer: string
  not_after: string | null
  days_remaining: number | null
  level: 'expired' | 'critical' | 'warning' | 'ok'
}

export interface AlertEventItem {
  id: number
  rule_id: number | null
  event_type: string
  severity: 'critical' | 'warning' | 'info'
  cluster_id: number | null
  cluster_name: string
  target: string
  metric_value: string
  title: string
  detail: string
  notified: boolean
  acknowledged: boolean
  created_at: string | null
}

export interface AlertRuleItem {
  id: number
  name: string
  metric_key: string
  metric_label: string
  operator: string
  threshold: number
  severity: 'critical' | 'warning' | 'info'
  cluster_id: number | null
  cluster_name: string
  cooldown_minutes: number
  notify_enabled: boolean
  enabled: boolean
  last_triggered_at: string | null
  created_by: string
  created_at: string | null
}

export interface InstanceMetricBrief {
  in_mbps: number
  out_mbps: number
  qps: number
  active_conns: number
  spark: number[]
}

export interface PortMetricsResponse {
  range: '5m' | '15m' | '1h' | '6h' | '24h' | '7d' | 'custom'
  is_custom_range?: boolean
  effective_start?: string | null
  effective_end?: string | null
  step_sec?: number
  bucket_count?: number
  cluster_count: number
  time_labels: string[]
  time_full_labels?: string[]
  time_iso_points?: string[]
  summary: {
    in_mbps: number
    out_mbps: number
    qps: number
    cps?: number
    active_conns: number
    hrsp_2xx?: number
    hrsp_3xx?: number
    hrsp_4xx?: number
    err_5xx?: number
    conn_errors?: number
    retries?: number
    queue_cur?: number
    avg_rt_ms?: number
    avg_ctime_ms?: number
    avg_rtime_ms?: number
    avg_ttime_ms?: number
    ok_rate?: string
    expiring_certs?: number
    unack_alerts?: number
    in_series: number[]
    out_series: number[]
    qps_series: number[]
    cps_series?: number[]
    conns_series?: number[]
    hrsp_2xx_series?: number[]
    hrsp_4xx_series?: number[]
    err_5xx_series?: number[]
    conn_errors_series?: number[]
    retries_series?: number[]
    queue_cur_series?: number[]
    ctime_series?: number[]
    rtime_series?: number[]
    ttime_series?: number[]
    load_series?: number[]
  }
  ports: PortMetricItem[]
  instances: Record<string, InstanceMetricBrief>
  nodes?: NodeMetricItem[]
  unhealthy_servers?: UnhealthyServerAlertItem[]
  certs_expiring?: CertExpiryAlertItem[]
  alert_events?: AlertEventItem[]
}
