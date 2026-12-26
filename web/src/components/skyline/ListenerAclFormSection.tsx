import React from 'react'
import { Button, Form, Input, Radio, Select, Tooltip } from 'antd'
import type { FormInstance } from 'antd'
import type { IPACLGroupItem, ListenerRouteItem } from '../../types'

interface ListenerAclFormSectionProps {
  form: FormInstance
  protocol: string
  aclGroups: IPACLGroupItem[]
  myClientIp?: string
  compact?: boolean
}

export const ListenerAclFormSection: React.FC<ListenerAclFormSectionProps> = ({
  form,
  protocol,
  aclGroups,
  myClientIp,
  compact = false
}) => {
  const aclMode = Form.useWatch('acl_mode', form) || 'none'
  const ipSource = Form.useWatch('client_ip_source', form) || 'socket'
  const isL7 = protocol !== 'tcp'

  const appendMyIp = (fieldName: 'ip_whitelist' | 'ip_blacklist') => {
    if (!myClientIp) return
    const cur = String(form.getFieldValue(fieldName) || '').trim()
    const parts = cur
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!parts.includes(myClientIp)) {
      parts.push(myClientIp)
    }
    form.setFieldsValue({ [fieldName]: parts.join('\n') })
  }

  return (
    <div
      className={compact ? 'space-y-2.5 pt-2' : 'space-y-3 p-3.5'}
      style={
        compact
          ? { borderTop: '1px solid var(--pc-border-subtle)' }
          : { border: '1px solid var(--pc-border)', background: 'var(--pc-surface-subtle)' }
      }
    >
      <Form.Item label="访问控制模式" name="acl_mode" style={{ marginBottom: 8 }}>
        <Radio.Group
          optionType="button"
          size="small"
          options={[
            { label: '不启用', value: 'none' },
            { label: '白名单放行（仅允许）', value: 'whitelist' },
            { label: '黑名单拦截（禁止）', value: 'blacklist' }
          ]}
        />
      </Form.Item>

      {aclMode !== 'none' && (
        <>
          <Form.Item
            label="绑定访问控制策略组（可多选，与下方独立地址取并集）"
            name="acl_group_ids"
            style={{ marginBottom: 10 }}
          >
            <Select
              mode="multiple"
              allowClear
              options={aclGroups.map((g) => ({
                value: g.id,
                label: `${g.name}（生效 ${g.active_count} 条）`
              }))}
            />
          </Form.Item>

          {aclMode === 'whitelist' ? (
            <Form.Item
              label={
                <div className="flex w-full items-center justify-between gap-3">
                  <span>监听独立白名单 IP / CIDR（每行或逗号分隔）</span>
                  {myClientIp && (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => appendMyIp('ip_whitelist')}
                    >
                      加入当前 IP ({myClientIp})
                    </Button>
                  )}
                </div>
              }
              name="ip_whitelist"
              style={{ marginBottom: 10 }}
            >
              <Input.TextArea
                autoSize={{ minRows: 5, maxRows: 14 }}
                className="mono-num"
                style={{ resize: 'vertical' }}
              />
            </Form.Item>
          ) : (
            <Form.Item
              label={
                <div className="flex w-full items-center justify-between gap-3">
                  <span>监听独立黑名单 IP / CIDR（每行或逗号分隔）</span>
                  {myClientIp && (
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => appendMyIp('ip_blacklist')}
                    >
                      加入当前 IP ({myClientIp})
                    </Button>
                  )}
                </div>
              }
              name="ip_blacklist"
              style={{ marginBottom: 10 }}
            >
              <Input.TextArea
                autoSize={{ minRows: 5, maxRows: 14 }}
                className="mono-num"
                style={{ resize: 'vertical' }}
              />
            </Form.Item>
          )}

          {isL7 && (
            <div className="grid grid-cols-2 gap-x-4">
              <Form.Item label="客户端源 IP 识别方式" name="client_ip_source" style={{ marginBottom: 10 }}>
                <Select
                  options={[
                    { value: 'socket', label: '四层连接源 IP（直连 / Proxy Protocol）' },
                    { value: 'xff', label: 'X-Forwarded-For（前置 CDN / WAF）' }
                  ]}
                />
              </Form.Item>
              <Form.Item label="拦截响应方式" name="acl_deny_status" style={{ marginBottom: 10 }}>
                <Select
                  options={[
                    { value: 403, label: 'HTTP 403 拒绝访问' },
                    { value: 404, label: 'HTTP 404 隐藏入口' },
                    { value: 444, label: '静默断开连接（444 / silent-drop）' }
                  ]}
                />
              </Form.Item>
            </div>
          )}

          {isL7 && ipSource === 'xff' && (
            <Form.Item
              label="受信任前置代理网段（留空则采信任意来源 XFF）"
              name="trusted_proxies"
              style={{ marginBottom: 10 }}
            >
              <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} className="mono-num" />
            </Form.Item>
          )}

          {isL7 && (
            <Form.Item
              label="仅限制指定路径前缀（留空为全监听生效，多个用逗号分隔）"
              name="acl_protected_paths"
              style={{ marginBottom: 0 }}
            >
              <Input className="mono-num" />
            </Form.Item>
          )}
        </>
      )}
    </div>
  )
}

interface ListenerAclBadgeProps {
  listener: ListenerRouteItem
  onClick?: () => void
}

export const ListenerAclBadge: React.FC<ListenerAclBadgeProps> = ({ listener, onClick }) => {
  const sum = listener.acl_summary
  const effMode = sum?.effective_mode || listener.acl_mode || 'none'
  const count = sum?.active_cidr_count || 0
  const groups = sum?.group_summaries || []
  const paths = sum?.protected_paths || []

  let text = '-'
  let tip = ''

  if (effMode === 'whitelist') {
    text = paths.length > 0 ? `路径白名单 (${count})` : `白名单放行 (${count})`
    tip = [
      groups.length > 0 ? `策略组：${groups.map((g) => g.name).join('、')}` : '监听独立白名单',
      `生效条目：${count} 条`,
      paths.length > 0 ? `受控路径：${paths.join(', ')}` : '作用域：全监听'
    ].join(' | ')
  } else if (effMode === 'blacklist') {
    text = paths.length > 0 ? `路径黑名单 (${count})` : `黑名单拦截 (${count})`
    tip = [
      groups.length > 0 ? `策略组：${groups.map((g) => g.name).join('、')}` : '监听独立黑名单',
      `生效条目：${count} 条`,
      paths.length > 0 ? `受控路径：${paths.join(', ')}` : '作用域：全监听'
    ].join(' | ')
  }

  const inner =
    onClick && effMode !== 'none' ? (
      <button type="button" onClick={onClick} className="xc-link">
        {text}
      </button>
    ) : onClick ? (
      <button
        type="button"
        onClick={onClick}
        className="cursor-pointer border-0 bg-transparent p-0 text-[12px]"
        style={{ color: 'var(--pc-text-muted)' }}
      >
        -
      </button>
    ) : (
      <span style={{ color: effMode === 'none' ? 'var(--pc-text-muted)' : 'var(--pc-text)' }}>
        {text}
      </span>
    )

  return tip ? <Tooltip title={tip}>{inner}</Tooltip> : inner
}
