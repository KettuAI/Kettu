import { createContext, useEffect, useState, type RefObject } from 'react'
import { AFTER_NUMBERS_PX, COLUMN_GAP_PX } from './table-columns'
import { observeTable, tableInlineSizes } from './table-room'

/** What a table wider than its frame does: it slides, and one of its columns may be pinned. */
export interface TableSlide {
  slides: boolean
  /** The columns that may be pinned: all but the last and those over half of the width. */
  pinnable: readonly boolean[]
  /** The column that is pinned here, which one too wide for this frame is not. */
  pinned: number | null
}

/** The pins of a table: where it stands, and what pins a column or lets it go. */
export interface TablePins {
  slide: TableSlide
  pin: (column: number | null) => void
}

export const TablePinsContext = createContext<TablePins | null>(null)

const STILL: TableSlide = { slides: false, pinnable: [], pinned: null }

// How much of the next column shows at the right edge, and how far the gaps may give for it.
const PEEK_PX = 36
const MOST_CLOSER_PX = 5
const MOST_APART_PX = 12

/**
 * The gap that lets part of the next column show at the right edge: one that falls between two
 * columns looks as if the table ended there.
 */
function peekGap(names: readonly HTMLElement[], room: number): number {
  const ends = names.map((name, index) => {
    const next = names[index + 1]
    if (!next) return name.offsetLeft + name.offsetWidth
    const beforeText = name.hasAttribute('data-numeric') && !next.hasAttribute('data-numeric')
    return next.offsetLeft - COLUMN_GAP_PX - (beforeText ? AFTER_NUMBERS_PX : 0)
  })
  const next = ends.findIndex((end) => end > room)
  const shown = room - (names[next]?.offsetLeft ?? 0)
  if (next < 1 || shown >= PEEK_PX) return COLUMN_GAP_PX
  const closer = Math.ceil((PEEK_PX - shown) / next)
  if (closer <= MOST_CLOSER_PX) return COLUMN_GAP_PX - closer
  if (next < 2) return COLUMN_GAP_PX
  const apart = Math.ceil((room - ends[next - 1]! + PEEK_PX / 2) / (next - 1))
  return apart <= MOST_APART_PX ? COLUMN_GAP_PX + apart : COLUMN_GAP_PX
}

type SlideJob = {
  frame: HTMLElement
  el: HTMLTableElement
  wanted: number | null
  apply: (next: TableSlide & { start: number }) => void
}
const pending = new Set<SlideJob>()
let slideRaf = 0

function setPx(s: CSSStyleDeclaration, k: string, px: number | null): void {
  const v = px === null ? '' : `${px}px`
  if (s.getPropertyValue(k) !== v) s.setProperty(k, v)
}

function readPin(names: HTMLElement[], room: number, wanted: number | null) {
  const last = names.length - 1
  const pinnable = names.map((name, index) => index < last && name.offsetWidth <= room / 2)
  const pinned = wanted !== null && pinnable[wanted] ? wanted : null
  const beside = pinned === null ? 0 : names[pinned]!.offsetWidth
  return { last, beside, slide: { slides: true, pinnable, pinned } }
}
type SlidePin = ReturnType<typeof readPin>

function readTail(scroller: HTMLElement, names: HTMLElement[], room: number, p: SlidePin) {
  const { last, beside, slide } = p
  const { pinned } = slide
  // The last column takes what is missing for the far end to stop at the start of a column. Numbers
  // take it after them, or it would push them out of sight at the near end.
  const end = scroller.scrollWidth - room
  const stops = names.map((name, index) =>
    pinned !== null && index > pinned ? name.offsetLeft - beside : name.offsetLeft,
  )
  const missing = Math.max(0, (stops.find((stop) => stop >= end - 1) ?? end) - end)
  const num = names[last]!.hasAttribute('data-numeric')
  const px = num ? missing : names[last]!.offsetWidth + missing
  return { prop: num ? '--table-end' : '--table-last', px }
}

