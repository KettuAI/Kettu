import {
  LESS_IS_BETTER,
  formatNumber,
  stateOf,
  toNumber,
  withUnit,
  type ReplyCard,
} from '@shared/reply-cards'

// The numbers of a card's table, and what its title is about.

export interface Series {
  name: string
  values: number[]
}

/** The columns of numbers after the first, which names the rows. */
export function seriesOf(card: ReplyCard): Series[] {
  return (card.head ?? [])
    .slice(1)
    .map((name, i) => ({ name, values: card.rows.map((row) => toNumber(row[i + 1])) }))
    .filter(({ values }) => values.length === 0 || values.some(Number.isFinite))
}

export const namesOfRows = (card: ReplyCard): string[] =>
  card.rows.map((row) => (row[0] ?? '').replaceAll('`', ''))

export const showNumber = (card: ReplyCard) => (value: number) =>
  Number.isFinite(value) ? withUnit(formatNumber(value), card.set.unit) : '—'

/** The one of `names` the card is about: its `focus`, or the only one its title mentions. */
export function focusOf(card: ReplyCard, names: readonly string[]): string | null {
  const { focus, title = '' } = card.set
  if (focus !== undefined && names.includes(focus)) return focus
  const named = names.filter((name) => name.length > 1 && title.includes(name))
  return named.length === 1 ? named[0]! : null
}

export interface Change {
  text: string
  tone: 'ok' | 'warn' | undefined
}

/** From one value to the next in percent; a tone only where less is plainly better. */
export function changeOf(from: number, to: number, unit = ''): Change | null {
  if (!from || !Number.isFinite(to) || !Number.isFinite(from)) return null
  const percent = ((to - from) / Math.abs(from)) * 100
  const rounded = Math.round(percent)
  return {
    text: rounded === 0 ? '' : `${rounded > 0 ? '+' : '−'}${Math.abs(rounded)}%`,
    tone:
      Math.abs(percent) < 2.5 || !LESS_IS_BETTER.test(unit)
        ? undefined
        : percent < 0
          ? 'ok'
          : 'warn',
  }
}

const STEPS = [1, 2, 2.5, 5, 10]

/** Round values from below `low` to above `high`, about `count` of them. */
export function ticks(low: number, high: number, count: number): number[] {
  const span = high - low || 1
  const power = 10 ** Math.floor(Math.log10(span / count))
  const step = (STEPS.find((k) => span / (k * power) <= count) ?? 10) * power
  const from = Math.floor(low / step) * step
  const to = Math.ceil(high / step - 1e-9) * step
  const marks: number[] = []
  for (let value = from; value <= to + step / 2; value += step) marks.push(+value.toFixed(10))
  return marks
}

export type Point = readonly [x: number, y: number]

export const one = (value: number): string => String(+value.toFixed(1))

/** A smooth line through `points` that never swings past them (monotone cubic). */
export function curve(points: readonly Point[]): string {
  const n = points.length
  if (n < 3) return points.map(([x, y], i) => `${i ? 'L' : 'M'}${one(x)} ${one(y)}`).join('')
  const dx: number[] = []
  const slope: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1]![0] - points[i]![0]
    slope[i] = (points[i + 1]![1] - points[i]![1]) / dx[i]!
  }
  const tangent = points.map((_, i) => {
    if (i === 0) return slope[0]!
    if (i === n - 1) return slope[n - 2]!
    const [before, after] = [slope[i - 1]!, slope[i]!]
    if (before * after <= 0) return 0
    const [a, b] = [dx[i - 1]!, dx[i]!]
    return (3 * (a + b)) / ((2 * b + a) / before + (b + 2 * a) / after)
  })
  let path = `M${one(points[0]![0])} ${one(points[0]![1])}`
  for (let i = 0; i < n - 1; i++) {
    const third = dx[i]! / 3
    const [[x0, y0], [x1, y1]] = [points[i]!, points[i + 1]!]
    path +=
      `C${one(x0 + third)} ${one(y0 + tangent[i]! * third)} ` +
      `${one(x1 - third)} ${one(y1 - tangent[i + 1]! * third)} ${one(x1)} ${one(y1)}`
  }
  return path
}

/** A bar standing on its base with rounded corners at the end away from it. */
export function column(
  x: number,
  base: number,
  end: number,
  width: number,
  radius: number,
): string {
  const height = Math.abs(base - end)
  if (!(height > 0)) return ''
  const r = Math.min(radius, width / 2, height)
  const dir = end < base ? 1 : -1
  return (
    `M${one(x)} ${one(base)}V${one(end + dir * r)}` +
    `Q${one(x)} ${one(end)} ${one(x + r)} ${one(end)}H${one(x + width - r)}` +
    `Q${one(x + width)} ${one(end)} ${one(x + width)} ${one(end + dir * r)}V${one(base)}Z`
  )
}

export type ColumnKind = 'text' | 'number' | 'bar' | 'state'

/** Whether every filled cell of a column names a state. */
export function isStateColumn(cells: readonly string[]): boolean {
  const filled = cells.filter((cell) => cell !== '')
  return filled.length >= 2 && filled.every((cell) => stateOf(cell) !== null)
}

const SERIES_COLORS = ['var(--rc-1)', 'var(--rc-2)', 'var(--rc-3)', 'var(--rc-4)']
const RAMP = ['var(--rc-step-1)', 'var(--rc-step-2)', 'var(--rc-step-3)', 'var(--rc-step-4)']

/** The color of a series: its own while there are few, else steps of one. */
export const colorOf = (index: number, count: number): string =>
  count > SERIES_COLORS.length ? RAMP[index % RAMP.length]! : SERIES_COLORS[index]!
