// Where the parts of a page's chart stand: its scale, the names on its axis, its lines and slices.

import type { PluginChartBlock, PluginChartSeries } from '@shared/plugin-page'
import { niceStep } from '@renderer/features/usage/plot'

/** Colours by the place of a series, never by its size, so one keeps its colour when others go. */
export const SERIES_COLORS = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
  'var(--series-6)',
] as const
/** What is left of a donut past its largest slices. */
const REST_COLOR = 'var(--context-6)'
/** Slices of a donut that have a colour of their own. */
const SLICES = 5
/** A line whose lowest point is above this share of its highest starts its axis there. */
const HIGH = 0.6

export interface Scale {
  min: number
  max: number
  ticks: number[]
}

/** An axis with about `lines` steps of a round size that holds every value. */
export function scaleOf(block: PluginChartBlock, lines: number): Scale {
  const { chart, series } = block
  const points = (block.times ?? block.labels ?? []).length
  let low = 0
  let high = 0
  if (chart === 'stacked-bar') {
    for (let i = 0; i < points; i += 1) {
      high = Math.max(
        high,
        series.reduce((sum, { values }) => sum + (values[i] ?? 0), 0),
      )
    }
  } else {
    let least = Infinity
    let most = -Infinity
    for (const { values } of series) {
      for (const value of values) {
        if (value === null) continue
        least = Math.min(least, value)
        most = Math.max(most, value)
      }
    }
    if (most === -Infinity) return { min: 0, max: 1, ticks: [0, 1] }
    low = Math.min(0, least)
    high = Math.max(0, most)
    // Bars and areas are measured from zero; a line is read by its shape.
    if (chart === 'line' && least > 0 && least > most * HIGH && most > least) low = least
    if (chart === 'line' && most < 0 && most < least * HIGH && most > least) high = most
  }
  if (high === low) high = low + 1
  const step = niceStep((high - low) / lines)
  const min = Math.floor(low / step + 1e-9) * step
  const max = Math.ceil(high / step - 1e-9) * step
  const ticks: number[] = []
  const count = Math.round((max - min) / step)
  // Added up in steps rather than by adding, so no tick reads 0.30000000000000004.
  for (let i = 0; i <= count; i += 1) ticks.push(Number((min + i * step).toPrecision(12)))
  return { min, max, ticks }
}

export interface Slice {
  name: string
  value: number
  share: number
  /** The share of those before it, where it begins. */
  from: number
  color: string
}

/** A donut's slices from the largest, those past the first five as one. */
export function slicesOf(block: PluginChartBlock, rest: string): Slice[] {
  const { values } = block.series[0]!
  const names = block.labels ?? []
  const all = names
    .map((name, i) => ({ name, value: values[i] ?? 0 }))
    .filter((slice) => slice.value > 0)
    .sort((a, b) => b.value - a.value)
  const total = all.reduce((sum, slice) => sum + slice.value, 0)
  const named = all.length <= SLICES + 1 ? all : all.slice(0, SLICES)
  const others = all.slice(named.length)
  const parts = named.map((slice, i) => ({ ...slice, color: SERIES_COLORS[i] as string }))
  if (others.length > 0) {
    const value = others.reduce((sum, slice) => sum + slice.value, 0)
    parts.push({ name: rest, value, color: REST_COLOR })
  }
  const slices: Slice[] = []
  let from = 0
  for (const part of parts) {
    const share = part.value / total
    slices.push({ ...part, share, from })
    from += share
  }
  return slices
}

/** The points of a line in runs, broken where nothing is known. */
export function runsOf(
  values: PluginChartSeries['values'],
  x: (i: number) => number,
  y: (value: number) => number,
): { x: number; y: number }[][] {
  const runs: { x: number; y: number }[][] = []
  let run: { x: number; y: number }[] | null = null
  for (const [i, value] of values.entries()) {
    if (value === null) {
      run = null
      continue
    }
    if (!run) runs.push((run = []))
    run.push({ x: x(i), y: y(value) })
  }
  return runs
}

export function linePath(run: readonly { x: number; y: number }[]): string {
  return run.map((point, i) => `${i === 0 ? 'M' : 'L'}${point.x},${point.y}`).join('')
}

