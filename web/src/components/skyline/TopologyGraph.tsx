import React, { useEffect, useMemo, useState } from 'react'
import { Drawer, Popconfirm, Slider } from 'antd'
import { useThemeMode } from '../../context/ThemeContext'
import type { LBClusterItem } from '../../types'
import { SoftTag, resolveDisplayEndpointHost } from './CloudBadges'
import { BackendHealthBadge } from './WeightStepper'

export interface TopologyPayload {
  cluster: LBClusterItem
  listeners: {
    id: number
    name: string
    protocol: string
    bind_address: string
    bind_port: number
    domains: string
    path_prefix: string
    default_pool_id: number | null
    rate_limit_rps: number
    websocket_enabled: boolean
    enabled: boolean
  }[]
  pools: {
    id: number
    name: string
    protocol: string
    balance_algo: string
    health_check_type: string
    health_check_uri: string
    servers: {
      id: number
      name: string
      address: string
      port: number
      weight: number
      state: 'ready' | 'drain' | 'maint'
      is_backup: boolean
      runtime_status: string
      active_sessions: number
      check_duration_ms: number
      last_check_reason: string
    }[]
  }[]
}

interface TopologyGraphProps {
  data: TopologyPayload
  canWrite: boolean
  onRuntimeControl: (
    serverId: number,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => Promise<void>
}

interface BoxCoord {
  x: number
  y: number
  w: number
  h: number
}

const COL_W = 198
const ROW_GAP = 14
const WEIGHT_PRESETS = [0, 50, 100]

function bezierPath(a: BoxCoord, b: BoxCoord): string {
  const x1 = a.x + a.w
  const y1 = a.y + a.h / 2
  const x2 = b.x
  const y2 = b.y + b.h / 2
  const dx = Math.max(36, (x2 - x1) * 0.5)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

function getProtoColor(proto: string, isDark: boolean): string {
  const p = (proto || '').toLowerCase()
  if (p === 'https') return isDark ? '#3fb950' : '#1e8e3e'
  if (p === 'tcp') return isDark ? '#8b949e' : '#555555'
  return isDark ? '#58a6ff' : '#0064c8'
}

function isSrvDown(s: { state: string; runtime_status: string }): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'maint' || rt.startsWith('DOWN') || rt.startsWith('MAINT')
}

function getSrvLabel(
  s: { state: string; runtime_status: string; weight?: number },
  isDark: boolean
): { text: string; color: string } {
  const rt = (s.runtime_status || '').toUpperCase()
  if (s.state === 'maint' || rt.startsWith('MAINT')) {
    return { text: '暂停转发', color: isDark ? '#f87171' : '#dc2626' }
  }
  if (s.state === 'drain' || rt.startsWith('DRAIN') || s.weight === 0) {
    return { text: '权重为 0', color: isDark ? '#fbbf24' : '#d97706' }
  }
  if (rt.startsWith('DOWN')) {
    return { text: '异常', color: isDark ? '#f87171' : '#dc2626' }
  }
  if (!rt || rt === 'UNKNOWN') {
    return { text: '待探测', color: isDark ? '#94a3b8' : '#64748b' }
  }
  return { text: '正常', color: isDark ? '#34d399' : '#059669' }
}

export const TopologyGraph: React.FC<TopologyGraphProps> = ({
  data,
  canWrite,
  onRuntimeControl
}) => {
  const { isDark } = useThemeMode()
  const [focusListenerId, setFocusListenerId] = useState<'all' | number>('all')
  const [focusPoolId, setFocusPoolId] = useState<number | null>(null)
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const [hoveredPoolId, setHoveredPoolId] = useState<number | null>(null)
  const [hoveredListenerId, setHoveredListenerId] = useState<number | null>(null)
  const [selectedServerId, setSelectedServerId] = useState<number | null>(null)
  const [weightInput, setWeightInput] = useState<number>(100)
  const [weightDraft, setWeightDraft] = useState<string>('100')
  const [submitting, setSubmitting] = useState(false)

  const palette = useMemo(
    () =>
      isDark
        ? {
            canvasBg: '#0d1017',
            gridLine: 'rgba(255, 255, 255, 0.045)',
            colTitle: '#94a3b8',
            cardBg: '#151a24',
            cardHlBg: '#1b2436',
            cardDownBg: '#22161b',
            cardBorder: 'rgba(255, 255, 255, 0.12)',
            cardWarnBorder: 'rgba(248, 113, 113, 0.42)',
            brandBorder: '#3b82f6',
            textPrimary: '#f1f5f9',
            textSecondary: '#cbd5e1',
            textMuted: '#64748b',
            idleEdgePrimary: '#475569',
            idleEdgeBackup: '#334155',
            okColor: '#34d399',
            warnColor: '#fbbf24',
            errColor: '#f87171'
          }
        : {
            canvasBg: '#f8fafc',
            gridLine: '#edf2f7',
            colTitle: '#64748b',
            cardBg: '#ffffff',
            cardHlBg: '#eff6ff',
            cardDownBg: '#fff5f5',
            cardBorder: '#dce3ee',
            cardWarnBorder: '#fca5a5',
            brandBorder: '#2563eb',
            textPrimary: '#0f172a',
            textSecondary: '#475569',
            textMuted: '#64748b',
            idleEdgePrimary: '#94a3b8',
            idleEdgeBackup: '#cbd5e1',
            okColor: '#059669',
            warnColor: '#d97706',
            errColor: '#dc2626'
          },
    [isDark]
  )

  const poolAbnormalSet = useMemo(() => {
    const set = new Set<number>()
    data.pools.forEach((p) => {
      if (p.servers.some((s) => isSrvDown(s))) {
        set.add(p.id)
      }
    })
    return set
  }, [data.pools])

  const abnormalListenerCount = useMemo(
    () =>
      data.listeners.filter(
        (lr) => lr.default_pool_id !== null && poolAbnormalSet.has(lr.default_pool_id)
      ).length,
    [data.listeners, poolAbnormalSet]
  )

  const abnormalCount = Math.max(abnormalListenerCount, poolAbnormalSet.size)

  const visibleData = useMemo(() => {
    let visListeners = data.listeners
    if (focusPoolId !== null) {
      visListeners = visListeners.filter((lr) => lr.default_pool_id === focusPoolId)
    } else if (focusListenerId !== 'all') {
      visListeners = visListeners.filter((lr) => lr.id === focusListenerId)
    } else if (onlyAbnormal) {
      visListeners = visListeners.filter(
        (lr) => lr.default_pool_id !== null && poolAbnormalSet.has(lr.default_pool_id)
      )
    }

    const refPoolIds = new Set(
      visListeners.map((lr) => lr.default_pool_id).filter((id): id is number => id !== null)
    )

    let visPools = data.pools
    if (focusPoolId !== null) {
      visPools = data.pools.filter((p) => p.id === focusPoolId)
    } else if (focusListenerId !== 'all') {
      visPools = data.pools.filter((p) => refPoolIds.has(p.id))
    } else if (onlyAbnormal) {
      visPools = data.pools.filter((p) => poolAbnormalSet.has(p.id) || refPoolIds.has(p.id))
    }

    const visServers = visPools.flatMap((p) =>
      p.servers.map((s) => ({
        ...s,
        poolName: p.name,
        poolId: p.id
      }))
    )

    return {
      listeners: visListeners,
      pools: visPools,
      servers: visServers
    }
  }, [data, focusListenerId, focusPoolId, onlyAbnormal, poolAbnormalSet])

  const allServersFlat = useMemo(
    () =>
      data.pools.flatMap((p) =>
        p.servers.map((s) => ({
          ...s,
          poolName: p.name,
          poolId: p.id
        }))
      ),
    [data.pools]
  )

  const selectedServer = allServersFlat.find((s) => s.id === selectedServerId) || null

  useEffect(() => {
    if (selectedServer) {
      setWeightInput(selectedServer.weight)
      setWeightDraft(String(selectedServer.weight))
    }
  }, [selectedServer?.id, selectedServer?.weight])

  const layout = useMemo(() => {
    const colX = [16, 254, 492, 732]
    const topPad = 46

    const nodeH = 68
    const nodeCoords = new Map<number, BoxCoord>()
    data.cluster.nodes.forEach((n, i) => {
      nodeCoords.set(n.id, { x: colX[0], y: topPad + i * (nodeH + ROW_GAP), w: COL_W, h: nodeH })
    })

    const listenerH = 74
    const listenerCoords = new Map<number, BoxCoord>()
    visibleData.listeners.forEach((lr, i) => {
      listenerCoords.set(lr.id, {
        x: colX[1],
        y: topPad + i * (listenerH + ROW_GAP),
        w: COL_W,
        h: listenerH
      })
    })

    const poolH = 74
    const poolCoords = new Map<number, BoxCoord>()
    visibleData.pools.forEach((p, i) => {
      poolCoords.set(p.id, { x: colX[2], y: topPad + i * (poolH + ROW_GAP), w: COL_W, h: poolH })
    })

    const serverH = 66
    const serverCoords = new Map<number, BoxCoord>()
    visibleData.servers.forEach((s, i) => {
      serverCoords.set(s.id, {
        x: colX[3],
        y: topPad + i * (serverH + ROW_GAP),
        w: COL_W + 26,
        h: serverH
      })
    })

    const maxBottom = Math.max(
      240,
      ...[
        ...Array.from(nodeCoords.values()),
        ...Array.from(listenerCoords.values()),
        ...Array.from(poolCoords.values()),
        ...Array.from(serverCoords.values())
      ].map((b) => b.y + b.h + 28)
    )

    return {
      width: 974,
      height: maxBottom,
      colX,
      nodeCoords,
      listenerCoords,
      poolCoords,
      serverCoords
    }
  }, [data.cluster.nodes, visibleData])

  const activePoolIds = useMemo(() => {
    const set = new Set<number>()
    if (hoveredPoolId !== null) set.add(hoveredPoolId)
    if (hoveredListenerId !== null) {
      const lr = visibleData.listeners.find((l) => l.id === hoveredListenerId)
      if (lr?.default_pool_id) set.add(lr.default_pool_id)
    }
    return set
  }, [hoveredPoolId, hoveredListenerId, visibleData.listeners])

  const hasHover = hoveredPoolId !== null || hoveredListenerId !== null

  const openServerDrawer = (s: (typeof allServersFlat)[number]) => {
    setSelectedServerId(s.id)
    setWeightInput(s.weight)
    setWeightDraft(String(s.weight))
  }

  const runAction = async (patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }) => {
    if (!selectedServer) return
    setSubmitting(true)
    try {
      await onRuntimeControl(selectedServer.id, patch)
    } finally {
      setSubmitting(false)
    }
  }

