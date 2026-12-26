import React, { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { DownOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Empty,
  Space,
  Spin,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import { BackendDispatchPanel } from '../components/skyline/BackendDispatchPanel'
import { getPoolHealthStats } from '../components/skyline/CloudBadges'
import { TopologyGraph, type TopologyPayload } from '../components/skyline/TopologyGraph'
import {
  XConsolePageHeader,
  XConsoleStatus,
  XConsoleUtilityButtons,
  formatClusterCode,
  formatPoolCode
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { BackendServerItem, UpstreamPoolItem } from '../types'
import { formatLocalTime } from '../utils/formatters'
import { ListenersTab } from './lb-detail/ListenersTab'
import { NodesTab } from './lb-detail/NodesTab'
import { PoolsTab } from './lb-detail/PoolsTab'
import { ReleasesTab } from './lb-detail/ReleasesTab'

const ALGO_LABELS: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

export const LoadBalancerDetailPage: React.FC = () => {
  const { id } = useParams<{ id: string }>()
  const clusterId = Number(id)
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const { allClusters, refreshClusters, loading: clustersLoading } = useCluster()

  const cluster = allClusters.find((c) => c.id === clusterId) || null
  const activeTab = searchParams.get('tab') || 'info'

  const canManageNode = hasPerm('node:manage')
  const canWriteListener = hasPerm('listener:write')
  const canDeleteListener = hasPerm('listener:delete')
  const canManagePool = hasPerm('pool:manage')
  const canManageMember = hasPerm('pool:member')
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageCert = hasPerm('cert:manage')
  const canPublishRelease = hasPerm('lb:create')

  const [probing, setProbing] = useState(false)
  const [syncingRemote, setSyncingRemote] = useState(false)
  const [syncTick, setSyncTick] = useState(0)
  const [topo, setTopo] = useState<TopologyPayload | null>(null)
  const [topoLoading, setTopoLoading] = useState(false)

  // Quick pools preview for the "实例详情" tab
  const [quickPools, setQuickPools] = useState<UpstreamPoolItem[]>([])
  const [drawerPoolId, setDrawerPoolId] = useState<number | null>(null)

  useEffect(() => {
    setDrawerPoolId(null)
    setTopo(null)
  }, [clusterId])

  const loadQuickPools = useCallback(async () => {
    if (!clusterId) return
    try {
      const res = await api.get<UpstreamPoolItem[]>('/routing/pools', {
        params: { cluster_id: clusterId }
      })
      setQuickPools(res.data)
    } catch {
      // ignore
    }
  }, [clusterId])

  useEffect(() => {
    if (activeTab === 'info') {
      loadQuickPools()
    }
  }, [activeTab, loadQuickPools, syncTick])

  const loadTopology = useCallback(async () => {
    if (!clusterId) return
    setTopoLoading(true)
    try {
      const res = await api.get<TopologyPayload>(`/clusters/${clusterId}/topology`)
      setTopo(res.data)
    } finally {
      setTopoLoading(false)
    }
  }, [clusterId])

  useEffect(() => {
    if (activeTab === 'topology') {
      loadTopology()
    }
  }, [activeTab, loadTopology, syncTick])

  const handleProbe = async () => {
    if (!cluster) return
    setProbing(true)
    try {
      await api.post(`/clusters/${cluster.id}/probe`)
      message.success('节点巡检完成')
      await refreshClusters()
    } finally {
      setProbing(false)
    }
  }

  const handleSyncRemote = async () => {
    if (!cluster) return
    setSyncingRemote(true)
    try {
      const res = await api.post<{
        vip_address: string
        created_pools: number
        created_listeners: number
      }>(`/clusters/${cluster.id}/sync-remote`)
      const d = res.data
      message.success(
        `同步完成：VIP ${d.vip_address || '-'}，新增 ${d.created_listeners} 监听 / ${d.created_pools} 服务器组`
      )
      await Promise.all([refreshClusters(), loadQuickPools()])
      setSyncTick((t) => t + 1)
    } finally {
      setSyncingRemote(false)
    }
  }

  const handleTopoRuntimeControl = async (
    serverId: number,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    const res = await api.post(`/routing/servers/${serverId}/runtime`, { ...patch, apply_live: true })
    const ar = res.data?.apply_result
    if (ar && ar.applied === false && ar.status !== 'no_nodes') {
      message.warning(ar.message || '调度已更新，但底层配置文件同步失败')
    } else {
      message.success(ar?.message || '调度指令已实时同步落盘并生效')
    }
    await loadTopology()
  }

  const handleQuickPoolRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => {
    const res = await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    const ar = res.data?.apply_result
    if (ar && ar.applied === false && ar.status !== 'no_nodes') {
      message.warning(ar.message || '后端已更新，但底层配置文件同步失败')
    } else {
      message.success(ar?.message || '后端配置已实时同步落盘并生效')
    }
    await loadQuickPools()
  }

  if (!cluster) {
    if (clustersLoading) {
      return (
        <div className="flex justify-center py-16">
          <Spin />
        </div>
      )
    }
    return (
      <div className="py-16">
        <Empty description="未找到实例或无访问权限" />
      </div>
    )
  }

  const clusterCode = formatClusterCode(cluster.engine, cluster.id)
  const allOnline = cluster.node_count > 0 && cluster.online_node_count === cluster.node_count
  const vips =
    cluster.keepalived_enabled && cluster.vip_addresses && cluster.vip_addresses.length > 0
      ? cluster.vip_addresses
      : cluster.keepalived_enabled && cluster.vip_address
        ? [`${cluster.vip_address}/${cluster.vip_cidr}`]
        : []

  const masterNode = cluster.nodes.find((n) => n.vip_holder) || cluster.nodes.find((n) => n.role === 'master')
  const backupNodes = cluster.nodes.filter((n) => n.id !== masterNode?.id)
  const lastChecked = cluster.nodes.find((n) => n.last_checked_at)?.last_checked_at
  const activeDrawerPool = quickPools.find((p) => p.id === drawerPoolId) || null

  const titleNode =
    allClusters.length > 1 ? (
      <Dropdown
        trigger={['click']}
        menu={{
          selectedKeys: [String(cluster.id)],
          items: allClusters.map((c) => ({
            key: String(c.id),
            label: `${formatClusterCode(c.engine, c.id)} (${c.name})`,
            onClick: () => navigate(`/load-balancers/${c.id}?tab=${activeTab}`)
          }))
        }}
      >
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-[18px] font-medium"
          style={{ color: 'var(--pc-text-strong)' }}
        >
          <span>
            {clusterCode} ({cluster.name})
          </span>
          <DownOutlined style={{ fontSize: 11, color: 'var(--pc-text-muted)' }} />
        </button>
      </Dropdown>
    ) : (
      <span className="text-[18px] font-medium">
        {clusterCode} ({cluster.name})
      </span>
    )

  return (
    <div>
      <XConsolePageHeader
        parentLabel="实例"
        parentTo="/load-balancers"
        crumb="实例详情"
        backTo="/load-balancers"
        title={titleNode}
        statusNode={
          <XConsoleStatus
            kind={cluster.node_count === 0 ? 'off' : allOnline ? 'ok' : 'err'}
            text={cluster.node_count === 0 ? '待接入' : allOnline ? '运行中' : '节点异常'}
          />
        }
        rightExtra={
          canManageNode && (
            <Space size={8} wrap>
              {cluster.node_count > 0 && (
                <Button loading={syncingRemote} onClick={handleSyncRemote}>
                  同步存量配置
                </Button>
              )}
              <Button loading={probing} onClick={handleProbe}>
                节点巡检
              </Button>
            </Space>
          )
        }
      />

      {/* Standard XConsole Underline Tabs */}
      <Tabs
        activeKey={activeTab}
        onChange={(k) => setSearchParams({ tab: k })}
        items={[
          {
            key: 'info',
            label: '实例详情',
            children: (
              <div>
                <div className="xc-sec-title">基本信息</div>
                <div className="xc-kv-grid">
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">实例 ID</span>
                    <span className="xc-kv-val mono-num">{clusterCode}</span>
                  </div>
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">实例名称</span>
                    <span className="xc-kv-val">{cluster.name}</span>
                  </div>
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">运行状态</span>
                    <span className="xc-kv-val">
                      <XConsoleStatus
                        kind={cluster.node_count === 0 ? 'off' : allOnline ? 'ok' : 'err'}
                        text={
                          cluster.node_count === 0
                            ? '待接入节点'
                            : allOnline
                              ? '运行中'
                              : `节点异常 (${cluster.online_node_count}/${cluster.node_count})`
                        }
                      />
                    </span>
                  </div>
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">负载均衡引擎</span>
                    <span className="xc-kv-val">
                      {cluster.detected_engine_version ||
                        (cluster.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                    </span>
                  </div>
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">高可用虚拟 IP</span>
                    <span className="xc-kv-val mono-num">
                      {vips.length > 0 ? vips.join(', ') : cluster.nodes[0]?.address || '-'}
                    </span>
                  </div>
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">Keepalived VRID</span>
                    <span className="xc-kv-val mono-num">
                      {cluster.keepalived_enabled ? cluster.vrrp_router_id : '-'}
                    </span>
                  </div>
                  {cluster.keepalived_enabled ? (
                    <>
                      <div className="xc-kv-item">
                        <span className="xc-kv-label">主节点 (MASTER)</span>
                        <span className="xc-kv-val mono-num">
                          {masterNode
                            ? `${masterNode.address}${masterNode.vip_holder ? ' (当前持有 VIP)' : ''}`
                            : '-'}
                        </span>
                      </div>
                      <div className="xc-kv-item">
                        <span className="xc-kv-label">备节点 (BACKUP)</span>
                        <span className="xc-kv-val mono-num">
                          {backupNodes.length > 0 ? backupNodes.map((n) => n.address).join(', ') : '-'}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="xc-kv-item">
                      <span className="xc-kv-label">独立部署节点</span>
                      <span className="xc-kv-val mono-num">
                        {cluster.nodes.length > 0
                          ? cluster.nodes.map((n) => `${n.name} (${n.address})`).join(', ')
                          : '-'}
                      </span>
                    </div>
                  )}
                  <div className="xc-kv-item">
                    <span className="xc-kv-label">最近巡检同步</span>
                    <span className="xc-kv-val mono-num">
                      {formatLocalTime(lastChecked)}
                      {canManageNode && cluster.node_count > 0 && (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="xc-link ml-2"
                            onClick={handleSyncRemote}
                          >
                            立即同步
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                </div>

                <div className="mb-3 flex items-center justify-between">
                  <div className="xc-sec-title" style={{ marginBottom: 0 }}>
                    关联服务器组快速视图
                  </div>
                  <button
                    type="button"
                    className="xc-link"
                    onClick={() => setSearchParams({ tab: 'pools' })}
                  >
                    管理全部服务器组 ({cluster.pool_count})
                  </button>
                </div>

                <Table<UpstreamPoolItem>
                  rowKey="id"
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                  dataSource={quickPools}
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
                            {formatPoolCode(cluster.engine, r.id)}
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
                          <i className="xc-sep">|</i>
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => setSearchParams({ tab: 'pools' })}
                          >
                            服务器组配置
                          </button>
                        </div>
                      )
                    }
                  ]}
                />
              </div>
            )
          },
          {
            key: 'listeners',
            label: `监听 (${cluster.listener_count})`,
            children: (
              <ListenersTab
                key={cluster.id}
                clusterId={cluster.id}
                engine={cluster.engine}
                canWrite={canWriteListener}
                canDelete={canDeleteListener}
                canControlTraffic={canControlTraffic}
                canManageMember={canManageMember}
                canManageCert={canManageCert}
                canManageNode={canManageNode}
                hasNodes={cluster.node_count > 0}
                defaultBindAddress={
                  cluster.keepalived_enabled && cluster.vip_address
                    ? cluster.vip_address
                    : '0.0.0.0'
                }
                availableVips={
                  cluster.vip_addresses && cluster.vip_addresses.length > 0
                    ? cluster.vip_addresses.map((v) => v.split('/')[0])
                    : cluster.vip_address
                      ? [cluster.vip_address]
                      : []
                }
                syncTick={syncTick}
                onSyncRemote={handleSyncRemote}
                syncingRemote={syncingRemote}
                onChanged={refreshClusters}
                onSwitchToPools={() => setSearchParams({ tab: 'pools' })}
              />
            )
          },
          {
            key: 'pools',
            label: `服务器组 (${cluster.pool_count})`,
            children: (
              <PoolsTab
                key={cluster.id}
                clusterId={cluster.id}
                engine={cluster.engine}
                clusterNodesText={cluster.nodes.map((n) => n.address).join(' / ')}
                canManagePool={canManagePool}
                canManageMember={canManageMember}
                canControlTraffic={canControlTraffic}
                canManageNode={canManageNode}
                hasNodes={cluster.node_count > 0}
                syncTick={syncTick}
                onSyncRemote={handleSyncRemote}
                syncingRemote={syncingRemote}
                onChanged={refreshClusters}
              />
            )
          },
          {
            key: 'nodes',
            label: `集群节点 (${cluster.online_node_count}/${cluster.node_count})`,
            children: (
              <NodesTab
                key={cluster.id}
                cluster={cluster}
                canManageNode={canManageNode}
                onChanged={refreshClusters}
                onProbe={handleProbe}
                probing={probing}
              />
            )
          },
          {
            key: 'topology',
            label: '流量拓扑',
            children: (
              <div className="space-y-3">
                <div className="flex justify-end">
                  <XConsoleUtilityButtons onRefresh={loadTopology} refreshing={topoLoading} />
                </div>
                {topoLoading && !topo ? (
                  <div className="flex justify-center py-12">
                    <Spin />
                  </div>
                ) : topo ? (
                  <TopologyGraph
                    key={cluster.id}
                    data={topo}
                    canWrite={canControlTraffic}
                    onRuntimeControl={handleTopoRuntimeControl}
                  />
                ) : (
                  <Empty description="暂无拓扑数据" />
                )}
              </div>
            )
          },
          {
            key: 'releases',
            label: '配置文件比对',
            children: (
              <ReleasesTab
                key={cluster.id}
                clusterId={cluster.id}
                canWrite={canPublishRelease}
                onChanged={refreshClusters}
              />
            )
          }
        ]}
      />

      <Drawer
        title="编辑后端服务器"
        width={780}
        open={activeDrawerPool !== null}
        onClose={() => setDrawerPoolId(null)}
        footer={<Button onClick={() => setDrawerPoolId(null)}>关闭</Button>}
      >
        {activeDrawerPool && (
          <BackendDispatchPanel
            pool={activeDrawerPool}
            engine={cluster.engine}
            clusterNodesText={cluster.nodes.map((n) => n.address).join(' / ')}
            canControl={canControlTraffic}
            canManageMember={canManageMember}
            onControl={handleQuickPoolRuntime}
            onRefresh={loadQuickPools}
          />
        )}
      </Drawer>
    </div>
  )
}
