import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { DownOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Switch,
  Table
} from 'antd'
import type { MenuProps } from 'antd'
import { api } from '../api/client'
import {
  XConsoleFootbar,
  XConsolePageHeader,
  XConsoleSearchGroup,
  XConsoleStatus,
  XConsoleUtilityButtons,
  exportRowsToCsv,
  formatClusterCode
} from '../components/xconsole/XConsoleWidgets'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { LBClusterItem, PortMetricsResponse } from '../types'

export const LoadBalancersPage: React.FC = () => {
  const { message, modal } = AntdApp.useApp()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { hasPerm } = useAuth()
  const { clusters, refreshClusters, loading } = useCluster()

  const canCreateLB = hasPerm('lb:create')
  const canDeleteLB = hasPerm('lb:delete')
  const canManageNode = hasPerm('node:manage')

  const [engineFilter, setEngineFilter] = useState<'all' | 'haproxy' | 'nginx'>('all')
  const [searchField, setSearchField] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [probingId, setProbingId] = useState<number | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [metricsData, setMetricsData] = useState<PortMetricsResponse | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createForm] = Form.useForm()

  const [editCluster, setEditCluster] = useState<LBClusterItem | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  const [editForm] = Form.useForm()
  const watchEditKa = Form.useWatch('keepalived_enabled', editForm) ?? false

  const loadInstanceMetrics = useCallback(async () => {
    try {
      const res = await api.get<PortMetricsResponse>('/metrics/ports', {
        params: { range: '1h' }
      })
      setMetricsData(res.data)
    } catch {
      // ignore telemetry error
    }
  }, [])

  useEffect(() => {
    loadInstanceMetrics()
  }, [loadInstanceMetrics])

  useEffect(() => {
    if (searchParams.get('create') === '1' && canCreateLB) {
      createForm.resetFields()
      setCreateOpen(true)
      const next = new URLSearchParams(searchParams)
      next.delete('create')
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, canCreateLB, createForm, setSearchParams])

  const handleRefreshAll = async () => {
    await Promise.all([refreshClusters(), loadInstanceMetrics()])
  }

  const getClusterVips = (cl: LBClusterItem): string[] => {
    if (cl.keepalived_enabled) {
      if (cl.vip_addresses && cl.vip_addresses.length > 0) return cl.vip_addresses
      if (cl.vip_address) return [`${cl.vip_address}/${cl.vip_cidr}`]
    }
    return []
  }

  const filteredClusters = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return clusters.filter((c) => {
      if (engineFilter !== 'all' && c.engine !== engineFilter) return false
      if (!kw) return true
      const code = formatClusterCode(c.engine, c.id).toLowerCase()
      const vips = getClusterVips(c).join(' ').toLowerCase()
      const nodeIps = c.nodes.map((n) => `${n.name} ${n.address}`).join(' ').toLowerCase()
      if (searchField === 'name') return c.name.toLowerCase().includes(kw) || code.includes(kw)
      if (searchField === 'vip') return vips.includes(kw)
      if (searchField === 'node') return nodeIps.includes(kw)
      return (
        c.name.toLowerCase().includes(kw) ||
        code.includes(kw) ||
        vips.includes(kw) ||
        nodeIps.includes(kw) ||
        (c.environment || '').toLowerCase().includes(kw)
      )
    })
  }, [clusters, engineFilter, searchField, keyword])

  const pagedClusters = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filteredClusters.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filteredClusters.slice(start, start + pageSize)
  }, [filteredClusters, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filteredClusters.map((c) => c.id))
    setSelectedRowKeys((prev) => prev.filter((k) => validIds.has(Number(k))))
  }, [filteredClusters])

  const handleProbe = async (id: number) => {
    setProbingId(id)
    try {
      await api.post(`/clusters/${id}/probe`)
      message.success('实例巡检完成')
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const handleSyncRemote = async (cl: LBClusterItem) => {
    setProbingId(cl.id)
    try {
      const res = await api.post<{
        vip_address: string
        created_pools: number
        created_listeners: number
      }>(`/clusters/${cl.id}/sync-remote`)
      const d = res.data
      message.success(
        `同步完成：VIP ${d.vip_address || '-'}，新增 ${d.created_listeners} 监听 / ${d.created_pools} 服务器组`
      )
      await handleRefreshAll()
    } finally {
      setProbingId(null)
    }
  }

  const handleBatchAction = async (kind: 'probe' | 'sync', targetIds?: number[]) => {
    const ids = targetIds || selectedRowKeys.map((k) => Number(k))
    if (ids.length === 0) return
    setBatchBusy(true)
    try {
      if (kind === 'probe') {
        await Promise.all(ids.map((id) => api.post(`/clusters/${id}/probe`)))
        message.success(`已完成 ${ids.length} 个实例巡检`)
      } else {
        await Promise.all(ids.map((id) => api.post(`/clusters/${id}/sync-remote`)))
        message.success(`已完成 ${ids.length} 个实例配置同步`)
      }
      setSelectedRowKeys([])
      await handleRefreshAll()
    } finally {
      setBatchBusy(false)
    }
  }

  const handleDelete = (cl: LBClusterItem) => {
    modal.confirm({
      title: `确认删除实例 ${cl.name}？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.delete(`/clusters/${cl.id}`)
        message.success('实例已删除')
        setSelectedRowKeys((prev) => prev.filter((k) => Number(k) !== cl.id))
        await handleRefreshAll()
      }
    })
  }

  const handleCreateFinish = async () => {
    const values = await createForm.validateFields()
    setCreating(true)
    try {
      const res = await api.post<LBClusterItem>('/clusters', {
        ...values,
        environment: (values.environment || '').trim()
      })
      message.success('实例已创建')
      setCreateOpen(false)
      createForm.resetFields()
      await handleRefreshAll()
      navigate(`/load-balancers/${res.data.id}?tab=nodes`)
    } finally {
      setCreating(false)
    }
  }

  const handleEditFinish = async (values: any) => {
    if (!editCluster) return
    setEditSaving(true)
    try {
      const rawVipsText = String(values.vip_addresses_text || '').trim()
      const vipList = rawVipsText
        ? rawVipsText
            .split(/[\s,;，；]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      const payload: Record<string, any> = {
        name: (values.name || '').trim(),
        environment: (values.environment || '').trim(),
        description: values.description || '',
        keepalived_enabled: Boolean(values.keepalived_enabled),
        vip_addresses: vipList,
        vrrp_router_id: values.vrrp_router_id,
        vrrp_interface: (values.vrrp_interface || 'eth0').trim()
      }
      if (values.vrrp_auth_pass && String(values.vrrp_auth_pass).trim()) {
        payload.vrrp_auth_pass = String(values.vrrp_auth_pass).trim()
      }
      const res = await api.put(`/clusters/${editCluster.id}`, payload)
      const ar = res.data?.apply_result
      if (ar && ar.applied === false && ar.status !== 'no_nodes') {
        message.warning(ar.message || '实例信息已保存，但底层配置同步失败')
      } else {
        message.success(ar?.message || '实例信息已保存并同步生效')
      }
      setEditCluster(null)
      await handleRefreshAll()
    } finally {
      setEditSaving(false)
    }
  }

  const handleExportCsv = () => {
    exportRowsToCsv(
      'openlb_instances',
      ['实例ID', '实例名称', '引擎版本', 'VIP列表', '集群节点', '高可用模式', '监听数', '服务器组数', '状态'],
      filteredClusters.map((c) => [
        formatClusterCode(c.engine, c.id),
        c.name,
        c.detected_engine_version || c.engine.toUpperCase(),
        getClusterVips(c).join('; ') || '-',
        c.nodes
          .map((n) => `${n.address}(${c.keepalived_enabled ? (n.vip_holder ? '主' : '备') : '独立'})`)
          .join('; ') || '-',
        c.keepalived_enabled ? `Keepalived (VRID ${c.vrrp_router_id})` : '单机/独立',
        c.listener_count,
        c.pool_count,
        c.node_count > 0 && c.online_node_count === c.node_count ? '运行中' : '节点异常'
      ])
    )
  }

  const buildMoreMenu = (cl: LBClusterItem): MenuProps['items'] => [
    ...(canManageNode
      ? [
          {
            key: 'probe',
            label: probingId === cl.id ? '巡检中...' : '立即巡检',
            onClick: () => handleProbe(cl.id)
          }
        ]
      : []),
    ...(canCreateLB
      ? [
          {
            key: 'edit',
            label: '编辑实例与高可用',
            onClick: () => {
              const vips = getClusterVips(cl)
              setEditCluster(cl)
              editForm.resetFields()
              editForm.setFieldsValue({
                name: cl.name,
                environment: cl.environment,
                description: cl.description,
                keepalived_enabled: cl.keepalived_enabled,
                vip_addresses_text: vips.join('\n'),
                vrrp_router_id: cl.vrrp_router_id || 51,
                vrrp_interface: cl.vrrp_interface || 'eth0',
                vrrp_auth_pass: ''
              })
            }
          }
        ]
      : []),
    {
      key: 'topology',
      label: '查看流量拓扑',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=topology`)
    },
    {
      key: 'releases',
      label: '配置文件比对',
      onClick: () => navigate(`/load-balancers/${cl.id}?tab=releases`)
    },
    ...(canDeleteLB
      ? [
          { type: 'divider' as const },
          {
            key: 'delete',
            label: '删除实例',
            onClick: () => handleDelete(cl)
          }
        ]
      : [])
  ]

  const pageIds = pagedClusters.map((c) => c.id)
  const allChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminate =
    !allChecked && pageIds.some((id) => selectedRowKeys.includes(id))

  return (
    <div>
      <XConsolePageHeader crumb="实例" title="实例" />

      {/* Left-Aligned XConsole Toolbar */}
      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canCreateLB && (
            <Button
              type="primary"
              onClick={() => {
                createForm.resetFields()
                setCreateOpen(true)
              }}
            >
              创建实例
            </Button>
          )}

          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '实例名称' },
              { value: 'vip', label: '虚拟IP' },
              { value: 'node', label: '节点IP' }
            ]}
            fieldValue={searchField}
            onFieldChange={setSearchField}
            value={keyword}
            onChange={(v) => {
              setKeyword(v)
              setPage(1)
            }}
          />

          <Select
            value={engineFilter}
            onChange={(v) => {
              setEngineFilter(v)
              setPage(1)
            }}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '引擎类型: 全部' },
              { value: 'haproxy', label: 'HAProxy' },
              { value: 'nginx', label: 'Nginx' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={handleRefreshAll}
          refreshing={loading}
          onExport={handleExportCsv}
          extra={
            canManageNode &&
            filteredClusters.length > 0 && (
              <Button
                loading={batchBusy}
                onClick={() => handleBatchAction('probe', filteredClusters.map((c) => c.id))}
              >
                全量巡检
              </Button>
            )
          }
        />
      </div>

      {/* Pure XConsole Flat Instances Table */}
      <Table<LBClusterItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        rowSelection={{
          selectedRowKeys,
          onChange: (keys) => setSelectedRowKeys(keys)
        }}
        dataSource={pagedClusters}
        columns={[
          {
            title: '实例ID/名称',
            render: (_, cl) => (
              <div>
                <Link
                  to={`/load-balancers/${cl.id}`}
                  className="xc-link mono-num whitespace-nowrap"
                >
                  {formatClusterCode(cl.engine, cl.id)}
                </Link>
                <div className="xc-cell-sub whitespace-nowrap">
                  {cl.name}
                  {cl.environment ? ` (${cl.environment})` : ''}
                </div>
              </div>
            )
          },
          {
            title: '引擎版本',
            render: (_, cl) => (
              <span className="whitespace-nowrap">
                {cl.detected_engine_version || (cl.engine === 'haproxy' ? 'HAProxy' : 'Nginx')}
              </span>
            )
          },
          {
            title: '虚拟服务地址 (VIP)',
            render: (_, cl) => {
              const vips = getClusterVips(cl)
              if (vips.length === 0) {
                return (
                  <span className="mono-num whitespace-nowrap">
                    {cl.nodes[0]?.address ? `${cl.nodes[0].address} (直连)` : '-'}
                  </span>
                )
              }
              return (
                <div className="space-y-0.5 mono-num">
                  {vips.map((v) => (
                    <div key={v} className="whitespace-nowrap">
                      {v} (私)
                    </div>
                  ))}
                </div>
              )
            }
          },
          {
            title: '集群节点',
            render: (_, cl) => {
              if (cl.nodes.length === 0) {
                return <span style={{ color: 'var(--pc-text-muted)' }}>未接入节点</span>
              }
              return (
                <div className="space-y-0.5 mono-num">
                  {cl.nodes.map((n) => {
                    const roleText = cl.keepalived_enabled
                      ? n.vip_holder
                        ? '主'
                        : '备'
                      : '独立'
                    return (
                      <div key={n.id} className="whitespace-nowrap">
                        {n.address} ({roleText}
                        {n.status !== 'online' ? '·离线' : ''})
                      </div>
                    )
                  })}
                </div>
              )
            }
          },
          {
            title: '高可用',
            render: (_, cl) =>
              cl.keepalived_enabled ? (
                <div className="whitespace-nowrap">
                  <div>Keepalived</div>
                  <div className="xc-cell-sub mono-num">VRID {cl.vrrp_router_id}</div>
                </div>
              ) : (
                <span className="whitespace-nowrap">单机模式</span>
              )
          },
          {
            title: '状态',
            render: (_, cl) => {
              if (cl.node_count === 0) return <XConsoleStatus kind="off" text="待接入" />
              if (cl.online_node_count === cl.node_count) {
                return <XConsoleStatus kind="ok" text="运行中" />
              }
              if (cl.online_node_count > 0) {
                return (
                  <XConsoleStatus
                    kind="warn"
                    text={`异常 (${cl.online_node_count}/${cl.node_count})`}
                  />
                )
              }
              return <XConsoleStatus kind="err" text="离线" />
            }
          },
          {
            title: '监听',
            render: (_, cl) => (
              <Link to={`/load-balancers/${cl.id}?tab=listeners`} className="xc-link mono-num">
                {cl.listener_count}
              </Link>
            )
          },
          {
            title: '服务器组',
            render: (_, cl) => (
              <Link to={`/load-balancers/${cl.id}?tab=pools`} className="xc-link mono-num">
                {cl.pool_count}
              </Link>
            )
          },
          {
            title: '连接 / 带宽',
            render: (_, cl) => {
              const m = metricsData?.instances?.[String(cl.id)]
              const bw = m ? m.in_mbps + m.out_mbps : 0
              const conns = m
                ? m.active_conns
                : cl.nodes.reduce((s, n) => s + (n.active_conns || 0), 0)
              return (
                <div className="mono-num whitespace-nowrap">
                  <div>{conns} 连接</div>
                  <div className="xc-cell-sub">{bw.toFixed(2)} Mbps</div>
                </div>
              )
            }
          },
          {
            title: '操作',
            render: (_, cl) => (
              <div className="xc-actions">
                <Link to={`/load-balancers/${cl.id}?tab=listeners`} className="xc-link">
                  监听管理
                </Link>
                <i className="xc-sep">|</i>
                <Link to={`/load-balancers/${cl.id}?tab=nodes`} className="xc-link">
                  节点管理
                </Link>
                {canManageNode && cl.node_count > 0 && (
                  <>
                    <i className="xc-sep">|</i>
                    <button
                      type="button"
                      className="xc-link"
                      disabled={probingId === cl.id}
                      onClick={() => handleSyncRemote(cl)}
                    >
                      {probingId === cl.id ? '同步中...' : '同步配置'}
                    </button>
                  </>
                )}
                <i className="xc-sep">|</i>
                <Dropdown menu={{ items: buildMoreMenu(cl) }} trigger={['click']}>
                  <button type="button" className="xc-link inline-flex items-center gap-1">
                    <span>更多</span>
                    <DownOutlined style={{ fontSize: 9 }} />
                  </button>
                </Dropdown>
              </div>
            )
          }
        ]}
      />

      {/* Flush Bottom Batch & Pagination Bar */}
      <XConsoleFootbar
        total={filteredClusters.length}
        page={page}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        selectable
        allChecked={allChecked}
        indeterminate={indeterminate}
        onToggleAll={(checked) => {
          if (checked) {
            setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...pageIds])))
          } else {
            setSelectedRowKeys(selectedRowKeys.filter((k) => !pageIds.includes(Number(k))))
          }
        }}
        batchActions={
          canManageNode && (
            <>
              <Button
                size="small"
                disabled={selectedRowKeys.length === 0}
                loading={batchBusy}
                onClick={() => handleBatchAction('probe')}
              >
                批量巡检
              </Button>
              <Button
                size="small"
                disabled={selectedRowKeys.length === 0}
                loading={batchBusy}
                onClick={() => handleBatchAction('sync')}
              >
                批量同步配置
              </Button>
            </>
          )
        }
      />

      {/* Create Instance Modal */}
      <Modal
        title="创建实例"
        width={460}
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={handleCreateFinish}
        confirmLoading={creating}
        okText="确定"
        cancelText="取消"
      >
        <Form
          form={createForm}
          layout="vertical"
          initialValues={{ engine: 'haproxy', environment: '' }}
          style={{ paddingTop: 8 }}
        >
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="实例名称"
              name="name"
              rules={[{ required: true, message: '请填写实例名称' }]}
            >
              <Input />
            </Form.Item>
            <Form.Item label="业务分组" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="负载均衡引擎" name="engine" rules={[{ required: true }]}>
            <Select
              options={[
                { value: 'haproxy', label: 'HAProxy' },
                { value: 'nginx', label: 'Nginx' }
              ]}
            />
          </Form.Item>
          <Form.Item label="备注说明" name="description" style={{ marginBottom: 0 }}>
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      {/* Edit Instance Drawer */}
      <Drawer
        title={editCluster ? `编辑实例：${editCluster.name}` : '编辑实例'}
        width={500}
        open={editCluster !== null}
        onClose={() => setEditCluster(null)}
        footer={
          <>
            <Button type="primary" loading={editSaving} onClick={() => editForm.submit()}>
              保存并同步
            </Button>
            <Button onClick={() => setEditCluster(null)}>取消</Button>
          </>
        }
      >
        <Form form={editForm} layout="vertical" onFinish={handleEditFinish}>
          <div className="grid grid-cols-2 gap-x-4">
            <Form.Item
              label="实例名称"
              name="name"
              rules={[
                { required: true, message: '请填写实例名称' },
                {
                  validator: async (_, val) => {
                    const clean = String(val || '').trim().toLowerCase()
                    if (!clean) return
                    const dup = clusters.find(
                      (c) => c.id !== editCluster?.id && c.name.trim().toLowerCase() === clean
                    )
                    if (dup) throw new Error(`实例名称「${dup.name}」已存在`)
                  }
                }
              ]}
            >
              <Input />
            </Form.Item>
            <Form.Item label="业务分组" name="environment">
              <Input />
            </Form.Item>
          </div>
          <Form.Item label="备注说明" name="description">
            <Input />
          </Form.Item>

          <div
            className="space-y-3 rounded-[2px] border p-3.5"
            style={{ borderColor: 'var(--pc-border)', background: 'var(--pc-surface-subtle)' }}
          >
            <Form.Item
              label="启用 Keepalived VRRP 高可用"
              name="keepalived_enabled"
              valuePropName="checked"
              style={{ marginBottom: 4 }}
            >
              <Switch size="small" />
            </Form.Item>

            {watchEditKa && (
              <>
                <Form.Item
                  label="虚拟服务地址 VIP 列表（每行一条 IP/掩码）"
                  name="vip_addresses_text"
                  rules={[{ required: true, whitespace: true, message: '启用 Keepalived 时至少需配置一个 VIP 地址' }]}
                  style={{ marginBottom: 8 }}
                >
                  <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} className="mono-num" />
                </Form.Item>
                <div className="grid grid-cols-2 gap-x-4">
                  <Form.Item label="VRRP Router ID (1-255)" name="vrrp_router_id" style={{ marginBottom: 8 }}>
                    <InputNumber min={1} max={255} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                  <Form.Item label="绑定网卡接口" name="vrrp_interface" style={{ marginBottom: 8 }}>
                    <Input className="mono-num" />
                  </Form.Item>
                </div>
                <Form.Item label="VRRP 认证密码（留空保持不变）" name="vrrp_auth_pass" style={{ marginBottom: 0 }}>
                  <Input.Password />
                </Form.Item>
              </>
            )}
          </div>
        </Form>
      </Drawer>
    </div>
  )
}
