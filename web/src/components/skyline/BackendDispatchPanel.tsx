import React, { useEffect, useMemo, useState } from 'react'
import { CheckOutlined, CloseOutlined, EditOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Table
} from 'antd'
import { api } from '../../api/client'
import type { BackendServerItem, UpstreamPoolItem } from '../../types'
import { safeIdent } from '../../utils/formatters'
import {
  XConsoleFootbar,
  XConsoleSearchGroup,
  XConsoleUtilityButtons,
  buildPoolStanzaPreview,
  exportRowsToCsv
} from '../xconsole/XConsoleWidgets'
import { isServerHealthy } from './CloudBadges'
import { BackendHealthBadge } from './WeightStepper'

const ALGO_LABELS: Record<string, string> = {
  roundrobin: '加权轮询',
  leastconn: '最少连接',
  source: '源 IP 哈希',
  uri: 'URI 哈希'
}

export interface BackendDispatchPanelProps {
  pool: UpstreamPoolItem
  engine?: 'haproxy' | 'nginx'
  clusterNodesText?: string
  canControl: boolean
  canManageMember?: boolean
  onControl: (
    server: BackendServerItem,
    patch: { state?: 'ready' | 'drain' | 'maint'; weight?: number; port?: number; is_backup?: boolean }
  ) => Promise<void>
  onRefresh?: () => Promise<void>
}

