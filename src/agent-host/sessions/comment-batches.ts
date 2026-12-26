// Artifact comment-batch binding and held-queue finalization helpers kept outside `sessions.ts`
// to keep `SessionManager` concise and well within its file-size ceiling.

import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { QueuedPrompt } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { ReleasedQueues } from './released-queue'

export interface CommentBatchHooksLike {
  turnStarted(sessionId: string, batchId: string): void
  turnEnded(sessionId: string, batchIds: readonly string[]): void
  dropped(sessionId: string, batchId: string): void
  queueChanged(sessionId: string): void
}

type BatchHooks = CommentBatchHooksLike | undefined

export interface HeldQueueEntryLike {
  item: QueuedPrompt
  timer: ReturnType<typeof setTimeout> | null
  discarded?: boolean
  releaseAttachments?: boolean
  kettuMeta?: { onDropped?: () => void }
}

export function commentBatchStateOf(
  live: Live | undefined,
  record: SessionRecord | undefined,
  releasedQueues?: ReleasedQueues,
): {
  hasQueued: boolean
  running: ReadonlySet<string>
  queued: ReadonlySet<string>
  paused: boolean
} {
  const turn = live?.turn
  const running = new Set<string>(
    turn && !turn.ended && turn.commentBatchIds ? turn.commentBatchIds : [],
  )
  if (live) {
    for (const attempt of live.steeringInFlight.values()) {
      if (attempt.phase === 'sending' && attempt.item.commentBatch) {
        running.add(attempt.item.commentBatch.batchId)
      }
    }
  }
  const queue = live?.thread.session.queue ?? record?.queue ?? []
  const queued = new Set<string>()
  for (const item of queue) if (item.commentBatch) queued.add(item.commentBatch.batchId)
  const paused = live
    ? live.thread.session.queuePaused
    : releasedQueues && record
      ? releasedQueues.pausedFor(record.id, record.queue)
      : (record?.queue?.length ?? 0) > 0
  return {
    hasQueued: !!live && live.thread.session.queue.length > 0 && !live.thread.session.queuePaused,
    running,
    queued,
    paused,
  }
}

export function bindTurnCommentBatch(
  live: Live,
  commentBatch: CommentBatchMessage | undefined,
  hooks: BatchHooks,
): void {
  if (!commentBatch || !live.turn || live.turn.ended) return
  live.turn.commentBatchIds ??= new Set()
  live.turn.commentBatchIds.add(commentBatch.batchId)
  hooks?.turnStarted(live.id, commentBatch.batchId)
}

export function notifyDroppedCommentBatch(
  sessionId: string,
  item: Pick<QueuedPrompt, 'commentBatch'> | undefined,
  hooks: BatchHooks,
): void {
  if (item?.commentBatch) hooks?.dropped(sessionId, item.commentBatch.batchId)
}

export function armHeldTimer(
  held: HeldQueueEntryLike,
  delayMs: number,
  onExpire: () => void,
): void {
  if (held.timer) clearTimeout(held.timer)
  const timer = setTimeout(
    () => {
      if (held.timer === timer) held.timer = null
      onExpire()
    },
    Math.max(0, delayMs),
  )
  timer.unref?.()
  held.timer = timer
}

export function isHeldRegistered(
  undoMap: Map<string, HeldQueueEntryLike>,
  editsMap: Map<string, Map<string, HeldQueueEntryLike>>,
  sessionId: string,
  held: HeldQueueEntryLike,
  source: 'undo' | 'edit',
): boolean {
  if (source === 'undo') return undoMap.get(sessionId) === held
  return editsMap.get(sessionId)?.get(held.item.id) === held
}

export function deleteHeldEntry(
  undoMap: Map<string, HeldQueueEntryLike>,
  editsMap: Map<string, Map<string, HeldQueueEntryLike>>,
  sessionId: string,
  held: HeldQueueEntryLike,
  source: 'undo' | 'edit',
): void {
  if (source === 'undo') {
    if (undoMap.get(sessionId) === held) undoMap.delete(sessionId)
    return
  }
  const byItem = editsMap.get(sessionId)
  if (!byItem || byItem.get(held.item.id) !== held) return
  byItem.delete(held.item.id)
  if (byItem.size === 0) editsMap.delete(sessionId)
}

