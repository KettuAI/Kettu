import {
  keepInSight as keepNodeInSight,
  limitSidebarRows,
  rowInSight as sidebarRowInSight,
} from '@shared/sidebar-drafts'
import { SIDEBAR_ROWS_SHOWN } from '@shared/sidebar-reveal'
import type { SessionNode, SidebarRow } from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = SIDEBAR_ROWS_SHOWN

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer, holding an unsent draft, or the one in front; every row once the group shows them
 * all.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  return limitSidebarRows(tree, all, keep, ROWS_SHOWN)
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
