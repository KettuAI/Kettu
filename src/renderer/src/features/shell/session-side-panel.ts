// Resolves the mounted SidePanelArea key for session-scoped artifact/preview opens.
// Embedded step conversations inside a task page share the task's SidePanelArea (`task:<id>`)
// when the task has a working folder, rather than an unmounted per-session panel bucket.

import { resolveSessionSidePanelTarget } from '@shared/side-panel-toggle'
import { useTasksStore } from '@renderer/stores/tasks'
import { isBotBoardPanel, useViewStore } from '@renderer/stores/view'

/**
 * Returns the mounted `SidePanelArea` key to open a session's artifact tab into, or `null` when
 * no side panel is mounted (Bot pages, Bot board panels, or folderless task pages).
 */
export function resolveSessionSidePanel(sessionId: string | null | undefined): string | null {
  const view = useViewStore.getState()
  const mainTaskId = view.main.kind === 'task' ? view.main.taskId : null
  const task = mainTaskId ? useTasksStore.getState().summaries[mainTaskId] : undefined
  const taskHasSidePanel = Boolean(task && (task.worktreePath ?? task.projectPath))
  return resolveSessionSidePanelTarget({
    mainKind: view.main.kind,
    mainTaskId,
    taskHasSidePanel,
    sessionId,
    isBotPanel: isBotBoardPanel(view, sessionId),
  })
}

/** Reactive counterpart of `resolveSessionSidePanel` for components showing active-tab state. */
export function useSessionSidePanel(sessionId: string | null | undefined): string | null {
  const mainKind = useViewStore((s) => s.main.kind)
  const mainTaskId = useViewStore((s) => (s.main.kind === 'task' ? s.main.taskId : null))
  const isBotPanel = useViewStore((s) => isBotBoardPanel(s, sessionId))
  const taskHasSidePanel = useTasksStore((s) => {
    if (!mainTaskId) return false
    const task = s.summaries[mainTaskId]
    return Boolean(task && (task.worktreePath ?? task.projectPath))
  })
  return resolveSessionSidePanelTarget({
    mainKind,
    mainTaskId,
    taskHasSidePanel,
    sessionId,
    isBotPanel,
  })
}