export function finalizeHeldEntry(
  sessionId: string,
  held: HeldQueueEntryLike,
  hooks: BatchHooks,
): void {
  if (held.timer) {
    clearTimeout(held.timer)
    held.timer = null
  }
  held.discarded = true
  held.kettuMeta?.onDropped?.()
  notifyDroppedCommentBatch(sessionId, held.item, hooks)
}

export async function discardHeldUndoFrom(
  map: Map<string, HeldQueueEntryLike>,
  sessionId: string,
  onlyItemId: string | undefined,
  hooks: BatchHooks,
  releaseAttachments: (item: QueuedPrompt) => Promise<void>,
): Promise<void> {
  const held = map.get(sessionId)
  if (!held || (onlyItemId !== undefined && held.item.id !== onlyItemId)) return
  map.delete(sessionId)
  finalizeHeldEntry(sessionId, held, hooks)
  if (held.releaseAttachments) await releaseAttachments(held.item)
}

export function discardHeldEditsFrom(
  map: Map<string, Map<string, HeldQueueEntryLike>>,
  sessionId: string,
  onlyItemId: string | undefined,
  hooks: BatchHooks,
): void {
  const byItem = map.get(sessionId)
  if (!byItem) return
  if (onlyItemId !== undefined) {
    const held = byItem.get(onlyItemId)
    if (!held) return
    byItem.delete(onlyItemId)
    if (byItem.size === 0) map.delete(sessionId)
    finalizeHeldEntry(sessionId, held, hooks)
    return
  }
  map.delete(sessionId)
  for (const held of byItem.values()) finalizeHeldEntry(sessionId, held, hooks)
}

/**
 * Silently cancels and removes held undo/edit queue entries bound to `batchId` when the batch is
 * explicitly stopped, preventing a later Undo from re-inserting the stopped prompt into the queue.
 */
export function discardHeldBatchEntries(
  undoMap: Map<string, HeldQueueEntryLike>,
  editsMap: Map<string, Map<string, HeldQueueEntryLike>>,
  sessionId: string,
  batchId: string,
): boolean {
  let removed = false
  const heldUndo = undoMap.get(sessionId)
  if (heldUndo?.item.commentBatch?.batchId === batchId) {
    undoMap.delete(sessionId)
    if (heldUndo.timer) {
      clearTimeout(heldUndo.timer)
      heldUndo.timer = null
    }
    heldUndo.discarded = true
    heldUndo.kettuMeta?.onDropped?.()
    removed = true
  }
  const byItem = editsMap.get(sessionId)
  if (byItem) {
    for (const [itemId, held] of [...byItem]) {
      if (held.item.commentBatch?.batchId !== batchId) continue
      byItem.delete(itemId)
      if (held.timer) {
        clearTimeout(held.timer)
        held.timer = null
      }
      held.discarded = true
      held.kettuMeta?.onDropped?.()
      removed = true
    }
    if (byItem.size === 0) editsMap.delete(sessionId)
  }
  return removed
}

/**
 * Removes any queued prompt (or held undo/edit entry) bound to `batchId` from `sessionId` without
 * firing the drop hook, because `stopCommentBatch` is already settling the batch.
 */
export function removeQueuedCommentBatchFrom(
  live: Live | undefined,
  record: SessionRecord | undefined,
  undoMap: Map<string, HeldQueueEntryLike>,
  editsMap: Map<string, Map<string, HeldQueueEntryLike>>,
  removeQueuedItem: (live: Live, itemId: string) => void,
  saveRecord: (sessionId: string) => void,
  sessionId: string,
  batchId: string,
): boolean {
  let removed = discardHeldBatchEntries(undoMap, editsMap, sessionId, batchId)
  if (live) {
    const matches = live.thread.session.queue.filter(
      (item) => item.commentBatch?.batchId === batchId,
    )
    for (const item of matches) {
      if (live.steeringInFlight.get(item.id)?.phase === 'sending') continue
      removeQueuedItem(live, item.id)
      removed = true
    }
    return removed
  }
  if (!record?.queue || record.queue.length === 0) return removed
  const rest = record.queue.filter((item) => item.commentBatch?.batchId !== batchId)
  if (rest.length === record.queue.length) return removed
  if (rest.length > 0) record.queue = rest
  else delete record.queue
  saveRecord(sessionId)
  return true
}