/** A bar from the zero line, rounded at the end that is away from it. */
export function barPath(x: number, w: number, zero: number, end: number, r: number): string {
  const h = Math.abs(end - zero)
  const radius = Math.max(0, Math.min(r, w / 2, h))
  const s = end <= zero ? 1 : -1
  return `M${x},${zero}V${end + s * radius}Q${x},${end} ${x + radius},${end}H${x + w - radius}Q${x + w},${end} ${x + w},${end + s * radius}V${zero}Z`
}

/** A slice of a ring around 0,0 between two shares of the whole, from the top on. */
export function slicePath(from: number, to: number, outer: number, inner: number): string {
  // A whole ring has no two ends, so it stops just short of one.
  const end = Math.min(to, from + 0.99999)
  const at = (share: number, r: number) => {
    const angle = share * 2 * Math.PI - Math.PI / 2
    return `${(Math.cos(angle) * r).toFixed(3)},${(Math.sin(angle) * r).toFixed(3)}`
  }
  const large = end - from > 0.5 ? 1 : 0
  return `M${at(from, outer)}A${outer},${outer} 0 ${large} 1 ${at(end, outer)}L${at(end, inner)}A${inner},${inner} 0 ${large} 0 ${at(from, inner)}Z`
}

/** The points an axis names: evenly apart, as many as there is room for, the last one of them. */
export function namedPoints(count: number, room: number, width: number): number[] {
  if (count === 0) return []
  const most = Math.max(1, Math.floor(room / width))
  const every = Math.max(1, Math.ceil(count / most))
  const out: number[] = []
  for (let i = count - 1; i >= 0; i -= every) out.unshift(i)
  return out
}

export const PAD_TOP = 10
export const PAD_BOTTOM = 22
const PAD_RIGHT = 8

/** Where a chart's points and values stand in a plot of a size. */
export interface Geometry {
  width: number
  height: number
  /** The first pixel right of the axis's figures. */
  left: number
  /** The room of the points together, and of one of them. */
  room: number
  slot: number
  count: number
  scale: Scale
  /** Where the bars and areas stand on. */
  zero: number
  x(i: number): number
  y(value: number): number
  /** What the tooltip of a point stands on: the highest of its values. */
  top(i: number): number
}

export function geometryOf(
  block: PluginChartBlock,
  scale: Scale,
  { width, height, left }: { width: number; height: number; left: number },
): Geometry {
  const { chart, series, times } = block
  const count = (times ?? block.labels ?? []).length
  const line = chart === 'line' || chart === 'area'
  const room = Math.max(0, width - left - PAD_RIGHT)
  const slot = count > 0 ? room / count : 0
  const first = times?.[0] ?? 0
  const span = times && count > 1 ? times[count - 1]! - first : 0
  // Points in time stand where they were, when they are in order.
  const inTime = span > 0 && times!.every((time, i) => i === 0 || time >= times![i - 1]!)
  const x = (i: number) => {
    if (!line) return left + slot * (i + 0.5)
    if (count === 1) return left + room / 2
    const share = inTime ? (times![i]! - first) / span : i / (count - 1)
    return left + 4 + share * Math.max(0, room - 8)
  }
  const y = (value: number) => {
    const share = (value - scale.min) / (scale.max - scale.min)
    return PAD_TOP + (1 - share) * Math.max(0, height - PAD_TOP - PAD_BOTTOM)
  }
  const top = (i: number) => {
    if (chart === 'stacked-bar') return y(stackOf(block, i))
    const values = series.map((item) => item.values[i] ?? null).filter((value) => value !== null)
    return y(values.length > 0 ? Math.max(...values, scale.min) : scale.min)
  }
  const zero = y(Math.min(Math.max(0, scale.min), scale.max))
  return { width, height, left, room, slot, count, scale, zero, x, y, top }
}

/** All of a stacked bar. */
export function stackOf(block: PluginChartBlock, i: number): number {
  return block.series.reduce((sum, { values }) => sum + (values[i] ?? 0), 0)
}

/** The point nearest to a place across the plot. */
export function nearestPoint({ count, x }: Geometry, at: number): number {
  let nearest = 0
  for (let i = 1; i < count; i += 1) {
    if (Math.abs(x(i) - at) < Math.abs(x(nearest) - at)) nearest = i
  }
  return nearest
}
