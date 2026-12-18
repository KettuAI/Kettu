import {
  keepInSight as keepNodeInSight,
  limitSidebarRows,
  resolveSidebarGroupRows,
  rowInSight as sidebarRowInSight,
} from '@shared/sidebar-drafts'
import { SIDEBAR_MIN_HIDDEN_ROWS, SIDEBAR_ROWS_SHOWN } from '@shared/sidebar-reveal'
import type { SessionNode, SidebarRow } from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = SIDEBAR_ROWS_SHOWN

/** Minimum hidden rows required before showing a collapse toggle. */
export const MIN_HIDDEN_ROWS = SIDEBAR_MIN_HIDDEN_ROWS

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer, holding an unsent draft, or the one in front; every row once the group shows them
 * all or fewer than MIN_HIDDEN_ROWS would be hidden.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  return limitSidebarRows(tree, all, keep, ROWS_SHOWN, MIN_HIDDEN_ROWS)
}

/** Resolves visible rows and toggle visibility for a sidebar project group. */
export function resolveGroupRows(
  rows: readonly SidebarRow[],
  options: {
    allShown: boolean
    shownId: string | null
    draftedIds?: ReadonlySet<string>
  },
): { rows: SidebarRow[]; hidden: number; collapsible: boolean } {
  return resolveSidebarGroupRows(rows, {
    ...options,
    rowsShown: ROWS_SHOWN,
    minHidden: MIN_HIDDEN_ROWS,
  })
}

/**
 * Whether a row stays in sight past the first few: pinned in project, waiting, running, in front,
 * or holding an unsent composer draft (itself or in a sub-session).
 */
export function keepInSight(
  node: SessionNode,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  return keepNodeInSight(node, shownId, draftedIds)
}

/** Whether a session's or a task's row stays in sight: it waits, runs, has a draft, or is in front. */
export function rowInSight(
  row: SidebarRow,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  return sidebarRowInSight(row, shownId, draftedIds)
}
