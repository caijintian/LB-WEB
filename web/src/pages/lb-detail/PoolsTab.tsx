import React, { useEffect, useState } from 'react'
import { CloudDownloadOutlined, PlusOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Table
} from 'antd'
import { api } from '../../api/client'
import { ProtocolTag, SoftTag, getPoolHealthStats } from '../../components/skyline/CloudBadges'
import { SkylineTableToolbar } from '../../components/skyline/SkylineTableToolbar'
import { BackendHealthBadge, WeightStepper } from '../../components/skyline/WeightStepper'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

interface PoolsTabProps {
  clusterId: number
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
  const [selectedPoolId, setSelectedPoolId] = useState<number | null>(null)

  const [poolDrawerOpen, setPoolDrawerOpen] = useState(false)
  const [editingPool, setEditingPool] = useState<UpstreamPoolItem | null>(null)
  const [poolForm] = Form.useForm()
  const hcType = Form.useWatch('health_check_type', poolForm) || 'http'

  const [serverDrawerOpen, setServerDrawerOpen] = useState(false)
  const [serverForm] = Form.useForm()

  const loadPools = async () => {
    setLoading(true)
    try {
      const res = await api.get<UpstreamPoolItem[]>('/routing/pools', {
        params: { cluster_id: clusterId }
      })
      setPools(res.data)
      setSelectedPoolId((prev) => {
        if (prev && res.data.some((p) => p.id === prev)) return prev
        return res.data[0]?.id ?? null
      })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadPools()
  }, [clusterId, syncTick])

  const selectedPool = pools.find((p) => p.id === selectedPoolId) || null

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

  const openEditPool = (pool: UpstreamPoolItem) => {
    setEditingPool(pool)
    poolForm.setFieldsValue({
      name: pool.name,
      protocol: pool.protocol,
      balance_algo: pool.balance_algo,
      health_check_type: pool.health_check_type,
      health_check_uri: pool.health_check_uri,
      health_check_interval: pool.health_check_interval,
      health_check_fall: pool.health_check_fall,
      health_check_rise: pool.health_check_rise,
      keepalive_conns: pool.keepalive_conns
    })
    setPoolDrawerOpen(true)
  }

  const notifyApplyResult = (fallbackOk: string, applyRes?: any) => {
    if (!applyRes) {
      message.success(fallbackOk)
      return
    }
    if (applyRes.applied) {
      message.success(applyRes.message || fallbackOk)
    } else if (applyRes.status === 'failed') {
      message.error(applyRes.message || '节点热加载失败')
    } else {
      message.info(applyRes.message || fallbackOk)
    }
  }

  const handleSavePool = async (values: any) => {
    if (editingPool) {
      const res = await api.put(`/routing/pools/${editingPool.id}`, values)
      notifyApplyResult('后端服务器组已更新并热加载生效', res.data?.apply_result)
    } else {
      const res = await api.post<UpstreamPoolItem>('/routing/pools', {
        ...values,
        cluster_id: clusterId
      })
      setSelectedPoolId(res.data.id)
      message.success('后端服务器组已创建')
    }
    setPoolDrawerOpen(false)
    await loadPools()
    if (onChanged) await onChanged()
  }

  const handleDeletePool = async (poolId: number) => {
    const res = await api.delete(`/routing/pools/${poolId}`)
    notifyApplyResult('后端服务器组已删除并热加载生效', res.data?.apply_result)
    await loadPools()
    if (onChanged) await onChanged()
  }

  const handleAddServer = async (values: any) => {
    if (!selectedPool) return
    const res = await api.post('/routing/servers', { ...values, pool_id: selectedPool.id })
    notifyApplyResult('后端成员已添加并热加载生效', res.data?.apply_result)
    setServerDrawerOpen(false)
    serverForm.resetFields()
    await loadPools()
    if (onChanged) await onChanged()
  }

