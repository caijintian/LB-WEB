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
  Table
} from 'antd'
import { api } from '../../api/client'
import { BackendDispatchPanel } from '../../components/skyline/BackendDispatchPanel'
import { getPoolHealthStats } from '../../components/skyline/CloudBadges'
import {
  XConsoleFootbar,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  formatPoolCode
} from '../../components/xconsole/XConsoleWidgets'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

interface PoolsTabProps {
  clusterId: number
  engine?: 'haproxy' | 'nginx'
  clusterNodesText?: string
  canManagePool: boolean
  canManageMember: boolean
  canControlTraffic: boolean
  canManageNode: boolean
  hasNodes?: boolean
  syncTick?: number
  onSyncRemote?: () => Promise<void>
  syncingRemote?: boolean
  onChanged?: () => Promise<void>
}

const ALGO_LABELS: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

export const PoolsTab: React.FC<PoolsTabProps> = ({
  clusterId,
  engine = 'haproxy',
  clusterNodesText,
  canManagePool,
  canManageMember,
  canControlTraffic,
  canManageNode,
  hasNodes,
  syncTick,
  onSyncRemote,
  syncingRemote,
  onChanged
}) => {
  const { message } = AntdApp.useApp()
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [loading, setLoading] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [drawerPoolId, setDrawerPoolId] = useState<number | null>(null)

  const [poolDrawerOpen, setPoolDrawerOpen] = useState(false)
  const [editingPool, setEditingPool] = useState<UpstreamPoolItem | null>(null)
  const [poolSaving, setPoolSaving] = useState(false)
  const [poolForm] = Form.useForm()
  const hcType = Form.useWatch('health_check_type', poolForm) || 'http'
  const watchProto = Form.useWatch('protocol', poolForm) || 'http'

  const loadPools = async () => {
    setLoading(true)
    try {
      const res = await api.get<UpstreamPoolItem[]>('/routing/pools', {
        params: { cluster_id: clusterId }
      })
      setPools(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadPools()
  }, [clusterId, syncTick])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return pools
    return pools.filter(
      (p) =>
        p.name.toLowerCase().includes(kw) ||
        formatPoolCode(engine, p.id).toLowerCase().includes(kw) ||
        p.servers.some((s) => `${s.name} ${s.address}:${s.port}`.toLowerCase().includes(kw))
    )
  }, [pools, keyword, engine])

  const paged = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  const activePool = pools.find((p) => p.id === drawerPoolId) || null

  const openCreatePool = () => {
    setEditingPool(null)
    poolForm.resetFields()
    poolForm.setFieldsValue({
      protocol: 'http',
      balance_algo: 'roundrobin',
      health_check_type: 'http',
      health_check_uri: '/healthz',
      health_check_interval: 3000,
      health_check_fall: 3,
      health_check_rise: 2,
      keepalive_conns: 64
    })
    setPoolDrawerOpen(true)
  }

  const notifyApply = (fallbackOk: string, applyResult?: any) => {
    if (applyResult && applyResult.applied === false && applyResult.status !== 'no_nodes') {
      message.warning(applyResult.message || '配置已保存，但底层节点同步失败')
    } else {
      message.success(applyResult?.message || fallbackOk)
    }
  }

  const openEditPool = (pool: UpstreamPoolItem) => {
    setEditingPool(pool)
    poolForm.resetFields()
    poolForm.setFieldsValue({
      name: pool.name,
      protocol: pool.protocol,
      balance_algo:
        pool.protocol === 'tcp' && pool.balance_algo === 'uri' ? 'roundrobin' : pool.balance_algo,
      health_check_type:
        pool.protocol === 'tcp' && pool.health_check_type === 'http'
          ? 'tcp'
          : pool.health_check_type,
      health_check_uri: pool.health_check_uri,
      health_check_interval: pool.health_check_interval,
      health_check_fall: pool.health_check_fall,
      health_check_rise: pool.health_check_rise,
      keepalive_conns: pool.keepalive_conns
    })
    setPoolDrawerOpen(true)
  }

  const handleSavePool = async (values: any) => {
    setPoolSaving(true)
    try {
      if (editingPool) {
        const res = await api.put(`/routing/pools/${editingPool.id}`, values)
        notifyApply('服务器组已更新并生效', res.data?.apply_result)
      } else {
        const res = await api.post<UpstreamPoolItem & { apply_result?: any }>('/routing/pools', {
          ...values,
          cluster_id: clusterId
        })
        notifyApply('服务器组已创建并生效', res.data?.apply_result)
        setDrawerPoolId(res.data.id)
      }
      setPoolDrawerOpen(false)
      await loadPools()
      await onChanged?.()
    } finally {
      setPoolSaving(false)
    }
  }

  const handleDeletePool = async (poolId: number) => {
    const res = await api.delete(`/routing/pools/${poolId}`)
    notifyApply('服务器组已删除并生效', res.data?.apply_result)
    await loadPools()
    await onChanged?.()
  }

  const handleRuntimeControl = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => {
    const res = await api.post(`/routing/servers/${srv.id}/runtime`, {
      ...patch,
      apply_live: true
    })
    notifyApply('后端配置已实时同步落盘并生效', res.data?.apply_result)
    await loadPools()
    await onChanged?.()
  }

  return (
    <div>
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canManagePool && (
            <Button type="primary" onClick={openCreatePool}>
              创建服务器组
            </Button>
          )}
          <XConsoleSearchGroup
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadPools}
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

      <Table<UpstreamPoolItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={paged}
        columns={[
          {
            title: '服务器组ID/名称',
            render: (_, r) => (
              <div>
                <button
                  type="button"
                  className="xc-link mono-num"
                  onClick={() => setDrawerPoolId(r.id)}
                >
                  {formatPoolCode(engine, r.id)}
                </button>
                <div className="xc-cell-sub">{r.name}</div>
              </div>
            )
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
            render: (_, r) =>
              r.health_check_type === 'none' ? (
                <span style={{ color: 'var(--pc-text-muted)' }}>关闭</span>
              ) : r.health_check_type === 'http' ? (
                <span className="mono-num">HTTP ({r.health_check_uri || '/'})</span>
              ) : (
                <span>TCP 端口探测</span>
              )
          },
          {
            title: '状态',
            render: (_, r) => {
              const h = getPoolHealthStats(r)
              const ok = h.total === 0 || h.healthy === h.total
              return (
                <XConsoleStatus
                  kind={ok ? 'ok' : h.healthy > 0 ? 'warn' : 'err'}
                  text={ok ? '可用' : `异常 (${h.healthy}/${h.total})`}
                />
              )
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

      <XConsoleFootbar
        total={filtered.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />

      <Drawer
        title="编辑后端服务器"
        width={780}
        open={activePool !== null}
        onClose={() => setDrawerPoolId(null)}
        footer={<Button onClick={() => setDrawerPoolId(null)}>关闭</Button>}
      >
        {activePool && (
          <BackendDispatchPanel
            pool={activePool}
            engine={engine}
            clusterNodesText={clusterNodesText}
            canControl={canControlTraffic}
            canManageMember={canManageMember}
            onControl={handleRuntimeControl}
            onRefresh={async () => {
              await loadPools()
              await onChanged?.()
            }}
          />
        )}
      </Drawer>

      <Drawer
        title={editingPool ? `编辑服务器组：${editingPool.name}` : '创建服务器组'}
        width={520}
        open={poolDrawerOpen}
        onClose={() => setPoolDrawerOpen(false)}
        footer={
          <>
            <Button type="primary" loading={poolSaving} onClick={() => poolForm.submit()}>
              {editingPool ? '保存并生效' : '确定创建'}
            </Button>
            <Button onClick={() => setPoolDrawerOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={poolForm} layout="vertical" onFinish={handleSavePool}>
          <Form.Item
            label="服务器组名称"
            name="name"
            rules={[
              { required: true, message: '请填写服务器组名称' },
              {
                validator: async (_, val) => {
                  const clean = String(val || '').trim().toLowerCase()
                  if (!clean) return
                  const dup = pools.find(
                    (p) => p.id !== editingPool?.id && p.name.trim().toLowerCase() === clean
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
                  ...(watchProto !== 'tcp' ? [{ value: 'uri', label: 'URI 哈希 (uri)' }] : [])
                ]}
              />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="健康检查方式" name="health_check_type">
              <Select
                options={[
                  ...(watchProto !== 'tcp' ? [{ value: 'http', label: 'HTTP 探测' }] : []),
                  { value: 'tcp', label: 'TCP 端口探测' },
                  { value: 'none', label: '关闭健康检查' }
                ]}
              />
            </Form.Item>
            <Form.Item label="探测间隔 (毫秒)" name="health_check_interval">
              <InputNumber min={500} max={60000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          {hcType === 'http' && watchProto !== 'tcp' && (
            <Form.Item label="HTTP 健康检查路径" name="health_check_uri">
              <Input className="mono-num" />
            </Form.Item>
          )}

          <div className="grid grid-cols-3 gap-x-3">
            <Form.Item label="不健康阈值" name="health_check_fall">
              <InputNumber min={1} max={20} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="健康阈值" name="health_check_rise">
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
