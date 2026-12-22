import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { PlusOutlined, RadarChartOutlined, ReloadOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Select, Spin } from 'antd'
import { api } from '../api/client'
import { ProtocolTag, SoftTag } from '../components/skyline/CloudBadges'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import { DualAreaBandwidthChart, QpsAreaChart } from '../components/skyline/TrafficCharts'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { LBClusterItem, PortMetricItem, PortMetricsResponse } from '../types'

type TimeRange = '15m' | '1h' | '6h' | '24h'

interface DashboardCounts {
  total_clusters: number
  total_nodes: number
  online_nodes: number
  total_pools: number
  total_servers: number
  ready_servers: number
  total_listeners: number
  expiring_certs: number
}

export const PortMonitorPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { hasPerm, hasAnyPerm } = useAuth()
  const { clusters, allClusters, refreshClusters } = useCluster()

  const canCreateLB = hasPerm('lb:create')
  const canCollect = hasAnyPerm('node:manage', 'lb:create')

  const initialClusterId = searchParams.get('cluster_id')
  const [timeRange, setTimeRange] = useState<TimeRange>('1h')
  const [chartMetric, setChartMetric] = useState<'bw' | 'conns' | 'qps'>('bw')
  const [selectedPortKey, setSelectedPortKey] = useState<string>('all')
  const [engineFilter, setEngineFilter] = useState<'all' | 'haproxy' | 'nginx'>('all')
  const [data, setData] = useState<PortMetricsResponse | null>(null)
  const [counts, setCounts] = useState<DashboardCounts | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [collecting, setCollecting] = useState<boolean>(false)

  const fetchMetrics = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const params: Record<string, string> = { range: timeRange }
        if (initialClusterId) params.cluster_id = initialClusterId
        const [mRes, sRes] = await Promise.all([
          api.get<PortMetricsResponse>('/metrics/ports', { params }),
          api.get<{ counts: DashboardCounts }>('/dashboard/summary').catch(() => null)
        ])
        setData(mRes.data)
        if (sRes?.data?.counts) setCounts(sRes.data.counts)
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [timeRange, initialClusterId]
  )

  useEffect(() => {
    fetchMetrics(false)
    const timer = window.setInterval(() => {
      fetchMetrics(true)
    }, 15000)
    return () => window.clearInterval(timer)
  }, [fetchMetrics])

  const handleCollectNow = async () => {
    setCollecting(true)
    try {
      const res = await api.post<{ probed_nodes: number }>('/metrics/ports/collect')
      message.success(`已完成 ${res.data.probed_nodes} 台节点采样`)
      await Promise.all([fetchMetrics(true), refreshClusters()])
    } finally {
      setCollecting(false)
    }
  }

  const ports = data?.ports || []

  const activeView = useMemo(() => {
    if (selectedPortKey !== 'all') {
      const found = ports.find((p) => p.key === selectedPortKey)
      if (found) {
        return {
          inMbps: found.in_mbps,
          outMbps: found.out_mbps,
          qps: found.qps,
          conns: found.active_conns,
          inSeries: found.in_series,
          outSeries: found.out_series,
          qpsSeries: found.qps_series,
          connsSeries: found.conns_series || [0, 0]
        }
      }
    }
    return {
      inMbps: data?.summary.in_mbps ?? 0,
      outMbps: data?.summary.out_mbps ?? 0,
      qps: data?.summary.qps ?? 0,
      conns: data?.summary.active_conns ?? 0,
      inSeries: data?.summary.in_series || [0, 0],
      outSeries: data?.summary.out_series || [0, 0],
      qpsSeries: data?.summary.qps_series || [0, 0],
      connsSeries: data?.summary.conns_series || [0, 0]
    }
  }, [data, ports, selectedPortKey])

  const rankedPorts = useMemo(() => {
    return [...ports]
      .sort(
        (a, b) =>
          b.in_mbps + b.out_mbps + b.active_conns * 0.5 - (a.in_mbps + a.out_mbps + a.active_conns * 0.5)
      )
      .slice(0, 5)
  }, [ports])

  const maxRankScore = useMemo(() => {
    const vals = rankedPorts.map((p) => Math.max(p.in_mbps + p.out_mbps, p.active_conns * 0.25))
    return Math.max(...vals, 1)
  }, [rankedPorts])

  const scopedClusters = useMemo(() => {
    const base = initialClusterId
      ? allClusters.filter((c) => c.id === Number(initialClusterId))
      : clusters
    if (engineFilter === 'all') return base
    return base.filter((c) => c.engine === engineFilter)
  }, [allClusters, clusters, engineFilter, initialClusterId])

  const hapCount = clusters.filter((c) => c.engine === 'haproxy').length
  const ngCount = clusters.filter((c) => c.engine === 'nginx').length

  const totalNodes = clusters.reduce((s, c) => s + c.node_count, 0)
  const onlineNodes = clusters.reduce((s, c) => s + c.online_node_count, 0)
  const totalListeners = clusters.reduce((s, c) => s + c.listener_count, 0)

  const memberHealth = useMemo(() => {
    const seen = new Map<number, boolean>()
    ports.forEach((p) => {
      p.members.forEach((m) => {
        const st = (m.status || '').toUpperCase()
        const ok = !st.startsWith('DOWN') && !st.startsWith('MAINT')
        seen.set(m.id, ok)
      })
    })
    if (seen.size > 0) {
      let okCount = 0
      seen.forEach((v) => {
        if (v) okCount += 1
      })
      return { total: seen.size, healthy: okCount, down: seen.size - okCount }
    }
    const tot = counts?.total_servers ?? 0
    const rdy = counts?.ready_servers ?? 0
    return { total: tot, healthy: rdy, down: Math.max(0, tot - rdy) }
  }, [ports, counts])

  if (loading && !data) {
    return (
      <div className="flex min-h-[320px] items-center justify-center">
        <Spin />
      </div>
    )
  }

  if (!data || data.cluster_count === 0) {
    return (
      <div className="sky-panel flex flex-col items-center justify-center px-6 py-24 text-center">
        <div className="mb-4 text-[15px] font-semibold pc-text">暂无负载均衡实例</div>
        {canCreateLB && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => navigate('/load-balancers?create=1')}
          >
            新建实例
          </Button>
        )}
      </div>
    )
  }

  const totalBw = activeView.inMbps + activeView.outMbps

  return (
    <div className="space-y-4">
      {/* Clean Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="pc-page-title">流量与端口监控</h1>
          <Select
            size="middle"
            style={{ minWidth: 205 }}
            value={selectedPortKey}
            onChange={(val) => setSelectedPortKey(val)}
            options={[
              { value: 'all', label: `全部端口 (${ports.length})` },
              ...ports.map((p) => ({
                value: p.key,
                label: `${p.listener_name} · ${p.endpoint}`
              }))
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="alb-seg-group">
            {(['15m', '1h', '6h', '24h'] as TimeRange[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setTimeRange(r)}
                className={`alb-seg-btn mono-num ${timeRange === r ? 'active' : ''}`}
              >
                {r}
              </button>
            ))}
          </div>

          {canCollect && (
            <Button
              className="sky-btn-outline"
              icon={<RadarChartOutlined />}
              loading={collecting}
              onClick={handleCollectNow}
            >
              节点巡检
            </Button>
          )}

          {canCreateLB && (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => navigate('/load-balancers?create=1')}
            >
              新建实例
            </Button>
          )}
        </div>
      </div>

      {/* Joined Industrial 4-Column KPI Strip (Zero Fake Sparklines) */}
      <div className="lb-kpi-strip">
        <div className="lb-kpi-cell">
          <div className="alb-kpi-top">
            <span>实例与节点</span>
            <SkylineStatus
              status={
                totalNodes === 0 ? 'unknown' : onlineNodes === totalNodes ? 'online' : 'offline'
              }
              text={totalNodes === 0 ? '待接入' : onlineNodes === totalNodes ? '正常' : '异常'}
            />
          </div>
          <div className="alb-kpi-val">
            <span className="mono-num">{clusters.length}</span>
            <span className="alb-kpi-unit">
              实例 · <span className="mono-num">{onlineNodes}/{totalNodes}</span> 节点
            </span>
          </div>
        </div>

        <div className="lb-kpi-cell">
          <div className="alb-kpi-top">
            <span>实时总带宽</span>
            <span className="text-[11.5px] pc-text-muted">
              入 <span className="mono-num">{activeView.inMbps.toFixed(1)}M</span> / 出{' '}
              <span className="mono-num">{activeView.outMbps.toFixed(1)}M</span>
            </span>
          </div>
          <div className="alb-kpi-val">
            <span className="mono-num">{totalBw.toFixed(1)}</span>
            <span className="alb-kpi-unit">Mbps</span>
          </div>
        </div>

        <div className="lb-kpi-cell">
          <div className="alb-kpi-top">
            <span>活跃并发与速率</span>
            <span className="text-[11.5px] pc-text-muted">
              <span className="mono-num">{totalListeners}</span> 监听
            </span>
          </div>
          <div className="alb-kpi-val">
            <span className="mono-num">{activeView.conns}</span>
            <span className="alb-kpi-unit">
              连接 · <span className="mono-num">{activeView.qps}</span> QPS
            </span>
          </div>
        </div>

        <div className="lb-kpi-cell">
          <div className="alb-kpi-top">
            <span>后端健康</span>
            <SkylineStatus
              status={memberHealth.down > 0 ? 'down' : 'online'}
              tone={memberHealth.down > 0 ? 'error' : 'success'}
              text={memberHealth.down > 0 ? `${memberHealth.down} 异常` : '正常'}
            />
          </div>
          <div className="alb-kpi-val">
            <span className="mono-num">{memberHealth.healthy}</span>
            <span className="alb-kpi-unit">
              / <span className="mono-num">{memberHealth.total}</span> 成员
            </span>
          </div>
        </div>
      </div>

      {/* 2-Column Main Charts & TOP 5 Ports */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="sky-panel lg:col-span-7">
          <div className="sky-panel-header flex-wrap gap-2">
            <span className="sky-panel-title">
              {chartMetric === 'bw'
                ? '吞吐带宽趋势'
                : chartMetric === 'conns'
                ? '活跃连接趋势'
                : '请求速率趋势'}
            </span>
            <div className="alb-seg-group">
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'bw' ? 'active' : ''}`}
                onClick={() => setChartMetric('bw')}
              >
                带宽
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'conns' ? 'active' : ''}`}
                onClick={() => setChartMetric('conns')}
              >
                连接
              </button>
              <button
                type="button"
                className={`alb-seg-btn ${chartMetric === 'qps' ? 'active' : ''}`}
                onClick={() => setChartMetric('qps')}
              >
                QPS
              </button>
            </div>
          </div>

          <div className="px-4 py-3.5">
            {chartMetric === 'bw' ? (
              <>
                <div className="mb-1 flex items-center justify-end gap-4 text-[11.5px] pc-text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <i className="inline-block h-[3px] w-[10px] rounded bg-[#2563eb]" />
                    出站 (Mbps)
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i className="inline-block h-[3px] w-[10px] rounded bg-[#10b981]" />
                    入站 (Mbps)
                  </span>
                </div>
                <DualAreaBandwidthChart
                  labels={data.time_labels}
                  inSeries={activeView.inSeries}
                  outSeries={activeView.outSeries}
                />
              </>
            ) : chartMetric === 'conns' ? (
              <QpsAreaChart
                labels={data.time_labels}
                series={activeView.connsSeries}
                color="#10b981"
                metricLabel="活跃连接"
                unit=""
              />
            ) : (
              <QpsAreaChart
                labels={data.time_labels}
                series={activeView.qpsSeries}
                color="#6d28d9"
                metricLabel="请求速率"
                unit=" QPS"
              />
            )}
          </div>
        </div>

        <div className="sky-panel lg:col-span-5">
          <div className="sky-panel-header">
            <span className="sky-panel-title">TOP 5 端口负载</span>
            {selectedPortKey !== 'all' && (
              <button
                type="button"
                onClick={() => setSelectedPortKey('all')}
                className="cursor-pointer border-0 bg-transparent p-0 text-[12px] font-medium pc-text-brand hover:underline"
              >
                全部端口
              </button>
            )}
          </div>
          <div className="space-y-3 p-4">
            {rankedPorts.length === 0 ? (
              <div className="py-12 text-center text-[12.5px] pc-text-muted">暂无端口数据</div>
            ) : (
              rankedPorts.map((p: PortMetricItem) => {
                const bw = p.in_mbps + p.out_mbps
                const score = Math.max(bw, p.active_conns * 0.25)
                const pct =
                  score > 0 ? Math.max(6, Math.min(100, Math.round((score / maxRankScore) * 100))) : 0
                const isSelected = selectedPortKey === p.key
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => setSelectedPortKey(isSelected ? 'all' : p.key)}
                    className="block w-full cursor-pointer rounded-[8px] border p-2 text-left transition-colors"
                    style={{
                      borderColor: isSelected ? 'var(--pc-brand-border)' : 'transparent',
                      background: isSelected ? 'var(--pc-brand-soft)' : 'transparent'
                    }}
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[12.5px]">
                      <span className="flex items-center gap-2 truncate">
                        <ProtocolTag protocol={p.protocol} />
                        <strong className="truncate font-semibold pc-text">{p.listener_name}</strong>
                        <span className="mono-num text-[11.5px] pc-text-muted">{p.endpoint}</span>
                      </span>
                      <span className="mono-num whitespace-nowrap pc-text">
                        <strong>{bw.toFixed(1)} Mbps</strong>
                        <span className="pc-text-muted"> · {p.active_conns}</span>
                      </span>
                    </div>
                    <div
                      className="h-[6px] w-full overflow-hidden rounded-full"
                      style={{ background: 'var(--pc-surface-hover)' }}
                    >
                      <div
                        className="h-full rounded-full transition-all"
                        style={{ width: `${pct}%`, background: 'var(--pc-brand)' }}
                      />
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </div>
      </div>

      {/* HA Cluster Health Cards */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="alb-seg-group">
            {[
              { key: 'all' as const, label: `全部实例 (${clusters.length})` },
              { key: 'haproxy' as const, label: `HAProxy (${hapCount})` },
              { key: 'nginx' as const, label: `Nginx (${ngCount})` }
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setEngineFilter(item.key)}
                className={`alb-seg-btn ${engineFilter === item.key ? 'active' : ''}`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <Button
            size="small"
            className="sky-btn-outline"
            icon={<ReloadOutlined spin={loading} />}
            onClick={() => Promise.all([fetchMetrics(false), refreshClusters()])}
          >
            刷新
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {scopedClusters.map((r: LBClusterItem) => {
            const m = data.instances[String(r.id)]
            const inM = m ? m.in_mbps : 0
            const outM = m ? m.out_mbps : 0
            const conns = m
              ? m.active_conns
              : r.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
            const allOnline = r.node_count > 0 && r.online_node_count === r.node_count

            return (
              <div key={r.id} className="pc-cluster-card flex flex-col gap-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Link
                      to={`/load-balancers/${r.id}?tab=listeners`}
                      className="text-[15px] font-bold pc-text hover:underline"
                    >
                      {r.name}
                    </Link>
                    <SoftTag
                      tone={r.engine === 'nginx' ? 'green' : 'blue'}
                      className="mono-num"
                    >
                      {r.detected_engine_version || (r.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                    </SoftTag>
                    {r.keepalived_enabled && r.vip_address && (
                      <span className="mono-num text-[12.5px] font-semibold pc-text-sec">
                        {r.vip_address}/{r.vip_cidr}
                      </span>
                    )}
                  </div>

                  <SkylineStatus
                    status={r.node_count === 0 ? 'unknown' : allOnline ? 'online' : 'offline'}
                    text={
                      r.node_count === 0
                        ? '待接入'
                        : `${r.online_node_count}/${r.node_count} 在线`
                    }
                  />
                </div>

                {/* Compact Node Pills */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {r.nodes.length === 0 ? (
                    <div className="pc-node-tile sm:col-span-2">
                      <span className="text-[12.5px] pc-text-muted">未接入节点</span>
                    </div>
                  ) : (
                    r.nodes.map((n) => (
                      <div key={n.id} className={`pc-node-tile ${n.vip_holder ? 'is-vip' : ''}`}>
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`alb-dot ${
                              n.status === 'online' ? 'alb-dot-green' : 'alb-dot-red'
                            }`}
                          />
                          <span className="mono-num truncate text-[12.5px] font-semibold pc-text">
                            {n.address}
                          </span>
                          {r.keepalived_enabled && r.vip_address ? (
                            n.vip_holder ? (
                              <SoftTag tone="blue">主节点</SoftTag>
                            ) : (
                              <SoftTag tone="slate">备节点</SoftTag>
                            )
                          ) : (
                            <SoftTag tone="slate">独立节点</SoftTag>
                          )}
                        </div>
                        <span className="mono-num shrink-0 text-[11.5px] pc-text-muted">
                          {n.active_conns || 0} 连接
                        </span>
                      </div>
                    ))
                  )}
                </div>

                {/* Footer Metrics & Direct Links */}
                <div
                  className="flex flex-wrap items-center justify-between gap-2 pt-3"
                  style={{ borderTop: '1px solid var(--pc-border-subtle)' }}
                >
                  <div className="mono-num flex flex-wrap items-center gap-3 text-[12px] pc-text-muted">
                    <span>
                      <strong className="pc-text">{r.listener_count}</strong> 监听
                    </span>
                    <span>
                      <strong className="pc-text">{r.pool_count}</strong> 后端组
                    </span>
                    <span>
                      <span className="pc-text-success">{inM.toFixed(1)}M</span> /{' '}
                      <strong className="pc-text">{outM.toFixed(1)}M</strong>
                    </span>
                    <span>
                      <strong className="pc-text">{conns}</strong> 连接
                    </span>
                  </div>

                  <div className="whitespace-nowrap text-[12.5px]">
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/load-balancers/${r.id}?tab=listeners`)}
                    >
                      监听
                    </Button>
                    <span className="ali-sep">|</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/load-balancers/${r.id}?tab=pools`)}
                    >
                      后端组
                    </Button>
                    <span className="ali-sep">|</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => navigate(`/load-balancers/${r.id}?tab=nodes`)}
                    >
                      节点
                    </Button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
