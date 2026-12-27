import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Popconfirm, Slider } from 'antd'
import { useThemeMode } from '../../context/ThemeContext'
import type { LBClusterItem } from '../../types'
import { resolveDisplayEndpointHost } from './CloudBadges'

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
  onRefresh?: () => void
  refreshing?: boolean
}

interface Point {
  x: number
  y: number
}

type EntitySelection =
  | { type: 'vip' }
  | { type: 'node'; id: number }
  | { type: 'listener'; id: number }
  | { type: 'pool'; id: number }
  | { type: 'server'; id: number; poolId: number }

const ALGO_ZH: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

const WEIGHT_PRESETS = [0, 50, 100]

/* Compact 5-tier circular service-mesh coordinates */
const CANVAS_W = 890
const X_VIP = 74
const X_NODE = 200
const X_LISTENER = 374
const X_POOL = 556
const X_SERVER = 700

const R_VIP = 31
const R_NODE = 22
const R_LISTENER = 27
const R_POOL = 29
const R_SERVER = 15

const TOP_PAD = 42
const BOTTOM_PAD = 44
const MIN_GROUP_H = 114
const SRV_STEP = 48
const GROUP_GAP = 22
const LISTENER_MIN_GAP = 104
const NODE_STEP = 96

function cubicCurve(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(28, (x2 - x1) * 0.48)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

function cubicMidpoint(x1: number, y1: number, x2: number, y2: number): Point {
  const dx = Math.max(28, (x2 - x1) * 0.48)
  const cx1 = x1 + dx
  const cx2 = x2 - dx
  return {
    x: 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2,
    y: 0.125 * y1 + 0.375 * y1 + 0.375 * y2 + 0.125 * y2
  }
}

function arrowPoints(x: number, y: number): string {
  return `${x},${y} ${x - 7},${y - 3.6} ${x - 5.2},${y} ${x - 7},${y + 3.6}`
}

function isSrvDown(s: { state: string; runtime_status: string }): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'maint' || rt.startsWith('DOWN') || rt.startsWith('MAINT')
}

function getProtoColor(proto: string, isDark: boolean) {
  const p = (proto || 'http').toLowerCase()
  if (p === 'https') {
    return {
      color: isDark ? '#38bdf8' : '#0284c7',
      arc: isDark ? '#38bdf8' : '#0284c7',
      soft: isDark ? 'rgba(56, 189, 248, 0.15)' : 'rgba(2, 132, 199, 0.1)',
      label: 'HTTPS'
    }
  }
  if (p === 'tcp') {
    return {
      color: isDark ? '#a78bfa' : '#7c3aed',
      arc: isDark ? '#a78bfa' : '#7c3aed',
      soft: isDark ? 'rgba(167, 139, 250, 0.15)' : 'rgba(124, 58, 237, 0.1)',
      label: 'TCP'
    }
  }
  return {
    color: isDark ? '#fbbf24' : '#d97706',
    arc: isDark ? '#fbbf24' : '#d97706',
    soft: isDark ? 'rgba(251, 191, 36, 0.15)' : 'rgba(217, 119, 6, 0.1)',
    label: 'HTTP'
  }
}

function getSrvMeta(
  s: { state: string; runtime_status: string; weight?: number },
  isDark: boolean
) {
  const rt = (s.runtime_status || '').toUpperCase()
  if (s.state === 'maint' || rt.startsWith('MAINT')) {
    return {
      text: '暂停转发',
      tone: 'err' as const,
      color: isDark ? '#f87171' : '#dc2626',
      bg: isDark ? 'rgba(248, 113, 113, 0.16)' : 'rgba(220, 38, 38, 0.1)'
    }
  }
  if (s.state === 'drain' || rt.startsWith('DRAIN') || s.weight === 0) {
    return {
      text: '权重为 0',
      tone: 'warn' as const,
      color: isDark ? '#fbbf24' : '#d97706',
      bg: isDark ? 'rgba(251, 191, 36, 0.16)' : 'rgba(217, 119, 6, 0.1)'
    }
  }
  if (rt.startsWith('DOWN')) {
    return {
      text: '探测异常',
      tone: 'err' as const,
      color: isDark ? '#f87171' : '#dc2626',
      bg: isDark ? 'rgba(248, 113, 113, 0.16)' : 'rgba(220, 38, 38, 0.1)'
    }
  }
  if (!rt || rt === 'UNKNOWN') {
    return {
      text: '待探测',
      tone: 'muted' as const,
      color: isDark ? '#94a3b8' : '#64748b',
      bg: isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(100, 116, 139, 0.1)'
    }
  }
  return {
    text: '运行正常',
    tone: 'ok' as const,
    color: isDark ? '#34d399' : '#059669',
    bg: isDark ? 'rgba(52, 211, 153, 0.16)' : 'rgba(5, 150, 105, 0.1)'
  }
}

