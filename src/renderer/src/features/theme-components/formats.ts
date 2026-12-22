// What `{value | format}` makes of a value, in the language and units of the interface.

import { text, type TemplateFormats } from '@shared/theme-components/expression'
import { countdown } from '@renderer/features/sidebar/plan-usage'
import {
  bytes,
  clockTime,
  compactAgo,
  exactCount,
  mediumAgo,
  monthDay,
  shortDuration,
  tokens,
  usd,
} from '@renderer/lib/format'

const MAX_TEXT = 10_000

/** `make` of the number, or nothing for what is not one, so a missing reading shows no "NaN". */
const ofNumber =
  (make: (value: number, ...args: unknown[]) => string | number | null) =>
  (value: unknown, ...args: unknown[]): string | number => {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    return typeof number === 'number' && Number.isFinite(number)
      ? (make(number, ...args) ?? '')
      : ''
  }
const digits = (value: unknown): number => Math.min(6, Math.max(0, Math.trunc(Number(value) || 0)))
const count = (value: unknown): number =>
  Math.min(MAX_TEXT, Math.max(0, Math.round(Number(value) || 0)))
const two = (value: number): string => String(value).padStart(2, '0')

export const FORMATS: TemplateFormats = {
  percent: ofNumber((value, places) => `${value.toFixed(digits(places))}%`),
  round: ofNumber((value, places) => value.toFixed(digits(places))),
  number: ofNumber((value) => exactCount(value)),
  tokens: ofNumber((value) => tokens(value)),
  money: ofNumber((value) => usd(value)),
  bytes: ofNumber((value) => bytes(value)),
  /** Seconds as a clock: "4:32", "1:02:03". */
  clock: ofNumber((value) => {
    const all = Math.max(0, Math.ceil(value))
    const hours = Math.floor(all / 3600)
    const minutes = Math.floor(all / 60) % 60
    const rest = two(all % 60)
    return hours > 0 ? `${hours}:${two(minutes)}:${rest}` : `${minutes}:${rest}`
  }),
  /** Seconds in their two largest units: "5d 19h", "4h 46m". */
  span: ofNumber((value) => (value < 60 ? shortDuration(value * 1000) : countdown(value * 1000))),
  /** Seconds in the largest unit alone: "5d", "4h". */
  short: ofNumber((value) => {
    const now = Date.now()
    return value < 60 ? shortDuration(value * 1000) : compactAgo(now - value * 1000, now)
  }),
  time: ofNumber((at) => clockTime(at)),
  date: ofNumber((at) => monthDay(at)),
  ago: ofNumber((at) => mediumAgo(at)),
  upper: (value) => text(value).toUpperCase(),
  lower: (value) => text(value).toLowerCase(),
  min: ofNumber((value, other) => Math.min(value, Number(other))),
  max: ofNumber((value, other) => Math.max(value, Number(other))),
  repeat: (value, times) => {
    const unit = text(value)
    return unit.repeat(Math.min(count(times), Math.floor(MAX_TEXT / Math.max(1, unit.length))))
  },
  pad: (value, length, fill) =>
    text(value).padStart(count(length), fill === undefined ? ' ' : text(fill)),
  cut: (value, length) => {
    const all = text(value)
    const room = count(length)
    return all.length > room ? `${all.slice(0, Math.max(0, room - 1))}…` : all
  },
  join: (value, between) =>
    Array.isArray(value)
      ? value.map(text).join(between === undefined ? ', ' : text(between))
      : text(value),
}
