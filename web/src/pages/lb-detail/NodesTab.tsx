import React, { useEffect, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Collapse,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Table
} from 'antd'
import { api } from '../../api/client'
import { SkylineCodeDiff } from '../../components/skyline/SkylineCodeDiff'
import {
  XConsoleStatus,
  XConsoleUtilityButtons
} from '../../components/xconsole/XConsoleWidgets'
import type { CredentialItem, LBClusterItem, LBNodeItem } from '../../types'

interface NodesTabProps {
  cluster: LBClusterItem
  canManageNode: boolean
  onChanged: () => Promise<void>
  onProbe: () => Promise<void>
  probing: boolean
}

const ROLE_LABELS: Record<string, string> = {
  master: '主节点',
  backup: '备节点',
  standalone: '独立节点'
}

export const NodesTab: React.FC<NodesTabProps> = ({
  cluster,
  canManageNode,
  onChanged,
  onProbe,
  probing
}) => {
  const { message } = AntdApp.useApp()
  const [creds, setCreds] = useState<CredentialItem[]>([])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editingNode, setEditingNode] = useState<LBNodeItem | null>(null)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm()
  const authMethod = Form.useWatch('auth_method', form) || 'password'

  const [logNode, setLogNode] = useState<LBNodeItem | null>(null)
  const [logType, setLogType] = useState<'access' | 'error'>('access')
  const [logFilter, setLogFilter] = useState('')
  const [logText, setLogText] = useState('')
  const [logLoading, setLogLoading] = useState(false)

  useEffect(() => {
    if (!canManageNode) return
    api
      .get<CredentialItem[]>('/credentials')
      .then((r) => setCreds(r.data))
      .catch(() => {})
  }, [canManageNode])

  const openAddDrawer = () => {
    setEditingNode(null)
    form.resetFields()
    const hasExisting = cluster.nodes.length > 0
    form.setFieldsValue({
      ssh_port: 22,
      ssh_user: 'root',
      role: cluster.keepalived_enabled ? (hasExisting ? 'backup' : 'master') : 'standalone',
      vrrp_priority: hasExisting ? 90 : 110,
      auth_method: creds.length > 0 ? 'credential' : 'password',
      credential_id: creds[0]?.id,
      config_path:
        cluster.engine === 'haproxy'
          ? '/etc/haproxy/haproxy.cfg'
          : '/etc/nginx/conf.d/openlb_routes.conf',
      admin_socket: '/run/haproxy/admin.sock',
      stub_status_url: 'http://127.0.0.1/nginx_status'
    })
    setDrawerOpen(true)
  }

  const openEditDrawer = (node: LBNodeItem) => {
    setEditingNode(node)
    form.resetFields()
    form.setFieldsValue({
      name: node.name,
      address: node.address,
      ssh_port: node.ssh_port,
      ssh_user: node.ssh_user,
      role: node.role || 'standalone',
      vrrp_priority: node.vrrp_priority || 100,
      auth_method: node.auth_method,
      credential_id: node.credential_id ?? undefined,
      config_path: node.config_path,
      admin_socket: node.admin_socket,
      stub_status_url: node.stub_status_url
    })
    setDrawerOpen(true)
  }

  const handleSaveNode = async (values: any) => {
    setSaving(true)
    try {
      const payload = { ...values }
      if (payload.auth_method !== 'credential') {
        payload.credential_id = null
      }
      if (editingNode) {
        if (!payload.password) delete payload.password
        if (!payload.private_key) delete payload.private_key
        await api.put(`/clusters/nodes/${editingNode.id}`, payload)
        message.success('节点配置已更新')
      } else {
        await api.post('/clusters/nodes', { ...payload, cluster_id: cluster.id })
        message.success('节点已接入')
      }
      setDrawerOpen(false)
      setEditingNode(null)
      form.resetFields()
      await onChanged()
    } finally {
      setSaving(false)
    }
  }

  const handleRemoveNode = async (nodeId: number) => {
    await api.delete(`/clusters/nodes/${nodeId}`)
    message.success('节点已移除')
    await onChanged()
  }

  const fetchLogs = async (node: LBNodeItem, t: 'access' | 'error', filter: string) => {
    setLogLoading(true)
    try {
      const res = await api.get<{ ok: boolean; content: string }>(
        `/clusters/nodes/${node.id}/logs`,
        {
          params: { log_type: t, status_filter: filter, lines: 150 }
        }
      )
      setLogText(res.data.content)
    } finally {
      setLogLoading(false)
    }
  }

  return (
    <div>
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canManageNode && (
            <>
              <Button type="primary" onClick={openAddDrawer}>
                接入节点
              </Button>
              <Button loading={probing} onClick={onProbe}>
                节点巡检
              </Button>
            </>
          )}
        </div>
        <XConsoleUtilityButtons onRefresh={onChanged} />
      </div>

      <Table<LBNodeItem>
        rowKey="id"
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={cluster.nodes}
        columns={[
          {
            title: '节点名称',
            dataIndex: 'name',
            render: (v: string, r) => {
              const vips =
                r.vip_holder && cluster.vip_addresses && cluster.vip_addresses.length > 0
                  ? cluster.vip_addresses.map((va) => va.split('/')[0])
                  : r.vip_holder && cluster.vip_address
                    ? [cluster.vip_address]
                    : []
              return (
                <div>
                  <div>{v}</div>
                  {vips.length > 0 && (
                    <div className="xc-cell-muted mono-num">当前挂载 VIP: {vips.join(', ')}</div>
                  )}
                </div>
              )
            }
          },
          {
            title: 'SSH 主机地址',
            render: (_, r) => (
              <span className="mono-num">
                {r.ssh_user}@{r.address}:{r.ssh_port}
              </span>
            )
          },
          {
            title: '高可用角色',
            render: (_, r) => {
              if (cluster.keepalived_enabled && cluster.vip_address) {
                if (r.vip_holder) {
                  return <span>{cluster.vip_failover_active ? '备机接管中' : '主节点 (MASTER)'}</span>
                }
                if (r.role === 'master') return <span>主节点 (未挂载 VIP)</span>
                return <span>备节点 (BACKUP)</span>
              }
              return <span>{ROLE_LABELS[r.role] || '独立节点'}</span>
            }
          },
          {
            title: '连接状态',
            render: (_, r) => (
              <div>
                <XConsoleStatus
                  kind={r.status === 'online' ? 'ok' : r.status === 'degraded' ? 'warn' : 'err'}
                  text={r.status === 'online' ? '在线' : r.status === 'degraded' ? '异常' : '离线'}
                />
                {r.status !== 'online' && r.last_error && (
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--pc-danger)' }}>
                    {r.last_error}
                  </div>
                )}
              </div>
            )
          },
          {
            title: '引擎版本',
            dataIndex: 'engine_version',
            render: (v: string) => <span className="mono-num">{v || '-'}</span>
          },
          {
            title: '配置文件路径',
            dataIndex: 'config_path',
            render: (v: string) => <span className="mono-num">{v || '-'}</span>
          },
          {
            title: '活跃连接',
            dataIndex: 'active_conns',
            render: (v: number) => <span className="mono-num">{v}</span>
          },
          {
            title: '操作',
            render: (_, r) => (
              <div className="xc-actions">
                {canManageNode && (
                  <>
                    <button type="button" className="xc-link" onClick={() => openEditDrawer(r)}>
                      编辑认证
                    </button>
                    <i className="xc-sep">|</i>
                  </>
                )}
                <button
                  type="button"
                  className="xc-link"
                  onClick={() => {
                    setLogNode(r)
                    setLogType('access')
                    setLogFilter('')
                    fetchLogs(r, 'access', '')
                  }}
                >
                  查看日志
                </button>
                {canManageNode && (
                  <>
                    <i className="xc-sep">|</i>
                    <Popconfirm title="确认移除该节点？" onConfirm={() => handleRemoveNode(r.id)}>
                      <button type="button" className="xc-link">
                        移除
                      </button>
                    </Popconfirm>
                  </>
                )}
              </div>
            )
          }
        ]}
      />

      <Drawer
        title={editingNode ? `编辑节点：${editingNode.name}` : `接入节点：${cluster.name}`}
        width={500}
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false)
          setEditingNode(null)
        }}
        footer={
          <>
            <Button type="primary" loading={saving} onClick={() => form.submit()}>
              {editingNode ? '保存' : '接入节点'}
            </Button>
            <Button
              onClick={() => {
                setDrawerOpen(false)
                setEditingNode(null)
              }}
            >
              取消
            </Button>
          </>
        }
      >
        <Form form={form} layout="vertical" onFinish={handleSaveNode}>
          <Form.Item label="节点名称" name="name" rules={[{ required: true, message: '请输入节点名称' }]}>
            <Input />
          </Form.Item>
          <div className="grid grid-cols-3 gap-x-3">
            <Form.Item
              label="IP 地址"
              name="address"
              className="col-span-2"
              rules={[
                { required: true, message: '请输入节点 IP 地址' },
                {
                  validator: async (_, val) => {
                    const clean = String(val || '').trim()
                    if (!clean) return
                    const dup = cluster.nodes.find(
                      (n) => n.id !== editingNode?.id && n.address.trim() === clean
                    )
                    if (dup) throw new Error(`该实例已接入相同 IP 节点「${dup.name}」`)
                  }
                }
              ]}
            >
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="SSH 端口" name="ssh_port" rules={[{ required: true }]}>
              <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="高可用角色" name="role" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'master', label: '主节点 (MASTER)' },
                  { value: 'backup', label: '备节点 (BACKUP)' },
                  { value: 'standalone', label: '独立节点' }
                ]}
              />
            </Form.Item>
            <Form.Item label="VRRP 优先级 (1–254)" name="vrrp_priority">
              <InputNumber min={1} max={254} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item label="SSH 用户" name="ssh_user" rules={[{ required: true }]}>
              <Input className="mono-num" />
            </Form.Item>
            <Form.Item label="认证方式" name="auth_method" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'credential', label: '引用 SSH 凭据' },
                  { value: 'password', label: '密码直连' },
                  { value: 'key', label: '私钥直连' }
                ]}
              />
            </Form.Item>
          </div>

          {authMethod === 'credential' && (
            <Form.Item label="SSH 凭据" name="credential_id" rules={[{ required: true }]}>
              <Select
                options={creds.map((c) => ({
                  value: c.id,
                  label: `${c.name} (${c.username})`
                }))}
              />
            </Form.Item>
          )}
          {authMethod === 'password' && (
            <Form.Item label="SSH 密码" name="password" rules={editingNode ? [] : [{ required: true }]}>
              <Input.Password />
            </Form.Item>
          )}
          {authMethod === 'key' && (
            <Form.Item label="SSH 私钥 (PEM)" name="private_key" rules={editingNode ? [] : [{ required: true }]}>
              <Input.TextArea rows={5} className="mono-num" />
            </Form.Item>
          )}

          <Collapse
            ghost
            size="small"
            items={[
              {
                key: 'engine-paths',
                label: '高级引擎路径配置',
                children: (
                  <div>
                    <Form.Item label="主配置文件路径" name="config_path">
                      <Input className="mono-num" />
                    </Form.Item>
                    {cluster.engine === 'haproxy' ? (
                      <Form.Item label="HAProxy Admin Socket 路径" name="admin_socket">
                        <Input className="mono-num" />
                      </Form.Item>
                    ) : (
                      <Form.Item label="Nginx Status / VTS 指标地址" name="stub_status_url">
                        <Input className="mono-num" />
                      </Form.Item>
                    )}
                  </div>
                )
              }
            ]}
          />
        </Form>
      </Drawer>

      <Drawer
        title={logNode ? `实时日志：${logNode.name} (${logNode.address})` : '实时日志'}
        width={760}
        open={logNode !== null}
        onClose={() => setLogNode(null)}
        footer={<Button onClick={() => setLogNode(null)}>关闭</Button>}
      >
        {logNode && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Space size={8}>
                <Select
                  value={logType}
                  style={{ width: 132 }}
                  onChange={(v) => {
                    setLogType(v)
                    fetchLogs(logNode, v, logFilter)
                  }}
                  options={[
                    { value: 'access', label: '访问日志' },
                    { value: 'error', label: '错误日志' }
                  ]}
                />
                <Input
                  value={logFilter}
                  onChange={(e) => setLogFilter(e.target.value)}
                  style={{ width: 180 }}
                  allowClear
                />
                <Button loading={logLoading} onClick={() => fetchLogs(logNode, logType, logFilter)}>
                  查询日志
                </Button>
              </Space>
            </div>
            <SkylineCodeDiff
              title={`${logNode.address} · ${logType.toUpperCase()}`}
              content={logText || '暂无输出'}
              maxHeight={560}
            />
          </div>
        )}
      </Drawer>
    </div>
  )
}