  const commitWeight = async (next: number) => {
    if (!selectedServer) return
    const clamped = Math.max(0, Math.min(100, Math.round(next)))
    setWeightInput(clamped)
    setWeightDraft(String(clamped))
    if (clamped === selectedServer.weight) return
    await runAction({ weight: clamped })
  }

  return (
    <div className="space-y-3">
      {/* Theme-Safe Filter & Legend Bar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-[2px] border px-3.5 py-2"
        style={{
          borderColor: 'var(--pc-border)',
          background: 'var(--pc-surface-subtle)'
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="alb-seg-group flex-wrap">
            <button
              type="button"
              className={`alb-seg-btn ${focusListenerId === 'all' && focusPoolId === null && !onlyAbnormal ? 'active' : ''}`}
              onClick={() => {
                setFocusListenerId('all')
                setFocusPoolId(null)
                setOnlyAbnormal(false)
              }}
            >
              全部链路 ({data.listeners.length})
            </button>
            {data.listeners.map((lr) => (
              <button
                key={lr.id}
                type="button"
                className={`alb-seg-btn mono-num ${focusListenerId === lr.id && focusPoolId === null ? 'active' : ''}`}
                onClick={() => {
                  setFocusListenerId(lr.id)
                  setFocusPoolId(null)
                  setOnlyAbnormal(false)
                }}
              >
                :{lr.bind_port} {lr.name}
              </button>
            ))}
          </div>

          {abnormalCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setFocusListenerId('all')
                setFocusPoolId(null)
                setOnlyAbnormal((v) => !v)
              }}
              className={`alb-seg-btn danger-btn ${onlyAbnormal ? 'active' : ''}`}
              style={{
                border: '1px solid var(--pc-danger-border)',
                borderRadius: 7
              }}
            >
              仅异常 ({abnormalCount})
            </button>
          )}
        </div>

        <div className="flex items-center gap-3 text-[11.5px] pc-text-muted">
          <span className="inline-flex items-center gap-1.5">
            <i
              className="inline-block h-[2.5px] w-[10px] rounded"
              style={{ background: getProtoColor('http', isDark) }}
            />
            HTTP
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i
              className="inline-block h-[2.5px] w-[10px] rounded"
              style={{ background: getProtoColor('https', isDark) }}
            />
            HTTPS
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i
              className="inline-block h-[2.5px] w-[10px] rounded"
              style={{ background: getProtoColor('tcp', isDark) }}
            />
            TCP
          </span>
          <span className="inline-flex items-center gap-1.5 pc-text-danger">
            <i
              className="inline-block h-[2px] w-[10px] border-t border-dashed"
              style={{ borderColor: palette.errColor }}
            />
            异常 / 已停用
          </span>
        </div>
      </div>

      {/* Theme-Adaptive SVG Topology Canvas */}
      <div
        className="overflow-x-auto rounded-[2px] border"
        style={{
          borderColor: 'var(--pc-border)',
          backgroundColor: palette.canvasBg
        }}
      >
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block h-auto w-full min-w-[820px]"
        >
          <defs>
            <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <path d="M 24 0 L 0 0 0 24" fill="none" stroke={palette.gridLine} strokeWidth="1" />
            </pattern>
          </defs>
          <rect width={layout.width} height={layout.height} fill={palette.canvasBg} />
          <rect width={layout.width} height={layout.height} fill="url(#topo-grid)" />

          {/* Column headers */}
          {[
            { x: layout.colX[0], label: `接入节点 (${data.cluster.nodes.length})` },
            { x: layout.colX[1], label: `监听器 (${visibleData.listeners.length})` },
            { x: layout.colX[2], label: `后端服务器组 (${visibleData.pools.length})` },
            { x: layout.colX[3], label: `后端成员 (${visibleData.servers.length})` }
          ].map((col) => (
            <text
              key={col.label}
              x={col.x}
              y={26}
              fill={palette.colTitle}
              fontSize="12"
              fontWeight="600"
            >
              {col.label}
            </text>
          ))}

          {/* Edges: Nodes -> Listeners */}
          {data.cluster.nodes.map((n) => {
            const from = layout.nodeCoords.get(n.id)
            if (!from) return null
            return visibleData.listeners.map((lr) => {
              const to = layout.listenerCoords.get(lr.id)
              if (!to) return null
              const highlighted =
                hoveredListenerId === lr.id ||
                (hoveredPoolId !== null && lr.default_pool_id === hoveredPoolId)
              const pColor = getProtoColor(lr.protocol, isDark)
              return (
                <path
                  key={`n-${n.id}-l-${lr.id}`}
                  d={bezierPath(from, to)}
                  fill="none"
                  stroke={
                    highlighted
                      ? pColor
                      : n.vip_holder
                      ? palette.idleEdgePrimary
                      : palette.idleEdgeBackup
                  }
                  strokeWidth={highlighted ? 2.2 : n.vip_holder ? 1.5 : 1.1}
                  strokeDasharray={!n.vip_holder && n.role === 'backup' ? '4 3' : undefined}
                  opacity={hasHover && !highlighted ? 0.2 : 0.88}
                />
              )
            })
          })}

          {/* Edges: Listeners -> Pools */}
          {visibleData.listeners.map((lr) => {
            if (!lr.default_pool_id) return null
            const from = layout.listenerCoords.get(lr.id)
            const to = layout.poolCoords.get(lr.default_pool_id)
            if (!from || !to) return null
            const highlighted =
              hoveredListenerId === lr.id || hoveredPoolId === lr.default_pool_id
            const pColor = getProtoColor(lr.protocol, isDark)
            return (
              <path
                key={`l-${lr.id}-p-${lr.default_pool_id}`}
                d={bezierPath(from, to)}
                fill="none"
                stroke={pColor}
                strokeWidth={highlighted ? 2.4 : 1.65}
                opacity={hasHover && !highlighted ? 0.2 : 0.88}
              />
            )
          })}

          {/* Edges: Pools -> Servers */}
          {visibleData.servers.map((s) => {
            const from = layout.poolCoords.get(s.poolId)
            const to = layout.serverCoords.get(s.id)
            if (!from || !to) return null
            const highlighted = activePoolIds.has(s.poolId)
            const down = isSrvDown(s)
            const edgeColor = down
              ? palette.errColor
              : s.state === 'drain'
              ? palette.warnColor
              : highlighted
              ? palette.brandBorder
              : palette.okColor
            return (
              <path
                key={`p-${s.poolId}-s-${s.id}`}
                d={bezierPath(from, to)}
                fill="none"
                stroke={edgeColor}
                strokeWidth={highlighted || down ? 2.1 : 1.45}
                strokeDasharray={down || s.state !== 'ready' ? '4 3' : undefined}
                opacity={hasHover && !highlighted ? 0.2 : 0.9}
              />
            )
          })}

          {/* Layer 1: Nodes */}
          {data.cluster.nodes.map((n) => {
            const box = layout.nodeCoords.get(n.id)!
            const dotColor =
              n.status === 'online'
                ? palette.okColor
                : n.status === 'degraded'
                ? palette.warnColor
                : n.status === 'offline'
                ? palette.errColor
                : palette.textMuted
            return (
              <g key={`node-${n.id}`} transform={`translate(${box.x}, ${box.y})`}>
                <rect
                  width={box.w}
                  height={box.h}
                  rx="10"
                  fill={n.vip_holder ? palette.cardHlBg : palette.cardBg}
                  stroke={n.vip_holder ? palette.brandBorder : palette.cardBorder}
                  strokeWidth={n.vip_holder ? 1.5 : 1}
                />
                <circle cx="14" cy="22" r="3.5" fill={dotColor} />
                <text x="24" y="26" fontSize="12.5" fontWeight="600" fill={palette.textPrimary}>
                  {n.name.length > 10 ? `${n.name.slice(0, 9)}...` : n.name}
                </text>
                <text
                  x={box.w - 11}
                  y="25"
                  fontSize="10.5"
                  textAnchor="end"
                  fill={n.vip_holder ? palette.brandBorder : palette.textMuted}
                  fontWeight={n.vip_holder ? '600' : '500'}
                >
                  {n.vip_holder ? '主·VIP' : data.cluster.keepalived_enabled ? '备节点' : '独立'}
                </text>
                <text
                  x="14"
                  y="49"
                  fontSize="11"
                  fill={palette.textSecondary}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {n.address}
                </text>
                <text
                  x={box.w - 11}
                  y="49"
                  fontSize="11"
                  textAnchor="end"
                  fill={palette.textMuted}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {n.active_conns} 连接
                </text>
              </g>
            )
          })}

          {/* Layer 2: Listeners */}
          {visibleData.listeners.map((lr) => {
            const box = layout.listenerCoords.get(lr.id)!
            const pColor = getProtoColor(lr.protocol, isDark)
            const isHl =
              hoveredListenerId === lr.id ||
              (hoveredPoolId !== null && lr.default_pool_id === hoveredPoolId)
            const host = resolveDisplayEndpointHost(
              lr.bind_address,
              data.cluster.keepalived_enabled ? data.cluster.vip_address : undefined,
              data.cluster.nodes[0]?.address
            )
            return (
              <g
                key={`lr-${lr.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onMouseEnter={() => setHoveredListenerId(lr.id)}
                onMouseLeave={() => setHoveredListenerId(null)}
                onClick={() =>
                  setFocusListenerId((prev) => (prev === lr.id ? 'all' : lr.id))
                }
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="10"
                  fill={isHl ? palette.cardHlBg : palette.cardBg}
                  stroke={isHl ? pColor : palette.cardBorder}
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <rect x="3" y="12" width="3" height={box.h - 24} rx="1.5" fill={pColor} />
                <text x="14" y="24" fontSize="13" fontWeight="600" fill={palette.textPrimary}>
                  {lr.name.length > 17 ? `${lr.name.slice(0, 16)}...` : lr.name}
                </text>
                <text
                  x={box.w - 11}
                  y="23"
                  fontSize="10.5"
                  textAnchor="end"
                  fontWeight="600"
                  fill={lr.enabled ? palette.okColor : palette.textMuted}
                >
                  {lr.enabled ? '运行中' : '已停用'}
                </text>
                <text
                  x="14"
                  y="45"
                  fontSize="11.5"
                  fontWeight="600"
                  fill={pColor}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {lr.protocol.toUpperCase()} :{lr.bind_port}
                </text>
                <text
                  x={box.w - 11}
                  y="45"
                  fontSize="10.5"
                  textAnchor="end"
                  fill={palette.textMuted}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {host}
                </text>
                <text
                  x="14"
                  y="62"
                  fontSize="10.5"
                  fill={palette.textSecondary}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {lr.protocol === 'tcp' ? '四层透传' : (lr.domains || '全部域名').slice(0, 22)}
                </text>
              </g>
            )
          })}

          {/* Layer 3: Pools */}
          {visibleData.pools.map((p) => {
            const box = layout.poolCoords.get(p.id)!
            const isHl = activePoolIds.has(p.id)
            const okCnt = p.servers.filter((s) => !isSrvDown(s) && s.state === 'ready').length
            const totCnt = p.servers.length
            const healthColor =
              totCnt === 0
                ? palette.textMuted
                : okCnt === totCnt
                ? palette.okColor
                : okCnt > 0
                ? palette.warnColor
                : palette.errColor
            return (
              <g
                key={`pool-${p.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onMouseEnter={() => setHoveredPoolId(p.id)}
                onMouseLeave={() => setHoveredPoolId(null)}
                onClick={() => {
                  setFocusListenerId('all')
                  setOnlyAbnormal(false)
                  setFocusPoolId((prev) => (prev === p.id ? null : p.id))
                }}
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="10"
                  fill={isHl ? palette.cardHlBg : palette.cardBg}
                  stroke={
                    isHl
                      ? palette.brandBorder
                      : okCnt < totCnt
                      ? palette.cardWarnBorder
                      : palette.cardBorder
                  }
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <text x="13" y="24" fontSize="13" fontWeight="600" fill={palette.textPrimary}>
                  {p.name.length > 16 ? `${p.name.slice(0, 15)}...` : p.name}
                </text>
                <text
                  x={box.w - 11}
                  y="24"
                  fontSize="11"
                  fontWeight="600"
                  textAnchor="end"
                  fill={healthColor}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {okCnt}/{totCnt}
                </text>
                <text
                  x="13"
                  y="45"
                  fontSize="11"
                  fill={palette.textSecondary}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {p.protocol.toUpperCase()} · {p.balance_algo}
                </text>
                <text
                  x="13"
                  y="62"
                  fontSize="10.5"
                  fill={palette.textMuted}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {p.health_check_type.toUpperCase()}{' '}
                  {p.health_check_type === 'http' ? p.health_check_uri : ''}
                </text>
              </g>
            )
          })}

          {/* Layer 4: Backend Servers */}
          {visibleData.servers.map((s) => {
            const box = layout.serverCoords.get(s.id)!
            const isHl = activePoolIds.has(s.poolId) || selectedServerId === s.id
            const down = isSrvDown(s)
            const lbl = getSrvLabel(s, isDark)
            const dotColor = down
              ? palette.errColor
              : s.state === 'drain'
              ? palette.warnColor
              : !s.runtime_status || s.runtime_status.toUpperCase() === 'UNKNOWN'
              ? palette.textMuted
              : palette.okColor
            return (
              <g
                key={`srv-${s.id}`}
                transform={`translate(${box.x}, ${box.y})`}
                onClick={() => openServerDrawer(s)}
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={box.w}
                  height={box.h}
                  rx="10"
                  fill={
                    selectedServerId === s.id
                      ? palette.cardHlBg
                      : down
                      ? palette.cardDownBg
                      : palette.cardBg
                  }
                  stroke={
                    isHl
                      ? palette.brandBorder
                      : down
                      ? palette.cardWarnBorder
                      : palette.cardBorder
                  }
                  strokeWidth={isHl ? 1.5 : 1}
                />
                <circle cx="14" cy="22" r="3.5" fill={dotColor} />
                <text x="24" y="26" fontSize="12.5" fontWeight="600" fill={palette.textPrimary}>
                  {s.name.length > 16 ? `${s.name.slice(0, 15)}...` : s.name}
                </text>
                <text
                  x={box.w - 11}
                  y="25"
                  fontSize="10.5"
                  fontWeight="600"
                  textAnchor="end"
                  fill={lbl.color}
                >
                  {lbl.text}
                </text>
                <text
                  x="14"
                  y="49"
                  fontSize="11"
                  fill={palette.textSecondary}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  {s.address}:{s.port}
                </text>
                <text
                  x={box.w - 11}
                  y="49"
                  fontSize="10.5"
                  textAnchor="end"
                  fill={palette.textMuted}
                  fontFamily="Cascadia Mono, Consolas, Microsoft YaHei UI, PingFang SC, sans-serif"
                >
                  权重 {s.weight} · {s.check_duration_ms}ms
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {/* Unified Precision Cloud Live Member Control Drawer */}
      <Drawer
        title={selectedServer ? `成员调度：${selectedServer.name}` : '成员调度'}
        width={420}
        open={selectedServer !== null}
        onClose={() => setSelectedServerId(null)}
      >
        {selectedServer && (
          <div className="space-y-5">
            <div
              className="rounded-[10px] border p-4 text-[12.5px]"
              style={{
                borderColor: 'var(--pc-border)',
                background: 'var(--pc-surface-subtle)'
              }}
            >
              <div className="grid grid-cols-2 gap-y-3">
                <div className="pc-text-muted">所属后端组</div>
                <div className="flex items-center gap-1.5">
                  <span className="mono-num font-semibold pc-text">{selectedServer.poolName}</span>
                  {selectedServer.is_backup && <SoftTag tone="amber">热备</SoftTag>}
                </div>
                <div className="pc-text-muted">目标地址</div>
                <div className="mono-num pc-text">
                  {selectedServer.address}:{selectedServer.port}
                </div>
                <div className="pc-text-muted">健康状态</div>
                <div>
                  <BackendHealthBadge
                    server={{
                      ...selectedServer,
                      pool_id: selectedServer.poolId,
                      maxconn: 0,
                      check_enabled: true
                    }}
                  />
                </div>
                <div className="pc-text-muted">会话 / 耗时</div>
                <div className="mono-num pc-text">
                  {selectedServer.active_sessions} / {selectedServer.check_duration_ms}ms
                </div>
              </div>
            </div>

            {canWrite && (
              <>
                <div
                  className="rounded-[2px] border p-4"
                  style={{
                    borderColor: 'var(--pc-border)',
                    background: 'var(--pc-surface)'
                  }}
                >
                  <div className="mb-2 flex items-center justify-between text-[12px]">
                    <div className="flex items-center gap-2 pc-text-muted">
                      <span className="font-medium pc-text">流量权重</span>
                      <span className="inline-flex items-center gap-1">
                        {WEIGHT_PRESETS.map((p) => (
                          <button
                            key={p}
                            type="button"
                            disabled={submitting}
                            onClick={() => commitWeight(p)}
                            className="mono-num cursor-pointer rounded-[2px] border px-2 py-0.5 text-[11.5px]"
                            style={{
                              borderColor:
                                weightInput === p ? 'var(--pc-brand)' : 'var(--pc-border-strong)',
                              background:
                                weightInput === p ? 'var(--pc-brand-soft)' : 'var(--pc-surface)',
                              color: weightInput === p ? 'var(--pc-brand)' : 'var(--pc-text)'
                            }}
                          >
                            {p}
                          </button>
                        ))}
                      </span>
                    </div>
                    <input
                      type="text"
                      inputMode="numeric"
                      disabled={submitting}
                      value={weightDraft}
                      onChange={(e) => {
                        const clean = e.target.value.replace(/[^0-9]/g, '')
                        setWeightDraft(clean)
                        const num = Number.parseInt(clean, 10)
                        if (!Number.isNaN(num)) setWeightInput(Math.max(0, Math.min(100, num)))
                      }}
                      onBlur={() => {
                        const parsed = Number.parseInt(weightDraft.trim(), 10)
                        if (Number.isNaN(parsed)) {
                          setWeightDraft(String(selectedServer.weight))
                          setWeightInput(selectedServer.weight)
                        } else {
                          commitWeight(parsed)
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      }}
                      className="mono-num h-[26px] w-[58px] rounded-[2px] border px-2 text-right text-[12px]"
                      style={{
                        borderColor: 'var(--pc-border-strong)',
                        background: 'var(--pc-surface)',
                        color: 'var(--pc-text)'
                      }}
                    />
                  </div>

                  <Slider
                    min={0}
                    max={100}
                    value={weightInput}
                    disabled={submitting}
                    onChange={(v) => {
                      setWeightInput(v)
                      setWeightDraft(String(v))
                    }}
                    onChangeComplete={(v) => commitWeight(v)}
                  />
                </div>

                <div
                  className="flex items-center justify-between rounded-[2px] border p-4"
                  style={{
                    borderColor: 'var(--pc-border)',
                    background: 'var(--pc-surface)'
                  }}
                >
                  <span className="text-[12px] font-medium pc-text">运行状态</span>
                  <div className="xc-seg-group" role="group">
                    <button
                      type="button"
                      disabled={submitting || selectedServer.state === 'ready'}
                      onClick={() => runAction({ state: 'ready' })}
                      className={`xc-seg-btn ${
                        selectedServer.state === 'ready' ? 'active' : ''
                      }`}
                    >
                      正常启用
                    </button>

                    <Popconfirm
                      title="确认将权重置零（不分配新连接，保持存量会话）？"
                      disabled={submitting || selectedServer.state === 'drain'}
                      onConfirm={() => runAction({ state: 'drain' })}
                    >
                      <button
                        type="button"
                        disabled={submitting || selectedServer.state === 'drain'}
                        className={`xc-seg-btn ${
                          selectedServer.state === 'drain' ? 'active' : ''
                        }`}
                      >
                        权重置零
                      </button>
                    </Popconfirm>

                    <Popconfirm
                      title="确认暂停该后端服务器转发？"
                      disabled={submitting || selectedServer.state === 'maint'}
                      onConfirm={() => runAction({ state: 'maint' })}
                    >
                      <button
                        type="button"
                        disabled={submitting || selectedServer.state === 'maint'}
                        className={`xc-seg-btn ${
                          selectedServer.state === 'maint' ? 'active' : ''
                        }`}
                      >
                        暂停转发
                      </button>
                    </Popconfirm>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </Drawer>
    </div>
  )
}
