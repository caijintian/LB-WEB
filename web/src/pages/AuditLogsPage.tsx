import React, { useEffect, useMemo, useState } from 'react'
import { Button, Drawer, Select, Table } from 'antd'
import { api } from '../api/client'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv
} from '../components/xconsole/XConsoleWidgets'
import type { AuditLogItem } from '../types'
import { formatLocalTime, parseUtcIso } from '../utils/formatters'

type TimeFilter = 'today' | '7d' | '30d' | 'all'
type CategoryFilter = 'all' | 'change' | 'traffic' | 'sync' | 'auth' | 'failed'

function classifyAction(item: AuditLogItem): 'change' | 'traffic' | 'sync' | 'auth' {
  const act = (item.action || '').toLowerCase()
  if (
    act.startsWith('auth.') ||
    act.startsWith('user.') ||
    act.startsWith('role.') ||
    act.startsWith('credential.')
  ) {
    return 'auth'
  }
  if (act.startsWith('server.runtime') || act.startsWith('server.')) return 'traffic'
  if (act.includes('probe') || act.includes('sync') || act.includes('import')) return 'sync'
  return 'change'
}

const formatAuditCode = (id: number) => `aud-${String(id).padStart(5, '0')}`

export const AuditLogsPage: React.FC = () => {
  const [items, setItems] = useState<AuditLogItem[]>([])
  const [loading, setLoading] = useState(false)
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [searchField, setSearchField] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [inspectItem, setInspectItem] = useState<AuditLogItem | null>(null)

  const loadAudits = async () => {
    setLoading(true)
    try {
      const res = await api.get<{ total: number; items: AuditLogItem[] }>('/audit/logs', {
        params: { limit: 500 }
      })
      setItems(res.data.items)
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
      const dt = parseUtcIso(it.created_at)
      return dt ? dt.getTime() >= cutoff : false
    })
  }, [items, timeFilter])

  const filteredItems = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return timeFiltered.filter((it) => {
      if (category === 'failed' && it.status !== 'failed') return false
      if (category !== 'all' && category !== 'failed') {
        const cat = classifyAction(it)
        if (category !== cat) return false
      }
      if (!kw) return true
      const code = formatAuditCode(it.id)
      if (searchField === 'user') return (it.username || '').toLowerCase().includes(kw)
      if (searchField === 'action') {
        return (it.action_label || it.action || '').toLowerCase().includes(kw)
      }
      if (searchField === 'resource') {
        return (it.resource_label || it.resource || '').toLowerCase().includes(kw)
      }
      if (searchField === 'ip') return (it.client_ip || '').toLowerCase().includes(kw)
      return (
        code.includes(kw) ||
        (it.username || '').toLowerCase().includes(kw) ||
        (it.client_ip || '').toLowerCase().includes(kw) ||
        (it.action_label || it.action || '').toLowerCase().includes(kw) ||
        (it.resource_label || it.resource || '').toLowerCase().includes(kw) ||
        (it.detail_label || it.detail || '').toLowerCase().includes(kw)
      )
    })
  }, [timeFiltered, category, searchField, keyword])

  const pagedItems = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filteredItems.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filteredItems.slice(start, start + pageSize)
  }, [filteredItems, page, pageSize])

  const handleExportCsv = () => {
    exportRowsToCsv(
      'openlb_audit_logs',
      ['事件ID', '操作时间', '操作账号', '来源IP', '事件名称', '操作对象', '事件摘要', '执行状态'],
      filteredItems.map((r) => [
        formatAuditCode(r.id),
        formatLocalTime(r.created_at),
        r.username,
        r.client_ip || '-',
        r.action_label || r.action,
        r.resource_label || r.resource || '-',
        r.detail_label || r.detail || '-',
        r.status === 'success' ? '成功' : '失败'
      ])
    )
  }

  return (
    <div>
      <XConsolePageHeader crumb="操作审计" title="操作审计" />

      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'user', label: '操作账号' },
              { value: 'action', label: '事件名称' },
              { value: 'resource', label: '操作对象' },
              { value: 'ip', label: '来源 IP' }
            ]}
            fieldValue={searchField}
            onFieldChange={setSearchField}
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
            width={230}
          />

          <Select
            value={category}
            onChange={(v) => {
              setCategory(v)
              setPage(1)
            }}
            style={{ width: 136 }}
            options={[
              { value: 'all', label: '全部事件类型' },
              { value: 'change', label: '配置变更' },
              { value: 'traffic', label: '流量调度' },
              { value: 'sync', label: '节点同步' },
              { value: 'auth', label: '登录与权限' },
              { value: 'failed', label: '执行失败' }
            ]}
          />

          <div className="xc-seg-group">
            {(
              [
                { k: 'today', label: '今日' },
                { k: '7d', label: '近7天' },
                { k: '30d', label: '近30天' },
                { k: 'all', label: '全部' }
              ] as const
            ).map((t) => (
              <button
                key={t.k}
                type="button"
                onClick={() => {
                  setTimeFilter(t.k)
                  setPage(1)
                }}
                className={`xc-seg-btn ${timeFilter === t.k ? 'active' : ''}`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadAudits}
          refreshing={loading}
          onExport={handleExportCsv}
        />
      </div>

      <Table<AuditLogItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        dataSource={pagedItems}
        locale={{ emptyText: '暂无操作审计记录' }}
        columns={[
          {
            title: '事件ID/操作时间',
            width: 175,
            render: (_, r) => (
              <div>
                <div>
                  <button
                    type="button"
                    onClick={() => setInspectItem(r)}
                    className="xc-link mono-num"
                  >
                    {formatAuditCode(r.id)}
                  </button>
                </div>
                <div className="xc-cell-muted mono-num">{formatLocalTime(r.created_at)}</div>
              </div>
            )
          },
          {
            title: '操作账号',
            dataIndex: 'username',
            width: 120,
            render: (v: string) => <span className="mono-num pc-text">{v || '-'}</span>
          },
          {
            title: '来源 IP',
            dataIndex: 'client_ip',
            width: 135,
            render: (v: string) => <span className="mono-num pc-text-sec">{v || '-'}</span>
          },
          {
            title: '事件名称',
            width: 145,
            render: (_, r) => <span>{r.action_label || r.action}</span>
          },
          {
            title: '操作对象',
            width: 170,
            ellipsis: true,
            render: (_, r) => <span>{r.resource_label || r.resource || '-'}</span>
          },
          {
            title: '事件摘要',
            ellipsis: true,
            render: (_, r) => (
              <span className="pc-text-sec">{r.detail_label || r.detail || '-'}</span>
            )
          },
          {
            title: '执行状态',
            dataIndex: 'status',
            width: 96,
            render: (s: string) =>
              s === 'failed' ? (
                <XConsoleStatus kind="err" text="失败" />
              ) : (
                <XConsoleStatus kind="ok" text="成功" />
              )
          },
          {
            title: '操作',
            width: 82,
            render: (_, r) => (
              <button
                type="button"
                className="xc-link"
                onClick={() => setInspectItem(r)}
              >
                查看详情
              </button>
            )
          }
        ]}
      />

      <XConsoleFootbar
        total={filteredItems.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />

      {/* Audit Detail Drawer */}
      <Drawer
        title={
          inspectItem
            ? `审计事件详情：${inspectItem.action_label || inspectItem.action}`
            : '审计事件详情'
        }
        width={560}
        open={inspectItem !== null}
        onClose={() => setInspectItem(null)}
        footer={<Button onClick={() => setInspectItem(null)}>关闭</Button>}
      >
        {inspectItem && (
          <div className="space-y-4">
            <div className="xc-sec-title">基本信息</div>
            <div
              className="xc-kv-grid"
              style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}
            >
              <div className="xc-kv-item">
                <span className="xc-kv-label">事件 ID</span>
                <span className="xc-kv-val mono-num">{formatAuditCode(inspectItem.id)}</span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label">执行状态</span>
                <span className="xc-kv-val">
                  <XConsoleStatus
                    kind={inspectItem.status === 'failed' ? 'err' : 'ok'}
                    text={inspectItem.status === 'failed' ? '失败' : '成功'}
                  />
                </span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label">操作时间</span>
                <span className="xc-kv-val mono-num">
                  {formatLocalTime(inspectItem.created_at)}
                </span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label">操作账号</span>
                <span className="xc-kv-val mono-num">{inspectItem.username}</span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label">来源 IP</span>
                <span className="xc-kv-val mono-num">{inspectItem.client_ip || '-'}</span>
              </div>
              <div className="xc-kv-item">
                <span className="xc-kv-label">事件编码</span>
                <span className="xc-kv-val mono-num">{inspectItem.action}</span>
              </div>
              <div className="xc-kv-item" style={{ gridColumn: '1 / -1' }}>
                <span className="xc-kv-label">操作对象</span>
                <span className="xc-kv-val">
                  {inspectItem.resource_label || inspectItem.resource || '-'}
                </span>
              </div>
              <div className="xc-kv-item" style={{ gridColumn: '1 / -1' }}>
                <span className="xc-kv-label">事件摘要</span>
                <span className="xc-kv-val">
                  {inspectItem.detail_label || inspectItem.detail || '-'}
                </span>
              </div>
            </div>

            <div>
              <div className="xc-sec-title">事件原始记录 (JSON)</div>
              <div className="xc-cfg-preview">
                <div className="xc-cfg-preview-hdr">
                  <span className="mono-num">event_record.json</span>
                </div>
                <pre className="xc-cfg-preview-pre mono-num">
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
          </div>
        )}
      </Drawer>
    </div>
  )
}
