import React, { useEffect, useMemo, useState } from 'react'
import { KeyOutlined, PlusOutlined, SafetyOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import { InlineDotStatus, SoftTag, type SoftTone } from '../components/skyline/CloudBadges'
import { SkylineTableToolbar } from '../components/skyline/SkylineTableToolbar'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { NotifyChannelItem, PermissionGroup, RoleItem, User } from '../types'

function getRoleTone(code: string): SoftTone {
  if (code === 'super_admin') return 'blue'
  if (code === 'net_admin' || code === 'cert_sec') return 'purple'
  if (code === 'sre_ops' || code === 'traffic_duty') return 'green'
  return 'slate'
}

const CHANNEL_LABELS: Record<string, string> = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
  webhook: 'Webhook'
}

export const SystemPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { user: me, hasPerm, refreshMe } = useAuth()
  const { allClusters, groups } = useCluster()

  const canManageIAM = hasPerm('iam:manage')
  const canManageNotify = hasPerm('notify:manage')

  const [users, setUsers] = useState<User[]>([])
  const [roles, setRoles] = useState<RoleItem[]>([])
  const [permCatalog, setPermCatalog] = useState<PermissionGroup[]>([])
  const [channels, setChannels] = useState<NotifyChannelItem[]>([])
  const [loading, setLoading] = useState(false)

  const [userDrawerOpen, setUserDrawerOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)
  const [userForm] = Form.useForm()
  const [userSaving, setUserSaving] = useState(false)
  const watchRoleCode = Form.useWatch('role', userForm) || 'sre_ops'
  const watchScopeType = Form.useWatch('scope_type', userForm) || 'all'

  const [pwdUser, setPwdUser] = useState<User | null>(null)
  const [pwdForm] = Form.useForm()
  const [pwdSaving, setPwdSaving] = useState(false)

  const [selectedRoleId, setSelectedRoleId] = useState<number | null>(null)
  const [draftPerms, setDraftPerms] = useState<string[]>([])
  const [roleSaving, setRoleSaving] = useState(false)

  const [newRoleOpen, setNewRoleOpen] = useState(false)
  const [newRoleForm] = Form.useForm()
  const [newRoleSaving, setNewRoleSaving] = useState(false)

  const [chOpen, setChOpen] = useState(false)
  const [chForm] = Form.useForm()

  const loadAll = async () => {
    setLoading(true)
    try {
      const tasks: Promise<void>[] = []
      if (canManageIAM) {
        tasks.push(
          api.get<User[]>('/auth/users').then((r) => setUsers(r.data)),
          api.get<RoleItem[]>('/auth/roles').then((r) => {
            setRoles(r.data)
            setSelectedRoleId((prev) => {
              if (prev && r.data.some((x) => x.id === prev)) return prev
              return r.data[0]?.id ?? null
            })
          }),
          api.get<PermissionGroup[]>('/auth/permissions').then((r) => setPermCatalog(r.data))
        )
      }
      if (canManageNotify || canManageIAM) {
        tasks.push(
          api
            .get<NotifyChannelItem[]>('/governance/notifications')
            .then((r) => setChannels(r.data))
            .catch(() => {})
        )
      }
      await Promise.all(tasks)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
  }, [canManageIAM, canManageNotify])

  const selectedRole = useMemo(
    () => roles.find((r) => r.id === selectedRoleId) || null,
    [roles, selectedRoleId]
  )

  useEffect(() => {
    if (selectedRole) {
      setDraftPerms(selectedRole.permissions)
    }
  }, [selectedRole?.id, selectedRole?.permissions.join(',')])

  const clusterNameMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [String(c.id), c.name])),
    [allClusters]
  )

  const roleMap = useMemo(() => Object.fromEntries(roles.map((r) => [r.code, r])), [roles])

  const formatScopeText = (u: User): string => {
    if (u.role === 'super_admin' || u.scope_type === 'all') return '全部实例'
    if (u.scope_type === 'groups') {
      return u.scope_values.length > 0 ? `分组：${u.scope_values.join('、')}` : '-'
    }
    if (u.scope_type === 'instances') {
      if (u.scope_values.length === 0) return '-'
      const names = u.scope_values.map((id) => clusterNameMap[String(id)] || `实例#${id}`)
      return names.join('、')
    }
    return '全部实例'
  }

  const openCreateUser = () => {
    setEditingUser(null)
    userForm.resetFields()
    userForm.setFieldsValue({ role: 'sre_ops', scope_type: 'all', scope_values: [] })
    setUserDrawerOpen(true)
  }

  const openEditUser = (u: User) => {
    setEditingUser(u)
    userForm.resetFields()
    userForm.setFieldsValue({
      username: u.username,
      display_name: u.display_name,
      role: u.role,
      scope_type: u.role === 'super_admin' ? 'all' : u.scope_type || 'all',
      scope_values: u.scope_values || []
    })
    setUserDrawerOpen(true)
  }

  const handleSaveUser = async (values: any) => {
    setUserSaving(true)
    try {
      const payload: Record<string, any> = {
        display_name: values.display_name || '',
        role: values.role,
        scope_type: values.role === 'super_admin' ? 'all' : values.scope_type || 'all',
        scope_values:
          values.role === 'super_admin' || values.scope_type === 'all'
            ? []
            : (values.scope_values || []).map((v: any) => String(v))
      }
      if (editingUser) {
        await api.put(`/auth/users/${editingUser.id}`, payload)
        message.success('权限已更新')
      } else {
        await api.post('/auth/users', {
          username: values.username,
          password: values.password,
          ...payload
        })
        message.success('账号已创建')
      }
      setUserDrawerOpen(false)
      await loadAll()
      if (editingUser && me && editingUser.id === me.id) {
        await refreshMe()
      }
    } finally {
      setUserSaving(false)
    }
  }

  const handleResetPassword = async () => {
    if (!pwdUser) return
    const values = await pwdForm.validateFields()
    setPwdSaving(true)
    try {
      await api.put(`/auth/users/${pwdUser.id}`, { password: values.password })
      message.success('密码已重置')
      setPwdUser(null)
      pwdForm.resetFields()
    } finally {
      setPwdSaving(false)
    }
  }

  const handleDeleteUser = async (u: User) => {
    await api.delete(`/auth/users/${u.id}`)
    message.success('已删除')
    await loadAll()
  }

  const handleTogglePerm = (code: string, checked: boolean) => {
    setDraftPerms((prev) =>
      checked ? Array.from(new Set([...prev, code])) : prev.filter((p) => p !== code)
    )
  }

  const handleToggleGroupPerms = (codes: string[], checked: boolean) => {
    setDraftPerms((prev) => {
      const next = new Set(prev)
      codes.forEach((c) => {
        if (checked) next.add(c)
        else next.delete(c)
      })
      return Array.from(next)
    })
  }

  const handleSaveRolePerms = async () => {
    if (!selectedRole) return
    setRoleSaving(true)
    try {
      await api.put(`/auth/roles/${selectedRole.id}`, { permissions: draftPerms })
      message.success('权限已保存')
      await loadAll()
      await refreshMe()
    } finally {
      setRoleSaving(false)
    }
  }

  const handleCreateRole = async () => {
    const values = await newRoleForm.validateFields()
    setNewRoleSaving(true)
    try {
      const tpl = values.template_code ? roleMap[values.template_code] : null
      const res = await api.post<RoleItem>('/auth/roles', {
        name: values.name,
        description: values.description || '',
        permissions: tpl ? tpl.permissions : ['monitor:view', 'lb:view']
      })
      message.success('角色已创建')
      setNewRoleOpen(false)
      newRoleForm.resetFields()
      await loadAll()
      setSelectedRoleId(res.data.id)
    } finally {
      setNewRoleSaving(false)
    }
  }

  const handleDeleteRole = async (role: RoleItem) => {
    await api.delete(`/auth/roles/${role.id}`)
    message.success('角色已删除')
    await loadAll()
  }

  const onCreateChannel = async (values: any) => {
    await api.post('/governance/notifications', { ...values, enabled: true })
    message.success('渠道已添加')
    setChOpen(false)
    chForm.resetFields()
    await loadAll()
  }

  const tabItems = [
    ...(canManageIAM
      ? [
          {
            key: 'users',
            label: `平台账号 (${users.length})`,
            children: (
              <div
                className="overflow-hidden rounded-[10px] border"
                style={{ borderColor: 'var(--pc-border)' }}
              >
                <SkylineTableToolbar
                  leftActions={
                    <Button type="primary" icon={<PlusOutlined />} onClick={openCreateUser}>
                      新建账号
                    </Button>
                  }
                  onRefresh={loadAll}
                  refreshing={loading}
                />
                <Table<User>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={users}
                  columns={[
                    {
                      title: '账号',
                      dataIndex: 'username',
                      width: 140,
                      render: (v: string) => <span className="mono-num font-semibold pc-text">{v}</span>
                    },
                    { title: '姓名', dataIndex: 'display_name', width: 140 },
                    {
                      title: '角色',
                      width: 180,
                      render: (_, r) => (
                        <SoftTag tone={getRoleTone(r.role)}>{r.role_name || r.role}</SoftTag>
                      )
                    },
                    {
                      title: '实例范围',
                      ellipsis: true,
                      render: (_, r) => <span className="pc-text-sec">{formatScopeText(r)}</span>
                    },
                    {
                      title: '状态',
                      dataIndex: 'is_active',
                      width: 96,
                      render: (v: boolean) => (
                        <InlineDotStatus active={v} activeText="正常" inactiveText="禁用" />
                      )
                    },
                    {
                      title: '操作',
                      width: 230,
                      align: 'right',
                      render: (_, r) => (
                        <div className="whitespace-nowrap">
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={() => openEditUser(r)}
                          >
                            权限
                          </Button>
                          <span className="ali-sep">|</span>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={() => {
                              setPwdUser(r)
                              pwdForm.resetFields()
                            }}
                          >
                            重置密码
                          </Button>
                          {me?.id !== r.id && (
                            <>
                              <span className="ali-sep">|</span>
                              <Popconfirm
                                title={r.is_active ? '确认禁用？' : '确认启用？'}
                                onConfirm={async () => {
                                  await api.put(`/auth/users/${r.id}`, { is_active: !r.is_active })
                                  message.success(r.is_active ? '已禁用' : '已启用')
                                  await loadAll()
                                }}
                              >
                                <Button
                                  type="link"
                                  size="small"
                                  style={{ padding: 0, color: 'var(--pc-text-secondary)' }}
                                >
                                  {r.is_active ? '禁用' : '启用'}
                                </Button>
                              </Popconfirm>
                              <span className="ali-sep">|</span>
                              <Popconfirm title="确认删除？" onConfirm={() => handleDeleteUser(r)}>
                                <Button type="link" size="small" danger style={{ padding: 0 }}>
                                  删除
                                </Button>
                              </Popconfirm>
                            </>
                          )}
                        </div>
                      )
                    }
                  ]}
                />
              </div>
            )
          },
          {
            key: 'roles',
            label: `角色权限 (${roles.length})`,
            children: (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                <div
                  className="overflow-hidden rounded-[10px] border lg:col-span-4"
                  style={{ borderColor: 'var(--pc-border)' }}
                >
                  <div
                    className="flex items-center justify-between px-4 py-3"
                    style={{
                      background: 'var(--pc-surface-subtle)',
                      borderBottom: '1px solid var(--pc-border)'
                    }}
                  >
                    <span className="text-[13px] font-semibold pc-text">
                      角色列表 ({roles.length})
                    </span>
                    <Button
                      type="primary"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        newRoleForm.resetFields()
                        setNewRoleOpen(true)
                      }}
                    >
                      新建角色
                    </Button>
                  </div>
                  <div>
                    {roles.map((r) => {
                      const active = r.id === selectedRoleId
                      return (
                        <div
                          key={r.id}
                          onClick={() => setSelectedRoleId(r.id)}
                          className="cursor-pointer px-4 py-3 transition-colors"
                          style={{
                            borderBottom: '1px solid var(--pc-border-subtle)',
                            borderLeft: active
                              ? '3px solid var(--pc-brand)'
                              : '3px solid transparent',
                            background: active ? 'var(--pc-brand-soft)' : 'transparent'
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13.5px] font-semibold pc-text">{r.name}</span>
                            <SoftTag tone={r.is_builtin ? 'slate' : 'blue'}>
                              {r.is_builtin ? '内置' : '自定义'}
                            </SoftTag>
                          </div>
                          <div className="mono-num mt-1.5 flex items-center justify-between text-[11.5px] pc-text-muted">
                            <span>{r.permissions.length} 项权限</span>
                            <span>{r.user_count} 账号</span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div
                  className="overflow-hidden rounded-[10px] border lg:col-span-8"
                  style={{ borderColor: 'var(--pc-border)' }}
                >
                  {!selectedRole ? (
                    <div className="py-16">
                      <Empty description="请选择角色" />
                    </div>
                  ) : (
                    <>
                      <div
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                        style={{
                          background: 'var(--pc-surface-subtle)',
                          borderBottom: '1px solid var(--pc-border)'
                        }}
                      >
                        <div className="flex items-center gap-2">
                          <SafetyOutlined className="pc-text-brand" />
                          <span className="text-[14px] font-semibold pc-text">
                            {selectedRole.name}
                          </span>
                          <SoftTag tone="blue" className="mono-num">
                            {draftPerms.length} / 18
                          </SoftTag>
                        </div>

                        <Space size={8}>
                          {!selectedRole.is_builtin && (
                            <Popconfirm
                              title="确认删除该角色？"
                              onConfirm={() => handleDeleteRole(selectedRole)}
                            >
                              <Button danger size="small">
                                删除
                              </Button>
                            </Popconfirm>
                          )}
                          <Button
                            type="primary"
                            size="small"
                            disabled={selectedRole.code === 'super_admin'}
                            loading={roleSaving}
                            onClick={handleSaveRolePerms}
                          >
                            {selectedRole.code === 'super_admin' ? '全权锁定' : '保存权限'}
                          </Button>
                        </Space>
                      </div>

                      <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2">
                        {permCatalog.map((grp) => {
                          const groupCodes = grp.items.map((it) => it.code)
                          const checkedCount = groupCodes.filter((c) =>
                            draftPerms.includes(c)
                          ).length
                          const allChecked = checkedCount === groupCodes.length
                          const indeterminate = checkedCount > 0 && !allChecked
                          const locked = selectedRole.code === 'super_admin'
                          return (
                            <div
                              key={grp.group}
                              className="overflow-hidden rounded-[10px] border"
                              style={{ borderColor: 'var(--pc-border)' }}
                            >
                              <div
                                className="flex items-center justify-between px-3.5 py-2.5"
                                style={{
                                  background: 'var(--pc-surface-subtle)',
                                  borderBottom: '1px solid var(--pc-border-subtle)'
                                }}
                              >
                                <Checkbox
                                  checked={allChecked}
                                  indeterminate={indeterminate}
                                  disabled={locked}
                                  onChange={(e) =>
                                    handleToggleGroupPerms(groupCodes, e.target.checked)
                                  }
                                >
                                  <span className="text-[12.5px] font-semibold pc-text">
                                    {grp.group}
                                  </span>
                                </Checkbox>
                                <span className="mono-num text-[11.5px] pc-text-muted">
                                  {checkedCount}/{groupCodes.length}
                                </span>
                              </div>
                              <div className="space-y-2 p-3.5">
                                {grp.items.map((item) => (
                                  <div key={item.code}>
                                    <Checkbox
                                      checked={draftPerms.includes(item.code)}
                                      disabled={locked}
                                      onChange={(e) =>
                                        handleTogglePerm(item.code, e.target.checked)
                                      }
                                    >
                                      <span className="text-[12.5px] pc-text-sec">
                                        {item.label}
                                      </span>
                                    </Checkbox>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )
          }
        ]
      : []),
    ...(canManageNotify
      ? [
          {
            key: 'notify',
            label: `告警通知 (${channels.length})`,
            children: (
              <div
                className="overflow-hidden rounded-[10px] border"
                style={{ borderColor: 'var(--pc-border)' }}
              >
                <SkylineTableToolbar
                  leftActions={
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        chForm.resetFields()
                        chForm.setFieldsValue({ channel_type: 'wecom' })
                        setChOpen(true)
                      }}
                    >
                      新建渠道
                    </Button>
                  }
                  onRefresh={loadAll}
                  refreshing={loading}
                />
                <Table<NotifyChannelItem>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={channels}
                  columns={[
                    {
                      title: '渠道名称',
                      dataIndex: 'name',
                      render: (v: string) => <span className="font-semibold pc-text">{v}</span>
                    },
                    {
                      title: '类型',
                      dataIndex: 'channel_type',
                      width: 130,
                      render: (v: string) => (
                        <SoftTag tone="blue">{CHANNEL_LABELS[v] || v}</SoftTag>
                      )
                    },
                    {
                      title: 'Webhook',
                      dataIndex: 'masked_url',
                      render: (v: string) => <span className="mono-num pc-text-sec">{v}</span>
                    },
                    {
                      title: '状态',
                      width: 100,
                      render: (_, r) => <InlineDotStatus active={r.enabled} />
                    },
                    {
                      title: '操作',
                      width: 140,
                      align: 'right',
                      render: (_, r) => (
                        <Space size={12}>
                          <Button
                            type="link"
                            size="small"
                            style={{ padding: 0 }}
                            onClick={async () => {
                              await api.post(`/governance/notifications/${r.id}/test`)
                              message.success('测试已发送')
                            }}
                          >
                            测试
                          </Button>
                          <Popconfirm
                            title="确认删除？"
                            onConfirm={async () => {
                              await api.delete(`/governance/notifications/${r.id}`)
                              message.success('已删除')
                              await loadAll()
                            }}
                          >
                            <Button type="link" size="small" danger style={{ padding: 0 }}>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      )
                    }
                  ]}
                />
              </div>
            )
          }
        ]
      : [])
  ]

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="pc-page-title">账号与权限</h1>
      </div>

      <div className="sky-panel">
        <Tabs className="skyline-detail-tabs" items={tabItems} />
      </div>

      {/* User Drawer */}
      <Drawer
        title={editingUser ? `编辑权限：${editingUser.username}` : '新建账号'}
        width={460}
        open={userDrawerOpen}
        onClose={() => setUserDrawerOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setUserDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={userSaving} onClick={() => userForm.submit()}>
              {editingUser ? '保存' : '创建'}
            </Button>
          </Space>
        }
      >
        <Form form={userForm} layout="vertical" onFinish={handleSaveUser}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="登录账号"
              name="username"
              rules={[{ required: true, message: '请填写账号' }]}
            >
              <Input className="mono-num" disabled={editingUser !== null} />
            </Form.Item>
            <Form.Item label="显示姓名" name="display_name">
              <Input />
            </Form.Item>
          </div>

          {!editingUser && (
            <Form.Item
              label="初始密码"
              name="password"
              rules={[
                { required: true, message: '请设置密码' },
                { min: 6, message: '不少于 6 位' }
              ]}
            >
              <Input.Password />
            </Form.Item>
          )}

          <Form.Item label="运维角色" name="role" rules={[{ required: true }]}>
            <Select options={roles.map((r) => ({ value: r.code, label: r.name }))} />
          </Form.Item>

          {watchRoleCode !== 'super_admin' && (
            <div
              className="rounded-[10px] border p-3.5"
              style={{
                borderColor: 'var(--pc-border)',
                background: 'var(--pc-surface-subtle)'
              }}
            >
              <Form.Item label="管辖实例范围" name="scope_type" style={{ marginBottom: 12 }}>
                <Radio.Group
                  optionType="button"
                  buttonStyle="solid"
                  size="small"
                  onChange={() => userForm.setFieldValue('scope_values', [])}
                  options={[
                    { value: 'all', label: '全部实例' },
                    { value: 'groups', label: '按分组' },
                    { value: 'instances', label: '按实例' }
                  ]}
                />
              </Form.Item>

              {watchScopeType === 'groups' && (
                <Form.Item label="允许分组" name="scope_values" style={{ marginBottom: 0 }}>
                  {groups.length > 0 ? (
                    <Checkbox.Group
                      className="grid grid-cols-2 gap-2"
                      options={groups.map((g) => ({ label: g, value: g }))}
                    />
                  ) : (
                    <div className="text-[12px] pc-text-muted">暂无分组</div>
                  )}
                </Form.Item>
              )}

              {watchScopeType === 'instances' && (
                <Form.Item label="允许实例" name="scope_values" style={{ marginBottom: 0 }}>
                  {allClusters.length > 0 ? (
                    <Checkbox.Group
                      className="flex flex-col gap-2"
                      options={allClusters.map((c) => ({
                        value: String(c.id),
                        label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}${
                          c.vip_address ? ` · ${c.vip_address}` : ''
                        })`
                      }))}
                    />
                  ) : (
                    <div className="text-[12px] pc-text-muted">暂无实例</div>
                  )}
                </Form.Item>
              )}
            </div>
          )}
        </Form>
      </Drawer>

      {/* Reset Password Modal */}
      <Modal
        title={
          <Space size={6}>
            <KeyOutlined className="pc-text-brand" />
            <span>重置密码：{pwdUser?.username}</span>
          </Space>
        }
        width={380}
        open={pwdUser !== null}
        onCancel={() => setPwdUser(null)}
        onOk={handleResetPassword}
        confirmLoading={pwdSaving}
        okText="重置"
        cancelText="取消"
      >
        <Form form={pwdForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item
            label="新密码"
            name="password"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '不少于 6 位' }
            ]}
          >
            <Input.Password />
          </Form.Item>
        </Form>
      </Modal>

      {/* Create Custom Role Modal */}
      <Modal
        title="新建角色"
        width={440}
        open={newRoleOpen}
        onCancel={() => setNewRoleOpen(false)}
        onOk={handleCreateRole}
        confirmLoading={newRoleSaving}
        okText="创建"
        cancelText="取消"
      >
        <Form form={newRoleForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item label="角色名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="备注" name="description">
            <Input />
          </Form.Item>
          <Form.Item label="权限模板" name="template_code">
            <Select allowClear options={roles.map((r) => ({ value: r.code, label: r.name }))} />
          </Form.Item>
        </Form>
      </Modal>

      {/* Notify Channel Drawer */}
      <Drawer
        title="新建通知渠道"
        width={420}
        open={chOpen}
        onClose={() => setChOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setChOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => chForm.submit()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={chForm} layout="vertical" onFinish={onCreateChannel}>
          <Form.Item label="渠道名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="类型" name="channel_type" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'wecom', label: '企业微信' },
                { value: 'dingtalk', label: '钉钉' },
                { value: 'feishu', label: '飞书' },
                { value: 'webhook', label: 'Webhook' }
              ]}
            />
          </Form.Item>
          <Form.Item label="Webhook URL" name="webhook_url" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
