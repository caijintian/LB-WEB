import React, { useEffect, useMemo, useState } from 'react'
import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { Button, Drawer, Input, Table } from 'antd'
import { api } from '../api/client'
import { SkylineStatus } from '../components/skyline/SkylineStatus'
import type { AuditLogItem } from '../types'

type TimeFilter = 'today' | '7d' | '30d' | 'all'
type CategoryFilter = 'all' | 'change' | 'traffic' | 'sync' | 'auth' | 'failed'

function formatLocalTime(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').slice(0, 19)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`
}

function classifyAction(item: AuditLogItem): 'change' | 'traffic' | 'sync' | 'auth' | 'danger' {
  const act = (item.action || '').toLowerCase()
  if (item.status === 'failed' || act.endsWith('.delete')) return 'danger'
  if (act.startsWith('server.runtime') || act.startsWith('server.')) return 'traffic'
  if (act.includes('probe') || act.includes('sync') || act.includes('import')) return 'sync'
  if (
    act.startsWith('auth.') ||
    act.startsWith('user.') ||
    act.startsWith('role.') ||
    act.startsWith('credential.')
  ) {
    return 'auth'
  }
  return 'change'
}

function splitDetailChips(text: string): string[] {
  const cleaned = (text || '').trim()
  if (!cleaned || cleaned === '-') return []
  return cleaned
    .split(/[，,;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4)
}

function buildMiniBars(list: AuditLogItem[], buckets = 7): number[] {
  if (list.length === 0) return Array(buckets).fill(4)
  const times = list
    .map((x) => (x.created_at ? new Date(x.created_at).getTime() : 0))
    .filter((t) => t > 0)
  if (times.length === 0) return Array(buckets).fill(4)
  const minT = Math.min(...times)
  const maxT = Math.max(...times)
  const span = Math.max(maxT - minT, 60_000)
  const counts = Array(buckets).fill(0)
  times.forEach((t) => {
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((t - minT) / span) * buckets)))
    counts[idx] += 1
  })
  const peak = Math.max(...counts, 1)
  return counts.map((c) => (c === 0 ? 4 : Math.max(6, Math.round((c / peak) * 24))))
}

