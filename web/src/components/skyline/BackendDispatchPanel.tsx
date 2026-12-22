import React, { useEffect, useMemo, useState } from 'react'
import { Popconfirm, Slider } from 'antd'
import { BackendHealthBadge } from './WeightStepper'
import { SoftTag, isServerHealthy } from './CloudBadges'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

const SEGMENT_COLORS = ['#2563eb', '#0ea5e9', '#6366f1', '#10b981', '#8b5cf6', '#f59e0b']
const WEIGHT_PRESETS = [0, 50, 100]

interface MemberCardProps {
  server: BackendServerItem
  color: string
  sharePct: number
  canControl: boolean
  onControl: (
    server: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => Promise<void>
}

const MemberDispatchCard: React.FC<MemberCardProps> = ({
  server,
  color,
  sharePct,
  canControl,
  onControl
}) => {
  const [sliderVal, setSliderVal] = useState(server.weight)
  const [draft, setDraft] = useState(String(server.weight))
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setSliderVal(server.weight)
    setDraft(String(server.weight))
  }, [server.weight])

  const commitWeight = async (next: number) => {
    const clamped = Math.max(0, Math.min(256, Math.round(next)))
    setSliderVal(clamped)
    setDraft(String(clamped))
    if (clamped === server.weight) return
    setBusy(true)
    try {
      await onControl(server, { weight: clamped })
    } finally {
      setBusy(false)
    }
  }

  const commitState = async (state: 'ready' | 'drain' | 'maint') => {
    if (server.state === state) return
    setBusy(true)
    try {
      await onControl(server, { state })
    } finally {
      setBusy(false)
    }
  }

  const activeWeightColor = server.state === 'maint' ? '#94a3b8' : color

  return (
    <div className={`dispatch-member-card ${server.state === 'maint' ? 'is-maint' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
            style={{ backgroundColor: activeWeightColor }}
          />
          <span className="text-[13.5px] font-semibold pc-text">{server.name}</span>
          <span className="mono-num text-[12px] pc-text-muted">
            {server.address}:{server.port}
          </span>
          {server.is_backup && <SoftTag tone="amber">热备</SoftTag>}
        </div>

        <div className="flex items-center gap-3">
          <BackendHealthBadge server={server} />
          <span className="mono-num text-[12px] pc-text-muted">
            {server.check_duration_ms > 0 ? `${server.check_duration_ms}ms` : '-'}
          </span>
        </div>
      </div>

      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-[230px] flex-1">
          <div className="mb-1 flex items-center justify-between text-[12px]">
            <div className="flex items-center gap-2 pc-text-muted">
              <span>权重</span>
              {canControl && (
                <span className="inline-flex items-center gap-1">
                  {WEIGHT_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      disabled={busy}
                      onClick={() => commitWeight(p)}
                      className={`dispatch-preset-btn mono-num ${
                        sliderVal === p ? 'active' : ''
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {canControl ? (
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={busy}
                  value={draft}
                  onChange={(e) => {
                    const clean = e.target.value.replace(/[^0-9]/g, '')
                    setDraft(clean)
                    const num = Number.parseInt(clean, 10)
                    if (!Number.isNaN(num)) setSliderVal(Math.max(0, Math.min(256, num)))
                  }}
                  onBlur={() => {
                    const parsed = Number.parseInt(draft.trim(), 10)
                    if (Number.isNaN(parsed)) {
                      setDraft(String(server.weight))
                      setSliderVal(server.weight)
                    } else {
                      commitWeight(parsed)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                    if (e.key === 'Escape') {
                      setDraft(String(server.weight))
                      setSliderVal(server.weight)
                      ;(e.target as HTMLInputElement).blur()
                    }
                  }}
                  className="dispatch-weight-box mono-num"
                />
              ) : (
                <span className="mono-num font-semibold pc-text">{server.weight}</span>
              )}
              <span className="mono-num text-[12px] pc-text-muted">{sharePct}%</span>
            </div>
          </div>

          <Slider
            min={0}
            max={256}
            value={sliderVal}
            disabled={!canControl || busy}
            tooltip={{ formatter: (v) => `${v}` }}
            onChange={(v) => {
              setSliderVal(v)
              setDraft(String(v))
            }}
            onChangeComplete={(v) => commitWeight(v)}
            styles={{
              track: { backgroundColor: activeWeightColor }
            }}
            style={{ margin: '4px 0 0' }}
          />
        </div>

        {canControl && (
          <div className="dispatch-seg-control" role="group" aria-label="成员调度状态">
            <button
              type="button"
              disabled={busy || server.state === 'ready'}
              onClick={() => commitState('ready')}
              className={`dispatch-seg-item ${server.state === 'ready' ? 'is-ready' : ''}`}
            >
              在线
            </button>

            <Popconfirm
              title="切换至排空？"
              disabled={busy || server.state === 'drain'}
              onConfirm={() => commitState('drain')}
            >
              <button
                type="button"
                disabled={busy || server.state === 'drain'}
                className={`dispatch-seg-item ${server.state === 'drain' ? 'is-drain' : ''}`}
              >
                排空
              </button>
            </Popconfirm>

            <Popconfirm
              title="立即摘流？"
              disabled={busy || server.state === 'maint'}
              onConfirm={() => commitState('maint')}
            >
              <button
                type="button"
                disabled={busy || server.state === 'maint'}
                className={`dispatch-seg-item ${server.state === 'maint' ? 'is-maint' : ''}`}
              >
                摘流
              </button>
            </Popconfirm>
          </div>
        )}
      </div>
    </div>
  )
}

interface BackendDispatchPanelProps {
  pool: UpstreamPoolItem
  canControl: boolean
  onControl: (
    server: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number }
  ) => Promise<void>
}

export const BackendDispatchPanel: React.FC<BackendDispatchPanelProps> = ({
  pool,
  canControl,
  onControl
}) => {
  const summary = useMemo(() => {
    const total = pool.servers.length
    const healthy = pool.servers.filter(isServerHealthy).length
    const activeWeightSum = pool.servers.reduce(
      (acc, s) => acc + (s.state === 'maint' ? 0 : Math.max(0, s.weight)),
      0
    )
    const activeSessions = pool.servers.reduce((acc, s) => acc + (s.active_sessions || 0), 0)
    return { total, healthy, activeWeightSum, activeSessions }
  }, [pool.servers])

  const shares = useMemo(() => {
    return pool.servers.map((s) => {
      if (s.state === 'maint' || summary.activeWeightSum <= 0) return 0
      return Math.round((Math.max(0, s.weight) / summary.activeWeightSum) * 100)
    })
  }, [pool.servers, summary.activeWeightSum])

  return (
    <div className="space-y-4">
      <div className="dispatch-overview-box">
        <div className="mb-3 grid grid-cols-3 gap-3">
          <div>
            <div className="text-[12px] pc-text-muted">健康成员</div>
            <div className="mono-num mt-0.5 text-[19px] font-bold pc-text">
              <span
                className={
                  summary.total > 0 && summary.healthy < summary.total
                    ? 'pc-text-warn'
                    : 'pc-text-success'
                }
              >
                {summary.healthy}
              </span>
              <span className="text-[13px] font-normal pc-text-faint"> / {summary.total}</span>
            </div>
          </div>
          <div>
            <div className="text-[12px] pc-text-muted">有效权重</div>
            <div className="mono-num mt-0.5 text-[19px] font-bold pc-text">
              {summary.activeWeightSum}
            </div>
          </div>
          <div>
            <div className="text-[12px] pc-text-muted">活跃会话</div>
            <div className="mono-num mt-0.5 text-[19px] font-bold pc-text">
              {summary.activeSessions}
            </div>
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between text-[12px] pc-text-muted">
            <span>分流占比</span>
            <span className="mono-num">
              {pool.servers.length > 0 ? shares.map((p) => `${p}%`).join(' / ') : '-'}
            </span>
          </div>
          <div
            className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full"
            style={{ background: 'var(--pc-surface-hover)' }}
          >
            {pool.servers.map((s, idx) => {
              const pct = shares[idx]
              if (pct <= 0) return null
              return (
                <div
                  key={s.id}
                  title={`${s.name}: ${pct}%`}
                  style={{
                    width: `${pct}%`,
                    backgroundColor: SEGMENT_COLORS[idx % SEGMENT_COLORS.length]
                  }}
                />
              )
            })}
          </div>
        </div>
      </div>

      <div className="space-y-2.5">
        {pool.servers.length === 0 ? (
          <div
            className="rounded-[10px] border border-dashed py-10 text-center text-[13px] pc-text-muted"
            style={{ borderColor: 'var(--pc-border)' }}
          >
            暂无后端成员
          </div>
        ) : (
          pool.servers.map((s, idx) => (
            <MemberDispatchCard
              key={s.id}
              server={s}
              color={SEGMENT_COLORS[idx % SEGMENT_COLORS.length]}
              sharePct={shares[idx]}
              canControl={canControl}
              onControl={onControl}
            />
          ))
        )}
      </div>
    </div>
  )
}
