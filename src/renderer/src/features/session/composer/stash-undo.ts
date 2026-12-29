// Removed stash entries that the Prompt Stash menu still offers to bring back. Everything removed
// from one scope within the window comes back together, and the attachments only those entries
// held are released once the window has passed.

import { create } from 'zustand'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import {
  clearStashedPromptsForScope,
  removeStashedPrompt,
  restoreRemovedStashedPrompts,
  type StashedPrompt,
} from '@renderer/stores/prompt-stash'
import { releaseUnusedSavedAttachments } from './attachments'

export const STASH_UNDO_WINDOW_MS = 6_000

export interface StashUndo {
  /** What the last step did, which names the undo. */
  kind: 'removed' | 'cleared'
  entries: readonly StashedPrompt[]
}

interface StashUndoState {
  byScope: Readonly<Record<string, StashUndo | undefined>>
}

export const useStashUndoStore = create<StashUndoState>()(() => ({ byScope: {} }))

const timers = new Map<string, ReturnType<typeof setTimeout>>()
let unloadListenerBound = false

/** Ends the scope's undo and returns what it held. */
function takeUndo(scopeKey: string): StashUndo | null {
  const timer = timers.get(scopeKey)
  if (timer !== undefined) clearTimeout(timer)
  timers.delete(scopeKey)
  const { [scopeKey]: undo, ...rest } = useStashUndoStore.getState().byScope
  if (!undo) return null
  useStashUndoStore.setState({ byScope: rest })
  return undo
}

function settle(scopeKey: string): void {
  const attachments = takeUndo(scopeKey)?.entries.flatMap((entry) => entry.attachments) ?? []
  if (attachments.length > 0) releaseUnusedSavedAttachments(attachments)
}

function settleAll(): void {
  for (const scopeKey of [...timers.keys()]) settle(scopeKey)
}

function offerUndo(
  scopeKey: string,
  kind: StashUndo['kind'],
  removed: readonly StashedPrompt[],
): void {
  if (removed.length === 0) return
  const entries = [...(takeUndo(scopeKey)?.entries ?? []), ...removed]
  useStashUndoStore.setState((state) => ({
    byScope: { ...state.byScope, [scopeKey]: { kind, entries } },
  }))
  timers.set(
    scopeKey,
    setTimeout(() => settle(scopeKey), STASH_UNDO_WINDOW_MS),
  )
  if (!unloadListenerBound && typeof window !== 'undefined') {
    unloadListenerBound = true
    window.addEventListener('beforeunload', settleAll)
  }
}

function warnNotSaved(): void {
  toast(i18n.t('composer:stash.updateStorageFailed'), undefined, {
    tone: 'warning',
    description: i18n.t('composer:stash.updateStorageFailedHint'),
  })
}

/** Removes one stashed entry, which the scope's menu offers to bring back for a while. */
export function removeStashedPromptEntry(scopeKey: string, id: string): void {
  const { removed, persisted } = removeStashedPrompt(id)
  if (!persisted) return warnNotSaved()
  if (removed) offerUndo(scopeKey, 'removed', [removed])
}

/** Removes every stashed entry visible in `scopeKey`, which its menu offers to bring back. */
export function clearStashedPromptEntriesForScope(scopeKey: string): void {
  const { removed, persisted } = clearStashedPromptsForScope(scopeKey)
  if (!persisted) return warnNotSaved()
  offerUndo(scopeKey, 'cleared', removed)
}

/** Brings back what was removed from `scopeKey` within the undo window. */
export function undoStashRemoval(scopeKey: string): void {
  const undo = takeUndo(scopeKey)
  if (!undo) return
  const { evicted, persisted } = restoreRemovedStashedPrompts(undo.entries)
  if (evicted.length > 0) {
    releaseUnusedSavedAttachments(evicted.flatMap((entry) => entry.attachments))
  }
  if (!persisted) {
    toast(i18n.t('composer:stash.stashedMemoryOnly'), undefined, { tone: 'warning' })
  }
}
