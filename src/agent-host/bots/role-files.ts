// A role file that changed on disk while it was edited.

import type { BotChangeFailReason } from '@shared/bots'
import { HostError } from '../errors'
import type { BotRoleStat } from './storage'

/** 磁盘 ROLE.md 刚写入后的粗粒度时钟保护窗口（ms），规避 Linux 等系统同时间片同长度原地修改漏检。 */
export const ROLE_STAT_GUARD_MS = 50

export function sameRoleStat(a: BotRoleStat, b: BotRoleStat): boolean {
  return (
    a.exists === b.exists &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino
  )
}

export function roleConflictError(message?: string): HostError {
  return new HostError(
    'conflict',
    message ??
      'ROLE.md was modified externally since it was last loaded. Reload the latest ROLE.md before saving.',
    { reason: 'role_conflict' satisfies BotChangeFailReason },
  )
}
