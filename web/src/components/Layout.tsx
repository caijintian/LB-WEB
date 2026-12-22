import React, { useEffect, useMemo, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { DownOutlined, LineChartOutlined, LogoutOutlined } from '@ant-design/icons'
import { Dropdown, Input, Layout as AntLayout, Modal, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { api } from '../api/client'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import { useThemeMode } from '../context/ThemeContext'
import type { ListenerRouteItem, UpstreamPoolItem } from '../types'
import {
  ProtocolTag,
  SoftTag,
  getPoolHealthStats,
  resolveDisplayEndpointHost
} from './skyline/CloudBadges'
import {
  IconActivity,
  IconAuditDoc,
  IconKeyRound,
  IconMoon,
  IconPoolNodes,
  IconRouteSwitch,
  IconSearchLens,
  IconServerStack,
  IconShieldCheck,
  IconSidebarToggle,
  IconSun,
  IconUsersCog
} from './skyline/NavIcons'

const { Header, Sider, Content } = AntLayout

export const BrandMark: React.FC<{ size?: number; inverted?: boolean }> = ({
  size = 24,
  inverted = false
}) => {
  const outerStroke = inverted ? '#f8fafc' : 'var(--pc-text)'
  const innerStroke = inverted ? '#3b82f6' : 'var(--pc-brand)'
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M14 2.5L24 8.25V19.75L14 25.5L4 19.75V8.25L14 2.5Z"
        stroke={outerStroke}
        strokeWidth="2.1"
        strokeLinejoin="miter"
      />
      <path d="M9.5 11.2H18.5" stroke={innerStroke} strokeWidth="2.3" strokeLinecap="square" />
      <path d="M9.5 16.8H18.5" stroke={innerStroke} strokeWidth="2.3" strokeLinecap="square" />
      <path d="M14 11.2V16.8" stroke={outerStroke} strokeWidth="2.1" />
    </svg>
  )
}

export const OpenLBMark = BrandMark

interface NavItemDef {
  key: string
  label: string
  icon: React.ReactNode
  count?: number
  visible: boolean
}

interface NavGroupDef {
  title: string
  items: NavItemDef[]
}

const ROUTE_TITLES: Record<string, string> = {
  '/monitor': '流量与端口监控',
  '/load-balancers': '负载均衡实例',
  '/listeners': '监听管理',
  '/pools': '后端服务器组',
  '/certificates': 'SSL 证书管理',
  '/credentials': 'SSH 凭据库',
  '/audits': '操作审计日志',
  '/system': '账号与权限'
}

export const Layout: React.FC = () => {
  const { user, logout, hasAnyPerm } = useAuth()
  const { allClusters } = useCluster()
  const { isDark, toggleTheme } = useThemeMode()
  const [collapsed, setCollapsed] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchListeners, setSearchListeners] = useState<ListenerRouteItem[]>([])
  const [searchPools, setSearchPools] = useState<UpstreamPoolItem[]>([])
  const location = useLocation()
  const navigate = useNavigate()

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
      api.get<ListenerRouteItem[]>('/routing/listeners').catch(() => ({ data: [] })),
      api.get<UpstreamPoolItem[]>('/routing/pools').catch(() => ({ data: [] }))
    ]).then(([lRes, pRes]) => {
      setSearchListeners(lRes.data || [])
      setSearchPools(pRes.data || [])
    })
  }, [searchOpen])

  const totalNodes = allClusters.reduce((acc, c) => acc + c.node_count, 0)
  const onlineNodes = allClusters.reduce((acc, c) => acc + c.online_node_count, 0)
  const offlineNodes = totalNodes - onlineNodes
  const totalListeners = allClusters.reduce((acc, c) => acc + c.listener_count, 0)
  const totalPools = allClusters.reduce((acc, c) => acc + c.pool_count, 0)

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
    if (location.pathname.startsWith('/certificates')) return '/certificates'
    if (location.pathname.startsWith('/credentials')) return '/credentials'
    if (location.pathname.startsWith('/audits')) return '/audits'
    if (location.pathname.startsWith('/system')) return '/system'
    return '/monitor'
  })()

  const navGroups: NavGroupDef[] = useMemo(
    () =>
      [
        {
          title: '观测与总览',
          items: [
            {
              key: '/monitor',
              label: '流量与端口监控',
              icon: <IconActivity size={16} />,
              visible: hasAnyPerm('monitor:view', 'lb:view')
            }
          ]
        },
        {
          title: '实例与转发',
          items: [
            {
              key: '/load-balancers',
              label: '负载均衡实例',
              icon: <IconServerStack size={16} />,
              count: allClusters.length,
              visible: hasAnyPerm('lb:view')
            },
            {
              key: '/listeners',
              label: '监听管理',
              icon: <IconRouteSwitch size={16} />,
              count: totalListeners,
              visible: hasAnyPerm('listener:view', 'lb:view')
            },
            {
              key: '/pools',
              label: '后端服务器组',
              icon: <IconPoolNodes size={16} />,
              count: totalPools,
              visible: hasAnyPerm('pool:view', 'lb:view')
            }
          ]
        },
        {
          title: '安全与治理',
          items: [
            {
              key: '/certificates',
              label: 'SSL 证书管理',
              icon: <IconShieldCheck size={16} />,
              visible: hasAnyPerm('cert:view', 'cert:manage')
            },
            {
              key: '/credentials',
              label: 'SSH 凭据库',
              icon: <IconKeyRound size={16} />,
              visible: hasAnyPerm('cred:manage')
            },
            {
              key: '/audits',
              label: '操作审计日志',
              icon: <IconAuditDoc size={16} />,
              visible: hasAnyPerm('audit:view')
            },
            {
              key: '/system',
              label: '账号与权限',
              icon: <IconUsersCog size={16} />,
              visible: hasAnyPerm('iam:manage', 'notify:manage')
            }
          ]
        }
      ]
        .map((g) => ({ ...g, items: g.items.filter((i) => i.visible) }))
        .filter((g) => g.items.length > 0),
    [hasAnyPerm, allClusters.length, totalListeners, totalPools]
  )

  const userMenu: MenuProps['items'] = [
    {
      key: 'role_info',
      disabled: true,
      label: <div className="text-[12px] pc-text-muted">{user?.role_name || '未分配角色'}</div>
    },
    { type: 'divider' },
    {
      key: 'metrics',
      icon: <LineChartOutlined />,
      label: (
        <a href="/api/metrics/prometheus" target="_blank" rel="noreferrer">
          Prometheus 指标
        </a>
      )
    },
    { type: 'divider' },
    {
      key: 'logout',
      icon: <LogoutOutlined />,
      label: '退出登录',
      danger: true,
      onClick: () => {
        logout()
        navigate('/login')
      }
    }
  ]

  const clusterMap = useMemo(
    () => Object.fromEntries(allClusters.map((c) => [c.id, c])),
    [allClusters]
  )

  const searchResults = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase()
    const matchedClusters = allClusters.filter((c) => {
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        (c.vip_address || '').toLowerCase().includes(kw) ||
        (c.environment || '').toLowerCase().includes(kw) ||
        (c.detected_engine_version || '').toLowerCase().includes(kw) ||
        c.engine.toLowerCase().includes(kw) ||
        c.nodes.some((n) => n.address.includes(kw) || n.name.toLowerCase().includes(kw))
      )
    })

    const matchedListeners = searchListeners
      .filter((lr) => {
        if (!kw) return false
        const cl = clusterMap[lr.cluster_id]
        const host = resolveDisplayEndpointHost(
          lr.bind_address,
          cl?.keepalived_enabled ? cl.vip_address : undefined,
          cl?.nodes[0]?.address
        )
        return (
          lr.name.toLowerCase().includes(kw) ||
          String(lr.bind_port).includes(kw) ||
          host.toLowerCase().includes(kw) ||
          (lr.domains || '').toLowerCase().includes(kw) ||
          lr.protocol.toLowerCase().includes(kw)
        )
      })
      .slice(0, 8)

    const matchedPools = searchPools
      .filter((p) => {
        if (!kw) return false
        return (
          p.name.toLowerCase().includes(kw) ||
          p.servers.some(
            (s) =>
              s.name.toLowerCase().includes(kw) ||
              `${s.address}:${s.port}`.toLowerCase().includes(kw)
          )
        )
      })
      .slice(0, 8)

    return { matchedClusters, matchedListeners, matchedPools }
  }, [allClusters, searchListeners, searchPools, searchTerm, clusterMap])

  const currentSectionTitle = ROUTE_TITLES[selectedKey] || 'LB WEB'
  const detailCluster = useMemo(() => {
    const m = location.pathname.match(/^\/load-balancers\/(\d+)/)
    if (!m) return null
    const cid = Number(m[1])
    return allClusters.find((c) => c.id === cid) || null
  }, [location.pathname, allClusters])

  return (
    <AntLayout className="pc-shell">
      <Sider
        width={208}
        collapsedWidth={60}
        collapsed={collapsed}
        theme="dark"
        className="cloud-sider"
        style={{ position: 'sticky', top: 0, height: '100vh', overflow: 'hidden' }}
      >
        <div className="flex h-full flex-col">
          {/* Brand Header */}
          <div
            className={`flex h-[48px] shrink-0 items-center ${
              collapsed ? 'justify-center px-0' : 'gap-2.5 px-4'
            }`}
            style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}
          >
            <button
              type="button"
              onClick={() => navigate('/monitor')}
              className="flex cursor-pointer items-center gap-2.5 border-0 bg-transparent p-0 text-left outline-none"
            >
              <BrandMark size={22} inverted />
              {!collapsed && (
                <span className="text-[15px] font-bold tracking-[0.03em] text-white">LB WEB</span>
              )}
            </button>
          </div>

          {/* Grouped Nav */}
          <div className="flex-1 overflow-y-auto py-2">
            {navGroups.map((group) => (
              <div key={group.title} className="mb-1">
                {!collapsed && <div className="cloud-nav-group-title">{group.title}</div>}
                {group.items.map((item) => {
                  const isActive = selectedKey === item.key
                  const btn = (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => navigate(item.key)}
                      className={`cloud-nav-item ${isActive ? 'active' : ''} ${
                        collapsed ? 'collapsed' : ''
                      }`}
                    >
                      <span className="inline-flex shrink-0">{item.icon}</span>
                      {!collapsed && (
                        <>
                          <span className="truncate">{item.label}</span>
                          {item.count !== undefined && (
                            <span className="pc-nav-count mono-num">{item.count}</span>
                          )}
                        </>
                      )}
                    </button>
                  )
                  return collapsed ? (
                    <Tooltip key={item.key} title={item.label} placement="right">
                      {btn}
                    </Tooltip>
                  ) : (
                    btn
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </Sider>

      <AntLayout style={{ background: 'transparent', minWidth: 0 }}>
        {/* Clean 54px Precision Topbar */}
        <Header className="cloud-topbar">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              className="pc-icon-btn shrink-0"
              onClick={() => setCollapsed(!collapsed)}
              title={collapsed ? '展开菜单' : '收起菜单'}
            >
              <IconSidebarToggle size={16} />
            </button>

            <div className="flex min-w-0 items-center gap-2 whitespace-nowrap text-[13px]">
              <span className="pc-text-faint">LB WEB</span>
              <span className="pc-text-faint">/</span>
              {detailCluster ? (
                <>
                  <button
                    type="button"
                    onClick={() => navigate('/load-balancers')}
                    className="cursor-pointer border-0 bg-transparent p-0 pc-text-muted hover:underline"
                  >
                    负载均衡实例
                  </button>
                  <span className="pc-text-faint">/</span>
                  <span className="truncate font-semibold pc-text">{detailCluster.name}</span>
                </>
              ) : (
                <span className="truncate font-semibold pc-text">{currentSectionTitle}</span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setSearchTerm('')
                setSearchOpen(true)
              }}
              className="pc-search-trigger hidden md:inline-flex"
            >
              <span className="inline-flex items-center gap-2">
                <IconSearchLens size={13} />
                <span>快速检索</span>
              </span>
              <kbd className="pc-kbd mono-num">Ctrl K</kbd>
            </button>

            <button
              type="button"
              onClick={() => navigate('/load-balancers')}
              className="pc-topbar-pill hidden sm:inline-flex"
            >
              <span
                className={`alb-dot ${
                  offlineNodes > 0
                    ? 'alb-dot-red'
                    : totalNodes > 0
                    ? 'alb-dot-green'
                    : 'alb-dot-gray'
                }`}
              />
              <span className="mono-num font-medium">
                {totalNodes > 0 ? `${onlineNodes}/${totalNodes} 在线` : '无节点'}
              </span>
            </button>

            <Tooltip title={isDark ? '切换浅色模式' : '切换暗黑模式'}>
              <button type="button" className="pc-icon-btn" onClick={toggleTheme}>
                {isDark ? <IconSun size={16} /> : <IconMoon size={15} />}
              </button>
            </Tooltip>

            <Dropdown menu={{ items: userMenu }} placement="bottomRight" trigger={['click']}>
              <button type="button" className="pc-topbar-pill">
                <span className="font-medium pc-text">
                  {user?.display_name || user?.username || 'admin'}
                </span>
                <DownOutlined style={{ fontSize: 10 }} className="pc-text-faint" />
              </button>
            </Dropdown>
          </div>
        </Header>

        <Content
          style={{
            padding: '18px 22px 28px',
            minHeight: 'calc(100vh - 48px)',
            overflowX: 'hidden',
            background: 'transparent'
          }}
        >
          <Outlet />
        </Content>
      </AntLayout>

      {/* Global Search Modal */}
      <Modal
        title="全站检索"
        width={560}
        open={searchOpen}
        onCancel={() => setSearchOpen(false)}
        footer={null}
      >
        <div className="space-y-3 pt-1">
          <Input
            autoFocus
            size="large"
            prefix={<IconSearchLens size={14} className="pc-text-muted" />}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            allowClear
          />

          <div className="max-h-[380px] space-y-2.5 overflow-y-auto">
            {searchResults.matchedClusters.length === 0 &&
            searchResults.matchedListeners.length === 0 &&
            searchResults.matchedPools.length === 0 ? (
              <div
                className="rounded-[10px] border py-10 text-center text-[12.5px] pc-text-muted"
                style={{ borderColor: 'var(--pc-border)' }}
              >
                无匹配结果
              </div>
            ) : (
              <>
                {searchResults.matchedClusters.length > 0 && (
                  <div
                    className="overflow-hidden rounded-[10px] border"
                    style={{ borderColor: 'var(--pc-border)' }}
                  >
                    <div
                      className="px-3.5 py-2 text-[11.5px] font-semibold pc-text-muted"
                      style={{
                        background: 'var(--pc-surface-subtle)',
                        borderBottom: '1px solid var(--pc-border-subtle)'
                      }}
                    >
                      负载均衡实例 ({searchResults.matchedClusters.length})
                    </div>
                    <div>
                      {searchResults.matchedClusters.map((cl) => (
                        <button
                          key={cl.id}
                          type="button"
                          onClick={() => {
                            setSearchOpen(false)
                            navigate(`/load-balancers/${cl.id}?tab=listeners`)
                          }}
                          className="pc-search-item flex w-full cursor-pointer items-center justify-between border-0 px-3.5 py-2.5 text-left"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-semibold pc-text-brand">{cl.name}</span>
                              <SoftTag
                                tone={cl.engine === 'nginx' ? 'green' : 'blue'}
                                className="mono-num"
                              >
                                {cl.detected_engine_version ||
                                  (cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
                              </SoftTag>
                            </div>
                            <div className="mono-num mt-0.5 text-[11.5px] pc-text-muted">
                              {cl.vip_address || '节点直连'} · {cl.listener_count} 监听 ·{' '}
                              {cl.pool_count} 后端组
                            </div>
                          </div>
                          <span className="mono-num text-[12px] pc-text-sec">
                            {cl.online_node_count}/{cl.node_count} 在线
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {searchResults.matchedListeners.length > 0 && (
                  <div
                    className="overflow-hidden rounded-[10px] border"
                    style={{ borderColor: 'var(--pc-border)' }}
                  >
                    <div
                      className="px-3.5 py-2 text-[11.5px] font-semibold pc-text-muted"
                      style={{
                        background: 'var(--pc-surface-subtle)',
                        borderBottom: '1px solid var(--pc-border-subtle)'
                      }}
                    >
                      监听端口 ({searchResults.matchedListeners.length})
                    </div>
                    <div>
                      {searchResults.matchedListeners.map((lr) => {
                        const cl = clusterMap[lr.cluster_id]
                        const host = resolveDisplayEndpointHost(
                          lr.bind_address,
                          cl?.keepalived_enabled ? cl.vip_address : undefined,
                          cl?.nodes[0]?.address
                        )
                        return (
                          <button
                            key={lr.id}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false)
                              navigate(`/load-balancers/${lr.cluster_id}?tab=listeners`)
                            }}
                            className="pc-search-item flex w-full cursor-pointer items-center justify-between border-0 px-3.5 py-2.5 text-left"
                          >
                            <div className="flex items-center gap-2">
                              <ProtocolTag protocol={lr.protocol} />
                              <span className="mono-num font-bold pc-text">:{lr.bind_port}</span>
                              <span className="font-medium pc-text">{lr.name}</span>
                              <span className="mono-num text-[11.5px] pc-text-muted">{host}</span>
                            </div>
                            <span className="text-[12px] pc-text-brand">{cl?.name || '-'}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {searchResults.matchedPools.length > 0 && (
                  <div
                    className="overflow-hidden rounded-[10px] border"
                    style={{ borderColor: 'var(--pc-border)' }}
                  >
                    <div
                      className="px-3.5 py-2 text-[11.5px] font-semibold pc-text-muted"
                      style={{
                        background: 'var(--pc-surface-subtle)',
                        borderBottom: '1px solid var(--pc-border-subtle)'
                      }}
                    >
                      后端服务器组 ({searchResults.matchedPools.length})
                    </div>
                    <div>
                      {searchResults.matchedPools.map((p) => {
                        const cl = clusterMap[p.cluster_id]
                        const h = getPoolHealthStats(p)
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false)
                              navigate(`/load-balancers/${p.cluster_id}?tab=pools`)
                            }}
                            className="pc-search-item flex w-full cursor-pointer items-center justify-between border-0 px-3.5 py-2.5 text-left"
                          >
                            <div className="flex items-center gap-2">
                              <ProtocolTag protocol={p.protocol} />
                              <span className="mono-num font-semibold pc-text">{p.name}</span>
                              <span className="mono-num text-[11.5px] pc-text-muted">
                                {h.healthy}/{h.total}
                              </span>
                            </div>
                            <span className="text-[12px] pc-text-brand">{cl?.name || '-'}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Modal>
    </AntLayout>
  )
}