/** Batches slide layout reads and writes across all pending tables per frame. */
function flushSlides(): void {
  slideRaf = 0
  const jobs = [...pending].filter((j) => j.frame.isConnected && j.el.isConnected)
  pending.clear()
  const rows = jobs.map((j) => ({
    ...j,
    s: j.el.style,
    names: Array.from(j.el.tHead?.rows[0]?.cells ?? []),
    room: j.frame.clientWidth,
    at: j.frame.scrollLeft,
  }))
  for (const r of rows) {
    for (const k of ['--table-gap', '--table-last', '--table-end', '--table-room'])
      setPx(r.s, k, null)
  }
  const fits = rows.map((r) => r.names.length < 2 || !r.room || r.frame.scrollWidth <= r.room + 1)
  const wide = rows.filter((_, i) => !fits[i])
  for (const r of wide) setPx(r.s, '--table-room', r.room)
  for (const r of wide) if (r.at !== 0) r.frame.scrollLeft = 0
  const gaps = wide.map((r) => peekGap(r.names, r.room))
  wide.forEach((r, i) => setPx(r.s, '--table-gap', gaps[i]!))
  const pins = wide.map((r) => readPin(r.names, r.room, r.wanted))
  pins.forEach(({ beside: b }, i) => b > 0 && setPx(wide[i]!.s, '--table-room', wide[i]!.room - b))
  const tails = wide.map((r, i) => readTail(r.frame, r.names, r.room, pins[i]!))
  wide.forEach((r, i) => setPx(r.s, tails[i]!.prop, tails[i]!.px))
  const starts = wide.map((r, i) => {
    const { pinned } = pins[i]!.slide
    return pinned === null ? 0 : r.names[pinned]!.offsetLeft
  })
  for (const r of wide) if (r.at !== 0) r.frame.scrollLeft = r.at
  rows.forEach((r, i) => fits[i] && r.apply({ ...STILL, start: 0 }))
  wide.forEach((r, i) => r.apply({ ...pins[i]!.slide, start: starts[i]! }))
}

const isSame = (a: TableSlide, b: TableSlide): boolean =>
  a.slides === b.slides && a.pinned === b.pinned && a.pinnable.join() === b.pinnable.join()

/**
 * Follows whether a table is wider than its frame, and lays out what then depends on the drawn
 * widths. A table that fits costs no layout read. `layout` names the layout it was drawn with.
 */
export function useTableSlide(
  scroller: RefObject<HTMLElement | null>,
  table: RefObject<HTMLTableElement | null>,
  wanted: number | null,
  layout: string,
): TableSlide {
  const [slide, setSlide] = useState(STILL)
  useEffect(() => {
    const frame = scroller.current
    const el = table.current
    if (!frame || !el) return
    let start: number | null = null
    const markStuck = () =>
      frame.toggleAttribute('data-stuck', start !== null && frame.scrollLeft > start + 1)
    const apply = (next: TableSlide & { start: number }) => {
      start = next.pinned === null ? null : next.start
      markStuck()
      setSlide((prev) => (isSame(prev, next) ? prev : next))
    }
    const job: SlideJob = { frame, el, wanted, apply }
    const isSettled = () => el.style.getPropertyValue('--table-room') !== ''
    const later = () => {
      pending.add(job)
      if (slideRaf === 0) slideRaf = requestAnimationFrame(flushSlides)
    }
    const onResize = () => {
      const room = tableInlineSizes.get(frame)?.content ?? 0
      const width = tableInlineSizes.get(el)?.border ?? 0
      if (isSettled() || width > room + 1) later()
    }
    if (isSettled()) later()
    const stop = observeTable([frame, el], onResize)
    frame.addEventListener('scroll', markStuck, { passive: true })
    return () => {
      if (pending.delete(job) && pending.size === 0 && slideRaf !== 0) {
        cancelAnimationFrame(slideRaf)
        slideRaf = 0
      }
      stop()
      frame.removeEventListener('scroll', markStuck)
    }
  }, [scroller, table, wanted, layout])
  return slide
}
