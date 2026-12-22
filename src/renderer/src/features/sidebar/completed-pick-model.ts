import { createContext, type MouseEvent } from 'react'
import { completedKey } from '@shared/completed-selection'
import { isMod } from '@renderer/lib/platform'
import {
  pickCompletedRowRange,
  toggleCompletedRow,
  useCompletedSelection,
} from '@renderer/stores/completed-selection'
import { useViewStore } from '@renderer/stores/view'

/**
 * A row's key in Completed's selection; null for a row there that cannot be archived, and
 * undefined for a row anywhere else.
 */
export type CompletedPickKey = string | null | undefined

/** Reads the order of Activity's rows for a Shift-click there; null in the other lists. */
export const ActivityOrderContext = createContext<(() => readonly string[]) | null>(null)

function frontKey(): string | null {
  const { main } = useViewStore.getState()
  if (main.kind === 'session') return completedKey('session', main.sessionId)
  if (main.kind === 'task') return completedKey('task', main.taskId)
  return null
}

/** Takes a click that picks the row, or returns false for one that opens it. */
function pickCompletedRow(key: CompletedPickKey, event: MouseEvent): boolean {
  if (key === undefined) return false
  const { active } = useCompletedSelection.getState()
  const range = event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
  const mod = isMod(event) && !event.shiftKey && !event.altKey
  if (key === null) return active && (range || mod)
  if (range) pickCompletedRowRange(key, frontKey())
  else if (mod || active) toggleCompletedRow(key)
  else return false
  return true
}

export function useCompletedPick(key: CompletedPickKey): {
  /** Whether the row's section shows checkboxes. */
  selecting: boolean
  /** Whether a click on the row checks it, instead of opening it. */
  checkable: boolean
  checked: boolean
  pick: (event: MouseEvent) => boolean
} {
  const selecting = useCompletedSelection((s) => key !== undefined && s.active)
  const checked = useCompletedSelection((s) => typeof key === 'string' && s.picked.includes(key))
  return {
    selecting,
    checkable: selecting && key !== null,
    checked,
    pick: (event) => pickCompletedRow(key, event),
  }
}
