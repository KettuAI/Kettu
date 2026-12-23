// How the routines' notices say a plan limit, in the interface language.

import type { PlanLimit } from '@shared/agent-host'
import { resetTimeText, shownPercent, windowParts, type LimitView } from '@shared/plan-limits'
import { currentLocale, t } from '../i18n'

/** The window that pauses the routines, its usage or remaining share, and when it resets. */
export function pausedText(limit: PlanLimit, view: LimitView, now: number): string {
  const used = Math.min(100, Math.max(0, Math.round(limit.usedPercent ?? 0)))
  const params = {
    limit: windowName(limit),
    percent: shownPercent(used, view),
    time: limit.resetsAt === null ? '' : resetTime(limit.resetsAt, now),
  }
  const reached = limit.state === 'reached'
  return limit.resetsAt === null
    ? reached
      ? t('routines.pausedReachedNoReset', params)
      : t(view === 'left' ? 'routines.pausedLeftNoReset' : 'routines.pausedUsedNoReset', params)
    : reached
      ? t('routines.pausedReached', params)
      : t(view === 'left' ? 'routines.pausedLeft' : 'routines.pausedUsed', params)
}

/**
 * A plan-limit window's name inside a sentence: Kettu's for the windows it knows, else the agent's
 * own, with a per-model week as "Fable weekly" so it does not read as two windows.
 */
export function windowName(limit: PlanLimit): string {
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

/** When a window resets, in the interface language. */
export function resetTime(at: number, now: number): string {
  return resetTimeText(at, now, currentLocale())
}
