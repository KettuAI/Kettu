import { create } from 'zustand'
import {
  invertCompleted,
  NO_COMPLETED_SELECTION,
  pickCompletedRange,
  syncCompletedOrder,
  toggleAllCompleted,
  toggleCompleted,
  type CompletedSelection,
} from '@shared/completed-selection'
import { clearSelection } from './session-selection'

/** The rows picked in Activity's Completed section, which its bar archives together. */
export const useCompletedSelection = create<CompletedSelection>()(() => NO_COMPLETED_SELECTION)

export function startCompletedSelection(): void {
  clearSelection()
  useCompletedSelection.setState({ active: true, picked: [], anchor: null })
}

/** Puts the checkboxes away; the section's rows stay known for the next Mod-click. */
export function endCompletedSelection(): void {
  useCompletedSelection.setState({ active: false, picked: [], anchor: null })
}

export function toggleCompletedRow(key: string): void {
  clearSelection()
  useCompletedSelection.setState((s) => toggleCompleted(s, key))
}

export function pickCompletedRowRange(key: string, current: string | null): void {
  clearSelection()
  useCompletedSelection.setState((s) => pickCompletedRange(s, key, current))
}

export function toggleAllCompletedRows(): void {
  useCompletedSelection.setState(toggleAllCompleted)
}

export function invertCompletedRows(): void {
  useCompletedSelection.setState(invertCompleted)
}

export function setCompletedRows(order: readonly string[]): void {
  useCompletedSelection.setState((s) => syncCompletedOrder(s, order))
}
