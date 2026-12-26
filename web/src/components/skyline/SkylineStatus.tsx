import React from 'react'
import { XConsoleStatus, type XStatusKind } from '../xconsole/XConsoleWidgets'

export type StatusTone = 'success' | 'warning' | 'error' | 'processing' | 'default'

const PRESET_MAP: Record<string, { kind: XStatusKind; text: string }> = {
  online: { kind: 'ok', text: '在线' },
  offline: { kind: 'err', text: '离线' },
  degraded: { kind: 'warn', text: '异常降级' },
  unknown: { kind: 'off', text: '待探测' },
  ready: { kind: 'ok', text: '运行中' },
  up: { kind: 'ok', text: '正常' },
  drain: { kind: 'warn', text: '优雅下线' },
  maint: { kind: 'off', text: '已停用' },
  down: { kind: 'err', text: '异常' },
  published: { kind: 'ok', text: '已发布' },
  staged: { kind: 'ok', text: '预检暂存' },
  imported: { kind: 'ok', text: '存量导入' },
  rolled_back: { kind: 'warn', text: '已回滚' },
  dry_run: { kind: 'ok', text: '预检通过' },
  failed: { kind: 'err', text: '失败' },
  success: { kind: 'ok', text: '成功' },
  drift: { kind: 'warn', text: '配置漂移' },
  clean: { kind: 'ok', text: '一致' },
  enabled: { kind: 'ok', text: '运行中' },
  disabled: { kind: 'off', text: '已停止' }
}

interface SkylineStatusProps {
  status: string
  tone?: StatusTone
  text?: React.ReactNode
}

export const SkylineStatus: React.FC<SkylineStatusProps> = ({ status, tone, text }) => {
  const preset = PRESET_MAP[status.toLowerCase()] || { kind: 'off' as XStatusKind, text: status }
  const kind: XStatusKind =
    tone === 'success'
      ? 'ok'
      : tone === 'error'
        ? 'err'
        : tone === 'warning'
          ? 'warn'
          : tone === 'default'
            ? 'off'
            : preset.kind
  return <XConsoleStatus kind={kind} text={text ?? preset.text} />
}
