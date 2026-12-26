import React from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowLeftOutlined,
  CloseCircleFilled,
  DownloadOutlined,
  ReloadOutlined,
  SearchOutlined
} from '@ant-design/icons'
import { Checkbox, Select } from 'antd'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'

/* ===== 1. XConsole Checkmark / Symbol Status (Zero Background Sticker!) ===== */
export type XStatusKind = 'ok' | 'off' | 'err' | 'warn'

export const XConsoleStatus: React.FC<{
  kind?: XStatusKind
  text: React.ReactNode
}> = ({ kind = 'ok', text }) => {
  const icon =
    kind === 'ok' ? (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--pc-success)" strokeWidth="2.2">
        <path d="M4.5 12.5l5 5L19.5 7.5" />
      </svg>
    ) : kind === 'err' ? (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--pc-danger)" strokeWidth="2.1">
        <path d="M6 6l12 12M18 6L6 18" />
      </svg>
    ) : kind === 'warn' ? (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--pc-warn)" strokeWidth="2.1">
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 8v5M12 16h.01" />
      </svg>
    ) : (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--pc-text-muted)" strokeWidth="1.9">
        <circle cx="12" cy="12" r="7.5" />
      </svg>
    )

  return (
    <span className="inline-flex items-center gap-[5px] whitespace-nowrap text-[12px]" style={{ color: 'var(--pc-text)' }}>
      {icon}
      <span>{text}</span>
    </span>
  )
}

/* ===== 2. XConsole Page Breadcrumb + Standalone 22px Regular H1 ===== */
export const XConsolePageHeader: React.FC<{
  crumb: string
  parentLabel?: string
  parentTo?: string
  title?: React.ReactNode
  backTo?: string
  statusNode?: React.ReactNode
  rightExtra?: React.ReactNode
}> = ({
  crumb,
  parentLabel = '负载均衡 LB WEB',
  parentTo,
  title,
  backTo,
  statusNode,
  rightExtra
}) => (
  <div>
    <div className="xc-breadcrumb">
      {parentTo ? <Link to={parentTo}>{parentLabel}</Link> : <span>{parentLabel}</span>}
      <span style={{ color: 'var(--pc-text-faint)' }}>/</span>
      <span style={{ color: 'var(--pc-text-secondary)' }}>{crumb}</span>
    </div>
    {title && (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {backTo && (
            <Link
              to={backTo}
              className="inline-flex items-center"
              style={{ color: 'var(--pc-brand)', fontSize: 14 }}
              title="返回"
            >
              <ArrowLeftOutlined />
            </Link>
          )}
          <h1 className="xc-page-h1" style={{ marginBottom: 0 }}>
            {title}
          </h1>
          {statusNode}
        </div>
        {rightExtra}
      </div>
    )}
  </div>
)

/* ===== 3. Connected Composite Search Input (Zero Placeholder!) ===== */
export interface SearchFieldOption {
  value: string
  label: string
}

export const XConsoleSearchGroup: React.FC<{
  fields?: SearchFieldOption[]
  fieldValue?: string
  onFieldChange?: (v: string) => void
  value: string
  onChange: (v: string) => void
  width?: number
}> = ({
  fields = [{ value: 'all', label: '模糊搜索' }],
  fieldValue,
  onFieldChange,
  value,
  onChange,
  width = 240
}) => {
  const activeField = fieldValue || fields[0]?.value || 'all'
  return (
    <div className="xc-search-composite">
      <Select
        size="middle"
        variant="borderless"
        value={activeField}
        onChange={(v) => onFieldChange?.(v)}
        options={fields}
        style={{ minWidth: 98 }}
        popupMatchSelectWidth={false}
      />
      <div className="relative flex items-center">
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="xc-bare-input"
          style={{ width, paddingRight: value ? 24 : 10 }}
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            className="absolute right-1.5 cursor-pointer border-0 bg-transparent p-0"
            style={{ color: 'var(--pc-text-faint)', fontSize: 12 }}
            title="清空"
          >
            <CloseCircleFilled />
          </button>
        )}
      </div>
      <button type="button" className="xc-search-submit" title="搜索">
        <SearchOutlined style={{ fontSize: 13 }} />
      </button>
    </div>
  )
}

/* ===== 4. Right Square Icon Utility Buttons (Refresh / Export CSV) ===== */
export const XConsoleUtilityButtons: React.FC<{
  onRefresh?: () => void
  refreshing?: boolean
  onExport?: () => void
  extra?: React.ReactNode
}> = ({ onRefresh, refreshing, onExport, extra }) => (
  <div className="xc-toolbar-right">
    {extra}
    {onRefresh && (
      <button type="button" className="xc-icon-btn" onClick={onRefresh} title="刷新">
        <ReloadOutlined spin={refreshing} style={{ fontSize: 13 }} />
      </button>
    )}
    {onExport && (
      <button type="button" className="xc-icon-btn" onClick={onExport} title="导出 CSV">
        <DownloadOutlined style={{ fontSize: 13 }} />
      </button>
    )}
  </div>
)

