import { isProjectPinned } from '@shared/session-pin'
import { SIDEBAR_ROWS_SHOWN } from '@shared/sidebar-reveal'
import type { SessionNode, SidebarRow } from '@renderer/stores/sessions'

/** How many of a project's sessions show before "Show N more". */
export const ROWS_SHOWN = SIDEBAR_ROWS_SHOWN

/**
 * A group's rows: the first few, and past them any that must stay in sight, such as one waiting
 * for an answer or the one in front; every row once the group shows them all.
 */
export function limitRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
): { rows: T[]; hidden: number } {
  if (all || tree.length <= ROWS_SHOWN) return { rows: [...tree], hidden: 0 }
  const rows = tree.filter((node, i) => i < ROWS_SHOWN || keep(node))
  return { rows, hidden: tree.length - rows.length }
}

/** Whether a row stays in sight past the first few: pinned in project, waiting, running or in front. */
export function keepInSight(node: SessionNode, shownId: string | null): boolean {
  return (
    isProjectPinned(node.summary) ||
    node.permissionCount > 0 ||
    node.running ||
    node.summary.id === shownId ||
    node.children.some((child) => child.summary.id === shownId)
  )
}

/** Whether a session's or a task's row stays in sight: it waits, runs or is in front. */
export function rowInSight(row: SidebarRow, shownId: string | null): boolean {
  if (row.kind === 'session') return keepInSight(row.node, shownId)
  const { task, origin } = row
  return (
    task.id === shownId ||
    (origin !== undefined && keepInSight(origin, shownId)) ||
    (task.status === 'running' && (task.needsYou || task.running)) ||
    task.steps.some((step) => step.sessionId !== null && step.sessionId === shownId)
  )
}
