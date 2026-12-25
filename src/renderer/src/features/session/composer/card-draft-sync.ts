// Keeps per-request session card drafts in sync with live thread snapshots and patches so
// answered, withdrawn, cancelled, or reset requests never leave stale drafts behind.

import { decisionCardDraftKey } from '@shared/card-drafts'
import type { Patch, ThreadState } from '@shared/thread'
import { clearCardDraft, clearCardDraftByRequest, pruneCardDrafts } from './drafts'

/** Active permission request IDs and waiting decision keys in a live thread state. */
function activeCardDraftKeys(state: ThreadState): Set<string> {
  const active = new Set<string>()
  for (const entry of Object.values(state.byId)) {
    if ((entry.kind === 'tool' || entry.kind === 'bot_work_request') && entry.permission) {
      active.add(entry.permission.requestId)
    } else if (entry.kind === 'decision' && entry.status === 'waiting') {
      active.add(decisionCardDraftKey(entry.id, entry.version))
    }
  }
  return active
}

/** Drops card drafts not matching any pending permission or decision in a live snapshot. */
export function pruneThreadCardDrafts(sessionId: string, state: ThreadState): void {
  pruneCardDrafts(sessionId, activeCardDraftKeys(state))
}

/** Drops card drafts whose underlying permission or decision settled, withdrew, or was reset. */
export function cleanupSettledCardDrafts(
  sessionId: string,
  prevState: ThreadState,
  state: ThreadState,
  patches: readonly Patch[],
  resets: boolean,
): void {
  if (resets) {
    pruneCardDrafts(sessionId, activeCardDraftKeys(state))
    return
  }
  const checked = new Set<string>()
  for (const patch of patches) {
    if (patch.op === 'thread.truncate') {
      for (const prev of Object.values(prevState.byId)) {
        if (prev.id in state.byId) continue
        if ((prev.kind === 'tool' || prev.kind === 'bot_work_request') && prev.permission) {
          clearCardDraftByRequest(sessionId, prev.permission.requestId)
        } else if (prev.kind === 'decision' && prev.status === 'waiting') {
          clearCardDraft(sessionId, decisionCardDraftKey(prev.id, prev.version))
        }
      }
      continue
    }
    if (patch.op !== 'entry.update') continue
    if (checked.has(patch.id)) continue
    checked.add(patch.id)
    const prev = prevState.byId[patch.id]
    if (!prev) continue
    const curr = state.byId[patch.id]
    if ((prev.kind === 'tool' || prev.kind === 'bot_work_request') && prev.permission) {
      const currReqId =
        curr && (curr.kind === 'tool' || curr.kind === 'bot_work_request')
          ? curr.permission?.requestId
          : null
      if (currReqId !== prev.permission.requestId) {
        clearCardDraftByRequest(sessionId, prev.permission.requestId)
      }
    } else if (prev.kind === 'decision' && prev.status === 'waiting') {
      if (
        !curr ||
        curr.kind !== 'decision' ||
        curr.status !== 'waiting' ||
        curr.version !== prev.version
      ) {
        clearCardDraft(sessionId, decisionCardDraftKey(prev.id, prev.version))
      }
    }
  }
}