/* ===== 5. Flush Bottom Batch-Action & Minimal Pagination Bar ===== */
export const XConsoleFootbar: React.FC<{
  total: number
  page: number
  pageSize: number
  onPageChange: (nextPage: number) => void
  onPageSizeChange: (nextSize: number) => void
  selectable?: boolean
  allChecked?: boolean
  indeterminate?: boolean
  onToggleAll?: (checked: boolean) => void
  batchActions?: React.ReactNode
}> = ({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  selectable = false,
  allChecked = false,
  indeterminate = false,
  onToggleAll,
  batchActions
}) => {
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)

  return (
    <div className="xc-footbar">
      <div className="flex flex-wrap items-center gap-2.5">
        {selectable && (
          <Checkbox
            checked={allChecked}
            indeterminate={indeterminate}
            onChange={(e) => onToggleAll?.(e.target.checked)}
          />
        )}
        {batchActions}
      </div>

      <div className="flex items-center gap-3 text-[12px]" style={{ color: 'var(--pc-text-secondary)' }}>
        <span>每页显示</span>
        <Select
          size="small"
          value={pageSize}
          onChange={(sz) => {
            onPageSizeChange(sz)
            onPageChange(1)
          }}
          style={{ width: 70 }}
          options={[
            { value: 10, label: '10' },
            { value: 20, label: '20' },
            { value: 50, label: '50' }
          ]}
        />
        <span>总共 {total} 条</span>
        <div className="inline-flex items-center gap-2.5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            className="cursor-pointer border-0 bg-transparent px-1 text-[14px] disabled:cursor-not-allowed disabled:opacity-35"
            style={{ color: 'var(--pc-text)' }}
          >
            &lsaquo;
          </button>
          <span className="mono-num" style={{ color: 'var(--pc-text)' }}>
            {safePage}/{totalPages}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
            className="cursor-pointer border-0 bg-transparent px-1 text-[14px] disabled:cursor-not-allowed disabled:opacity-35"
            style={{ color: 'var(--pc-text)' }}
          >
            &rsaquo;
          </button>
        </div>
      </div>
    </div>
  )
}

/* ===== 6. CSV Exporter Utility ===== */
export function exportRowsToCsv(
  filenamePrefix: string,
  headers: string[],
  rows: (string | number | null | undefined)[][]
) {
  const esc = (v: string | number | null | undefined) =>
    `"${String(v ?? '').replace(/"/g, '""')}"`
  const csv = '\uFEFF' + [headers, ...rows].map((r) => r.map(esc).join(',')).join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', `${filenamePrefix}_${new Date().toISOString().slice(0, 10)}.csv`)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/* ===== 7. Resource ID Formatters (Consistent Cloud ID Presentation) ===== */
export function formatClusterCode(engine: string, id: number): string {
  const prefix = (engine || '').toLowerCase() === 'nginx' ? 'lb-nginx' : 'lb-haproxy'
  return `${prefix}-${String(id).padStart(2, '0')}`
}

export function formatListenerCode(engine: string, id: number, port: number): string {
  const prefix = (engine || '').toLowerCase() === 'nginx' ? 'lsn-ngx' : 'lsn-hap'
  return `${prefix}-${port}-${String(id).padStart(2, '0')}`
}

export function formatPoolCode(engine: string, id: number): string {
  const prefix = (engine || '').toLowerCase() === 'nginx' ? 'sgp-ngx' : 'sgp-hap'
  return `${prefix}-${String(id).padStart(3, '0')}`
}

/* ===== 8. Live Native Config Stanza Preview Builder ===== */
export function buildPoolStanzaPreview(
  pool: UpstreamPoolItem,
  engine: 'haproxy' | 'nginx',
  draftServers?: BackendServerItem[]
): string {
  const srvs = draftServers || pool.servers
  if (engine === 'nginx') {
    const lines: string[] = [`upstream ${pool.name} {`]
    if (pool.balance_algo === 'leastconn') lines.push('    least_conn;')
    else if (pool.balance_algo === 'source') lines.push('    ip_hash;')
    else if (pool.balance_algo === 'uri') lines.push('    hash $request_uri consistent;')
    if (srvs.length === 0) {
      lines.push('    # 尚未添加后端服务器')
    } else {
      srvs.forEach((s) => {
        const flags: string[] = []
        if (!s.is_backup && s.weight !== 100 && s.weight > 0) flags.push(`weight=${s.weight}`)
        if (s.is_backup) flags.push('backup')
        if (s.state === 'maint' || s.state === 'drain' || s.weight === 0) flags.push('down')
        const suffix = flags.length > 0 ? ` ${flags.join(' ')}` : ''
        lines.push(`    server ${s.address}:${s.port}${suffix};`)
      })
    }
    if (pool.protocol === 'http' && pool.keepalive_conns > 0) {
      lines.push(`    keepalive ${pool.keepalive_conns};`)
    }
    lines.push('}')
    return lines.join('\n')
  }

  const interval = pool.health_check_interval || 3000
  const fall = pool.health_check_fall || 3
  const rise = pool.health_check_rise || 2
  const lines: string[] = [
    `backend ${pool.name}`,
    `    mode ${pool.protocol === 'tcp' ? 'tcp' : 'http'}`,
    `    balance ${pool.balance_algo || 'roundrobin'}`
  ]
  if (pool.health_check_type === 'http' && pool.protocol !== 'tcp') {
    lines.push(`    option httpchk GET ${pool.health_check_uri || '/'}`)
  }
  if (srvs.length === 0) {
    lines.push('    # 尚未添加后端服务器')
  } else {
    srvs.forEach((s) => {
      const parts = [`    server ${s.name} ${s.address}:${s.port}`]
      if (pool.health_check_type !== 'none') {
        parts.push(`check inter ${interval}ms fall ${fall} rise ${rise}`)
      }
      if (s.is_backup) {
        parts.push('backup')
      } else {
        parts.push(`weight ${s.state === 'drain' ? 0 : s.weight}`)
      }
      if (s.state === 'maint') parts.push('disabled')
      lines.push(parts.join(' '))
    })
  }
  return lines.join('\n')
}
