import React, { useEffect, useId, useMemo, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { KeyOutlined, LogoutOutlined } from '@ant-design/icons'
import { App as AntdApp, Button, Dropdown, Form, Input, Modal, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { ChevronDown, Moon, PanelLeft, Search, Sun } from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { useThemeMode } from '../context/ThemeContext'
import type { ListenerRouteItem, UpstreamPoolItem } from '../types'
import { getDefaultRouteForPerms } from '../utils/formatters'
import { resolveDisplayEndpointHost } from './skyline/CloudBadges'

export const BrandMark: React.FC<{ size?: number; inverted?: boolean }> = ({
  size = 22,
  inverted = false
}) => {
  const uid = useId().replace(/:/g, '')
  const maskId = `lb-owl-mask-${uid}`
  const fg = inverted ? '#ffffff' : '#111827'

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <defs>
        <mask id={maskId}>
          <rect width="100" height="100" fill="black" />
          {/* Main sturdy owl silhouette + symmetrical folded wings + talons */}
          <path
            d="M25 14 L38 22 C45 19.5 55 19.5 62 22 L75 14 L73 29 C80 37 84 49 82 63 C80 77 68 86 50 87 C32 86 20 77 18 63 C16 49 20 37 27 29 Z"
            fill="white"
          />
          <path d="M23 44 C14 53 14 69 23.5 80 C28.5 74 30.5 63 29.5 50 Z" fill="white" />
          <path d="M77 44 C86 53 86 69 76.5 80 C71.5 74 69.5 63 70.5 50 Z" fill="white" />
          <path
            d="M39 87 L37 92.5 M43.5 87 L43.5 92.5 M56.5 87 L56.5 92.5 M61 87 L63 92.5"
            stroke="white"
            strokeWidth="3.4"
            strokeLinecap="round"
          />
          {/* Negative-space cutouts (transparent to any background) */}
          <path
            d="M27.5 46 C31.5 57 31 69 25 79.5"
            stroke="black"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <path
            d="M72.5 46 C68.5 57 69 69 75 79.5"
            stroke="black"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <path
            d="M37 57 C42 62 58 62 63 57"
            stroke="black"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <path
            d="M40 67 C44.5 71 55.5 71 60 67"
            stroke="black"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path
            d="M44 76 C47 78.5 53 78.5 56 76"
            stroke="black"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <circle cx="38.2" cy="38.5" r="10.8" fill="black" />
          <circle cx="61.8" cy="38.5" r="10.8" fill="black" />
          <circle cx="39" cy="38.5" r="5.5" fill="white" />
          <circle cx="61" cy="38.5" r="5.5" fill="white" />
          <circle cx="40.8" cy="36.6" r="1.9" fill="black" />
          <circle cx="62.8" cy="36.6" r="1.9" fill="black" />
          <path d="M45.5 46 L54.5 46 L50 53.8 Z" fill="black" />
        </mask>
      </defs>
      <rect width="100" height="100" fill={fg} mask={`url(#${maskId})`} />
    </svg>
  )
}

export const OpenLBMark = BrandMark

interface NavItemDef {
  key: string
  label: string
  shortLabel: string
  visible: boolean
}

export const Layout: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { user, logout, hasAnyPerm } = useAuth()
  const { allClusters } = useCluster()
  const { isDark, toggleTheme, siderTone, toggleSiderTone } = useThemeMode()
  const [collapsed, setCollapsed] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchListeners, setSearchListeners] = useState<ListenerRouteItem[]>([])
  const [searchPools, setSearchPools] = useState<UpstreamPoolItem[]>([])
  const [pwdOpen, setPwdOpen] = useState(false)
  const [pwdSaving, setPwdSaving] = useState(false)
  const [pwdForm] = Form.useForm()
  const location = useLocation()
  const navigate = useNavigate()

  const handleSelfPwdChange = async (values: {
    current_password: string
    new_password: string
    confirm_password: string
  }) => {
    setPwdSaving(true)
    try {
      await api.post('/auth/me/password', {
        old_password: values.current_password,
        new_password: values.new_password
      })
      message.success('密码已修改，请使用新密码重新登录')
      setPwdOpen(false)
      pwdForm.resetFields()
      logout()
      navigate('/login')
    } finally {
      setPwdSaving(false)
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchTerm('')
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (!searchOpen) return
    Promise.all([
      api.get<ListenerRouteItem[]>('/routing/listeners', { _silentError: true } as any).catch(() => ({ data: [] })),
      api.get<UpstreamPoolItem[]>('/routing/pools', { _silentError: true } as any).catch(() => ({ data: [] }))
    ]).then(([lRes, pRes]) => {
      setSearchListeners(lRes.data || [])
      setSearchPools(pRes.data || [])
    })
  }, [searchOpen])

  const selectedKey = (() => {
    if (
      location.pathname === '/' ||
      location.pathname.startsWith('/monitor') ||
      location.pathname.startsWith('/overview')
    ) {
      return '/monitor'
    }
    if (location.pathname.startsWith('/load-balancers')) return '/load-balancers'
    if (location.pathname.startsWith('/listeners')) return '/listeners'
    if (location.pathname.startsWith('/pools')) return '/pools'
    if (location.pathname.startsWith('/acls')) return '/acls'
    if (location.pathname.startsWith('/certificates')) return '/certificates'
    if (location.pathname.startsWith('/credentials')) return '/credentials'
    if (location.pathname.startsWith('/audits')) return '/audits'
    if (location.pathname.startsWith('/system')) return '/system'
    return '/monitor'
  })()

  const navItems: NavItemDef[] = useMemo(
    () =>
      [
        {
          key: '/monitor',
          label: '流量与端口监控',
          shortLabel: '监控',
          visible: hasAnyPerm('monitor:view', 'lb:view')
        },
        {
          key: '/load-balancers',
          label: '实例',
          shortLabel: '实例',
          visible: hasAnyPerm('lb:view', 'monitor:view')
        },
        {
          key: '/listeners',
          label: '监听',
          shortLabel: '监听',
          visible: hasAnyPerm('listener:view', 'lb:view')
        },
        {
          key: '/pools',
          label: '服务器组',
          shortLabel: '服务组',
          visible: hasAnyPerm('pool:view', 'lb:view')
        },
        {
          key: '/acls',
          label: '访问控制',
          shortLabel: 'ACL',
          visible: hasAnyPerm('acl:view', 'listener:view')
        },
        {
          key: '/certificates',
          label: '证书管理',
          shortLabel: '证书',
          visible: hasAnyPerm('cert:view', 'cert:manage')
        },
        {
          key: '/credentials',
          label: 'SSH 凭据',
          shortLabel: '凭据',
          visible: hasAnyPerm('cred:manage')
        },
        {
          key: '/audits',
          label: '操作审计',
          shortLabel: '审计',
          visible: hasAnyPerm('audit:view')
        },
        {
          key: '/system',
          label: '账号与权限',
          shortLabel: '权限',
          visible: hasAnyPerm('iam:manage', 'notify:manage')
        }
      ].filter((it) => it.visible),
    [hasAnyPerm]
  )

  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )

  const searchResults = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase()
    if (!kw) return []
    const items: { key: string; title: string; sub: string; path: string }[] = []
    allClusters.forEach((c) => {
      if (
        c.name.toLowerCase().includes(kw) ||
        (c.vip_address || '').includes(kw) ||
        c.nodes.some((n) => n.address.includes(kw))
      ) {
        items.push({
          key: `cl-${c.id}`,
          title: `实例：${c.name}`,
          sub: `${c.engine.toUpperCase()} · ${c.vip_address || '-'}`,
          path: `/load-balancers/${c.id}`
        })
      }
    })
    searchListeners.forEach((l) => {
      const cl = clusterMap[l.cluster_id]
      const host = resolveDisplayEndpointHost(l.bind_address, cl?.vip_address, cl?.nodes[0]?.address)
      if (
        l.name.toLowerCase().includes(kw) ||
        String(l.bind_port).includes(kw) ||
        host.includes(kw) ||
        (l.domains || '').toLowerCase().includes(kw)
      ) {
        items.push({
          key: `lsn-${l.id}`,
          title: `监听：${l.name} (${l.protocol.toUpperCase()} :${l.bind_port})`,
          sub: `${cl?.name || '-'} · ${host}:${l.bind_port}`,
          path: `/listeners?q=${encodeURIComponent(l.name)}`
        })
      }
    })
    searchPools.forEach((p) => {
      const cl = clusterMap[p.cluster_id]
      if (
        p.name.toLowerCase().includes(kw) ||
        p.servers.some((s) => `${s.address}:${s.port}`.includes(kw))
      ) {
        items.push({
          key: `pl-${p.id}`,
          title: `服务器组：${p.name}`,
          sub: `${cl?.name || '-'} · ${p.servers.length} 台后端服务器`,
          path: `/pools?q=${encodeURIComponent(p.name)}`
        })
      }
    })
    return items.slice(0, 12)
  }, [searchTerm, allClusters, searchListeners, searchPools, clusterMap])

  const displayName = (user?.display_name || user?.username || 'admin').trim()
  const avatarChar = displayName.slice(0, 1).toUpperCase()

  const userMenu: MenuProps['items'] = [
    {
      key: 'profile',
      disabled: true,
      label: (
        <div className="py-0.5">
          <div className="text-[12px] font-medium" style={{ color: 'var(--pc-text-strong)' }}>
            {displayName}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--pc-text-muted)' }}>
            {user?.role_name || user?.role || '管理员'}
          </div>
        </div>
      )
    },
    { type: 'divider' },
    ...(!isDark
      ? [
          {
            key: 'sider-tone',
            icon: <PanelLeft size={13} strokeWidth={1.75} />,
            label: `侧边栏风格：${siderTone === 'dark' ? '深色' : '浅灰'}`,
            onClick: toggleSiderTone
          }
        ]
      : []),
    {
      key: 'theme-mode',
      icon: isDark ? <Sun size={13} strokeWidth={1.75} /> : <Moon size={13} strokeWidth={1.75} />,
      label: `界面主题：${isDark ? '深色' : '浅色'}`,
      onClick: toggleTheme
    },
    {
      key: 'change-pwd',
      icon: <KeyOutlined />,
      label: '修改登录密码',
      onClick: () => {
        pwdForm.resetFields()
        setPwdOpen(true)
      }
    },
    { type: 'divider' },
    {
      key: 'logout',
      danger: true,
      icon: <LogoutOutlined />,
      label: '退出登录',
      onClick: () => {
        logout()
        navigate('/login')
      }
    }
  ]

  const topbarInverted = isDark || siderTone === 'dark'

  return (
    <div className="flex min-h-screen flex-col">
      {/* Slim 46px Console Top Bar */}
      <header className="xc-topbar">
        <div
          className="flex cursor-pointer items-center gap-2.5"
          onClick={() => navigate(getDefaultRouteForPerms(hasAnyPerm))}
        >
          <BrandMark size={22} inverted={topbarInverted} />
          <span className="text-[14px] font-semibold tracking-tight">
            LB WEB 负载均衡控制台
          </span>
        </div>

        <div className="xc-topbar-tools">
          <Tooltip title="后台自动巡检运行中，每 15 秒同步节点状态与端口监控">
            <button
              type="button"
              onClick={() => navigate('/monitor')}
              className="xc-topbar-status hidden sm:inline-flex"
            >
              <span className="xc-topbar-dot" />
              <span className="mono-num">巡检 15s</span>
            </button>
          </Tooltip>

          <Tooltip title="快捷检索资源 (Ctrl + K)">
            <button
              type="button"
              aria-label="快捷检索资源"
              onClick={() => {
                setSearchTerm('')
                setSearchOpen(true)
              }}
              className="xc-topbar-icon-btn"
            >
              <Search size={15} strokeWidth={1.75} />
            </button>
          </Tooltip>

          {!isDark && (
            <Tooltip title={`切换侧边栏风格（当前：${siderTone === 'dark' ? '深色' : '浅灰'}）`}>
              <button
                type="button"
                aria-label="切换侧边栏风格"
                onClick={toggleSiderTone}
                className="xc-topbar-icon-btn"
              >
                <PanelLeft size={15} strokeWidth={1.75} />
              </button>
            </Tooltip>
          )}

          <Tooltip title={isDark ? '切换为浅色主题' : '切换为深色主题'}>
            <button
              type="button"
              aria-label="切换界面主题"
              onClick={toggleTheme}
              className="xc-topbar-icon-btn"
            >
              {isDark ? <Sun size={15} strokeWidth={1.75} /> : <Moon size={15} strokeWidth={1.75} />}
            </button>
          </Tooltip>

          <span className="xc-topbar-sep" />

          <Dropdown menu={{ items: userMenu }} trigger={['click']} placement="bottomRight">
            <button type="button" className="xc-topbar-user">
              <span className="xc-topbar-avatar">{avatarChar}</span>
              <span className="max-w-[96px] truncate">{displayName}</span>
              <ChevronDown size={13} strokeWidth={1.8} style={{ opacity: 0.7 }} />
            </button>
          </Dropdown>
        </div>
      </header>

      {/* Main Split: Collapsible Product Sider + Pure White Flat Canvas */}
      <div className="flex flex-1">
        <aside
          className="xc-sider-shell flex flex-col transition-all duration-150"
          style={{ width: collapsed ? 54 : 196, flexShrink: 0 }}
        >
          <div className="xc-sider-prod-hdr">
            {collapsed ? 'LB' : '负载均衡 LB WEB'}
          </div>

          <nav className="flex-1 overflow-y-auto py-1.5">
            {navItems.map((it) => {
              const active = selectedKey === it.key
              return (
                <button
                  key={it.key}
                  type="button"
                  onClick={() => navigate(it.key)}
                  className={`xc-nav-item ${active ? 'active' : ''}`}
                  style={collapsed ? { padding: '0 8px', justifyContent: 'center' } : undefined}
                  title={collapsed ? it.label : undefined}
                >
                  <span>{collapsed ? it.shortLabel : it.label}</span>
                </button>
              )
            })}
          </nav>

          {/* Signature Alibaba XConsole Trapezoid Collapse Ear */}
          <button
            type="button"
            className="xc-collapse-ear"
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? '展开导航' : '收起导航'}
          >
            <span style={{ fontSize: 12, lineHeight: 1 }}>{collapsed ? '›' : '‹'}</span>
          </button>
        </aside>

        <main className="xc-main-canvas flex-1 min-w-0">
          <Outlet />
        </main>
      </div>

      {/* Keyboard Global Quick Jump Modal (Ctrl+K) */}
      <Modal
        title="快速检索资源"
        open={searchOpen}
        onCancel={() => setSearchOpen(false)}
        footer={null}
        width={520}
      >
        <div className="space-y-3 pt-1">
          <Input
            autoFocus
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            allowClear
          />
          {searchResults.length > 0 ? (
            <div style={{ border: '1px solid var(--pc-border)' }}>
              {searchResults.map((r) => (
                <div
                  key={r.key}
                  onClick={() => {
                    setSearchOpen(false)
                    navigate(r.path)
                  }}
                  className="cursor-pointer px-3 py-2 transition-colors hover:bg-[var(--xc-row-hover)]"
                  style={{ borderBottom: '1px solid var(--pc-border-subtle)' }}
                >
                  <div className="text-[12px]" style={{ color: 'var(--pc-brand)' }}>
                    {r.title}
                  </div>
                  <div className="mono-num text-[11.5px]" style={{ color: 'var(--pc-text-muted)' }}>
                    {r.sub}
                  </div>
                </div>
              ))}
            </div>
          ) : searchTerm.trim() ? (
            <div
              className="px-3 py-6 text-center text-[12px]"
              style={{ color: 'var(--pc-text-muted)', border: '1px solid var(--pc-border)' }}
            >
              未找到匹配的实例、监听或服务器组
            </div>
          ) : null}
        </div>
      </Modal>

      <Modal
        title="修改登录密码"
        open={pwdOpen}
        onCancel={() => setPwdOpen(false)}
        width={420}
        footer={
          <>
            <Button type="primary" loading={pwdSaving} onClick={() => pwdForm.submit()}>
              确认修改
            </Button>
            <Button onClick={() => setPwdOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={pwdForm} layout="vertical" onFinish={handleSelfPwdChange}>
          <Form.Item
            label="当前密码"
            name="current_password"
            rules={[{ required: true, message: '请输入当前密码' }]}
          >
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Form.Item
            label="新密码（至少 6 位）"
            name="new_password"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '新密码长度不能少于 6 位' }
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            label="确认新密码"
            name="confirm_password"
            dependencies={['new_password']}
            rules={[
              { required: true, message: '请再次输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, val) {
                  if (!val || getFieldValue('new_password') === val) return Promise.resolve()
                  return Promise.reject(new Error('两次输入的新密码不一致'))
                }
              })
            ]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}
