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
    // A row the theme draws has a hover of its own.
    if (target.closest('[data-kc]')) return null
    const holder = target.closest(HOLDERS)
    // A row that cannot be picked takes no fill while its section selects.
    if (holder?.matches('[data-selecting="off"]')) return null
    if (holder?.querySelector(':scope > [data-kc]')) return null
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
      `:is(${HOLDERS}):is([data-menu], [data-sticky], [data-focus-visible-within])`,
    ),
}

/** A window too short for a fixed menu; the same height as in app-shell.tsx and affect.css. */
export const SHORT_WINDOW = '(max-height: 560px)'

/**
 * What scrolls around `inside` in the sidebar: an Activity bar view's body, or in the Classic
 * sidebar the list under the menu, which in a short window scrolls together with the menu.
 */
export function sidebarScroller(inside: Element | null): HTMLElement | null {
  const classic = window.matchMedia(SHORT_WINDOW).matches ? '.ui-as-side__nav' : '.ui-as-side__list'
  // The Settled shelf scrolls on its own, under the list.
  return (
    inside?.closest<HTMLElement>(`.kettu-status-shelf__body, .kettu-ab-view__body, ${classic}`) ??
    null
  )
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
 * The sidebar's hover fill, gliding between its rows as the pointer moves and the list scrolls;
 * `list` is any element inside the sidebar's scroller. The Classic menu over the list has a fill of
 * its own, so the list's is cut off at the list's top edge as its rows are.
 */
export function useSidebarGlide(list: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const rows = list.current?.closest<HTMLElement>('.kettu-ab-view__body, .ui-as-side__list')
    if (!rows || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return
    const menu = rows.parentElement?.querySelector<HTMLElement>(
      ':scope > .ui-as-side__group:first-child',
    )
    const detach = [rows, menu].map((el) => el && attachGlideFill(el, SIDEBAR_GLIDE))
    return () => detach.forEach((stop) => stop?.())
  }, [list])
}

/** The same hover fill on a list of sidebar rows that scrolls on its own, as the Settled shelf. */
export function useOwnSidebarGlide(list: HTMLElement | null): void {
  useEffect(() => {
    if (!list || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return
    return attachGlideFill(list, SIDEBAR_GLIDE)
  }, [list])
}
