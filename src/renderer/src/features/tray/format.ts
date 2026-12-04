// The panel's words for times, windows and amounts, in the language it shows.

import type { PlanLimit } from '@shared/agent-host'
import { windowParts } from '@shared/plan-limits'
import { panelI18n, t } from './i18n'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const locale = (): string => panelI18n.language

/** A window's name: Kettu's for the windows it knows, else the agent's own. */
export function windowLabel(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const name =
    parts.count === null
      ? t(`window.${parts.kind}`)
      : t(`window.${parts.kind}`, { count: parts.count })
  const scoped = parts.scope ? t('window.scoped', { window: name, scope: parts.scope }) : name
  return parts.provider ? `${parts.provider} · ${scoped}` : scoped
}

/** When `at` comes: its time today, its weekday within a week, else its date. */
export function clockTime(at: number, now: number): string {
  const date = new Date(at)
  const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
  if (new Date(now).toDateString() === date.toDateString()) {
    return new Intl.DateTimeFormat(locale(), time).format(date)
  }
  if (at - now < 6 * DAY) {
    return new Intl.DateTimeFormat(locale(), { weekday: 'short', ...time }).format(date)
  }
  return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' }).format(date)
}

/** How long until `at`, in hours and minutes within a day. */
export function untilText(at: number, now: number): string {
  const left = Math.max(0, at - now)
  if (left >= DAY) return clockTime(at, now)
  const h = Math.floor(left / HOUR)
  const m = Math.max(h > 0 ? 0 : 1, Math.round((left % HOUR) / MINUTE))
  return t('limits.in', {
    duration: h > 0 ? t('duration.hours', { h, m }) : t('duration.minutes', { m }),
  })
}

/** How long ago `at` was. */
export function agoText(at: number, now: number): string {
  const past = Math.max(0, now - at)
  if (past >= DAY) return t('ago.days', { count: Math.floor(past / DAY) })
  if (past >= HOUR) return t('ago.hours', { count: Math.floor(past / HOUR) })
  return t('ago.minutes', { count: Math.max(1, Math.floor(past / MINUTE)) })
}

/** An amount of money, or of a unit of the provider's own. */
export function amountText(amount: number, currency: string): string {
  if (/^[A-Z]{3}$/.test(currency)) {
    return new Intl.NumberFormat(locale(), { style: 'currency', currency }).format(amount)
  }
  const number = new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format(amount)
  return `${number} ${currency}`
}
