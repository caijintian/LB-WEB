import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { CloudDownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Drawer, Input, Table } from 'antd'
import { api } from '../api/client'
import { ProtocolTag, SoftTag, getPoolHealthStats } from '../components/skyline/CloudBadges'
import { BackendDispatchPanel } from '../components/skyline/BackendDispatchPanel'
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
  const { hasPerm } = useAuth()
  const canControlTraffic = hasPerm('pool:traffic')
  const canManageNode = hasPerm('node:manage')

  const { clusters, allClusters, refreshClusters } = useCluster()
  const [pools, setPools] = useState<UpstreamPoolItem[]>([])
  const [loading, setLoading] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [drawerPoolId, setDrawerPoolId] = useState<number | null>(null)

  const [clusterTab, setClusterTab] = useState<'all' | number>('all')
  const [protoTab, setProtoTab] = useState<'all' | 'http' | 'tcp'>('all')
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const [keyword, setKeyword] = useState('')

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
      await Promise.all([loadPools(), refreshClusters()])
    } finally {
      setSyncingAll(false)
    }
  }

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

  const stats = useMemo(() => {
    const total = scopedPools.length
    const httpCount = scopedPools.filter((p) => p.protocol === 'http').length
    const tcpCount = total - httpCount
    let healthyMembers = 0
    let totalMembers = 0
    let drainCount = 0
    let maintCount = 0
    let abnormalPools = 0
    let httpCheck = 0
    let tcpCheck = 0

    scopedPools.forEach((p) => {
      const h = getPoolHealthStats(p)
      healthyMembers += h.healthy
      totalMembers += h.total
      drainCount += h.drain
      maintCount += h.maint
      if (h.total > 0 && h.healthy < h.total) abnormalPools += 1
      if (p.health_check_type === 'http') httpCheck += 1
      else if (p.health_check_type === 'tcp') tcpCheck += 1
    })

    return {
      total,
      httpCount,
      tcpCount,
      healthyMembers,
      totalMembers,
      healthPct: totalMembers > 0 ? Math.round((healthyMembers / totalMembers) * 100) : 100,
      drainCount,
      maintCount,
      abnormalPools,
      httpCheck,
      tcpCheck
    }
  }, [scopedPools])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return scopedPools.filter((p) => {
      if (clusterTab !== 'all' && p.cluster_id !== clusterTab) return false
      if (protoTab !== 'all' && p.protocol !== protoTab) return false
      if (onlyAbnormal) {
        const h = getPoolHealthStats(p)
        if (!(h.total > 0 && h.healthy < h.total)) return false
      }
      if (!kw) return true
      const cl = clusterMap[p.cluster_id]
      return (
        p.name.toLowerCase().includes(kw) ||
        (cl?.name || '').toLowerCase().includes(kw) ||
        p.servers.some((s) => `${s.address}:${s.port}`.toLowerCase().includes(kw))
      )
    })
  }, [scopedPools, clusterTab, protoTab, onlyAbnormal, keyword, clusterMap])

  const activePool = pools.find((p) => p.id === drawerPoolId) || null

  const runRuntime = async (
    srv: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => {
    await api.post(`/routing/servers/${srv.id}/runtime`, { ...patch, apply_live: true })
    message.success(`已更新 ${srv.name}`)
    await loadPools()
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="pc-page-title">后端服务器组</h1>
          <span className="text-[12.5px] pc-text-muted">
            共 <strong className="mono-num pc-text">{stats.total}</strong> 组 · 成员健康{' '}
            <strong
              className={`mono-num ${stats.abnormalPools > 0 ? 'pc-text-danger' : 'pc-text-success'}`}
            >
              {stats.healthyMembers}/{stats.totalMembers}
            </strong>{' '}
            · 排空/摘流{' '}
            <strong className="mono-num pc-text">{stats.drainCount + stats.maintCount}</strong> 台
          </span>
        </div>
        {canManageNode && allClusters.some((c) => c.node_count > 0) && (
          <Button
            className="sky-btn-outline"
            icon={<CloudDownloadOutlined />}
            loading={syncingAll}
            onClick={handleSyncAllClusters}
          >
            同步存量服务器组
          </Button>
        )}
      </div>

      {/* Main Table Panel */}
      <div className="sky-panel overflow-hidden">
        <div className="pc-toolbar-bar">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${clusterTab === 'all' ? 'active' : ''}`}
                onClick={() => setClusterTab('all')}
              >
                全部 ({stats.total})
              </button>
              {clusters.map((cl) => {
                const cnt = scopedPools.filter((p) => p.cluster_id === cl.id).length
                return (
                  <button
                    key={cl.id}
                    type="button"
                    className={`alb-seg-btn ${clusterTab === cl.id ? 'active' : ''}`}
                    onClick={() => setClusterTab(cl.id)}
                  >
                    {cl.name} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'all' ? 'active' : ''}`}
                onClick={() => setProtoTab('all')}
              >
                全部协议
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'http' ? 'active' : ''}`}
                onClick={() => setProtoTab('http')}
              >
                HTTP ({stats.httpCount})
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${protoTab === 'tcp' ? 'active' : ''}`}
                onClick={() => setProtoTab('tcp')}
              >
                TCP ({stats.tcpCount})
              </button>
            </div>

            {stats.abnormalPools > 0 && (
              <button
                type="button"
                onClick={() => setOnlyAbnormal((v) => !v)}
                className={`alb-seg-btn danger-btn ${onlyAbnormal ? 'active' : ''}`}
                style={{
                  border: '1px solid var(--pc-danger-border)',
                  borderRadius: 7
                }}
              >
                仅异常 ({stats.abnormalPools})
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Input
              size="middle"
              style={{ width: 200 }}
              prefix={<SearchOutlined className="pc-text-muted" />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              allowClear
            />
            <Button
              size="middle"
              icon={<ReloadOutlined spin={loading} />}
              onClick={loadPools}
              title="刷新"
            />
          </div>
        </div>

        <Table<UpstreamPoolItem>
          rowKey="id"
          loading={loading}
          tableLayout="fixed"
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '后端服务器组',
              dataIndex: 'name',
              width: '22%',
              ellipsis: true,
              render: (v: string, r) => (
                <button
                  type="button"
                  onClick={() => setDrawerPoolId(r.id)}
                  className="cursor-pointer border-0 bg-transparent p-0 font-semibold pc-text-brand hover:underline"
                >
                  {v}
                </button>
              )
            },
            {
              title: '所属实例',
              dataIndex: 'cluster_id',
              width: '12%',
              ellipsis: true,
              render: (cid: number) => {
                const cl = clusterMap[cid]
                if (!cl) return <span className="pc-text-faint">-</span>
                const engineLabel = cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx'
                const showEngineSub = cl.name.trim().toLowerCase() !== engineLabel.toLowerCase()
                return (
                  <div className="leading-tight whitespace-nowrap">
                    <Link
                      to={`/load-balancers/${cid}?tab=pools`}
                      className="font-semibold pc-text hover:underline"
                    >
                      {cl.name}
                    </Link>
                    {showEngineSub && (
                      <div className="mt-0.5 text-[11px] pc-text-muted">{engineLabel}</div>
                    )}
                  </div>
                )
              }
            },
            {
              title: '协议与算法',
              width: '16%',
              render: (_, r) => (
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <ProtocolTag protocol={r.protocol} />
                  <span className="text-[12.5px] pc-text-sec">
                    {ALGO_LABELS[r.balance_algo] || r.balance_algo}
                  </span>
                </div>
              )
            },
            {
              title: '健康检查',
              width: '16%',
              ellipsis: true,
              render: (_, r) =>
                r.health_check_type === 'none' ? (
                  <span className="text-[12.5px] pc-text-faint">关闭</span>
                ) : (
                  <span className="mono-num text-[12.5px] pc-text-sec">
                    {r.health_check_type.toUpperCase()}
                    {r.health_check_type === 'http' ? ` ${r.health_check_uri || '/'}` : ''}
                  </span>
                )
            },
            {
              title: '成员健康',
              width: '21%',
              render: (_, r) => {
                const h = getPoolHealthStats(r)
                const pct = h.total > 0 ? Math.round((h.healthy / h.total) * 100) : 0
                const fillClass = pct === 100 ? '' : pct > 0 ? 'warn' : 'err'
                const txtCls =
                  h.total === 0
                    ? 'pc-text-muted'
                    : h.healthy === h.total
                    ? 'pc-text-success'
                    : h.healthy > 0
                    ? 'pc-text-warn'
                    : 'pc-text-danger'
                return (
                  <div className="flex items-center gap-1.5 whitespace-nowrap">
                    <span className="cloud-health-track">
                      <span
                        className={`cloud-health-fill ${fillClass}`}
                        style={{ display: 'block', width: `${pct}%` }}
                      />
                    </span>
                    <span className={`mono-num text-[12.5px] font-semibold ${txtCls}`}>
                      {h.healthy}/{h.total}
                    </span>
                    {h.drain > 0 && <SoftTag tone="amber">排空 {h.drain}</SoftTag>}
                    {h.maint > 0 && <SoftTag tone="red">摘流 {h.maint}</SoftTag>}
                  </div>
                )
              }
            },
            {
              title: '操作',
              width: '13%',
              align: 'right',
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => setDrawerPoolId(r.id)}
                  >
                    {canControlTraffic ? '调度' : '查看'}
                  </Button>
                  <span className="ali-sep">|</span>
                  <Link
                    to={`/load-balancers/${r.cluster_id}?tab=pools`}
                    className="text-[12.5px] pc-text-sec hover:underline"
                  >
                    详情
                  </Link>
                </div>
              )
            }
          ]}
        />
      </div>

      <Drawer
        title={
          activePool ? (
            <div className="flex items-center gap-2">
              <span className="mono-num font-semibold pc-text">{activePool.name}</span>
              <ProtocolTag protocol={activePool.protocol} />
            </div>
          ) : (
            '实时调度'
          )
        }
        width={580}
        open={activePool !== null}
        onClose={() => setDrawerPoolId(null)}
      >
        {activePool && (
          <BackendDispatchPanel
            pool={activePool}
            canControl={canControlTraffic}
            onControl={runRuntime}
          />
        )}
      </Drawer>
    </div>
  )
}
