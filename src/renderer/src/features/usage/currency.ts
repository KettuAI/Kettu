// Multi-currency formatting and gateway timing helpers for the Usage page.

import type { CurrencyAmounts } from '@shared/usage'
import { currentLocale } from '@renderer/lib/i18n'

const DAY_MS = 86_400_000

const summaryFormatters = new Map<string, Intl.NumberFormat>()
const wholeFormatters = new Map<string, Intl.NumberFormat>()
const requestFormatters = new Map<string, Intl.NumberFormat>()
const microFormatters = new Map<string, Intl.NumberFormat>()

function getCurrencyFormatter(
  cache: Map<string, Intl.NumberFormat>,
  locale: string,
  currency: string,
  minDigits: number,
  maxDigits: number,
): Intl.NumberFormat | null {
  const key = `${locale}|${currency}|${minDigits}|${maxDigits}`
  let fmt = cache.get(key)
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: minDigits,
        maximumFractionDigits: maxDigits,
      })
      cache.set(key, fmt)
    } catch {
      return null
    }
  }
  return fmt
}

/**
 * Formats one monetary amount in its own currency without FX conversion.
 * Summary precision shows cents under 1000 (e.g. "¥31.20", "$4.85"); request precision adapts
 * down to 4 decimals so sub-cent API requests never round misleadingly to zero.
 */
export function formatCurrencyAmount(
  amount: number,
  currency: string,
  precision: 'summary' | 'request' = 'summary',
  locale = currentLocale(),
): string {
  const code = currency.trim().toUpperCase()
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0

  if (precision === 'request') {
    if (safe === 0) {
      return (
        getCurrencyFormatter(summaryFormatters, locale, code, 2, 2)?.format(0) ?? `0.00 ${code}`
      )
    }
    if (safe < 0.0001) {
      const floor =
        getCurrencyFormatter(microFormatters, locale, code, 4, 4)?.format(0.0001) ??
        `0.0001 ${code}`
      return `<${floor}`
    }
    if (safe < 0.01) {
      return (
        getCurrencyFormatter(microFormatters, locale, code, 3, 4)?.format(safe) ??
        `${safe.toFixed(4)} ${code}`
      )
    }
    if (safe < 1) {
      return (
        getCurrencyFormatter(requestFormatters, locale, code, 3, 3)?.format(safe) ??
        `${safe.toFixed(3)} ${code}`
      )
    }
  }

  if (safe >= 1000) {
    return (
      getCurrencyFormatter(wholeFormatters, locale, code, 0, 0)?.format(safe) ??
      `${Math.round(safe)} ${code}`
    )
  }
  return (
    getCurrencyFormatter(summaryFormatters, locale, code, 2, 2)?.format(safe) ??
    `${safe.toFixed(2)} ${code}`
  )
}

/** Stable currency display order: CNY first in Chinese locales, USD first elsewhere. */
export function orderedCurrencies(
  costs: CurrencyAmounts | undefined,
  locale = currentLocale(),
): [string, number][] {
  if (!costs) return []
  const entries = Object.entries(costs).filter(
    (entry): entry is [string, number] =>
      typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0,
  )
  const zh = locale.toLowerCase().startsWith('zh')
  const rank = (code: string): number => {
    const upper = code.toUpperCase()
    if (zh) return upper === 'CNY' ? 0 : upper === 'USD' ? 1 : 2
    return upper === 'USD' ? 0 : upper === 'CNY' ? 1 : 2
  }
  return entries
    .map(([code, amount]): [string, number] => [code.toUpperCase(), amount])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
}

/**
 * Formats a multi-currency total as "¥31.20 · $4.85" without converting between currencies.
 * Falls back to `fallbackUsd` when `costs` is empty/absent.
 */
export function formatCurrencyList(
  costs: CurrencyAmounts | undefined,
  fallbackUsd: number | null = null,
  precision: 'summary' | 'request' = 'summary',
  locale = currentLocale(),
): { text: string | null; currencies: string[]; entries: [string, number][] } {
  let entries = orderedCurrencies(costs, locale)
  if (entries.length === 0 && fallbackUsd !== null && Number.isFinite(fallbackUsd)) {
    entries = [['USD', fallbackUsd]]
  }
  if (entries.length === 0) return { text: null, currencies: [], entries: [] }
  const positive = entries.filter(([, value]) => value > 0)
  const shown = positive.length > 0 ? positive : entries
  return {
    text: shown
      .map(([code, amount]) => formatCurrencyAmount(amount, code, precision, locale))
      .join(' · '),
    currencies: shown.map(([code]) => code),
    entries: shown,
  }
}

/** Localized currency display names (e.g. "人民币和美元" / "US dollars and Chinese yuan"). */
export function formatCurrencyNames(
  currencies: readonly string[],
  locale = currentLocale(),
): string {
  let dn: Intl.DisplayNames | null = null
  try {
    dn = new Intl.DisplayNames([locale], { type: 'currency' })
  } catch {
    dn = null
  }
  const names = currencies.map((code) => dn?.of(code) ?? code)
  try {
    return new Intl.ListFormat(locale, { type: 'conjunction' }).format(names)
  } catch {
    return names.join(', ')
  }
}

/** Formats milliseconds compactly for gateway latency figures ("2 ms", "0.7 s", "12.6 s", "60 s"). */
export function formatLatency(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1)} s`
  if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, '')} s`
  return `${Math.round(sec)} s`
}

/** Formats TTFT and total duration for a log row: "0.7 · 6.4 s", "— · 0.3 s", "0.6 s · …". */
export function formatTtftAndTotal(
  ttftMs: number | null,
  totalMs: number | null,
  running = false,
): string {
  if (running) {
    const first = ttftMs !== null && ttftMs >= 0 ? formatSecondsCompact(ttftMs) : '…'
    return `${first} · …`
  }
  if (totalMs === null || !Number.isFinite(totalMs)) return '—'
  const totalSec = formatSecondsNumber(totalMs)
  if (ttftMs === null || !Number.isFinite(ttftMs)) {
    return `— · ${totalSec} s`
  }
  return `${formatSecondsNumber(ttftMs)} · ${totalSec} s`
}

function formatSecondsNumber(ms: number): string {
  const sec = Math.max(0, ms) / 1000
  if (sec >= 60) return String(Math.round(sec))
  return sec.toFixed(1)
}

function formatSecondsCompact(ms: number): string {
  return `${formatSecondsNumber(ms)} s`
}

/** Local month bounds [start, end), remaining days until month end, and fraction of month elapsed. */
export function monthWindow(now = Date.now()): {
  from: number
  to: number
  daysLeft: number
  passed: number
} {
  const d = new Date(now)
  const from = new Date(d.getFullYear(), d.getMonth(), 1).getTime()
  const to = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()
  const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const daysLeft = Math.max(0, Math.round((to - todayStart) / DAY_MS))
  const totalMs = Math.max(1, to - from)
  const passed = Math.min(1, Math.max(0, (now - from) / totalMs))
  return { from, to, daysLeft, passed }
}
