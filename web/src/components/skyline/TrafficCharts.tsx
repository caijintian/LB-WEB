import React, { useEffect, useRef, useState } from 'react'

export const SparklineSvg: React.FC<{
  values: number[]
  color?: string
  width?: number
  height?: number
}> = ({ values, color = '#0064c8', width = 72, height = 20 }) => {
  const arr = values.length >= 2 ? values : [0, 0]
  const max = Math.max(...arr, 1)
  const min = Math.min(...arr, 0)
  const pts = arr
    .map((v, idx) => {
      const x = (idx / (arr.length - 1)) * (width - 4) + 2
      const y = height - 3 - ((v - min) / (max - min || 1)) * (height - 6)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="inline-block align-middle"
    >
      <polyline fill="none" stroke={color} strokeWidth="1.5" points={pts} />
    </svg>
  )
}

export interface MultiSeriesItem {
  label: string
  data: number[]
  color: string
  dashed?: boolean
  unit?: string
}

interface InteractiveChartProps {
  labels: string[]
  fullLabels?: string[]
  isoPoints?: string[]
  seriesList: MultiSeriesItem[]
  activeHoverIdx?: number | null
  onHoverChange?: (idx: number | null) => void
  onBrushZoom?: (startIso: string, endIso: string) => void
}

function splitDateTimeLabel(lb: string): { datePart: string; timePart: string } {
  const parts = (lb || '').trim().split(/\s+/)
  if (parts.length >= 2) {
    return { datePart: parts[0], timePart: parts[1] }
  }
  return { datePart: '', timePart: lb || '' }
}

function computeTickIndices(count: number, maxTicks = 5): number[] {
  if (count <= 1) return [0]
  if (count <= maxTicks) return Array.from({ length: count }, (_, i) => i)
  const res: number[] = []
  for (let i = 0; i < maxTicks; i++) {
    const idx = Math.round((i / (maxTicks - 1)) * (count - 1))
    if (res.length === 0 || res[res.length - 1] !== idx) {
      res.push(idx)
    }
  }
  if (res[res.length - 1] !== count - 1) {
    res[res.length - 1] = count - 1
  }
  return res
}

/**
 * Grafana-style interactive SVG time-series chart:
 * - Two-line MM-DD + HH:mm:ss X-axis ticks (zero overlap, exact second granularity)
 * - Exact YYYY-MM-DD HH:mm:ss smart-positioned hover tooltip
 * - Synchronized crosshair across multiple charts
 * - Drag-to-zoom (brush selection) directly down to second precision
 */
export const MultiLineChart: React.FC<InteractiveChartProps> = ({
  labels,
  fullLabels,
  isoPoints,
  seriesList,
  activeHoverIdx,
  onHoverChange,
  onBrushZoom
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [chartWidth, setChartWidth] = useState<number>(540)
  const [localHoverIdx, setLocalHoverIdx] = useState<number | null>(null)
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null)
  const [dragCurrentIdx, setDragCurrentIdx] = useState<number | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const syncWidth = (raw: number) => {
      if (raw <= 0) return
      const next = Math.max(320, Math.round(raw))
      setChartWidth((prev) => (Math.abs(prev - next) >= 1 ? next : prev))
    }
    syncWidth(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          syncWidth(entry.contentRect.width)
        }
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const hoverIdx = activeHoverIdx !== undefined ? activeHoverIdx : localHoverIdx
  const setHover = (idx: number | null) => {
    if (onHoverChange) onHoverChange(idx)
    else setLocalHoverIdx(idx)
  }

  const W = chartWidth
  const H = 176
  const padL = 44
  const padR = 24
  const padT = 14
  const padB = 34
  const plotW = Math.max(120, W - padL - padR)
  const plotH = H - padT - padB

  const count = Math.max(labels.length, ...seriesList.map((s) => s.data.length), 2)
  const safeLabels =
    labels.length === count ? labels : Array.from({ length: count }, (_, i) => labels[i] || '')
  const safeFullLabels =
    fullLabels && fullLabels.length === count ? fullLabels : safeLabels
  const normalized = seriesList.map((s) => ({
    ...s,
    data: Array.from({ length: count }, (_, i) => {
      const v = Number(s.data[i])
      return Number.isFinite(v) && v >= 0 ? v : 0
    })
  }))

  const allVals = normalized.flatMap((s) => s.data)
  const rawMax = Math.max(...allVals, 1)
  const maxVal = rawMax <= 5 ? Math.ceil(rawMax * 1.2 * 10) / 10 : Math.ceil(rawMax * 1.15)

  const indexToX = (idx: number) => padL + (idx / Math.max(count - 1, 1)) * plotW

  const toPts = (arr: number[]) =>
    arr.map((v, i) => ({
      x: indexToX(i),
      y: padT + plotH - (v / maxVal) * plotH
    }))

  const allPts = normalized.map((s) => toPts(s.data))
  const poly = (pts: { x: number; y: number }[]) =>
    pts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')

  const gridLines = [0, 1, 2].map((g) => {
    const y = padT + (g / 2) * plotH
    const val = maxVal * (1 - g / 2)
    const label = val === 0 ? '0' : maxVal <= 5 ? val.toFixed(1) : String(Math.round(val))
    return { y, label, isBottom: g === 2 }
  })

  const maxTicks = W >= 720 ? 7 : W >= 560 ? 6 : 5
  const tickIndices = computeTickIndices(count, maxTicks)
  const canBrush = Boolean(onBrushZoom && isoPoints && isoPoints.length === count)

  const clientXToIndex = (clientX: number): number => {
    const svg = svgRef.current
    if (!svg) return 0
    let svgX: number | null = null
    const ctm = svg.getScreenCTM()
    if (ctm) {
      const pt = svg.createSVGPoint()
      pt.x = clientX
      pt.y = 0
      const transformed = pt.matrixTransform(ctm.inverse())
      if (Number.isFinite(transformed.x)) {
        svgX = transformed.x
      }
    }
    if (svgX === null) {
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0) return 0
      svgX = ((clientX - rect.left) / rect.width) * W
    }
    const ratio = (svgX - padL) / plotW
    const clamped = Math.max(0, Math.min(1, ratio))
    return Math.round(clamped * (count - 1))
  }

  const dragStateRef = useRef<{ start: number | null; current: number | null }>({
    start: null,
    current: null
  })

  const finishBrush = () => {
    const startIdx = dragStateRef.current.start
    const curIdx = dragStateRef.current.current
    dragStateRef.current = { start: null, current: null }
    setDragStartIdx(null)
    setDragCurrentIdx(null)
    if (startIdx !== null && curIdx !== null && canBrush && isoPoints && onBrushZoom) {
      const a = Math.min(startIdx, curIdx)
      const b = Math.max(startIdx, curIdx)
      if (b - a >= 1 && isoPoints[a] && isoPoints[b]) {
        onBrushZoom(isoPoints[a], isoPoints[b])
      }
    }
  }

  useEffect(() => {
    if (dragStartIdx === null) return
    const onWinMove = (ev: MouseEvent) => {
      const idx = clientXToIndex(ev.clientX)
      dragStateRef.current.current = idx
      setDragCurrentIdx(idx)
      setHover(idx)
    }
    const onWinUp = () => {
      finishBrush()
    }
    window.addEventListener('mousemove', onWinMove)
    window.addEventListener('mouseup', onWinUp)
    return () => {
      window.removeEventListener('mousemove', onWinMove)
      window.removeEventListener('mouseup', onWinUp)
    }
  }, [dragStartIdx, canBrush, count, W, isoPoints, onBrushZoom])

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const idx = clientXToIndex(e.clientX)
    setHover(idx)
    if (dragStateRef.current.start !== null) {
      dragStateRef.current.current = idx
      setDragCurrentIdx(idx)
    }
  }

  const handleMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!canBrush || e.button !== 0) return
    const idx = clientXToIndex(e.clientX)
    dragStateRef.current = { start: idx, current: idx }
    setDragStartIdx(idx)
    setDragCurrentIdx(idx)
  }

  const handleMouseLeave = () => {
    if (dragStateRef.current.start === null) {
      setHover(null)
    }
  }

  const brushLeftIdx =
    dragStartIdx !== null && dragCurrentIdx !== null ? Math.min(dragStartIdx, dragCurrentIdx) : null
  const brushRightIdx =
    dragStartIdx !== null && dragCurrentIdx !== null ? Math.max(dragStartIdx, dragCurrentIdx) : null
  const isBrushing =
    brushLeftIdx !== null && brushRightIdx !== null && brushRightIdx - brushLeftIdx >= 1

  const safeHoverIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < count ? hoverIdx : null
  const hoverX = safeHoverIdx !== null ? indexToX(safeHoverIdx) : null
  const tooltipStyle: React.CSSProperties =
    hoverX !== null
      ? hoverX + 195 <= W - 8
        ? { left: Math.round(hoverX + 12), right: 'auto' }
        : { right: Math.max(8, Math.round(W - hoverX + 12)), left: 'auto' }
      : { right: 14, left: 'auto' }

  const brushTooltipLeft =
    brushLeftIdx !== null
      ? Math.min(Math.max(padL + 6, Math.round(indexToX(brushLeftIdx) + 8)), Math.max(padL + 6, W - 210))
      : padL + 6

  return (
    <div ref={containerRef} className="relative w-full">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className={`block h-[176px] w-full select-none ${canBrush ? 'cursor-crosshair' : ''}`}
        onMouseMove={handleMouseMove}
        onMouseDown={handleMouseDown}
        onMouseUp={finishBrush}
        onMouseLeave={handleMouseLeave}
      >
        {/* Horizontal Grid & Y Labels */}
        {gridLines.map((g, i) => (
          <g key={i}>
            <line
              x1={padL}
              y1={g.y}
              x2={W - padR}
              y2={g.y}
              stroke={g.isBottom ? 'var(--pc-chart-axis)' : 'var(--pc-chart-grid)'}
              strokeWidth="1"
            />
            <text
              x={padL - 8}
              y={g.y + 4}
              textAnchor="end"
              fontSize="10.5"
              fill="var(--pc-chart-label)"
            >
              {g.label}
            </text>
          </g>
        ))}

        {/* Vertical subtle tick guides */}
        {tickIndices.map((idx) => {
          const tx = indexToX(idx)
          return (
            <line
              key={`vg-${idx}`}
              x1={tx}
              y1={padT}
              x2={tx}
              y2={padT + plotH}
              stroke="var(--pc-chart-grid)"
              strokeWidth="0.7"
              strokeDasharray="2 3"
              opacity="0.7"
            />
          )
        })}

        {/* Data Series */}
        {normalized.map((s, idx) => (
          <polyline
            key={s.label}
            fill="none"
            stroke={s.color}
            strokeWidth={s.dashed ? '1.35' : '1.5'}
            strokeDasharray={s.dashed ? '3 2' : undefined}
            points={poly(allPts[idx])}
          />
        ))}

        {/* Brush-to-Zoom Selection Band */}
        {isBrushing && brushLeftIdx !== null && brushRightIdx !== null && (
          <g>
            <rect
              x={indexToX(brushLeftIdx)}
              y={padT}
              width={Math.max(2, indexToX(brushRightIdx) - indexToX(brushLeftIdx))}
              height={plotH}
              fill="rgba(0, 100, 200, 0.14)"
              stroke="#0064c8"
              strokeWidth="1"
            />
          </g>
        )}

        {/* Two-line MM-DD / HH:mm:ss X-Axis Ticks */}
        {tickIndices.map((idx, pos) => {
          const lx = indexToX(idx)
          const { datePart, timePart } = splitDateTimeLabel(safeLabels[idx] || '')
          const anchor =
            pos === 0 ? 'start' : pos === tickIndices.length - 1 ? 'end' : 'middle'
          return (
            <g key={`xt-${idx}`}>
              <line
                x1={lx}
                y1={padT + plotH}
                x2={lx}
                y2={padT + plotH + 4}
                stroke="var(--pc-chart-axis)"
                strokeWidth="1"
              />
              {datePart ? (
                <>
                  <text
                    x={lx}
                    y={padT + plotH + 15}
                    textAnchor={anchor}
                    fontSize="9.5"
                    fill="var(--pc-text-muted)"
                  >
                    {datePart}
                  </text>
                  <text
                    x={lx}
                    y={padT + plotH + 27}
                    textAnchor={anchor}
                    fontSize="10"
                    fill="var(--pc-chart-label)"
                  >
                    {timePart}
                  </text>
                </>
              ) : (
                <text
                  x={lx}
                  y={padT + plotH + 18}
                  textAnchor={anchor}
                  fontSize="10"
                  fill="var(--pc-chart-label)"
                >
                  {timePart}
                </text>
              )}
            </g>
          )
        })}

        {/* Synchronized Hover Crosshair & Active Points */}
        {safeHoverIdx !== null && !isBrushing && (
          <g>
            <line
              data-crosshair-line="true"
              x1={indexToX(safeHoverIdx)}
              y1={padT}
              x2={indexToX(safeHoverIdx)}
              y2={padT + plotH}
              stroke="var(--pc-brand)"
              strokeWidth="1"
              strokeDasharray="2 2"
              opacity="0.75"
            />
            {normalized.map((s, idx) =>
              allPts[idx][safeHoverIdx] ? (
                <circle
                  key={s.label}
                  cx={allPts[idx][safeHoverIdx].x}
                  cy={allPts[idx][safeHoverIdx].y}
                  r="3"
                  fill={s.color}
                  stroke="#ffffff"
                  strokeWidth="1"
                />
              ) : null
            )}
          </g>
        )}
      </svg>

      {/* Brush Selection Range Hint */}
      {isBrushing && brushLeftIdx !== null && brushRightIdx !== null && (
        <div className="pc-chart-tooltip" style={{ left: brushTooltipLeft, right: 'auto' }}>
          <div className="mono-num font-medium" style={{ color: 'var(--pc-brand)' }}>
            松开放大区间
          </div>
          <div className="mono-num mt-0.5">
            {safeLabels[brushLeftIdx]} ~ {safeLabels[brushRightIdx]}
          </div>
        </div>
      )}

      {/* Smart Positioned Exact Second-Level Tooltip */}
      {safeHoverIdx !== null && !isBrushing && (
        <div className="pc-chart-tooltip" style={tooltipStyle}>
          <div
            className="mono-num mb-1 pb-1 font-medium"
            style={{ borderBottom: '1px solid var(--pc-border)', color: 'var(--pc-text-strong)' }}
          >
            {safeFullLabels[safeHoverIdx] || safeLabels[safeHoverIdx] || '-'}
          </div>
          {normalized.map((s) => (
            <div key={s.label} className="mono-num mt-0.5 flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--pc-text-secondary)' }}>
                <i
                  className="inline-block h-[6px] w-[6px] rounded-full"
                  style={{ backgroundColor: s.color }}
                />
                {s.label}
              </span>
              <span className="font-medium" style={{ color: 'var(--pc-text-strong)' }}>
                {s.data[safeHoverIdx]}
                {s.unit || ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const DualAreaBandwidthChart: React.FC<{
  labels: string[]
  fullLabels?: string[]
  isoPoints?: string[]
  inSeries: number[]
  outSeries: number[]
  activeHoverIdx?: number | null
  onHoverChange?: (idx: number | null) => void
  onBrushZoom?: (startIso: string, endIso: string) => void
}> = ({
  labels,
  fullLabels,
  isoPoints,
  inSeries,
  outSeries,
  activeHoverIdx,
  onHoverChange,
  onBrushZoom
}) => (
  <MultiLineChart
    labels={labels}
    fullLabels={fullLabels}
    isoPoints={isoPoints}
    activeHoverIdx={activeHoverIdx}
    onHoverChange={onHoverChange}
    onBrushZoom={onBrushZoom}
    seriesList={[
      { label: '出方向', data: outSeries, color: '#0064c8', unit: ' Mbps' },
      { label: '入方向', data: inSeries, color: '#1e8e3e', unit: ' Mbps' }
    ]}
  />
)

export const QpsAreaChart: React.FC<{
  labels: string[]
  fullLabels?: string[]
  isoPoints?: string[]
  series: number[]
  secondarySeries?: number[]
  color?: string
  metricLabel?: string
  secondaryLabel?: string
  unit?: string
  activeHoverIdx?: number | null
  onHoverChange?: (idx: number | null) => void
  onBrushZoom?: (startIso: string, endIso: string) => void
}> = ({
  labels,
  fullLabels,
  isoPoints,
  series,
  secondarySeries,
  color = '#0064c8',
  metricLabel = '请求速率',
  secondaryLabel = '并发连接',
  unit = ' QPS',
  activeHoverIdx,
  onHoverChange,
  onBrushZoom
}) => {
  const list: MultiSeriesItem[] = [{ label: metricLabel, data: series, color, unit }]
  if (secondarySeries && secondarySeries.length === series.length) {
    list.push({ label: secondaryLabel, data: secondarySeries, color: '#888888', dashed: true })
  }
  return (
    <MultiLineChart
      labels={labels}
      fullLabels={fullLabels}
      isoPoints={isoPoints}
      activeHoverIdx={activeHoverIdx}
      onHoverChange={onHoverChange}
      onBrushZoom={onBrushZoom}
      seriesList={list}
    />
  )
}
