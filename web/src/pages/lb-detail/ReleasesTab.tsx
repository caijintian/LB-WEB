import React, { useEffect, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Checkbox,
  Drawer,
  Popconfirm,
  Space,
  Table,
  Tabs
} from 'antd'
import { api } from '../../api/client'
import { SkylineCodeDiff } from '../../components/skyline/SkylineCodeDiff'
import { SkylineStatus } from '../../components/skyline/SkylineStatus'
import type { SnapshotItem } from '../../types'
import { formatLocalTime } from '../../utils/formatters'

interface PreviewData {
  cluster_id: number
  cluster_name: string
  engine: 'haproxy' | 'nginx'
  current_version: number
  rendered_config: string
  rendered_upstreams: string
  rendered_stream?: string
  keepalived_master: string
  keepalived_backup: string
  diff: string
  has_changes: boolean
}

interface ReleasesTabProps {
  clusterId: number
  canWrite: boolean
  onChanged?: () => Promise<void>
}

export const ReleasesTab: React.FC<ReleasesTabProps> = ({ clusterId, canWrite, onChanged }) => {
  const { message } = AntdApp.useApp()
  const [preview, setPreview] = useState<PreviewData | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotItem[]>([])
  const [editableConfig, setEditableConfig] = useState('')
  const [manualMode, setManualMode] = useState(false)
  const [canaryBackupFirst] = useState(true)
  const [syncKeepalived, setSyncKeepalived] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [lastResult, setLastResult] = useState<{ status: string; log: string } | null>(null)
  const [viewSnap, setViewSnap] = useState<SnapshotItem | null>(null)

  const loadData = async () => {
    const [pRes, sRes] = await Promise.all([
      api.get<PreviewData>(`/releases/${clusterId}/preview`),
      api.get<SnapshotItem[]>(`/releases/${clusterId}/snapshots`)
    ])
    setPreview(pRes.data)
    setEditableConfig(pRes.data.rendered_config)
    setManualMode(false)
    setSnapshots(sRes.data)
  }

  useEffect(() => {
    loadData()
  }, [clusterId])

  const executePublish = async (dryRun: boolean) => {
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${clusterId}/publish`,
        {
          canary_backup_first: canaryBackupFirst,
          dry_run: dryRun,
          override_config: manualMode ? editableConfig : null,
          sync_keepalived: syncKeepalived,
          comment: '手动重新同步节点'
        }
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      if (res.data.status === 'failed') {
        message.error(dryRun ? '语法预检未通过，请查看下方事务日志' : '配置同步失败（已自动回滚），请查看事务日志')
      } else {
        message.success(dryRun ? '语法预检通过' : '配置已热加载同步生效')
      }
      await loadData()
      if (onChanged) await onChanged()
    } finally {
      setPublishing(false)
    }
  }

  const executeRollback = async (snapId: number) => {
    setPublishing(true)
    try {
      const res = await api.post<{ status: string; publish_log: string }>(
        `/releases/${clusterId}/rollback/${snapId}`
      )
      setLastResult({ status: res.data.status, log: res.data.publish_log })
      if (res.data.status === 'failed') {
        message.error('配置回滚失败，请查看下方事务执行日志')
      } else {
        message.success('已执行配置版本回滚并同步生效')
      }
      await loadData()
      if (onChanged) await onChanged()
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div className="space-y-4">
      {canWrite && preview && (
        <div className="xc-toolbar">
          <div className="xc-toolbar-left">
            <Popconfirm
              title="确认将当前配置立即重新热加载同步至集群节点？"
              onConfirm={() => executePublish(false)}
            >
              <Button type="primary" loading={publishing}>
                重新同步节点
              </Button>
            </Popconfirm>
            <Button loading={publishing} onClick={() => executePublish(true)}>
              语法预检
            </Button>
            <Checkbox
              checked={syncKeepalived}
              onChange={(e) => setSyncKeepalived(e.target.checked)}
            >
              同步更新 Keepalived 配置
            </Checkbox>
          </div>
        </div>
      )}

      {preview && (
        <Tabs
          items={[
            {
              key: 'main',
              label: preview.engine === 'haproxy' ? 'haproxy.cfg' : 'openlb_routes.conf',
              children: (
                <SkylineCodeDiff
                  title={
                    preview.engine === 'haproxy'
                      ? '/etc/haproxy/haproxy.cfg'
                      : '/etc/nginx/conf.d/openlb_routes.conf'
                  }
                  content={editableConfig}
                  editable={manualMode}
                  onChange={setEditableConfig}
                  extraActions={
                    canWrite && (
                      <Checkbox
                        checked={manualMode}
                        onChange={(e) => setManualMode(e.target.checked)}
                      >
                        手工微调源码
                      </Checkbox>
                    )
                  }
                />
              )
            },
            ...(preview.engine === 'nginx'
              ? [
                  {
                    key: 'upstreams',
                    label: 'openlb_upstreams.conf',
                    children: (
                      <SkylineCodeDiff
                        title="/etc/nginx/conf.d/openlb_upstreams.conf"
                        content={preview.rendered_upstreams}
                      />
                    )
                  },
                  ...(preview.rendered_stream
                    ? [
                        {
                          key: 'stream',
                          label: 'openlb_stream.conf (四层 TCP)',
                          children: (
                            <SkylineCodeDiff
                              title="/etc/nginx/conf.d/stream/openlb_stream.conf"
                              content={preview.rendered_stream}
                            />
                          )
                        }
                      ]
                    : [])
                ]
              : []),
            {
              key: 'diff',
              label: preview.has_changes ? '版本差异 (有变更)' : '版本差异 (一致)',
              children: (
                <SkylineCodeDiff
                  title={`Unified Diff · 当前生效版本 v${preview.current_version}`}
                  content={preview.diff || '当前渲染结果与最新快照一致，无差异行'}
                  mode="diff"
                />
              )
            },
            {
              key: 'keepalived',
              label: 'Keepalived 主备配置',
              children: (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <SkylineCodeDiff
                    title="MASTER /etc/keepalived/keepalived.conf"
                    content={preview.keepalived_master}
                    maxHeight={360}
                  />
                  <SkylineCodeDiff
                    title="BACKUP /etc/keepalived/keepalived.conf"
                    content={preview.keepalived_backup}
                    maxHeight={360}
                  />
                </div>
              )
            }
          ]}
        />
      )}

      {lastResult && (
        <SkylineCodeDiff
          title={`最近一次事务执行日志（状态：${lastResult.status}）`}
          content={lastResult.log}
          maxHeight={240}
        />
      )}

      <div>
        <div className="xc-sec-title">历史发布快照 ({snapshots.length})</div>
        <Table<SnapshotItem>
          rowKey="id"
          pagination={{ pageSize: 10, showSizeChanger: false }}
          dataSource={snapshots}
          columns={[
            {
              title: '版本号',
              dataIndex: 'version',
              width: 90,
              render: (v: number) => <span className="mono-num">v{v}</span>
            },
            {
              title: '发布状态',
              dataIndex: 'status',
              width: 120,
              render: (s: string) => <SkylineStatus status={s} />
            },
            {
              title: '下发策略',
              dataIndex: 'canary_mode',
              width: 110,
              render: (v: boolean) => <span>{v ? '备机先行' : '全量下发'}</span>
            },
            {
              title: '执行账号',
              dataIndex: 'triggered_by',
              width: 110
            },
            {
              title: '变更摘要',
              dataIndex: 'diff_summary',
              ellipsis: true,
              render: (v: string) => <span>{v || '-'}</span>
            },
            {
              title: '时间',
              dataIndex: 'created_at',
              width: 170,
              render: (v: string | null) => (
                <span className="mono-num">{formatLocalTime(v)}</span>
              )
            },
            {
              title: '操作',
              width: 130,
              render: (_, r) => (
                <div className="xc-actions">
                  <button type="button" className="xc-link" onClick={() => setViewSnap(r)}>
                    查看详情
                  </button>
                  {canWrite && (
                    <>
                      <i className="xc-sep">|</i>
                      <Popconfirm
                        title={`确认将集群回滚至快照版本 v${r.version}？`}
                        onConfirm={() => executeRollback(r.id)}
                      >
                        <button type="button" className="xc-link">
                          回滚
                        </button>
                      </Popconfirm>
                    </>
                  )}
                </div>
              )
            }
          ]}
        />
      </div>

      <Drawer
        title={viewSnap ? `快照详情：v${viewSnap.version}` : '快照详情'}
        width={760}
        open={viewSnap !== null}
        onClose={() => setViewSnap(null)}
        footer={<Button onClick={() => setViewSnap(null)}>关闭</Button>}
      >
        {viewSnap && (
          <div className="space-y-4">
            <SkylineCodeDiff
              title={`快照配置文件 (v${viewSnap.version})`}
              content={viewSnap.rendered_config}
              maxHeight={340}
            />
            <SkylineCodeDiff
              title="事务执行日志"
              content={viewSnap.publish_log || '无日志'}
              maxHeight={260}
            />
          </div>
        )}
      </Drawer>
    </div>
  )
}
