// Plan limit notices: a window of an agent's account reaching 90%, used up, or reset after it was
// used up, each said once. Windows are followed by account, so two agents signed in to the same
// account say it once, and every host words the key alike, so main can drop another host's copy.

import { createHash } from 'node:crypto'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { planAccountKey, sharesEmailAcrossWorkspaces } from '@shared/plan-accounts'
import {
  isLimitExhausted,
  limitLevel,
  shownPercent,
  type LimitView,
  type PlanLimitNoticeLevel,
} from '@shared/plan-limits'
import { harnessOf, type AgentId } from '@shared/thread'
import { t } from './i18n'
import { resetTime, windowName } from './routines/limit-text'

export interface LimitNotice {
  agentId: AgentId
  level: PlanLimitNoticeLevel
  key: string
  limit: PlanLimit
  /** The account as the agent names it, or the agent's name without one. */
  account: string
}

type Level = 'ok' | 'near' | 'reached'

interface Seen {
  level: Level
  resetsAt: number | null
  /** Said in this period of the window: near, reached, or both. */
  said: Set<Level>
}

// A reset reported within this of the one before belongs to the same period of the window.
const SAME_PERIOD_MS = 60_000

function levelOf(limit: PlanLimit, now: number): Level {
  if (limit.state === 'reached' || isLimitExhausted(limit, now)) return 'reached'
  return limitLevel(limit) === 'bad' ? 'near' : 'ok'
}

/**
 * The account the agent is signed in to, the same text on every host when the vendor's id for it
 * or its email, plan & tier are known; hashes above 200 chars (full raw key if `window` overflows).
 */
function noticeKey(status: AgentStatus, window: string): string {
  const account = planAccountKey(status) ?? `${harnessOf(status.id)}:${status.id}`
  const raw = `${account}:${window}`
  if (raw.length <= 200) return raw
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 32)
  const compact = `${harnessOf(status.id)}\nh:${sha(account)}:${window}`
  return compact.length <= 200 ? compact : `${harnessOf(status.id)}\nh:${sha(raw)}`
}

export class LimitNotices {
  private readonly seen = new Map<string, Seen>()
  /** Each agent's last status, to tell when one email has several workspaces. */
  private readonly agents = new Map<AgentId, AgentStatus>()

  /**
   * What changed in an agent's windows since its last status. A window seen for the first time
   * says nothing, so starting Kettu with a window already full stays quiet.
   */
  observe(status: AgentStatus, now: number): LimitNotice[] {
    if (status.officialDisabled === true) return []
    const notices: LimitNotice[] = []
    this.agents.set(status.id, status)
    const label = status.account?.label || status.name
    const account = [...this.agents.values()].some((other) =>
      sharesEmailAcrossWorkspaces(status, other),
    )
      ? `${label} · ${status.name}`
      : label
    for (const limit of status.limits) {
      const key = noticeKey(status, limit.window)
      if (limit.extraUsage) {
        // Extra usage covers this window: suppress "reached" notices without falsely announcing "reset".
        const before = this.seen.get(key)
        if (before) {
          before.level = 'near'
          before.resetsAt = limit.resetsAt
          before.said.delete('reached')
          before.said.add('near')
        } else {
          this.seen.set(key, { level: 'near', resetsAt: limit.resetsAt, said: new Set(['near']) })
        }
        continue
      }
      const level = levelOf(limit, now)
      const before = this.seen.get(key)
      if (!before) {
        this.seen.set(key, { level, resetsAt: limit.resetsAt, said: new Set() })
        continue
      }
      const newPeriod =
        before.resetsAt !== null &&
        limit.resetsAt !== null &&
        limit.resetsAt - before.resetsAt > SAME_PERIOD_MS
      // A period that ended without a report of the window's own is over once its reset passed.
      const passed = before.resetsAt !== null && before.resetsAt <= now && level !== 'reached'
      const say = (notice: PlanLimitNoticeLevel): void => {
        notices.push({ agentId: status.id, level: notice, key, limit, account })
      }
      if (before.level === 'reached' && level !== 'reached') say('reset')
      if (newPeriod || passed || (before.level === 'reached' && level !== 'reached')) {
        before.said.clear()
      }
      if (level === 'reached' && before.level !== 'reached' && !before.said.has('reached')) {
        say('reached')
        before.said.add('reached')
      } else if (level === 'near' && before.level === 'ok' && before.said.size === 0) {
        say('near')
        before.said.add('near')
      }
      before.level = level
      before.resetsAt = limit.resetsAt
    }
    return notices
  }
}

/**
 * A notice's title and line. One about the session the window stopped is titled with the session,
 * since it stands in for that session's own notice.
 */
export function limitNoticeText(
  notice: LimitNotice,
  sessionTitle: string | null,
  now: number,
  limitView: LimitView = 'used',
): { title: string; body: string } {
  const { limit, account } = notice
  const used = Math.min(100, Math.max(0, Math.round(limit.usedPercent ?? 100)))
  const params = {
    limit: windowName(limit),
    percent: String(shownPercent(used, limitView)),
    account,
    time: limit.resetsAt !== null ? resetTime(limit.resetsAt, now) : '',
  }
  const until = limit.resetsAt !== null
  if (sessionTitle !== null) {
    return {
      title: sessionTitle,
      body:
        notice.level === 'reset'
          ? t('planLimitNotice.sessionReset', params)
          : t(
              until ? 'planLimitNotice.sessionReached' : 'planLimitNotice.sessionReachedNoReset',
              params,
            ),
    }
  }
  const title =
    notice.level === 'near'
      ? t(limitView === 'left' ? 'planLimitNotice.nearLeft' : 'planLimitNotice.near', params)
      : notice.level === 'reached'
        ? t('planLimitNotice.reached', params)
        : t('planLimitNotice.reset', params)
  const body =
    notice.level === 'reset'
      ? t('planLimitNotice.goOn', params)
      : until
        ? t('planLimitNotice.resets', params)
        : account
  return { title, body }
}
