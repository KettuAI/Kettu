// The panel's words for times, windows and amounts, in the language it shows.

import type { PlanLimit } from '@shared/agent-host'
import { formatCompactWindowLabel, windowParts, type WindowKind } from '@shared/plan-limits'
import type { TokenUnit } from '@shared/settings'
import { USD_FORMAT } from '@shared/usage-trend-layout'
import { shownPercent, type LimitView } from '@renderer/lib/plan-limit'
import { panelI18n, t } from './i18n'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const locale = (): string => panelI18n.language

function windowName(
  table: 'window' | 'windowCompact',
  kind: WindowKind,
  count: number | null,
): string {
  return count === null ? t(`${table}.${kind}`) : t(`${table}.${kind}`, { count })
}

/** A window's name: Kettu's for the windows it knows, else the agent's own. */
export function windowLabel(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const name = windowName('window', parts.kind, parts.count)
  const scoped = parts.scope ? t('window.scoped', { window: name, scope: parts.scope }) : name
  return parts.provider ? `${parts.provider} · ${scoped}` : scoped
}

/** Compact window label for narrow 2-column plan-limit cards so model group names stay readable. */
export function compactWindowLabel(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  return formatCompactWindowLabel(limit, {
    windowName: (kind, count) => windowName('window', kind, count),
    compactWindowName: (kind, count) => windowName('windowCompact', kind, count),
    compactScoped: (window, scope) => t('windowCompact.scoped', { window, scope }),
  })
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

/** 安全格式化托盘金额或自定义计费单位，对非法或空货币码自动回退，避免抛出 RangeError。 */
export function amountText(amount: number, currency: string): string {
  const loc = locale()
  const trimmed = typeof currency === 'string' ? currency.trim() : ''
  const formatPlain = (): string =>
    new Intl.NumberFormat(loc, { maximumFractionDigits: 2 }).format(amount)
  if (!trimmed) return formatPlain()

  const upper = trimmed.toUpperCase()
  if (/^[A-Z]{3}$/.test(upper)) {
    try {
      return new Intl.NumberFormat(
        loc,
        upper === 'USD' ? USD_FORMAT : { style: 'currency', currency: upper },
      ).format(amount)
    } catch {
      return `${formatPlain()} ${upper}`
    }
  }
  return `${formatPlain()} ${trimmed}`
}

const kmbCompact = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
})

/** Compact token count respecting the user's `usage.tokenUnit` preference. */
export function compactTokens(value: number, unit: TokenUnit = 'locale'): string {
  if (value <= 0) return '0'
  if (unit === 'kmb') return kmbCompact.format(value)
  return new Intl.NumberFormat(locale(), {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value)
}

/** Compact USD spend formatting for tray usage figures and agent rows. */
export function usdText(value: number): string {
  if (value > 0 && value < 0.01) return '<$0.01'
  return new Intl.NumberFormat(locale(), {
    ...USD_FORMAT,
    minimumFractionDigits: value >= 100 ? 0 : 2,
    maximumFractionDigits: value >= 100 ? 1 : 2,
  }).format(value)
}

/** Short weekday label for 7-day bar tooltips, such as "Mon" (localized via Intl). */
export function weekdayLabel(dayStart: number): string {
  return new Intl.DateTimeFormat(locale(), { weekday: 'short' }).format(dayStart)
}

/** Short clock hour label for today's bar tooltips, such as "08:00" or "8 AM". */
export function hourBucketLabel(timestamp: number): string {
  return new Intl.DateTimeFormat(locale(), {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(timestamp)
}

/** A limit's percent in the view the user chose, such as `28% left`. */
export function percentText(percent: number, view: LimitView): string {
  return t(view === 'left' ? 'limits.left' : 'limits.used', {
    percent: shownPercent(percent, view),
  })
}
