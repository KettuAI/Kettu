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

/** Lays out what only the drawn table tells; `start` is where the pinned column begins. */
function settle(
  scroller: HTMLElement,
  table: HTMLTableElement,
  wanted: number | null,
): TableSlide & { start: number } {
  const names = Array.from(table.tHead?.rows[0]?.cells ?? [])
  const room = scroller.clientWidth
  const at = scroller.scrollLeft
  const set = (name: string, px: number) => table.style.setProperty(name, `${px}px`)
  for (const name of ['--table-gap', '--table-last', '--table-end', '--table-room']) {
    table.style.removeProperty(name)
  }
  if (names.length < 2 || room === 0 || scroller.scrollWidth <= room + 1) {
    return { ...STILL, start: 0 }
  }
  set('--table-room', room)
  // A pinned column stands where it belongs only at the start.
  scroller.scrollLeft = 0
  set('--table-gap', peekGap(names, room))

  const last = names.length - 1
  const pinnable = names.map((name, index) => index < last && name.offsetWidth <= room / 2)
  const pinned = wanted !== null && pinnable[wanted] ? wanted : null
  const beside = pinned === null ? 0 : names[pinned]!.offsetWidth
  if (beside > 0) set('--table-room', room - beside)

  // The last column takes what is missing for the far end to stop at the start of a column. Numbers
  // take it after them, or it would push them out of sight at the near end.
  const end = scroller.scrollWidth - room
  const stops = names.map((name, index) =>
    pinned !== null && index > pinned ? name.offsetLeft - beside : name.offsetLeft,
  )
  const missing = Math.max(0, (stops.find((stop) => stop >= end - 1) ?? end) - end)
  if (names[last]!.hasAttribute('data-numeric')) set('--table-end', missing)
  else set('--table-last', names[last]!.offsetWidth + missing)
  const start = pinned === null ? 0 : names[pinned]!.offsetLeft
  scroller.scrollLeft = at
  return { slides: true, pinnable, pinned, start }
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
    let pending = 0
    let start: number | null = null
    const markStuck = () =>
      frame.toggleAttribute('data-stuck', start !== null && frame.scrollLeft > start + 1)
    const apply = () => {
      pending = 0
      const next = settle(frame, el, wanted)
      start = next.pinned === null ? null : next.start
      markStuck()
      setSlide((prev) => (isSame(prev, next) ? prev : next))
    }
    const isSettled = () => el.style.getPropertyValue('--table-room') !== ''
    const later = () => {
      if (pending === 0) pending = requestAnimationFrame(apply)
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
      if (pending !== 0) cancelAnimationFrame(pending)
      stop()
      frame.removeEventListener('scroll', markStuck)
    }
  }, [scroller, table, wanted, layout])
  return slide
}