export const TopologyGraph: React.FC<TopologyGraphProps> = ({
  data,
  canWrite,
  onRuntimeControl,
  onRefresh,
  refreshing = false
}) => {
  const { isDark } = useThemeMode()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState<number>(CANVAS_W)
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit')
  const [manualZoom, setManualZoom] = useState<number>(1)
  const [animateFlow, setAnimateFlow] = useState<boolean>(true)
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true)

  const [focusListenerId, setFocusListenerId] = useState<'all' | number>('all')
  const [onlyAbnormal, setOnlyAbnormal] = useState<boolean>(false)
  const [hoverTarget, setHoverTarget] = useState<EntitySelection | null>(null)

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

  /* Auto-select first abnormal server (or master node / VIP) so Inspector is immediately informative */
  const defaultSelection = useMemo<EntitySelection>(() => {
    const firstDown = allServersFlat.find((s) => isSrvDown(s))
    if (firstDown) return { type: 'server', id: firstDown.id, poolId: firstDown.poolId }
    if (allServersFlat.length > 0) {
      return { type: 'server', id: allServersFlat[0].id, poolId: allServersFlat[0].poolId }
    }
    const master = data.cluster.nodes.find((n) => n.vip_holder) || data.cluster.nodes[0]
    if (master) return { type: 'node', id: master.id }
    return { type: 'vip' }
  }, [allServersFlat, data.cluster.nodes])

  const [selection, setSelection] = useState<EntitySelection>(defaultSelection)
  const initialWeight =
    defaultSelection.type === 'server'
      ? allServersFlat.find((s) => s.id === defaultSelection.id)?.weight ?? 100
      : 100
  const [weightInput, setWeightInput] = useState<number>(initialWeight)
  const [weightDraft, setWeightDraft] = useState<string>(String(initialWeight))
  const [submitting, setSubmitting] = useState<boolean>(false)

  /* Keep selection valid if cluster changes or server disappears */
  useEffect(() => {
    if (selection.type === 'server' && !allServersFlat.some((s) => s.id === selection.id)) {
      setSelection(defaultSelection)
    } else if (selection.type === 'pool' && !data.pools.some((p) => p.id === selection.id)) {
      setSelection(defaultSelection)
    } else if (
      selection.type === 'listener' &&
      !data.listeners.some((l) => l.id === selection.id)
    ) {
      setSelection(defaultSelection)
    } else if (
      selection.type === 'node' &&
      !data.cluster.nodes.some((n) => n.id === selection.id)
    ) {
      setSelection(defaultSelection)
    }
  }, [selection, allServersFlat, data, defaultSelection])

  const selectedServer =
    selection.type === 'server'
      ? allServersFlat.find((s) => s.id === selection.id) || null
      : null

  useEffect(() => {
    if (selectedServer) {
      setWeightInput(selectedServer.weight)
      setWeightDraft(String(selectedServer.weight))
    }
  }, [selectedServer?.id, selectedServer?.weight])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const update = () => {
      if (el.clientWidth > 0) setViewportWidth(el.clientWidth)
    }
    update()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [inspectorOpen])

  const palette = useMemo(
    () =>
      isDark
        ? {
            hubFill: '#12213d',
            hubRing: '#3b82f6',
            hubOuter: 'rgba(59, 130, 246, 0.25)',
            nodeFill: '#131d30',
            ringTrack: '#243047',
            pillBg: '#162033',
            pillBorder: 'rgba(148, 163, 184, 0.24)',
            pillText: '#cbd5e1',
            edgeBase: '#475569',
            edgeMuted: '#334155',
            ok: '#34d399',
            okFill: 'rgba(16, 185, 129, 0.14)',
            warn: '#fbbf24',
            warnFill: 'rgba(245, 158, 11, 0.14)',
            err: '#f87171',
            errFill: 'rgba(239, 68, 68, 0.16)',
            brand: '#60a5fa',
            textStrong: '#f3f4f6',
            text: '#d1d5db',
            textMuted: '#94a3b8',
            selectRing: '#60a5fa'
          }
        : {
            hubFill: '#eff6ff',
            hubRing: '#2563eb',
            hubOuter: 'rgba(37, 99, 235, 0.16)',
            nodeFill: '#ffffff',
            ringTrack: '#e2e8f0',
            pillBg: '#ffffff',
            pillBorder: '#cbd5e1',
            pillText: '#334155',
            edgeBase: '#94a3b8',
            edgeMuted: '#cbd5e1',
            ok: '#10b981',
            okFill: '#ecfdf5',
            warn: '#d97706',
            warnFill: '#fffbeb',
            err: '#dc2626',
            errFill: '#fef2f2',
            brand: '#0064c8',
            textStrong: '#0f172a',
            text: '#334155',
            textMuted: '#64748b',
            selectRing: '#0064c8'
          },
    [isDark]
  )

  const poolAbnormalSet = useMemo(() => {
    const set = new Set<number>()
    data.pools.forEach((p) => {
      if (p.servers.some((s) => isSrvDown(s))) set.add(p.id)
    })
    return set
  }, [data.pools])

  const abnormalCount = useMemo(() => {
    const lCnt = data.listeners.filter(
      (lr) => lr.default_pool_id !== null && poolAbnormalSet.has(lr.default_pool_id)
    ).length
    return Math.max(lCnt, poolAbnormalSet.size)
  }, [data.listeners, poolAbnormalSet])

  useEffect(() => {
    if (onlyAbnormal && abnormalCount === 0) setOnlyAbnormal(false)
  }, [onlyAbnormal, abnormalCount])

  const visibleData = useMemo(() => {
    let visListeners = data.listeners
    if (focusListenerId !== 'all') {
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
    if (focusListenerId !== 'all') {
      visPools = data.pools.filter((p) => refPoolIds.has(p.id))
    } else if (onlyAbnormal) {
      visPools = data.pools.filter((p) => poolAbnormalSet.has(p.id) || refPoolIds.has(p.id))
    }

    const poolOrder = new Map<number, number>()
    visListeners.forEach((lr, idx) => {
      if (lr.default_pool_id !== null && !poolOrder.has(lr.default_pool_id)) {
        poolOrder.set(lr.default_pool_id, idx)
      }
    })
    const orderedPools = [...visPools].sort((a, b) => {
      const oa = poolOrder.has(a.id) ? poolOrder.get(a.id)! : 9999
      const ob = poolOrder.has(b.id) ? poolOrder.get(b.id)! : 9999
      return oa - ob || a.id - b.id
    })

    const visServers = orderedPools.flatMap((p) =>
      p.servers.map((s) => ({
        ...s,
        poolName: p.name,
        poolId: p.id
      }))
    )

    return {
      listeners: visListeners,
      pools: orderedPools,
      servers: visServers
    }
  }, [data, focusListenerId, onlyAbnormal, poolAbnormalSet])

  const clusterVips = useMemo(() => {
    if (data.cluster.keepalived_enabled && data.cluster.vip_addresses?.length) {
      return data.cluster.vip_addresses.map((v) => v.split('/')[0])
    }
    if (data.cluster.keepalived_enabled && data.cluster.vip_address) {
      return [data.cluster.vip_address]
    }
    return []
  }, [data.cluster])

  const primaryVipLabel =
    clusterVips[0] || data.cluster.nodes[0]?.address || data.cluster.name

  /* Group-centered circular mesh layout */
  const layout = useMemo(() => {
    const poolPos = new Map<number, Point>()
    const serverPos = new Map<number, Point>()

    let cursorY = TOP_PAD
    visibleData.pools.forEach((p) => {
      const cnt = p.servers.length
      if (cnt > 0) {
        const stackSpan = (cnt - 1) * SRV_STEP + R_SERVER * 2 + 12
        const blockH = Math.max(MIN_GROUP_H, stackSpan)
        const centerY = cursorY + blockH / 2
        poolPos.set(p.id, { x: X_POOL, y: centerY })

        const firstSrvY = centerY - ((cnt - 1) * SRV_STEP) / 2
        p.servers.forEach((s, idx) => {
          serverPos.set(s.id, { x: X_SERVER, y: firstSrvY + idx * SRV_STEP })
        })
        cursorY += blockH + GROUP_GAP
      } else {
        const centerY = cursorY + MIN_GROUP_H / 2
        poolPos.set(p.id, { x: X_POOL, y: centerY })
        cursorY += MIN_GROUP_H + GROUP_GAP
      }
    })

    // Align listeners horizontally to target pools (with non-overlap spacing)
    const listenerPos = new Map<number, Point>()
    const byPool = new Map<number, typeof visibleData.listeners>()
    const orphanListeners: typeof visibleData.listeners = []

    visibleData.listeners.forEach((lr) => {
      if (lr.default_pool_id !== null && poolPos.has(lr.default_pool_id)) {
        const arr = byPool.get(lr.default_pool_id) || []
        arr.push(lr)
        byPool.set(lr.default_pool_id, arr)
      } else {
        orphanListeners.push(lr)
      }
    })

    const desiredL: { id: number; y: number }[] = []
    byPool.forEach((lrs, pid) => {
      const py = poolPos.get(pid)!.y
      const startY = py - ((lrs.length - 1) * LISTENER_MIN_GAP) / 2
      lrs.forEach((lr, idx) => {
        desiredL.push({ id: lr.id, y: Math.max(TOP_PAD + R_LISTENER + 8, startY + idx * LISTENER_MIN_GAP) })
      })
    })
    desiredL.sort((a, b) => a.y - b.y)

    let minY = TOP_PAD + R_LISTENER + 8
    desiredL.forEach((item) => {
      const y = Math.max(item.y, minY)
      listenerPos.set(item.id, { x: X_LISTENER, y })
      minY = y + LISTENER_MIN_GAP
    })
    orphanListeners.forEach((lr) => {
      listenerPos.set(lr.id, { x: X_LISTENER, y: minY })
      minY += LISTENER_MIN_GAP
    })

    const rightYs = [
      ...Array.from(listenerPos.values()).map((pt) => pt.y + R_LISTENER + 32),
      ...Array.from(poolPos.values()).map((pt) => pt.y + R_POOL + 34),
      ...Array.from(serverPos.values()).map((pt) => pt.y + R_SERVER + 16)
    ]
    const minRightTop =
      Math.min(
        TOP_PAD + 36,
        ...[
          ...Array.from(listenerPos.values()).map((pt) => pt.y - R_LISTENER),
          ...Array.from(poolPos.values()).map((pt) => pt.y - R_POOL),
          ...Array.from(serverPos.values()).map((pt) => pt.y - R_SERVER)
        ]
      ) || TOP_PAD
    const maxRightBot = rightYs.length > 0 ? Math.max(...rightYs) : 340
    const midY = (minRightTop + maxRightBot) / 2

    // Center Access Nodes around midY
    const nodePos = new Map<number, Point>()
    const nCnt = data.cluster.nodes.length
    const firstNodeY =
      nCnt > 0 ? Math.max(TOP_PAD + R_NODE + 10, midY - ((nCnt - 1) * NODE_STEP) / 2) : midY
    data.cluster.nodes.forEach((n, idx) => {
      nodePos.set(n.id, { x: X_NODE, y: firstNodeY + idx * NODE_STEP })
    })

    // VIP Hub vertically centered with nodes (or overall midY)
    const vipY =
      nCnt > 0
        ? (firstNodeY + (firstNodeY + (nCnt - 1) * NODE_STEP)) / 2
        : midY

    const nodeBot = nCnt > 0 ? firstNodeY + (nCnt - 1) * NODE_STEP + R_NODE + 34 : 0
    const height = Math.max(460, Math.ceil(Math.max(maxRightBot, nodeBot, vipY + R_VIP + 42) + BOTTOM_PAD))

    return {
      width: CANVAS_W,
      height,
      vipPos: { x: X_VIP, y: vipY },
      nodePos,
      listenerPos,
      poolPos,
      serverPos
    }
  }, [data.cluster.nodes, visibleData])

  /* End-to-end highlight trace on hover */
  const trace = useMemo(() => {
    const active = hoverTarget !== null
    const vip = active
    const nodes = new Set<number>()
    const listeners = new Set<number>()
    const pools = new Set<number>()
    const servers = new Set<number>()

    if (!hoverTarget) {
      return { active: false, vip: false, nodes, listeners, pools, servers }
    }

    if (hoverTarget.type === 'vip') {
      data.cluster.nodes.forEach((n) => nodes.add(n.id))
      visibleData.listeners.forEach((lr) => listeners.add(lr.id))
      visibleData.pools.forEach((p) => pools.add(p.id))
      visibleData.servers.forEach((s) => servers.add(s.id))
    } else if (hoverTarget.type === 'node') {
      nodes.add(hoverTarget.id)
      visibleData.listeners.forEach((lr) => {
        listeners.add(lr.id)
        if (lr.default_pool_id !== null) pools.add(lr.default_pool_id)
      })
      visibleData.servers.forEach((s) => {
        if (pools.has(s.poolId)) servers.add(s.id)
      })
    } else if (hoverTarget.type === 'listener') {
      data.cluster.nodes.forEach((n) => nodes.add(n.id))
      listeners.add(hoverTarget.id)
      const lr = visibleData.listeners.find((l) => l.id === hoverTarget.id)
      if (lr?.default_pool_id !== null && lr?.default_pool_id !== undefined) {
        pools.add(lr.default_pool_id)
        visibleData.servers.forEach((s) => {
          if (s.poolId === lr.default_pool_id) servers.add(s.id)
        })
      }
    } else if (hoverTarget.type === 'pool') {
      data.cluster.nodes.forEach((n) => nodes.add(n.id))
      pools.add(hoverTarget.id)
      visibleData.listeners.forEach((lr) => {
        if (lr.default_pool_id === hoverTarget.id) listeners.add(lr.id)
      })
      visibleData.servers.forEach((s) => {
        if (s.poolId === hoverTarget.id) servers.add(s.id)
      })
    } else if (hoverTarget.type === 'server') {
      data.cluster.nodes.forEach((n) => nodes.add(n.id))
      pools.add(hoverTarget.poolId)
      servers.add(hoverTarget.id)
      visibleData.listeners.forEach((lr) => {
        if (lr.default_pool_id === hoverTarget.poolId) listeners.add(lr.id)
      })
    }

    return { active, vip, nodes, listeners, pools, servers }
  }, [hoverTarget, data.cluster.nodes, visibleData])

  const effectiveScale = useMemo(() => {
    if (zoomMode === 'manual') return manualZoom
    const fit = (viewportWidth - 16) / layout.width
    return Math.max(0.72, Math.min(1.06, Number(fit.toFixed(3))))
  }, [zoomMode, manualZoom, viewportWidth, layout.width])

  const stepZoom = (delta: number) => {
    const base = zoomMode === 'fit' ? effectiveScale : manualZoom
    setZoomMode('manual')
    setManualZoom(Math.max(0.65, Math.min(1.4, Number((base + delta).toFixed(2)))))
  }

  const selectEntity = (next: EntitySelection) => {
    setSelection(next)
    setInspectorOpen(true)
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

  const hasVipHolder = data.cluster.nodes.some((n) => n.vip_holder)
  const primaryActiveNode =
    data.cluster.nodes.find((n) => n.vip_holder) ||
    data.cluster.nodes.find((n) => n.status === 'online') ||
    data.cluster.nodes[0] ||
    null

  /* Inspector resolved entities */
  const inspectedNode =
    selection.type === 'node'
      ? data.cluster.nodes.find((n) => n.id === selection.id) || null
      : null
  const inspectedListener =
    selection.type === 'listener'
      ? data.listeners.find((l) => l.id === selection.id) || null
      : null
  const inspectedPool =
    selection.type === 'pool'
      ? data.pools.find((p) => p.id === selection.id) || null
      : null
  const selectedServerPool = selectedServer
    ? data.pools.find((p) => p.id === selectedServer.poolId) || null
    : null
  const serverTrafficSharePct = useMemo(() => {
    if (!selectedServer || !selectedServerPool) return 0
    if (isSrvDown(selectedServer) || selectedServer.state !== 'ready' || selectedServer.weight <= 0) {
      return 0
    }
    const activeSum = selectedServerPool.servers
      .filter((s) => !isSrvDown(s) && s.state === 'ready' && s.weight > 0)
      .reduce((acc, s) => acc + s.weight, 0)
    if (activeSum <= 0) return 0
    return (selectedServer.weight / activeSum) * 100
  }, [selectedServer, selectedServerPool])

  const totalHealthyServers = allServersFlat.filter((s) => !isSrvDown(s) && s.state === 'ready').length
  const totalActiveConns = data.cluster.nodes.reduce((acc, n) => acc + (n.active_conns || 0), 0)

  return (
    <div className="mesh-shell">
      {/* Left Interactive Donut-Node Graph Pane */}
      <div className="mesh-stage-pane">
        {/* Compact Single-Row Filter Bar */}
        <div className="mesh-topbar">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={`mesh-filter-pill ${
                focusListenerId === 'all' && !onlyAbnormal ? 'active' : ''
              }`}
              onClick={() => {
                setFocusListenerId('all')
                setOnlyAbnormal(false)
              }}
            >
              <span>全部链路</span>
              <span className="mono-num opacity-75">({data.listeners.length})</span>
            </button>

            {data.listeners.map((lr) => {
              const pc = getProtoColor(lr.protocol, isDark)
              const isAct = focusListenerId === lr.id
              return (
                <button
                  key={lr.id}
                  type="button"
                  className={`mesh-filter-pill mono-num ${isAct ? 'active' : ''}`}
                  onClick={() => {
                    setFocusListenerId(isAct ? 'all' : lr.id)
                    setOnlyAbnormal(false)
                  }}
                >
                  <span
                    className="inline-block h-[6px] w-[6px] rounded-full"
                    style={{ background: pc.color }}
                  />
                  <span>
                    :{lr.bind_port} {lr.name}
                  </span>
                </button>
              )
            })}

            {abnormalCount > 0 && (
              <button
                type="button"
                className={`mesh-filter-pill danger ${onlyAbnormal ? 'active' : ''}`}
                onClick={() => {
                  setFocusListenerId('all')
                  setOnlyAbnormal((v) => !v)
                }}
              >
                <span>仅异常</span>
                <span className="mono-num">({abnormalCount})</span>
              </button>
            )}
          </div>

          {!inspectorOpen && (
            <button
              type="button"
              className="mesh-tool-btn active"
              onClick={() => setInspectorOpen(true)}
            >
              巡检面板
            </button>
          )}
        </div>

        {/* Circular Donut-Node SVG Graph Stage with Floating Canvas Controls */}
        <div ref={viewportRef} className="mesh-viewport">
          <div className="mesh-floating-tools">
            <button
              type="button"
              className={`mesh-tool-btn ${animateFlow ? 'active' : ''}`}
              onClick={() => setAnimateFlow((v) => !v)}
              title="切换流量动画"
            >
              <span
                className="inline-block h-[6px] w-[6px] rounded-full"
                style={{ background: animateFlow ? palette.ok : palette.textMuted }}
              />
              <span>动态流</span>
            </button>

            <button
              type="button"
              className="mesh-tool-btn mono-num"
              style={{ width: 24, padding: 0 }}
              onClick={() => stepZoom(-0.1)}
              title="缩小"
            >
              -
            </button>
            <button
              type="button"
              className="mesh-tool-btn mono-num"
              style={{ minWidth: 42 }}
              onClick={() => {
                setZoomMode('manual')
                setManualZoom(1)
              }}
              title="重置 100%"
            >
              {Math.round(effectiveScale * 100)}%
            </button>
            <button
              type="button"
              className="mesh-tool-btn mono-num"
              style={{ width: 24, padding: 0 }}
              onClick={() => stepZoom(0.1)}
              title="放大"
            >
              +
            </button>
            <button
              type="button"
              className={`mesh-tool-btn ${zoomMode === 'fit' ? 'active' : ''}`}
              onClick={() => setZoomMode('fit')}
              title="自适应窗口"
            >
              自适应
            </button>

            {onRefresh && (
              <button
                type="button"
                className="mesh-tool-btn"
                disabled={refreshing}
                onClick={onRefresh}
                title="刷新拓扑"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  className={refreshing ? 'animate-spin' : ''}
                >
                  <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" strokeLinecap="round" />
                  <path d="M13.5 2.5v2.8h-2.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}
          </div>
          <div
            style={{
              width: Math.ceil(layout.width * effectiveScale),
              height: Math.ceil(layout.height * effectiveScale),
              position: 'relative',
              flexShrink: 0
            }}
          >
            <svg
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              style={{
                display: 'block',
                transform: `scale(${effectiveScale})`,
                transformOrigin: 'top left'
              }}
            >
              <defs>
                <filter id="mesh-glow-blue" x="-40%" y="-40%" width="180%" height="180%">
                  <feGaussianBlur stdDeviation={isDark ? '5.5' : '3'} result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                <filter id="mesh-glow-green" x="-35%" y="-35%" width="170%" height="170%">
                  <feGaussianBlur stdDeviation={isDark ? '4' : '2'} result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                <filter id="mesh-glow-red" x="-40%" y="-40%" width="180%" height="180%">
                  <feGaussianBlur stdDeviation={isDark ? '4.5' : '2.5'} result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                <filter id="mesh-card-shadow" x="-20%" y="-20%" width="140%" height="140%">
                  <feDropShadow
                    dx="0"
                    dy="2"
                    stdDeviation="3"
                    floodColor={isDark ? '#000000' : '#0f172a'}
                    floodOpacity={isDark ? '0.45' : '0.09'}
                  />
                </filter>
              </defs>

              {/* Subtle Column Tier Labels at Top */}
              {[
                { x: X_VIP, label: 'VIP 入口' },
                { x: X_NODE, label: `接入节点 (${data.cluster.nodes.length})` },
                { x: X_LISTENER, label: `监听端口 (${visibleData.listeners.length})` },
                { x: X_POOL, label: `后端组 (${visibleData.pools.length})` },
                { x: X_SERVER + 52, label: `后端成员 (${visibleData.servers.length})` }
              ].map((t) => (
                <text
                  key={t.label}
                  x={t.x}
                  y={22}
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="600"
                  fill={palette.textMuted}
                  opacity={0.85}
                >
                  {t.label}
                </text>
              ))}

              {/* ===== EDGES TIER 0 -> TIER 1: VIP Hub -> Access Nodes ===== */}
              {data.cluster.nodes.map((n) => {
                const pt = layout.nodePos.get(n.id)
                if (!pt) return null
                const isStandby = data.cluster.keepalived_enabled && hasVipHolder && !n.vip_holder
                const isHl = trace.active && trace.nodes.has(n.id)
                const isDim = trace.active && !isHl
                const x1 = layout.vipPos.x + R_VIP + 6
                const y1 = layout.vipPos.y
                const x2 = pt.x - R_NODE - 5
                const y2 = pt.y
                const d = cubicCurve(x1, y1, x2, y2)
                const stroke = isStandby
                  ? palette.edgeMuted
                  : n.status === 'offline'
                    ? palette.err
                    : palette.ok
                return (
                  <g key={`e-vn-${n.id}`} opacity={isDim ? 0.16 : isStandby && !isHl ? 0.55 : 0.92}>
                    <path
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isHl ? 2.4 : isStandby ? 1.3 : 1.8}
                      strokeDasharray={isStandby ? '4 4' : undefined}
                    />
                    {animateFlow && !isStandby && n.status !== 'offline' && (
                      <path
                        d={d}
                        fill="none"
                        stroke={palette.ok}
                        strokeWidth={2.2}
                        strokeLinecap="round"
                        className="mesh-edge-flow"
                      />
                    )}
                    <polygon points={arrowPoints(x2 + 1, y2)} fill={stroke} />
                  </g>
                )
              })}

              {/* ===== EDGES TIER 1 -> TIER 2: Active Node(s) -> Listeners ===== */}
              {data.cluster.nodes.map((n) => {
                const from = layout.nodePos.get(n.id)
                if (!from) return null
                const isStandby = data.cluster.keepalived_enabled && hasVipHolder && !n.vip_holder
                const isPrimaryFan = primaryActiveNode?.id === n.id
                return visibleData.listeners.map((lr) => {
                  const to = layout.listenerPos.get(lr.id)
                  if (!to) return null
                  const pc = getProtoColor(lr.protocol, isDark)
                  const isHl =
                    trace.active && trace.nodes.has(n.id) && trace.listeners.has(lr.id)
                  const isDim = trace.active && !isHl
                  const x1 = from.x + R_NODE + 4
                  const y1 = from.y
                  const x2 = to.x - R_LISTENER - 6
                  const y2 = to.y
                  const d = cubicCurve(x1, y1, x2, y2)
                  const mid = cubicMidpoint(x1, y1, x2, y2)
                  const stroke = !lr.enabled
                    ? palette.err
                    : isHl
                      ? pc.color
                      : isStandby
                        ? palette.edgeMuted
                        : palette.edgeBase
                  const showEdgePill = isPrimaryFan && visibleData.listeners.length <= 6
                  return (
                    <g
                      key={`e-nl-${n.id}-${lr.id}`}
                      opacity={isDim ? 0.14 : isStandby && !isHl ? 0.35 : 0.9}
                    >
                      {isHl && (
                        <path d={d} fill="none" stroke={stroke} strokeWidth={5.5} opacity={0.18} />
                      )}
                      <path
                        d={d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={isHl ? 2.2 : isStandby ? 1.1 : 1.5}
                        strokeDasharray={isStandby || !lr.enabled ? '4 4' : undefined}
                      />
                      {animateFlow && !isStandby && lr.enabled && n.status !== 'offline' && (
                        <path
                          d={d}
                          fill="none"
                          stroke={isHl ? pc.color : palette.brand}
                          strokeWidth={2}
                          strokeLinecap="round"
                          className="mesh-edge-flow"
                          opacity={0.85}
                        />
                      )}
                      {(!isStandby || isHl) && (
                        <polygon points={arrowPoints(x2 + 2, y2)} fill={stroke} />
                      )}
                      {showEdgePill && (
                        <g transform={`translate(${mid.x}, ${mid.y})`}>
                          <rect
                            x={-21}
                            y={-9}
                            width={42}
                            height={18}
                            rx={9}
                            fill={palette.pillBg}
                            stroke={isHl ? pc.color : palette.pillBorder}
                            strokeWidth={1}
                          />
                          <text
                            x={0}
                            y={3.5}
                            textAnchor="middle"
                            fontSize="9.5"
                            fontWeight="600"
                            fill={isHl ? pc.color : palette.pillText}
                          >
                            {pc.label}
                          </text>
                        </g>
                      )}
                    </g>
                  )
                })
              })}

              {/* ===== EDGES TIER 2 -> TIER 3: Listeners -> Pool Donuts ===== */}
              {visibleData.listeners.map((lr) => {
                if (lr.default_pool_id === null) return null
                const from = layout.listenerPos.get(lr.id)
                const to = layout.poolPos.get(lr.default_pool_id)
                if (!from || !to) return null
                const pool = visibleData.pools.find((p) => p.id === lr.default_pool_id)
                const pc = getProtoColor(lr.protocol, isDark)
                const isHl =
                  trace.active &&
                  trace.listeners.has(lr.id) &&
                  trace.pools.has(lr.default_pool_id)
                const isDim = trace.active && !isHl
                const x1 = from.x + R_LISTENER + 5
                const y1 = from.y
                const x2 = to.x - R_POOL - 7
                const y2 = to.y
                const d = cubicCurve(x1, y1, x2, y2)
                const mid = cubicMidpoint(x1, y1, x2, y2)
                const stroke = !lr.enabled ? palette.err : isHl ? pc.color : palette.edgeBase

                const healthySrvs =
                  pool?.servers.filter((s) => !isSrvDown(s) && s.check_duration_ms > 0) || []
                const avgMs =
                  healthySrvs.length > 0
                    ? Math.round(
                        healthySrvs.reduce((acc, s) => acc + s.check_duration_ms, 0) /
                          healthySrvs.length
                      )
                    : 0
                const pillText = avgMs > 0 ? `${pc.label} · ${avgMs}ms` : pc.label
                const pillW = avgMs > 0 ? 68 : 44

                return (
                  <g key={`e-lp-${lr.id}-${lr.default_pool_id}`} opacity={isDim ? 0.14 : 0.94}>
                    {isHl && (
                      <path d={d} fill="none" stroke={stroke} strokeWidth={6} opacity={0.18} />
                    )}
                    <path
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isHl ? 2.4 : 1.7}
                      strokeDasharray={!lr.enabled ? '4 4' : undefined}
                    />
                    {animateFlow && lr.enabled && (
                      <path
                        d={d}
                        fill="none"
                        stroke={pc.color}
                        strokeWidth={2.2}
                        strokeLinecap="round"
                        className="mesh-edge-flow"
                      />
                    )}
                    <polygon points={arrowPoints(x2 + 2, y2)} fill={stroke} />
                    <g transform={`translate(${mid.x}, ${mid.y})`}>
                      <rect
                        x={-pillW / 2}
                        y={-9.5}
                        width={pillW}
                        height={19}
                        rx={9.5}
                        fill={palette.pillBg}
                        stroke={isHl ? pc.color : palette.pillBorder}
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={3.5}
                        textAnchor="middle"
                        fontSize="9.5"
                        fontWeight="600"
                        fill={isHl ? pc.color : palette.pillText}
                      >
                        {pillText}
                      </text>
                    </g>
                  </g>
                )
              })}

              {/* ===== EDGES TIER 3 -> TIER 4: Pool Donuts -> Backend Servers ===== */}
              {visibleData.servers.map((s) => {
                const from = layout.poolPos.get(s.poolId)
                const to = layout.serverPos.get(s.id)
                if (!from || !to) return null
                const down = isSrvDown(s)
                const drain = !down && (s.state === 'drain' || s.weight === 0)
                const isHl =
                  trace.active && trace.pools.has(s.poolId) && trace.servers.has(s.id)
                const isDim = trace.active && !isHl
                const x1 = from.x + R_POOL + 5
                const y1 = from.y
                const x2 = to.x - R_SERVER - 6
                const y2 = to.y
                const d = cubicCurve(x1, y1, x2, y2)
                const stroke = down
                  ? palette.err
                  : drain
                    ? palette.warn
                    : isHl
                      ? palette.brand
                      : palette.ok
                return (
                  <g key={`e-ps-${s.poolId}-${s.id}`} opacity={isDim ? 0.14 : 0.94}>
                    {isHl && (
                      <path d={d} fill="none" stroke={stroke} strokeWidth={5.5} opacity={0.2} />
                    )}
                    <path
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isHl || down ? 2.1 : 1.5}
                      strokeDasharray={down || drain || s.is_backup ? '4 3.5' : undefined}
                      opacity={down ? 0.95 : 0.72}
                    />
                    {animateFlow && !down && !drain && !s.is_backup && (
                      <path
                        d={d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={2.2}
                        strokeLinecap="round"
                        className="mesh-edge-flow"
                      />
                    )}
                    <polygon points={arrowPoints(x2 + 2, y2)} fill={stroke} />
                  </g>
                )
              })}

              {/* ===== TIER 0 NODE: Central LB VIP Hub ===== */}
              {(() => {
                const { x, y } = layout.vipPos
                const isSel = selection.type === 'vip'
                const isDim = trace.active && !trace.vip
                return (
                  <g
                    className="mesh-node-g"
                    transform={`translate(${x}, ${y})`}
                    opacity={isDim ? 0.22 : 1}
                    onMouseEnter={() => setHoverTarget({ type: 'vip' })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => selectEntity({ type: 'vip' })}
                  >
                    <circle
                      r={R_VIP + 9}
                      fill={palette.hubOuter}
                      opacity={isSel ? 0.95 : 0.6}
                    />
                    <circle
                      r={R_VIP + 4}
                      fill="none"
                      stroke={palette.hubRing}
                      strokeWidth={isSel ? 2 : 1.2}
                      strokeOpacity={isSel ? 0.95 : 0.45}
                    />
                    <circle
                      r={R_VIP}
                      fill={palette.hubFill}
                      stroke={palette.hubRing}
                      strokeWidth={3.5}
                      filter={isDark ? 'url(#mesh-glow-blue)' : 'url(#mesh-card-shadow)'}
                    />
                    {/* Crisp LB split-flow vector icon */}
                    <g
                      stroke={isDark ? '#93c5fd' : '#1d4ed8'}
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      fill="none"
                    >
                      <line x1="-10" y1="0" x2="2" y2="0" />
                      <path d="M2 0 C5 0, 5 -7, 9 -7" />
                      <path d="M2 0 L9 0" />
                      <path d="M2 0 C5 0, 5 7, 9 7" />
                      <circle cx="-11" cy="0" r="2" fill={isDark ? '#93c5fd' : '#1d4ed8'} />
                      <circle cx="10.5" cy="-7" r="1.8" fill={isDark ? '#93c5fd' : '#1d4ed8'} />
                      <circle cx="10.5" cy="0" r="1.8" fill={isDark ? '#93c5fd' : '#1d4ed8'} />
                      <circle cx="10.5" cy="7" r="1.8" fill={isDark ? '#93c5fd' : '#1d4ed8'} />
                    </g>
                    <text
                      y={R_VIP + 21}
                      textAnchor="middle"
                      fontSize="12"
                      fontWeight="700"
                      fill={palette.textStrong}
                    >
                      {data.cluster.keepalived_enabled ? 'LB VIP' : 'LB 入口'}
                    </text>
                    <text
                      y={R_VIP + 36}
                      textAnchor="middle"
                      fontSize="10.5"
                      fill={palette.textMuted}
                      fontFamily="JetBrains Mono, Cascadia Mono, Consolas, sans-serif"
                    >
                      {primaryVipLabel}
                    </text>
                  </g>
                )
              })()}

              {/* ===== TIER 1 NODES: Access Nodes (Master / Backup Satellite Rings) ===== */}
              {data.cluster.nodes.map((n) => {
                const pt = layout.nodePos.get(n.id)!
                const isSel = selection.type === 'node' && selection.id === n.id
                const isHl = trace.active && trace.nodes.has(n.id)
                const isDim = trace.active && !isHl
                const isActive = n.vip_holder || (!data.cluster.keepalived_enabled && n.status === 'online')
                const ringColor =
                  n.status === 'offline'
                    ? palette.err
                    : isActive
                      ? palette.ok
                      : palette.edgeBase
                return (
                  <g
                    key={`node-${n.id}`}
                    className="mesh-node-g"
                    transform={`translate(${pt.x}, ${pt.y})`}
                    opacity={isDim ? 0.22 : 1}
                    onMouseEnter={() => setHoverTarget({ type: 'node', id: n.id })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => selectEntity({ type: 'node', id: n.id })}
                  >
                    {(isSel || isHl) && (
                      <circle
                        r={R_NODE + 6}
                        fill="none"
                        stroke={palette.selectRing}
                        strokeWidth={1.6}
                        strokeDasharray={isSel ? undefined : '3 3'}
                      />
                    )}
                    <circle
                      r={R_NODE}
                      fill={isActive ? palette.okFill : palette.nodeFill}
                      stroke={ringColor}
                      strokeWidth={isActive ? 2.8 : 2}
                      filter={
                        isActive && isDark ? 'url(#mesh-glow-green)' : 'url(#mesh-card-shadow)'
                      }
                    />
                    {isActive ? (
                      <path
                        d="M-6 0.5 L-2 4.5 L6.5 -4.5"
                        fill="none"
                        stroke={ringColor}
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ) : (
                      <g
                        stroke={ringColor}
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        fill="none"
                      >
                        <path d="M-4.5 -3.5 A 6.5 6.5 0 1 0 4.5 -3.5" />
                        <line x1="0" y1="-7" x2="0" y2="-1" />
                      </g>
                    )}
                    {/* Mini role pill badge at top-right of ring */}
                    {n.vip_holder && (
                      <g transform={`translate(${R_NODE - 3}, ${-R_NODE + 3})`}>
                        <rect
                          x={-9}
                          y={-7}
                          width={18}
                          height={14}
                          rx={7}
                          fill={palette.hubRing}
                        />
                        <text
                          x={0}
                          y={3.2}
                          textAnchor="middle"
                          fontSize="8.5"
                          fontWeight="700"
                          fill="#ffffff"
                        >
                          主
                        </text>
                      </g>
                    )}
                    <text
                      y={R_NODE + 17}
                      textAnchor="middle"
                      fontSize="11.5"
                      fontWeight="600"
                      fill={palette.textStrong}
                    >
                      {n.name.length > 14 ? `${n.name.slice(0, 13)}...` : n.name}
                    </text>
                    <text
                      y={R_NODE + 31}
                      textAnchor="middle"
                      fontSize="10"
                      fill={palette.textMuted}
                      fontFamily="JetBrains Mono, Cascadia Mono, Consolas, sans-serif"
                    >
                      {n.address}
                    </text>
                  </g>
                )
              })}

              {/* ===== TIER 2 NODES: Listener Protocol Rings ===== */}
              {visibleData.listeners.map((lr) => {
                const pt = layout.listenerPos.get(lr.id)!
                const pc = getProtoColor(lr.protocol, isDark)
                const isSel = selection.type === 'listener' && selection.id === lr.id
                const isHl = trace.active && trace.listeners.has(lr.id)
                const isDim = trace.active && !isHl
                const r = R_LISTENER
                const circ = 2 * Math.PI * r
                const ringStroke = lr.enabled ? pc.arc : palette.err
                return (
                  <g
                    key={`lr-${lr.id}`}
                    className="mesh-node-g"
                    transform={`translate(${pt.x}, ${pt.y})`}
                    opacity={isDim ? 0.2 : 1}
                    onMouseEnter={() => setHoverTarget({ type: 'listener', id: lr.id })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => selectEntity({ type: 'listener', id: lr.id })}
                  >
                    {(isSel || isHl) && (
                      <circle
                        r={r + 7}
                        fill="none"
                        stroke={ringStroke}
                        strokeWidth={1.8}
                        strokeDasharray={isSel ? undefined : '3 3'}
                      />
                    )}
                    <circle
                      r={r}
                      fill={palette.nodeFill}
                      stroke={palette.ringTrack}
                      strokeWidth={4.5}
                      filter="url(#mesh-card-shadow)"
                    />
                    <circle
                      r={r}
                      fill="none"
                      stroke={ringStroke}
                      strokeWidth={4.5}
                      strokeDasharray={lr.enabled ? `${circ * 0.72} ${circ * 0.28}` : '5 5'}
                      strokeLinecap="round"
                      transform="rotate(-110)"
                    />
                    {/* Micro protocol vector icon above port number */}
                    {lr.protocol.toLowerCase() === 'https' ? (
                      <g
                        transform="translate(0, -10)"
                        stroke={ringStroke}
                        strokeWidth="1.4"
                        fill="none"
                      >
                        <rect x="-4.5" y="-1" width="9" height="6.5" rx="1.4" />
                        <path d="M-2.5 -1 V-3.4 A2.5 2.5 0 0 1 2.5 -3.4 V-1" />
                      </g>
                    ) : lr.protocol.toLowerCase() === 'tcp' ? (
                      <g
                        transform="translate(0, -10)"
                        stroke={ringStroke}
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        fill="none"
                      >
                        <line x1="-6" y1="-2" x2="6" y2="-2" />
                        <circle cx="2" cy="-2" r="1.5" fill={palette.nodeFill} />
                        <line x1="-6" y1="3" x2="6" y2="3" />
                        <circle cx="-2" cy="3" r="1.5" fill={palette.nodeFill} />
                      </g>
                    ) : (
                      <g
                        transform="translate(0, -10)"
                        stroke={ringStroke}
                        strokeWidth="1.35"
                        fill="none"
                      >
                        <circle cx="0" cy="0.5" r="5" />
                        <ellipse cx="0" cy="0.5" rx="2.2" ry="5" />
                        <line x1="-5" y1="0.5" x2="5" y2="0.5" />
                      </g>
                    )}
                    <text
                      y={10}
                      textAnchor="middle"
                      fontSize="11.5"
                      fontWeight="700"
                      fill={palette.textStrong}
                      fontFamily="JetBrains Mono, Cascadia Mono, Consolas, sans-serif"
                    >
                      :{lr.bind_port}
                    </text>
                    <text
                      y={r + 17}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontWeight="600"
                      fill={palette.text}
                    >
                      {lr.name.length > 18 ? `${lr.name.slice(0, 17)}...` : lr.name}
                    </text>
                  </g>
                )
              })}

              {/* ===== TIER 3 NODES: Upstream Pool Donut Health Rings ===== */}
              {visibleData.pools.map((p) => {
                const pt = layout.poolPos.get(p.id)!
                const isSel = selection.type === 'pool' && selection.id === p.id
                const isHl = trace.active && trace.pools.has(p.id)
                const isDim = trace.active && !isHl

                const tot = p.servers.length
                const okCnt = p.servers.filter((s) => !isSrvDown(s) && s.state === 'ready').length
                const drainCnt = p.servers.filter(
                  (s) => !isSrvDown(s) && (s.state === 'drain' || s.weight === 0)
                ).length
                const downCnt = Math.max(0, tot - okCnt - drainCnt)

                const r = R_POOL
                const circ = 2 * Math.PI * r
                const okLen = tot > 0 ? (okCnt / tot) * circ : 0
                const drainLen = tot > 0 ? (drainCnt / tot) * circ : 0
                const downLen = tot > 0 ? (downCnt / tot) * circ : 0

                const accentRing =
                  tot === 0
                    ? palette.edgeBase
                    : downCnt > 0
                      ? palette.err
                      : drainCnt > 0
                        ? palette.warn
                        : palette.ok

                return (
                  <g
                    key={`pool-${p.id}`}
                    className="mesh-node-g"
                    transform={`translate(${pt.x}, ${pt.y})`}
                    opacity={isDim ? 0.2 : 1}
                    onMouseEnter={() => setHoverTarget({ type: 'pool', id: p.id })}
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => selectEntity({ type: 'pool', id: p.id })}
                  >
                    {(isSel || isHl) && (
                      <circle
                        r={r + 8}
                        fill="none"
                        stroke={accentRing}
                        strokeWidth={1.8}
                        strokeDasharray={isSel ? undefined : '3 3'}
                      />
                    )}
                    <circle
                      r={r}
                      fill={palette.nodeFill}
                      stroke={palette.ringTrack}
                      strokeWidth={6}
                      filter="url(#mesh-card-shadow)"
                    />
                    {okLen > 0 && (
                      <circle
                        r={r}
                        fill="none"
                        stroke={palette.ok}
                        strokeWidth={6}
                        strokeDasharray={`${Math.max(0, okLen - (tot > okCnt ? 3 : 0))} ${circ}`}
                        strokeDashoffset={0}
                        transform="rotate(-90)"
                      />
                    )}
                    {drainLen > 0 && (
                      <circle
                        r={r}
                        fill="none"
                        stroke={palette.warn}
                        strokeWidth={6}
                        strokeDasharray={`${Math.max(0, drainLen - 3)} ${circ}`}
                        strokeDashoffset={-okLen}
                        transform="rotate(-90)"
                      />
                    )}
                    {downLen > 0 && (
                      <circle
                        r={r}
                        fill="none"
                        stroke={palette.err}
                        strokeWidth={6}
                        strokeDasharray={`${Math.max(0, downLen - (okCnt + drainCnt > 0 ? 3 : 0))} ${circ}`}
                        strokeDashoffset={-(okLen + drainLen)}
                        transform="rotate(-90)"
                      />
                    )}
                    <text
                      y={5}
                      textAnchor="middle"
                      fontSize="14.5"
                      fontWeight="700"
                      fill={palette.textStrong}
                      fontFamily="JetBrains Mono, Cascadia Mono, Consolas, sans-serif"
                    >
                      {okCnt}/{tot}
                    </text>
                    <text
                      y={r + 18}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontWeight="600"
                      fill={palette.textStrong}
                    >
                      {p.name.length > 24 ? `${p.name.slice(0, 23)}...` : p.name}
                    </text>
                    <text
                      y={r + 31}
                      textAnchor="middle"
                      fontSize="9.5"
                      fill={palette.textMuted}
                    >
                      {ALGO_ZH[p.balance_algo] || p.balance_algo}
                    </text>
                  </g>
                )
              })}

              {/* ===== TIER 4 NODES: Backend Server Circular Nodes + Right Inline Labels ===== */}
              {visibleData.servers.map((s) => {
                const pt = layout.serverPos.get(s.id)!
                const down = isSrvDown(s)
                const drain = !down && (s.state === 'drain' || s.weight === 0)
                const isSel = selection.type === 'server' && selection.id === s.id
                const isHl = trace.active && trace.servers.has(s.id)
                const isDim = trace.active && !isHl

                const ringColor = down ? palette.err : drain ? palette.warn : palette.ok
                const fillColor = down
                  ? palette.errFill
                  : drain
                    ? palette.warnFill
                    : palette.okFill

                return (
                  <g
                    key={`srv-${s.id}`}
                    className="mesh-node-g"
                    transform={`translate(${pt.x}, ${pt.y})`}
                    opacity={isDim ? 0.2 : 1}
                    onMouseEnter={() =>
                      setHoverTarget({ type: 'server', id: s.id, poolId: s.poolId })
                    }
                    onMouseLeave={() => setHoverTarget(null)}
                    onClick={() => selectEntity({ type: 'server', id: s.id, poolId: s.poolId })}
                  >
                    {/* Invisible wider click hit-area covering both circle and right text label */}
                    <rect
                      x={-R_SERVER - 4}
                      y={-21}
                      width={196}
                      height={42}
                      rx={8}
                      fill={
                        isSel
                          ? isDark
                            ? 'rgba(59, 130, 246, 0.14)'
                            : 'rgba(0, 100, 200, 0.07)'
                          : 'transparent'
                      }
                      stroke={isSel ? palette.selectRing : 'none'}
                      strokeWidth={1}
                    />
                    {down && (
                      <circle
                        r={R_SERVER + 3}
                        fill="none"
                        stroke={palette.err}
                        strokeWidth={2}
                        className="mesh-alert-ring"
                      />
                    )}
                    <circle
                      r={R_SERVER}
                      fill={fillColor}
                      stroke={ringColor}
                      strokeWidth={isSel ? 2.6 : 2}
                      filter={
                        down && isDark
                          ? 'url(#mesh-glow-red)'
                          : !down && isDark
                            ? 'url(#mesh-glow-green)'
                            : undefined
                      }
                    />
                    {down ? (
                      <g stroke={ringColor} strokeWidth="2.1" strokeLinecap="round">
                        <line x1="0" y1="-5.5" x2="0" y2="1" />
                        <circle cx="0" cy="5.2" r="1.1" fill={ringColor} stroke="none" />
                      </g>
                    ) : drain ? (
                      <g stroke={ringColor} strokeWidth="2" strokeLinecap="round">
                        <line x1="-2.8" y1="-4.5" x2="-2.8" y2="4.5" />
                        <line x1="2.8" y1="-4.5" x2="2.8" y2="4.5" />
                      </g>
                    ) : (
                      <g stroke={ringColor} strokeWidth="1.4" fill="none">
                        <rect x="-6.5" y="-5.5" width="13" height="4.4" rx="1" />
                        <rect x="-6.5" y="1.1" width="13" height="4.4" rx="1" />
                      </g>
                    )}

                    {/* Right inline label */}
                    <text
                      x={R_SERVER + 11}
                      y={-2}
                      fontSize="11.5"
                      fontWeight="600"
                      fill={down ? palette.err : palette.textStrong}
                    >
                      {s.name.length > 18 ? `${s.name.slice(0, 17)}...` : s.name}
                    </text>
                    <text
                      x={R_SERVER + 11}
                      y={12}
                      fontSize="10"
                      fill={palette.textMuted}
                      fontFamily="JetBrains Mono, Cascadia Mono, Consolas, sans-serif"
                    >
                      {s.address}:{s.port} · {down ? '异常' : `${s.check_duration_ms}ms`}
                    </text>
                  </g>
                )
              })}
            </svg>
          </div>
        </div>

        {/* Bottom Legend Footer */}
        <div className="mesh-footer">
          <span>悬停节点追踪全链路 · 点击任意节点在右侧实时巡检与调权</span>
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <i
                className="inline-block h-[7px] w-[7px] rounded-full"
                style={{ background: getProtoColor('https', isDark).color }}
              />
              HTTPS
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i
                className="inline-block h-[7px] w-[7px] rounded-full"
                style={{ background: getProtoColor('tcp', isDark).color }}
              />
              TCP
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i
                className="inline-block h-[7px] w-[7px] rounded-full"
                style={{ background: getProtoColor('http', isDark).color }}
              />
              HTTP
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i
                className="inline-block h-[7px] w-[7px] rounded-full"
                style={{ background: palette.ok }}
              />
              正常
            </span>
            <span className="inline-flex items-center gap-1.5" style={{ color: palette.err }}>
              <i
                className="inline-block h-[7px] w-[7px] rounded-full"
                style={{ background: palette.err }}
              />
              异常 / 暂停
            </span>
          </div>
        </div>
      </div>

      {/* Right Docked Live Node Inspector Panel */}
      {inspectorOpen && (
        <aside className="mesh-inspector">
          {/* 1. Backend Server Inspector */}
          {selection.type === 'server' && selectedServer && (
            <>
              <div className="mesh-insp-header">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider pc-text-muted">
                    节点巡检 · 后端成员
                  </span>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0.5 text-[13px] pc-text-muted hover:pc-text"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setInspectorOpen(false)}
                    title="收起巡检面板"
                  >
                    ×
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div
                    className="truncate text-[16px] font-semibold"
                    style={{ color: 'var(--pc-text-strong)' }}
                    title={selectedServer.name}
                  >
                    {selectedServer.name}
                  </div>
                  {(() => {
                    const m = getSrvMeta(selectedServer, isDark)
                    return (
                      <span
                        className="flex-shrink-0 rounded-[4px] px-2 py-0.5 text-[11px] font-semibold"
                        style={{ color: m.color, background: m.bg }}
                      >
                        {m.text}
                      </span>
                    )
                  })()}
                </div>
                <div className="mono-num mt-1 truncate text-[11.5px] pc-text-muted">
                  {selectedServer.poolName} · {selectedServer.address}:{selectedServer.port}
                </div>
              </div>

              <div className="mesh-insp-body">
                {/* KPI 1: Health Probe Latency */}
                <div className="mesh-kpi-card">
                  <div className="flex items-center justify-between text-[11px] pc-text-muted">
                    <span>探测耗时</span>
                    <span className="mono-num truncate">
                      {selectedServer.last_check_reason || '-'}
                    </span>
                  </div>
                  <div className="mt-1 flex items-baseline justify-between">
                    <span
                      className="mono-num text-[22px] font-semibold leading-tight"
                      style={{
                        color: isSrvDown(selectedServer) ? palette.err : palette.brand
                      }}
                    >
                      {selectedServer.check_duration_ms}
                      <span className="ml-0.5 text-[12px] font-normal">ms</span>
                    </span>
                    <span className="text-[11px] pc-text-muted">
                      {selectedServer.is_backup ? '热备成员' : '主用成员'}
                    </span>
                  </div>
                </div>

                {/* KPI 2: Active Sessions & Weight Traffic Share */}
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">活跃会话</div>
                    <div
                      className="mono-num mt-1 text-[19px] font-semibold leading-tight"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {selectedServer.active_sessions.toLocaleString()}
                    </div>
                  </div>
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">权重流量占比</div>
                    <div
                      className="mono-num mt-1 text-[19px] font-semibold leading-tight"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {serverTrafficSharePct.toFixed(1)}%
                    </div>
                  </div>
                </div>

                {/* Live Weight & State Controls */}
                {canWrite && (
                  <div className="mesh-kpi-card space-y-3">
                    <div className="text-[11.5px] font-semibold" style={{ color: 'var(--pc-text-strong)' }}>
                      实时流量调度
                    </div>

                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
                        <div className="flex items-center gap-1.5 pc-text-muted">
                          <span>权重</span>
                          {WEIGHT_PRESETS.map((p) => (
                            <button
                              key={p}
                              type="button"
                              disabled={submitting}
                              onClick={() => commitWeight(p)}
                              className="mono-num cursor-pointer rounded-[3px] border px-1.5 py-0.5 text-[11px]"
                              style={{
                                borderColor:
                                  weightInput === p ? 'var(--pc-brand)' : 'var(--pc-border-strong)',
                                background:
                                  weightInput === p ? 'var(--pc-brand-soft)' : 'transparent',
                                color: weightInput === p ? 'var(--pc-brand)' : 'var(--pc-text)'
                              }}
                            >
                              {p}
                            </button>
                          ))}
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
                            if (!Number.isNaN(num)) {
                              setWeightInput(Math.max(0, Math.min(100, num)))
                            }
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
                          className="mono-num h-[24px] w-[52px] rounded-[3px] border px-1.5 text-right text-[11.5px]"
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

                    <div className="space-y-1.5">
                      <div className="text-[11.5px] pc-text-muted">转发状态</div>
                      <div className="xc-seg-group w-full" role="group">
                        <button
                          type="button"
                          disabled={submitting || selectedServer.state === 'ready'}
                          onClick={() => runAction({ state: 'ready' })}
                          className={`xc-seg-btn flex-1 ${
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
                            className={`xc-seg-btn flex-1 ${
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
                            className={`xc-seg-btn flex-1 ${
                              selectedServer.state === 'maint' ? 'active' : ''
                            }`}
                          >
                            暂停转发
                          </button>
                        </Popconfirm>
                      </div>
                    </div>
                  </div>
                )}

                {selectedServerPool && (
                  <button
                    type="button"
                    className="mesh-member-row"
                    onClick={() => selectEntity({ type: 'pool', id: selectedServerPool.id })}
                  >
                    <span className="pc-text-muted">查看所属服务器组</span>
                    <span className="mono-num font-medium" style={{ color: palette.brand }}>
                      {selectedServerPool.name}
                    </span>
                  </button>
                )}
              </div>
            </>
          )}

          {/* 2. Upstream Pool Inspector */}
          {selection.type === 'pool' && inspectedPool && (
            <>
              <div className="mesh-insp-header">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider pc-text-muted">
                    节点巡检 · 后端服务器组
                  </span>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0.5 text-[13px] pc-text-muted"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setInspectorOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div
                  className="truncate text-[16px] font-semibold"
                  style={{ color: 'var(--pc-text-strong)' }}
                >
                  {inspectedPool.name}
                </div>
                <div className="mono-num mt-1 text-[11.5px] pc-text-muted">
                  {inspectedPool.protocol.toUpperCase()} ·{' '}
                  {ALGO_ZH[inspectedPool.balance_algo] || inspectedPool.balance_algo}
                </div>
              </div>

              <div className="mesh-insp-body">
                <div className="mesh-kpi-card">
                  <div className="flex items-center justify-between text-[11px] pc-text-muted">
                    <span>健康检查策略</span>
                    <span className="mono-num font-medium pc-text">
                      {inspectedPool.health_check_type.toUpperCase()}{' '}
                      {inspectedPool.health_check_type === 'http'
                        ? inspectedPool.health_check_uri
                        : ''}
                    </span>
                  </div>
                  <div className="mt-2 flex items-baseline justify-between">
                    <span className="text-[11px] pc-text-muted">可用成员</span>
                    <span
                      className="mono-num text-[20px] font-semibold"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {
                        inspectedPool.servers.filter((s) => !isSrvDown(s) && s.state === 'ready')
                          .length
                      }
                      /{inspectedPool.servers.length}
                    </span>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-medium pc-text-muted">
                    成员列表（点击调权）
                  </div>
                  {inspectedPool.servers.map((s) => {
                    const m = getSrvMeta(s, isDark)
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className="mesh-member-row"
                        onClick={() =>
                          selectEntity({ type: 'server', id: s.id, poolId: inspectedPool.id })
                        }
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="inline-block h-[7px] w-[7px] flex-shrink-0 rounded-full"
                            style={{ background: m.color }}
                          />
                          <div className="min-w-0">
                            <div
                              className="truncate font-medium"
                              style={{ color: 'var(--pc-text-strong)' }}
                            >
                              {s.name}
                            </div>
                            <div className="mono-num truncate text-[10.5px] pc-text-muted">
                              {s.address}:{s.port} · 权重 {s.weight}
                            </div>
                          </div>
                        </div>
                        <span
                          className="flex-shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                          style={{ color: m.color, background: m.bg }}
                        >
                          {m.text}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </>
          )}

          {/* 3. Listener Inspector */}
          {selection.type === 'listener' && inspectedListener && (
            <>
              <div className="mesh-insp-header">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider pc-text-muted">
                    节点巡检 · 监听入口
                  </span>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0.5 text-[13px] pc-text-muted"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setInspectorOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div
                  className="truncate text-[16px] font-semibold"
                  style={{ color: 'var(--pc-text-strong)' }}
                >
                  {inspectedListener.name}
                </div>
                <div className="mono-num mt-1 text-[11.5px] pc-text-muted">
                  {inspectedListener.protocol.toUpperCase()} :{inspectedListener.bind_port} ·{' '}
                  {resolveDisplayEndpointHost(
                    inspectedListener.bind_address,
                    clusterVips[0],
                    data.cluster.nodes[0]?.address
                  )}
                </div>
              </div>

              <div className="mesh-insp-body">
                <div className="mesh-kpi-card space-y-2 text-[12px]">
                  <div className="flex justify-between">
                    <span className="pc-text-muted">监听状态</span>
                    <span
                      className="font-semibold"
                      style={{ color: inspectedListener.enabled ? palette.ok : palette.err }}
                    >
                      {inspectedListener.enabled ? '运行中' : '已停用'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="pc-text-muted">转发规则</span>
                    <span className="mono-num truncate pc-text">
                      {inspectedListener.protocol === 'tcp'
                        ? '四层透传'
                        : `${inspectedListener.domains || '*'} ${inspectedListener.path_prefix || '/'}`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="pc-text-muted">WebSocket</span>
                    <span className="pc-text">
                      {inspectedListener.websocket_enabled ? '已开启' : '未开启'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="pc-text-muted">限流阈值</span>
                    <span className="mono-num pc-text">
                      {inspectedListener.rate_limit_rps > 0
                        ? `${inspectedListener.rate_limit_rps} req/s`
                        : '不限制'}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  className="mesh-member-row"
                  onClick={() =>
                    setFocusListenerId((prev) =>
                      prev === inspectedListener.id ? 'all' : inspectedListener.id
                    )
                  }
                >
                  <span>画布视图聚焦</span>
                  <span style={{ color: palette.brand }}>
                    {focusListenerId === inspectedListener.id ? '恢复全部链路' : '仅看此链路'}
                  </span>
                </button>

                {inspectedListener.default_pool_id !== null && (
                  <button
                    type="button"
                    className="mesh-member-row"
                    onClick={() =>
                      selectEntity({ type: 'pool', id: inspectedListener.default_pool_id! })
                    }
                  >
                    <span>默认后端服务器组</span>
                    <span className="mono-num" style={{ color: palette.brand }}>
                      {data.pools.find((p) => p.id === inspectedListener.default_pool_id)?.name ||
                        `#${inspectedListener.default_pool_id}`}
                    </span>
                  </button>
                )}
              </div>
            </>
          )}

          {/* 4. Access Node Inspector */}
          {selection.type === 'node' && inspectedNode && (
            <>
              <div className="mesh-insp-header">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider pc-text-muted">
                    节点巡检 · 接入节点
                  </span>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0.5 text-[13px] pc-text-muted"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setInspectorOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div
                    className="truncate text-[16px] font-semibold"
                    style={{ color: 'var(--pc-text-strong)' }}
                  >
                    {inspectedNode.name}
                  </div>
                  <span
                    className="flex-shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold"
                    style={{
                      background: inspectedNode.vip_holder
                        ? 'rgba(59, 130, 246, 0.16)'
                        : 'rgba(148, 163, 184, 0.16)',
                      color: inspectedNode.vip_holder ? palette.brand : palette.textMuted
                    }}
                  >
                    {inspectedNode.vip_holder
                      ? '主 · VIP'
                      : data.cluster.keepalived_enabled
                        ? '备节点'
                        : '独立节点'}
                  </span>
                </div>
                <div className="mono-num mt-1 text-[11.5px] pc-text-muted">
                  {inspectedNode.address} ·{' '}
                  {inspectedNode.engine_version || data.cluster.engine.toUpperCase()}
                </div>
              </div>

              <div className="mesh-insp-body">
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">活跃连接</div>
                    <div
                      className="mono-num mt-1 text-[20px] font-semibold"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {inspectedNode.active_conns.toLocaleString()}
                    </div>
                  </div>
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">请求速率</div>
                    <div
                      className="mono-num mt-1 text-[20px] font-semibold"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {Math.round(inspectedNode.req_rate || 0)}
                      <span className="ml-0.5 text-[11px] font-normal pc-text-muted">QPS</span>
                    </div>
                  </div>
                </div>

                <div className="mesh-kpi-card space-y-2 text-[12px]">
                  <div className="flex justify-between">
                    <span className="pc-text-muted">节点状态</span>
                    <span
                      className="font-semibold"
                      style={{
                        color:
                          inspectedNode.status === 'online'
                            ? palette.ok
                            : inspectedNode.status === 'degraded'
                              ? palette.warn
                              : palette.err
                      }}
                    >
                      {inspectedNode.status === 'online' ? '在线正常' : inspectedNode.status}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="pc-text-muted">入 / 出吞吐</span>
                    <span className="mono-num pc-text">
                      {(inspectedNode.in_mbps || 0).toFixed(1)} /{' '}
                      {(inspectedNode.out_mbps || 0).toFixed(1)} Mbps
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="pc-text-muted">配置文件</span>
                    <span className="mono-num truncate pl-3 pc-text" title={inspectedNode.config_path}>
                      {inspectedNode.config_path}
                    </span>
                  </div>
                  {inspectedNode.last_error && (
                    <div className="rounded p-2 text-[11px]" style={{ background: palette.errFill, color: palette.err }}>
                      {inspectedNode.last_error}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* 5. VIP Hub Overview Inspector */}
          {selection.type === 'vip' && (
            <>
              <div className="mesh-insp-header">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider pc-text-muted">
                    节点巡检 · 集群入口
                  </span>
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0.5 text-[13px] pc-text-muted"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setInspectorOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div
                  className="truncate text-[16px] font-semibold"
                  style={{ color: 'var(--pc-text-strong)' }}
                >
                  {data.cluster.name}
                </div>
                <div className="mono-num mt-1 text-[11.5px] pc-text-muted">
                  {data.cluster.detected_engine_version || data.cluster.engine.toUpperCase()}
                </div>
              </div>

              <div className="mesh-insp-body">
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">总活跃连接</div>
                    <div
                      className="mono-num mt-1 text-[20px] font-semibold"
                      style={{ color: 'var(--pc-text-strong)' }}
                    >
                      {totalActiveConns.toLocaleString()}
                    </div>
                  </div>
                  <div className="mesh-kpi-card">
                    <div className="text-[11px] pc-text-muted">后端健康</div>
                    <div
                      className="mono-num mt-1 text-[20px] font-semibold"
                      style={{
                        color:
                          totalHealthyServers === allServersFlat.length ? palette.ok : palette.warn
                      }}
                    >
                      {totalHealthyServers}/{allServersFlat.length}
                    </div>
                  </div>
                </div>

                <div className="mesh-kpi-card space-y-2 text-[12px]">
                  <div className="flex justify-between gap-2">
                    <span className="pc-text-muted">高可用 VIP</span>
                    <span className="mono-num text-right pc-text">
                      {clusterVips.length > 0 ? clusterVips.join(', ') : '未启用'}
                    </span>
                  </div>
                  {data.cluster.keepalived_enabled && (
                    <div className="flex justify-between">
                      <span className="pc-text-muted">VRRP VRID / 网卡</span>
                      <span className="mono-num pc-text">
                        {data.cluster.vrrp_router_id} / {data.cluster.vrrp_interface || '-'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-medium pc-text-muted">接入节点</div>
                  {data.cluster.nodes.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      className="mesh-member-row"
                      onClick={() => selectEntity({ type: 'node', id: n.id })}
                    >
                      <span className="font-medium" style={{ color: 'var(--pc-text-strong)' }}>
                        {n.name}
                      </span>
                      <span className="mono-num pc-text-muted">
                        {n.address} · {n.active_conns} 连接
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </aside>
      )}
    </div>
  )
}
