// Artifact comment-batch binding and held-queue finalization helpers kept outside `sessions.ts`
// to keep `SessionManager` concise and well within its file-size ceiling.

import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { QueuedPrompt } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live } from './live'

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
  kettuMeta?: { onDropped?: () => void }
}

export function commentBatchStateOf(
  live: Live | undefined,
  record: SessionRecord | undefined,
): {
  hasQueued: boolean
  running: ReadonlySet<string>
  queued: ReadonlySet<string>
  paused: boolean
} {
  const turn = live?.turn
  const running =
    turn && !turn.ended && turn.commentBatchIds ? turn.commentBatchIds : new Set<string>()
  const queue = live?.thread.session.queue ?? record?.queue ?? []
  const queued = new Set<string>()
  for (const item of queue) if (item.commentBatch) queued.add(item.commentBatch.batchId)
  const paused = live ? live.thread.session.queuePaused : (record?.queue?.length ?? 0) > 0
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
