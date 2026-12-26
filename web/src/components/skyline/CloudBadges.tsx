import React from 'react'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'
import { XConsoleStatus } from '../xconsole/XConsoleWidgets'

export type SoftTone = 'blue' | 'green' | 'purple' | 'amber' | 'red' | 'slate'

export const ProtocolTag: React.FC<{ protocol: string }> = ({ protocol }) => {
  const p = (protocol || 'http').toUpperCase()
  return <span style={{ color: 'var(--pc-text)' }}>{p}</span>
}

export const SoftTag: React.FC<{
  tone?: SoftTone
  className?: string
  children: React.ReactNode
}> = ({ className = '', children }) => (
  <span className={className} style={{ color: 'var(--pc-text)' }}>
    {children}
  </span>
)

export const InlineDotStatus: React.FC<{
  active: boolean
  activeText?: string
  inactiveText?: string
}> = ({ active, activeText = '运行中', inactiveText = '已停止' }) => (
  <XConsoleStatus kind={active ? 'ok' : 'off'} text={active ? activeText : inactiveText} />
)

export function isServerHealthy(s: BackendServerItem): boolean {
  const rt = (s.runtime_status || '').toUpperCase()
  return s.state === 'ready' && !rt.startsWith('DOWN') && !rt.startsWith('MAINT')
}

export function getPoolHealthStats(pool?: UpstreamPoolItem | null) {
  if (!pool) return { healthy: 0, total: 0, drain: 0, maint: 0, backup: 0 }
  const total = pool.servers.length
  const healthy = pool.servers.filter(isServerHealthy).length
  const drain = pool.servers.filter((s) => s.state === 'drain').length
  const maint = pool.servers.filter((s) => s.state === 'maint').length
  const backup = pool.servers.filter((s) => s.is_backup).length
  return { healthy, total, drain, maint, backup }
}

export const PoolHealthChip: React.FC<{
  poolName: string
  healthy: number
  total: number
  onClick?: () => void
}> = ({ poolName, healthy, total, onClick }) => (
  <div>
    {onClick ? (
      <button type="button" onClick={onClick} className="xc-link">
        {poolName}
      </button>
    ) : (
      <span>{poolName}</span>
    )}
    <div className="xc-cell-muted">
      后端服务器: {healthy}/{total}
    </div>
  </div>
)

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
    return { text: '四层转发', isCustom: false }
  }
  const dom = (domains || '').trim()
  const pth = (pathPrefix || '/').trim() || '/'
  if (!dom || dom === '*' || dom === '_') {
    return { text: `* ${pth}`, isCustom: pth !== '/' }
  }
  return { text: `${dom} ${pth}`, isCustom: true }
}
