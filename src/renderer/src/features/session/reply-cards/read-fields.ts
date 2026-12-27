import { evalGenUiExpr, type GenUiState } from '@shared/genui'
import {
  formatNumber,
  isNumeric,
  toNumber,
  unitOf,
  withUnit,
  type ReplyCard,
} from '@shared/reply-cards'
import type { CardMemory, CardValue } from '@renderer/stores/reply-cards'

type Control =
  | { type: 'range'; min: number; max: number; step: number }
  | { type: 'number'; step: number }
  | { type: 'pick'; options: string[] }
  | { type: 'switch' }
  | { type: 'text'; hint: string }

export interface Field {
  key: string
  name: string
  unit: string
  /** The value the agent gave. */
  start: CardValue
  control: Control
}

const RANGE = /^(-?[\d.]+)\s*\.\.\s*(-?[\d.]+)(?:\s*\/\s*([\d.]+))?\s*(.*)$/
const SWITCH = /^(?:开关|switch|toggle|on\/off|yes\/no)$/i
const ON = /^(?:开|开启|是|on|yes|true)$/i
const OFF = /^(?:关|关闭|否|off|no|false)$/i

/** A step that moves a number by about a tenth of its size. */
const stepOf = (value: number): number =>
  Number.isInteger(value)
    ? Math.max(1, 10 ** (Math.floor(Math.log10(Math.abs(value) || 1)) - 1))
    : 10 ** Math.floor(Math.log10(Math.abs(value) || 1) - 1)

/**
 * The values of a form. The short table is Name | Value | Unit; the long one, Name | Key | Control
 * | Value, is what `out:` lines count with, and its control is a range as `10..500/10 GB`, a list
 * of options, or a switch.
 */
export function readFields(card: ReplyCard): Field[] {
  const head = card.head ?? []
  const at = (names: RegExp) => head.findIndex((name, i) => i > 0 && names.test(name))
  const controlColumn = at(/^(?:控件|范围|选项|control|range|options)/i)
  const keyed = card.rows.every((row) => /^[a-z]\w*$/i.test(row[1] ?? '')) && head.length > 3
  if (controlColumn < 0 && !keyed) {
    const valueColumn = Math.max(1, at(/^(?:当前|默认|现在|值|数值|value|default|current)/i))
    const unitColumn = at(/^(?:单位|unit)/i)
    return card.rows.map((row, i) => {
      const value = row[valueColumn] ?? ''
      const base = { key: `p${i}`, name: row[0] ?? '', unit: row[unitColumn] ?? '' }
      if (isNumeric(value)) {
        const start = toNumber(value)
        return {
          ...base,
          unit: base.unit || unitOf(value),
          start,
          control: { type: 'number', step: stepOf(start) },
        }
      }
      if (ON.test(value) || OFF.test(value)) {
        return { ...base, start: ON.test(value), control: { type: 'switch' } }
      }
      return { ...base, start: value, control: { type: 'text', hint: '' } }
    })
  }
  const keyColumn = keyed ? 1 : -1
  const column = controlColumn > 0 ? controlColumn : 2
  const startColumn = Math.max(at(/^(?:当前|默认|现在|值|数值|value|default|current|start)/i), -1)
  return card.rows.map((row, i) => {
    const control = row[column] ?? ''
    const start = row[startColumn > 0 ? startColumn : 3] ?? ''
    const base = { key: row[keyColumn] || `p${i}`, name: row[0] ?? '' }
    const range = RANGE.exec(control)
    if (range) {
      const [min, max] = [Number(range[1]), Number(range[2])]
      const value = toNumber(start)
      return {
        ...base,
        unit: range[4] ?? '',
        start: Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min,
        control: { type: 'range', min, max, step: Number(range[3]) || 1 },
      }
    }
    if (SWITCH.test(control)) {
      return { ...base, unit: '', start: ON.test(start), control: { type: 'switch' } }
    }
    const options = control.split(/\s*[,，]\s*/).filter(Boolean)
    if (options.length > 1) {
      return {
        ...base,
        unit: '',
        start: options.includes(start) ? start : options[0]!,
        control: { type: 'pick', options },
      }
    }
    return { ...base, unit: '', start, control: { type: 'text', hint: control } }
  })
}

export const valueOf = (field: Field, memory: CardMemory): CardValue =>
  memory.values?.[field.key] ?? field.start

/** Long and fractional numbers keep their precision here, since the user sets and sends them. */
export function written(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const clean = Number.isInteger(value) ? value : Number(value.toPrecision(15))
  return (clean === 0 ? 0 : clean).toLocaleString('en-US', { maximumFractionDigits: 20 })
}

/** Values that cover the widest formatted label a range slider can show. */
export function rangeWidthValues(
  control: { min: number; max: number; step: number },
  current?: number,
): number[] {
  const { min, max, step } = control
  const samples = [min, max]
  if (current !== undefined) samples.push(current)
  if (step > 0 && max > min) {
    const steps = Math.floor((max - min) / step)
    if (min + step <= max) samples.push(min + step)
    if (max - step >= min) samples.push(max - step)
    if (steps > 0) {
      samples.push(min + steps * step)
      if (steps > 1) samples.push(min + (steps - 1) * step)
    }
  }
  return samples
}

/** The values as the user's message states them, one a line. */
export function formLines(
  fields: readonly Field[],
  memory: CardMemory,
  words: { on: string; off: string },
): { name: string; value: string }[] {
  return fields.map((field) => {
    const value = valueOf(field, memory)
    return {
      name: field.name,
      value:
        typeof value === 'number'
          ? withUnit(written(value), field.unit)
          : typeof value === 'boolean'
            ? value
              ? words.on
              : words.off
            : value,
    }
  })
}

export interface Output {
  name: string
  unit: string
  text: string
  /** How far it is from what the agent's values give. */
  change: number
}

export function outputsOf(card: ReplyCard, fields: readonly Field[], memory: CardMemory): Output[] {
  const state = (now: boolean): GenUiState =>
    Object.fromEntries(
      fields.map((field) => [field.key, now ? valueOf(field, memory) : field.start]),
    )
  const [now, before] = [state(true), state(false)]
  return card.outs.flatMap((line) => {
    const match = /^(.*?)\s*(?:\((.*?)\)|（(.*?)）)?\s*=\s*(.+)$/.exec(line)
    if (!match) return []
    const value = evalGenUiExpr(match[4]!, now)
    const was = evalGenUiExpr(match[4]!, before)
    if (value === null) return []
    return [
      {
        name: match[1]!,
        unit: match[2] ?? match[3] ?? '',
        text: typeof value === 'number' ? formatNumber(value) : String(value),
        change: typeof value === 'number' && typeof was === 'number' ? value - was : 0,
      },
    ]
  })
}
