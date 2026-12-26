import React, { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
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
import { api } from '../api/client'
import { BackendDispatchPanel } from '../components/skyline/BackendDispatchPanel'
import {
  formatForwardRule,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from '../components/skyline/CloudBadges'
import {
  ListenerAclBadge,
  ListenerAclFormSection
} from '../components/skyline/ListenerAclFormSection'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv,
  formatClusterCode,
  formatListenerCode
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { findListenerPortConflict, validateBindAddressFormat } from '../utils/listenerConflict'
import { safeIdent } from '../utils/formatters'
import type {
  BackendServerItem,
  IPACLGroupItem,
  ListenerRouteItem,
  SSLCertificateItem,
  UpstreamPoolItem
} from '../types'

export const ListenersPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { hasPerm } = useAuth()
  const canWrite = hasPerm('listener:write')
  const canDelete = hasPerm('listener:delete')
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageMember = hasPerm('pool:member')
  const canManageCert = hasPerm('cert:manage')
  const canManageNode = hasPerm('node:manage')

  const { clusters, allClusters, refreshClusters } = useCluster()

  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [aclGroups, setAclGroups] = useState<IPACLGroupItem[]>([])
  const [myClientIp, setMyClientIp] = useState('')
  const [loading, setLoading] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)

  const [clusterFilter, setClusterFilter] = useState<string>('all')
  const [protoFilter, setProtoFilter] = useState<'all' | 'http' | 'https' | 'tcp'>('all')
  const [searchField, setSearchField] = useState<string>('all')
  const [keyword, setKeyword] = useState(() => searchParams.get('q') || '')

  useEffect(() => {
    const q = searchParams.get('q')
    if (q !== null) {
      setKeyword(q)
      setPage(1)
    }
  }, [searchParams])
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<ListenerRouteItem | null>(null)
  const [saving, setSaving] = useState(false)
  const [quickIssuing, setQuickIssuing] = useState(false)
  const [form] = Form.useForm()
  const watchProtocol = Form.useWatch('protocol', form) || 'http'
  const watchClusterId = Form.useWatch('cluster_id', form)
  const watchBindAddr = Form.useWatch('bind_address', form) || '0.0.0.0'
  const watchBindPort = Form.useWatch('bind_port', form)
  const watchPoolId = Form.useWatch('default_pool_id', form)
  const watchDomains = Form.useWatch('domains', form) || ''
  const watchPathPrefix = Form.useWatch('path_prefix', form) || '/'
  const watchAclMode = Form.useWatch('acl_mode', form) || 'none'

  const [inspectPoolId, setInspectPoolId] = useState<number | null>(null)

  const [aclTarget, setAclTarget] = useState<ListenerRouteItem | null>(null)
  const [aclSaving, setAclSaving] = useState(false)
  const [aclForm] = Form.useForm()

  const loadAll = async () => {
    setLoading(true)
    try {
      const [lRes, pRes, cRes, gRes, ipRes] = await Promise.all([
        api.get<ListenerRouteItem[]>('/routing/listeners'),
        api.get<UpstreamPoolItem[]>('/routing/pools'),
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
    loadAll()
  }, [])

  const allowedClusterIds = useMemo(() => new Set(clusters.map((c) => c.id)), [clusters])
  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )
  const poolMap = useMemo(() => Object.fromEntries(pools.map((p) => [p.id, p])), [pools])

  const scopedListeners = useMemo(
    () => listeners.filter((lr) => allowedClusterIds.has(lr.cluster_id)),
    [listeners, allowedClusterIds]
  )

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return scopedListeners.filter((lr) => {
      if (clusterFilter !== 'all' && String(lr.cluster_id) !== clusterFilter) return false
      if (protoFilter !== 'all' && lr.protocol !== protoFilter) return false
      if (!kw) return true
      const cl = clusterMap[lr.cluster_id]
      const pool = lr.default_pool_id ? poolMap[lr.default_pool_id] : undefined
      const host = resolveDisplayEndpointHost(lr.bind_address, cl?.vip_address, cl?.nodes[0]?.address)
      const code = formatListenerCode(cl?.engine || 'haproxy', lr.id, lr.bind_port).toLowerCase()
      if (searchField === 'name') return lr.name.toLowerCase().includes(kw) || code.includes(kw)
      if (searchField === 'port') return String(lr.bind_port).includes(kw) || host.includes(kw)
      if (searchField === 'domain') return (lr.domains || '').toLowerCase().includes(kw)
      return (
        lr.name.toLowerCase().includes(kw) ||
        code.includes(kw) ||
        String(lr.bind_port).includes(kw) ||
        host.toLowerCase().includes(kw) ||
        (lr.domains || '').toLowerCase().includes(kw) ||
        (cl?.name || '').toLowerCase().includes(kw) ||
        (pool?.name || '').toLowerCase().includes(kw)
      )
    })
  }, [scopedListeners, clusterFilter, protoFilter, searchField, keyword, clusterMap, poolMap])

  const pagedListeners = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filtered.map((x) => x.id))
    setSelectedRowKeys((prev) => prev.filter((k) => validIds.has(Number(k))))
  }, [filtered])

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

  const handleSyncAllClusters = async () => {
    const withNodes = allClusters.filter((c) => c.node_count > 0)
    if (withNodes.length === 0) {
      message.warning('暂无可同步实例')
      return
    }
    setSyncingAll(true)
    try {
      await Promise.all(withNodes.map((c) => api.post(`/clusters/${c.id}/sync-remote`)))
      message.success('同步完成')
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setSyncingAll(false)
    }
  }

  const openCreateDrawer = () => {
    const defaultCid = clusterFilter !== 'all' ? Number(clusterFilter) : clusters[0]?.id
    const cl = defaultCid ? clusterMap[defaultCid] : undefined
    const clPools = pools.filter((p) => p.cluster_id === defaultCid && p.protocol !== 'tcp')
    setEditing(null)
    form.resetFields()
    form.setFieldsValue({
      cluster_id: defaultCid,
      protocol: 'http',
      bind_address: cl?.keepalived_enabled && cl?.vip_address ? cl.vip_address : '0.0.0.0',
      bind_port: 80,
      path_prefix: '/',
      default_pool_id: clPools[0]?.id,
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

  const openEditDrawer = (lr: ListenerRouteItem) => {
    setEditing(lr)
    form.resetFields()
    form.setFieldsValue({
      cluster_id: lr.cluster_id,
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

  const openQuickAclDrawer = (lr: ListenerRouteItem) => {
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
      notifyApplyResult('访问控制已更新并热加载生效', res.data?.apply_result)
      setAclTarget(null)
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setAclSaving(false)
    }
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
        const res = await api.post('/routing/listeners', payload)
        notifyApplyResult('监听已创建并生效', res.data?.apply_result)
      }
      setDrawerOpen(false)
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setSaving(false)
    }
  }

  const handleInlineQuickCert = async () => {
    const cid = form.getFieldValue('cluster_id')
    setQuickIssuing(true)
    try {
      const res = await api.post<SSLCertificateItem>('/certificates/quick-issue', {
        cluster_id: cid || null,
        auto_sync: Boolean(cid)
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
    await Promise.all([loadAll(), refreshClusters()])
  }

  const handleDelete = async (id: number) => {
    const res = await api.delete(`/routing/listeners/${id}`)
    notifyApplyResult('已删除', res.data?.apply_result)
    setSelectedRowKeys((prev) => prev.filter((k) => Number(k) !== id))
    await Promise.all([loadAll(), refreshClusters()])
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
        message.warning(
          `操作已保存，但 ${failed.length} 个实例同步失败：${failed
            .map((f: any) => f.message || f.cluster_name)
            .join('；')}`
        )
      } else {
        message.success(
          action === 'delete'
            ? `已删除 ${ids.length} 条监听并同步生效`
            : action === 'enable'
              ? `已批量启动 ${ids.length} 条监听并同步生效`
              : `已批量停止 ${ids.length} 条监听并同步生效`
        )
      }
      setSelectedRowKeys([])
      await Promise.all([loadAll(), refreshClusters()])
    } finally {
      setBatchBusy(false)
    }
  }

  const handleInlinePoolRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => {
    const res = await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    notifyApplyResult('后端配置已实时同步落盘并生效', res.data?.apply_result)
    await Promise.all([loadAll(), refreshClusters()])
  }

  const handleExportCsv = () => {
    exportRowsToCsv(
      'openlb_listeners',
      ['监听ID', '监听名称', '前端协议/端口', '所属实例', 'VIP/绑定地址', '转发规则', '默认服务器组', '访问控制', '状态'],
      filtered.map((r) => {
        const cl = clusterMap[r.cluster_id]
        const pool = r.default_pool_id ? poolMap[r.default_pool_id] : undefined
        const host = resolveDisplayEndpointHost(
          r.bind_address,
          cl?.keepalived_enabled ? cl.vip_address : undefined,
          cl?.nodes[0]?.address
        )
        const rule = formatForwardRule(r.protocol, r.domains, r.path_prefix)
        const effAcl = r.acl_summary?.effective_mode || r.acl_mode || 'none'
        return [
          formatListenerCode(cl?.engine || 'haproxy', r.id, r.bind_port),
          r.name,
          `${r.protocol.toUpperCase()} : ${r.bind_port}`,
          cl?.name || '-',
          host,
          rule.text,
          pool?.name || '-',
          effAcl === 'none' ? '-' : `${effAcl} (${r.acl_summary?.active_cidr_count || 0})`,
          r.enabled ? '运行中' : '已停止'
        ]
      })
    )
  }

  const inspectPool = inspectPoolId ? poolMap[inspectPoolId] || null : null
  const inspectCluster = inspectPool ? clusterMap[inspectPool.cluster_id] : undefined

  const formPools = useMemo(
    () =>
      pools.filter(
        (p) =>
          (!watchClusterId || p.cluster_id === watchClusterId) &&
          (watchProtocol === 'tcp' ? p.protocol === 'tcp' : p.protocol !== 'tcp')
      ),
    [pools, watchClusterId, watchProtocol]
  )

  const formPortConflict = useMemo(() => {
    const cl = watchClusterId ? clusterMap[watchClusterId] : undefined
    return findListenerPortConflict({
      clusterId: watchClusterId,
      clusterName: cl?.name,
      engine: cl?.engine || 'haproxy',
      bindAddress: watchBindAddr,
      bindPort: watchBindPort,
      protocol: watchProtocol,
      domains: watchDomains,
      listeners,
      excludeListenerId: editing?.id ?? null
    })
  }, [
    watchClusterId,
    watchBindAddr,
    watchBindPort,
    watchProtocol,
    watchDomains,
    listeners,
    editing,
    clusterMap
  ])

  const formVips = useMemo(() => {
    const cl = watchClusterId ? clusterMap[watchClusterId] : undefined
    if (!cl) return [] as string[]
    if (cl.vip_addresses && cl.vip_addresses.length > 0) {
      return cl.vip_addresses.map((v) => v.split('/')[0]).filter(Boolean)
    }
    return cl.vip_address ? [cl.vip_address] : []
  }, [watchClusterId, clusterMap])

  const liveListenerPreview = useMemo(() => {
    const cl = watchClusterId ? clusterMap[watchClusterId] : undefined
    const pool = watchPoolId ? poolMap[watchPoolId] : undefined
    const eng = cl?.engine || 'haproxy'
    const pName = pool?.name || 'default_pool'
    const safePool = safeIdent(pName)
    const previewPort = watchBindPort || 80
    const pathPrefix = (watchPathPrefix || '/').trim() || '/'
    if (eng === 'nginx') {
      if (watchProtocol === 'tcp') {
        return [
          'stream {',
          '    server {',
          `        listen ${watchBindAddr}:${previewPort};`,
          watchAclMode === 'whitelist'
            ? '        # IP 白名单 allow / deny all;'
            : watchAclMode === 'blacklist'
              ? '        # IP 黑名单 deny;'
              : null,
          `        proxy_pass stream_${safePool};`,
          '    }',
          '}'
        ]
          .filter(Boolean)
          .join('\n')
      }
      return [
        'server {',
        `    listen ${watchBindAddr}:${previewPort}${watchProtocol === 'https' ? ' ssl' : ''};`,
        `    server_name ${watchDomains.trim() || '_'};`,
        watchAclMode !== 'none' ? `    # 访问控制模式: ${watchAclMode}` : null,
        `    location ${pathPrefix} {`,
        `        proxy_pass http://up_${safePool};`,
        '    }',
        '}'
      ]
        .filter(Boolean)
        .join('\n')
    }
    const isTcp = watchProtocol === 'tcp'
    return [
      `frontend fe_lsn_${previewPort}`,
      `    bind ${watchBindAddr}:${previewPort}`,
      `    mode ${isTcp ? 'tcp' : 'http'}`,
      watchAclMode === 'whitelist'
        ? isTcp
          ? '    tcp-request connection reject if !acl_allow_src'
          : '    http-request deny deny_status 403 if !acl_allow_src'
        : watchAclMode === 'blacklist'
          ? isTcp
            ? '    tcp-request connection reject if acl_deny_src'
            : '    http-request deny deny_status 403 if acl_deny_src'
          : null,
      `    default_backend be_${safePool}`
    ]
      .filter(Boolean)
      .join('\n')
  }, [
    watchClusterId,
    watchProtocol,
    watchBindAddr,
    watchBindPort,
    watchPoolId,
    watchDomains,
    watchPathPrefix,
    watchAclMode,
    clusterMap,
    poolMap
  ])

  const pageIds = pagedListeners.map((x) => x.id)
  const allChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminate = !allChecked && pageIds.some((id) => selectedRowKeys.includes(id))

  return (
    <div>
      <XConsolePageHeader crumb="监听" title="监听" />

      {/* 1:1 Alibaba Cloud ALB Listeners Toolbar */}
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canWrite && clusters.length > 0 && (
            <Button type="primary" onClick={openCreateDrawer}>
              创建监听
            </Button>
          )}

          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '监听名称' },
              { value: 'port', label: 'VIP/端口' },
              { value: 'domain', label: '匹配域名' }
            ]}
            fieldValue={searchField}
            onFieldChange={setSearchField}
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
          />

          <Select
            value={clusterFilter}
            onChange={(v) => {
              setClusterFilter(v)
              setPage(1)
            }}
            style={{ width: 152 }}
            options={[
              { value: 'all', label: '所属实例: 全部' },
              ...clusters.map((c) => ({ value: String(c.id), label: c.name }))
            ]}
          />

          <Select
            value={protoFilter}
            onChange={(v) => {
              setProtoFilter(v)
              setPage(1)
            }}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '监听协议: 全部' },
              { value: 'http', label: 'HTTP' },
              { value: 'https', label: 'HTTPS' },
              { value: 'tcp', label: 'TCP' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadAll}
          refreshing={loading}
          onExport={handleExportCsv}
        />
      </div>

      {/* Pure XConsole Listeners Table */}
      <Table<ListenerRouteItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        rowSelection={{
          selectedRowKeys,
          onChange: (keys) => setSelectedRowKeys(keys)
        }}
        dataSource={pagedListeners}
        columns={[
          {
            title: '监听ID/名称',
            render: (_, r) => {
              const cl = clusterMap[r.cluster_id]
              return (
                <div>
                  {canWrite ? (
                    <button
                      type="button"
                      className="xc-link mono-num"
                      onClick={() => openEditDrawer(r)}
                    >
                      {formatListenerCode(cl?.engine || 'haproxy', r.id, r.bind_port)}
                    </button>
                  ) : (
                    <span className="mono-num">
                      {formatListenerCode(cl?.engine || 'haproxy', r.id, r.bind_port)}
                    </span>
                  )}
                  <div className="xc-cell-sub">{r.name}</div>
                </div>
              )
            }
          },
          {
            title: '前端协议/端口',
            render: (_, r) => (
              <span className="mono-num">
                {r.protocol.toUpperCase()} : {r.bind_port}
              </span>
            )
          },
          {
            title: '所属实例/VIP',
            render: (_, r) => {
              const cl = clusterMap[r.cluster_id]
              const host = resolveDisplayEndpointHost(
                r.bind_address,
                cl?.keepalived_enabled ? cl.vip_address : undefined,
                cl?.nodes[0]?.address
              )
              if (!cl) return <span>-</span>
              return (
                <div>
                  <Link to={`/load-balancers/${cl.id}?tab=listeners`} className="xc-link">
                    {formatClusterCode(cl.engine, cl.id)} ({cl.name})
                  </Link>
                  <div className="xc-cell-sub mono-num">{host}</div>
                </div>
              )
            }
          },
          {
            title: '转发规则',
            render: (_, r) => {
              const rule = formatForwardRule(r.protocol, r.domains, r.path_prefix)
              return <span className="mono-num">{rule.text}</span>
            }
          },
          {
            title: '默认服务器组',
            render: (_, r) => {
              const pool = r.default_pool_id ? poolMap[r.default_pool_id] : undefined
              if (!pool) return <span style={{ color: 'var(--pc-text-muted)' }}>-</span>
              const h = getPoolHealthStats(pool)
              const activeCnt = Math.max(0, h.total - h.backup)
              const subDesc =
                h.backup > 0
                  ? `${activeCnt}主 ${h.backup}备 (${h.total})`
                  : `后端服务器: ${h.total}`
              return (
                <div>
                  <button
                    type="button"
                    className="xc-link mono-num"
                    onClick={() => setInspectPoolId(pool.id)}
                  >
                    {pool.name}
                  </button>
                  <div className="xc-cell-muted">{subDesc}</div>
                </div>
              )
            }
          },
          {
            title: '访问控制',
            render: (_, r) => (
              <ListenerAclBadge
                listener={r}
                onClick={canWrite ? () => openQuickAclDrawer(r) : undefined}
              />
            )
          },
          {
            title: '健康检查状态',
            render: (_, r) => {
              const pool = r.default_pool_id ? poolMap[r.default_pool_id] : undefined
              if (!pool || pool.servers.length === 0) {
                return <XConsoleStatus kind="off" text="-" />
              }
              const h = getPoolHealthStats(pool)
              const allOk = h.healthy === h.total
              return (
                <XConsoleStatus
                  kind={allOk ? 'ok' : h.healthy > 0 ? 'warn' : 'err'}
                  text={`${allOk ? '正常' : '异常'} (${h.healthy}/${h.total})`}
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
                    <button
                      type="button"
                      className="xc-link"
                      onClick={() => openEditDrawer(r)}
                    >
                      编辑监听
                    </button>
                    <i className="xc-sep">|</i>
                    <button
                      type="button"
                      className="xc-link"
                      onClick={() => openQuickAclDrawer(r)}
                    >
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

      {/* Flush Bottom Batch & Pagination Bar */}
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
          if (checked) {
            setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...pageIds])))
          } else {
            setSelectedRowKeys(selectedRowKeys.filter((k) => !pageIds.includes(Number(k))))
          }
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
            {canManageNode && allClusters.some((c) => c.node_count > 0) && (
              <Button size="small" loading={syncingAll} onClick={handleSyncAllClusters}>
                同步远端配置
              </Button>
            )}
          </>
        }
      />

      {/* Create / Edit Listener Drawer */}
      <Drawer
        title={editing ? `编辑监听：${editing.name}` : '创建监听'}
        width={700}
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
          <Form.Item label="所属实例" name="cluster_id" rules={[{ required: true }]}>
            <Select
              disabled={Boolean(editing)}
              onChange={(cid) => {
                const cl = clusterMap[cid]
                const curProto = form.getFieldValue('protocol') || 'http'
                const clPools = pools.filter(
                  (p) =>
                    p.cluster_id === cid &&
                    (curProto === 'tcp' ? p.protocol === 'tcp' : p.protocol !== 'tcp')
                )
                form.setFieldsValue({
                  bind_address:
                    cl?.keepalived_enabled && cl?.vip_address ? cl.vip_address : '0.0.0.0',
                  default_pool_id: clPools[0]?.id ?? null
                })
              }}
              options={clusters.map((c) => ({
                value: c.id,
                label: `${c.name} (${
                  c.detected_engine_version || (c.engine === 'haproxy' ? 'HAProxy' : 'Nginx')
                }${c.vip_address ? ` · ${c.vip_address}` : ''})`
              }))}
            />
          </Form.Item>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="监听名称"
              name="name"
              dependencies={['cluster_id']}
              rules={[
                { required: true, message: '请填写监听名称' },
                {
                  validator: async (_, val) => {
                    const clean = String(val || '').trim().toLowerCase()
                    const cid = form.getFieldValue('cluster_id')
                    if (!clean || !cid) return
                    const dup = listeners.find(
                      (l) =>
                        l.cluster_id === cid &&
                        l.id !== editing?.id &&
                        l.name.trim().toLowerCase() === clean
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
                  const cid = form.getFieldValue('cluster_id')
                  const curPoolId = form.getFieldValue('default_pool_id')
                  const curPool = curPoolId ? poolMap[curPoolId] : undefined
                  const compat =
                    curPool &&
                    (nextProto === 'tcp' ? curPool.protocol === 'tcp' : curPool.protocol !== 'tcp')
                  if (!compat) {
                    const nextPool = pools.find(
                      (p) =>
                        p.cluster_id === cid &&
                        (nextProto === 'tcp' ? p.protocol === 'tcp' : p.protocol !== 'tcp')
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
                  {formVips.length > 0 && (
                    <Space size={6} wrap>
                      {formVips.map((vip) => (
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
              dependencies={['cluster_id', 'bind_address', 'protocol', 'domains']}
              validateStatus={formPortConflict ? 'error' : undefined}
              help={formPortConflict || undefined}
              rules={[
                { required: true, message: '请输入监听端口' },
                {
                  validator: async (_, value) => {
                    const cid = form.getFieldValue('cluster_id')
                    const cl = cid ? clusterMap[cid] : undefined
                    const conflict = findListenerPortConflict({
                      clusterId: cid,
                      clusterName: cl?.name,
                      engine: cl?.engine || 'haproxy',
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
              options={formPools.map((p) => ({
                value: p.id,
                label: `${p.name} (${p.protocol.toUpperCase()} · ${p.servers.length} 台后端)`
              }))}
            />
          </Form.Item>

          {watchProtocol !== 'tcp' && (
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="匹配域名 (Host)" name="domains">
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item label="路径前缀" name="path_prefix">
                <Input className="mono-num" />
              </Form.Item>
            </div>
          )}

          {watchProtocol === 'https' && (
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
                      onClick={handleInlineQuickCert}
                    >
                      一键签发自签证书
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

          {watchProtocol !== 'tcp' && (
            <Form.Item label="限流阈值 (RPS，0 为不限)" name="rate_limit_rps">
              <InputNumber min={0} max={100000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          )}

          <div className="mb-3">
            <ListenerAclFormSection
              form={form}
              protocol={watchProtocol}
              aclGroups={aclGroups}
              myClientIp={myClientIp}
            />
          </div>

          <div
            className="mb-4 grid grid-cols-2 gap-y-2 pt-3"
            style={{ borderTop: '1px solid var(--pc-border-subtle)' }}
          >
            {watchProtocol === 'https' && (
              <Form.Item
                label="开启 HTTP/2"
                name="http2_enabled"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProtocol === 'http' && (
              <Form.Item
                label="强制跳转 HTTPS"
                name="ssl_redirect"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            {watchProtocol !== 'tcp' && (
              <Form.Item
                label="WebSocket 支持"
                name="websocket_enabled"
                valuePropName="checked"
                style={{ marginBottom: 0 }}
              >
                <Switch size="small" />
              </Form.Item>
            )}
            <Form.Item
              label="Proxy Protocol"
              name="proxy_protocol"
              valuePropName="checked"
              style={{ marginBottom: 0 }}
            >
              <Switch size="small" />
            </Form.Item>
          </div>

          {/* Live Native Config Preview */}
          <div className="xc-cfg-preview">
            <div className="xc-cfg-preview-hdr">
              <span>下发监听配置结构预览</span>
              <span style={{ color: 'var(--pc-success)' }}>语法预检保护已开启</span>
            </div>
            <pre className="xc-cfg-preview-pre mono-num">{liveListenerPreview}</pre>
          </div>
        </Form>
      </Drawer>

      {/* Quick ACL Config Drawer */}
      <Drawer
        title={
          aclTarget
            ? `访问控制：${aclTarget.name} (${aclTarget.protocol.toUpperCase()} :${aclTarget.bind_port})`
            : '访问控制'
        }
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

      {/* Edit Backend Servers Drawer */}
      <Drawer
        title="编辑后端服务器"
        width={780}
        open={inspectPool !== null}
        onClose={() => setInspectPoolId(null)}
        extra={
          inspectPool && (
            <Button
              size="small"
              onClick={() => {
                const cid = inspectPool.cluster_id
                setInspectPoolId(null)
                navigate(`/load-balancers/${cid}?tab=pools`)
              }}
            >
              查看所属实例
            </Button>
          )
        }
        footer={<Button onClick={() => setInspectPoolId(null)}>关闭</Button>}
      >
        {inspectPool && (
          <BackendDispatchPanel
            pool={inspectPool}
            engine={inspectCluster?.engine || 'haproxy'}
            clusterNodesText={
              inspectCluster ? inspectCluster.nodes.map((n) => n.address).join(' / ') : undefined
            }
            canControl={canControlTraffic}
            canManageMember={canManageMember}
            onControl={handleInlinePoolRuntime}
            onRefresh={loadAll}
          />
        )}
      </Drawer>
    </div>
  )
}
