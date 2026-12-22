// How the values a page gives are written: a text as it is, a number in the user's language.

import type { PluginValue, PluginValueStyle } from '@shared/plugin-page'
import {
  bytes,
  calendarDate,
  clockTime,
  count,
  duration,
  fullTime,
  mediumAgo,
  money,
  percent,
} from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'

const NUMBERS = new Map<string, Intl.NumberFormat>()

function plainNumber(value: number): string {
  const locale = currentLocale()
  let format = NUMBERS.get(locale)
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
    NUMBERS.set(locale, format)
  }
  return format.format(value)
}

function withUnit(text: string, unit: string | undefined): string {
  if (!unit) return text
  return unit === '%' ? `${text}%` : `${text}\u00a0${unit}`
}

/** Whether the numbers of the style are amounts, which stand at the end of a table's column. */
export function isAmount(style: PluginValueStyle): boolean {
  return !['date', 'time', 'dateTime', 'ago'].includes(style.format ?? 'number')
}

/** An amount of money on an axis, whose round ones need no cents. */
export function axisMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat(currentLocale(), {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(value)
  } catch {
    return money(value, currency)
  }
}

export function valueText(value: PluginValue, style: PluginValueStyle, now = Date.now()): string {
  if (typeof value === 'string') return value
  switch (style.format) {
    case 'compact':
      return withUnit(count(value), style.unit)
    case 'percent':
      return percent(value)
    case 'bytes':
      return value < 0 ? `-${bytes(-value)}` : bytes(value)
    case 'duration':
      if (Math.abs(value) < 1000) return withUnit(plainNumber(value), 'ms')
      return value < 0 ? `-${duration(-value)}` : duration(value)
    case 'currency':
      return money(value, style.unit ?? '')
    case 'date':
      return calendarDate(value)
    case 'time':
      return clockTime(value)
    case 'dateTime':
      return fullTime(value)
    case 'ago':
      return mediumAgo(value, now)
    default:
      return withUnit(plainNumber(value), style.unit)
  }
}
