import type { ListenerRouteItem } from '../types'

const WILDCARD_ADDRS = new Set(['', '0.0.0.0', '*', '::', '[::]'])

function stripIpv6Brackets(addr: string): string {
  if (addr.startsWith('[') && addr.endsWith(']')) return addr.slice(1, -1)
  return addr
}

function normBindAddr(addr?: string | null): string {
  const raw = (addr || '').trim()
  if (WILDCARD_ADDRS.has(raw)) return '0.0.0.0'
  return stripIpv6Brackets(raw).toLowerCase()
}

function isWildcardAddr(addr?: string | null): boolean {
  return WILDCARD_ADDRS.has((addr || '').trim())
}

/** Validate bind_address does not embed /cidr or :port or whitespace/directives. */
export function validateBindAddressFormat(addr?: string | null): string | null {
  const raw = (addr || '').trim()
  if (!raw || WILDCARD_ADDRS.has(raw)) return null
  if (/\s|[;{}#]/.test(raw)) return '绑定地址不能包含空格或非法符号'
  if (raw.includes('/')) return '绑定地址请勿包含 /掩码（例如不要写 /24）'
  if (raw.startsWith('[')) {
    if (!raw.endsWith(']')) return 'IPv6 地址格式不正确，请勿附加端口号'
    return null
  }
  const colons = (raw.match(/:/g) || []).length
  if (colons === 1) return '绑定地址请勿包含端口号，端口请在“监听端口”栏填写'
  return null
}

function parseDomainSet(raw?: string | null): Set<string> {
  if (!raw) return new Set()
  const parts = raw
    .replace(/,/g, ' ')
    .split(/\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s !== '*' && s !== '_')
  return new Set(parts)
}

export interface PortConflictCheckParams {
  clusterId?: number
  clusterName?: string
  engine?: 'haproxy' | 'nginx'
  bindAddress?: string
  bindPort?: number | null
  protocol?: string
  domains?: string
  listeners: ListenerRouteItem[]
  excludeListenerId?: number | null
}

/**
 * Mirrors backend `_validate_listener_port_conflict` for instant inline Form feedback.
 * Returns a human-readable Chinese conflict message or null if no conflict exists.
 */
export function findListenerPortConflict(params: PortConflictCheckParams): string | null {
  const {
    clusterId,
    clusterName,
    engine = 'haproxy',
    bindAddress,
    bindPort,
    protocol = 'http',
    domains = '',
    listeners,
    excludeListenerId
  } = params

  if (!clusterId || !bindPort || !Number.isInteger(Number(bindPort))) return null
  const portNum = Number(bindPort)
  const targetAddr = normBindAddr(bindAddress)
  const targetWild = isWildcardAddr(bindAddress)
  const targetProto = (protocol || 'http').trim().toLowerCase()
  const targetDomains = parseDomainSet(domains)
  const clLabel = clusterName || `实例 #${clusterId}`

  for (const existing of listeners) {
    if (existing.cluster_id !== clusterId) continue
    if (excludeListenerId && existing.id === excludeListenerId) continue
    if (existing.bind_port !== portNum) continue

    const exAddr = normBindAddr(existing.bind_address)
    const exWild = isWildcardAddr(existing.bind_address)
    if (!targetWild && !exWild && targetAddr !== exAddr) {
      continue
    }

    const stoppedNote = existing.enabled ? '' : '，已停止'
    const exProto = (existing.protocol || 'http').trim().toLowerCase()
    const exDesc = `「${existing.name}」(${exProto.toUpperCase()} : ${existing.bind_port}${stoppedNote})`

    if (engine === 'nginx' && (targetProto === 'http' || targetProto === 'https') && exProto === targetProto) {
      const exDomains = parseDomainSet(existing.domains)
      if (targetDomains.size > 0 && exDomains.size > 0) {
        let overlap = false
        for (const d of targetDomains) {
          if (exDomains.has(d)) {
            overlap = true
            break
          }
        }
        if (!overlap) continue
      }
      if (targetAddr !== exAddr) {
        return `端口冲突：${targetAddr}:${portNum} 与 ${clLabel} 已有监听${exDesc}（绑定 ${exAddr}:${existing.bind_port}）存在通配地址重叠，请更换端口、指定不冲突的 VIP 或区分匹配域名`
      }
      return `端口冲突：${clLabel} 的 ${targetAddr}:${portNum} 已被监听${exDesc}占用，请更换端口或配置不重复的匹配域名`
    }

    if (targetAddr !== exAddr) {
      return `端口冲突：${targetAddr}:${portNum} 与 ${clLabel} 已有监听${exDesc}（绑定 ${exAddr}:${existing.bind_port}）存在通配地址重叠，请更换端口或指定不冲突的 VIP`
    }
    return `端口冲突：${clLabel} 的 ${targetAddr}:${portNum} 已被监听${exDesc}占用，请更换监听端口或绑定其他 VIP`
  }

  return null
}
