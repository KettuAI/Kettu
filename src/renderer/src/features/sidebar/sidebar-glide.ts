import { useEffect, type RefObject } from 'react'
import { attachGlideFill, type GlideFillOptions } from '@renderer/lib/glide-fill'

// A row's holder, which keeps its tools beside the row: the fill covers the row it holds.
const HOLDERS =
  '.ui-as-chat-row, .ui-as-chat-folder-row, .kettu-bot-subchat-row, .kettu-pg-head-row'
const HELD_ROW =
  ':scope > :is(.ui-as-chat-row__link, .ui-as-chat-folder, .kettu-bot-subchat, .kettu-pg-head)'
// Titles and notes between the rows, where the fill fades out.
const OFF_ROWS =
  '.ui-as-side__label, .kettu-side-label, .ui-as-side__empty, .kettu-host-head, .kettu-pinned-head, .kettu-projects-label'

const SIDEBAR_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const holder = target.closest(HOLDERS)
    // A row that cannot be picked takes no fill while its section selects.
    if (holder?.matches('[data-selecting="off"]')) return null
    if (holder) return holder.querySelector(HELD_ROW) ?? undefined
    const row = target.closest('.ui-as-side__item, .kettu-bot-subchat')
    if (row) return row
    // Over the 2 px between rows the fill stays where it is.
    return target.closest(OFF_ROWS) ? null : undefined
  },
  // A tooltip open on a row marks it popup-open too, but leaves the hover fill to the glide.
  // Sticky folder rows paint an opaque sidebar background above the glide fill, so they keep their own fill.
  ownsFill: (row) =>
    row.matches(
      '[aria-current="page"], [data-multi-selected], [data-popup-open]:not([data-base-ui-tooltip-trigger]), .kettu-row-in-view, :focus-visible',
    ) ||
    !!row.parentElement?.matches(
      `:is(${HOLDERS}):is([data-menu], [data-sticky], :has(:focus-visible))`,
    ),
}

let savedSidebarScrollTop = 0

/** Records the sidebar projects scroll position so switching Classic <-> Activity keeps it. */
export function rememberSidebarScrollTop(scrollTop: number): void {
  if (Number.isFinite(scrollTop) && scrollTop >= 0) savedSidebarScrollTop = scrollTop
}

/** Last recorded sidebar projects scroll position for restoring across style switches. */
export function readRememberedSidebarScrollTop(): number {
  return savedSidebarScrollTop
}

/**
 * One hover fill for the whole sidebar, gliding between its rows (the menu's included) as the
 * pointer moves and the list scrolls; `list` is any element inside the sidebar's scroller.
 */
export function useSidebarGlide(list: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const scroller = list.current?.closest<HTMLElement>('.kettu-ab-view__body, .ui-as-side__nav')
    if (!scroller || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return
    return attachGlideFill(scroller, SIDEBAR_GLIDE)
  }, [list])
}
