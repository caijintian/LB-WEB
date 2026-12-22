import React, { useEffect, useMemo, useState } from 'react'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Drawer, Form, Input, Popconfirm, Select, Space, Table } from 'antd'
import { api } from '../api/client'
import { InlineDotStatus, SoftTag } from '../components/skyline/CloudBadges'
import { useAuth } from '../context/AuthContext'
import type { CredentialItem } from '../types'

export const CredentialsPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canManageCred = hasPerm('cred:manage')
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [loading, setLoading] = useState(false)
  const [typeTab, setTypeTab] = useState<'all' | 'ssh_password' | 'ssh_key'>('all')
  const [keyword, setKeyword] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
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

  const stats = useMemo(() => {
    const pwdCount = creds.filter((c) => c.cred_type === 'ssh_password').length
    const keyCount = creds.filter((c) => c.cred_type === 'ssh_key').length
    return { total: creds.length, pwdCount, keyCount }
  }, [creds])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return creds.filter((c) => {
      if (typeTab !== 'all' && c.cred_type !== typeTab) return false
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        c.username.toLowerCase().includes(kw) ||
        (c.description || '').toLowerCase().includes(kw)
      )
    })
  }, [creds, typeTab, keyword])

  const handleCreate = async (values: any) => {
    await api.post('/credentials', values)
    message.success('凭据已保存')
    setDrawerOpen(false)
    form.resetFields()
    await loadCreds()
  }

  const handleDelete = async (id: number) => {
    await api.delete(`/credentials/${id}`)
    message.success('已删除')
    await loadCreds()
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="pc-page-title">SSH 凭据库</h1>
          <span className="text-[12.5px] pc-text-muted">
            共 <strong className="mono-num pc-text">{stats.total}</strong> 套 · 密码{' '}
            <strong className="mono-num pc-text">{stats.pwdCount}</strong> · 私钥{' '}
            <strong className="mono-num pc-text">{stats.keyCount}</strong> ·{' '}
            <span className="mono-num">AES-256-GCM</span>
          </span>
        </div>
        {canManageCred && (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              form.resetFields()
              form.setFieldsValue({ cred_type: 'ssh_password', username: 'root' })
              setDrawerOpen(true)
            }}
          >
            新建凭据
          </Button>
        )}
      </div>

      <div className="sky-panel overflow-hidden">
        <div className="pc-toolbar-bar">
          <div className="alb-seg-group">
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'all' ? 'active' : ''}`}
              onClick={() => setTypeTab('all')}
            >
              全部 ({stats.total})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'ssh_password' ? 'active' : ''}`}
              onClick={() => setTypeTab('ssh_password')}
            >
              密码 ({stats.pwdCount})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${typeTab === 'ssh_key' ? 'active' : ''}`}
              onClick={() => setTypeTab('ssh_key')}
            >
              私钥 ({stats.keyCount})
            </button>
          </div>

          <div className="flex items-center gap-2">
            <Input
              size="middle"
              style={{ width: 200 }}
              prefix={<SearchOutlined className="pc-text-muted" />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              allowClear
            />
            <Button
              size="middle"
              icon={<ReloadOutlined spin={loading} />}
              onClick={loadCreds}
              title="刷新"
            />
          </div>
        </div>

        <Table<CredentialItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '凭据名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-semibold pc-text">{v}</span>
            },
            {
              title: '认证类型',
              dataIndex: 'cred_type',
              width: 130,
              render: (v: string) => (
                <SoftTag tone={v === 'ssh_key' ? 'purple' : 'blue'}>
                  {v === 'ssh_key' ? 'SSH 私钥' : 'SSH 密码'}
                </SoftTag>
              )
            },
            {
              title: '用户名',
              dataIndex: 'username',
              width: 140,
              render: (v: string) => <span className="mono-num pc-text">{v}</span>
            },
            {
              title: '状态',
              width: 140,
              render: () => <InlineDotStatus active={true} activeText="AES-256 加密" />
            },
            {
              title: '备注',
              dataIndex: 'description',
              ellipsis: true,
              render: (v: string) => <span className="pc-text-muted">{v || '-'}</span>
            },
            {
              title: '创建人',
              dataIndex: 'created_by',
              width: 110,
              render: (v: string) => <span className="mono-num pc-text-sec">{v}</span>
            },
            {
              title: '操作',
              width: 90,
              align: 'right',
              render: (_, r) =>
                canManageCred && (
                  <Popconfirm title="确认删除？" onConfirm={() => handleDelete(r.id)}>
                    <Button type="link" size="small" danger style={{ padding: 0 }}>
                      删除
                    </Button>
                  </Popconfirm>
                )
            }
          ]}
        />
      </div>

      <Drawer
        title="新建 SSH 凭据"
        width={440}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => form.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleCreate}>
          <Form.Item label="凭据名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="类型" name="cred_type" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'ssh_password', label: 'SSH 密码' },
                { value: 'ssh_key', label: 'SSH 私钥' }
              ]}
            />
          </Form.Item>
          <Form.Item label="用户名" name="username" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item
            label={credType === 'ssh_key' ? '私钥' : '密码'}
            name="secret"
            rules={[{ required: true }]}
          >
            {credType === 'ssh_key' ? (
              <Input.TextArea rows={6} className="mono-num" />
            ) : (
              <Input.Password />
            )}
          </Form.Item>
          <Form.Item label="备注" name="description">
            <Input />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