export const AuditLogsPage: React.FC = () => {
  const [items, setItems] = useState<AuditLogItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [inspectItem, setInspectItem] = useState<AuditLogItem | null>(null)

  const loadAudits = async () => {
    setLoading(true)
    try {
      const res = await api.get<{ total: number; items: AuditLogItem[] }>('/audit/logs', {
        params: { limit: 300 }
      })
      setItems(res.data.items)
      setTotal(res.data.total)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAudits()
  }, [])

  const timeFiltered = useMemo(() => {
    if (timeFilter === 'all') return items
    const now = new Date()
    let cutoff = 0
    if (timeFilter === 'today') {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      cutoff = start.getTime()
    } else if (timeFilter === '7d') {
      cutoff = now.getTime() - 7 * 86400_000
    } else if (timeFilter === '30d') {
      cutoff = now.getTime() - 30 * 86400_000
    }
    return items.filter((it) => {
      if (!it.created_at) return false
      return new Date(it.created_at).getTime() >= cutoff
    })
  }, [items, timeFilter])

  const stats = useMemo(() => {
    const now = new Date()
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    let todayCount = 0
    let changeCount = 0
    let trafficCount = 0
    let syncCount = 0
    let authCount = 0
    let failCount = 0
    const userCounts = new Map<string, number>()

    const failItems: AuditLogItem[] = []
    const changeItems: AuditLogItem[] = []

    timeFiltered.forEach((it) => {
      const ts = it.created_at ? new Date(it.created_at).getTime() : 0
      if (ts >= todayStart) todayCount += 1
      if (it.username) {
        userCounts.set(it.username, (userCounts.get(it.username) || 0) + 1)
      }
      if (it.status === 'failed') {
        failCount += 1
        failItems.push(it)
      }
      const cat = classifyAction(it)
      if (cat === 'traffic') {
        trafficCount += 1
        changeItems.push(it)
      } else if (cat === 'sync') {
        syncCount += 1
      } else if (cat === 'auth') {
        authCount += 1
      } else {
        changeCount += 1
        changeItems.push(it)
      }
    })

    let topUser = '-'
    let topUserCnt = 0
    userCounts.forEach((cnt, uname) => {
      if (cnt > topUserCnt) {
        topUser = uname
        topUserCnt = cnt
      }
    })

    return {
      totalInWindow: timeFiltered.length,
      todayCount,
      changeCount,
      trafficCount,
      syncCount,
      authCount,
      failCount,
      distinctUsers: userCounts.size,
      topUser,
      allBars: buildMiniBars(timeFiltered),
      changeBars: buildMiniBars(changeItems),
      failBars: buildMiniBars(failItems)
    }
  }, [timeFiltered])

  const filteredItems = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return timeFiltered.filter((it) => {
      if (category === 'failed' && it.status !== 'failed') return false
      if (category !== 'all' && category !== 'failed') {
        const cat = classifyAction(it)
        if (category === 'change' && cat !== 'change' && cat !== 'danger') return false
        if (category === 'traffic' && cat !== 'traffic') return false
        if (category === 'sync' && cat !== 'sync') return false
        if (category === 'auth' && cat !== 'auth') return false
      }
      if (!kw) return true
      return (
        (it.username || '').toLowerCase().includes(kw) ||
        (it.client_ip || '').toLowerCase().includes(kw) ||
        (it.action_label || it.action || '').toLowerCase().includes(kw) ||
        (it.resource_label || it.resource || '').toLowerCase().includes(kw) ||
        (it.detail_label || it.detail || '').toLowerCase().includes(kw)
      )
    })
  }, [timeFiltered, category, keyword])

  const handleExportCsv = () => {
    const headers = ['操作时间', '操作账号', '来源IP', '操作行为', '操作对象', '行为详情', '状态']
    const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const rows = filteredItems.map((r) => [
      formatLocalTime(r.created_at),
      r.username,
      r.client_ip || '-',
      r.action_label || r.action,
      r.resource_label || r.resource || '-',
      r.detail_label || r.detail || '-',
      r.status === 'success' ? '成功' : '失败'
    ])
    const csv = '\uFEFF' + [headers, ...rows].map((row) => row.map(esc).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `lbweb-audit-logs-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="pc-page-title">操作审计日志</h1>
          <span className="text-[12.5px] pc-text-muted">
            当前窗口 <strong className="mono-num pc-text">{stats.totalInWindow}</strong> /{' '}
            <span className="mono-num">{total}</span> 条 · 今日{' '}
            <strong className="mono-num pc-text">{stats.todayCount}</strong> · 变更/调度{' '}
            <strong className="mono-num pc-text">{stats.changeCount + stats.trafficCount}</strong> ·
            失败{' '}
            <strong
              className={`mono-num ${stats.failCount > 0 ? 'pc-text-danger' : 'pc-text-success'}`}
            >
              {stats.failCount}
            </strong>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="alb-seg-group">
            {[
              { k: 'today' as const, label: '今天' },
              { k: '7d' as const, label: '7 天' },
              { k: '30d' as const, label: '30 天' },
              { k: 'all' as const, label: '全部' }
            ].map((t) => (
              <button
                key={t.k}
                type="button"
                onClick={() => setTimeFilter(t.k)}
                className={`alb-seg-btn ${timeFilter === t.k ? 'active' : ''}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <Button className="sky-btn-outline" icon={<DownloadOutlined />} onClick={handleExportCsv}>
            导出 CSV
          </Button>
          <Button
            className="sky-btn-outline"
            icon={<ReloadOutlined spin={loading} />}
            onClick={loadAudits}
            title="刷新"
          />
        </div>
      </div>

      {/* Category Filter + Table */}
      <div className="sky-panel overflow-hidden">
        <div className="pc-toolbar-bar">
          <div className="alb-seg-group flex-wrap">
            {[
              { k: 'all' as const, label: `全部 (${stats.totalInWindow})`, danger: false },
              { k: 'change' as const, label: `配置变更 (${stats.changeCount})`, danger: false },
              { k: 'traffic' as const, label: `流量调度 (${stats.trafficCount})`, danger: false },
              { k: 'sync' as const, label: `节点同步 (${stats.syncCount})`, danger: false },
              { k: 'auth' as const, label: `登录与权限 (${stats.authCount})`, danger: false },
              { k: 'failed' as const, label: `失败 (${stats.failCount})`, danger: true }
            ].map((p) => (
              <button
                key={p.k}
                type="button"
                onClick={() => setCategory(p.k)}
                className={`alb-seg-btn ${p.danger ? 'danger-btn' : ''} ${
                  category === p.k ? 'active' : ''
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <Input
            size="middle"
            style={{ width: 200 }}
            prefix={<SearchOutlined className="pc-text-muted" />}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            allowClear
          />
        </div>

        <Table<AuditLogItem>
          rowKey="id"
          loading={loading}
          tableLayout="auto"
          scroll={{ x: 'max-content' }}
          rowClassName={(r) => (r.status === 'failed' ? 'audit-row-failed' : '')}
          pagination={{ pageSize: 20, showSizeChanger: false }}
          dataSource={filteredItems}
          columns={[
            {
              title: '操作时间',
              dataIndex: 'created_at',
              width: 158,
              render: (v: string | null) => (
                <span className="mono-num whitespace-nowrap text-[12.5px] pc-text-sec">
                  {formatLocalTime(v)}
                </span>
              )
            },
            {
              title: '操作账号',
              width: 128,
              render: (_, r) => (
                <div className="whitespace-nowrap">
                  <div className="font-semibold pc-text">{r.username}</div>
                  <div className="mono-num mt-0.5 text-[11.5px] pc-text-muted">
                    {r.client_ip || '-'}
                  </div>
                </div>
              )
            },
            {
              title: '操作行为',
              width: 132,
              render: (_, r) => {
                const cat = classifyAction(r)
                return (
                  <span className={`audit-act-tag audit-act-${cat}`}>
                    {r.action_label || r.action}
                  </span>
                )
              }
            },
            {
              title: '操作对象',
              width: 150,
              ellipsis: true,
              render: (_, r) => (
                <span className="font-medium pc-text">
                  {r.resource_label || r.resource || '-'}
                </span>
              )
            },
            {
              title: '变更摘要',
              render: (_, r) => {
                const chips = splitDetailChips(r.detail_label || r.detail || '')
                if (chips.length === 0) return <span className="pc-text-faint">-</span>
                const isFail = r.status === 'failed'
                return (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {chips.map((c, idx) => (
                      <span key={idx} className={`audit-kv-chip ${isFail ? 'err' : ''}`}>
                        {c}
                      </span>
                    ))}
                  </div>
                )
              }
            },
            {
              title: '结果',
              dataIndex: 'status',
              width: 86,
              render: (s: string) => <SkylineStatus status={s} />
            },
            {
              title: '详情',
              width: 64,
              align: 'right',
              render: (_, r) => (
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0 }}
                  onClick={() => setInspectItem(r)}
                >
                  查看
                </Button>
              )
            }
          ]}
        />
      </div>

      {/* Audit Detail Drawer */}
      <Drawer
        title={
          inspectItem ? `${inspectItem.action_label || inspectItem.action}` : '审计详情'
        }
        width={500}
        open={inspectItem !== null}
        onClose={() => setInspectItem(null)}
      >
        {inspectItem && (
          <div className="space-y-4">
            <div
              className="flex items-center justify-between rounded-[10px] border px-4 py-3"
              style={{
                borderColor: 'var(--pc-border)',
                background: 'var(--pc-surface-subtle)'
              }}
            >
              <div>
                <div className="text-[14px] font-semibold pc-text">
                  {inspectItem.action_label || inspectItem.action}
                </div>
                <div className="mono-num mt-0.5 text-[11.5px] pc-text-muted">
                  #AUD-{String(inspectItem.id).padStart(4, '0')} ·{' '}
                  {formatLocalTime(inspectItem.created_at)}
                </div>
              </div>
              <SkylineStatus status={inspectItem.status} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              {[
                { label: '操作账号', val: inspectItem.username, mono: true },
                { label: '来源 IP', val: inspectItem.client_ip || '-', mono: true },
                {
                  label: '操作对象',
                  val: inspectItem.resource_label || inspectItem.resource || '-',
                  mono: false
                },
                { label: '事件编码', val: inspectItem.action, mono: true }
              ].map((cell) => (
                <div
                  key={cell.label}
                  className="rounded-[10px] border p-3"
                  style={{
                    borderColor: 'var(--pc-border)',
                    background: 'var(--pc-surface-subtle)'
                  }}
                >
                  <div className="text-[11.5px] pc-text-muted">{cell.label}</div>
                  <div
                    className={`${cell.mono ? 'mono-num' : ''} mt-1 text-[13px] font-semibold pc-text`}
                  >
                    {cell.val}
                  </div>
                </div>
              ))}
            </div>

            <div>
              <div className="mb-1.5 text-[12.5px] font-semibold pc-text">行为摘要</div>
              <div
                className="rounded-[10px] border p-3 text-[12.5px] leading-relaxed pc-text-sec"
                style={{ borderColor: 'var(--pc-border)' }}
              >
                {inspectItem.detail_label || inspectItem.detail || '-'}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[12.5px] font-semibold pc-text">原始元数据</div>
              <pre className="mono-num m-0 overflow-auto rounded-[10px] bg-[#121620] p-3.5 text-[11.5px] leading-relaxed text-[#cbd5e1]">
                {JSON.stringify(
                  {
                    id: inspectItem.id,
                    timestamp: inspectItem.created_at,
                    username: inspectItem.username,
                    client_ip: inspectItem.client_ip,
                    action: inspectItem.action,
                    resource: inspectItem.resource,
                    detail: inspectItem.detail,
                    status: inspectItem.status
                  },
                  null,
                  2
                )}
              </pre>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  )
}
