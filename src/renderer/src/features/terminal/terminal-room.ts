// What covers a terminal's foot: the window's notice in a side panel, the password strip, and the
// pill of the agent that uses it. None of them resizes the terminal, whose program would draw again
// for each new size: the screen is lifted instead, and the pill moves off the line with the cursor.

import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { PillSide } from '@renderer/components/control/pill-dock'
import { useHostNoticeRoom } from '@renderer/features/shell/host-notice'
import { getInstance, type Instance } from './xterm-registry'

const STRIP = '.kp-tpassword'
/** The pill's gap from what is under it, and from the box's top (`.kp-tbox__pill`). */
const PILL_GAP = 14
const PILL_TOP = 6
/** How long the cursor rests before the pill moves, as a program that draws moves it all over. */
const PILL_WAIT_MS = 150

/** The last line in view with text or the cursor on it, from 0. */
function lastLine(term: Terminal): number {
  const { cursorY, viewportY } = term.buffer.active
  for (let row = term.rows - 1; row > cursorY; row--) {
    if (
      term.buffer.active
        .getLine(viewportY + row)
        ?.translateToString(true)
        .trim()
    )
      return row
  }
  return cursorY
}

function cellHeight(term: Terminal, fallback: HTMLElement): number {
  const screen = term.element?.querySelector('.xterm-screen')
  return (screen?.clientHeight || fallback.clientHeight) / term.rows
}

/**
 * Lifts the terminal's screen, cut at its top, by as much as keeps the line being typed on above
 * the window's notice, and every line above the password strip while `strip` shows.
 */
export function useTerminalLift(
  instance: Instance | null,
  container: RefObject<HTMLElement | null>,
  strip: boolean,
): void {
  const noticeRoom = useHostNoticeRoom()
  useLayoutEffect(() => {
    const el = container.current
    if (!el || !instance) return
    const notice = el.closest('[data-side-panel]') ? noticeRoom : 0
    const cover = strip ? el.closest('.kp-tbox')?.querySelector<HTMLElement>(STRIP) : null
    if (notice === 0 && !cover) return
    const { term } = instance
    const lift = () => {
      const { cursorY, viewportY, baseY } = term.buffer.active
      const cell = cellHeight(term, el)
      const inBox = el.offsetTop + (el.offsetParent as HTMLElement).offsetTop
      const foot = cover ? cover.offsetTop - inBox : el.clientHeight - notice
      const over = ((cover ? lastLine(term) : cursorY) + 1) * cell - foot
      // Scrolled back, no more is cut than there still is to scroll up to.
      const most = cover && viewportY < baseY ? viewportY * cell : Infinity
      const by = Math.ceil(Math.min(over, most))
      el.style.setProperty('transform', by > 0 ? `translateY(${-by}px)` : null)
    }
    lift()
    const drawn = cover ? term.onRender(lift) : term.onCursorMove(lift)
    const resized = new ResizeObserver(lift)
    resized.observe(el)
    if (cover) resized.observe(cover)
    return () => {
      drawn.dispose()
      resized.disconnect()
      el.style.removeProperty('transform')
    }
  }, [instance, container, noticeRoom, strip])
}

/** A stretch of the box from its top, in px. */
interface Span {
  top: number
  bottom: number
}

/** Where the pill lies: it stays until the cursor's line comes under it, and leaves for a free side. */
function clearSide(now: PillSide, line: Span, foot: number, pill: number): PillSide {
  const at = (side: PillSide): Span =>
    side === 'bottom'
      ? { top: foot - PILL_GAP - pill, bottom: foot - PILL_GAP }
      : { top: PILL_TOP, bottom: PILL_TOP + pill }
  const covers = (side: PillSide) => line.top < at(side).bottom && line.bottom > at(side).top
  if (now !== 'top-end' && !covers(now)) return now
  if (!covers('bottom')) return 'bottom'
  // In a box too low for both, the end of the line is the least likely to hold what is typed.
  return covers('top') ? 'top-end' : 'top'
}

/** The side of the terminal its pill rests on, off the cursor's line, while `shown`. */
export function usePillSide(
  terminalId: string,
  box: RefObject<HTMLElement | null>,
  shown: boolean,
): PillSide {
  const [side, setSide] = useState<PillSide>('bottom')
  useEffect(() => {
    if (!shown) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let stop: (() => void) | undefined
    void getInstance(terminalId).then((instance) => {
      const el = box.current
      if (!live || !el) return
      const { term, element } = instance
      const place = () => {
        const pill = el.querySelector<HTMLElement>('.ctl-dock')?.offsetHeight
        const { cursorY, baseY, viewportY } = term.buffer.active
        if (!pill || !element.isConnected || viewportY < baseY) return
        const cell = cellHeight(term, element)
        const top =
          element.getBoundingClientRect().top - el.getBoundingClientRect().top + cursorY * cell
        const foot = el.querySelector<HTMLElement>(STRIP)?.offsetTop ?? el.clientHeight
        setSide((now) => clearSide(now, { top, bottom: top + cell }, foot, pill))
      }
      const later = () => {
        clearTimeout(timer)
        timer = setTimeout(place, PILL_WAIT_MS)
      }
      later()
      const drawn = term.onRender(later)
      const resized = new ResizeObserver(later)
      resized.observe(el)
      stop = () => {
        drawn.dispose()
        resized.disconnect()
      }
    })
    return () => {
      live = false
      clearTimeout(timer)
      stop?.()
    }
  }, [terminalId, box, shown])
  return side
}
