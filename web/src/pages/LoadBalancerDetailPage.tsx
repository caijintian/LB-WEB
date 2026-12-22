import React, { useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ArrowLeftOutlined,
  CloudDownloadOutlined,
  DownOutlined,
  RadarChartOutlined,
  ReloadOutlined
} from '@ant-design/icons'
import { App as AntdApp, Button, Dropdown, Empty, Space, Spin, Tabs } from 'antd'
import { api } from '../api/client'
import { InlineDotStatus, SoftTag } from '../components/skyline/CloudBadges'
import { TopologyGraph, type TopologyPayload } from '../components/skyline/TopologyGraph'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { ListenersTab } from './lb-detail/ListenersTab'
import { NodesTab } from './lb-detail/NodesTab'
import { PoolsTab } from './lb-detail/PoolsTab'

const VALID_TABS = new Set(['listeners', 'pools', 'nodes', 'topology'])

export const LoadBalancerDetailPage: React.FC = () => {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const { allClusters, loading: clustersLoading, refreshClusters } = useCluster()

  const clusterId = Number(id)
  const cluster = allClusters.find((c) => c.id === clusterId) || null
  const rawTab = searchParams.get('tab') || 'listeners'
  const activeTab = VALID_TABS.has(rawTab) ? rawTab : 'listeners'

  const canManageNode = hasPerm('node:manage')
  const canWriteListener = hasPerm('listener:write')
  const canDeleteListener = hasPerm('listener:delete')
  const canManagePool = hasPerm('pool:manage')
  const canManageMember = hasPerm('pool:member')
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageCert = hasPerm('cert:manage')

  const [probing, setProbing] = useState(false)
  const [syncingRemote, setSyncingRemote] = useState(false)
  const [syncTick, setSyncTick] = useState(0)
  const [topo, setTopo] = useState<TopologyPayload | null>(null)
  const [topoLoading, setTopoLoading] = useState(false)

  const loadTopology = async () => {
    if (!clusterId) return
    setTopoLoading(true)
    try {
      const res = await api.get<TopologyPayload>(`/clusters/${clusterId}/topology`)
      setTopo(res.data)
    } finally {
      setTopoLoading(false)
    }
  }

  useEffect(() => {
    if (activeTab === 'topology' && clusterId) {
      loadTopology()
    }
  }, [activeTab, clusterId])

  const handleProbe = async () => {
    if (!clusterId) return
    setProbing(true)
    try {
      await api.post(`/clusters/${clusterId}/probe`)
      message.success('节点巡检完成')
      await refreshClusters()
      setSyncTick((t) => t + 1)
      if (activeTab === 'topology') await loadTopology()
    } finally {
      setProbing(false)
    }
  }

  const handleSyncRemote = async () => {
    if (!clusterId) return
    setSyncingRemote(true)
    try {
      const res = await api.post<{
        synced_from: string
        vip_address: string
        created_pools: number
        created_servers: number
        created_listeners: number
      }>(`/clusters/${clusterId}/sync-remote`)
      const d = res.data
      message.success(
        `同步完成：VIP ${d.vip_address || '-'}，新增 ${d.created_listeners} 监听 / ${d.created_pools} 后端组`
      )
      await refreshClusters()
      setSyncTick((t) => t + 1)
      if (activeTab === 'topology') await loadTopology()
    } finally {
      setSyncingRemote(false)
    }
  }

  const handleTopoRuntimeControl = async (
    serverId: number,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${serverId}/runtime`, { ...patch, apply_live: true })
    message.success('调度指令已下发')
    await loadTopology()
  }

  if (!cluster) {
    if (clustersLoading) {
      return (
        <div className="sky-panel flex justify-center py-16">
          <Spin />
        </div>
      )
    }
    return (
      <div className="sky-panel py-16">
        <Empty description="未找到实例或无访问权限" />
      </div>
    )
  }

  const activeClusterNodes = cluster.nodes.filter((n) => {
    const hasOnlineVipHolder = cluster.nodes.some((x) => x.vip_holder && x.status === 'online')
    if (hasOnlineVipHolder) return n.vip_holder
    const hasOnlineMaster = cluster.nodes.some((x) => x.role === 'master' && x.status === 'online')
    if (hasOnlineMaster) return n.role !== 'backup'
    return true
  })
  const totalConns = activeClusterNodes.reduce((sum, n) => sum + (n.active_conns || 0), 0)
  const totalMbps = activeClusterNodes.reduce(
    (sum, n) => sum + (n.in_mbps || 0) + (n.out_mbps || 0),
    0
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            size="small"
            className="sky-btn-outline"
            icon={<ArrowLeftOutlined />}
            onClick={() => navigate('/load-balancers')}
          >
            返回
          </Button>
          {allClusters.length > 1 ? (
            <Dropdown
              trigger={['click']}
              menu={{
                selectedKeys: [String(cluster.id)],
                items: allClusters.map((c) => ({
                  key: String(c.id),
                  label: (
                    <div className="flex items-center justify-between gap-4">
                      <span className="font-medium pc-text">{c.name}</span>
                      <span className="mono-num text-[11.5px] pc-text-muted">
                        {c.vip_address || c.engine.toUpperCase()}
                      </span>
                    </div>
                  ),
                  onClick: () => navigate(`/load-balancers/${c.id}?tab=${activeTab}`)
                }))
              }}
            >
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border border-transparent bg-transparent px-2 py-0.5 text-[18px] font-bold pc-text transition-colors"
              >
                <span>{cluster.name}</span>
                <DownOutlined style={{ fontSize: 11 }} className="pc-text-muted" />
              </button>
            </Dropdown>
          ) : (
            <h1 className="pc-page-title">{cluster.name}</h1>
          )}
          <SoftTag tone={cluster.engine === 'nginx' ? 'green' : 'blue'} className="mono-num">
            {cluster.detected_engine_version || (cluster.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
          </SoftTag>
          {cluster.environment && <SoftTag tone="slate">{cluster.environment}</SoftTag>}
          <InlineDotStatus
            active={cluster.node_count > 0 && cluster.online_node_count === cluster.node_count}
            activeText="运行中"
            inactiveText={cluster.node_count === 0 ? '待接入' : '节点离线'}
          />
        </div>

        {canManageNode && (
          <Space size={8} wrap>
            {cluster.node_count > 0 && (
              <Button
                className="sky-btn-outline"
                icon={<CloudDownloadOutlined />}
                loading={syncingRemote}
                onClick={handleSyncRemote}
              >
                同步存量配置
              </Button>
            )}
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={probing}
              onClick={handleProbe}
            >
              节点巡检
            </Button>
          </Space>
        )}
      </div>

      {/* 4-Column Summary Card */}
      <div className="sky-panel grid grid-cols-2 gap-x-6 gap-y-3 px-5 py-4 md:grid-cols-4">
        <div className="flex flex-col gap-1">
          <span className="text-[12px] pc-text-muted">服务地址 (VIP)</span>
          <span className="mono-num flex flex-wrap items-center gap-1.5 text-[14px] font-semibold pc-text">
            {cluster.keepalived_enabled && cluster.vip_address ? (
              <>
                <span>
                  {cluster.vip_address}/{cluster.vip_cidr}
                </span>
                {cluster.vrrp_interface && cluster.vrrp_interface !== 'eth0' && (
                  <SoftTag tone="slate" className="mono-num">
                    {cluster.vrrp_interface}
                  </SoftTag>
                )}
              </>
            ) : cluster.nodes.length > 0 ? (
              <span>{cluster.nodes[0].address}</span>
            ) : (
              <span className="font-normal pc-text-muted">-</span>
            )}
          </span>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[12px] pc-text-muted">当前主节点</span>
          <span className="flex flex-wrap items-center gap-1.5 text-[14px] font-medium pc-text">
            {cluster.keepalived_enabled && cluster.vip_address ? (
              cluster.vip_holder_node ? (
                <>
                  <span className="alb-dot alb-dot-green" />
                  <span className="mono-num">
                    {cluster.vip_holder_node} (VRID {cluster.vrrp_router_id})
                  </span>
                  {cluster.vip_failover_active && <SoftTag tone="amber">备机接管</SoftTag>}
                </>
              ) : (
                <>
                  <span className="alb-dot alb-dot-amber" />
                  <span className="pc-text-warn">未挂载</span>
                </>
              )
            ) : (
              <span className="pc-text-muted">-</span>
            )}
          </span>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[12px] pc-text-muted">在线节点</span>
          <span className="mono-num text-[14px] font-semibold pc-text">
            {cluster.online_node_count} / {cluster.node_count}
          </span>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[12px] pc-text-muted">吞吐 / 连接</span>
          <span className="mono-num text-[14px] pc-text">
            <strong className="pc-text-brand">{totalMbps.toFixed(1)} Mbps</strong>
            <span className="pc-text-faint"> · </span>
            <strong>{totalConns}</strong>
          </span>
        </div>
      </div>

      {/* Tabs Panel */}
      <div className="sky-panel">
        <Tabs
          className="skyline-detail-tabs"
          activeKey={activeTab}
          onChange={(k) => setSearchParams({ tab: k })}
          items={[
            {
              key: 'listeners',
              label: `监听管理 (${cluster.listener_count})`,
              children: (
                <ListenersTab
                  clusterId={cluster.id}
                  canWrite={canWriteListener}
                  canDelete={canDeleteListener}
                  canControlTraffic={canControlTraffic}
                  canManageCert={canManageCert}
                  canManageNode={canManageNode}
                  hasNodes={cluster.node_count > 0}
                  defaultBindAddress={
                    cluster.keepalived_enabled && cluster.vip_address
                      ? cluster.vip_address
                      : '0.0.0.0'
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
              label: `后端服务器组 (${cluster.pool_count})`,
              children: (
                <PoolsTab
                  clusterId={cluster.id}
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
              label: `节点管理 (${cluster.online_node_count}/${cluster.node_count})`,
              children: (
                <NodesTab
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
                    <Button
                      size="small"
                      className="sky-btn-outline"
                      icon={<ReloadOutlined spin={topoLoading} />}
                      onClick={loadTopology}
                    >
                      刷新
                    </Button>
                  </div>
                  {topoLoading && !topo ? (
                    <div className="flex justify-center py-12">
                      <Spin />
                    </div>
                  ) : topo ? (
                    <TopologyGraph
                      data={topo}
                      canWrite={canControlTraffic}
                      onRuntimeControl={handleTopoRuntimeControl}
                    />
                  ) : (
                    <Empty description="暂无拓扑数据" />
                  )}
                </div>
              )
            }
          ]}
        />
      </div>
    </div>
  )
}
