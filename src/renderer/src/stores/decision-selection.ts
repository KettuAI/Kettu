import { create } from 'zustand'
import {
  clearDecisionSelection,
  decisionSelectionKey,
  recordDecisionSelection,
  type DecisionSelectionEntry,
} from '@shared/decision'

// Shared per-decision option selection so choosing a non-recommended option in the session thread
// card or Overview review pane persists into the enlarged comparison view and syncs back on close.

interface DecisionSelectionStore {
  byKey: Record<string, DecisionSelectionEntry>
}

export const useDecisionSelectionStore = create<DecisionSelectionStore>()(() => ({
  byKey: {},
}))

export function selectDecisionOption(
  sessionId: string,
  entryId: string,
  version: number,
  optionId: string,
): void {
  useDecisionSelectionStore.setState((s) => {
    const next = recordDecisionSelection(s.byKey, sessionId, entryId, version, optionId)
    return next === s.byKey ? s : { byKey: next }
  })
}

export function resetDecisionSelection(sessionId: string, entryId: string): void {
  useDecisionSelectionStore.setState((s) => {
    const next = clearDecisionSelection(s.byKey, sessionId, entryId)
    return next === s.byKey ? s : { byKey: next }
  })
}

export function useStoredDecisionSelection(
  sessionId: string,
  entryId: string,
): DecisionSelectionEntry | undefined {
  const key = decisionSelectionKey(sessionId, entryId)
  return useDecisionSelectionStore((s) => s.byKey[key])
}
