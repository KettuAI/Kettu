// Dropping a sidebar session on another project's row, or on No project, asks where to move it:
// the Move to project dialog opens with that project first. Only the rows it can move to light up.

import { create } from 'zustand'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, noProjectGroup, useSessionsStore } from '@renderer/stores/sessions'
import { askMoveSession, moveBlockOf, moveTargets, offersMove } from './move-session-model'
import { pointInRect } from './pin-drag-drop'

interface ActiveMoveDrag {
  sessionId: string
  /** The `[data-project-row]` keys it can be dropped on, with the project each stands for. */
  targets: ReadonlyMap<string, string | null>
}

interface MoveDragStore {
  active: ActiveMoveDrag | null
  /** The `[data-project-row]` key under the pointer that the session can move to. */
  overKey: string | null
}

export const useMoveDragStore = create<MoveDragStore>()(() => ({ active: null, overKey: null }))

/** Starts tracking a drag of one sidebar session that can move now; any other drag is ignored. */
export function startSessionMoveDrag(sessionId: string | undefined, count: number): void {
  const summary = sessionId ? useSessionsStore.getState().byId[sessionId] : undefined
  if (!summary || count > 1 || !offersMove(summary) || moveBlockOf(summary) !== null) {
    useMoveDragStore.setState({ active: null, overKey: null })
    return
  }
  const targets = new Map<string, string | null>()
  for (const project of moveTargets(summary, useProjectsStore.getState().projects)) {
    if (!project.missing) targets.set(project.path, project.path)
  }
  if (!summary.scratch) targets.set(noProjectGroup(hostOfSession(summary)), null)
  useMoveDragStore.setState({ active: { sessionId: summary.id, targets }, overKey: null })
}

/** Follows the pointer; returns whether it is over a project the session can move to. */
export function updateMoveDragPointer(point: { x: number; y: number }): boolean {
  const { active, overKey: prev } = useMoveDragStore.getState()
  if (!active || typeof document === 'undefined') return false
  let overKey: string | null = null
  for (const row of document.querySelectorAll<HTMLElement>('[data-project-row]')) {
    const key = row.dataset.projectRow
    if (key === undefined || !active.targets.has(key)) continue
    if (pointInRect(point, row.getBoundingClientRect(), 0)) {
      overKey = key
      break
    }
  }
  if (overKey !== prev) useMoveDragStore.setState({ overKey })
  return overKey !== null
}

/** Ends the drag; returns true when it was let go on a project, which opens the dialog. */
export function finishMoveDrag(canceled: boolean): boolean {
  const { active, overKey } = useMoveDragStore.getState()
  useMoveDragStore.setState({ active: null, overKey: null })
  if (canceled || !active || overKey === null) return false
  const project = active.targets.get(overKey)
  if (project === undefined) return false
  askMoveSession(active.sessionId, project)
  return true
}
