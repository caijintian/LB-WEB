import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { CopyOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  DatePicker,
  Drawer,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Switch,
  Table
} from 'antd'
import dayjs from 'dayjs'
import { api } from '../api/client'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { copyTextToClipboard, parseUtcIso } from '../utils/formatters'
import type {
  ACLEvaluateResult,
  IPACLEntryItem,
  IPACLGroupItem,
  ListenerRouteItem
} from '../types'

const formatTime = (iso: string | null) => {
  const dt = parseUtcIso(iso)
  if (!dt) return iso || '-'
  return dayjs(dt).format('YYYY-MM-DD HH:mm')
}

const formatAclCode = (id: number) => `acl-${String(id).padStart(3, '0')}`

export const AccessControlPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canManage = hasPerm('acl:manage')

  const [groups, setGroups] = useState<IPACLGroupItem[]>([])
  const [listeners, setListeners] = useState<ListenerRouteItem[]>([])
  const [myIp, setMyIp] = useState('')
  const [loading, setLoading] = useState(false)

  const [searchField, setSearchField] = useState('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<number[]>([])
  const [batchDeleting, setBatchDeleting] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // Create / Edit Group drawer
  const [groupDrawerOpen, setGroupDrawerOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<IPACLGroupItem | null>(null)
  const [groupSaving, setGroupSaving] = useState(false)
  const [groupForm] = Form.useForm()

  // Entries management drawer
  const [activeGroupId, setActiveGroupId] = useState<number | null>(null)
  const [batchForm] = Form.useForm()
  const [batchAdding, setBatchAdding] = useState(false)
  const [expiryPreset, setExpiryPreset] = useState<string>('never')
  const [customExpiry, setCustomExpiry] = useState<dayjs.Dayjs | null>(null)

  // Edit single entry modal
  const [editingEntry, setEditingEntry] = useState<IPACLEntryItem | null>(null)
  const [entryEditForm] = Form.useForm()
  const [entrySaving, setEntrySaving] = useState(false)

  // IP match evaluator modal
  const [evalOpen, setEvalOpen] = useState(false)
  const [evalForm] = Form.useForm()
  const [evalTargetType, setEvalTargetType] = useState<'listener' | 'groups'>('listener')
  const [evalLoading, setEvalLoading] = useState(false)
  const [evalResult, setEvalResult] = useState<ACLEvaluateResult | null>(null)

  const loadAll = async () => {
    setLoading(true)
    try {
      const [gRes, ipRes] = await Promise.all([
        api.get<IPACLGroupItem[]>('/acls/groups'),
        api.get<{ client_ip: string }>('/acls/my-ip').catch(() => ({ data: { client_ip: '' } }))
      ])
      setGroups(gRes.data)
      setMyIp(ipRes.data?.client_ip || '')
      api
        .get<ListenerRouteItem[]>('/routing/listeners')
        .then((lRes) => setListeners(lRes.data || []))
        .catch(() => {})
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
  }, [])

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === activeGroupId) || null,
    [groups, activeGroupId]
  )

  const filteredGroups = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return groups
    return groups.filter((g) => {
      const code = formatAclCode(g.id)
      if (searchField === 'name') {
        return g.name.toLowerCase().includes(kw) || code.includes(kw)
      }
      if (searchField === 'cidr') {
        return g.entries.some(
          (e) => e.cidr.toLowerCase().includes(kw) || (e.comment || '').toLowerCase().includes(kw)
        )
      }
      return (
        code.includes(kw) ||
        g.name.toLowerCase().includes(kw) ||
        (g.description || '').toLowerCase().includes(kw) ||
        g.entries.some(
          (e) => e.cidr.toLowerCase().includes(kw) || (e.comment || '').toLowerCase().includes(kw)
        )
      )
    })
  }, [groups, keyword, searchField])

  const pagedGroups = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filteredGroups.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filteredGroups.slice(start, start + pageSize)
  }, [filteredGroups, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filteredGroups.map((g) => g.id))
    setSelectedRowKeys((prev) => prev.filter((id) => validIds.has(id)))
  }, [filteredGroups])

  useEffect(() => {
    batchForm.resetFields()
    setExpiryPreset('never')
    setCustomExpiry(null)
  }, [activeGroupId, batchForm])

  const notifySyncSummary = (fallback: string, syncResults?: any[]) => {
    if (!syncResults || syncResults.length === 0) {
      message.success(fallback)
      return
    }
    const okCnt = syncResults.filter((r) => r.applied).length
    const failList = syncResults.filter((r) => r.status === 'failed')
    if (failList.length > 0) {
      message.error(
        `规则已保存，但 ${failList.length} 个实例热加载失败：${failList
          .map((x) => `${x.cluster_name}(${x.message})`)
          .join('；')}`
      )
    } else if (okCnt > 0) {
      message.success(`${fallback}，已自动热加载同步 ${okCnt} 个实例`)
    } else {
      message.success(fallback)
    }
  }

  const openCreateGroup = () => {
    setEditingGroup(null)
    groupForm.resetFields()
    setGroupDrawerOpen(true)
  }

  const openEditGroup = (g: IPACLGroupItem) => {
    setEditingGroup(g)
    groupForm.resetFields()
    groupForm.setFieldsValue({ name: g.name, description: g.description })
    setGroupDrawerOpen(true)
  }

  const handleSaveGroup = async (values: any) => {
    setGroupSaving(true)
    try {
      if (editingGroup) {
        await api.put(`/acls/groups/${editingGroup.id}`, {
          name: values.name,
          description: values.description || ''
        })
        message.success('策略组已更新')
      } else {
        await api.post('/acls/groups', {
          name: values.name,
          description: values.description || '',
          initial_entries_text: values.initial_entries_text || ''
        })
        message.success('策略组已创建')
      }
      setGroupDrawerOpen(false)
      await loadAll()
    } finally {
      setGroupSaving(false)
    }
  }

  const handleDeleteGroup = async (g: IPACLGroupItem, force = false) => {
    const res = await api.delete(`/acls/groups/${g.id}`, { params: { force } })
    notifySyncSummary('策略组已删除', res.data?.sync_results)
    if (activeGroupId === g.id) setActiveGroupId(null)
    setSelectedRowKeys((prev) => prev.filter((k) => k !== g.id))
    await loadAll()
  }

  const handleBatchDelete = async () => {
    if (selectedRowKeys.length === 0) return
    setBatchDeleting(true)
    let okCount = 0
    try {
      for (const id of selectedRowKeys) {
        await api.delete(`/acls/groups/${id}`, { params: { force: true } })
        okCount += 1
      }
      message.success(`已批量删除 ${okCount} 个策略组`)
      if (activeGroupId && selectedRowKeys.includes(activeGroupId)) {
        setActiveGroupId(null)
      }
      setSelectedRowKeys([])
    } finally {
      setBatchDeleting(false)
      await loadAll()
    }
  }

  const resolveBatchExpiresAt = (): string | null => {
    if (expiryPreset === 'never') return null
    if (expiryPreset === '2h') return dayjs().add(2, 'hour').toISOString()
    if (expiryPreset === '24h') return dayjs().add(24, 'hour').toISOString()
    if (expiryPreset === '7d') return dayjs().add(7, 'day').toISOString()
    if (expiryPreset === '30d') return dayjs().add(30, 'day').toISOString()
    if (expiryPreset === 'custom' && customExpiry) return customExpiry.toISOString()
    return null
  }

  const handleBatchAdd = async (values: any) => {
    if (!activeGroup) return
    if (expiryPreset === 'custom' && !customExpiry) {
      message.warning('请选择自定义过期时间')
      return
    }
    setBatchAdding(true)
    try {
      const res = await api.post(`/acls/groups/${activeGroup.id}/entries/batch`, {
        raw_text: values.raw_text || '',
        default_comment: values.default_comment || '',
        expires_at: resolveBatchExpiresAt()
      })
      const addedCnt = res.data?.added_count || 0
      const skippedCnt = (res.data?.skipped_duplicates || []).length
      const summary =
        skippedCnt > 0
          ? `已添加 ${addedCnt} 条地址（跳过 ${skippedCnt} 条重复）`
          : `已添加 ${addedCnt} 条地址`
      notifySyncSummary(summary, res.data?.sync_results)
      batchForm.resetFields()
      setExpiryPreset('never')
      setCustomExpiry(null)
      await loadAll()
    } finally {
      setBatchAdding(false)
    }
  }

  const handleToggleEntry = async (ent: IPACLEntryItem, enabled: boolean) => {
    const res = await api.put(`/acls/entries/${ent.id}`, { enabled })
    notifySyncSummary(enabled ? `已启用 ${ent.cidr}` : `已停用 ${ent.cidr}`, res.data?.sync_results)
    await loadAll()
  }

  const handleDeleteEntry = async (ent: IPACLEntryItem) => {
    const res = await api.delete(`/acls/entries/${ent.id}`)
    notifySyncSummary(`已删除 ${ent.cidr}`, res.data?.sync_results)
    await loadAll()
  }

  const openEditEntry = (ent: IPACLEntryItem) => {
    setEditingEntry(ent)
    entryEditForm.resetFields()
    const expDate = parseUtcIso(ent.expires_at)
    entryEditForm.setFieldsValue({
      cidr: ent.cidr,
      comment: ent.comment,
      enabled: ent.enabled,
      expires_at: expDate ? dayjs(expDate) : null
    })
  }

  const handleSaveEntry = async (values: any) => {
    if (!editingEntry) return
    setEntrySaving(true)
    try {
      const hasExp = Boolean(values.expires_at)
      const res = await api.put(`/acls/entries/${editingEntry.id}`, {
        cidr: values.cidr,
        comment: values.comment || '',
        enabled: values.enabled,
        expires_at: hasExp ? values.expires_at.toISOString() : null,
        clear_expires: !hasExp
      })
      notifySyncSummary(`已更新 ${values.cidr}`, res.data?.sync_results)
      setEditingEntry(null)
      await loadAll()
    } finally {
      setEntrySaving(false)
    }
  }

  const handleCopyMyIp = async () => {
    if (!myIp) return
    const ok = await copyTextToClipboard(myIp)
    if (ok) message.success(`已复制当前 IP：${myIp}`)
    else message.error('复制失败，请手动复制')
  }

  const handleAppendMyIpToBatch = () => {
    if (!myIp) return
    const cur = String(batchForm.getFieldValue('raw_text') || '').trim()
    const next = cur ? `${cur}\n${myIp}` : myIp
    batchForm.setFieldsValue({ raw_text: next })
  }

  const handleEvaluate = async (values: any) => {
    setEvalLoading(true)
    try {
      const payload: any = {
        test_ip: values.test_ip,
        request_path: values.request_path || '/'
      }
      if (evalTargetType === 'listener') {
        payload.listener_id = values.listener_id
      } else {
        payload.acl_mode = values.acl_mode || 'whitelist'
        payload.acl_group_ids = values.acl_group_ids || []
        payload.acl_protected_paths = values.acl_protected_paths || ''
      }
      const res = await api.post<ACLEvaluateResult>('/acls/evaluate', payload)
      setEvalResult(res.data)
    } finally {
      setEvalLoading(false)
    }
  }

  const handleExport = () => {
    exportRowsToCsv(
      'openlb_acl_groups',
      ['策略组ID', '策略组名称', '生效条目数', '总条目数', '关联监听数', '备注说明', '最近更新'],
      filteredGroups.map((g) => [
        formatAclCode(g.id),
        g.name,
        g.active_count,
        g.total_count,
        g.bound_listener_count,
        g.description || '-',
        formatTime(g.updated_at)
      ])
    )
  }

  const pageIds = pagedGroups.map((g) => g.id)
  const allPageChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminatePage =
    pageIds.some((id) => selectedRowKeys.includes(id)) && !allPageChecked

  return (
    <div>
      <XConsolePageHeader
        crumb="访问控制"
        title="访问控制"
        rightExtra={
          myIp ? (
            <span className="text-[12px] pc-text-muted">
              当前会话 IP：
              <button type="button" onClick={handleCopyMyIp} className="xc-link mono-num ml-1">
                {myIp} <CopyOutlined style={{ fontSize: 11 }} />
              </button>
            </span>
          ) : null
        }
      />

      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canManage && (
            <Button type="primary" onClick={openCreateGroup}>
              创建访问控制策略组
            </Button>
          )}
          <Button
            onClick={() => {
              setEvalResult(null)
              evalForm.resetFields()
              evalForm.setFieldsValue({
                test_ip: myIp || '',
                request_path: '/',
                acl_mode: 'whitelist',
                listener_id: listeners[0]?.id
              })
              setEvalTargetType(listeners.length > 0 ? 'listener' : 'groups')
              setEvalOpen(true)
            }}
          >
            IP 匹配测试
          </Button>
          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '策略组名称' },
              { value: 'cidr', label: 'IP / CIDR' }
            ]}
            fieldValue={searchField}
            onFieldChange={setSearchField}
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
            width={240}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadAll}
          refreshing={loading}
          onExport={handleExport}
        />
      </div>

      <Table<IPACLGroupItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        dataSource={pagedGroups}
        locale={{ emptyText: '暂无访问控制策略组' }}
        rowSelection={
          canManage
            ? {
                selectedRowKeys,
                onChange: (keys) => setSelectedRowKeys(keys as number[])
              }
            : undefined
        }
        columns={[
          {
            title: '策略组ID/名称',
            width: 220,
            render: (_, r) => (
              <div>
                <div>
                  <button
                    type="button"
                    onClick={() => setActiveGroupId(r.id)}
                    className="xc-link mono-num"
                  >
                    {formatAclCode(r.id)}
                  </button>
                </div>
                <div className="xc-cell-sub">{r.name}</div>
              </div>
            )
          },
          {
            title: '每个策略组内条目数',
            width: 145,
            render: (_, r) => (
              <div className="mono-num">
                <button
                  type="button"
                  onClick={() => setActiveGroupId(r.id)}
                  className="xc-link mono-num"
                >
                  {r.active_count}
                </button>
                <span className="pc-text-muted"> / {r.total_count}</span>
                {r.expired_count > 0 && (
                  <span className="ml-2 pc-text-warn">过期 {r.expired_count}</span>
                )}
              </div>
            )
          },
          {
            title: '关联的监听',
            render: (_, r) => {
              if (r.bound_listener_count === 0) {
                return <span className="pc-text-muted">-</span>
              }
              return (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {r.bound_listeners.slice(0, 3).map((bl) => (
                    <Link
                      key={bl.id}
                      to={`/load-balancers/${bl.cluster_id}?tab=listeners`}
                      className="xc-link mono-num"
                    >
                      {bl.cluster_name}:{bl.bind_port} ({bl.name})
                    </Link>
                  ))}
                  {r.bound_listener_count > 3 && (
                    <span className="pc-text-muted">+{r.bound_listener_count - 3}</span>
                  )}
                </div>
              )
            }
          },
          {
            title: '状态',
            width: 105,
            render: (_, r) =>
              r.expired_count > 0 ? (
                <XConsoleStatus kind="warn" text="含过期条目" />
              ) : (
                <XConsoleStatus kind="ok" text="可用" />
              )
          },
          {
            title: '备注',
            dataIndex: 'description',
            width: 180,
            ellipsis: true,
            render: (v: string) => <span className="pc-text-sec">{v || '-'}</span>
          },
          {
            title: '更新时间',
            dataIndex: 'updated_at',
            width: 145,
            render: (v: string | null) => (
              <span className="mono-num pc-text-muted">{formatTime(v)}</span>
            )
          },
          {
            title: '操作',
            width: 170,
            render: (_, r) => (
              <div className="xc-actions">
                <button
                  type="button"
                  className="xc-link"
                  onClick={() => setActiveGroupId(r.id)}
                >
                  管理条目
                </button>
                {canManage && (
                  <>
                    <i className="xc-sep">|</i>
                    <button
                      type="button"
                      className="xc-link"
                      onClick={() => openEditGroup(r)}
                    >
                      编辑
                    </button>
                    <i className="xc-sep">|</i>
                    <Popconfirm
                      title={
                        r.bound_listener_count > 0
                          ? `该策略组正被 ${r.bound_listener_count} 条监听引用，确认强制解绑并删除？`
                          : '确认删除该访问控制策略组？'
                      }
                      onConfirm={() => handleDeleteGroup(r, r.bound_listener_count > 0)}
                    >
                      <button type="button" className="xc-link">
                        删除
                      </button>
                    </Popconfirm>
                  </>
                )}
              </div>
            )
          }
        ]}
      />

      <XConsoleFootbar
        total={filteredGroups.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        selectable={canManage}
        allChecked={allPageChecked}
        indeterminate={indeterminatePage}
        onToggleAll={(checked) => {
          if (checked) {
            setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...pageIds])))
          } else {
            setSelectedRowKeys(selectedRowKeys.filter((id) => !pageIds.includes(id)))
          }
        }}
        batchActions={
          canManage ? (
            <Popconfirm
              title={
                groups.some((g) => selectedRowKeys.includes(g.id) && g.bound_listener_count > 0)
                  ? `所选策略组中有部分正被监听引用，批量删除将强制解绑并热加载同步，确认继续删除 ${selectedRowKeys.length} 个策略组？`
                  : `确认批量删除选中的 ${selectedRowKeys.length} 个策略组？`
              }
              disabled={selectedRowKeys.length === 0}
              onConfirm={handleBatchDelete}
            >
              <Button
                size="small"
                disabled={selectedRowKeys.length === 0}
                loading={batchDeleting}
              >
                批量删除
              </Button>
            </Popconfirm>
          ) : null
        }
      />

      {/* Create / Edit Group Drawer */}
      <Drawer
        title={editingGroup ? `编辑访问控制策略组：${editingGroup.name}` : '创建访问控制策略组'}
        width={540}
        open={groupDrawerOpen}
        onClose={() => setGroupDrawerOpen(false)}
        footer={
          <>
            <Button
              type="primary"
              loading={groupSaving}
              onClick={() => groupForm.submit()}
            >
              {editingGroup ? '保存' : '确定'}
            </Button>
            <Button onClick={() => setGroupDrawerOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={groupForm} layout="vertical" onFinish={handleSaveGroup}>
          <Form.Item
            label="策略组名称"
            name="name"
            rules={[{ required: true, message: '请填写策略组名称' }]}
          >
            <Input />
          </Form.Item>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>
          {!editingGroup && (
            <Form.Item
              label={
                <div className="flex w-full items-center justify-between gap-3">
                  <span>初始 IP / CIDR 条目（每行一条，支持 # 备注）</span>
                  {myIp && (
                    <button
                      type="button"
                      className="xc-link"
                      onClick={() => {
                        const cur = String(
                          groupForm.getFieldValue('initial_entries_text') || ''
                        ).trim()
                        groupForm.setFieldsValue({
                          initial_entries_text: cur ? `${cur}\n${myIp}` : myIp
                        })
                      }}
                    >
                      填入当前 IP ({myIp})
                    </button>
                  )}
                </div>
              }
              name="initial_entries_text"
            >
              <Input.TextArea
                autoSize={{ minRows: 6, maxRows: 12 }}
                className="mono-num"
                style={{ resize: 'vertical' }}
              />
            </Form.Item>
          )}
        </Form>
      </Drawer>

      {/* Manage Group Entries Drawer */}
      <Drawer
        title={activeGroup ? `管理访问控制条目：${activeGroup.name}` : '管理访问控制条目'}
        width={820}
        open={activeGroup !== null}
        onClose={() => setActiveGroupId(null)}
        footer={
          <Button onClick={() => setActiveGroupId(null)}>关闭</Button>
        }
      >
        {activeGroup && (
          <div className="space-y-4">
            {activeGroup.bound_listeners.length > 0 && (
              <div
                className="rounded-[2px] border px-3.5 py-2.5 text-[12px]"
                style={{ borderColor: 'var(--pc-border)', background: 'var(--pc-surface-subtle)' }}
              >
                <span className="pc-text-muted">关联监听器（变更条目后自动热加载同步）：</span>
                <span className="ml-2 inline-flex flex-wrap items-center gap-3">
                  {activeGroup.bound_listeners.map((bl) => (
                    <span key={bl.id} className="mono-num pc-text">
                      {bl.protocol.toUpperCase()} {bl.cluster_name}:{bl.bind_port} ({bl.name})
                    </span>
                  ))}
                </span>
              </div>
            )}

            {canManage && (
              <div
                className="rounded-[2px] border p-3.5"
                style={{ borderColor: 'var(--pc-border)', background: 'var(--pc-surface-subtle)' }}
              >
                <div className="xc-sec-title">批量添加条目</div>
                <Form form={batchForm} layout="vertical" onFinish={handleBatchAdd}>
                  <Form.Item
                    label={
                      <div className="flex w-full items-center justify-between gap-3">
                        <span>IP / CIDR 列表（每行或逗号分隔，支持 IP # 备注）</span>
                        {myIp && (
                          <button
                            type="button"
                            className="xc-link"
                            onClick={handleAppendMyIpToBatch}
                          >
                            填入当前 IP ({myIp})
                          </button>
                        )}
                      </div>
                    }
                    name="raw_text"
                    rules={[{ required: true, message: '请填写至少一个 IP 或 CIDR 网段' }]}
                    style={{ marginBottom: 10 }}
                  >
                    <Input.TextArea
                      autoSize={{ minRows: 4, maxRows: 10 }}
                      className="mono-num"
                      style={{ resize: 'vertical' }}
                    />
                  </Form.Item>

                  <div className="grid grid-cols-2 gap-x-3">
                    <Form.Item label="默认备注" name="default_comment" style={{ marginBottom: 10 }}>
                      <Input />
                    </Form.Item>
                    <Form.Item label="有效期限" style={{ marginBottom: 10 }}>
                      <div className="flex items-center gap-2">
                        <Select
                          value={expiryPreset}
                          onChange={(v) => setExpiryPreset(v)}
                          style={{ width: expiryPreset === 'custom' ? 120 : '100%' }}
                          options={[
                            { value: 'never', label: '永久有效' },
                            { value: '2h', label: '2 小时后过期' },
                            { value: '24h', label: '24 小时后过期' },
                            { value: '7d', label: '7 天后过期' },
                            { value: '30d', label: '30 天后过期' },
                            { value: 'custom', label: '指定时间' }
                          ]}
                        />
                        {expiryPreset === 'custom' && (
                          <DatePicker
                            showTime
                            value={customExpiry}
                            onChange={(v) => setCustomExpiry(v)}
                            style={{ flex: 1 }}
                          />
                        )}
                      </div>
                    </Form.Item>
                  </div>

                  <div>
                    <Button type="primary" loading={batchAdding} onClick={() => batchForm.submit()}>
                      添加并同步生效
                    </Button>
                  </div>
                </Form>
              </div>
            )}

            <div>
              <div className="xc-sec-title">已配置条目 ({activeGroup.entries.length})</div>
              <Table<IPACLEntryItem>
                rowKey="id"
                size="small"
                dataSource={activeGroup.entries}
                locale={{ emptyText: '当前策略组暂无地址条目' }}
                pagination={{ pageSize: 12, showSizeChanger: false }}
                columns={[
                  {
                    title: 'IP / CIDR',
                    dataIndex: 'cidr',
                    width: '26%',
                    render: (v: string) => <span className="mono-num pc-text">{v}</span>
                  },
                  {
                    title: '备注',
                    dataIndex: 'comment',
                    width: '24%',
                    ellipsis: true,
                    render: (v: string) => <span className="pc-text-sec">{v || '-'}</span>
                  },
                  {
                    title: '状态',
                    width: '16%',
                    render: (_, e) => {
                      if (e.expired) return <XConsoleStatus kind="warn" text="已过期" />
                      if (!e.enabled) return <XConsoleStatus kind="off" text="已停用" />
                      return <XConsoleStatus kind="ok" text="生效中" />
                    }
                  },
                  {
                    title: '到期时间',
                    dataIndex: 'expires_at',
                    width: '18%',
                    render: (v: string | null) => (
                      <span className="mono-num pc-text-muted">{v ? formatTime(v) : '永久有效'}</span>
                    )
                  },
                  ...(canManage
                    ? [
                        {
                          title: '操作',
                          width: '16%',
                          render: (_: any, e: IPACLEntryItem) => (
                            <div className="xc-actions">
                              <button
                                type="button"
                                className="xc-link"
                                onClick={() => handleToggleEntry(e, !e.enabled)}
                              >
                                {e.enabled ? '停用' : '启用'}
                              </button>
                              <i className="xc-sep">|</i>
                              <button
                                type="button"
                                className="xc-link"
                                onClick={() => openEditEntry(e)}
                              >
                                编辑
                              </button>
                              <i className="xc-sep">|</i>
                              <Popconfirm
                                title={`确认删除 ${e.cidr}？`}
                                onConfirm={() => handleDeleteEntry(e)}
                              >
                                <button type="button" className="xc-link">
                                  删除
                                </button>
                              </Popconfirm>
                            </div>
                          )
                        }
                      ]
                    : [])
                ]}
              />
            </div>
          </div>
        )}
      </Drawer>

      {/* Edit Single Entry Modal */}
      <Modal
        title={editingEntry ? `编辑条目：${editingEntry.cidr}` : '编辑条目'}
        width={440}
        open={editingEntry !== null}
        onCancel={() => setEditingEntry(null)}
        okText="保存并同步"
        cancelText="取消"
        confirmLoading={entrySaving}
        onOk={() => entryEditForm.submit()}
      >
        <Form form={entryEditForm} layout="vertical" onFinish={handleSaveEntry} className="pt-2">
          <Form.Item label="IP / CIDR" name="cidr" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="备注" name="comment">
            <Input />
          </Form.Item>
          <Form.Item label="到期时间（清空为永久有效）" name="expires_at">
            <DatePicker showTime allowClear style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            label="启用状态"
            name="enabled"
            valuePropName="checked"
            style={{ marginBottom: 0 }}
          >
            <Switch size="small" />
          </Form.Item>
        </Form>
      </Modal>

      {/* IP Match Evaluator Modal */}
      <Modal
        title="IP 访问控制匹配测试"
        width={560}
        open={evalOpen}
        onCancel={() => setEvalOpen(false)}
        okText="执行测试"
        cancelText="关闭"
        confirmLoading={evalLoading}
        onOk={() => evalForm.submit()}
      >
        <Form form={evalForm} layout="vertical" onFinish={handleEvaluate} className="pt-2">
          <Form.Item label="测试维度" style={{ marginBottom: 12 }}>
            <Radio.Group
              value={evalTargetType}
              onChange={(e) => {
                setEvalTargetType(e.target.value)
                setEvalResult(null)
              }}
              optionType="button"
              buttonStyle="solid"
              size="small"
              options={[
                { label: '按现有监听器测试', value: 'listener' },
                { label: '按策略组组合测试', value: 'groups' }
              ]}
            />
          </Form.Item>

          {evalTargetType === 'listener' ? (
            <Form.Item
              label="选择监听器"
              name="listener_id"
              rules={[{ required: true, message: '请选择监听器' }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                options={listeners.map((lr) => ({
                  value: lr.id,
                  label: `${lr.name} (${lr.protocol.toUpperCase()} :${lr.bind_port})`
                }))}
              />
            </Form.Item>
          ) : (
            <>
              <Form.Item label="控制模式" name="acl_mode">
                <Radio.Group
                  options={[
                    { label: '白名单（仅允许命中放行）', value: 'whitelist' },
                    { label: '黑名单（命中拒绝访问）', value: 'blacklist' }
                  ]}
                />
              </Form.Item>
              <Form.Item label="选择策略组" name="acl_group_ids">
                <Select
                  mode="multiple"
                  options={groups.map((g) => ({
                    value: g.id,
                    label: `${g.name}（生效 ${g.active_count} 条）`
                  }))}
                />
              </Form.Item>
              <Form.Item label="受控路径前缀（逗号分隔）" name="acl_protected_paths">
                <Input className="mono-num" />
              </Form.Item>
            </>
          )}

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="客户端测试 IP"
              name="test_ip"
              rules={[{ required: true, message: '请填写测试 IP' }]}
            >
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="请求路径" name="request_path">
              <Input className="mono-num" />
            </Form.Item>
          </div>

          {evalResult && (
            <div
              className="mt-2 rounded-[2px] border p-3.5"
              style={{
                borderColor: 'var(--pc-border)',
                background: 'var(--pc-surface-subtle)'
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium pc-text">测试结果</span>
                <XConsoleStatus
                  kind={evalResult.allowed ? 'ok' : 'err'}
                  text={evalResult.allowed ? '允许放行' : '拒绝拦截'}
                />
              </div>
              <div className="mt-2 text-[12px] pc-text-sec">{evalResult.reason}</div>
              {evalResult.matched_cidr && (
                <div className="mt-1 text-[12px] pc-text-muted">
                  命中条目：<span className="mono-num pc-text">{evalResult.matched_cidr}</span>
                  {evalResult.matched_group ? `（策略组：${evalResult.matched_group}）` : ''}
                </div>
              )}
            </div>
          )}
        </Form>
      </Modal>
    </div>
  )
}