  const handleRuntimeControl = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${srv.id}/runtime`, {
      ...patch,
      apply_live: true
    })
    if (patch.weight !== undefined) {
      message.success(`成员 ${srv.name} 权重已调整为 ${patch.weight}`)
    } else if (patch.state === 'drain') {
      message.success(`成员 ${srv.name} 已进入平滑排空模式`)
    } else if (patch.state === 'maint') {
      message.success(`成员 ${srv.name} 已摘流维护`)
    } else if (patch.state === 'ready') {
      message.success(`成员 ${srv.name} 已恢复上线`)
    }
    await loadPools()
  }

  const handleDeleteServer = async (id: number) => {
    const res = await api.delete(`/routing/servers/${id}`)
    notifyApplyResult('后端成员已移除并热加载生效', res.data?.apply_result)
    await loadPools()
    if (onChanged) await onChanged()
  }

  const showActionCol = canControlTraffic || canManageMember

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left Pool List */}
        <div
          className="overflow-hidden rounded-[4px] border lg:col-span-3"
          style={{ borderColor: 'var(--pc-border)', background: 'var(--pc-surface)' }}
        >
          <div
            className="flex items-center justify-between gap-2 px-3.5 py-2.5"
            style={{
              borderBottom: '1px solid var(--pc-border)',
              background: 'var(--pc-surface-subtle)'
            }}
          >
            <span className="whitespace-nowrap text-[12.5px] font-semibold pc-text">
              服务器组 ({pools.length})
            </span>
            {canManagePool && (
              <Button type="primary" size="small" icon={<PlusOutlined />} onClick={openCreatePool}>
                新建组
              </Button>
            )}
          </div>

          {loading && pools.length === 0 ? (
            <div className="flex justify-center py-10">
              <Spin size="small" />
            </div>
          ) : pools.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-10">
              <Empty description="暂无后端服务器组" />
              {canManageNode && hasNodes && onSyncRemote && (
                <Button
                  size="small"
                  className="sky-btn-outline"
                  icon={<CloudDownloadOutlined />}
                  loading={syncingRemote}
                  onClick={onSyncRemote}
                >
                  同步存量配置
                </Button>
              )}
            </div>
          ) : (
            <div>
              {pools.map((p) => {
                const isActive = p.id === selectedPoolId
                const h = getPoolHealthStats(p)
                const dotCls =
                  h.total === 0
                    ? 'alb-dot-gray'
                    : h.healthy === h.total
                    ? 'alb-dot-green'
                    : h.healthy > 0
                    ? 'alb-dot-amber'
                    : 'alb-dot-red'
                return (
                  <div
                    key={p.id}
                    onClick={() => setSelectedPoolId(p.id)}
                    className="cursor-pointer px-3.5 py-3 transition-colors"
                    style={{
                      borderBottom: '1px solid var(--pc-border-subtle)',
                      borderLeft: isActive ? '3px solid var(--pc-brand)' : '3px solid transparent',
                      background: isActive ? 'var(--pc-brand-soft)' : 'transparent'
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold pc-text">{p.name}</span>
                      <ProtocolTag protocol={p.protocol} />
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[11.5px] pc-text-muted">
                      <span>{ALGO_LABELS[p.balance_algo] || p.balance_algo}</span>
                      <span className="mono-num inline-flex items-center gap-1">
                        <span className={`alb-dot ${dotCls}`} />
                        {h.healthy}/{h.total}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Right Selected Pool Details & Members */}
        <div
          className="overflow-hidden rounded-[4px] border lg:col-span-9"
          style={{ borderColor: 'var(--pc-border)', background: 'var(--pc-surface)' }}
        >
          {!selectedPool ? (
            <div className="py-16">
              <Empty description="请选择服务器组" />
            </div>
          ) : (
            <>
              <div
                className="px-4 py-3.5"
                style={{
                  borderBottom: '1px solid var(--pc-border)',
                  background: 'var(--pc-surface)'
                }}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <Space size={8}>
                    <span className="mono-num text-[14.5px] font-bold pc-text">
                      {selectedPool.name}
                    </span>
                    <ProtocolTag protocol={selectedPool.protocol} />
                  </Space>
                  {canManagePool && (
                    <Space size={10}>
                      <Button
                        size="small"
                        className="sky-btn-outline"
                        onClick={() => openEditPool(selectedPool)}
                      >
                        编辑策略
                      </Button>
                      <Popconfirm
                        title={`确认删除后端组 ${selectedPool.name}？`}
                        onConfirm={() => handleDeletePool(selectedPool.id)}
                      >
                        <Button type="link" size="small" danger style={{ padding: 0 }}>
                          删除
                        </Button>
                      </Popconfirm>
                    </Space>
                  )}
                </div>

                <div
                  className="flex flex-wrap items-center gap-x-6 gap-y-1.5 rounded-[3px] border px-3 py-2 text-[12.5px]"
                  style={{
                    borderColor: 'var(--pc-border)',
                    background: 'var(--pc-surface-subtle)'
                  }}
                >
                  <div>
                    <span className="pc-text-muted">调度算法：</span>
                    <span className="font-medium pc-text">
                      {ALGO_LABELS[selectedPool.balance_algo] || selectedPool.balance_algo}
                    </span>
                  </div>
                  <div>
                    <span className="pc-text-muted">健康检查：</span>
                    <span className="mono-num font-medium pc-text">
                      {selectedPool.health_check_type.toUpperCase()}
                      {selectedPool.health_check_type === 'http'
                        ? ` ${selectedPool.health_check_uri}`
                        : ''}
                    </span>
                  </div>
                  <div>
                    <span className="pc-text-muted">探活策略：</span>
                    <span className="pc-text">
                      间隔{' '}
                      <span className="mono-num font-medium">
                        {selectedPool.health_check_interval}ms
                      </span>
                      ，失败{' '}
                      <span className="mono-num font-medium">{selectedPool.health_check_fall}</span>{' '}
                      次摘除，成功{' '}
                      <span className="mono-num font-medium">{selectedPool.health_check_rise}</span>{' '}
                      次恢复
                    </span>
                  </div>
                </div>
              </div>

              <SkylineTableToolbar
                leftActions={
                  canManageMember && (
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        serverForm.resetFields()
                        serverForm.setFieldsValue({
                          port: 8080,
                          weight: 100,
                          maxconn: 2048,
                          state: 'ready',
                          is_backup: false,
                          check_enabled: true
                        })
                        setServerDrawerOpen(true)
                      }}
                    >
                      添加后端服务器
                    </Button>
                  )
                }
                onRefresh={loadPools}
                refreshing={loading}
              />

              <Table<BackendServerItem>
                rowKey="id"
                pagination={false}
                dataSource={selectedPool.servers}
                columns={[
                  {
                    title: '后端服务器',
                    dataIndex: 'name',
                    ellipsis: true,
                    render: (v: string, r) => (
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="truncate font-semibold pc-text">{v}</span>
                        {r.is_backup && <SoftTag tone="amber">热备</SoftTag>}
                      </div>
                    )
                  },
                  {
                    title: '业务地址',
                    width: 156,
                    render: (_, r) => (
                      <span className="mono-num whitespace-nowrap text-[12.5px] pc-text-sec">
                        {r.address}:{r.port}
                      </span>
                    )
                  },
                  {
                    title: '权重',
                    width: 104,
                    render: (_, r) =>
                      canControlTraffic ? (
                        <WeightStepper
                          value={r.weight}
                          onCommit={(next) => handleRuntimeControl(r, { weight: next })}
                        />
                      ) : (
                        <span className="mono-num">{r.weight}</span>
                      )
                  },
                  {
                    title: '健康状态',
                    width: 104,
                    render: (_, r) => <BackendHealthBadge server={r} />
                  },
                  {
                    title: '会话 / 耗时',
                    width: 96,
                    render: (_, r) => (
                      <span className="mono-num whitespace-nowrap text-[12px] pc-text-muted">
                        {r.active_sessions} / {r.check_duration_ms}ms
                      </span>
                    )
                  },
                  ...(showActionCol
                    ? [
                        {
                          title: '实时调控',
                          width: 176,
                          align: 'right' as const,
                          render: (_: any, r: BackendServerItem) => (
                            <div className="whitespace-nowrap">
                              {canControlTraffic && (
                                <>
                                  {r.state !== 'ready' && (
                                    <>
                                      <Button
                                        type="link"
                                        size="small"
                                        style={{ padding: 0 }}
                                        onClick={() => handleRuntimeControl(r, { state: 'ready' })}
                                      >
                                        上线
                                      </Button>
                                      <span className="ali-sep">|</span>
                                    </>
                                  )}
                                  <Popconfirm
                                    title="排空模式将停止分配新连接，待存量连接自然结束，确认？"
                                    onConfirm={() => handleRuntimeControl(r, { state: 'drain' })}
                                  >
                                    <Button
                                      type="link"
                                      size="small"
                                      disabled={r.state === 'drain'}
                                      style={{ padding: 0 }}
                                    >
                                      排空
                                    </Button>
                                  </Popconfirm>
                                  <span className="ali-sep">|</span>
                                  <Popconfirm
                                    title="维护摘流将立即切走该成员全部流量，确认？"
                                    onConfirm={() => handleRuntimeControl(r, { state: 'maint' })}
                                  >
                                    <Button
                                      type="link"
                                      size="small"
                                      danger
                                      disabled={r.state === 'maint'}
                                      style={{ padding: 0 }}
                                    >
                                      摘流
                                    </Button>
                                  </Popconfirm>
                                </>
                              )}
                              {canControlTraffic && canManageMember && <span className="ali-sep">|</span>}
                              {canManageMember && (
                                <Popconfirm
                                  title="确认移除该后端成员？"
                                  onConfirm={() => handleDeleteServer(r.id)}
                                >
                                  <Button type="link" size="small" danger style={{ padding: 0 }}>
                                    移除
                                  </Button>
                                </Popconfirm>
                              )}
                            </div>
                          )
                        }
                      ]
                    : [])
                ]}
              />
            </>
          )}
        </div>
      </div>

      {/* Pool Create/Edit Drawer (No Raw Directives, Clean Bottom Footer) */}
      <Drawer
        title={editingPool ? `编辑后端服务器组：${editingPool.name}` : '新建后端服务器组'}
        width={500}
        open={poolDrawerOpen}
        onClose={() => setPoolDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setPoolDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => poolForm.submit()}>
              保存并热加载
            </Button>
          </Space>
        }
      >
        <Form form={poolForm} layout="vertical" onFinish={handleSavePool}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="服务器组名称" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="转发协议" name="protocol" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'http', label: 'HTTP' },
                  { value: 'tcp', label: 'TCP' }
                ]}
              />
            </Form.Item>
            <Form.Item label="调度算法" name="balance_algo" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'roundrobin', label: '加权轮询' },
                  { value: 'leastconn', label: '最少连接' },
                  { value: 'source', label: '源 IP 哈希' },
                  { value: 'uri', label: 'URI 哈希' }
                ]}
              />
            </Form.Item>
            <Form.Item label="健康检查方式" name="health_check_type" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'http', label: 'HTTP 探测' },
                  { value: 'tcp', label: 'TCP 端口探测' },
                  { value: 'none', label: '关闭探活' }
                ]}
              />
            </Form.Item>
          </div>

          {hcType === 'http' && (
            <Form.Item label="HTTP 健康检查路径" name="health_check_uri">
              <Input className="mono-num" />
            </Form.Item>
          )}

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="检查间隔 (ms)" name="health_check_interval">
              <InputNumber min={500} max={60000} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="长连接池上限" name="keepalive_conns">
              <InputNumber min={0} max={4096} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="失败摘除阈值" name="health_check_fall">
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="恢复上线阈值" name="health_check_rise">
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </Form>
      </Drawer>

      {/* Add Server Drawer */}
      <Drawer
        title={selectedPool ? `添加后端成员至：${selectedPool.name}` : '添加后端成员'}
        width={460}
        open={serverDrawerOpen}
        onClose={() => setServerDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setServerDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => serverForm.submit()}>
              确认添加
            </Button>
          </Space>
        }
      >
        <Form form={serverForm} layout="vertical" onFinish={handleAddServer}>
          <Form.Item label="成员名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="服务器 IP" name="address" rules={[{ required: true }]}>
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="业务端口" name="port" rules={[{ required: true }]}>
              <InputNumber min={1} max={65535} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="初始权重 (0-256)" name="weight">
              <InputNumber min={0} max={256} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item label="最大并发连接" name="maxconn">
              <InputNumber min={0} max={200000} style={{ width: '100%' }} />
            </Form.Item>
          </div>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="设为热备节点" name="is_backup" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
            <Form.Item label="开启健康检查" name="check_enabled" valuePropName="checked">
              <Switch size="small" />
            </Form.Item>
          </div>
        </Form>
      </Drawer>
    </div>
  )
}
