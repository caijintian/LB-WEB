import React, { useEffect, useMemo, useState } from 'react'
import { App as AntdApp, Button, Drawer, Form, Input, Popconfirm, Select, Table } from 'antd'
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
import type { CredentialItem } from '../types'

const formatCredCode = (id: number) => `cred-${String(id).padStart(3, '0')}`

export const CredentialsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canManageCred = hasPerm('cred:manage')

  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [loading, setLoading] = useState(false)
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [searchField, setSearchField] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<number[]>([])
  const [batchDeleting, setBatchDeleting] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm()
  const credType = Form.useWatch('cred_type', form) || 'ssh_password'

  const loadCreds = async () => {
    setLoading(true)
    try {
      const res = await api.get<CredentialItem[]>('/credentials')
      setCreds(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCreds()
  }, [])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return creds.filter((c) => {
      if (typeFilter !== 'all' && c.cred_type !== typeFilter) return false
      if (!kw) return true
      const code = formatCredCode(c.id)
      if (searchField === 'name') {
        return c.name.toLowerCase().includes(kw) || code.includes(kw)
      }
      if (searchField === 'username') {
        return c.username.toLowerCase().includes(kw)
      }
      return (
        code.includes(kw) ||
        c.name.toLowerCase().includes(kw) ||
        c.username.toLowerCase().includes(kw) ||
        (c.description || '').toLowerCase().includes(kw)
      )
    })
  }, [creds, typeFilter, searchField, keyword])

  const pagedCreds = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filtered.map((c) => c.id))
    setSelectedRowKeys((prev) => prev.filter((id) => validIds.has(id)))
  }, [filtered])

  const handleCreate = async (values: any) => {
    setSaving(true)
    try {
      await api.post('/credentials', values)
      message.success('凭据已保存')
      setDrawerOpen(false)
      form.resetFields()
      await loadCreds()
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (id: number) => {
    await api.delete(`/credentials/${id}`)
    message.success('凭据已删除')
    setSelectedRowKeys((prev) => prev.filter((k) => k !== id))
    await loadCreds()
  }

  const handleBatchDelete = async () => {
    if (selectedRowKeys.length === 0) return
    setBatchDeleting(true)
    let okCount = 0
    try {
      for (const id of selectedRowKeys) {
        await api.delete(`/credentials/${id}`)
        okCount += 1
      }
      message.success(`已批量删除 ${okCount} 套凭据`)
      setSelectedRowKeys([])
    } finally {
      setBatchDeleting(false)
      await loadCreds()
    }
  }

  const handleExport = () => {
    exportRowsToCsv(
      'openlb_ssh_credentials',
      ['凭据ID', '凭据名称', '认证类型', '登录用户', '加密算法', '创建人', '备注'],
      filtered.map((c) => [
        formatCredCode(c.id),
        c.name,
        c.cred_type === 'ssh_key' ? 'SSH 私钥' : 'SSH 密码',
        c.username,
        'AES-256-GCM',
        c.created_by,
        c.description || '-'
      ])
    )
  }

  const pageIds = pagedCreds.map((c) => c.id)
  const allPageChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminatePage =
    pageIds.some((id) => selectedRowKeys.includes(id)) && !allPageChecked

  return (
    <div>
      <XConsolePageHeader crumb="SSH 凭据" title="SSH 凭据" />

      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canManageCred && (
            <Button
              type="primary"
              onClick={() => {
                form.resetFields()
                form.setFieldsValue({ cred_type: 'ssh_password', username: 'root' })
                setDrawerOpen(true)
              }}
            >
              创建凭据
            </Button>
          )}

          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '凭据名称' },
              { value: 'username', label: '登录用户' }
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

          <Select
            value={typeFilter}
            onChange={(v) => {
              setTypeFilter(v)
              setPage(1)
            }}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '全部认证类型' },
              { value: 'ssh_password', label: 'SSH 密码' },
              { value: 'ssh_key', label: 'SSH 私钥' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadCreds}
          refreshing={loading}
          onExport={handleExport}
        />
      </div>

      <Table<CredentialItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        dataSource={pagedCreds}
        locale={{ emptyText: '暂无 SSH 凭据' }}
        rowSelection={
          canManageCred
            ? {
                selectedRowKeys,
                onChange: (keys) => setSelectedRowKeys(keys as number[])
              }
            : undefined
        }
        columns={[
          {
            title: '凭据ID/名称',
            width: 220,
            render: (_, r) => (
              <div>
                <div className="mono-num" style={{ color: 'var(--pc-brand)' }}>
                  {formatCredCode(r.id)}
                </div>
                <div className="xc-cell-sub">{r.name}</div>
              </div>
            )
          },
          {
            title: '认证类型',
            dataIndex: 'cred_type',
            width: 130,
            render: (v: string) => <span>{v === 'ssh_key' ? 'SSH 私钥' : 'SSH 密码'}</span>
          },
          {
            title: '登录用户名',
            dataIndex: 'username',
            width: 140,
            render: (v: string) => <span className="mono-num pc-text">{v}</span>
          },
          {
            title: '托管状态',
            width: 175,
            render: () => <XConsoleStatus kind="ok" text="已加密托管 (AES-256)" />
          },
          {
            title: '创建人',
            dataIndex: 'created_by',
            width: 120,
            render: (v: string) => <span className="mono-num pc-text-sec">{v || '-'}</span>
          },
          {
            title: '备注',
            dataIndex: 'description',
            ellipsis: true,
            render: (v: string) => <span className="pc-text-muted">{v || '-'}</span>
          },
          {
            title: '操作',
            width: 90,
            render: (_, r) =>
              canManageCred ? (
                <Popconfirm title="确认删除该凭据？" onConfirm={() => handleDelete(r.id)}>
                  <button type="button" className="xc-link">
                    删除
                  </button>
                </Popconfirm>
              ) : (
                <span className="pc-text-muted">-</span>
              )
          }
        ]}
      />

      <XConsoleFootbar
        total={filtered.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        selectable={canManageCred}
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
          canManageCred ? (
            <Popconfirm
              title={`确认批量删除选中的 ${selectedRowKeys.length} 套凭据？`}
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

      <Drawer
        title="创建 SSH 凭据"
        width={460}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            <Button type="primary" loading={saving} onClick={() => form.submit()}>
              保存
            </Button>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleCreate}>
          <Form.Item label="凭据名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="认证类型" name="cred_type" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'ssh_password', label: 'SSH 密码' },
                { value: 'ssh_key', label: 'SSH 私钥' }
              ]}
            />
          </Form.Item>
          <Form.Item label="登录用户名" name="username" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item
            label={credType === 'ssh_key' ? 'SSH 私钥内容' : 'SSH 密码'}
            name="secret"
            rules={[{ required: true }]}
          >
            {credType === 'ssh_key' ? (
              <Input.TextArea rows={6} className="mono-num" />
            ) : (
              <Input.Password />
            )}
          </Form.Item>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
