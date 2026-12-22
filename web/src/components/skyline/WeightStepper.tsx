import React, { useEffect, useState } from 'react'
import { Popover, Slider } from 'antd'
import { SkylineStatus } from './SkylineStatus'
import type { BackendServerItem } from '../../types'

interface WeightStepperProps {
  value: number
  disabled?: boolean
  onCommit: (nextWeight: number) => Promise<void> | void
}

const PRESETS = [0, 50, 100, 200]

export const WeightStepper: React.FC<WeightStepperProps> = ({ value, disabled, onCommit }) => {
  const [draft, setDraft] = useState(String(value))
  const [sliderVal, setSliderVal] = useState(value)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    setDraft(String(value))
    setSliderVal(value)
  }, [value])

  const commit = async (raw: number) => {
    const clamped = Math.max(0, Math.min(256, Math.round(raw)))
    setSliderVal(clamped)
    setDraft(String(clamped))
    if (clamped === value) return
    setBusy(true)
    try {
      await onCommit(clamped)
    } finally {
      setBusy(false)
    }
  }

  const handleInputCommit = () => {
    const parsed = Number.parseInt(draft.trim(), 10)
    if (Number.isNaN(parsed)) {
      setDraft(String(value))
      setSliderVal(value)
      return
    }
    commit(parsed)
  }

  const barPct = Math.round((Math.max(0, Math.min(256, sliderVal)) / 256) * 100)

  const content = (
    <div style={{ width: 220 }}>
      <div className="mb-1.5 flex items-center justify-between text-[12px] pc-text-muted">
        <span>权重</span>
        <span className="mono-num font-semibold pc-text">{sliderVal} / 256</span>
      </div>
      <Slider
        min={0}
        max={256}
        value={sliderVal}
        disabled={disabled || busy}
        onChange={(v) => {
          setSliderVal(v)
          setDraft(String(v))
        }}
        onChangeComplete={(v) => commit(v)}
      />
      <div className="mt-2 flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={disabled || busy}
              onClick={() => {
                commit(p)
                setOpen(false)
              }}
              className={`dispatch-preset-btn mono-num ${sliderVal === p ? 'active' : ''}`}
            >
              {p}
            </button>
          ))}
        </div>
        <input
          type="text"
          inputMode="numeric"
          disabled={disabled || busy}
          value={draft}
          onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
          onBlur={handleInputCommit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              ;(e.target as HTMLInputElement).blur()
              setOpen(false)
            }
          }}
          className="dispatch-weight-box mono-num"
        />
      </div>
    </div>
  )

  return (
    <Popover
      content={content}
      trigger="click"
      open={disabled ? false : open}
      onOpenChange={(next) => !disabled && setOpen(next)}
    >
      <button type="button" disabled={disabled || busy} className="weight-pill-trigger">
        <span
          className="h-[5px] w-[42px] overflow-hidden rounded-full"
          style={{ background: 'var(--pc-surface-hover)' }}
        >
          <span
            className="block h-full rounded-full"
            style={{ width: `${barPct}%`, backgroundColor: 'var(--pc-brand)' }}
          />
        </span>
        <span className="mono-num font-semibold pc-text">{value}</span>
      </button>
    </Popover>
  )
}

export const BackendHealthBadge: React.FC<{ server: BackendServerItem }> = ({ server }) => {
  if (server.state === 'maint') {
    return <SkylineStatus status="maint" tone="warning" text="已摘流" />
  }
  if (server.state === 'drain') {
    return <SkylineStatus status="drain" tone="processing" text="排空中" />
  }
  const rt = (server.runtime_status || '').toUpperCase()
  if (rt.startsWith('DOWN') || rt.startsWith('NOLB')) {
    return <SkylineStatus status="down" tone="error" text="异常" />
  }
  if (rt.startsWith('UP') || rt === 'OPEN' || rt === 'READY' || rt === 'NO CHECK') {
    return <SkylineStatus status="online" tone="success" text="健康" />
  }
  return <SkylineStatus status="unknown" tone="default" text="待探测" />
}
