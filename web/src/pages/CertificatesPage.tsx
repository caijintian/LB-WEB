import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  DownloadOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SendOutlined,
  ThunderboltOutlined,
  UploadOutlined
} from '@ant-design/icons'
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
  Space,
  Switch,
  Table,
  Tabs
} from 'antd'
import { api } from '../api/client'
import { SoftTag, type SoftTone } from '../components/skyline/CloudBadges'
import { SkylineCodeDiff } from '../components/skyline/SkylineCodeDiff'
import { useAuth } from '../context/AuthContext'
import { useCluster } from '../context/ClusterContext'
import type { SSLCertificateItem } from '../types'

const SOURCE_META: Record<string, { label: string; tone: SoftTone }> = {
  quick_issued: { label: '一键签发', tone: 'blue' },
  self_signed: { label: '自定义', tone: 'purple' },
  upload: { label: '文件上传', tone: 'green' },
  manual: { label: '文本导入', tone: 'slate' }
}

export const CertificatesPage: React.FC = () => {
  const { message } = AntdApp.useApp()
  const { hasPerm } = useAuth()
  const canWrite = hasPerm('cert:manage')
  const { allClusters } = useCluster()
  const [certs, setCerts] = useState<SSLCertificateItem[]>([])
  const [loading, setLoading] = useState(false)
  const [sourceTab, setSourceTab] = useState<'all' | 'quick_issued' | 'upload' | 'self_signed'>('all')
  const [keyword, setKeyword] = useState('')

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
  const [selfForm] = Form.useForm()

  const [syncCert, setSyncCert] = useState<SSLCertificateItem | null>(null)
  const [syncClusterId, setSyncClusterId] = useState<number | undefined>(undefined)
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

  const certStats = useMemo(() => {
    const total = certs.length
    const expiring = certs.filter((c) => c.days_remaining !== null && c.days_remaining <= 30).length
    const valid = total - expiring
    const quickCnt = certs.filter((c) => c.source === 'quick_issued').length
    const uploadCnt = certs.filter((c) => c.source === 'upload' || c.source === 'manual').length
    const customCnt = certs.filter((c) => c.source === 'self_signed').length
    return { total, valid, expiring, quickCnt, uploadCnt, customCnt }
  }, [certs])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return certs.filter((c) => {
      if (sourceTab !== 'all') {
        if (sourceTab === 'upload') {
          if (c.source !== 'upload' && c.source !== 'manual') return false
        } else if (c.source !== sourceTab) {
          return false
        }
      }
      if (!kw) return true
      return (
        c.name.toLowerCase().includes(kw) ||
        (c.domains || '').toLowerCase().includes(kw) ||
        (c.issuer || '').toLowerCase().includes(kw)
      )
    })
  }, [certs, sourceTab, keyword])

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
        message.success(`已签发并同步：${res.data.name}`)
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
    await api.post('/certificates/self-signed', values)
    message.success('证书已签发')
    setSelfOpen(false)
    selfForm.resetFields()
    await loadCerts()
  }

  const onSyncCluster = async () => {
    if (!syncCert || !syncClusterId) return
    const res = await api.post(`/certificates/${syncCert.id}/sync/${syncClusterId}`)
    setSyncOutput(JSON.stringify(res.data, null, 2))
    setSyncCert(null)
    message.success('分发完成')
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

  const onDelete = async (id: number) => {
    await api.delete(`/certificates/${id}`)
    message.success('已删除')
    await loadCerts()
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="pc-page-title">SSL 证书管理</h1>
          <span className="text-[12.5px] pc-text-muted">
            共 <strong className="mono-num pc-text">{certStats.total}</strong> 张 · 有效{' '}
            <strong className="mono-num pc-text-success">{certStats.valid}</strong> · 临期{' '}
            <strong
              className={`mono-num ${certStats.expiring > 0 ? 'pc-text-warn' : 'pc-text'}`}
            >
              {certStats.expiring}
            </strong>
          </span>
        </div>
        {canWrite && (
          <Space size={8} wrap>
            <Button
              className="sky-btn-outline"
              icon={<SafetyCertificateOutlined />}
              onClick={() => {
                selfForm.resetFields()
                selfForm.setFieldsValue({ valid_days: 3650 })
                setSelfOpen(true)
              }}
            >
              自定义签发
            </Button>
            <Button
              className="sky-btn-outline"
              icon={<UploadOutlined />}
              onClick={openUploadDrawer}
            >
              上传证书
            </Button>
            <Button type="primary" icon={<ThunderboltOutlined />} onClick={openQuickModal}>
              一键签发
            </Button>
          </Space>
        )}
      </div>

      <div className="sky-panel overflow-hidden">
        <div className="pc-toolbar-bar">
          <div className="alb-seg-group">
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'all' ? 'active' : ''}`}
              onClick={() => setSourceTab('all')}
            >
              全部 ({certStats.total})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'quick_issued' ? 'active' : ''}`}
              onClick={() => setSourceTab('quick_issued')}
            >
              一键签发 ({certStats.quickCnt})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'upload' ? 'active' : ''}`}
              onClick={() => setSourceTab('upload')}
            >
              外部上传 ({certStats.uploadCnt})
            </button>
            <button
              type="button"
              className={`alb-seg-btn ${sourceTab === 'self_signed' ? 'active' : ''}`}
              onClick={() => setSourceTab('self_signed')}
            >
              自定义 ({certStats.customCnt})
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
              onClick={loadCerts}
              title="刷新"
            />
          </div>
        </div>

        <Table<SSLCertificateItem>
          rowKey="id"
          loading={loading}
          scroll={{ x: 'max-content' }}
          dataSource={filtered}
          pagination={{ pageSize: 15, showSizeChanger: false }}
          columns={[
            {
              title: '证书名称',
              dataIndex: 'name',
              render: (v: string) => <span className="font-semibold pc-text">{v}</span>
            },
            {
              title: '域名 / IP (SAN)',
              dataIndex: 'domains',
              render: (v: string) => <span className="mono-num text-[12.5px] pc-text-brand">{v}</span>
            },
            { title: '颁发机构', dataIndex: 'issuer', ellipsis: true },
            {
              title: '有效期至',
              dataIndex: 'not_after',
              width: 118,
              render: (v: string | null) => (
                <span className="mono-num text-[12.5px] pc-text-sec">{v ? v.slice(0, 10) : '-'}</span>
              )
            },
            {
              title: '剩余有效期',
              dataIndex: 'days_remaining',
              width: 150,
              render: (d: number | null) => {
                if (d === null) return <span className="pc-text-faint">-</span>
                const pct = Math.max(4, Math.min(100, Math.round((d / 365) * 100)))
                const fillCls = d <= 15 ? 'err' : d <= 30 ? 'warn' : ''
                const txtCls =
                  d <= 15 ? 'pc-text-danger' : d <= 30 ? 'pc-text-warn' : 'pc-text-success'
                return (
                  <div className="flex items-center gap-2 whitespace-nowrap">
                    <span className="cloud-health-track">
                      <span
                        className={`cloud-health-fill ${fillCls}`}
                        style={{ display: 'block', width: `${pct}%` }}
                      />
                    </span>
                    <span className={`mono-num text-[12.5px] font-semibold ${txtCls}`}>{d} 天</span>
                  </div>
                )
              }
            },
            {
              title: '来源',
              dataIndex: 'source',
              width: 100,
              render: (v: string) => {
                const meta = SOURCE_META[v] || { label: v, tone: 'slate' as SoftTone }
                return <SoftTag tone={meta.tone}>{meta.label}</SoftTag>
              }
            },
            {
              title: '操作',
              width: 196,
              align: 'right',
              render: (_, r) =>
                canWrite && (
                  <div className="whitespace-nowrap">
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      icon={<SendOutlined />}
                      onClick={() => {
                        setSyncCert(r)
                        setSyncClusterId(allClusters[0]?.id)
                      }}
                    >
                      分发
                    </Button>
                    <span className="ali-sep">|</span>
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
                            label: '下载 .key',
                            onClick: () => handleDownload(r, 'key')
                          }
                        ]
                      }}
                    >
                      <Button type="link" size="small" style={{ padding: 0 }} icon={<DownloadOutlined />}>
                        下载
                      </Button>
                    </Dropdown>
                    <span className="ali-sep">|</span>
                    <Popconfirm title="确认删除？" onConfirm={() => onDelete(r.id)}>
                      <Button type="link" size="small" danger style={{ padding: 0 }}>
                        删除
                      </Button>
                    </Popconfirm>
                  </div>
                )
            }
          ]}
        />
      </div>

      {syncOutput && (
        <SkylineCodeDiff title="证书分发回显" content={syncOutput} maxHeight={240} />
      )}

      {/* One-Click Fast Certificate Modal */}
      <Modal
        title="一键签发证书"
        width={460}
        open={quickOpen}
        onCancel={() => setQuickOpen(false)}
        onOk={handleQuickIssue}
        confirmLoading={quickIssuing}
        okText="签发"
        cancelText="取消"
      >
        <div className="space-y-4 pt-2">
          <Radio.Group
            value={quickMode}
            onChange={(e) => setQuickMode(e.target.value)}
            optionType="button"
            buttonStyle="solid"
            options={[
              { value: 'cluster', label: '按实例' },
              { value: 'domain', label: '按域名 / IP' }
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
                    label="签发后同步至节点"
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
                  rules={[{ required: true, message: '请输入域名或 IP' }]}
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
          <Space>
            <Button onClick={() => setUploadOpen(false)}>取消</Button>
            <Button type="primary" loading={uploading} onClick={handleUploadSubmit}>
              上传
            </Button>
          </Space>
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
                <div className="space-y-4 pt-3">
                  <div>
                    <div className="mb-1.5 text-[12.5px] font-medium pc-text">证书文件</div>
                    <input
                      ref={certInputRef}
                      type="file"
                      accept=".crt,.pem,.cer,.cert"
                      className="hidden"
                      onChange={(e) => setCertFile(e.target.files?.[0] || null)}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[8px] border border-dashed p-3"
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
                        {certFile ? certFile.name : '未选择'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12.5px] font-medium pc-text">私钥文件</div>
                    <input
                      ref={keyInputRef}
                      type="file"
                      accept=".key,.pem"
                      className="hidden"
                      onChange={(e) => setKeyFile(e.target.files?.[0] || null)}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[8px] border border-dashed p-3"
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
                        {keyFile ? keyFile.name : '未选择'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12.5px] font-medium pc-text">中间证书链</div>
                    <input
                      ref={chainInputRef}
                      type="file"
                      accept=".pem,.crt,.cer,.ca-bundle"
                      className="hidden"
                      onChange={(e) => setChainFile(e.target.files?.[0] || null)}
                    />
                    <div
                      className="flex items-center gap-2.5 rounded-[8px] border border-dashed p-3"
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
                        {chainFile ? chainFile.name : '未选择'}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 text-[12.5px] font-medium pc-text">证书名称</div>
                    <Input value={fileCertName} onChange={(e) => setFileCertName(e.target.value)} />
                  </div>
                </div>
              )
            },
            {
              key: 'paste',
              label: 'PEM 粘贴',
              children: (
                <Form form={pasteForm} layout="vertical" className="pt-3">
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
          <Space>
            <Button onClick={() => setSelfOpen(false)}>取消</Button>
            <Button type="primary" onClick={() => selfForm.submit()}>
              签发
            </Button>
          </Space>
        }
      >
        <Form form={selfForm} layout="vertical" onFinish={onSelfSigned}>
          <Form.Item label="证书名称" name="name">
            <Input />
          </Form.Item>
          <Form.Item label="主域名 / IP (CN)" name="common_name" rules={[{ required: true }]}>
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="附加 SAN" name="san_domains">
            <Input className="mono-num" />
          </Form.Item>
          <Form.Item label="有效天数" name="valid_days" rules={[{ required: true }]}>
            <InputNumber min={7} max={3650} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      {/* Distribute Certificate Modal */}
      <Modal
        title={syncCert ? `分发证书：${syncCert.name}` : '分发证书'}
        width={400}
        open={syncCert !== null}
        onCancel={() => setSyncCert(null)}
        onOk={onSyncCluster}
        okText="同步"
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
