// Reading a plan's limits from turns and usage windows.

import type { AgentStatus, LastTurn, LastTurnLimit, PlanLimit } from '@shared/agent-host'
import { windowParts } from '@shared/plan-limits'
import type { Patch, ThreadState } from '@shared/thread'
import { t } from '../i18n'
import type { CancelledLimitWindow } from '../storage'

export function formatLimitWindowName(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const say = (table: 'planWindow' | 'planWindowInText'): string => {
    const key = `${table}.${parts.kind}`
    return parts.count === null
      ? (t as (key: string) => string)(key)
      : (t as (key: string, params: { count: number }) => string)(key, { count: parts.count })
  }
  if (parts.scope) {
    return t('planWindowInText.scoped', { scope: parts.scope, window: say('planWindowInText') })
  }
  return parts.provider ? `${parts.provider} · ${say('planWindow')}` : say('planWindow')
}

export function lastTurnLimit(status: AgentStatus, limit: PlanLimit): LastTurnLimit {
  return {
    window: limit.window,
    label: limit.label,
    account: status.account?.label || status.name,
    resetsAt: limit.resetsAt,
  }
}

/** 同一限额重置周期允许的时间戳精度差（兼容 `/usage` 分钟级与事件秒级精度差异）。 */
const LIMIT_WINDOW_TOLERANCE_MS = 60_000

/** 判断两个带重置时间的限额窗口签名是否指向同一个限额重置周期。 */
export function sameLimitWindow(
  a: Pick<CancelledLimitWindow, 'window' | 'resetsAt'>,
  b: Pick<CancelledLimitWindow, 'window' | 'resetsAt'>,
): boolean {
  return a.window === b.window && Math.abs(a.resetsAt - b.resetsAt) < LIMIT_WINDOW_TOLERANCE_MS
}

/** 判断两个回合限额信息是否属于同一个限额窗口（两者均无重置时间时按窗口标识匹配）。 */
export function sameTurnLimitWindow(
  a: Pick<LastTurnLimit, 'window' | 'resetsAt'>,
  b: Pick<LastTurnLimit, 'window' | 'resetsAt'>,
): boolean {
  if (a.window !== b.window) return false
  if (a.resetsAt === null && b.resetsAt === null) return true
  if (a.resetsAt === null || b.resetsAt === null) return false
  return Math.abs(a.resetsAt - b.resetsAt) < LIMIT_WINDOW_TOLERANCE_MS
}

/** 从 `lastTurn` 提取可持久化的限额窗口签名（`window` + `resetsAt`）；缺少重置时间时返回 `null`。 */
export function limitWindowOf(turn: LastTurn | undefined): CancelledLimitWindow | null {
  if (turn?.reason !== 'limit' || !turn.limit) return null
  const resetsAt =
    typeof turn.limit.resetsAt === 'number'
      ? turn.limit.resetsAt
      : typeof turn.continuesAt === 'number'
        ? turn.continuesAt
        : null
  if (resetsAt === null) return null
  return { window: turn.limit.window, resetsAt }
}

/** Whether a patch can change the latest plan, which the session's summary carries. */
export function changesPlan(thread: ThreadState, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    return patch.entry.kind === 'plan' || (patch.entry.kind === 'user' && !patch.entry.steered)
  }
  if (patch.op === 'entry.update') {
    const kind = thread.byId[patch.id]?.kind
    return kind === 'plan' || kind === 'user'
  }
  return patch.op === 'thread.reset' || patch.op === 'thread.truncate'
}
