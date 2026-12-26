import React, { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  App as AntdApp,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Table
} from 'antd'
import { api } from '../api/client'
import { BackendDispatchPanel } from '../components/skyline/BackendDispatchPanel'
import { getPoolHealthStats } from '../components/skyline/CloudBadges'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv,
  formatClusterCode,
  formatPoolCode
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { BackendServerItem, UpstreamPoolItem } from '../types'

const ALGO_LABELS: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

export const PoolsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const [searchParams] = useSearchParams()
  const { hasPerm } = useAuth()
  const canManagePool = hasPerm('pool:manage')
  const canManageMember = hasPerm('pool:member')
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageNode = hasPerm('node:manage')

  const { clusters, allClusters, refreshClusters } = useCluster()
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [loading, setLoading] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [batchDeleting, setBatchDeleting] = useState(false)

  const [clusterFilter, setClusterFilter] = useState<string>('all')
  const [protoFilter, setProtoFilter] = useState<'all' | 'http' | 'tcp'>('all')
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

  // Edit Backend Servers Drawer
  const [drawerPoolId, setDrawerPoolId] = useState<number | null>(null)

  // Create / Edit Pool Metadata Drawer
  const [poolFormOpen, setPoolFormOpen] = useState(false)
  const [editingPool, setEditingPool] = useState<UpstreamPoolItem | null>(null)
  const [poolSaving, setPoolSaving] = useState(false)
  const [poolForm] = Form.useForm()
  const watchHcType = Form.useWatch('health_check_type', poolForm) || 'http'
  const watchPoolProto = Form.useWatch('protocol', poolForm) || 'http'

  const loadPools = async () => {
    setLoading(true)
    try {
      const res = await api.get<UpstreamPoolItem[]>('/routing/pools')
      setPools(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadPools()
  }, [])

  const allowedClusterIds = useMemo(() => new Set(clusters.map((c) => c.id)), [clusters])
  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )

  const scopedPools = useMemo(
    () => pools.filter((p) => allowedClusterIds.has(p.cluster_id)),
    [pools, allowedClusterIds]
  )

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return scopedPools.filter((p) => {
      if (clusterFilter !== 'all' && String(p.cluster_id) !== clusterFilter) return false
      if (protoFilter !== 'all' && p.protocol !== protoFilter) return false
      if (!kw) return true
      const cl = clusterMap[p.cluster_id]
      const code = formatPoolCode(cl?.engine || 'haproxy', p.id).toLowerCase()
      const srvText = p.servers.map((s) => `${s.name} ${s.address}:${s.port}`).join(' ').toLowerCase()
      if (searchField === 'name') return p.name.toLowerCase().includes(kw) || code.includes(kw)
      if (searchField === 'server') return srvText.includes(kw)
      return (
        p.name.toLowerCase().includes(kw) ||
        code.includes(kw) ||
        (cl?.name || '').toLowerCase().includes(kw) ||
        srvText.includes(kw)
      )
    })
  }, [scopedPools, clusterFilter, protoFilter, searchField, keyword, clusterMap])

  const pagedPools = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filtered.map((p) => p.id))
    setSelectedRowKeys((prev) => prev.filter((k) => validIds.has(Number(k))))
  }, [filtered])

  const activePool = pools.find((p) => p.id === drawerPoolId) || null
  const activePoolCluster = activePool ? clusterMap[activePool.cluster_id] : undefined

  const handleSyncAllClusters = async () => {
    const withNodes = allClusters.filter((c) => c.node_count > 0)
    if (withNodes.length === 0) {
      message.warning('暂无可同步实例')
      return
    }
    setSyncingAll(true)
    try {
      await Promise.all(withNodes.map((c) => api.post(`/clusters/${c.id}/sync-remote`)))
      message.success('远端服务器组同步完成')
      await Promise.all([loadPools(), refreshClusters()])
    } finally {
      setSyncingAll(false)
    }
  }

  const openCreatePool = () => {
    setEditingPool(null)
    poolForm.resetFields()
    poolForm.setFieldsValue({
      cluster_id: clusterFilter !== 'all' ? Number(clusterFilter) : clusters[0]?.id,
      protocol: 'http',
      balance_algo: 'roundrobin',
      health_check_type: 'http',
      health_check_uri: '/healthz',
      health_check_interval: 3000,
      health_check_fall: 3,
      health_check_rise: 2,
      keepalive_conns: 64
    })
    setPoolFormOpen(true)
  }

  const openEditPool = (p: UpstreamPoolItem) => {
    setEditingPool(p)
    poolForm.resetFields()
    poolForm.setFieldsValue({
      cluster_id: p.cluster_id,
      name: p.name,
      protocol: p.protocol,
      balance_algo: p.protocol === 'tcp' && p.balance_algo === 'uri' ? 'roundrobin' : p.balance_algo,
      health_check_type:
        p.protocol === 'tcp' && p.health_check_type === 'http' ? 'tcp' : p.health_check_type,
      health_check_uri: p.health_check_uri,
      health_check_interval: p.health_check_interval,
      health_check_fall: p.health_check_fall,
      health_check_rise: p.health_check_rise,
      keepalive_conns: p.keepalive_conns
    })
    setPoolFormOpen(true)
  }

  const notifyApply = (fallbackOk: string, applyResult?: any) => {
    if (applyResult && applyResult.applied === false && applyResult.status !== 'no_nodes') {
      message.warning(applyResult.message || '配置已保存，但底层节点同步失败')
    } else {
      message.success(applyResult?.message || fallbackOk)
    }
  }

  const handleSavePool = async (values: any) => {
    setPoolSaving(true)
    try {
      if (editingPool) {
        const res = await api.put(`/routing/pools/${editingPool.id}`, values)
        notifyApply('服务器组已更新并同步落盘', res.data?.apply_result)
      } else {
        const res = await api.post<UpstreamPoolItem & { apply_result?: any }>('/routing/pools', values)
        notifyApply('服务器组已创建并同步落盘', res.data?.apply_result)
        setDrawerPoolId(res.data.id)
      }
      setPoolFormOpen(false)
      await Promise.all([loadPools(), refreshClusters()])
    } finally {
      setPoolSaving(false)
    }
  }

  const handleDeletePool = async (id: number) => {
    const res = await api.delete(`/routing/pools/${id}`)
    notifyApply('服务器组已删除并同步落盘', res.data?.apply_result)
    setSelectedRowKeys((prev) => prev.filter((k) => Number(k) !== id))
    await Promise.all([loadPools(), refreshClusters()])
  }

  const handleBatchDelete = async () => {
    if (selectedRowKeys.length === 0) return
    setBatchDeleting(true)
    try {
      const ids = selectedRowKeys.map((k) => Number(k))
      const res = await api.post('/routing/pools/batch-delete', { ids })
      const failed = (res.data?.sync_results || []).filter((r: any) => r.status === 'failed')
      if (failed.length > 0) {
        message.warning(failed[0]?.message || '服务器组已删除，但部分实例配置同步失败')
      } else {
        message.success(`已批量删除 ${ids.length} 个服务器组并同步生效`)
      }
      setSelectedRowKeys([])
      await Promise.all([loadPools(), refreshClusters()])
    } finally {
      setBatchDeleting(false)
    }
  }

  const runRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => {
    const res = await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    notifyApply('后端配置已实时同步落盘并生效', res.data?.apply_result)
    await loadPools()
  }

  const handleExportCsv = () => {
    exportRowsToCsv(
      'openlb_server_groups',
      ['服务器组ID', '名称', '关联实例', '后端协议', '调度算法', '健康检查', '后端服务器数量', '状态'],
      filtered.map((p) => {
        const cl = clusterMap[p.cluster_id]
        const h = getPoolHealthStats(p)
        return [
          formatPoolCode(cl?.engine || 'haproxy', p.id),
          p.name,
          cl?.name || '-',
          p.protocol.toUpperCase(),
          ALGO_LABELS[p.balance_algo] || p.balance_algo,
          p.health_check_type === 'none'
            ? '关闭'
            : p.health_check_type === 'http'
              ? `HTTP (${p.health_check_uri || '/'})`
              : 'TCP 端口探测',
          p.servers.length,
          h.total === 0 || h.healthy === h.total ? '可用' : `异常 (${h.healthy}/${h.total})`
        ]
      })
    )
  }

  const pageIds = pagedPools.map((p) => p.id)
  const allChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminate = !allChecked && pageIds.some((id) => selectedRowKeys.includes(id))

  return (
    <div>
      <XConsolePageHeader crumb="服务器组" title="服务器组" />

      {/* 1:1 Alibaba Cloud ALB Server Groups Toolbar */}
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canManagePool && clusters.length > 0 && (
            <Button type="primary" onClick={openCreatePool}>
              创建服务器组
            </Button>
          )}

          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '服务器组名称' },
              { value: 'server', label: '后端服务器IP' }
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
              { value: 'all', label: '后端协议: 全部' },
              { value: 'http', label: 'HTTP' },
              { value: 'tcp', label: 'TCP' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadPools}
          refreshing={loading}
          onExport={handleExportCsv}
        />
      </div>

      {/* 1:1 Pure XConsole Server Groups Table */}
      <Table<UpstreamPoolItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        rowSelection={{
          selectedRowKeys,
          onChange: (keys) => setSelectedRowKeys(keys)
        }}
        dataSource={pagedPools}
        columns={[
          {
            title: '服务器组ID/名称',
            render: (_, r) => {
              const cl = clusterMap[r.cluster_id]
              return (
                <div>
                  <button
                    type="button"
                    className="xc-link mono-num"
                    onClick={() => setDrawerPoolId(r.id)}
                  >
                    {formatPoolCode(cl?.engine || 'haproxy', r.id)}
                  </button>
                  <div className="xc-cell-sub">{r.name}</div>
                </div>
              )
            }
          },
          {
            title: '关联的实例',
            render: (_, r) => {
              const cl = clusterMap[r.cluster_id]
              if (!cl) return <span>-</span>
              const vipText = cl.vip_address || cl.nodes[0]?.address || ''
              return (
                <div>
                  <Link to={`/load-balancers/${cl.id}?tab=pools`} className="xc-link mono-num">
                    {formatClusterCode(cl.engine, cl.id)}
                  </Link>
                  <div className="xc-cell-sub">
                    {cl.name}
                    {vipText ? ` (${vipText})` : ''}
                  </div>
                </div>
              )
            }
          },
          {
            title: '后端协议',
            render: (_, r) => <span>{r.protocol.toUpperCase()}</span>
          },
          {
            title: '调度算法',
            render: (_, r) => <span>{ALGO_LABELS[r.balance_algo] || r.balance_algo}</span>
          },
          {
            title: '健康检查',
            render: (_, r) => {
              if (r.health_check_type === 'none') {
                return <span style={{ color: 'var(--pc-text-muted)' }}>关闭</span>
              }
              if (r.health_check_type === 'http') {
                return <span className="mono-num">HTTP ({r.health_check_uri || '/'})</span>
              }
              return <span>TCP 端口探测</span>
            }
          },
          {
            title: '状态',
            render: (_, r) => {
              const h = getPoolHealthStats(r)
              if (h.total === 0 || h.healthy === h.total) {
                return <XConsoleStatus kind="ok" text="可用" />
              }
              if (h.healthy > 0) {
                return <XConsoleStatus kind="warn" text={`部分可用 (${h.healthy}/${h.total})`} />
              }
              return <XConsoleStatus kind="err" text={`异常 (0/${h.total})`} />
            }
          },
          {
            title: '后端服务器数量',
            render: (_, r) => (
              <button
                type="button"
                className="xc-link mono-num"
                onClick={() => setDrawerPoolId(r.id)}
              >
                {r.servers.length}
              </button>
            )
          },
          {
            title: '操作',
            render: (_, r) => (
              <div className="xc-actions">
                <button
                  type="button"
                  className="xc-link"
                  onClick={() => setDrawerPoolId(r.id)}
                >
                  编辑后端服务器
                </button>
                {canManagePool && (
                  <>
                    <i className="xc-sep">|</i>
                    <button
                      type="button"
                      className="xc-link"
                      onClick={() => openEditPool(r)}
                    >
                      编辑服务器组
                    </button>
                    <i className="xc-sep">|</i>
                    <Popconfirm
                      title="确认删除该服务器组？"
                      onConfirm={() => handleDeletePool(r.id)}
                    >
                      <button type="button" className="xc-link">
                        删除
                      </button>
                    </Popconfirm>
                  </>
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
            {canManagePool && (
              <Popconfirm
                title={`确认删除选中的 ${selectedRowKeys.length} 个服务器组？`}
                disabled={selectedRowKeys.length === 0}
                onConfirm={handleBatchDelete}
              >
                <Button
                  size="small"
                  disabled={selectedRowKeys.length === 0}
                  loading={batchDeleting}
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

      {/* Edit Backend Servers Drawer (1:1 Approved XConsole Drawer) */}
      <Drawer
        title="编辑后端服务器"
        width={780}
        open={activePool !== null}
        onClose={() => setDrawerPoolId(null)}
        footer={
          <Button onClick={() => setDrawerPoolId(null)}>关闭</Button>
        }
      >
        {activePool && (
          <BackendDispatchPanel
            pool={activePool}
            engine={activePoolCluster?.engine || 'haproxy'}
            clusterNodesText={
              activePoolCluster
                ? activePoolCluster.nodes.map((n) => n.address).join(' / ')
                : undefined
            }
            canControl={canControlTraffic}
            canManageMember={canManageMember}
            onControl={runRuntime}
            onRefresh={loadPools}
          />
        )}
      </Drawer>

      {/* Create / Edit Server Group Drawer */}
      <Drawer
        title={editingPool ? `编辑服务器组：${editingPool.name}` : '创建服务器组'}
        width={520}
        open={poolFormOpen}
        onClose={() => setPoolFormOpen(false)}
        footer={
          <>
            <Button type="primary" loading={poolSaving} onClick={() => poolForm.submit()}>
              {editingPool ? '保存并生效' : '确定创建'}
            </Button>
            <Button onClick={() => setPoolFormOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={poolForm} layout="vertical" onFinish={handleSavePool}>
          <Form.Item label="所属实例" name="cluster_id" rules={[{ required: true }]}>
            <Select
              disabled={Boolean(editingPool)}
              options={clusters.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.engine.toUpperCase()}${c.vip_address ? ` · ${c.vip_address}` : ''})`
              }))}
            />
          </Form.Item>

          <Form.Item
            label="服务器组名称"
            name="name"
            dependencies={['cluster_id']}
            rules={[
              { required: true, message: '请填写服务器组名称' },
              {
                validator: async (_, val) => {
                  const clean = String(val || '').trim().toLowerCase()
                  const cid = poolForm.getFieldValue('cluster_id')
                  if (!clean || !cid) return
                  const dup = pools.find(
                    (p) =>
                      p.cluster_id === cid &&
                      p.id !== editingPool?.id &&
                      p.name.trim().toLowerCase() === clean
                  )
                  if (dup) throw new Error(`当前实例已存在同名服务器组「${dup.name}」`)
                }
              }
            ]}
          >
            <Input className="mono-num" />
          </Form.Item>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="后端协议" name="protocol" rules={[{ required: true }]}>
              <Select
                onChange={(nextProto) => {
                  if (nextProto === 'tcp') {
                    const patch: Record<string, any> = {}
                    if (poolForm.getFieldValue('health_check_type') === 'http') {
                      patch.health_check_type = 'tcp'
                    }
                    if (poolForm.getFieldValue('balance_algo') === 'uri') {
                      patch.balance_algo = 'roundrobin'
                    }
                    if (Object.keys(patch).length > 0) {
                      poolForm.setFieldsValue(patch)
                    }
                  }
                }}
                options={[
                  { value: 'http', label: 'HTTP' },
                  { value: 'tcp', label: 'TCP' }
                ]}
              />
            </Form.Item>
            <Form.Item label="调度算法" name="balance_algo" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'roundrobin', label: '加权轮询 (roundrobin)' },
                  { value: 'leastconn', label: '最少连接 (leastconn)' },
                  { value: 'source', label: '源 IP 哈希 (source)' },
                  ...(watchPoolProto !== 'tcp'
                    ? [{ value: 'uri', label: 'URI 哈希 (uri)' }]
                    : [])
                ]}
              />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="健康检查方式" name="health_check_type">
              <Select
                options={[
                  ...(watchPoolProto !== 'tcp' ? [{ value: 'http', label: 'HTTP 探测' }] : []),
                  { value: 'tcp', label: 'TCP 端口探测' },
                  { value: 'none', label: '关闭健康检查' }
                ]}
              />
            </Form.Item>
            <Form.Item label="探测间隔 (毫秒)" name="health_check_interval">
              <InputNumber min={500} max={60000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          {watchHcType === 'http' && watchPoolProto !== 'tcp' && (
            <Form.Item label="HTTP 健康检查路径" name="health_check_uri">
              <Input className="mono-num" />
            </Form.Item>
          )}

          <div className="grid grid-cols-3 gap-x-3">
            <Form.Item label="不健康阈值 (次)" name="health_check_fall">
              <InputNumber min={1} max={20} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="健康阈值 (次)" name="health_check_rise">
              <InputNumber min={1} max={20} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="长连接池容量" name="keepalive_conns">
              <InputNumber min={0} max={10000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </Form>
      </Drawer>
    </div>
  )
}
