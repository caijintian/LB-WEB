import React from 'react'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

export type SoftTone = 'blue' | 'green' | 'purple' | 'amber' | 'red' | 'slate'

export const ProtocolTag: React.FC<{ protocol: string }> = ({ protocol }) => {
  const p = (protocol || 'http').toLowerCase()
  const cls = p === 'https' ? 'proto-https' : p === 'tcp' ? 'proto-tcp' : 'proto-http'
  return <span className={`alb-proto-tag ${cls}`}>{p.toUpperCase()}</span>
}

export const SoftTag: React.FC<{
  tone?: SoftTone
  className?: string
  children: React.ReactNode
}> = ({ tone = 'slate', className = '', children }) => (
  <span className={`alb-soft-tag tone-${tone} ${className}`}>{children}</span>
)

export const InlineDotStatus: React.FC<{
  active: boolean
  activeText?: string
  inactiveText?: string
}> = ({ active, activeText = '运行中', inactiveText = '已停用' }) => (
  <span
    className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium ${
      active ? 'pc-text-success' : 'pc-text-muted'
    }`}
  >
    <span className={`alb-dot ${active ? 'alb-dot-green' : 'alb-dot-gray'}`} />
    <span>{active ? activeText : inactiveText}</span>
  </span>
)

export function isServerHealthy(s: BackendServerItem): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'ready' && !rt.startsWith('DOWN') && !rt.startsWith('MAINT')
}

export function getPoolHealthStats(pool?: UpstreamPoolItem | null) {
  if (!pool) return { healthy: 0, total: 0, drain: 0, maint: 0 }
  const total = pool.servers.length
  const healthy = pool.servers.filter(isServerHealthy).length
  const drain = pool.servers.filter((s) => s.state === 'drain').length
  const maint = pool.servers.filter((s) => s.state === 'maint').length
  return { healthy, total, drain, maint }
}

export const PoolHealthChip: React.FC<{
  poolName: string
  healthy: number
  total: number
  onClick?: () => void
}> = ({ poolName, healthy, total, onClick }) => {
  const txtCls =
    total === 0
      ? 'pc-text-muted'
      : healthy === total
      ? 'pc-text-success'
      : healthy > 0
      ? 'pc-text-warn'
      : 'pc-text-danger'

  const barPct = total > 0 ? Math.round((healthy / total) * 100) : 0
  const barColor =
    total === 0
      ? '#94a3b8'
      : healthy === total
      ? '#10b981'
      : healthy > 0
      ? '#f59e0b'
      : '#ef4444'

  return (
    <span
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      title={poolName}
      onClick={onClick}
      onKeyDown={onClick ? (e) => e.key === 'Enter' && onClick() : undefined}
      className={`alb-pool-chip ${onClick ? 'clickable' : ''}`}
    >
      <span className="mono-num truncate font-medium pc-text">{poolName}</span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <span
          className="h-[5px] w-[28px] overflow-hidden rounded-full"
          style={{ background: 'var(--pc-surface-hover)' }}
        >
          <span
            className="block h-full rounded-full"
            style={{ width: `${barPct}%`, backgroundColor: barColor }}
          />
        </span>
        <span className={`mono-num text-[11.5px] font-semibold ${txtCls}`}>
          {healthy}/{total}
        </span>
      </span>
    </span>
  )
}

export function resolveDisplayEndpointHost(
  bindAddress: string,
  clusterVip?: string,
  fallbackNodeIp?: string
): string {
  const raw = (bindAddress || '').trim()
  if (raw && raw !== '0.0.0.0' && raw !== '*' && raw !== '::') {
    return raw
  }
  if (clusterVip) return clusterVip
  if (fallbackNodeIp) return fallbackNodeIp
  return '0.0.0.0'
}

export function formatForwardRule(
  protocol: string,
  domains?: string,
  pathPrefix?: string
): { text: string; isCustom: boolean } {
  if ((protocol || '').toLowerCase() === 'tcp') {
    return { text: '四层透传', isCustom: false }
  }
  const dom = (domains || '').trim()
  const pth = (pathPrefix || '/').trim() || '/'
  if (!dom || dom === '*' || dom === '_') {
    return { text: `全部域名 ${pth}`, isCustom: pth !== '/' }
  }
  return { text: `${dom} ${pth}`, isCustom: true }
}
