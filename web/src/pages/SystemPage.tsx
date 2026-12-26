import React, { useEffect, useMemo, useState } from 'react'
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
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { NotifyChannelItem, PermissionGroup, RoleItem, User } from '../types'

const CHANNEL_LABELS: Record<string, string> = {
  wecom: '企业微信',
  dingtalk: '钉钉',
  feishu: '飞书',
  webhook: '自定义 Webhook'
}

export const SystemPage: React.FC = () => {
  const { message, modal } = AntdApp.useApp()
  const { user: me, hasPerm, refreshMe } = useAuth()
  const { allClusters, groups } = useCluster()

  const canManageIAM = hasPerm('iam:manage')
  const canManageNotify = hasPerm('notify:manage')

  const [users, setUsers] = useState<User[]>([])
  const [roles, setRoles] = useState<RoleItem[]>([])
  const [permCatalog, setPermCatalog] = useState<PermissionGroup[]>([])
  const [channels, setChannels] = useState<NotifyChannelItem[]>([])
  const [loading, setLoading] = useState(false)

  // Users filter & pagination
  const [userKeyword, setUserKeyword] = useState('')
  const [roleFilter, setRoleFilter] = useState<string>('all')
  const [userPage, setUserPage] = useState(1)
  const [userPageSize, setUserPageSize] = useState(20)

  // Channels filter & pagination
  const [chKeyword, setChKeyword] = useState('')
  const [chPage, setChPage] = useState(1)
  const [chPageSize, setChPageSize] = useState(20)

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
  const [draftRoleDesc, setDraftRoleDesc] = useState<string>('')
  const [roleSaving, setRoleSaving] = useState(false)

  const [newRoleOpen, setNewRoleOpen] = useState(false)
  const [newRoleForm] = Form.useForm()
  const [newRoleSaving, setNewRoleSaving] = useState(false)

  const [chOpen, setChOpen] = useState(false)
  const [editingChannel, setEditingChannel] = useState<NotifyChannelItem | null>(null)
  const [chSaving, setChSaving] = useState(false)
  const [testingChId, setTestingChId] = useState<number | null>(null)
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
      setDraftRoleDesc(selectedRole.description || '')
    }
  }, [selectedRole?.id, selectedRole?.permissions.join(','), selectedRole?.description])

  const hasUnsavedRoleDraft = useMemo(() => {
    if (!selectedRole || selectedRole.code === 'super_admin') return false
    const a = [...selectedRole.permissions].sort().join(',')
    const b = [...draftPerms].sort().join(',')
    return a !== b || (selectedRole.description || '') !== draftRoleDesc
  }, [selectedRole, draftPerms, draftRoleDesc])

  const handleSelectRole = (nextId: number) => {
    if (nextId === selectedRoleId) return
    if (hasUnsavedRoleDraft) {
      modal.confirm({
        title: '角色权限存在未保存修改',
        content: '切换其他角色将放弃当前勾选的权限修改，确认继续切换？',
        okText: '放弃并切换',
        cancelText: '留下继续编辑',
        onOk: () => setSelectedRoleId(nextId)
      })
      return
    }
    setSelectedRoleId(nextId)
  }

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

  const filteredUsers = useMemo(() => {
    const kw = userKeyword.trim().toLowerCase()
    return users.filter((u) => {
      if (roleFilter !== 'all' && u.role !== roleFilter) return false
      if (!kw) return true
      return (
        u.username.toLowerCase().includes(kw) ||
        (u.display_name || '').toLowerCase().includes(kw) ||
        (u.role_name || u.role).toLowerCase().includes(kw)
      )
    })
  }, [users, roleFilter, userKeyword])

  const pagedUsers = useMemo(() => {
    const safePage = Math.min(userPage, Math.max(1, Math.ceil(filteredUsers.length / userPageSize)))
    const start = (safePage - 1) * userPageSize
    return filteredUsers.slice(start, start + userPageSize)
  }, [filteredUsers, userPage, userPageSize])

  const filteredChannels = useMemo(() => {
    const kw = chKeyword.trim().toLowerCase()
    if (!kw) return channels
    return channels.filter(
      (c) =>
        c.name.toLowerCase().includes(kw) ||
        c.channel_type.toLowerCase().includes(kw) ||
        (c.masked_url || '').toLowerCase().includes(kw)
    )
  }, [channels, chKeyword])

  const pagedChannels = useMemo(() => {
    const safePage = Math.min(chPage, Math.max(1, Math.ceil(filteredChannels.length / chPageSize)))
    const start = (safePage - 1) * chPageSize
    return filteredChannels.slice(start, start + chPageSize)
  }, [filteredChannels, chPage, chPageSize])

  const openCreateUser = () => {
    setEditingUser(null)
    userForm.resetFields()
    const defaultRole =
      roles.find((r) => r.code === 'sre_ops')?.code ||
      roles.find((r) => r.code !== 'super_admin')?.code ||
      roles[0]?.code ||
      'auditor'
    userForm.setFieldsValue({ role: defaultRole, scope_type: 'all', scope_values: [] })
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
    message.success('账号已删除')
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
      await api.put(`/auth/roles/${selectedRole.id}`, {
        description: draftRoleDesc,
        permissions: draftPerms
      })
      message.success('权限策略已保存')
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

  const handleSaveChannel = async (values: any) => {
    setChSaving(true)
    try {
      const payload: Record<string, any> = {
        name: values.name,
        channel_type: values.channel_type,
        on_drift: Boolean(values.on_drift),
        on_failover: Boolean(values.on_failover),
        on_publish_fail: Boolean(values.on_publish_fail)
      }
      if (values.webhook_url && String(values.webhook_url).trim()) {
        payload.webhook_url = String(values.webhook_url).trim()
      }
      if (editingChannel) {
        await api.put(`/governance/notifications/${editingChannel.id}`, payload)
        message.success('通知渠道已更新')
      } else {
        await api.post('/governance/notifications', { ...payload, enabled: true })
        message.success('通知渠道已添加')
      }
      setChOpen(false)
      setEditingChannel(null)
      chForm.resetFields()
      await loadAll()
    } finally {
      setChSaving(false)
    }
  }

  const handleToggleChannel = async (ch: NotifyChannelItem) => {
    await api.put(`/governance/notifications/${ch.id}`, { enabled: !ch.enabled })
    message.success(ch.enabled ? '渠道已停用' : '渠道已启用')
    await loadAll()
  }

  const handleTestChannel = async (ch: NotifyChannelItem) => {
    setTestingChId(ch.id)
    try {
      await api.post(`/governance/notifications/${ch.id}/test`)
      message.success('测试消息投递成功')
    } finally {
      setTestingChId(null)
    }
  }

  const handleExportUsers = () => {
    exportRowsToCsv(
      'openlb_iam_users',
      ['登录账号', '显示姓名', '绑定角色', '管辖实例范围', '状态'],
      filteredUsers.map((u) => [
        u.username,
        u.display_name || '-',
        u.role_name || u.role,
        formatScopeText(u),
        u.is_active ? '正常' : '已禁用'
      ])
    )
  }

  const tabItems = [
    ...(canManageIAM
      ? [
          {
            key: 'users',
            label: `用户管理 (${users.length})`,
            children: (
              <div>
                <div className="xc-toolbar">
                  <div className="xc-toolbar-left">
                    <Button type="primary" onClick={openCreateUser}>
                      创建用户
                    </Button>
                    <XConsoleSearchGroup
                      fields={[{ value: 'all', label: '模糊搜索' }]}
                      value={userKeyword}
                      onChange={(v) => {
                        setUserKeyword(v)
                        setUserPage(1)
                      }}
                      width={220}
                    />
                    <Select
                      value={roleFilter}
                      onChange={(v) => {
                        setRoleFilter(v)
                        setUserPage(1)
                      }}
                      style={{ width: 150 }}
                      options={[
                        { value: 'all', label: '全部角色' },
                        ...roles.map((r) => ({ value: r.code, label: r.name }))
                      ]}
                    />
                  </div>
                  <XConsoleUtilityButtons
                    onRefresh={loadAll}
                    refreshing={loading}
                    onExport={handleExportUsers}
                  />
                </div>

                <Table<User>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={pagedUsers}
                  locale={{ emptyText: '暂无平台用户' }}
                  columns={[
                    {
                      title: '用户登录名/显示名称',
                      width: 210,
                      render: (_, r) => (
                        <div>
                          <div>
                            <button
                              type="button"
                              onClick={() => openEditUser(r)}
                              className="xc-link mono-num"
                            >
                              {r.username}
                            </button>
                          </div>
                          <div className="xc-cell-sub">{r.display_name || '-'}</div>
                        </div>
                      )
                    },
                    {
                      title: '绑定角色',
                      width: 170,
                      render: (_, r) => <span>{r.role_name || r.role}</span>
                    },
                    {
                      title: '管辖实例范围',
                      ellipsis: true,
                      render: (_, r) => <span className="pc-text-sec">{formatScopeText(r)}</span>
                    },
                    {
                      title: '状态',
                      dataIndex: 'is_active',
                      width: 105,
                      render: (v: boolean) =>
                        v ? (
                          <XConsoleStatus kind="ok" text="正常" />
                        ) : (
                          <XConsoleStatus kind="off" text="已禁用" />
                        )
                    },
                    {
                      title: '操作',
                      width: 230,
                      render: (_, r) => (
                        <div className="xc-actions">
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => openEditUser(r)}
                          >
                            编辑权限
                          </button>
                          <i className="xc-sep">|</i>
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => {
                              setPwdUser(r)
                              pwdForm.resetFields()
                            }}
                          >
                            重置密码
                          </button>
                          {me?.id !== r.id && (
                            <>
                              <i className="xc-sep">|</i>
                              <Popconfirm
                                title={r.is_active ? '确认禁用该账号？' : '确认启用该账号？'}
                                onConfirm={async () => {
                                  await api.put(`/auth/users/${r.id}`, { is_active: !r.is_active })
                                  message.success(r.is_active ? '账号已禁用' : '账号已启用')
                                  await loadAll()
                                }}
                              >
                                <button type="button" className="xc-link">
                                  {r.is_active ? '禁用' : '启用'}
                                </button>
                              </Popconfirm>
                              <i className="xc-sep">|</i>
                              <Popconfirm
                                title="确认删除该账号？"
                                onConfirm={() => handleDeleteUser(r)}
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
                  total={filteredUsers.length}
                  page={userPage}
                  pageSize={userPageSize}
                  onPageChange={setUserPage}
                  onPageSizeChange={setUserPageSize}
                />
              </div>
            )
          },
          {
            key: 'roles',
            label: `角色与权限策略 (${roles.length})`,
            children: (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                <div
                  className="overflow-hidden rounded-[2px] border lg:col-span-4"
                  style={{ borderColor: 'var(--pc-border)' }}
                >
                  <div
                    className="flex items-center justify-between px-3.5 py-2.5"
                    style={{
                      background: 'var(--xc-th-bg)',
                      borderBottom: '1px solid var(--pc-border)'
                    }}
                  >
                    <span className="text-[12px] font-medium pc-text">
                      角色列表 ({roles.length})
                    </span>
                    <Button
                      type="primary"
                      size="small"
                      onClick={() => {
                        newRoleForm.resetFields()
                        setNewRoleOpen(true)
                      }}
                    >
                      创建角色
                    </Button>
                  </div>
                  <div>
                    {roles.map((r) => {
                      const active = r.id === selectedRoleId
                      return (
                        <div
                          key={r.id}
                          onClick={() => handleSelectRole(r.id)}
                          className="cursor-pointer px-3.5 py-2.5 transition-colors"
                          style={{
                            borderBottom: '1px solid var(--pc-border-subtle)',
                            borderLeft: active
                              ? '2px solid var(--pc-brand)'
                              : '2px solid transparent',
                            background: active ? 'var(--pc-brand-soft)' : 'transparent'
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="text-[12px]"
                              style={{
                                color: active ? 'var(--pc-brand)' : 'var(--pc-text)',
                                fontWeight: active ? 500 : 400
                              }}
                            >
                              {r.name}
                            </span>
                            <span className="text-[11.5px] pc-text-muted">
                              {r.is_builtin ? '系统内置' : '自定义'}
                            </span>
                          </div>
                          <div className="mono-num mt-1 flex items-center justify-between text-[11.5px] pc-text-muted">
                            <span>已授权 {r.permissions.length} 项</span>
                            <span>关联 {r.user_count} 用户</span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div
                  className="overflow-hidden rounded-[2px] border lg:col-span-8"
                  style={{ borderColor: 'var(--pc-border)' }}
                >
                  {!selectedRole ? (
                    <div className="py-16">
                      <Empty description="请选择左侧角色" />
                    </div>
                  ) : (
                    <>
                      <div
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                        style={{
                          background: 'var(--xc-th-bg)',
                          borderBottom: '1px solid var(--pc-border)'
                        }}
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="text-[13px] font-medium pc-text">
                            {selectedRole.name}
                          </span>
                          <span className="mono-num text-[12px] pc-text-muted">
                            已勾选 {draftPerms.length} 项权限
                          </span>
                        </div>

                        <Space size={8}>
                          {!selectedRole.is_builtin && (
                            <Popconfirm
                              title="确认删除该自定义角色？"
                              onConfirm={() => handleDeleteRole(selectedRole)}
                            >
                              <Button size="small">删除角色</Button>
                            </Popconfirm>
                          )}
                          <Button
                            type="primary"
                            size="small"
                            disabled={selectedRole.code === 'super_admin'}
                            loading={roleSaving}
                            onClick={handleSaveRolePerms}
                          >
                            {selectedRole.code === 'super_admin' ? '系统全权角色' : '保存权限策略'}
                          </Button>
                        </Space>
                      </div>

                      <div className="px-4 pt-3">
                        <div className="mb-1 text-[11.5px] pc-text-muted">角色说明</div>
                        <Input
                          value={draftRoleDesc}
                          disabled={selectedRole.code === 'super_admin'}
                          onChange={(e) => setDraftRoleDesc(e.target.value)}
                        />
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
                              className="overflow-hidden rounded-[2px] border"
                              style={{ borderColor: 'var(--pc-border)' }}
                            >
                              <div
                                className="flex items-center justify-between px-3 py-2"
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
                                  <span className="text-[12px] font-medium pc-text">
                                    {grp.group}
                                  </span>
                                </Checkbox>
                                <span className="mono-num text-[11.5px] pc-text-muted">
                                  {checkedCount}/{groupCodes.length}
                                </span>
                              </div>
                              <div className="space-y-2 p-3">
                                {grp.items.map((item) => (
                                  <div key={item.code}>
                                    <Checkbox
                                      checked={draftPerms.includes(item.code)}
                                      disabled={locked}
                                      onChange={(e) =>
                                        handleTogglePerm(item.code, e.target.checked)
                                      }
                                    >
                                      <span className="text-[12px] pc-text-sec">{item.label}</span>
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
            label: `告警通知渠道 (${channels.length})`,
            children: (
              <div>
                <div className="xc-toolbar">
                  <div className="xc-toolbar-left">
                    <Button
                      type="primary"
                      onClick={() => {
                        setEditingChannel(null)
                        chForm.resetFields()
                        chForm.setFieldsValue({
                          channel_type: 'wecom',
                          on_drift: true,
                          on_failover: true,
                          on_publish_fail: true
                        })
                        setChOpen(true)
                      }}
                    >
                      创建通知渠道
                    </Button>
                    <XConsoleSearchGroup
                      fields={[{ value: 'all', label: '模糊搜索' }]}
                      value={chKeyword}
                      onChange={(v) => {
                        setChKeyword(v)
                        setChPage(1)
                      }}
                      width={220}
                    />
                  </div>
                  <XConsoleUtilityButtons onRefresh={loadAll} refreshing={loading} />
                </div>

                <Table<NotifyChannelItem>
                  rowKey="id"
                  loading={loading}
                  pagination={false}
                  dataSource={pagedChannels}
                  locale={{ emptyText: '暂无告警通知渠道' }}
                  columns={[
                    {
                      title: '渠道ID/名称',
                      width: 210,
                      render: (_, r) => (
                        <div>
                          <div className="mono-num" style={{ color: 'var(--pc-brand)' }}>
                            {`ntf-${String(r.id).padStart(3, '0')}`}
                          </div>
                          <div className="xc-cell-sub">{r.name}</div>
                        </div>
                      )
                    },
                    {
                      title: '渠道类型',
                      dataIndex: 'channel_type',
                      width: 140,
                      render: (v: string) => <span>{CHANNEL_LABELS[v] || v}</span>
                    },
                    {
                      title: 'Webhook 地址',
                      dataIndex: 'masked_url',
                      render: (v: string) => <span className="mono-num pc-text-sec">{v}</span>
                    },
                    {
                      title: '状态',
                      width: 110,
                      render: (_, r) =>
                        r.enabled ? (
                          <XConsoleStatus kind="ok" text="已启用" />
                        ) : (
                          <XConsoleStatus kind="off" text="已停用" />
                        )
                    },
                    {
                      title: '操作',
                      width: 245,
                      render: (_, r) => (
                        <div className="xc-actions">
                          <button
                            type="button"
                            className="xc-link"
                            disabled={testingChId === r.id}
                            onClick={() => handleTestChannel(r)}
                          >
                            {testingChId === r.id ? '发送中...' : '发送测试'}
                          </button>
                          <i className="xc-sep">|</i>
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => {
                              setEditingChannel(r)
                              chForm.resetFields()
                              chForm.setFieldsValue({
                                name: r.name,
                                channel_type: r.channel_type,
                                webhook_url: '',
                                on_drift: r.on_drift,
                                on_failover: r.on_failover,
                                on_publish_fail: r.on_publish_fail
                              })
                              setChOpen(true)
                            }}
                          >
                            编辑
                          </button>
                          <i className="xc-sep">|</i>
                          <button
                            type="button"
                            className="xc-link"
                            onClick={() => handleToggleChannel(r)}
                          >
                            {r.enabled ? '停用' : '启用'}
                          </button>
                          <i className="xc-sep">|</i>
                          <Popconfirm
                            title="确认删除该通知渠道？"
                            onConfirm={async () => {
                              await api.delete(`/governance/notifications/${r.id}`)
                              message.success('通知渠道已删除')
                              await loadAll()
                            }}
                          >
                            <button type="button" className="xc-link">
                              删除
                            </button>
                          </Popconfirm>
                        </div>
                      )
                    }
                  ]}
                />

                <XConsoleFootbar
                  total={filteredChannels.length}
                  page={chPage}
                  pageSize={chPageSize}
                  onPageChange={setChPage}
                  onPageSizeChange={setChPageSize}
                />
              </div>
            )
          }
        ]
      : [])
  ]

  return (
    <div>
      <XConsolePageHeader crumb="账号与权限" title="账号与权限" />

      <Tabs items={tabItems} />

      {/* User Drawer */}
      <Drawer
        title={editingUser ? `编辑用户权限：${editingUser.username}` : '创建平台用户'}
        width={460}
        open={userDrawerOpen}
        onClose={() => setUserDrawerOpen(false)}
        footer={
          <>
            <Button type="primary" loading={userSaving} onClick={() => userForm.submit()}>
              {editingUser ? '保存' : '确定'}
            </Button>
            <Button onClick={() => setUserDrawerOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={userForm} layout="vertical" onFinish={handleSaveUser}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="用户登录名"
              name="username"
              rules={[{ required: true, message: '请填写登录账号' }]}
            >
              <Input className="mono-num" disabled={editingUser !== null} />
            </Form.Item>
            <Form.Item label="显示姓名" name="display_name">
              <Input />
            </Form.Item>
          </div>

          {!editingUser && (
            <Form.Item
              label="初始登录密码"
              name="password"
              rules={[
                { required: true, message: '请设置密码' },
                { min: 6, message: '不少于 6 位' }
              ]}
            >
              <Input.Password />
            </Form.Item>
          )}

          <Form.Item label="绑定角色" name="role" rules={[{ required: true }]}>
            <Select options={roles.map((r) => ({ value: r.code, label: r.name }))} />
          </Form.Item>

          {watchRoleCode !== 'super_admin' && (
            <div
              className="rounded-[2px] border p-3.5"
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
                    { value: 'groups', label: '按分组授权' },
                    { value: 'instances', label: '按实例授权' }
                  ]}
                />
              </Form.Item>

              {watchScopeType === 'groups' && (
                <Form.Item
                  label="允许分组"
                  name="scope_values"
                  rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一个业务分组' }]}
                  style={{ marginBottom: 0 }}
                >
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
                <Form.Item
                  label="允许实例"
                  name="scope_values"
                  rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一个授权实例' }]}
                  style={{ marginBottom: 0 }}
                >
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
        title={`重置登录密码：${pwdUser?.username || ''}`}
        width={380}
        open={pwdUser !== null}
        onCancel={() => setPwdUser(null)}
        onOk={handleResetPassword}
        confirmLoading={pwdSaving}
        okText="确定重置"
        cancelText="取消"
      >
        <Form form={pwdForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item
            label="新密码"
            name="password"
            rules={[
              { required: true, message: '请填写新密码' },
              { min: 6, message: '不少于 6 位' }
            ]}
          >
            <Input.Password />
          </Form.Item>
        </Form>
      </Modal>

      {/* Create Custom Role Modal */}
      <Modal
        title="创建自定义角色"
        width={440}
        open={newRoleOpen}
        onCancel={() => setNewRoleOpen(false)}
        onOk={handleCreateRole}
        confirmLoading={newRoleSaving}
        okText="确定创建"
        cancelText="取消"
      >
        <Form form={newRoleForm} layout="vertical" style={{ paddingTop: 8 }}>
          <Form.Item label="角色名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="角色说明" name="description">
            <Input />
          </Form.Item>
          <Form.Item label="复制既有角色权限模板" name="template_code">
            <Select allowClear options={roles.map((r) => ({ value: r.code, label: r.name }))} />
          </Form.Item>
        </Form>
      </Modal>

      {/* Notify Channel Drawer */}
      <Drawer
        title={editingChannel ? `编辑告警通知渠道：${editingChannel.name}` : '创建告警通知渠道'}
        width={460}
        open={chOpen}
        onClose={() => {
          setChOpen(false)
          setEditingChannel(null)
        }}
        footer={
          <>
            <Button type="primary" loading={chSaving} onClick={() => chForm.submit()}>
              保存
            </Button>
            <Button
              onClick={() => {
                setChOpen(false)
                setEditingChannel(null)
              }}
            >
              取消
            </Button>
          </>
        }
      >
        <Form form={chForm} layout="vertical" onFinish={handleSaveChannel}>
          <Form.Item label="渠道名称" name="name" rules={[{ required: true, message: '请输入渠道名称' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="渠道类型" name="channel_type" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'wecom', label: '企业微信' },
                { value: 'dingtalk', label: '钉钉' },
                { value: 'feishu', label: '飞书' },
                { value: 'webhook', label: '自定义 Webhook' }
              ]}
            />
          </Form.Item>
          <Form.Item
            label={editingChannel ? 'Webhook URL（留空保持不变）' : 'Webhook URL'}
            name="webhook_url"
            rules={editingChannel ? [] : [{ required: true, message: '请输入 Webhook 地址' }]}
          >
            <Input className="mono-num" />
          </Form.Item>
          <div className="space-y-2 pt-1">
            <Form.Item name="on_failover" valuePropName="checked" style={{ marginBottom: 4 }}>
              <Checkbox>接收 Keepalived VIP 主备切换通知</Checkbox>
            </Form.Item>
            <Form.Item name="on_drift" valuePropName="checked" style={{ marginBottom: 4 }}>
              <Checkbox>接收配置漂移预警通知</Checkbox>
            </Form.Item>
            <Form.Item name="on_publish_fail" valuePropName="checked" style={{ marginBottom: 0 }}>
              <Checkbox>接收配置热加载失败通知</Checkbox>
            </Form.Item>
          </div>
        </Form>
      </Drawer>
    </div>
  )
}
