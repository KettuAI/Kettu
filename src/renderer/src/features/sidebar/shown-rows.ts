import { useLayoutEffect, type RefObject } from 'react'
import { isOutOfReach } from '@renderer/lib/covered'
import { retainSelected } from '@renderer/stores/session-selection'
import { syncOpenWorkMark, useOpenWorkMark, watchShownWork } from './open-work-mark'
import { resolveSidebarTabStop, useIsGroupTabStop } from './tab-stop-store'

// What the sidebar lists right now, read from the list itself: folded groups, "Show N more" and the
// filters are each decided where they are drawn, so only the drawn rows have them all right.

/** The rows of a list that can be picked, without those in a group that is folding shut. */
function shownRows(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>('[data-pick-id]')).filter(
    (row) => !isOutOfReach(row),
  )
}

/** The sessions whose rows can be picked, in the order the sidebar shows them. */
export function shownSessionOrder(row: Element): string[] {
  const list = row.closest<HTMLElement>('.kettu-side-list')
  if (!list) return []
  // A pinned session's row may repeat under the task it started.
  return [...new Set(shownRows(list).map((row) => row.dataset['pickId']!))]
}

/**
 * Keeps what depends on the rows in view right as they come and go: picked rows that left are let
 * go of, the Tab stop moves to a row that is there, and the work session in front keeps its mark.
 */
export function useShownRows(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const list = ref.current
    if (!list) return
    const sync = () => {
      retainSelected(() => new Set(shownSessionOrder(list)))
      resolveSidebarTabStop(list)
      syncOpenWorkMark(list)
    }
    sync()
    const unwatch = watchShownWork(() => syncOpenWorkMark(list))
    // A fold turns inert at once and drops its rows when it has closed.
    const observer = new MutationObserver(sync)
    observer.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'aria-current'],
    })
    return () => {
      unwatch()
      observer.disconnect()
    }
  }, [ref])
}

/** The Tab stop and the current mark of the row that folds a folder or a group. */
export function useGroupHead(
  key: string,
  holdsShown = false,
): { tabIndex: number; 'aria-current': 'page' | undefined } {
  const stop = useIsGroupTabStop(key)
  const marked = useOpenWorkMark((s) => s.groupKey === key)
  return { tabIndex: stop ? 0 : -1, 'aria-current': marked || holdsShown ? 'page' : undefined }
}
