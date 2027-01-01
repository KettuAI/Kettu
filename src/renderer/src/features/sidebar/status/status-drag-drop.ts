// Dragging a row of the status list onto the Settled shelf settles it, and a settled one back onto
// the list makes it active again. The split view's drag reports the pointer here.

import { create } from 'zustand'
import { isSettled } from '@shared/session-organization'
import { useSessionsStore } from '@renderer/stores/sessions'
import { canOrganize, organizeSessions } from './organization-actions'
import { isStatusGrouping } from './status-prefs'
import { currentStatusSections } from './use-status-model'

export type StatusDropZone = 'settled' | 'active'

interface StatusDragStore {
  /** The dragged session and the zone that takes it: the shelf, or the list for a settled one. */
  active: { sessionId: string; target: StatusDropZone } | null
  over: boolean
}

export const useStatusDragStore = create<StatusDragStore>()(() => ({ active: null, over: false }))

const ZONE_SELECTOR: Record<StatusDropZone, string> = {
  settled: '[data-status-drop="settled"]',
  active: '[data-sidebar-status-list]',
}

export function startStatusDrag(sessionId: string | undefined): void {
  const summary = sessionId ? useSessionsStore.getState().byId[sessionId] : undefined
  // Only a row the list shows in Active or Settled moves: what waits or runs stays in sight.
  const sections = isStatusGrouping() && sessionId ? currentStatusSections() : null
  const listed =
    sections !== null &&
    [...sections.active, ...sections.settled].some((item) => item.id === sessionId)
  const active: StatusDragStore['active'] =
    listed && canOrganize(summary)
      ? { sessionId: summary.id, target: isSettled(summary) ? 'active' : 'settled' }
      : null
  useStatusDragStore.setState({ active, over: false })
}

export function updateStatusDragPointer(point: { x: number; y: number }): void {
  const { active, over } = useStatusDragStore.getState()
  if (!active || typeof document === 'undefined') return
  const zone = document.querySelector<HTMLElement>(ZONE_SELECTOR[active.target])
  const rect = zone?.getBoundingClientRect()
  const next =
    rect !== undefined &&
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  if (next !== over) useStatusDragStore.setState({ over: next })
}

/** Settles or reactivates the dropped session; true when the drop was this module's. */
export function finishStatusDrag(canceled: boolean): boolean {
  const { active, over } = useStatusDragStore.getState()
  useStatusDragStore.setState({ active: null, over: false })
  if (canceled || !active || !over) return false
  void organizeSessions([active.sessionId], active.target === 'settled')
  return true
}

/** Whether a drag now heads for `zone`, and whether the pointer is over it. */
export function useStatusDropZone(zone: StatusDropZone): { shown: boolean; hot: boolean } {
  const shown = useStatusDragStore((s) => s.active?.target === zone)
  const hot = useStatusDragStore((s) => s.active?.target === zone && s.over)
  return { shown, hot }
}
