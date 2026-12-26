import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import dayjs, { type Dayjs } from 'dayjs'
import {
  App as AntdApp,
  Button,
  DatePicker,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Spin,
  Switch,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import {
  DualAreaBandwidthChart,
  MultiLineChart,
  QpsAreaChart
} from '../components/skyline/TrafficCharts'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv,
  formatClusterCode,
  formatListenerCode,
  formatPoolCode
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { parseUtcIso } from '../utils/formatters'
import type {
  AlertEventItem,
  AlertRuleItem,
  CertExpiryAlertItem,
  NodeMetricItem,
  PortMetricItem,
  PortMetricMember,
  PortMetricsResponse,
  UnhealthyServerAlertItem
} from '../types'

type TimeRange = '5m' | '15m' | '1h' | '6h' | '24h' | '7d'

const TIME_LABELS: Record<TimeRange, string> = {
  '5m': '5分钟',
  '15m': '15分钟',
  '1h': '1小时',
  '6h': '6小时',
  '24h': '24小时',
  '7d': '7天'
}

const STEP_OPTIONS = [
  { value: 'auto', label: '粒度: 自动' },
  { value: '15', label: '粒度: 15秒' },
  { value: '60', label: '粒度: 1分钟' },
  { value: '300', label: '粒度: 5分钟' },
  { value: '900', label: '粒度: 15分钟' },
  { value: '3600', label: '粒度: 1小时' }
]

const REFRESH_OPTIONS = [
  { value: 15000, label: '刷新: 15秒' },
  { value: 30000, label: '刷新: 30秒' },
  { value: 60000, label: '刷新: 1分钟' },
  { value: 0, label: '刷新: 关闭' }
]

function formatStepLabel(stepSec?: number): string {
  if (!stepSec) return '-'
  if (stepSec < 60) return `${stepSec} 秒`
  if (stepSec < 3600) {
    return stepSec % 60 === 0 ? `${stepSec / 60} 分钟` : `${stepSec} 秒`
  }
  return stepSec % 3600 === 0 ? `${stepSec / 3600} 小时` : `${Math.round(stepSec / 60)} 分钟`
}

function formatFullDateTime(iso?: string | null): string {
  if (!iso) return '-'
  const d = parseUtcIso(iso)
  if (!d) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function buildRangePresets(): { label: string; value: [Dayjs, Dayjs] }[] {
  const now = dayjs()
  return [
    { label: '近 5 分钟', value: [now.subtract(5, 'minute'), now] },
    { label: '近 15 分钟', value: [now.subtract(15, 'minute'), now] },
    { label: '近 30 分钟', value: [now.subtract(30, 'minute'), now] },
    { label: '近 1 小时', value: [now.subtract(1, 'hour'), now] },
    { label: '近 3 小时', value: [now.subtract(3, 'hour'), now] },
    { label: '近 6 小时', value: [now.subtract(6, 'hour'), now] },
    { label: '近 12 小时', value: [now.subtract(12, 'hour'), now] },
    { label: '近 24 小时', value: [now.subtract(24, 'hour'), now] },
    { label: '今天至今', value: [now.startOf('day'), now] },
    {
      label: '昨天全天',
      value: [now.subtract(1, 'day').startOf('day'), now.subtract(1, 'day').endOf('day')]
    },
    { label: '近 3 天', value: [now.subtract(3, 'day'), now] },
    { label: '近 7 天', value: [now.subtract(7, 'day'), now] }
  ]
}

const ALERT_METRIC_OPTIONS = [
  { value: 'node_offline', label: '节点离线数量 (台)', defaultOp: '>=', defaultThreshold: 1 },
  { value: 'backend_unhealthy', label: '异常后端服务器数 (台)', defaultOp: '>=', defaultThreshold: 1 },
  { value: 'config_drift', label: '配置漂移节点数 (台)', defaultOp: '>=', defaultThreshold: 1 },
  { value: 'cpu_pct', label: '节点 CPU 使用率 (%)', defaultOp: '>=', defaultThreshold: 85 },
  { value: 'mem_pct', label: '节点内存使用率 (%)', defaultOp: '>=', defaultThreshold: 85 },
  { value: 'conntrack_pct', label: 'Conntrack 占用率 (%)', defaultOp: '>=', defaultThreshold: 80 },
  { value: 'fd_pct', label: '进程文件句柄占用率 (%)', defaultOp: '>=', defaultThreshold: 80 },
  { value: 'err_5xx', label: '单周期 5xx 响应数 (次)', defaultOp: '>=', defaultThreshold: 10 },
  { value: 'rtime_ms', label: '后端真实响应耗时 (ms)', defaultOp: '>=', defaultThreshold: 1000 },
  { value: 'cert_expire_days', label: 'SSL 证书剩余天数 (天)', defaultOp: '<=', defaultThreshold: 15 }
]

const EVENT_TYPE_LABELS: Record<string, string> = {
  threshold: '阈值告警',
  vip_failover: 'VIP 主备切换',
  config_drift: '配置漂移',
  node_offline: '节点离线',
  cert_expiring: '证书临期'
}

const SEVERITY_LABELS: Record<string, string> = {
  critical: '严重',
  warning: '警告',
  info: '提示'
}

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

function seriesStats(arr: number[], digits = 0): { peak: string; avg: string } {
  if (!arr || arr.length === 0) return { peak: '0', avg: '0' }
  const maxV = Math.max(...arr)
  const avgV = arr.reduce((a, b) => a + b, 0) / arr.length
  return {
    peak: digits > 0 ? maxV.toFixed(digits) : String(Math.round(maxV)),
    avg: digits > 0 ? avgV.toFixed(digits) : String(Math.round(avgV))
  }
}

function formatCheckedTime(iso: string | null): string {
  if (!iso) return '-'
  const d = parseUtcIso(iso)
  if (!d) return iso.slice(0, 19).replace('T', ' ')
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`
}

function getEndpointPort(ep: string): number {
  const idx = (ep || '').lastIndexOf(':')
  const seg = idx >= 0 ? ep.slice(idx + 1) : ''
  const n = Number.parseInt(seg, 10)
  return Number.isNaN(n) ? 0 : n
}

function getEndpointHost(ep: string): string {
  const raw = (ep || '').trim()
  const idx = raw.lastIndexOf(':')
  if (idx <= 0) return raw || '-'
  return raw.slice(0, idx)
}

export const PortMonitorPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { hasPerm, hasAnyPerm } = useAuth()
  const { clusters, refreshClusters } = useCluster()

  const canCreateLB = hasPerm('lb:create')
  const canCollect = hasAnyPerm('node:manage', 'lb:create')
  const canManageAlerts = hasAnyPerm('notify:manage', 'lb:create')
  const canAckEvents = hasAnyPerm('notify:manage', 'node:manage', 'lb:create', 'pool:traffic', 'listener:write')

  const clusterFilter = searchParams.get('cluster_id') || 'all'
  const [timeRange, setTimeRange] = useState<TimeRange>('1h')
  const [customWindow, setCustomWindow] = useState<{ start: string; end: string } | null>(null)
  const [pickerValue, setPickerValue] = useState<[Dayjs, Dayjs]>(() => [
    dayjs().subtract(1, 'hour'),
    dayjs()
  ])
  const [pickerOpen, setPickerOpen] = useState<boolean>(false)
  const [stepOption, setStepOption] = useState<string>('auto')
  const [refreshMs, setRefreshMs] = useState<number>(15000)
  const [syncedHoverIdx, setSyncedHoverIdx] = useState<number | null>(null)
  const [drawerHoverIdx, setDrawerHoverIdx] = useState<number | null>(null)

  const [selectedPortKey, setSelectedPortKey] = useState<string>('all')
  const [inspectPortKey, setInspectPortKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<string>('ports')
  const [keyword, setKeyword] = useState('')
  const [healthFilter, setHealthFilter] = useState<'all' | 'unhealthy'>('all')

  const [data, setData] = useState<PortMetricsResponse | null>(null)
  const [counts, setCounts] = useState<DashboardCounts | null>(null)
  const [alertRules, setAlertRules] = useState<AlertRuleItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [collecting, setCollecting] = useState<boolean>(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // Alert Rule Create / Edit Drawer
  const [ruleDrawerOpen, setRuleDrawerOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<AlertRuleItem | null>(null)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [evaluatingAlerts, setEvaluatingAlerts] = useState(false)
  const [ruleForm] = Form.useForm()
  const reqSeqRef = useRef(0)

  const fetchMetrics = useCallback(
    async (silent = false) => {
      const seq = ++reqSeqRef.current
      if (!silent) setLoading(true)
      try {
        const params: Record<string, string> = {}
        if (customWindow) {
          params.range = 'custom'
          params.start = customWindow.start
          params.end = customWindow.end
        } else {
          params.range = timeRange
        }
        if (stepOption !== 'auto') params.step_sec = stepOption
        if (clusterFilter !== 'all') params.cluster_id = clusterFilter

        const [mRes, sRes, rRes] = await Promise.all([
          api.get<PortMetricsResponse>('/metrics/ports', { params }),
          api.get<{ counts: DashboardCounts }>('/dashboard/summary', { _silentError: true } as any).catch(() => null),
          api.get<AlertRuleItem[]>('/monitoring/alert-rules', { _silentError: true } as any).catch(() => null)
        ])
        if (seq !== reqSeqRef.current) return
        setData(mRes.data)
        if (!customWindow && mRes.data.effective_start && mRes.data.effective_end) {
          setPickerValue([dayjs(mRes.data.effective_start), dayjs(mRes.data.effective_end)])
        }
        if (sRes?.data?.counts) setCounts(sRes.data.counts)
        if (rRes?.data) setAlertRules(rRes.data)
      } finally {
        if (!silent && seq === reqSeqRef.current) setLoading(false)
      }
    },
    [timeRange, customWindow, stepOption, clusterFilter]
  )

  useEffect(() => {
    fetchMetrics(false)
    if (refreshMs <= 0 || customWindow !== null) {
      return undefined
    }
    const timer = window.setInterval(() => {
      fetchMetrics(true)
    }, refreshMs)
    return () => window.clearInterval(timer)
  }, [fetchMetrics, refreshMs, customWindow])

  const handleSelectQuickRange = (r: TimeRange) => {
    setCustomWindow(null)
    setTimeRange(r)
    setSyncedHoverIdx(null)
    setDrawerHoverIdx(null)
  }

  const handleRangePickerChange = (dates: [Dayjs | null, Dayjs | null] | null) => {
    if (!dates || !dates[0] || !dates[1]) return
    const [s, e] = dates
    const diffMs = e.valueOf() - s.valueOf()
    if (diffMs <= 0) {
      message.warning('结束时间必须晚于开始时间')
      return
    }
    if (diffMs > 7 * 24 * 3600 * 1000) {
      message.warning('单次查询时间跨度不能超过 7 天')
      return
    }
    setPickerValue([s, e])
    setCustomWindow({ start: s.toISOString(), end: e.toISOString() })
    setSyncedHoverIdx(null)
    setDrawerHoverIdx(null)
  }

  const handleBrushZoom = useCallback((startIso: string, endIso: string) => {
    const s = new Date(startIso).getTime()
    const e = new Date(endIso).getTime()
    if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return
    const nowMs = Date.now()
    let nextStart = s
    let nextEnd = e
    if (nextEnd - nextStart < 30000) {
      nextEnd = Math.min(nowMs, nextStart + 30000)
      if (nextEnd - nextStart < 30000) {
        nextStart = Math.max(0, nextEnd - 30000)
      }
    }
    const adjStart = new Date(nextStart).toISOString()
    const adjEnd = new Date(nextEnd).toISOString()
    setPickerValue([dayjs(adjStart), dayjs(adjEnd)])
    setCustomWindow({ start: adjStart, end: adjEnd })
    setSyncedHoverIdx(null)
    setDrawerHoverIdx(null)
  }, [])

  const handleZoomOut = () => {
    if (!data?.effective_start || !data?.effective_end) return
    const s = new Date(data.effective_start).getTime()
    const e = new Date(data.effective_end).getTime()
    const span = Math.max(e - s, 60000)
    const nowMs = Date.now()
    const maxSpan = 7 * 24 * 3600 * 1000
    const nextSpan = Math.min(span * 2, maxSpan)
    const mid = (s + e) / 2
    let nextEnd = Math.min(nowMs, Math.round(mid + nextSpan / 2))
    let nextStart = Math.max(nowMs - maxSpan, nextEnd - nextSpan)
    if (nextEnd <= nextStart) {
      nextEnd = nowMs
      nextStart = nowMs - 3600000
    }
    const startIso = new Date(nextStart).toISOString()
    const endIso = new Date(nextEnd).toISOString()
    setPickerValue([dayjs(startIso), dayjs(endIso)])
    setCustomWindow({ start: startIso, end: endIso })
  }

  const rangePresets = useMemo(
    () => buildRangePresets(),
    [pickerOpen, data?.effective_end]
  )

  const disabledRangeDate = useCallback((current: Dayjs) => {
    if (!current) return false
    const now = dayjs()
    return current.isAfter(now.endOf('day')) || current.isBefore(now.subtract(7, 'day').startOf('day'))
  }, [])

  const handleCollectNow = async () => {
    setCollecting(true)
    try {
      const res = await api.post<{ probed_nodes: number }>('/metrics/ports/collect')
      message.success(`已完成 ${res.data.probed_nodes} 台节点全维度实时采样`)
      await Promise.all([fetchMetrics(true), refreshClusters()])
    } finally {
      setCollecting(false)
    }
  }

  const handleSaveRule = async (values: any) => {
    setRuleSaving(true)
    try {
      const payload = {
        name: values.name,
        metric_key: values.metric_key,
        operator: values.operator,
        threshold: values.threshold,
        severity: values.severity,
        cluster_id: values.cluster_id || null,
        cooldown_minutes: values.cooldown_minutes || 10,
        notify_enabled: Boolean(values.notify_enabled)
      }
      if (editingRule) {
        await api.put(`/monitoring/alert-rules/${editingRule.id}`, payload)
        message.success('告警规则已更新')
      } else {
        await api.post('/monitoring/alert-rules', { ...payload, enabled: true })
        message.success('告警规则已创建')
      }
      setRuleDrawerOpen(false)
      setEditingRule(null)
      ruleForm.resetFields()
      await fetchMetrics(true)
    } finally {
      setRuleSaving(false)
    }
  }

  const handleToggleRule = async (rule: AlertRuleItem, enabled: boolean) => {
    await api.put(`/monitoring/alert-rules/${rule.id}`, { enabled })
    message.success(enabled ? '规则已启用' : '规则已停用')
    await fetchMetrics(true)
  }

  const handleDeleteRule = async (id: number) => {
    await api.delete(`/monitoring/alert-rules/${id}`)
    message.success('告警规则已删除')
    await fetchMetrics(true)
  }

  const handleEvaluateRulesNow = async () => {
    setEvaluatingAlerts(true)
    try {
      const res = await api.post<{ triggered_count: number }>('/monitoring/alert-rules/evaluate')
      message.success(
        res.data.triggered_count > 0
          ? `巡检完成，触发 ${res.data.triggered_count} 条新告警事件`
          : '巡检完成，当前未触发新阈值告警'
      )
      await fetchMetrics(true)
    } finally {
      setEvaluatingAlerts(false)
    }
  }

  const handleAckEvent = async (id: number) => {
    await api.post(`/monitoring/alert-events/${id}/ack`)
    message.success('事件已确认')
    await fetchMetrics(true)
  }

  const handleAckAllEvents = async () => {
    await api.post('/monitoring/alert-events/ack-all', null, {
      params: clusterFilter !== 'all' ? { cluster_id: clusterFilter } : undefined
    })
    message.success('事件已标记确认')
    await fetchMetrics(true)
  }

  const ports = data?.ports || []
  const nodes = data?.nodes || []
  const unhealthyServers = data?.unhealthy_servers || []
  const certsExpiring = data?.certs_expiring || []
  const alertEvents = data?.alert_events || []

  useEffect(() => {
    if (selectedPortKey !== 'all' && ports.length > 0 && !ports.some((p) => p.key === selectedPortKey)) {
      setSelectedPortKey('all')
    }
  }, [ports, selectedPortKey])

  const inspectPort = useMemo(
    () => (inspectPortKey ? ports.find((p) => p.key === inspectPortKey) || null : null),
    [ports, inspectPortKey]
  )

  const activeView = useMemo(() => {
    if (selectedPortKey !== 'all') {
      const found = ports.find((p) => p.key === selectedPortKey)
      if (found) {
        return {
          titleSuffix: ` · ${found.listener_name} (${found.endpoint})`,
          inMbps: found.in_mbps,
          outMbps: found.out_mbps,
          qps: found.qps,
          cps: found.cps ?? 0,
          conns: found.active_conns,
          h2xx: found.hrsp_2xx ?? 0,
          h4xx: found.hrsp_4xx ?? 0,
          err5xx: found.err_5xx,
          connErrors: found.conn_errors ?? 0,
          retries: found.retries ?? 0,
          queueCur: found.queue_cur ?? 0,
          ctimeMs: found.ctime_ms ?? 0,
          rtimeMs: found.rtime_ms ?? 0,
          ttimeMs: found.ttime_ms ?? 0,
          avgRtMs: found.avg_rt_ms ?? 0,
          okRate: found.ok_rate,
          inSeries: found.in_series,
          outSeries: found.out_series,
          qpsSeries: found.qps_series,
          cpsSeries: found.cps_series || [0, 0],
          connsSeries: found.conns_series || [0, 0],
          h2xxSeries: found.hrsp_2xx_series || [0, 0],
          h4xxSeries: found.hrsp_4xx_series || [0, 0],
          errSeries: found.err_5xx_series || [0, 0],
          econSeries: found.conn_errors_series || [0, 0],
          wretrSeries: found.retries_series || [0, 0],
          qcurSeries: found.queue_cur_series || [0, 0],
          ctimeSeries: found.ctime_series || [0, 0],
          rtimeSeries: found.rtime_series || [0, 0],
          ttimeSeries: found.ttime_series || [0, 0]
        }
      }
    }
    const sm = data?.summary
    return {
      titleSuffix: '',
      inMbps: sm?.in_mbps ?? 0,
      outMbps: sm?.out_mbps ?? 0,
      qps: sm?.qps ?? 0,
      cps: sm?.cps ?? 0,
      conns: sm?.active_conns ?? 0,
      h2xx: sm?.hrsp_2xx ?? 0,
      h4xx: sm?.hrsp_4xx ?? 0,
      err5xx: sm?.err_5xx ?? 0,
      connErrors: sm?.conn_errors ?? 0,
      retries: sm?.retries ?? 0,
      queueCur: sm?.queue_cur ?? 0,
      ctimeMs: sm?.avg_ctime_ms ?? 0,
      rtimeMs: sm?.avg_rtime_ms ?? 0,
      ttimeMs: sm?.avg_ttime_ms ?? 0,
      avgRtMs: sm?.avg_rt_ms ?? 0,
      okRate: sm?.ok_rate || '100%',
      inSeries: sm?.in_series || [0, 0],
      outSeries: sm?.out_series || [0, 0],
      qpsSeries: sm?.qps_series || [0, 0],
      cpsSeries: sm?.cps_series || [0, 0],
      connsSeries: sm?.conns_series || [0, 0],
      h2xxSeries: sm?.hrsp_2xx_series || [0, 0],
      h4xxSeries: sm?.hrsp_4xx_series || [0, 0],
      errSeries: sm?.err_5xx_series || [0, 0],
      econSeries: sm?.conn_errors_series || [0, 0],
      wretrSeries: sm?.retries_series || [0, 0],
      qcurSeries: sm?.queue_cur_series || [0, 0],
      ctimeSeries: sm?.ctime_series || [0, 0],
      rtimeSeries: sm?.rtime_series || [0, 0],
      ttimeSeries: sm?.ttime_series || [0, 0]
    }
  }, [data, ports, selectedPortKey])

  const scopedClusters = useMemo(
    () =>
      clusterFilter === 'all'
        ? clusters
        : clusters.filter((c) => String(c.id) === String(clusterFilter)),
    [clusters, clusterFilter]
  )

  const totalNodes = scopedClusters.reduce((s, c) => s + c.node_count, 0)
  const onlineNodes = scopedClusters.reduce((s, c) => s + c.online_node_count, 0)
  const driftNodes = nodes.filter((n) => n.drift_detected).length
  const maxCpuPct = nodes.length > 0 ? Math.max(...nodes.map((n) => n.cpu_pct || 0)) : 0
  const maxMemPct = nodes.length > 0 ? Math.max(...nodes.map((n) => n.mem_pct || 0)) : 0

  const memberHealth = useMemo(() => {
    const targetPorts =
      selectedPortKey !== 'all' ? ports.filter((p) => p.key === selectedPortKey) : ports
    const seen = new Map<number, boolean>()
    targetPorts.forEach((p) => {
      p.members.forEach((m) => {
        const st = (m.status || '').toUpperCase()
        const ok = !st.startsWith('DOWN') && !st.startsWith('MAINT')
        seen.set(m.id, ok)
      })
    })
    if (seen.size > 0 || selectedPortKey !== 'all') {
      let okCount = 0
      seen.forEach((v) => {
        if (v) okCount += 1
      })
      return { total: seen.size, healthy: okCount, down: seen.size - okCount }
    }
    const tot = counts?.total_servers ?? 0
    const rdy = counts?.ready_servers ?? 0
    return { total: tot, healthy: rdy, down: Math.max(0, tot - rdy) }
  }, [ports, selectedPortKey, counts])

  const filteredPorts = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return [...ports]
      .filter((p) => {
        if (healthFilter === 'unhealthy') {
          const hasDown = p.members.some((m) => {
            const st = (m.status || '').toUpperCase()
            return st.startsWith('DOWN') || st.startsWith('MAINT')
          })
          if (!hasDown && p.err_5xx === 0 && (p.conn_errors || 0) === 0) return false
        }
        if (!kw) return true
        const code = formatListenerCode(p.engine, p.listener_id, getEndpointPort(p.endpoint))
        return (
          code.includes(kw) ||
          p.listener_name.toLowerCase().includes(kw) ||
          p.endpoint.toLowerCase().includes(kw) ||
          p.cluster_name.toLowerCase().includes(kw) ||
          (p.pool_name || '').toLowerCase().includes(kw)
        )
      })
      .sort(
        (a, b) =>
          b.active_conns +
          (b.in_mbps + b.out_mbps) * 10 -
          (a.active_conns + (a.in_mbps + a.out_mbps) * 10)
      )
  }, [ports, keyword, healthFilter])

  const pagedPorts = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filteredPorts.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filteredPorts.slice(start, start + pageSize)
  }, [filteredPorts, page, pageSize])

  const bwStats = useMemo(() => {
    const totalSeries = activeView.inSeries.map((v, i) => v + (activeView.outSeries[i] || 0))
    return seriesStats(totalSeries, 2)
  }, [activeView.inSeries, activeView.outSeries])
  const connStats = useMemo(() => seriesStats(activeView.connsSeries, 0), [activeView.connsSeries])
  const cpsStats = useMemo(() => seriesStats(activeView.cpsSeries, 0), [activeView.cpsSeries])
  const qpsStats = useMemo(() => seriesStats(activeView.qpsSeries, 0), [activeView.qpsSeries])
  const rtimeStats = useMemo(() => seriesStats(activeView.rtimeSeries, 0), [activeView.rtimeSeries])

  const handleExport = () => {
    exportRowsToCsv(
      'openlb_full_monitor',
      [
        '监听ID',
        '监听名称',
        '协议',
        '监听端点',
        '所属实例',
        '入带宽(Mbps)',
        '出带宽(Mbps)',
        '活跃连接',
        'CPS',
        'QPS',
        '2xx',
        '4xx',
        '5xx',
        '连接失败',
        '重试',
        '排队',
        '真实响应耗时(ms)',
        '探活RT(ms)'
      ],
      filteredPorts.map((p) => [
        formatListenerCode(p.engine, p.listener_id, getEndpointPort(p.endpoint)),
        p.listener_name,
        p.protocol.toUpperCase(),
        p.endpoint,
        p.cluster_name,
        p.in_mbps.toFixed(2),
        p.out_mbps.toFixed(2),
        p.active_conns,
        p.cps ?? 0,
        p.qps,
        p.hrsp_2xx ?? 0,
        p.hrsp_4xx ?? 0,
        p.err_5xx,
        p.conn_errors ?? 0,
        p.retries ?? 0,
        p.queue_cur ?? 0,
        p.rtime_ms ?? 0,
        p.avg_rt_ms ?? 0
      ])
    )
  }

  if (loading && !data) {
    return (
      <div className="flex min-h-[280px] items-center justify-center">
        <Spin />
      </div>
    )
  }

  if (!data || clusters.length === 0) {
    return (
      <div>
        <XConsolePageHeader crumb="流量与端口监控" title="流量与端口监控" />
        <div
          className="flex flex-col items-center justify-center px-6 py-20 text-center"
          style={{ border: '1px solid var(--pc-border)' }}
        >
          <div className="mb-4 text-[13px]" style={{ color: 'var(--pc-text-secondary)' }}>
            暂无负载均衡实例
          </div>
          {canCreateLB && (
            <Button type="primary" onClick={() => navigate('/load-balancers?create=1')}>
              创建实例
            </Button>
          )}
        </div>
      </div>
    )
  }

  const totalBw = activeView.inMbps + activeView.outMbps
  const expiringCertsCount = data.summary.expiring_certs ?? 0
  const unackAlertsCount = data.summary.unack_alerts ?? 0

  return (
    <div>
      <XConsolePageHeader crumb="流量与端口监控" title="流量与端口监控" />

      {/* XConsole Monitor Resource Toolbar */}
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          <Select
            showSearch
            popupMatchSelectWidth={false}
            notFoundContent="无匹配实例"
            value={clusterFilter}
            style={{ width: 196 }}
            filterOption={(input, option) => {
              const kw = input.trim().toLowerCase()
              if (!kw) return true
              const hay = String((option as any)?.searchText || option?.label || '').toLowerCase()
              return kw.split(/\s+/).every((part) => hay.includes(part))
            }}
            onChange={(val) => {
              setSelectedPortKey('all')
              setPage(1)
              if (val === 'all') setSearchParams({})
              else setSearchParams({ cluster_id: val })
            }}
            options={[
              {
                value: 'all',
                label: `全部实例 (${clusters.length})`,
                searchText: `全部实例 all ${clusters.length}`
              },
              ...clusters.map((c) => ({
                value: String(c.id),
                label: `${c.name} (${c.vip_address || c.engine.toUpperCase()})`,
                searchText: [
                  formatClusterCode(c.engine, c.id),
                  c.name,
                  c.engine,
                  c.vip_address,
                  ...(c.vip_addresses || []),
                  ...(c.nodes || []).map((n) => `${n.name} ${n.address}`)
                ]
                  .filter(Boolean)
                  .join(' ')
              }))
            ]}
          />

          <Select
            showSearch
            popupMatchSelectWidth={false}
            notFoundContent="无匹配监听端口"
            value={selectedPortKey}
            style={{ width: 248 }}
            filterOption={(input, option) => {
              const kw = input.trim().toLowerCase()
              if (!kw) return true
              const hay = String((option as any)?.searchText || option?.label || '').toLowerCase()
              return kw.split(/\s+/).every((part) => hay.includes(part))
            }}
            onChange={(val) => setSelectedPortKey(val)}
            options={[
              {
                value: 'all',
                label: `全部监听端口 (${ports.length})`,
                searchText: `全部监听端口 all ${ports.length}`
              },
              ...ports.map((p) => ({
                value: p.key,
                label: `${p.listener_name} (${p.endpoint})`,
                searchText: [
                  formatListenerCode(p.engine, p.listener_id, getEndpointPort(p.endpoint)),
                  p.listener_name,
                  p.endpoint,
                  p.protocol,
                  p.cluster_name,
                  p.pool_name
                ]
                  .filter(Boolean)
                  .join(' ')
              }))
            ]}
          />

          <Select
            value={stepOption}
            style={{ width: 122 }}
            onChange={(val) => setStepOption(val)}
            options={STEP_OPTIONS}
          />

          <Select
            value={refreshMs}
            style={{ width: 118 }}
            onChange={(val) => setRefreshMs(val)}
            options={REFRESH_OPTIONS}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={() => {
            fetchMetrics(false)
            refreshClusters()
          }}
          refreshing={loading}
          onExport={handleExport}
          extra={
            canCollect && (
              <Button loading={collecting} onClick={handleCollectNow}>
                节点立即采样
              </Button>
            )
          }
        />
      </div>

      {/* Grafana-style Precision Date-Time Range Bar (MM-DD HH:mm:ss) */}
      <div className="xc-timebar">
        <div className="xc-timebar-group">
          <div className="xc-seg-group">
            {(['5m', '15m', '1h', '6h', '24h', '7d'] as TimeRange[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => handleSelectQuickRange(r)}
                className={`xc-seg-btn ${!customWindow && timeRange === r ? 'active' : ''}`}
              >
                {TIME_LABELS[r]}
              </button>
            ))}
          </div>

          <DatePicker.RangePicker
            className="xc-range-picker mono-num"
            popupClassName="xc-range-picker-popup"
            allowClear={false}
            placeholder={['', '']}
            separator="至"
            format="YYYY-MM-DD HH:mm:ss"
            showTime={{ format: 'HH:mm:ss' }}
            needConfirm
            presets={rangePresets}
            disabledDate={disabledRangeDate}
            value={pickerValue}
            open={pickerOpen}
            onOpenChange={(open) => setPickerOpen(open)}
            onChange={handleRangePickerChange}
          />
        </div>

        <div className="xc-timebar-group">
          {customWindow && (
            <>
              <Button size="small" onClick={handleZoomOut}>
                缩小 2x
              </Button>
              <Button size="small" onClick={() => handleSelectQuickRange(timeRange)}>
                恢复实时
              </Button>
            </>
          )}
          <span className="mono-num text-[11.5px]" style={{ color: 'var(--pc-text-muted)' }}>
            {customWindow
              ? '历史定位（自动刷新已暂停）'
              : refreshMs > 0
                ? `实时滚动 · 每 ${refreshMs / 1000}s 同步`
                : '手动刷新'}
          </span>
        </div>
      </div>

      {/* 5-Column Full-Stack CloudMonitor KPI Strip */}
      <div className="xc-kpi-strip">
        <div className="xc-kpi-cell">
          <div className="mb-1 text-[12px]" style={{ color: 'var(--pc-text-muted)' }}>
            节点在线 / 最高资源水位
          </div>
          <div className="text-[20px] font-medium leading-[26px]" style={{ color: 'var(--pc-text-strong)' }}>
            <span className="mono-num">
              {onlineNodes}/{totalNodes}
            </span>
            <span className="ml-1.5 text-[12px] font-normal" style={{ color: 'var(--pc-text-secondary)' }}>
              在线 ({scopedClusters.length} 实例)
            </span>
          </div>
          <div className="mono-num mt-1 text-[11.5px]" style={{ color: driftNodes > 0 ? 'var(--pc-warn)' : 'var(--pc-text-muted)' }}>
            CPU {maxCpuPct.toFixed(1)}% · 内存 {maxMemPct.toFixed(1)}%
            {driftNodes > 0 ? ` · ${driftNodes} 漂移` : ''}
          </div>
        </div>

        <div className="xc-kpi-cell">
          <div className="mb-1 text-[12px]" style={{ color: 'var(--pc-text-muted)' }}>
            吞吐带宽 / 活跃并发 / CPS
          </div>
          <div className="text-[20px] font-medium leading-[26px]" style={{ color: 'var(--pc-text-strong)' }}>
            <span className="mono-num">{totalBw.toFixed(2)}</span>
            <span className="ml-1.5 text-[12px] font-normal" style={{ color: 'var(--pc-text-secondary)' }}>
              Mbps · <span className="mono-num">{activeView.conns}</span> 连接
            </span>
          </div>
          <div className="mono-num mt-1 text-[11.5px]" style={{ color: 'var(--pc-text-muted)' }}>
            带宽峰值 {bwStats.peak} · 新建 {activeView.cps} CPS
          </div>
        </div>

        <div className="xc-kpi-cell">
          <div className="mb-1 text-[12px]" style={{ color: 'var(--pc-text-muted)' }}>
            请求速率 / HTTP 状态码
          </div>
          <div className="text-[20px] font-medium leading-[26px]" style={{ color: 'var(--pc-text-strong)' }}>
            <span className="mono-num">{activeView.qps}</span>
            <span className="ml-1.5 text-[12px] font-normal" style={{ color: 'var(--pc-text-secondary)' }}>
              QPS · 可用率 {activeView.okRate}
            </span>
          </div>
          <div
            className="mono-num mt-1 text-[11.5px]"
            style={{ color: activeView.err5xx > 0 ? 'var(--pc-danger)' : 'var(--pc-text-muted)' }}
          >
            2xx {activeView.h2xx} / 4xx {activeView.h4xx} / 5xx {activeView.err5xx}
          </div>
        </div>

        <div className="xc-kpi-cell">
          <div className="mb-1 text-[12px]" style={{ color: 'var(--pc-text-muted)' }}>
            真实业务耗时 / 失败与排队
          </div>
          <div className="text-[20px] font-medium leading-[26px]" style={{ color: 'var(--pc-text-strong)' }}>
            <span className="mono-num">
              {activeView.rtimeMs > 0 ? activeView.rtimeMs : activeView.avgRtMs}
            </span>
            <span className="ml-1.5 text-[12px] font-normal" style={{ color: 'var(--pc-text-secondary)' }}>
              ms ({activeView.rtimeMs > 0 ? '业务响应' : '探活 RT'})
            </span>
          </div>
          <div
            className="mono-num mt-1 text-[11.5px]"
            style={{
              color:
                activeView.connErrors > 0 || activeView.queueCur > 0
                  ? 'var(--pc-danger)'
                  : 'var(--pc-text-muted)'
            }}
          >
            建连 {activeView.ctimeMs}ms · 失败 {activeView.connErrors} · 重试 {activeView.retries} · 排队{' '}
            {activeView.queueCur}
          </div>
        </div>

        <div className="xc-kpi-cell">
          <div className="mb-1 text-[12px]" style={{ color: 'var(--pc-text-muted)' }}>
            后端健康 / 证书与告警
          </div>
          <div className="text-[20px] font-medium leading-[26px]" style={{ color: 'var(--pc-text-strong)' }}>
            <span className="mono-num">
              {memberHealth.healthy}/{memberHealth.total}
            </span>
            <span
              className="ml-1.5 text-[12px] font-normal"
              style={{
                color: memberHealth.down > 0 ? 'var(--pc-danger)' : 'var(--pc-text-secondary)'
              }}
            >
              {memberHealth.down > 0 ? `${memberHealth.down} 台异常` : '全部健康'}
            </span>
          </div>
          <div
            className="mono-num mt-1 text-[11.5px]"
            style={{
              color:
                expiringCertsCount > 0 || unackAlertsCount > 0
                  ? 'var(--pc-warn)'
                  : 'var(--pc-text-muted)'
            }}
          >
            临期证书 {expiringCertsCount} · 未确认事件 {unackAlertsCount}
          </div>
        </div>
      </div>

      {/* Active Precision Time Window Metadata Bar */}
      <div className="xc-window-meta">
        <span className="mono-num">
          时间窗口：{formatFullDateTime(data.effective_start)} ~{' '}
          {formatFullDateTime(data.effective_end)} · 采样粒度 {formatStepLabel(data.step_sec)} (
          {data.bucket_count ?? data.time_labels.length} 个点)
        </span>
        <span>在任意图表上按住鼠标左键横向拖动，可框选放大至精确秒级区间；悬停多图同步联动</span>
      </div>

      {/* 3x2 Full-Stack CloudMonitor Thin-Line Charts Matrix */}
      <div className="mb-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 1. Bandwidth */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              网络吞吐带宽 (Mbps){activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="mono-num" style={{ color: 'var(--pc-text-muted)' }}>
                峰值 {bwStats.peak} / 均值 {bwStats.avg}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#0064c8]" />
                出方向
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#1e8e3e]" />
                入方向
              </span>
            </div>
          </div>
          <DualAreaBandwidthChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            inSeries={activeView.inSeries}
            outSeries={activeView.outSeries}
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
          />
        </div>

        {/* 2. Active Conns + CPS */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              活跃并发连接与新建速率 (CPS){activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="mono-num" style={{ color: 'var(--pc-text-muted)' }}>
                并发峰值 {connStats.peak} / CPS 峰值 {cpsStats.peak}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#0064c8]" />
                并发
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#1e8e3e]" />
                CPS
              </span>
            </div>
          </div>
          <MultiLineChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
            seriesList={[
              { label: '活跃并发', data: activeView.connsSeries, color: '#0064c8' },
              { label: '新建连接(CPS)', data: activeView.cpsSeries, color: '#1e8e3e', dashed: true }
            ]}
          />
        </div>

        {/* 3. QPS */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              每秒请求速率 (QPS){activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="mono-num" style={{ color: 'var(--pc-text-muted)' }}>
                峰值 {qpsStats.peak} / 均值 {qpsStats.avg}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#1e8e3e]" />
                请求速率
              </span>
            </div>
          </div>
          <QpsAreaChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            series={activeView.qpsSeries}
            color="#1e8e3e"
            metricLabel="请求速率"
            unit=" QPS"
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
          />
        </div>

        {/* 4. HTTP Status Codes 2xx / 4xx / 5xx */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              HTTP 状态码趋势 (2xx / 4xx / 5xx){activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#1e8e3e]" />
                2xx
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#d97706]" />
                4xx
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#d93026]" />
                5xx
              </span>
            </div>
          </div>
          <MultiLineChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
            seriesList={[
              { label: '2xx', data: activeView.h2xxSeries, color: '#1e8e3e' },
              { label: '4xx', data: activeView.h4xxSeries, color: '#d97706' },
              { label: '5xx', data: activeView.errSeries, color: '#d93026' }
            ]}
          />
        </div>

        {/* 5. Real Business Latencies (ctime / rtime / ttime) */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              真实业务请求耗时 (ms){activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="mono-num" style={{ color: 'var(--pc-text-muted)' }}>
                响应峰值 {rtimeStats.peak} ms
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#0064c8]" />
                总耗时
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#d97706]" />
                后端响应
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#888888]" />
                建连
              </span>
            </div>
          </div>
          <MultiLineChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
            seriesList={[
              { label: '总耗时(ttime)', data: activeView.ttimeSeries, color: '#0064c8', unit: ' ms' },
              { label: '后端响应(rtime)', data: activeView.rtimeSeries, color: '#d97706', unit: ' ms' },
              { label: '建连(ctime)', data: activeView.ctimeSeries, color: '#888888', dashed: true, unit: ' ms' }
            ]}
          />
        </div>

        {/* 6. Backend Errors, Retries & Queue */}
        <div className="xc-chart-box">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
              连接失败 / 重试 / 请求排队趋势{activeView.titleSuffix}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--pc-text-secondary)' }}>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#d93026]" />
                连接失败
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#d97706]" />
                重试
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block h-[2px] w-[10px] bg-[#0064c8]" />
                当前排队
              </span>
            </div>
          </div>
          <MultiLineChart
            labels={data.time_labels}
            fullLabels={data.time_full_labels}
            isoPoints={data.time_iso_points}
            activeHoverIdx={syncedHoverIdx}
            onHoverChange={setSyncedHoverIdx}
            onBrushZoom={handleBrushZoom}
            seriesList={[
              { label: '连接失败(econ)', data: activeView.econSeries, color: '#d93026' },
              { label: '重试(wretr)', data: activeView.wretrSeries, color: '#d97706' },
              { label: '排队(qcur)', data: activeView.qcurSeries, color: '#0064c8', dashed: true }
            ]}
          />
        </div>
      </div>

      {/* 5-Tab Full-Stack Observability Views */}
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'ports',
            label: `监听端口监控 (${ports.length})`,
            children: (
              <div>
                <div className="xc-toolbar">
                  <div className="xc-toolbar-left">
                    <XConsoleSearchGroup
                      fields={[{ value: 'all', label: '模糊搜索' }]}
                      value={keyword}
                      onChange={(v) => {
                        setKeyword(v)
                        setPage(1)
                      }}
                      width={220}
                    />
                    <Select
                      value={healthFilter}
                      onChange={(v) => {
                        setHealthFilter(v)
                        setPage(1)
                      }}
                      style={{ width: 140 }}
                      options={[
                        { value: 'all', label: '全部健康状态' },
                        { value: 'unhealthy', label: '仅看存在异常' }
                      ]}
                    />
                    {selectedPortKey !== 'all' && (
                      <Button size="small" onClick={() => setSelectedPortKey('all')}>
                        恢复全部端口汇总图表
                      </Button>
                    )}
                  </div>
                </div>

                <Table<PortMetricItem>
                  rowKey="key"
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                  dataSource={pagedPorts}
                  locale={{ emptyText: '暂无监听端口监控数据' }}
                  columns={[
                    {
                      title: '监听ID/名称',
                      render: (_, r) => (
                        <div>
                          <button
                            type="button"
                            className="xc-link mono-num"
                            onClick={() => setInspectPortKey(r.key)}
                          >
                            {formatListenerCode(r.engine, r.listener_id, getEndpointPort(r.endpoint))}
                          </button>
                          <div className="xc-cell-sub">{r.listener_name}</div>
                        </div>
                      )
                    },
                    {
                      title: '协议/端口',
                      render: (_, r) => (
                        <span className="mono-num">
                          {r.protocol.toUpperCase()} : {getEndpointPort(r.endpoint)}
                        </span>
                      )
                    },
                    {
                      title: '所属实例/VIP',
                      render: (_, r) => {
                        const host = getEndpointHost(r.endpoint)
                        return (
                          <div>
                            <Link
                              to={`/load-balancers/${r.cluster_id}?tab=listeners`}
                              className="xc-link"
                            >
                              {formatClusterCode(r.engine, r.cluster_id)} ({r.cluster_name})
                            </Link>
                            <div className="xc-cell-sub mono-num">{host}</div>
                          </div>
                        )
                      }
                    },
                    {
                      title: '入 / 出带宽',
                      render: (_, r) => (
                        <span className="mono-num">
                          {r.in_mbps.toFixed(2)} / {r.out_mbps.toFixed(2)} Mbps
                        </span>
                      )
                    },
                    {
                      title: '并发 / CPS',
                      render: (_, r) => (
                        <span className="mono-num">
                          {r.active_conns} / {r.cps ?? 0}
                        </span>
                      )
                    },
                    {
                      title: 'QPS',
                      dataIndex: 'qps',
                      render: (v: number) => <span className="mono-num">{v}</span>
                    },
                    {
                      title: '2xx / 4xx / 5xx',
                      render: (_, r) => (
                        <span className="mono-num">
                          <span>{r.hrsp_2xx ?? 0}</span>
                          <span className="pc-text-muted"> / </span>
                          <span style={{ color: (r.hrsp_4xx ?? 0) > 0 ? 'var(--pc-warn)' : undefined }}>
                            {r.hrsp_4xx ?? 0}
                          </span>
                          <span className="pc-text-muted"> / </span>
                          <span style={{ color: r.err_5xx > 0 ? 'var(--pc-danger)' : undefined }}>
                            {r.err_5xx}
                          </span>
                        </span>
                      )
                    },
                    {
                      title: '耗时 (业务/探活)',
                      render: (_, r) => (
                        <span className="mono-num">
                          {r.rtime_ms ?? 0} / {r.avg_rt_ms ?? 0} ms
                        </span>
                      )
                    },
                    {
                      title: '后端健康',
                      render: (_, r) => {
                        const tot = r.members.length
                        const okCnt = r.members.filter((m) => {
                          const st = (m.status || '').toUpperCase()
                          return !st.startsWith('DOWN') && !st.startsWith('MAINT')
                        }).length
                        if (tot === 0) return <XConsoleStatus kind="off" text="未配置" />
                        const allOk = okCnt === tot
                        return (
                          <XConsoleStatus
                            kind={allOk ? 'ok' : okCnt > 0 ? 'warn' : 'err'}
                            text={`${allOk ? '正常' : '异常'} (${okCnt}/${tot})`}
                          />
                        )
                      }
                    },
                    {
                      title: '操作',
                      render: (_, r) => (
                        <div className="xc-actions">
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => {
                              setSelectedPortKey(r.key)
                              setInspectPortKey(r.key)
                            }}
                          >
                            查看监控
                          </button>
                          <i className="xc-sep">|</i>
                          <Link
                            to={`/load-balancers/${r.cluster_id}?tab=listeners`}
                            className="xc-link"
                          >
                            监听详情
                          </Link>
                        </div>
                      )
                    }
                  ]}
                />

                <XConsoleFootbar
                  total={filteredPorts.length}
                  page={page}
                  pageSize={pageSize}
                  onPageChange={setPage}
                  onPageSizeChange={setPageSize}
                />
              </div>
            )
          },
          {
            key: 'nodes',
            label: `集群节点资源监控 (${nodes.length})`,
            children: (
              <Table<NodeMetricItem>
                rowKey="id"
                pagination={false}
                scroll={{ x: 'max-content' }}
                dataSource={nodes}
                locale={{ emptyText: '暂无集群节点监控数据' }}
                columns={[
                  {
                    title: '节点名称/IP',
                    render: (_, n) => (
                      <div>
                        <div className="pc-text">{n.name}</div>
                        <div className="xc-cell-muted mono-num">{n.address}</div>
                      </div>
                    )
                  },
                  {
                    title: '所属实例 / 角色',
                    render: (_, n) => (
                      <div>
                        <Link to={`/load-balancers/${n.cluster_id}?tab=nodes`} className="xc-link">
                          {formatClusterCode(n.engine, n.cluster_id)} ({n.cluster_name})
                        </Link>
                        <div className="xc-cell-sub">
                          {n.keepalived_enabled
                            ? n.vip_holder
                              ? '主节点 (持有 VIP)'
                              : '备节点 (热备)'
                            : '独立节点'}
                        </div>
                      </div>
                    )
                  },
                  {
                    title: 'CPU (含软中断)',
                    render: (_, n) => (
                      <div className="mono-num">
                        <div style={{ color: (n.cpu_pct || 0) >= 85 ? 'var(--pc-danger)' : undefined }}>
                          {(n.cpu_pct ?? 0).toFixed(1)}%
                        </div>
                        <div className="xc-cell-muted">si {(n.cpu_si_pct ?? 0).toFixed(1)}%</div>
                      </div>
                    )
                  },
                  {
                    title: '内存占用',
                    render: (_, n) => (
                      <div className="mono-num">
                        <div style={{ color: (n.mem_pct || 0) >= 85 ? 'var(--pc-danger)' : undefined }}>
                          {(n.mem_pct ?? 0).toFixed(1)}%
                        </div>
                        <div className="xc-cell-muted">
                          {n.mem_used_mb ?? 0}/{n.mem_total_mb ?? 0} MB
                        </div>
                      </div>
                    )
                  },
                  {
                    title: 'Load (1m/5m)',
                    render: (_, n) => (
                      <span className="mono-num">
                        {(n.load_1m ?? 0).toFixed(2)} / {(n.load_5m ?? 0).toFixed(2)}
                      </span>
                    )
                  },
                  {
                    title: 'TCP 状态 (ESTAB/TW/SYN)',
                    render: (_, n) => (
                      <span className="mono-num">
                        {n.tcp_established ?? 0} / {n.tcp_time_wait ?? 0} / {n.tcp_syn_recv ?? 0}
                      </span>
                    )
                  },
                  {
                    title: 'Conntrack 占比',
                    render: (_, n) => {
                      if (!n.conntrack_max) return <span className="pc-text-muted">未启用</span>
                      return (
                        <div className="mono-num">
                          <div style={{ color: (n.conntrack_pct || 0) >= 80 ? 'var(--pc-danger)' : undefined }}>
                            {(n.conntrack_pct ?? 0).toFixed(1)}%
                          </div>
                          <div className="xc-cell-muted">
                            {n.conntrack_used}/{n.conntrack_max}
                          </div>
                        </div>
                      )
                    }
                  },
                  {
                    title: '进程 FD / 网卡丢包',
                    render: (_, n) => (
                      <div className="mono-num">
                        <div>
                          FD {n.fd_used ?? 0}
                          {(n.fd_limit ?? 0) > 0 ? `/${n.fd_limit}` : ''}
                        </div>
                        <div className="xc-cell-muted">
                          丢包 {n.net_rx_drop ?? 0}/{n.net_tx_drop ?? 0}
                        </div>
                      </div>
                    )
                  },
                  {
                    title: '运行与配置态',
                    render: (_, n) => (
                      <div>
                        {n.status === 'online' ? (
                          <XConsoleStatus kind="ok" text="在线" />
                        ) : n.status === 'degraded' ? (
                          <XConsoleStatus kind="warn" text="服务异常" />
                        ) : (
                          <XConsoleStatus kind="err" text="离线" />
                        )}
                        <div className="xc-cell-muted">
                          {n.drift_detected ? '配置存在漂移' : '配置一致'} ·{' '}
                          {formatCheckedTime(n.last_checked_at)}
                        </div>
                      </div>
                    )
                  }
                ]}
              />
            )
          },
          {
            key: 'alerts',
            label: `异常后端与证书预警 (${unhealthyServers.length + expiringCertsCount})`,
            children: (
              <div className="space-y-6">
                <div>
                  <div className="xc-sec-title">
                    健康检查异常后端服务器 ({unhealthyServers.length})
                  </div>
                  <Table<UnhealthyServerAlertItem>
                    rowKey="id"
                    pagination={false}
                    dataSource={unhealthyServers}
                    locale={{ emptyText: '当前所有后端服务器健康检查全部正常' }}
                    columns={[
                      {
                        title: '异常后端服务器',
                        render: (_, a) => (
                          <div>
                            <div className="pc-text">{a.server_name}</div>
                            <div className="xc-cell-muted mono-num">
                              {a.address}:{a.port}
                            </div>
                          </div>
                        )
                      },
                      {
                        title: '所属服务器组',
                        render: (_, a) => (
                          <Link to={`/load-balancers/${a.cluster_id}?tab=pools`} className="xc-link">
                            {formatPoolCode(a.engine, a.pool_id)} ({a.pool_name})
                          </Link>
                        )
                      },
                      {
                        title: '关联监听端点',
                        render: (_, a) => (
                          <div>
                            <div>{a.listener_name}</div>
                            <div className="xc-cell-muted mono-num">{a.endpoint}</div>
                          </div>
                        )
                      },
                      {
                        title: '所属实例',
                        render: (_, a) => (
                          <Link to={`/load-balancers/${a.cluster_id}`} className="xc-link">
                            {formatClusterCode(a.engine, a.cluster_id)} ({a.cluster_name})
                          </Link>
                        )
                      },
                      {
                        title: '健康状态',
                        render: (_, a) => <XConsoleStatus kind="err" text={a.status} />
                      },
                      {
                        title: '诊断原因',
                        dataIndex: 'reason',
                        render: (v: string) => <span className="pc-text-sec">{v || '-'}</span>
                      },
                      {
                        title: '操作',
                        width: 110,
                        render: (_, a) => (
                          <Link to={`/load-balancers/${a.cluster_id}?tab=pools`} className="xc-link">
                            前往服务器组
                          </Link>
                        )
                      }
                    ]}
                  />
                </div>

                <div>
                  <div className="xc-sec-title">SSL 证书有效期监控 ({certsExpiring.length})</div>
                  <Table<CertExpiryAlertItem>
                    rowKey="id"
                    pagination={false}
                    dataSource={certsExpiring}
                    locale={{ emptyText: '暂无托管的 SSL 证书' }}
                    columns={[
                      {
                        title: '证书名称',
                        dataIndex: 'name',
                        render: (v: string) => (
                          <Link to="/certificates" className="xc-link">
                            {v}
                          </Link>
                        )
                      },
                      {
                        title: '绑定域名 / IP',
                        dataIndex: 'domains',
                        render: (v: string) => <span className="mono-num pc-text">{v}</span>
                      },
                      {
                        title: '颁发机构',
                        dataIndex: 'issuer',
                        ellipsis: true
                      },
                      {
                        title: '到期日期',
                        dataIndex: 'not_after',
                        width: 120,
                        render: (v: string | null) => (
                          <span className="mono-num pc-text-sec">{v || '-'}</span>
                        )
                      },
                      {
                        title: '预警状态',
                        width: 165,
                        render: (_, c) => {
                          if (c.days_remaining === null) return <span className="pc-text-muted">-</span>
                          if (c.level === 'expired') return <XConsoleStatus kind="err" text="已过期" />
                          if (c.level === 'critical') {
                            return <XConsoleStatus kind="err" text={`紧急临期 (${c.days_remaining} 天)`} />
                          }
                          if (c.level === 'warning') {
                            return <XConsoleStatus kind="warn" text={`即将过期 (${c.days_remaining} 天)`} />
                          }
                          return <XConsoleStatus kind="ok" text={`有效 (剩余 ${c.days_remaining} 天)`} />
                        }
                      }
                    ]}
                  />
                </div>
              </div>
            )
          },
          {
            key: 'events',
            label: `高可用切换与告警事件 (${alertEvents.length})`,
            children: (
              <div>
                <div className="xc-toolbar">
                  <div className="xc-toolbar-left">
                    {canAckEvents && unackAlertsCount > 0 && (
                      <Button onClick={handleAckAllEvents}>全部标记已确认 ({unackAlertsCount})</Button>
                    )}
                    {canManageAlerts && (
                      <Button loading={evaluatingAlerts} onClick={handleEvaluateRulesNow}>
                        立即执行规则巡检
                      </Button>
                    )}
                  </div>
                </div>

                <Table<AlertEventItem>
                  rowKey="id"
                  pagination={{ pageSize: 15, showSizeChanger: false }}
                  dataSource={alertEvents}
                  locale={{ emptyText: '暂无 Keepalived 主备切换、配置漂移或阈值告警事件' }}
                  columns={[
                    {
                      title: '发生时间',
                      dataIndex: 'created_at',
                      width: 145,
                      render: (v: string | null) => (
                        <span className="mono-num pc-text-muted">{formatCheckedTime(v)}</span>
                      )
                    },
                    {
                      title: '事件类型',
                      dataIndex: 'event_type',
                      width: 115,
                      render: (v: string) => <span>{EVENT_TYPE_LABELS[v] || v}</span>
                    },
                    {
                      title: '级别',
                      dataIndex: 'severity',
                      width: 82,
                      render: (s: string) =>
                        s === 'critical' ? (
                          <XConsoleStatus kind="err" text={SEVERITY_LABELS[s] || s} />
                        ) : s === 'warning' ? (
                          <XConsoleStatus kind="warn" text={SEVERITY_LABELS[s] || s} />
                        ) : (
                          <XConsoleStatus kind="ok" text={SEVERITY_LABELS[s] || s} />
                        )
                    },
                    {
                      title: '触发对象',
                      width: 185,
                      render: (_, e) => (
                        <div>
                          <div>{e.cluster_name || '-'}</div>
                          <div className="xc-cell-muted mono-num">{e.target}</div>
                        </div>
                      )
                    },
                    {
                      title: '事件说明',
                      render: (_, e) => (
                        <div>
                          <div className="pc-text">{e.title}</div>
                          <div className="xc-cell-muted">{e.detail}</div>
                        </div>
                      )
                    },
                    {
                      title: '推送状态',
                      width: 90,
                      render: (_, e) => (
                        <span className="pc-text-sec">{e.notified ? '已推送' : '仅记录'}</span>
                      )
                    },
                    {
                      title: '操作',
                      width: 85,
                      render: (_, e) =>
                        e.acknowledged ? (
                          <span className="pc-text-muted">已确认</span>
                        ) : canAckEvents ? (
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => handleAckEvent(e.id)}
                          >
                            确认
                          </button>
                        ) : (
                          <span className="pc-text-muted">未确认</span>
                        )
                    }
                  ]}
                />
              </div>
            )
          },
          {
            key: 'rules',
            label: `告警阈值规则 (${alertRules.length})`,
            children: (
              <div>
                <div className="xc-toolbar">
                  <div className="xc-toolbar-left">
                    {canManageAlerts && (
                      <>
                        <Button
                          type="primary"
                          onClick={() => {
                            setEditingRule(null)
                            ruleForm.resetFields()
                            ruleForm.setFieldsValue({
                              metric_key: 'cpu_pct',
                              operator: '>=',
                              threshold: 85,
                              severity: 'warning',
                              cooldown_minutes: 10,
                              notify_enabled: true
                            })
                            setRuleDrawerOpen(true)
                          }}
                        >
                          创建告警规则
                        </Button>
                        <Button loading={evaluatingAlerts} onClick={handleEvaluateRulesNow}>
                          立即巡检评估
                        </Button>
                      </>
                    )}
                    <Link to="/system" className="xc-link ml-2">
                      配置企微 / 钉钉 / 飞书通知渠道
                    </Link>
                  </div>
                </div>

                <Table<AlertRuleItem>
                  rowKey="id"
                  pagination={false}
                  dataSource={alertRules}
                  locale={{ emptyText: '暂无告警阈值规则，点击「创建告警规则」按需配置监控告警' }}
                  columns={[
                    {
                      title: '规则名称',
                      dataIndex: 'name',
                      render: (v: string) => <span className="pc-text">{v}</span>
                    },
                    {
                      title: '监控指标与阈值',
                      render: (_, r) => (
                        <span className="mono-num">
                          {r.metric_label} {r.operator} {r.threshold}
                        </span>
                      )
                    },
                    {
                      title: '生效实例',
                      dataIndex: 'cluster_name',
                      width: 130
                    },
                    {
                      title: '告警级别',
                      dataIndex: 'severity',
                      width: 88,
                      render: (s: string) =>
                        s === 'critical' ? (
                          <XConsoleStatus kind="err" text={SEVERITY_LABELS[s] || s} />
                        ) : s === 'warning' ? (
                          <XConsoleStatus kind="warn" text={SEVERITY_LABELS[s] || s} />
                        ) : (
                          <XConsoleStatus kind="ok" text={SEVERITY_LABELS[s] || s} />
                        )
                    },
                    {
                      title: '静默冷却',
                      dataIndex: 'cooldown_minutes',
                      width: 96,
                      render: (v: number) => <span className="mono-num">{v} 分钟</span>
                    },
                    {
                      title: 'Webhook 推送',
                      dataIndex: 'notify_enabled',
                      width: 108,
                      render: (v: boolean) => <span>{v ? '自动推送' : '仅记录事件'}</span>
                    },
                    {
                      title: '状态',
                      width: 92,
                      render: (_, r) =>
                        r.enabled ? (
                          <XConsoleStatus kind="ok" text="已启用" />
                        ) : (
                          <XConsoleStatus kind="off" text="已停用" />
                        )
                    },
                    {
                      title: '最近触发',
                      dataIndex: 'last_triggered_at',
                      width: 138,
                      render: (v: string | null) => (
                        <span className="mono-num pc-text-muted">{formatCheckedTime(v)}</span>
                      )
                    },
                    ...(canManageAlerts
                      ? [
                          {
                            title: '操作',
                            width: 165,
                            render: (_: any, r: AlertRuleItem) => (
                              <div className="xc-actions">
                                <button
                                  type="button"
                                  className="xc-link"
                                  onClick={() => {
                                    setEditingRule(r)
                                    ruleForm.resetFields()
                                    ruleForm.setFieldsValue({
                                      name: r.name,
                                      metric_key: r.metric_key,
                                      operator: r.operator,
                                      threshold: r.threshold,
                                      severity: r.severity,
                                      cluster_id: r.cluster_id ?? undefined,
                                      cooldown_minutes: r.cooldown_minutes,
                                      notify_enabled: r.notify_enabled
                                    })
                                    setRuleDrawerOpen(true)
                                  }}
                                >
                                  编辑
                                </button>
                                <i className="xc-sep">|</i>
                                <button
                                  type="button"
                                  className="xc-link"
                                  onClick={() => handleToggleRule(r, !r.enabled)}
                                >
                                  {r.enabled ? '停用' : '启用'}
                                </button>
                                <i className="xc-sep">|</i>
                                <Popconfirm
                                  title={`确认删除告警规则「${r.name}」？`}
                                  onConfirm={() => handleDeleteRule(r.id)}
                                >
                                  <button type="button" className="xc-link">
                                    删除
                                  </button>
                                </Popconfirm>
                              </div>
                            )
                          }
                        ]
                      : [])
                  ]}
                />
              </div>
            )
          }
        ]}
      />

      {/* Single Listener Real-Time Monitor Drawer (Triggered by "查看监控") */}
      <Drawer
        title={
          inspectPort
            ? `监听监控：${inspectPort.listener_name} (${inspectPort.protocol.toUpperCase()} · ${inspectPort.endpoint})`
            : '监听监控'
        }
        width={900}
        open={inspectPort !== null}
        onClose={() => setInspectPortKey(null)}
        footer={<Button onClick={() => setInspectPortKey(null)}>关闭</Button>}
      >
        {inspectPort && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="xc-seg-group">
                  {(['5m', '15m', '1h', '6h', '24h', '7d'] as TimeRange[]).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => handleSelectQuickRange(r)}
                      className={`xc-seg-btn ${!customWindow && timeRange === r ? 'active' : ''}`}
                    >
                      {TIME_LABELS[r]}
                    </button>
                  ))}
                </div>
                <Select
                  value={stepOption}
                  size="small"
                  style={{ width: 112 }}
                  onChange={(val) => setStepOption(val)}
                  options={STEP_OPTIONS}
                />
                {customWindow && (
                  <Button size="small" onClick={() => handleSelectQuickRange(timeRange)}>
                    恢复实时
                  </Button>
                )}
              </div>
              <Link
                to={`/load-balancers/${inspectPort.cluster_id}?tab=listeners`}
                className="xc-link"
              >
                前往所属实例配置
              </Link>
            </div>

            <div className="mono-num text-[11.5px]" style={{ color: 'var(--pc-text-muted)' }}>
              当前区间：{formatFullDateTime(data.effective_start)} ~{' '}
              {formatFullDateTime(data.effective_end)} · 粒度 {formatStepLabel(data.step_sec)}
            </div>

            <div className="xc-kv-grid" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
              <div className="xc-kv-item">
                <span className="xc-kv-label" style={{ width: 76 }}>入/出带宽</span>
                <span className="xc-kv-val mono-num">
                  {inspectPort.in_mbps.toFixed(2)} / {inspectPort.out_mbps.toFixed(2)} Mbps
                </span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label" style={{ width: 76 }}>并发 / CPS</span>
                <span className="xc-kv-val mono-num">
                  {inspectPort.active_conns} / {inspectPort.cps ?? 0}
                </span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label" style={{ width: 76 }}>2xx/4xx/5xx</span>
                <span className="xc-kv-val mono-num">
                  {inspectPort.hrsp_2xx ?? 0} / {inspectPort.hrsp_4xx ?? 0} / {inspectPort.err_5xx}
                </span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label" style={{ width: 76 }}>响应 / 探活</span>
                <span className="xc-kv-val mono-num">
                  {inspectPort.rtime_ms ?? 0} / {inspectPort.avg_rt_ms ?? 0} ms
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="xc-chart-box">
                <div className="mb-2 flex items-center justify-between text-[12px]">
                  <span className="font-semibold pc-text">端口吞吐带宽 (Mbps)</span>
                  <span className="text-[11.5px] pc-text-muted">出方向(蓝) / 入方向(绿)</span>
                </div>
                <DualAreaBandwidthChart
                  labels={data.time_labels}
                  fullLabels={data.time_full_labels}
                  isoPoints={data.time_iso_points}
                  inSeries={inspectPort.in_series}
                  outSeries={inspectPort.out_series}
                  activeHoverIdx={drawerHoverIdx}
                  onHoverChange={setDrawerHoverIdx}
                  onBrushZoom={handleBrushZoom}
                />
              </div>

              <div className="xc-chart-box">
                <div className="mb-2 flex items-center justify-between text-[12px]">
                  <span className="font-semibold pc-text">HTTP 状态码趋势</span>
                  <span className="text-[11.5px] pc-text-muted">2xx(绿) / 4xx(橙) / 5xx(红)</span>
                </div>
                <MultiLineChart
                  labels={data.time_labels}
                  fullLabels={data.time_full_labels}
                  isoPoints={data.time_iso_points}
                  activeHoverIdx={drawerHoverIdx}
                  onHoverChange={setDrawerHoverIdx}
                  onBrushZoom={handleBrushZoom}
                  seriesList={[
                    { label: '2xx', data: inspectPort.hrsp_2xx_series || [0, 0], color: '#1e8e3e' },
                    { label: '4xx', data: inspectPort.hrsp_4xx_series || [0, 0], color: '#d97706' },
                    { label: '5xx', data: inspectPort.err_5xx_series || [0, 0], color: '#d93026' }
                  ]}
                />
              </div>

              <div className="xc-chart-box">
                <div className="mb-2 flex items-center justify-between text-[12px]">
                  <span className="font-semibold pc-text">并发连接与新建速率 (CPS)</span>
                  <span className="text-[11.5px] pc-text-muted">并发(蓝) / CPS(绿)</span>
                </div>
                <MultiLineChart
                  labels={data.time_labels}
                  fullLabels={data.time_full_labels}
                  isoPoints={data.time_iso_points}
                  activeHoverIdx={drawerHoverIdx}
                  onHoverChange={setDrawerHoverIdx}
                  onBrushZoom={handleBrushZoom}
                  seriesList={[
                    { label: '并发连接', data: inspectPort.conns_series || [0, 0], color: '#0064c8' },
                    { label: 'CPS', data: inspectPort.cps_series || [0, 0], color: '#1e8e3e', dashed: true }
                  ]}
                />
              </div>

              <div className="xc-chart-box">
                <div className="mb-2 flex items-center justify-between text-[12px]">
                  <span className="font-semibold pc-text">真实业务请求耗时 (ms)</span>
                  <span className="text-[11.5px] pc-text-muted">总耗时(蓝) / 响应(橙) / 建连(灰)</span>
                </div>
                <MultiLineChart
                  labels={data.time_labels}
                  fullLabels={data.time_full_labels}
                  isoPoints={data.time_iso_points}
                  activeHoverIdx={drawerHoverIdx}
                  onHoverChange={setDrawerHoverIdx}
                  onBrushZoom={handleBrushZoom}
                  seriesList={[
                    { label: '总耗时', data: inspectPort.ttime_series || [0, 0], color: '#0064c8', unit: ' ms' },
                    { label: '后端响应', data: inspectPort.rtime_series || [0, 0], color: '#d97706', unit: ' ms' },
                    { label: '建连', data: inspectPort.ctime_series || [0, 0], color: '#888888', dashed: true, unit: ' ms' }
                  ]}
                />
              </div>
            </div>

            <div>
              <div className="xc-sec-title">
                后端服务器实时状态与分流明细 ({inspectPort.members.length})
              </div>
              <Table<PortMetricMember>
                rowKey="id"
                size="small"
                pagination={false}
                dataSource={inspectPort.members}
                locale={{ emptyText: '该监听暂未挂载后端服务器' }}
                columns={[
                  {
                    title: '后端服务器 (IP:端口)',
                    dataIndex: 'name',
                    render: (v: string) => <span className="mono-num pc-text">{v}</span>
                  },
                  {
                    title: '流量分担比例',
                    dataIndex: 'share',
                    width: 110,
                    render: (v: number) => <span className="mono-num">{v}%</span>
                  },
                  {
                    title: '预估出带宽',
                    dataIndex: 'bw_mbps',
                    width: 115,
                    render: (v: number) => <span className="mono-num">{v.toFixed(2)} Mbps</span>
                  },
                  {
                    title: '活跃会话',
                    dataIndex: 'conns',
                    width: 95,
                    render: (v: number) => <span className="mono-num">{v}</span>
                  },
                  {
                    title: '健康探测 RT',
                    dataIndex: 'rt_ms',
                    width: 110,
                    render: (v: number) => <span className="mono-num">{v} ms</span>
                  },
                  {
                    title: '健康状态',
                    dataIndex: 'status',
                    width: 105,
                    render: (s: string) => {
                      const u = (s || '').toUpperCase()
                      if (u.startsWith('DOWN') || u.startsWith('MAINT')) {
                        return <XConsoleStatus kind="err" text="异常" />
                      }
                      return <XConsoleStatus kind="ok" text="正常" />
                    }
                  }
                ]}
              />
            </div>
          </div>
        )}
      </Drawer>

      {/* Create / Edit Alert Rule Drawer (Zero Placeholders) */}
      <Drawer
        title={editingRule ? `编辑告警规则：${editingRule.name}` : '创建监控告警规则'}
        width={480}
        open={ruleDrawerOpen}
        onClose={() => {
          setRuleDrawerOpen(false)
          setEditingRule(null)
        }}
        footer={
          <>
            <Button type="primary" loading={ruleSaving} onClick={() => ruleForm.submit()}>
              {editingRule ? '保存修改' : '确定创建'}
            </Button>
            <Button
              onClick={() => {
                setRuleDrawerOpen(false)
                setEditingRule(null)
              }}
            >
              取消
            </Button>
          </>
        }
      >
        <Form form={ruleForm} layout="vertical" onFinish={handleSaveRule}>
          <Form.Item
            label="规则名称"
            name="name"
            rules={[{ required: true, message: '请填写规则名称' }]}
          >
            <Input />
          </Form.Item>

          <Form.Item
            label="监控指标"
            name="metric_key"
            rules={[{ required: true, message: '请选择监控指标' }]}
          >
            <Select
              disabled={Boolean(editingRule)}
              options={ALERT_METRIC_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              onChange={(val) => {
                const found = ALERT_METRIC_OPTIONS.find((x) => x.value === val)
                if (found) {
                  ruleForm.setFieldsValue({
                    operator: found.defaultOp,
                    threshold: found.defaultThreshold
                  })
                }
              }}
            />
          </Form.Item>

          <div className="grid grid-cols-2 gap-x-3">
            <Form.Item label="比较条件" name="operator" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: '>=', label: '大于等于 (>=)' },
                  { value: '>', label: '大于 (>)' },
                  { value: '<=', label: '小于等于 (<=)' },
                  { value: '<', label: '小于 (<)' },
                  { value: '==', label: '等于 (==)' }
                ]}
              />
            </Form.Item>
            <Form.Item label="触发阈值" name="threshold" rules={[{ required: true }]}>
              <InputNumber min={0} max={1000000} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-x-3">
            <Form.Item label="告警级别" name="severity" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'critical', label: '严重' },
                  { value: 'warning', label: '警告' },
                  { value: 'info', label: '提示' }
                ]}
              />
            </Form.Item>
            <Form.Item label="静默冷却时间 (分钟)" name="cooldown_minutes" rules={[{ required: true }]}>
              <InputNumber min={1} max={1440} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <Form.Item label="作用实例范围（留空为全部实例）" name="cluster_id">
            <Select
              allowClear
              options={clusters.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.engine.toUpperCase()})`
              }))}
            />
          </Form.Item>

          <Form.Item
            label="触发时自动推送至已启用的企微 / 钉钉 / 飞书渠道"
            name="notify_enabled"
            valuePropName="checked"
          >
            <Switch size="small" />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
