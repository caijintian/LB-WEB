import React, { useEffect, useMemo, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table
} from 'antd'
import { api } from '../../api/client'
import { BackendDispatchPanel } from '../../components/skyline/BackendDispatchPanel'
import {
  formatForwardRule,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from '../../components/skyline/CloudBadges'
import {
  ListenerAclBadge,
  ListenerAclFormSection
} from '../../components/skyline/ListenerAclFormSection'
import {
  XConsoleFootbar,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  formatListenerCode
} from '../../components/xconsole/XConsoleWidgets'
import type {
  BackendServerItem,
  IPACLGroupItem,
  ListenerRouteItem,
  SSLCertificateItem,
  UpstreamPoolItem
} from '../../types'
import { findListenerPortConflict, validateBindAddressFormat } from '../../utils/listenerConflict'

interface ListenersTabProps {
  clusterId: number
  engine?: 'haproxy' | 'nginx'
  canWrite: boolean
  canDelete: boolean
  canControlTraffic?: boolean
  canManageMember?: boolean
  canManageCert: boolean
  canManageNode: boolean
  hasNodes?: boolean
  defaultBindAddress?: string
  availableVips?: string[]
  syncTick?: number
  onSyncRemote?: () => Promise<void>
  syncingRemote?: boolean
  onChanged?: () => Promise<void>
  onSwitchToPools?: () => void
}

export const ListenersTab: React.FC<ListenersTabProps> = ({
  clusterId,
  engine = 'haproxy',
  canWrite,
  canDelete,
  canControlTraffic = false,
  canManageMember = false,
  canManageCert,
  canManageNode,
  hasNodes,
  defaultBindAddress = '0.0.0.0',
  availableVips = [],
  syncTick,
  onSyncRemote,
  syncingRemote,
  onChanged,
  onSwitchToPools
}) => {
  const { message } = AntdApp.useApp()
  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [aclGroups, setAclGroups] = useState<IPACLGroupItem[]>([])
  const [myClientIp, setMyClientIp] = useState('')
  const [loading, setLoading] = useState(false)

  const [protoFilter, setProtoFilter] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<ListenerRouteItem | null>(null)
  const [saving, setSaving] = useState(false)
  const [quickIssuing, setQuickIssuing] = useState(false)
  const [form] = Form.useForm()
  const watchProto = Form.useWatch('protocol', form) || 'http'
  const watchBindAddr = Form.useWatch('bind_address', form) || defaultBindAddress
  const watchBindPort = Form.useWatch('bind_port', form)
  const watchDomains = Form.useWatch('domains', form) || ''

  const [inspectPoolId, setInspectPoolId] = useState<number | null>(null)
  const [aclTarget, setAclTarget] = useState<ListenerRouteItem | null>(null)
  const [aclSaving, setAclSaving] = useState(false)
  const [aclForm] = Form.useForm()

  const loadData = async () => {
    setLoading(true)
    try {
      const [lRes, pRes, cRes, gRes, ipRes] = await Promise.all([
        api.get<ListenerRouteItem[]>('/routing/listeners', { params: { cluster_id: clusterId } }),
        api.get<UpstreamPoolItem[]>('/routing/pools', { params: { cluster_id: clusterId } }),
        api.get<SSLCertificateItem[]>('/certificates').catch(() => ({ data: [] })),
        api.get<IPACLGroupItem[]>('/acls/groups').catch(() => ({ data: [] })),
        api.get<{ client_ip: string }>('/acls/my-ip').catch(() => ({ data: { client_ip: '' } }))
      ])
      setListeners(lRes.data)
      setPools(pRes.data)
      setCerts(cRes.data)
      setAclGroups(gRes.data)
      setMyClientIp(ipRes.data?.client_ip || '')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadData()
  }, [clusterId, syncTick])

  const poolMap = useMemo(() => Object.fromEntries(pools.map((p) => [p.id, p])), [pools])

  const formPortConflict = useMemo(
    () =>
      findListenerPortConflict({
        clusterId,
        engine,
        bindAddress: watchBindAddr,
        bindPort: watchBindPort,
        protocol: watchProto,
        domains: watchDomains,
        listeners,
        excludeListenerId: editing?.id ?? null
      }),
    [clusterId, engine, watchBindAddr, watchBindPort, watchProto, watchDomains, listeners, editing]
  )

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return listeners.filter((lr) => {
      if (protoFilter !== 'all' && lr.protocol !== protoFilter) return false
      if (!kw) return true
      const pool = lr.default_pool_id ? poolMap[lr.default_pool_id] : undefined
      const code = formatListenerCode(engine, lr.id, lr.bind_port).toLowerCase()
      const host = resolveDisplayEndpointHost(lr.bind_address, defaultBindAddress).toLowerCase()
      return (
        lr.name.toLowerCase().includes(kw) ||
        code.includes(kw) ||
        host.includes(kw) ||
        String(lr.bind_port).includes(kw) ||
        (lr.domains || '').toLowerCase().includes(kw) ||
        (pool?.name || '').toLowerCase().includes(kw)
      )
    })
  }, [listeners, protoFilter, keyword, poolMap, engine, defaultBindAddress])

  const paged = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filtered.map((x) => x.id))
    setSelectedRowKeys((prev) => prev.filter((k) => validIds.has(Number(k))))
  }, [filtered])

  const compatiblePools = useMemo(
    () => pools.filter((p) => (watchProto === 'tcp' ? p.protocol === 'tcp' : p.protocol !== 'tcp')),
    [pools, watchProto]
  )

  const notifyApplyResult = (fallbackOk: string, applyRes?: any) => {
    if (!applyRes) {
      message.success(fallbackOk)
      return
    }
    if (applyRes.applied) {
      message.success(applyRes.message || fallbackOk)
    } else if (applyRes.status === 'failed') {
      message.error(applyRes.message || '热加载失败')
    } else {
      message.info(applyRes.message || fallbackOk)
    }
  }

  const openCreate = () => {
    setEditing(null)
    form.resetFields()
    const defaultHttpPool = pools.find((p) => p.protocol !== 'tcp')
    form.setFieldsValue({
      protocol: 'http',
      bind_address: defaultBindAddress,
      bind_port: 80,
      path_prefix: '/',
      default_pool_id: defaultHttpPool?.id,
      http2_enabled: true,
      websocket_enabled: false,
      ssl_redirect: false,
      proxy_protocol: false,
      rate_limit_rps: 0,
      acl_mode: 'none',
      acl_group_ids: [],
      ip_whitelist: '',
      ip_blacklist: '',
      client_ip_source: 'socket',
      trusted_proxies: '',
      acl_deny_status: 403,
      acl_protected_paths: '',
      enabled: true
    })
    setDrawerOpen(true)
  }

  const openEdit = (lr: ListenerRouteItem) => {
    setEditing(lr)
    form.resetFields()
    form.setFieldsValue({
      name: lr.name,
      protocol: lr.protocol,
      bind_address: lr.bind_address,
      bind_port: lr.bind_port,
      domains: lr.domains,
      path_prefix: lr.path_prefix,
      default_pool_id: lr.default_pool_id,
      certificate_id: lr.certificate_id,
      ssl_redirect: lr.ssl_redirect,
      http2_enabled: lr.http2_enabled,
      websocket_enabled: lr.websocket_enabled,
      proxy_protocol: lr.proxy_protocol,
      rate_limit_rps: lr.rate_limit_rps,
      acl_mode: lr.acl_mode || 'none',
      acl_group_ids: lr.acl_group_ids || [],
      ip_whitelist: lr.ip_whitelist,
      ip_blacklist: lr.ip_blacklist,
      client_ip_source: lr.client_ip_source || 'socket',
      trusted_proxies: lr.trusted_proxies || '',
      acl_deny_status: lr.acl_deny_status || 403,
      acl_protected_paths: lr.acl_protected_paths || '',
      enabled: lr.enabled
    })
    setDrawerOpen(true)
  }

  const handleSave = async (values: any) => {
    setSaving(true)
    const proto = String(values.protocol || 'http').toLowerCase()
    const payload = { ...values }
    if (proto !== 'https') {
      payload.certificate_id = null
      payload.http2_enabled = false
    }
    if (proto !== 'http') {
      payload.ssl_redirect = false
    }
    if (proto === 'tcp') {
      payload.domains = ''
      payload.path_prefix = '/'
      payload.websocket_enabled = false
      payload.rate_limit_rps = 0
      payload.acl_protected_paths = ''
      payload.client_ip_source = 'socket'
      payload.trusted_proxies = ''
    }
    try {
      if (editing) {
        const res = await api.put(`/routing/listeners/${editing.id}`, payload)
        notifyApplyResult('监听已更新并生效', res.data?.apply_result)
      } else {
        const res = await api.post('/routing/listeners', { ...payload, cluster_id: clusterId })
        notifyApplyResult('监听已创建并生效', res.data?.apply_result)
      }
      setDrawerOpen(false)
      await loadData()
      await onChanged?.()
    } finally {
      setSaving(false)
    }
  }

  const handleQuickCert = async () => {
    setQuickIssuing(true)
    try {
      const res = await api.post<SSLCertificateItem>('/certificates/quick-issue', {
        cluster_id: clusterId,
        auto_sync: true
      })
      const cRes = await api.get<SSLCertificateItem[]>('/certificates')
      setCerts(cRes.data)
      form.setFieldsValue({ certificate_id: res.data.id })
      message.success(`已签发证书：${res.data.name}`)
    } finally {
      setQuickIssuing(false)
    }
  }

  const handleToggle = async (lr: ListenerRouteItem) => {
    const res = await api.put(`/routing/listeners/${lr.id}`, { enabled: !lr.enabled })
    notifyApplyResult(lr.enabled ? '已停止' : '已启动', res.data?.apply_result)
    await loadData()
  }

  const handleDelete = async (id: number) => {
    const res = await api.delete(`/routing/listeners/${id}`)
    notifyApplyResult('监听已删除', res.data?.apply_result)
    setSelectedRowKeys((prev) => prev.filter((k) => Number(k) !== id))
    await loadData()
    await onChanged?.()
  }

  const handleBatchOperation = async (action: 'enable' | 'disable' | 'delete') => {
    if (selectedRowKeys.length === 0) return
    setBatchBusy(true)
    try {
      const ids = selectedRowKeys.map((k) => Number(k))
      const res = await api.post('/routing/listeners/batch', { action, ids })
      const syncResults = res.data?.sync_results || []
      const failed = syncResults.filter((r: any) => r.status === 'failed')
      if (failed.length > 0) {
        message.warning(failed[0]?.message || '部分配置同步失败')
      } else {
        message.success(
          action === 'delete'
            ? `已批量删除 ${ids.length} 条监听`
            : action === 'enable'
              ? `已批量启动 ${ids.length} 条监听`
              : `已批量停止 ${ids.length} 条监听`
        )
      }
      setSelectedRowKeys([])
      await loadData()
      await onChanged?.()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleInlineRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => {
    const res = await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    notifyApplyResult('后端配置已实时同步落盘并生效', res.data?.apply_result)
    await loadData()
    await onChanged?.()
  }

  const openQuickAcl = (lr: ListenerRouteItem) => {
    setAclTarget(lr)
    aclForm.resetFields()
    aclForm.setFieldsValue({
      acl_mode: lr.acl_mode || 'none',
      acl_group_ids: lr.acl_group_ids || [],
      ip_whitelist: lr.ip_whitelist || '',
      ip_blacklist: lr.ip_blacklist || '',
      client_ip_source: lr.client_ip_source || 'socket',
      trusted_proxies: lr.trusted_proxies || '',
      acl_deny_status: lr.acl_deny_status || 403,
      acl_protected_paths: lr.acl_protected_paths || ''
    })
  }

  const handleSaveQuickAcl = async (values: any) => {
    if (!aclTarget) return
    setAclSaving(true)
    try {
      const res = await api.put(`/routing/listeners/${aclTarget.id}`, values)
      notifyApplyResult('访问控制已更新并生效', res.data?.apply_result)
      setAclTarget(null)
      await loadData()
    } finally {
      setAclSaving(false)
    }
  }

  const inspectPool = inspectPoolId ? poolMap[inspectPoolId] || null : null
  const pageIds = paged.map((x) => x.id)
  const allChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminate = !allChecked && pageIds.some((id) => selectedRowKeys.includes(id))

  return (
    <div>
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canWrite && (
            <Button type="primary" onClick={openCreate}>
              创建监听
            </Button>
          )}
          <XConsoleSearchGroup
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
          />
          <Select
            value={protoFilter}
            onChange={(v) => {
              setProtoFilter(v)
              setPage(1)
            }}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '协议: 全部' },
              { value: 'http', label: 'HTTP' },
              { value: 'https', label: 'HTTPS' },
              { value: 'tcp', label: 'TCP' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadData}
          refreshing={loading}
          extra={
            canManageNode &&
            hasNodes &&
            onSyncRemote && (
              <Button loading={syncingRemote} onClick={onSyncRemote}>
                同步远端配置
              </Button>
            )
          }
        />
      </div>

      <Table<ListenerRouteItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        rowSelection={{
          selectedRowKeys,
          onChange: setSelectedRowKeys
        }}
        dataSource={paged}
        columns={[
          {
            title: '监听ID/名称',
            render: (_, r) => (
              <div>
                {canWrite ? (
                  <button type="button" className="xc-link mono-num" onClick={() => openEdit(r)}>
                    {formatListenerCode(engine, r.id, r.bind_port)}
                  </button>
                ) : (
                  <span className="mono-num">{formatListenerCode(engine, r.id, r.bind_port)}</span>
                )}
                <div className="xc-cell-sub">{r.name}</div>
              </div>
            )
          },
          {
            title: '前端协议/端口',
            render: (_, r) => {
              const host = resolveDisplayEndpointHost(r.bind_address, defaultBindAddress)
              return (
                <div>
                  <div className="mono-num">
                    {r.protocol.toUpperCase()} : {r.bind_port}
                  </div>
                  <div className="xc-cell-muted mono-num">{host}</div>
                </div>
              )
            }
          },
          {
            title: '转发规则',
            render: (_, r) => (
              <span className="mono-num">
                {formatForwardRule(r.protocol, r.domains, r.path_prefix).text}
              </span>
            )
          },
          {
            title: '默认服务器组',
            render: (_, r) => {
              const pool = r.default_pool_id ? poolMap[r.default_pool_id] : undefined
              if (!pool) return <span style={{ color: 'var(--pc-text-muted)' }}>-</span>
              const h = getPoolHealthStats(pool)
              return (
                <div>
                  <button
                    type="button"
                    className="xc-link mono-num"
                    onClick={() => setInspectPoolId(pool.id)}
                  >
                    {pool.name}
                  </button>
                  <div className="xc-cell-muted">后端服务器: {h.total}</div>
                </div>
              )
            }
          },
          {
            title: '访问控制',
            render: (_, r) => (
              <ListenerAclBadge
                listener={r}
                onClick={canWrite ? () => openQuickAcl(r) : undefined}
              />
            )
          },
          {
            title: '健康检查状态',
            render: (_, r) => {
              const pool = r.default_pool_id ? poolMap[r.default_pool_id] : undefined
              if (!pool || pool.servers.length === 0) return <XConsoleStatus kind="off" text="-" />
              const h = getPoolHealthStats(pool)
              const ok = h.healthy === h.total
              return (
                <XConsoleStatus
                  kind={ok ? 'ok' : h.healthy > 0 ? 'warn' : 'err'}
                  text={`${ok ? '正常' : '异常'} (${h.healthy}/${h.total})`}
                />
              )
            }
          },
          {
            title: '监听状态',
            render: (_, r) => (
              <XConsoleStatus
                kind={r.enabled ? 'ok' : 'off'}
                text={r.enabled ? '运行中' : '已停止'}
              />
            )
          },
          {
            title: '操作',
            render: (_, r) => (
              <div className="xc-actions">
                {canWrite && (
                  <>
                    <button type="button" className="xc-link" onClick={() => openEdit(r)}>
                      编辑监听
                    </button>
                    <i className="xc-sep">|</i>
                    <button type="button" className="xc-link" onClick={() => openQuickAcl(r)}>
                      访问控制
                    </button>
                    <i className="xc-sep">|</i>
                    <Popconfirm
                      title={r.enabled ? '确认停止该监听？' : '确认启动该监听？'}
                      onConfirm={() => handleToggle(r)}
                    >
                      <button type="button" className="xc-link">
                        {r.enabled ? '停止' : '启动'}
                      </button>
                    </Popconfirm>
                  </>
                )}
                {canWrite && canDelete && <i className="xc-sep">|</i>}
                {canDelete && (
                  <Popconfirm title="确认删除该监听？" onConfirm={() => handleDelete(r.id)}>
                    <button type="button" className="xc-link">
                      删除
                    </button>
                  </Popconfirm>
                )}
              </div>
            )
          }
        ]}
      />

      <XConsoleFootbar
        total={filtered.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        selectable
        allChecked={allChecked}
        indeterminate={indeterminate}
        onToggleAll={(checked) => {
          if (checked) setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...pageIds])))
          else setSelectedRowKeys(selectedRowKeys.filter((k) => !pageIds.includes(Number(k))))
        }}
        batchActions={
          <>
            {canWrite && (
              <>
                <Button
                  size="small"
                  disabled={selectedRowKeys.length === 0}
                  loading={batchBusy}
                  onClick={() => handleBatchOperation('enable')}
                >
                  批量启动
                </Button>
                <Button
                  size="small"
                  disabled={selectedRowKeys.length === 0}
                  loading={batchBusy}
                  onClick={() => handleBatchOperation('disable')}
                >
                  批量停止
                </Button>
              </>
            )}
            {canDelete && (
              <Popconfirm
                title={`确认删除选中的 ${selectedRowKeys.length} 条监听？`}
                disabled={selectedRowKeys.length === 0}
                onConfirm={() => handleBatchOperation('delete')}
              >
                <Button
                  size="small"
                  disabled={selectedRowKeys.length === 0}
                  loading={batchBusy}
                >
                  批量删除
                </Button>
              </Popconfirm>
            )}
          </>
        }
      />

      <Drawer
        title={editing ? `编辑监听：${editing.name}` : '创建监听'}
        width={680}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            <Button type="primary" loading={saving} onClick={() => form.submit()}>
              {editing ? '保存并生效' : '确定创建'}
            </Button>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleSave}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="监听名称"
              name="name"
              rules={[
                { required: true, message: '请填写监听名称' },
                {
                  validator: async (_, val) => {
                    const clean = String(val || '').trim().toLowerCase()
                    if (!clean) return
                    const dup = listeners.find(
                      (l) => l.id !== editing?.id && l.name.trim().toLowerCase() === clean
                    )
                    if (dup) throw new Error(`当前实例已存在同名监听「${dup.name}」`)
                  }
                }
              ]}
            >
              <Input />
            </Form.Item>
            <Form.Item label="前端协议" name="protocol" rules={[{ required: true }]}>
              <Select
                onChange={(nextProto) => {
                  const curPoolId = form.getFieldValue('default_pool_id')
                  const curPool = curPoolId ? poolMap[curPoolId] : undefined
                  const compat =
                    curPool &&
                    (nextProto === 'tcp' ? curPool.protocol === 'tcp' : curPool.protocol !== 'tcp')
                  if (!compat) {
                    const nextPool = pools.find((p) =>
                      nextProto === 'tcp' ? p.protocol === 'tcp' : p.protocol !== 'tcp'
                    )
                    form.setFieldsValue({ default_pool_id: nextPool?.id ?? null })
                  }
                }}
                options={[
                  { value: 'http', label: 'HTTP' },
                  { value: 'https', label: 'HTTPS' },
                  { value: 'tcp', label: 'TCP' }
                ]}
              />
            </Form.Item>
            <Form.Item
              label={
                <div className="flex w-full flex-wrap items-center justify-between gap-1.5">
                  <span>绑定地址 / VIP</span>
                  {availableVips.length > 0 && (
                    <Space size={6} wrap>
                      {availableVips.map((vip) => (
                        <button
                          key={vip}
                          type="button"
                          className="xc-link mono-num"
                          onClick={() => form.setFieldsValue({ bind_address: vip })}
                        >
                          {vip}
                        </button>
                      ))}
                    </Space>
                  )}
                </div>
              }
              name="bind_address"
              rules={[
                { required: true, message: '请输入绑定地址' },
                {
                  validator: async (_, value) => {
                    const err = validateBindAddressFormat(value)
                    if (err) throw new Error(err)
                  }
                }
              ]}
            >
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item
              label="监听端口"
              name="bind_port"
              dependencies={['bind_address', 'protocol', 'domains']}
              validateStatus={formPortConflict ? 'error' : undefined}
              help={formPortConflict || undefined}
              rules={[
                { required: true, message: '请输入监听端口' },
                {
                  validator: async (_, value) => {
                    const conflict = findListenerPortConflict({
                      clusterId,
                      engine,
                      bindAddress: form.getFieldValue('bind_address'),
                      bindPort: value,
                      protocol: form.getFieldValue('protocol'),
                      domains: form.getFieldValue('domains'),
                      listeners,
                      excludeListenerId: editing?.id ?? null
                    })
                    if (conflict) throw new Error(conflict)
                  }
                }
              ]}
            >
              <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <Form.Item label="默认服务器组" name="default_pool_id">
            <Select
              allowClear
              options={compatiblePools.map((p) => ({
                value: p.id,
                label: `${p.name} (${p.protocol.toUpperCase()} · ${p.servers.length} 台后端)`
              }))}
            />
          </Form.Item>

          {watchProto !== 'tcp' && (
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="匹配域名 (Host)" name="domains">
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item label="路径前缀" name="path_prefix">
                <Input className="mono-num" />
              </Form.Item>
            </div>
          )}

          {watchProto === 'https' && (
            <Form.Item
              label={
                <div className="flex w-full items-center justify-between gap-3">
                  <span>SSL 证书</span>
                  {canManageCert && (
                    <Button
                      type="link"
                      size="small"
                      loading={quickIssuing}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={handleQuickCert}
                    >
                      一键签发
                    </Button>
                  )}
                </div>
              }
              name="certificate_id"
              rules={[{ required: true, message: 'HTTPS 监听必须绑定 SSL 证书' }]}
            >
              <Select
                allowClear
                options={certs.map((c) => ({ value: c.id, label: `${c.name} (${c.domains})` }))}
              />
            </Form.Item>
          )}

          {watchProto !== 'tcp' && (
            <Form.Item label="限流阈值 (RPS，0 为不限)" name="rate_limit_rps">
              <InputNumber min={0} max={100000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          )}

          <div className="mb-3">
            <ListenerAclFormSection
              form={form}
              protocol={watchProto}
              aclGroups={aclGroups}
              myClientIp={myClientIp}
            />
          </div>

          <div
            className="grid grid-cols-2 gap-y-2 pt-3"
            style={{ borderTop: '1px solid var(--pc-border-subtle)' }}
          >
            {watchProto === 'https' && (
              <Form.Item label="开启 HTTP/2" name="http2_enabled" valuePropName="checked" style={{ marginBottom: 0 }}>
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProto === 'http' && (
              <Form.Item label="强制跳转 HTTPS" name="ssl_redirect" valuePropName="checked" style={{ marginBottom: 0 }}>
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProto !== 'tcp' && (
              <Form.Item label="WebSocket" name="websocket_enabled" valuePropName="checked" style={{ marginBottom: 0 }}>
                <Switch size="small" />
              </Form.Item>
            )}
            <Form.Item label="Proxy Protocol" name="proxy_protocol" valuePropName="checked" style={{ marginBottom: 0 }}>
              <Switch size="small" />
            </Form.Item>
          </div>
        </Form>
      </Drawer>

      <Drawer
        title={aclTarget ? `访问控制：${aclTarget.name}` : '访问控制'}
        width={680}
        open={aclTarget !== null}
        onClose={() => setAclTarget(null)}
        footer={
          <>
            <Button type="primary" loading={aclSaving} onClick={() => aclForm.submit()}>
              保存并生效
            </Button>
            <Button onClick={() => setAclTarget(null)}>取消</Button>
          </>
        }
      >
        {aclTarget && (
          <Form form={aclForm} layout="vertical" onFinish={handleSaveQuickAcl}>
            <ListenerAclFormSection
              form={aclForm}
              protocol={aclTarget.protocol}
              aclGroups={aclGroups}
              myClientIp={myClientIp}
            />
          </Form>
        )}
      </Drawer>

      <Drawer
        title="编辑后端服务器"
        width={780}
        open={inspectPool !== null}
        onClose={() => setInspectPoolId(null)}
        extra={
          onSwitchToPools && (
            <Button
              size="small"
              onClick={() => {
                setInspectPoolId(null)
                onSwitchToPools()
              }}
            >
              前往服务器组管理
            </Button>
          )
        }
        footer={<Button onClick={() => setInspectPoolId(null)}>关闭</Button>}
      >
        {inspectPool && (
          <BackendDispatchPanel
            pool={inspectPool}
            engine={engine}
            canControl={canControlTraffic}
            canManageMember={canManageMember}
            onControl={handleInlineRuntime}
            onRefresh={loadData}
          />
        )}
      </Drawer>
    </div>
  )
}
