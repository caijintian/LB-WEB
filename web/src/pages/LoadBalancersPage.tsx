import React, { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  CloudDownloadOutlined,
  DownOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SearchOutlined
} from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Spin
} from 'antd'
import type { MenuProps } from 'antd'
import { api } from '../api/client'
import { SoftTag } from '../components/skyline/CloudBadges'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { InstanceMetricBrief, LBClusterItem, PortMetricsResponse } from '../types'

export const LoadBalancersPage: React.FC = () => {
  const { message, modal } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { hasPerm } = useAuth()
  const canCreateLB = hasPerm('lb:create')
  const canDeleteLB = hasPerm('lb:delete')
  const canManageNode = hasPerm('node:manage')

  const {
    allClusters,
    clusters,
    groups,
    groupFilter,
    setGroupFilter,
    loading,
    refreshClusters
  } = useCluster()

  const [engineTab, setEngineTab] = useState<'all' | 'haproxy' | 'nginx'>('all')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [probingId, setProbingId] = useState<number | null>(null)
  const [batchProbing, setBatchProbing] = useState(false)
  const [instMetrics, setInstMetrics] = useState<Record<string, InstanceMetricBrief>>({})

  const [createOpen, setCreateOpen] = useState(false)
  const [createForm] = Form.useForm()
  const [creating, setCreating] = useState(false)

  const [editCluster, setEditCluster] = useState<LBClusterItem | null>(null)
  const [editForm] = Form.useForm()

  const loadInstanceMetrics = async () => {
    try {
      const res = await api.get<PortMetricsResponse>('/metrics/ports', { params: { range: '1h' } })
      setInstMetrics(res.data.instances || {})
    } catch {
      // ignore transient telemetry load errors
    }
  }

  useEffect(() => {
    loadInstanceMetrics()
  }, [allClusters.length])

  useEffect(() => {
    if (searchParams.get('create') === '1' && canCreateLB) {
      createForm.resetFields()
      setCreateOpen(true)
      setSearchParams({}, { replace: true })
    }
  }, [searchParams, canCreateLB, createForm, setSearchParams])

  const lbStats = useMemo(() => {
    const total = clusters.length
    const hapCount = clusters.filter((c) => c.engine === 'haproxy').length
    const ngxCount = clusters.filter((c) => c.engine === 'nginx').length
    const totalNodes = clusters.reduce((s, c) => s + c.node_count, 0)
    const onlineNodes = clusters.reduce((s, c) => s + c.online_node_count, 0)
    const totalListeners = clusters.reduce((s, c) => s + c.listener_count, 0)
    const totalPools = clusters.reduce((s, c) => s + c.pool_count, 0)
    const failoverCount = clusters.filter((c) => c.vip_failover_active).length
    let totalIn = 0
    let totalOut = 0
    let totalConns = 0
    clusters.forEach((c) => {
      const m = instMetrics[String(c.id)]
      if (m) {
        totalIn += m.in_mbps || 0
        totalOut += m.out_mbps || 0
        totalConns += m.active_conns || 0
      } else {
        totalConns += c.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
      }
    })
    return {
      total,
      hapCount,
      ngxCount,
      totalNodes,
      onlineNodes,
      totalListeners,
      totalPools,
      failoverCount,
      totalIn,
      totalOut,
      totalConns
    }
  }, [clusters, instMetrics])

  const filteredClusters = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase()
    return clusters.filter((cl) => {
      if (engineTab !== 'all' && cl.engine !== engineTab) return false
      if (!kw) return true
      return (
        cl.name.toLowerCase().includes(kw) ||
        (cl.vip_address || '').toLowerCase().includes(kw) ||
        (cl.environment || '').toLowerCase().includes(kw) ||
        (cl.detected_engine_version || '').toLowerCase().includes(kw) ||
        cl.engine.toLowerCase().includes(kw)
      )
    })
  }, [clusters, engineTab, searchKeyword])

  const handleRefreshAll = async () => {
    await Promise.all([refreshClusters(), loadInstanceMetrics()])
  }

  const handleProbe = async (id: number) => {
    setProbingId(id)
    try {
      await api.post(`/clusters/${id}/probe`)
      message.success('巡检完成')
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const handleBatchProbe = async () => {
    if (filteredClusters.length === 0) return
    setBatchProbing(true)
    try {
      await Promise.all(filteredClusters.map((c) => api.post(`/clusters/${c.id}/probe`)))
      message.success(`已完成 ${filteredClusters.length} 个实例巡检`)
      await handleRefreshAll()
    } finally {
      setBatchProbing(false)
    }
  }

  const handleDelete = (cl: LBClusterItem) => {
    modal.confirm({
      title: `确认删除实例 ${cl.name}？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.delete(`/clusters/${cl.id}`)
        message.success('实例已删除')
        await handleRefreshAll()
      }
    })
  }

  const handleCreateFinish = async () => {
    const values = await createForm.validateFields()
    setCreating(true)
    try {
      const res = await api.post<LBClusterItem>('/clusters', {
        ...values,
        environment: (values.environment || '').trim()
      })
      message.success('实例已创建')
      setCreateOpen(false)
      createForm.resetFields()
      await handleRefreshAll()
      navigate(`/load-balancers/${res.data.id}?tab=nodes`)
    } finally {
      setCreating(false)
    }
  }

  const handleEditFinish = async (values: any) => {
    if (!editCluster) return
    await api.put(`/clusters/${editCluster.id}`, {
      ...values,
      environment: (values.environment || '').trim()
    })
    message.success('已保存')
    setEditCluster(null)
    await handleRefreshAll()
  }

  const handleSyncRemote = async (cl: LBClusterItem) => {
    setProbingId(cl.id)
    try {
      const res = await api.post<{
        synced_from: string
        vip_address: string
        created_pools: number
        created_listeners: number
      }>(`/clusters/${cl.id}/sync-remote`)
      const d = res.data
      message.success(
        `同步完成：VIP ${d.vip_address || '-'}，新增 ${d.created_listeners} 监听 / ${d.created_pools} 后端组`
      )
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const buildMoreMenu = (cl: LBClusterItem): MenuProps['items'] => [
    {
      key: 'nodes',
      label: '节点管理',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=nodes`)
    },
    ...(canManageNode
      ? [
          {
            key: 'sync_remote',
            icon: <CloudDownloadOutlined />,
            label: '同步节点存量配置',
            onClick: () => handleSyncRemote(cl)
          },
          {
            key: 'probe',
            icon: <RadarChartOutlined />,
            label: probingId === cl.id ? '巡检中...' : '立即巡检',
            onClick: () => handleProbe(cl.id)
          }
        ]
      : []),
    ...(canCreateLB
      ? [
          {
            key: 'edit',
            label: '编辑实例',
            onClick: () => {
              setEditCluster(cl)
              editForm.setFieldsValue({
                name: cl.name,
                environment: cl.environment,
                description: cl.description
              })
            }
          }
        ]
      : []),
    {
      key: 'topology',
      label: '流量拓扑',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=topology`)
    },
    ...(canDeleteLB
      ? [
          { type: 'divider' as const },
          {
            key: 'delete',
            danger: true,
            label: '删除实例',
            onClick: () => handleDelete(cl)
          }
        ]
      : [])
  ]

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="pc-page-title">负载均衡实例</h1>
          {allClusters.length > 0 && (
            <span className="text-[12.5px] pc-text-muted">
              共 <strong className="mono-num pc-text">{lbStats.total}</strong> 实例 · 节点{' '}
              <strong className="mono-num pc-text-success">
                {lbStats.onlineNodes}/{lbStats.totalNodes}
              </strong>{' '}
              在线 · <strong className="mono-num pc-text">{lbStats.totalListeners}</strong> 监听 /{' '}
              <strong className="mono-num pc-text">{lbStats.totalPools}</strong> 后端组 · 吞吐{' '}
              <strong className="mono-num pc-text">
                {(lbStats.totalIn + lbStats.totalOut).toFixed(1)} Mbps
              </strong>{' '}
              (<span className="mono-num">{lbStats.totalConns}</span> 连接)
            </span>
          )}
        </div>
        <Space size={8}>
          {canManageNode && allClusters.length > 0 && (
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={batchProbing}
              onClick={handleBatchProbe}
            >
              全部巡检
            </Button>
          )}
          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                createForm.resetFields()
                setCreateOpen(true)
              }}
            >
              新建实例
            </Button>
          )}
        </Space>
      </div>

      {loading && allClusters.length === 0 ? (
        <div className="flex min-h-[240px] items-center justify-center">
          <Spin />
        </div>
      ) : allClusters.length === 0 ? (
        <div className="sky-panel flex flex-col items-center justify-center px-6 py-24 text-center">
          <div className="mb-4 text-[15px] font-semibold pc-text">暂无负载均衡实例</div>
          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                createForm.resetFields()
                setCreateOpen(true)
              }}
            >
              新建实例
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-3.5">
          {/* Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="alb-seg-group">
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'all' ? 'active' : ''}`}
                  onClick={() => setEngineTab('all')}
                >
                  全部 ({lbStats.total})
                </button>
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'haproxy' ? 'active' : ''}`}
                  onClick={() => setEngineTab('haproxy')}
                >
                  HAProxy ({lbStats.hapCount})
                </button>
                <button
                  type="button"
                  className={`alb-seg-btn ${engineTab === 'nginx' ? 'active' : ''}`}
                  onClick={() => setEngineTab('nginx')}
                >
                  Nginx ({lbStats.ngxCount})
                </button>
              </div>

              {groups.length > 0 && (
                <Select
                  size="middle"
                  style={{ minWidth: 128 }}
                  value={groupFilter}
                  onChange={(val) => setGroupFilter(val)}
                  options={[
                    { value: 'all', label: '全部分组' },
                    ...groups.map((g) => ({ value: g, label: g }))
                  ]}
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              <Input
                size="middle"
                style={{ width: 200 }}
                prefix={<SearchOutlined className="pc-text-muted" />}
                value={searchKeyword}
                onChange={(e) => setSearchKeyword(e.target.value)}
                allowClear
              />
              <Button
                size="middle"
                icon={<ReloadOutlined spin={loading} />}
                onClick={handleRefreshAll}
                title="刷新"
              />
            </div>
          </div>

          {/* Precision Cloud HA Cluster Cards */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {filteredClusters.map((cl) => {
              const m = instMetrics[String(cl.id)]
              const inM = m ? m.in_mbps : 0
              const outM = m ? m.out_mbps : 0
              const qps = m ? m.qps : 0
              const conns = m
                ? m.active_conns
                : cl.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
              const allOnline = cl.node_count > 0 && cl.online_node_count === cl.node_count

              return (
                <div key={cl.id} className="pc-cluster-card flex flex-col justify-between gap-4">
                  {/* Top Row: Name + Engine + VIP + Status */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to={`/load-balancers/${cl.id}?tab=listeners`}
                          className="text-[16px] font-bold pc-text hover:underline"
                        >
                          {cl.name}
                        </Link>
                        <SoftTag
                          tone={cl.engine === 'nginx' ? 'green' : 'blue'}
                          className="mono-num"
                        >
                          {cl.detected_engine_version ||
                            (cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                        </SoftTag>
                        {cl.environment && <SoftTag tone="slate">{cl.environment}</SoftTag>}
                        {cl.vip_failover_active && <SoftTag tone="amber">备机接管</SoftTag>}
                      </div>

                      <div className="mono-num mt-1.5 flex flex-wrap items-center gap-3 text-[12.5px] pc-text-muted">
                        {cl.keepalived_enabled && cl.vip_address ? (
                          <>
                            <span>
                              VIP{' '}
                              <strong className="pc-text">
                                {cl.vip_address}/{cl.vip_cidr}
                              </strong>
                            </span>
                            <span>VRID {cl.vrrp_router_id}</span>
                          </>
                        ) : cl.nodes.length > 0 ? (
                          <span>
                            入口 <strong className="pc-text">{cl.nodes[0].address}</strong>
                          </span>
                        ) : (
                          <span>待接入节点</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2.5">
                      <SkylineStatus
                        status={cl.node_count === 0 ? 'unknown' : allOnline ? 'online' : 'offline'}
                        text={
                          cl.node_count === 0
                            ? '待接入'
                            : `${cl.online_node_count}/${cl.node_count} 在线`
                        }
                      />
                    </div>
                  </div>

                  {/* Active / Standby Node Tiles */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {cl.nodes.length === 0 ? (
                      <div className="pc-node-tile sm:col-span-2">
                        <span className="text-[12.5px] pc-text-muted">暂无计算节点</span>
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: 0 }}
                          onClick={() => navigate(`/load-balancers/${cl.id}?tab=nodes`)}
                        >
                          接入节点
                        </Button>
                      </div>
                    ) : (
                      cl.nodes.map((node) => (
                        <div
                          key={node.id}
                          className={`pc-node-tile ${node.vip_holder ? 'is-vip' : ''}`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className={`alb-dot ${
                                  node.status === 'online' ? 'alb-dot-green' : 'alb-dot-red'
                                }`}
                              />
                              <span className="mono-num truncate text-[13px] font-semibold pc-text">
                                {node.name}
                              </span>
                              {cl.keepalived_enabled && cl.vip_address ? (
                                node.vip_holder ? (
                                  <SoftTag tone="blue">主节点</SoftTag>
                                ) : node.role === 'master' ? (
                                  <SoftTag tone="amber">未挂载</SoftTag>
                                ) : (
                                  <SoftTag tone="slate">备节点</SoftTag>
                                )
                              ) : (
                                <SoftTag tone="slate">独立节点</SoftTag>
                              )}
                            </div>
                            <div className="mono-num mt-1 text-[11.5px] pc-text-muted">
                              {node.name !== node.address
                                ? [node.address, node.engine_version].filter(Boolean).join(' · ')
                                : node.engine_version || '-'}
                            </div>
                          </div>

                          <div className="mono-num shrink-0 text-right">
                            <div className="text-[13px] font-semibold pc-text">
                              {node.active_conns || 0}
                            </div>
                            <div className="text-[11px] pc-text-muted">连接</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* Bottom Stats & Action Row */}
                  <div
                    className="flex flex-wrap items-center justify-between gap-2.5 pt-3"
                    style={{ borderTop: '1px solid var(--pc-border-subtle)' }}
                  >
                    <div className="mono-num flex flex-wrap items-center gap-3 text-[12px] pc-text-muted">
                      <Link
                        to={`/load-balancers/${cl.id}?tab=listeners`}
                        className="cloud-flow-node hover:underline"
                      >
                        {cl.listener_count} 监听
                      </Link>
                      <Link
                        to={`/load-balancers/${cl.id}?tab=pools`}
                        className="cloud-flow-node hover:underline"
                      >
                        {cl.pool_count} 后端组
                      </Link>
                      <span>
                        <span className="pc-text-success">{inM.toFixed(1)}M</span> /{' '}
                        <strong className="pc-text">{outM.toFixed(1)}M</strong>
                      </span>
                      <span>
                        {qps}/s · {conns}
                      </span>
                    </div>

                    <div className="whitespace-nowrap">
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0 }}
                        onClick={() => navigate(`/monitor?cluster_id=${cl.id}`)}
                      >
                        监控
                      </Button>
                      <span className="ali-sep">|</span>
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0 }}
                        onClick={() => navigate(`/load-balancers/${cl.id}?tab=listeners`)}
                      >
                        监听
                      </Button>
                      <span className="ali-sep">|</span>
                      <Button
                        type="link"
                        size="small"
                        style={{ padding: 0 }}
                        onClick={() => navigate(`/load-balancers/${cl.id}?tab=pools`)}
                      >
                        后端组
                      </Button>
                      <span className="ali-sep">|</span>
                      <Dropdown menu={{ items: buildMoreMenu(cl) }} trigger={['click']}>
                        <Button type="link" size="small" style={{ padding: 0 }}>
                          更多 <DownOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Dropdown>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Create Instance Modal */}
      <Modal
        title="新建负载均衡实例"
        width={460}
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={handleCreateFinish}
        confirmLoading={creating}
        okText="创建"
        cancelText="取消"
      >
        <Form
          form={createForm}
          layout="vertical"
          initialValues={{ engine: 'haproxy', environment: '' }}
          style={{ paddingTop: 8 }}
        >
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="实例名称"
              name="name"
              rules={[{ required: true, message: '请填写实例名称' }]}
            >
              <Input />
            </Form.Item>
            <Form.Item label="分组" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="引擎" name="engine" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'haproxy', label: 'HAProxy' },
                { value: 'nginx', label: 'Nginx' }
              ]}
            />
          </Form.Item>
          <Form.Item label="备注" name="description" style={{ marginBottom: 0 }}>
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      {/* Edit Instance Drawer */}
      <Drawer
        title={editCluster ? `编辑实例：${editCluster.name}` : '编辑实例'}
        width={440}
        open={editCluster !== null}
        onClose={() => setEditCluster(null)}
        footer={
          <Space>
            <Button onClick={() => setEditCluster(null)}>取消</Button>
            <Button type="primary" onClick={() => editForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={editForm} layout="vertical" onFinish={handleEditFinish}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="实例名称" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="分组" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="备注" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
