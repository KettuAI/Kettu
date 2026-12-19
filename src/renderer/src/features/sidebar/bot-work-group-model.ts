import { collectCollapsedFolderStatus } from '@shared/sidebar-collapsed'
import type { SessionNode } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import type { RowStatus } from './row-status'

const IDLE: RowStatus = {
  waiting: 0,
  failed: false,
  running: false,
  interrupted: false,
  background: null,
  starting: false,
  unread: false,
}

/**
 * The one status a Bot's folded row shows for all its sessions, which `SessionIndicator` ranks as
 * it does any row's: waiting, failed, running, then the rest. A finished session is quiet here, as
 * in the project's folder, and a Bot's own permission prompts count as running.
 */
export function botWorkGroupStatus(nodes: readonly SessionNode[]): RowStatus {
  const collected = collectCollapsedFolderStatus(nodes)
  if (!collected) return IDLE
  const { counts } = collected
  return {
    waiting: counts.waiting,
    failed: counts.failed > 0,
    running: counts.running > 0 || collected.hasConcurrentRunning,
    interrupted: counts.interrupted > 0,
    background: counts.background > 0 ? collected.background : null,
    starting: counts.starting > 0,
    unread: false,
  }
}

/** The ids of the sessions in `nodes`, their sub-sessions and sub-agents included. */
export function botWorkGroupSessionIds(nodes: readonly SessionNode[]): Set<string> {
  const ids = new Set<string>()
  const walk = (list: readonly SessionNode[]) => {
    for (const node of list) {
      ids.add(node.summary.id)
      for (const agent of node.subagents) ids.add(agent.id)
      walk(node.children)
    }
  }
  walk(nodes)
  return ids
}

/** Opens a Bot's folded row in a project, or folds it; a folded row is no entry at all. */
export function setBotWorkGroupOpen(groupKey: string, open: boolean): void {
  useViewStore.setState((s) => {
    if ((s.expandedParents[groupKey] === true) === open) return s
    const expandedParents = { ...s.expandedParents }
    if (open) expandedParents[groupKey] = true
    else delete expandedParents[groupKey]
    return { expandedParents }
  })
}