export const BackendDispatchPanel: React.FC<BackendDispatchPanelProps> = ({
  pool,
  engine = 'haproxy',
  clusterNodesText,
  canControl,
  canManageMember = false,
  onControl,
  onRefresh
}) => {
  const { message } = AntdApp.useApp()

  const [searchField, setSearchField] = useState('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<number[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [refreshing, setRefreshing] = useState(false)

  // Inline pencil editing state (1:1 Alibaba Cloud ALB Port / Weight inline edit)
  const [editingCell, setEditingCell] = useState<{
    id: number
    field: 'port' | 'weight'
    value: number | null
  } | null>(null)
  const [cellSaving, setCellSaving] = useState(false)

  // Add server form state
  const [addingOpen, setAddingOpen] = useState(false)
  const [addingBusy, setAddingBusy] = useState(false)
  const [addForm] = Form.useForm()

  // Batch modal state (设置相同端口 / 设置相同权重)
  const [batchModal, setBatchModal] = useState<'port' | 'weight' | null>(null)
  const [batchValue, setBatchValue] = useState<number>(80)
  const [batchBusy, setBatchBusy] = useState(false)

  const filteredServers = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return pool.servers
    return pool.servers.filter((s) => {
      if (searchField === 'name') return s.name.toLowerCase().includes(kw)
      if (searchField === 'ip') return s.address.toLowerCase().includes(kw)
      if (searchField === 'port') return String(s.port).includes(kw)
      return (
        s.name.toLowerCase().includes(kw) ||
        s.address.toLowerCase().includes(kw) ||
        String(s.port).includes(kw)
      )
    })
  }, [pool.servers, searchField, keyword])

  const pagedServers = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filteredServers.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filteredServers.slice(start, start + pageSize)
  }, [filteredServers, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filteredServers.map((s) => s.id))
    setSelectedRowKeys((prev) => prev.filter((id) => validIds.has(id)))
  }, [filteredServers])

  const handleRefresh = async () => {
    if (!onRefresh) return
    setRefreshing(true)
    try {
      await onRefresh()
    } finally {
      setRefreshing(false)
    }
  }

  const commitInlineEdit = async () => {
    if (!editingCell) return
    const srv = pool.servers.find((s) => s.id === editingCell.id)
    if (!srv) {
      setEditingCell(null)
      return
    }
    const { field, value } = editingCell
    if (value === null || !Number.isFinite(value)) {
      message.warning(field === 'port' ? '请输入有效的端口号' : '请输入有效的权重值')
      return
    }
    if ((field === 'port' && value === srv.port) || (field === 'weight' && value === srv.weight)) {
      setEditingCell(null)
      return
    }
    if (field === 'port') {
      const dup = pool.servers.find(
        (s) => s.id !== srv.id && s.address.trim() === srv.address.trim() && s.port === value
      )
      if (dup) {
        message.error(`端口冲突：该服务器组内已存在 ${srv.address}:${value}（${dup.name}）`)
        return
      }
    }
    setCellSaving(true)
    try {
      await onControl(srv, field === 'port' ? { port: value } : { weight: value })
      setEditingCell(null)
    } finally {
      setCellSaving(false)
    }
  }

  const handleAddMember = async (values: any) => {
    setAddingBusy(true)
    try {
      const res = await api.post('/routing/servers', {
        pool_id: pool.id,
        name: values.name.trim(),
        address: values.address.trim(),
        port: values.port,
        weight: values.weight ?? 100,
        maxconn: 1000,
        state: 'ready',
        is_backup: false,
        check_enabled: true
      })
      const ar = res.data?.apply_result
      if (ar && ar.applied === false && ar.status !== 'no_nodes') {
        message.warning(ar.message || '后端已保存，但底层配置同步失败')
      } else {
        message.success(ar?.message || '后端服务器已添加并同步落盘')
      }
      addForm.resetFields()
      setAddingOpen(false)
      await onRefresh?.()
    } finally {
      setAddingBusy(false)
    }
  }

  const handleRemoveMember = async (srvId: number) => {
    const res = await api.delete(`/routing/servers/${srvId}`)
    const ar = res.data?.apply_result
    if (ar && ar.applied === false && ar.status !== 'no_nodes') {
      message.warning(ar.message || '后端已移除，但底层配置同步失败')
    } else {
      message.success(ar?.message || '后端服务器已移除并同步落盘')
    }
    setSelectedRowKeys((prev) => prev.filter((k) => k !== srvId))
    await onRefresh?.()
  }

  const handleBatchRemove = async () => {
    if (selectedRowKeys.length === 0) return
    setBatchBusy(true)
    try {
      const res = await api.post('/routing/servers/batch', {
        action: 'delete',
        ids: selectedRowKeys
      })
      const failed = (res.data?.sync_results || []).filter((r: any) => r.status === 'failed')
      if (failed.length > 0) {
        message.warning(failed[0]?.message || '后端已移除，但配置同步失败')
      } else {
        message.success(`已批量移除 ${selectedRowKeys.length} 台后端服务器并同步生效`)
      }
      setSelectedRowKeys([])
      await onRefresh?.()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchApply = async () => {
    if (!batchModal || selectedRowKeys.length === 0) return
    if (batchModal === 'port') {
      const selectedSet = new Set(selectedRowKeys)
      const finalEps = new Map<string, string>()
      for (const s of pool.servers) {
        const ep = `${s.address.trim()}:${selectedSet.has(s.id) ? batchValue : s.port}`
        const prev = finalEps.get(ep)
        if (prev) {
          message.error(`端口冲突：批量修改后「${prev}」与「${s.name}」将同时指向 ${ep}`)
          return
        }
        finalEps.set(ep, s.name)
      }
    }
    setBatchBusy(true)
    try {
      const payload =
        batchModal === 'port'
          ? { action: 'port', ids: selectedRowKeys, port: batchValue }
          : { action: 'weight', ids: selectedRowKeys, weight: batchValue }
      const res = await api.post('/routing/servers/batch', payload)
      const failed = (res.data?.sync_results || []).filter((r: any) => r.status === 'failed')
      if (failed.length > 0) {
        message.warning(failed[0]?.message || '已更新，但部分节点配置同步失败')
      } else {
        message.success(
          batchModal === 'port'
            ? `已将 ${selectedRowKeys.length} 台服务器端口统一设为 ${batchValue} 并同步生效`
            : `已将 ${selectedRowKeys.length} 台服务器权重统一设为 ${batchValue} 并同步生效`
        )
      }
      setBatchModal(null)
      setSelectedRowKeys([])
      await onRefresh?.()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleExport = () => {
    exportRowsToCsv(
      `openlb_pool_${pool.name}_servers`,
      ['服务器名称', 'IP地址', '端口', '权重', '健康状态'],
      filteredServers.map((s) => [
        s.name,
        s.address,
        s.port,
        s.weight,
        isServerHealthy(s) ? '正常' : '异常'
      ])
    )
  }

  const stanzaText = useMemo(
    () => buildPoolStanzaPreview(pool, engine, pool.servers),
    [pool, engine]
  )

  const pageIds = pagedServers.map((s) => s.id)
  const allPageChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminatePage =
    pageIds.some((id) => selectedRowKeys.includes(id)) && !allPageChecked

  return (
    <div className="space-y-4">
      {/* Summary Strip */}
      <div
        className="grid grid-cols-3 gap-3 px-4 py-3 text-[12px]"
        style={{ background: 'var(--pc-surface-subtle)', border: '1px solid var(--pc-border)' }}
      >
        <div>
          <span style={{ color: 'var(--pc-text-muted)', marginRight: 10 }}>服务器组</span>
          <span className="mono-num" style={{ color: 'var(--pc-text)' }}>
            {pool.name}
          </span>
        </div>
        <div>
          <span style={{ color: 'var(--pc-text-muted)', marginRight: 10 }}>后端协议</span>
          <span style={{ color: 'var(--pc-text)' }}>{pool.protocol.toUpperCase()}</span>
        </div>
        <div>
          <span style={{ color: 'var(--pc-text-muted)', marginRight: 10 }}>调度算法</span>
          <span style={{ color: 'var(--pc-text)' }}>
            {ALGO_LABELS[pool.balance_algo] || pool.balance_algo}
          </span>
        </div>
      </div>

      {/* 1:1 Alibaba Cloud ALB Toolbar */}
      <div className="xc-toolbar" style={{ marginBottom: 0 }}>
        <div className="xc-toolbar-left">
          {canManageMember && (
            <Button
              type="primary"
              onClick={() => {
                addForm.resetFields()
                addForm.setFieldsValue({ port: 80, weight: 100 })
                setAddingOpen((v) => !v)
              }}
            >
              添加后端服务器
            </Button>
          )}
          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '服务器名称' },
              { value: 'ip', label: 'IP地址' },
              { value: 'port', label: '端口' }
            ]}
            fieldValue={searchField}
            onFieldChange={setSearchField}
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
            width={220}
          />
        </div>

        <XConsoleUtilityButtons
          onExport={handleExport}
          onRefresh={onRefresh ? handleRefresh : undefined}
          refreshing={refreshing}
        />
      </div>

      {/* Inline Add Backend Form (Clean 4 Fields: Name / IP / Port / Weight) */}
      {addingOpen && canManageMember && (
        <div
          className="p-3.5"
          style={{ border: '1px solid var(--pc-border)', background: 'var(--pc-surface-subtle)' }}
        >
          <Form form={addForm} layout="vertical" onFinish={handleAddMember}>
            <div className="grid grid-cols-2 gap-x-3 md:grid-cols-4">
              <Form.Item
                label="服务器名称"
                name="name"
                rules={[
                  { required: true, message: '请填写名称' },
                  {
                    validator: async (_, val) => {
                      const clean = String(val || '').trim()
                      if (!clean) return
                      const ident = safeIdent(clean).toLowerCase()
                      const dup = pool.servers.find(
                        (s) =>
                          s.name.trim().toLowerCase() === clean.toLowerCase() ||
                          safeIdent(s.name).toLowerCase() === ident
                      )
                      if (dup) throw new Error(`已存在同名或标识冲突成员「${dup.name}」`)
                    }
                  }
                ]}
                style={{ marginBottom: 8 }}
              >
                <Input />
              </Form.Item>
              <Form.Item
                label="IP地址"
                name="address"
                rules={[{ required: true, message: '请填写 IP' }]}
                style={{ marginBottom: 8 }}
              >
                <Input className="mono-num" />
              </Form.Item>
              <Form.Item
                label="端口"
                name="port"
                dependencies={['address']}
                rules={[
                  { required: true, message: '请填写端口' },
                  {
                    validator: async (_, val) => {
                      const addr = String(addForm.getFieldValue('address') || '').trim()
                      if (!addr || !val) return
                      const dup = pool.servers.find(
                        (s) => s.address.trim() === addr && s.port === Number(val)
                      )
                      if (dup) throw new Error(`该组已存在 ${addr}:${val}`)
                    }
                  }
                ]}
                style={{ marginBottom: 8 }}
              >
                <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item label="权重（0–1000）" name="weight" style={{ marginBottom: 8 }}>
                <InputNumber min={0} max={1000} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </div>
            <div className="flex items-center gap-2">
              <Button type="primary" htmlType="submit" size="small" loading={addingBusy}>
                确定添加
              </Button>
              <Button size="small" onClick={() => setAddingOpen(false)}>
                取消
              </Button>
            </div>
          </Form>
        </div>
      )}

      {/* 1:1 Alibaba Cloud ALB Backend Servers Table */}
      <div>
        <Table<BackendServerItem>
          rowKey="id"
          pagination={false}
          dataSource={pagedServers}
          locale={{ emptyText: '暂无后端服务器' }}
          rowSelection={
            canControl || canManageMember
              ? {
                  selectedRowKeys,
                  onChange: (keys) => setSelectedRowKeys(keys as number[])
                }
              : undefined
          }
          columns={[
            {
              title: '服务器名称',
              dataIndex: 'name',
              render: (v: string) => <span className="pc-text">{v}</span>
            },
            {
              title: '状态',
              width: 140,
              render: (_, r) => <BackendHealthBadge server={r} />
            },
            {
              title: 'IP地址',
              dataIndex: 'address',
              width: 150,
              render: (v: string) => <span className="mono-num pc-text">{v}</span>
            },
            {
              title: '端口',
              width: 140,
              render: (_, r) => {
                const isEditing = editingCell?.id === r.id && editingCell.field === 'port'
                if (isEditing) {
                  return (
                    <div className="inline-flex items-center gap-1">
                      <InputNumber
                        size="small"
                        min={1}
                        max={65535}
                        precision={0}
                        autoFocus
                        disabled={cellSaving}
                        value={editingCell.value}
                        onChange={(val) => {
                          setEditingCell({
                            id: r.id,
                            field: 'port',
                            value: typeof val === 'number' ? val : null
                          })
                        }}
                        onPressEnter={commitInlineEdit}
                        style={{ width: 72 }}
                      />
                      <button
                        type="button"
                        disabled={cellSaving}
                        onClick={commitInlineEdit}
                        className="xc-link"
                        title="保存"
                      >
                        <CheckOutlined />
                      </button>
                      <button
                        type="button"
                        disabled={cellSaving}
                        onClick={() => setEditingCell(null)}
                        className="cursor-pointer border-0 bg-transparent p-0 pc-text-muted"
                        title="取消"
                      >
                        <CloseOutlined />
                      </button>
                    </div>
                  )
                }
                return (
                  <div className="inline-flex items-center gap-1.5">
                    <span className="mono-num pc-text">{r.port}</span>
                    {canControl && (
                      <button
                        type="button"
                        onClick={() =>
                          setEditingCell({ id: r.id, field: 'port', value: r.port })
                        }
                        className="cursor-pointer border-0 bg-transparent p-0 pc-text-muted hover:text-[#0064c8]"
                        title="修改端口"
                      >
                        <EditOutlined style={{ fontSize: 12 }} />
                      </button>
                    )}
                  </div>
                )
              }
            },
            {
              title: '权重',
              width: 140,
              render: (_, r) => {
                const isEditing = editingCell?.id === r.id && editingCell.field === 'weight'
                if (isEditing) {
                  return (
                    <div className="inline-flex items-center gap-1">
                      <InputNumber
                        size="small"
                        min={0}
                        max={1000}
                        precision={0}
                        autoFocus
                        disabled={cellSaving}
                        value={editingCell.value}
                        onChange={(val) => {
                          setEditingCell({
                            id: r.id,
                            field: 'weight',
                            value: typeof val === 'number' ? val : null
                          })
                        }}
                        onPressEnter={commitInlineEdit}
                        style={{ width: 72 }}
                      />
                      <button
                        type="button"
                        disabled={cellSaving}
                        onClick={commitInlineEdit}
                        className="xc-link"
                        title="保存"
                      >
                        <CheckOutlined />
                      </button>
                      <button
                        type="button"
                        disabled={cellSaving}
                        onClick={() => setEditingCell(null)}
                        className="cursor-pointer border-0 bg-transparent p-0 pc-text-muted"
                        title="取消"
                      >
                        <CloseOutlined />
                      </button>
                    </div>
                  )
                }
                return (
                  <div className="inline-flex items-center gap-1.5">
                    <span className="mono-num pc-text">{r.weight}</span>
                    {canControl && (
                      <button
                        type="button"
                        onClick={() =>
                          setEditingCell({ id: r.id, field: 'weight', value: r.weight })
                        }
                        className="cursor-pointer border-0 bg-transparent p-0 pc-text-muted hover:text-[#0064c8]"
                        title="修改权重"
                      >
                        <EditOutlined style={{ fontSize: 12 }} />
                      </button>
                    )}
                  </div>
                )
              }
            },
            {
              title: '操作',
              width: 156,
              render: (_, r) => (
                <div className="xc-actions">
                  {canControl && (
                    <>
                      {r.state !== 'ready' ? (
                        <button
                          type="button"
                          className="xc-link"
                          onClick={() => onControl(r, { state: 'ready' })}
                        >
                          恢复转发
                        </button>
                      ) : (
                        <Popconfirm
                          title={`确认暂停 ${r.address}:${r.port} 转发？`}
                          onConfirm={() => onControl(r, { state: 'maint' })}
                        >
                          <button type="button" className="xc-link">
                            暂停
                          </button>
                        </Popconfirm>
                      )}
                      {canManageMember && <i className="xc-sep">|</i>}
                    </>
                  )}
                  {canManageMember ? (
                    <Popconfirm
                      title={`确认移除 ${r.address}:${r.port}？`}
                      onConfirm={() => handleRemoveMember(r.id)}
                    >
                      <button type="button" className="xc-link">
                        移除
                      </button>
                    </Popconfirm>
                  ) : !canControl ? (
                    <span className="pc-text-muted">-</span>
                  ) : null}
                </div>
              )
            }
          ]}
        />

        {/* 1:1 Alibaba Cloud ALB Flush Bottom Batch Bar */}
        <XConsoleFootbar
          total={filteredServers.length}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          selectable={canControl || canManageMember}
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
            <>
              {canManageMember && (
                <Popconfirm
                  title={`确认移除选中的 ${selectedRowKeys.length} 台后端服务器？`}
                  disabled={selectedRowKeys.length === 0}
                  onConfirm={handleBatchRemove}
                >
                  <Button
                    size="small"
                    disabled={selectedRowKeys.length === 0}
                    loading={batchBusy}
                  >
                    移除
                  </Button>
                </Popconfirm>
              )}
              {canControl && (
                <>
                  <Button
                    size="small"
                    disabled={selectedRowKeys.length === 0}
                    onClick={() => {
                      const first = pool.servers.find((s) => selectedRowKeys.includes(s.id))
                      setBatchValue(first?.port ?? 80)
                      setBatchModal('port')
                    }}
                  >
                    设置相同端口
                  </Button>
                  <Button
                    size="small"
                    disabled={selectedRowKeys.length === 0}
                    onClick={() => {
                      const first = pool.servers.find((s) => selectedRowKeys.includes(s.id))
                      setBatchValue(first?.weight ?? 100)
                      setBatchModal('weight')
                    }}
                  >
                    设置相同权重
                  </Button>
                </>
              )}
            </>
          }
        />
      </div>

      {/* Native Engine Config Preview Box */}
      <div className="xc-cfg-preview">
        <div className="xc-cfg-preview-hdr">
          <span>
            当前下发的后端配置片段{clusterNodesText ? ` (${clusterNodesText})` : ''}
          </span>
          <span className="mono-num" style={{ color: 'var(--pc-success)' }}>
            {engine === 'nginx' ? 'nginx -t 预检保护' : 'haproxy -c 预检保护'}
          </span>
        </div>
        <pre className="xc-cfg-preview-pre mono-num">{stanzaText}</pre>
      </div>

      {/* Batch Port / Weight Modal */}
      <Modal
        title={batchModal === 'port' ? '批量设置相同端口' : '批量设置相同权重'}
        width={380}
        open={batchModal !== null}
        onCancel={() => setBatchModal(null)}
        onOk={handleBatchApply}
        confirmLoading={batchBusy}
        okText="确定"
        cancelText="取消"
      >
        <div className="space-y-3 py-2 text-[12px]">
          <div className="pc-text-sec">
            将为选中的 <strong className="mono-num pc-text">{selectedRowKeys.length}</strong> 台后端服务器统一设置
            {batchModal === 'port' ? '端口（1–65535 整数）' : '权重（0–1000 整数）'}：
          </div>
          <InputNumber
            min={batchModal === 'port' ? 1 : 0}
            max={batchModal === 'port' ? 65535 : 1000}
            precision={0}
            value={batchValue}
            onChange={(val) => {
              if (typeof val === 'number') setBatchValue(val)
            }}
            style={{ width: '100%' }}
          />
        </div>
      </Modal>
    </div>
  )
}
