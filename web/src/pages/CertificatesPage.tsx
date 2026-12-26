import React, { useEffect, useMemo, useRef, useState } from 'react'
import { DownOutlined, FolderOpenOutlined } from '@ant-design/icons'
import {
  App as AntdApp,
  Button,
  Drawer,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Switch,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import { SkylineCodeDiff } from '../components/skyline/SkylineCodeDiff'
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
import type { SSLCertificateItem } from '../types'

const SOURCE_LABELS: Record<string, string> = {
  quick_issued: '一键签发',
  self_signed: '自定义签发',
  upload: '文件上传',
  manual: 'PEM 导入'
}

const formatCertCode = (id: number) => `cert-${String(id).padStart(3, '0')}`

export const CertificatesPage: React.FC = () => {
  const { message, modal } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canWrite = hasPerm('cert:manage')
  const { allClusters } = useCluster()

  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [loading, setLoading] = useState(false)
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [searchField, setSearchField] = useState<string>('all')
  const [keyword, setKeyword] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<number[]>([])
  const [batchDeleting, setBatchDeleting] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [quickOpen, setQuickOpen] = useState(false)
  const [quickMode, setQuickMode] = useState<'cluster' | 'domain'>('cluster')
  const [quickIssuing, setQuickIssuing] = useState(false)
  const [quickForm] = Form.useForm()

  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadTab, setUploadTab] = useState<'file' | 'paste'>('file')
  const [uploading, setUploading] = useState(false)
  const [certFile, setCertFile] = useState<File | null>(null)
  const [keyFile, setKeyFile] = useState<File | null>(null)
  const [chainFile, setChainFile] = useState<File | null>(null)
  const [fileCertName, setFileCertName] = useState('')
  const certInputRef = useRef<HTMLInputElement | null>(null)
  const keyInputRef = useRef<HTMLInputElement | null>(null)
  const chainInputRef = useRef<HTMLInputElement | null>(null)
  const [pasteForm] = Form.useForm()

  const [selfOpen, setSelfOpen] = useState(false)
  const [selfIssuing, setSelfIssuing] = useState(false)
  const [selfForm] = Form.useForm()

  const [rotateCert, setRotateCert] = useState<SSLCertificateItem | null>(null)
  const [rotating, setRotating] = useState(false)
  const [rotateForm] = Form.useForm()

  const [syncCert, setSyncCert] = useState<SSLCertificateItem | null>(null)
  const [syncClusterId, setSyncClusterId] = useState<number | undefined>(undefined)
  const [syncing, setSyncing] = useState(false)
  const [syncOutput, setSyncOutput] = useState('')

  const loadCerts = async () => {
    setLoading(true)
    try {
      const res = await api.get<SSLCertificateItem[]>('/certificates')
      setCerts(res.data)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCerts()
  }, [])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return certs.filter((c) => {
      if (sourceFilter !== 'all') {
        if (sourceFilter === 'upload') {
          if (c.source !== 'upload' && c.source !== 'manual') return false
        } else if (c.source !== sourceFilter) {
          return false
        }
      }
      if (!kw) return true
      const code = formatCertCode(c.id)
      if (searchField === 'name') {
        return c.name.toLowerCase().includes(kw) || code.includes(kw)
      }
      if (searchField === 'domain') {
        return (c.domains || '').toLowerCase().includes(kw)
      }
      return (
        code.includes(kw) ||
        c.name.toLowerCase().includes(kw) ||
        (c.domains || '').toLowerCase().includes(kw) ||
        (c.issuer || '').toLowerCase().includes(kw)
      )
    })
  }, [certs, sourceFilter, searchField, keyword])

  const pagedCerts = useMemo(() => {
    const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    const validIds = new Set(filtered.map((c) => c.id))
    setSelectedRowKeys((prev) => prev.filter((id) => validIds.has(id)))
  }, [filtered])

  const openQuickModal = () => {
    const defaultMode = allClusters.length > 0 ? 'cluster' : 'domain'
    setQuickMode(defaultMode)
    quickForm.resetFields()
    quickForm.setFieldsValue({
      cluster_id: allClusters[0]?.id,
      domain_or_ip: '',
      auto_sync: allClusters.length > 0
    })
    setQuickOpen(true)
  }

  const handleQuickIssue = async () => {
    const values = await quickForm.validateFields()
    setQuickIssuing(true)
    try {
      const payload: Record<string, any> = { valid_days: 3650 }
      if (quickMode === 'cluster') {
        payload.cluster_id = values.cluster_id || null
        payload.auto_sync = Boolean(values.auto_sync && values.cluster_id)
      } else {
        payload.domain_or_ip = (values.domain_or_ip || '').trim()
        payload.cluster_id = values.sync_cluster_id || null
        payload.auto_sync = Boolean(values.sync_cluster_id)
      }

      const res = await api.post<any>('/certificates/quick-issue', payload)
      if (res.data.sync_result) {
        setSyncOutput(JSON.stringify(res.data.sync_result, null, 2))
        const results = res.data.sync_result?.results || []
        const failedCnt = results.filter((r: any) => !r.ok).length
        if (failedCnt > 0) {
          message.warning(`证书已签发：${res.data.name}，但 ${failedCnt} 台节点下发失败，请查看回显`)
        } else {
          message.success(`已签发并同步：${res.data.name}`)
        }
      } else {
        message.success(`已签发：${res.data.name}`)
      }
      setQuickOpen(false)
      await loadCerts()
    } finally {
      setQuickIssuing(false)
    }
  }

  const openUploadDrawer = () => {
    setCertFile(null)
    setKeyFile(null)
    setChainFile(null)
    setFileCertName('')
    pasteForm.resetFields()
    setUploadTab('file')
    setUploadOpen(true)
  }

  const handleUploadSubmit = async () => {
    if (uploadTab === 'file') {
      if (!certFile) {
        message.warning('请选择证书文件')
        return
      }
      setUploading(true)
      try {
        const fd = new FormData()
        fd.append('cert_file', certFile)
        if (keyFile) fd.append('key_file', keyFile)
        if (chainFile) fd.append('chain_file', chainFile)
        fd.append('name', fileCertName.trim())
        await api.post('/certificates/upload-file', fd, {
          headers: { 'Content-Type': 'multipart/form-data' }
        })
        message.success('证书已上传')
        setUploadOpen(false)
        await loadCerts()
      } finally {
        setUploading(false)
      }
    } else {
      const values = await pasteForm.validateFields()
      setUploading(true)
      try {
        await api.post('/certificates/upload', values)
        message.success('证书已入库')
        setUploadOpen(false)
        pasteForm.resetFields()
        await loadCerts()
      } finally {
        setUploading(false)
      }
    }
  }

  const onSelfSigned = async (values: any) => {
    setSelfIssuing(true)
    try {
      await api.post('/certificates/self-signed', values)
      message.success('证书已签发')
      setSelfOpen(false)
      selfForm.resetFields()
      await loadCerts()
    } finally {
      setSelfIssuing(false)
    }
  }

  const handleRotateCert = async (values: any) => {
    if (!rotateCert) return
    setRotating(true)
    try {
      const res = await api.put(`/certificates/${rotateCert.id}`, {
        cert_pem: values.cert_pem,
        key_pem: values.key_pem,
        chain_pem: values.chain_pem || '',
        auto_sync: Boolean(values.auto_sync)
      })
      const syncResults = res.data?.sync_results || []
      if (syncResults.length > 0) {
        setSyncOutput(JSON.stringify(syncResults, null, 2))
      }
      const hasFail = syncResults.some((sr: any) => (sr.results || []).some((n: any) => !n.ok))
      if (hasFail) {
        message.warning('证书已更新入库，但部分节点热重载失败，请查看下方分发回显')
      } else {
        message.success('证书已轮换更新并同步至关联实例')
      }
      setRotateCert(null)
      rotateForm.resetFields()
      await loadCerts()
    } finally {
      setRotating(false)
    }
  }

  const onSyncCluster = async () => {
    if (!syncCert) return
    if (!syncClusterId) {
      message.warning('请先选择要分发的目标负载均衡实例')
      return
    }
    setSyncing(true)
    try {
      const res = await api.post(`/certificates/${syncCert.id}/sync/${syncClusterId}`)
      setSyncOutput(JSON.stringify(res.data, null, 2))
      const results = res.data?.results || []
      const failedNodes = results.filter((r: any) => !r.ok)
      setSyncCert(null)
      if (results.length === 0) {
        message.warning('目标实例尚未接入任何节点')
      } else if (failedNodes.length > 0) {
        message.error(`分发部分失败（${failedNodes.length}/${results.length} 台失败），请查看下方回显`)
      } else {
        message.success(`证书已成功分发并重载 ${results.length} 台节点`)
      }
    } finally {
      setSyncing(false)
    }
  }

  const handleDownload = async (cert: SSLCertificateItem, kind: 'combined' | 'crt' | 'key') => {
    const res = await api.get<string>(`/certificates/${cert.id}/download`, {
      params: { kind },
      responseType: 'blob' as any
    })
    const ext = kind === 'crt' ? 'crt' : kind === 'key' ? 'key' : 'pem'
    const url = window.URL.createObjectURL(new Blob([res.data]))
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `${cert.name}.${ext}`)
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.URL.revokeObjectURL(url)
  }

  const onDelete = async (id: number, force = false) => {
    try {
      await api.delete(`/certificates/${id}`, {
        params: force ? { force: true } : undefined,
        ...(force ? {} : { _silentError: true })
      } as any)
      message.success('证书已删除')
      setSelectedRowKeys((prev) => prev.filter((k) => k !== id))
      await loadCerts()
    } catch (err: any) {
      if (!force && err?.response?.status === 409) {
        const detail = err?.response?.data?.detail || '该证书正被监听引用'
        modal.confirm({
          title: '证书正被监听引用',
          content: `${detail}。是否强制解绑（关联的运行中 HTTPS 监听将自动安全停止）并删除该证书？`,
          okText: '强制解绑并删除',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => onDelete(id, true)
        })
        return
      }
      if (!force) {
        message.error(err?.response?.data?.detail || '删除证书失败')
      }
    }
  }

  const handleBatchDelete = async () => {
    if (selectedRowKeys.length === 0) return
    setBatchDeleting(true)
    let okCount = 0
    try {
      for (const id of selectedRowKeys) {
        await api.delete(`/certificates/${id}`)
        okCount += 1
      }
      message.success(`已批量删除 ${okCount} 张证书`)
      setSelectedRowKeys([])
    } finally {
      setBatchDeleting(false)
      await loadCerts()
    }
  }

  const handleExport = () => {
    exportRowsToCsv(
      'openlb_ssl_certificates',
      ['证书ID', '证书名称', '绑定域名/IP', '颁发机构', '来源类型', '到期时间', '剩余天数'],
      filtered.map((c) => [
        formatCertCode(c.id),
        c.name,
        c.domains || '-',
        c.issuer || '-',
        SOURCE_LABELS[c.source] || c.source,
        c.not_after ? c.not_after.slice(0, 10) : '-',
        c.days_remaining ?? '-'
      ])
    )
  }

  const pageIds = pagedCerts.map((c) => c.id)
  const allPageChecked = pageIds.length > 0 && pageIds.every((id) => selectedRowKeys.includes(id))
  const indeterminatePage =
    pageIds.some((id) => selectedRowKeys.includes(id)) && !allPageChecked

  return (
    <div>
      <XConsolePageHeader crumb="SSL 证书" title="SSL 证书" />

      <div className="xc-toolbar">
        <div className="xc-toolbar-left">
          {canWrite && (
            <>
              <Button type="primary" onClick={openQuickModal}>
                一键签发证书
              </Button>
              <Button onClick={openUploadDrawer}>上传证书</Button>
              <Button
                onClick={() => {
                  selfForm.resetFields()
                  selfForm.setFieldsValue({ valid_days: 3650 })
                  setSelfOpen(true)
                }}
              >
                自定义签发
              </Button>
            </>
          )}

          <XConsoleSearchGroup
            fields={[
              { value: 'all', label: '模糊搜索' },
              { value: 'name', label: '证书名称' },
              { value: 'domain', label: '绑定域名' }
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
            value={sourceFilter}
            onChange={(v) => {
              setSourceFilter(v)
              setPage(1)
            }}
            style={{ width: 132 }}
            options={[
              { value: 'all', label: '全部来源' },
              { value: 'quick_issued', label: '一键签发' },
              { value: 'upload', label: '外部上传' },
              { value: 'self_signed', label: '自定义签发' }
            ]}
          />
        </div>

        <XConsoleUtilityButtons
          onRefresh={loadCerts}
          refreshing={loading}
          onExport={handleExport}
        />
      </div>

      <Table<SSLCertificateItem>
        rowKey="id"
        loading={loading}
        pagination={false}
        dataSource={pagedCerts}
        locale={{ emptyText: '暂无 SSL 证书' }}
        rowSelection={
          canWrite
            ? {
                selectedRowKeys,
                onChange: (keys) => setSelectedRowKeys(keys as number[])
              }
            : undefined
        }
        columns={[
          {
            title: '证书ID/名称',
            width: 210,
            render: (_, r) => (
              <div>
                <div className="mono-num" style={{ color: 'var(--pc-brand)' }}>
                  {formatCertCode(r.id)}
                </div>
                <div className="xc-cell-sub">{r.name}</div>
              </div>
            )
          },
          {
            title: '绑定域名 / IP (SAN)',
            dataIndex: 'domains',
            render: (v: string) => <span className="mono-num pc-text">{v || '-'}</span>
          },
          {
            title: '颁发机构',
            dataIndex: 'issuer',
            width: 170,
            ellipsis: true,
            render: (v: string) => <span className="pc-text-sec">{v || '-'}</span>
          },
          {
            title: '来源类型',
            dataIndex: 'source',
            width: 110,
            render: (v: string) => <span>{SOURCE_LABELS[v] || v}</span>
          },
          {
            title: '到期时间',
            dataIndex: 'not_after',
            width: 120,
            render: (v: string | null) => (
              <span className="mono-num pc-text-sec">{v ? v.slice(0, 10) : '-'}</span>
            )
          },
          {
            title: '状态',
            dataIndex: 'days_remaining',
            width: 165,
            render: (d: number | null) => {
              if (d === null) return <span className="pc-text-muted">-</span>
              if (d <= 0) return <XConsoleStatus kind="err" text="已过期" />
              if (d <= 30) return <XConsoleStatus kind="warn" text={`即将过期 (${d} 天)`} />
              return <XConsoleStatus kind="ok" text={`有效 (剩余 ${d} 天)`} />
            }
          },
          {
            title: '操作',
            width: 225,
            render: (_, r) =>
              canWrite ? (
                <div className="xc-actions">
                  <button
                    type="button"
                    className="xc-link"
                    onClick={() => {
                      setSyncCert(r)
                      setSyncClusterId(allClusters[0]?.id)
                    }}
                  >
                    分发
                  </button>
                  <i className="xc-sep">|</i>
                  <button
                    type="button"
                    className="xc-link"
                    onClick={() => {
                      setRotateCert(r)
                      rotateForm.resetFields()
                      rotateForm.setFieldsValue({ auto_sync: true })
                    }}
                  >
                    轮换更新
                  </button>
                  <i className="xc-sep">|</i>
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: 'pem',
                          label: '下载 .pem (HAProxy)',
                          onClick: () => handleDownload(r, 'combined')
                        },
                        {
                          key: 'crt',
                          label: '下载 .crt (Nginx)',
                          onClick: () => handleDownload(r, 'crt')
                        },
                        {
                          key: 'key',
                          label: '下载 .key 私钥',
                          onClick: () => handleDownload(r, 'key')
                        }
                      ]
                    }}
                  >
                    <button type="button" className="xc-link">
                      下载 <DownOutlined style={{ fontSize: 10 }} />
                    </button>
                  </Dropdown>
                  <i className="xc-sep">|</i>
                  <Popconfirm title="确认删除该证书？" onConfirm={() => onDelete(r.id)}>
                    <button type="button" className="xc-link">
                      删除
                    </button>
                  </Popconfirm>
                </div>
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
        selectable={canWrite}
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
          canWrite ? (
            <Popconfirm
              title={`确认批量删除选中的 ${selectedRowKeys.length} 张证书？`}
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

      {syncOutput && (
        <div className="mt-4">
          <SkylineCodeDiff title="证书分发回显" content={syncOutput} maxHeight={240} />
        </div>
      )}

      {/* One-Click Fast Certificate Modal */}
      <Modal
        title="一键签发证书"
        width={460}
        open={quickOpen}
        onCancel={() => setQuickOpen(false)}
        onOk={handleQuickIssue}
        confirmLoading={quickIssuing}
        okText="确定签发"
        cancelText="取消"
      >
        <div className="space-y-4 pt-2">
          <Radio.Group
            value={quickMode}
            onChange={(e) => setQuickMode(e.target.value)}
            optionType="button"
            buttonStyle="solid"
            size="small"
            options={[
              { value: 'cluster', label: '按实例自动签发' },
              { value: 'domain', label: '按域名 / IP 签发' }
            ]}
          />

          <Form form={quickForm} layout="vertical">
            {quickMode === 'cluster' ? (
              <>
                <Form.Item label="关联实例" name="cluster_id">
                  <Select
                    allowClear
                    options={allClusters.map((c) => ({
                      value: c.id,
                      label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'}${
                        c.vip_address ? ` · ${c.vip_address}` : ''
                      })`
                    }))}
                  />
                </Form.Item>
                {allClusters.length > 0 && (
                  <Form.Item
                    label="签发后立即同步至节点"
                    name="auto_sync"
                    valuePropName="checked"
                    style={{ marginBottom: 0 }}
                  >
                    <Switch size="small" />
                  </Form.Item>
                )}
              </>
            ) : (
              <>
                <Form.Item
                  label="域名或 IP"
                  name="domain_or_ip"
                  rules={[{ required: true, message: '请填写域名或 IP' }]}
                >
                  <Input className="mono-num" />
                </Form.Item>
                {allClusters.length > 0 && (
                  <Form.Item label="同步实例" name="sync_cluster_id" style={{ marginBottom: 0 }}>
                    <Select
                      allowClear
                      options={allClusters.map((c) => ({
                        value: c.id,
                        label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'})`
                      }))}
                    />
                  </Form.Item>
                )}
              </>
            )}
          </Form>
        </div>
      </Modal>

      {/* Upload Drawer */}
      <Drawer
        title="上传 SSL 证书"
        width={500}
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        footer={
          <>
            <Button type="primary" loading={uploading} onClick={handleUploadSubmit}>
              上传并保存
            </Button>
            <Button onClick={() => setUploadOpen(false)}>取消</Button>
          </>
        }
      >
        <Tabs
          activeKey={uploadTab}
          onChange={(k) => setUploadTab(k as 'file' | 'paste')}
          items={[
            {
              key: 'file',
              label: '文件上传',
              children: (
                <div className="space-y-4 pt-2">
                  <div>
                    <div className="mb-1.5 text-[12px] pc-text">证书文件 (.crt / .pem)</div>
                    <input
                      ref={certInputRef}
                      type="file"
                      accept=".crt,.pem,.cer,.cert"
                      className="hidden"
                      onChange={(e) => {
                        setCertFile(e.target.files?.[0] || null)
                        e.target.value = ''
                      }}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[2px] border border-dashed p-3"
                      style={{
                        borderColor: 'var(--pc-border-strong)',
                        background: 'var(--pc-surface-subtle)'
                      }}
                    >
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => certInputRef.current?.click()}
                      >
                        选择文件
                      </Button>
                      <span className="mono-num truncate text-[12px] pc-text-muted">
                        {certFile ? certFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] pc-text">私钥文件 (.key / .pem)</div>
                    <input
                      ref={keyInputRef}
                      type="file"
                      accept=".key,.pem"
                      className="hidden"
                      onChange={(e) => {
                        setKeyFile(e.target.files?.[0] || null)
                        e.target.value = ''
                      }}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[2px] border border-dashed p-3"
                      style={{
                        borderColor: 'var(--pc-border-strong)',
                        background: 'var(--pc-surface-subtle)'
                      }}
                    >
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => keyInputRef.current?.click()}
                      >
                        选择文件
                      </Button>
                      <span className="mono-num truncate text-[12px] pc-text-muted">
                        {keyFile ? keyFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] pc-text">中间证书链（可选）</div>
                    <input
                      ref={chainInputRef}
                      type="file"
                      accept=".pem,.crt,.cer,.ca-bundle"
                      className="hidden"
                      onChange={(e) => {
                        setChainFile(e.target.files?.[0] || null)
                        e.target.value = ''
                      }}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[2px] border border-dashed p-3"
                      style={{
                        borderColor: 'var(--pc-border-strong)',
                        background: 'var(--pc-surface-subtle)'
                      }}
                    >
                      <Button
                        icon={<FolderOpenOutlined />}
                        onClick={() => chainInputRef.current?.click()}
                      >
                        选择文件
                      </Button>
                      <span className="mono-num truncate text-[12px] pc-text-muted">
                        {chainFile ? chainFile.name : '未选择文件'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12px] pc-text">证书名称</div>
                    <Input value={fileCertName} onChange={(e) => setFileCertName(e.target.value)} />
                  </div>
                </div>
              )
            },
            {
              key: 'paste',
              label: 'PEM 文本导入',
              children: (
                <Form form={pasteForm} layout="vertical" className="pt-2">
                  <Form.Item label="证书名称" name="name" rules={[{ required: true }]}>
                    <Input />
                  </Form.Item>
                  <Form.Item label="证书公钥 (PEM)" name="cert_pem" rules={[{ required: true }]}>
                    <Input.TextArea rows={7} className="mono-num" />
                  </Form.Item>
                  <Form.Item label="私钥 (PEM)" name="key_pem" rules={[{ required: true }]}>
                    <Input.TextArea rows={7} className="mono-num" />
                  </Form.Item>
                </Form>
              )
            }
          ]}
        />
      </Drawer>

      {/* Custom Self-Signed Drawer */}
      <Drawer
        title="自定义签发证书"
        width={440}
        open={selfOpen}
        onClose={() => setSelfOpen(false)}
        footer={
          <>
            <Button type="primary" loading={selfIssuing} onClick={() => selfForm.submit()}>
              确定签发
            </Button>
            <Button onClick={() => setSelfOpen(false)}>取消</Button>
          </>
        }
      >
        <Form form={selfForm} layout="vertical" onFinish={onSelfSigned}>
          <Form.Item label="证书名称" name="name">
            <Input />
          </Form.Item>
          <Form.Item label="主域名 / IP (CN)" name="common_name" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="附加 SAN（逗号分隔）" name="san_domains">
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="有效天数" name="valid_days" rules={[{ required: true }]}>
            <InputNumber min={7} max={3650} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      {/* In-Place Certificate Rotation Drawer */}
      <Drawer
        title={rotateCert ? `轮换更新证书：${rotateCert.name}` : '轮换更新证书'}
        width={520}
        open={rotateCert !== null}
        onClose={() => setRotateCert(null)}
        footer={
          <>
            <Button type="primary" loading={rotating} onClick={() => rotateForm.submit()}>
              保存并同步生效
            </Button>
            <Button onClick={() => setRotateCert(null)}>取消</Button>
          </>
        }
      >
        <Form form={rotateForm} layout="vertical" onFinish={handleRotateCert}>
          <Form.Item label="新证书公钥 (PEM)" name="cert_pem" rules={[{ required: true, message: '请粘贴新证书公钥 PEM' }]}>
            <Input.TextArea rows={7} className="mono-num" />
          </Form.Item>
          <Form.Item label="新证书私钥 (PEM)" name="key_pem" rules={[{ required: true, message: '请粘贴配套私钥 PEM' }]}>
            <Input.TextArea rows={7} className="mono-num" />
          </Form.Item>
          <Form.Item label="中间证书链 (PEM，可选)" name="chain_pem">
            <Input.TextArea rows={4} className="mono-num" />
          </Form.Item>
          <Form.Item label="自动同步并热重载所有引用此证书的实例节点" name="auto_sync" valuePropName="checked">
            <Switch size="small" />
          </Form.Item>
        </Form>
      </Drawer>

      {/* Distribute Certificate Modal */}
      <Modal
        title={syncCert ? `分发证书至实例：${syncCert.name}` : '分发证书'}
        width={420}
        open={syncCert !== null}
        onCancel={() => setSyncCert(null)}
        onOk={onSyncCluster}
        confirmLoading={syncing}
        okText="确定分发"
        cancelText="取消"
      >
        <div className="py-2">
          <Select
            style={{ width: '100%' }}
            value={syncClusterId}
            onChange={(v) => setSyncClusterId(v)}
            options={allClusters.map((c) => ({
              value: c.id,
              label: `${c.name} (${c.engine === 'haproxy' ? 'HAProxy' : 'Nginx'})`
            }))}
          />
        </div>
      </Modal>
    </div>
  )
}
