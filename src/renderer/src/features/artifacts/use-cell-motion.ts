// Cards slide to their new places when the user pins one, moves one into a folder or lets go of one,
// and what they were looking at stays where it is.

import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { ArtifactSummary } from '@shared/artifacts'
import { GRID_COLUMN_GAP, type VirtualGridLayout } from '@renderer/lib/artifacts-virtual'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { cardPlace, type ShelfDrag } from './shelf-drag'
import { PINNED_GROUP } from './shelf-model'

const MOTION: KeyframeAnimationOptions = {
  duration: 320,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
}

type Layout = VirtualGridLayout<ArtifactSummary>

const isPinnedRow = (layout: Layout, id: string): boolean => {
  const at = layout.positions.get(id)
  return at !== undefined && layout.rows[at.virtualRowIndex]?.groupKey === PINNED_GROUP
}

/**
 * How far the first row in view moves down the page. One card more or less before it takes its
 * first or last to another row; the row is where the rest of it goes.
 */
function shiftInView(before: Layout, after: Layout, top: number): number {
  for (const index of before.cardRows) {
    const row = before.rows[index]
    if (row?.kind !== 'card-row' || row.top + row.height <= top) continue
    const shifts = row.items.flatMap(({ id }) => {
      const to = after.positions.get(id)
      const stays = to && isPinnedRow(before, id) === isPinnedRow(after, id)
      return stays ? [to.top - row.top] : []
    })
    if (shifts.length > 0)
      return shifts.reduce((least, shift) => (Math.abs(shift) < Math.abs(least) ? shift : least))
  }
  return 0
}

/**
 * `kept` is what the places come from besides the list itself: when it changes, and when a drag
 * ends, the cards move there. `listTop` is where the list starts in the page.
 */
export function useCellMotion({
  layout,
  drag,
  kept,
  box,
  scroller,
  listTop,
  onScroll,
}: {
  layout: Layout
  drag: ShelfDrag | null
  kept: unknown
  box: RefObject<HTMLElement | null>
  scroller: RefObject<HTMLElement | null>
  listTop: number
  /** The page was scrolled to keep its place. */
  onScroll: (top: number) => void
}): void {
  const was = useRef({ layout, drag, kept })
  useLayoutEffect(() => {
    const before = was.current
    was.current = { layout, drag, kept }
    const ended = before.drag !== null && drag === null
    if (!ended && (drag !== null || before.kept === kept)) return
    if (before.layout.cols !== layout.cols || before.layout.cardHeight !== layout.cardHeight) return
    const list = box.current
    const view = scroller.current
    if (!list || !view) return
    let scrolled = 0
    const top = view.scrollTop - listTop
    // Cards that change places among themselves leave the page as long as it was.
    const placed = ended && before.drag?.kind === 'cards' && before.drag.over === null
    if (top > 0 && !placed) {
      scrolled = shiftInView(before.layout, layout, top)
      if (scrolled !== 0) {
        const from = view.scrollTop
        view.scrollBy({ top: scrolled, behavior: 'instant' })
        scrolled = view.scrollTop - from
        onScroll(view.scrollTop)
      }
    }
    if (prefersReducedMotion()) return
    const step = (list.clientWidth + GRID_COLUMN_GAP) / layout.cols
    const far = view.clientHeight
    for (const cell of list.querySelectorAll<HTMLElement>(':scope > [data-cell]')) {
      const id = cell.dataset.cell!
      const from = cardPlace(before.layout, before.drag, id)
      const to = cardPlace(layout, null, id)
      if (!from || !to) continue
      const x = (from.column - to.column) * step
      // One from far down the page comes in from just outside what shows of it.
      const y = Math.max(-far, Math.min(far, from.top - to.top + scrolled))
      if (Math.abs(x) < 1 && Math.abs(y) < 1) continue
      cell.animate([{ translate: `${x}px ${y}px` }, { translate: '0 0' }], MOTION)
    }
  })
}
