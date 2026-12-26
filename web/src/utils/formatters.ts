/** Shared UTC datetime formatting, intranet-safe clipboard copy, identifier normalization, and landing-route resolver. */

export function parseUtcIso(iso?: string | null): Date | null {
  if (!iso) return null
  let raw = String(iso).trim()
  if (!raw) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)) {
    raw = raw.replace(' ', 'T')
  }
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)
  const normalized = hasTz ? raw : `${raw}Z`
  const dt = new Date(normalized)
  if (Number.isNaN(dt.getTime())) {
    const fallback = new Date(raw)
    return Number.isNaN(fallback.getTime()) ? null : fallback
  }
  return dt
}

export function formatLocalTime(
  iso?: string | null,
  opts?: { withSeconds?: boolean; dateOnly?: boolean }
): string {
  const dt = parseUtcIso(iso)
  if (!dt) return '-'
  const pad = (n: number) => String(n).padStart(2, '0')
  const y = dt.getFullYear()
  const m = pad(dt.getMonth() + 1)
  const d = pad(dt.getDate())
  if (opts?.dateOnly) return `${y}-${m}-${d}`
  const hh = pad(dt.getHours())
  const mm = pad(dt.getMinutes())
  const ss = pad(dt.getSeconds())
  return opts?.withSeconds === false ? `${y}-${m}-${d} ${hh}:${mm}` : `${y}-${m}-${d} ${hh}:${mm}:${ss}`
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    ta.style.left = '-9999px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function safeIdent(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
  return cleaned || 'default'
}

export function getDefaultRouteForPerms(hasAnyPerm: (...codes: string[]) => boolean): string {
  if (hasAnyPerm('monitor:view', 'lb:view')) return '/monitor'
  if (hasAnyPerm('listener:view')) return '/listeners'
  if (hasAnyPerm('pool:view')) return '/pools'
  if (hasAnyPerm('acl:view')) return '/acls'
  if (hasAnyPerm('cert:view', 'cert:manage')) return '/certificates'
  if (hasAnyPerm('cred:manage')) return '/credentials'
  if (hasAnyPerm('audit:view')) return '/audits'
  if (hasAnyPerm('iam:manage', 'notify:manage')) return '/system'
  return '/monitor'
}
