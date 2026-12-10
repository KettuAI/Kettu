import type { PlanLimit } from '@shared/agent-host'
import {
  formatCountdown,
  formatPlanReset,
  formatPlanResetShort,
  type CountdownTextCatalog,
} from '@shared/plan-limits'
import { i18n } from '@renderer/lib/i18n'

export type UsageTone = 'low' | 'medium' | 'high' | 'critical'

/**
 * A usage level, as the context's ring and percentage show it: below 50% used, 50 to 79%, 80 to
 * 94%, and from 95% or once the limit is reached. It goes by the whole percentage shown, so "80%"
 * never sits beside the level below. A plan limit's bar takes limitLevel instead.
 */
export function usageTone(limit: Pick<PlanLimit, 'usedPercent' | 'state'>): UsageTone {
  const used = Math.round(limit.usedPercent ?? 0)
  if (limit.state === 'reached' || used >= 95) return 'critical'
  if (used >= 80) return 'high'
  if (used >= 50) return 'medium'
  return 'low'
}

/** A percentage's text color at each usage level. */
export const USAGE_TONE_TEXT: Record<UsageTone, string> = {
  low: 'text-tertiary',
  medium: 'text-tertiary',
  high: 'text-warning',
  critical: 'text-danger',
}

const COUNTDOWN_CATALOG: CountdownTextCatalog & { resetsIn: (time: string) => string } = {
  minutes: (count) => i18n.t('sidebar:countdown.minutes', { count }),
  hours: (count) => i18n.t('sidebar:countdown.hours', { count }),
  hoursMinutes: (hours, minutes) => i18n.t('sidebar:countdown.hoursMinutes', { hours, minutes }),
  days: (count) => i18n.t('sidebar:countdown.days', { count }),
  daysHours: (days, hours) => i18n.t('sidebar:countdown.daysHours', { days, hours }),
  resetsIn: (time) => i18n.t('planReset.in', { time }),
}

/** Time left in its two largest units: "42m", "4h 46m", "5d 19h"; null once it has passed. */
export function countdown(ms: number): string | null {
  return formatCountdown(ms, COUNTDOWN_CATALOG)
}

/**
 * Formats a plan limit window's reset time as a two-largest-unit relative countdown
 * (e.g. "Resets in 5d 19h" or "Resets in 4h 46m"); returns null once the reset has passed.
 */
export function planReset(at: number, now = Date.now()): string | null {
  return formatPlanReset(at, now, COUNTDOWN_CATALOG)
}

/** Compact reset countdown without the "Resets in" prefix ("5d 19h", "4h 46m"); null once passed. */
export function planResetShort(at: number, now = Date.now()): string | null {
  return formatPlanResetShort(at, now, COUNTDOWN_CATALOG)
}
