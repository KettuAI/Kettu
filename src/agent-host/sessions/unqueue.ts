// Taking a queued message back to edit it.

import type { SessionView, QueuedPrompt } from '@shared/thread'
import * as commentBatches from './comment-batches'
import type { HeldUnqueuedPrompt, Live } from './live'
import type { SessionManagerDeps } from './deps'
import { busyError } from './notices'
import {
  notQueued,
  HELD_UNQUEUED_TTL_MS,
  restoreQueueIndex,
  promptAttachmentIds,
} from './prompt-queue'
import { canSend } from './agent-tasks'

/** What it needs of the session manager. */
export interface UnqueueHost {
  readonly now: () => number
  readonly unqueuedUndo: Map<string, HeldUnqueuedPrompt>
  readonly unqueuedEdits: Map<string, Map<string, HeldUnqueuedPrompt>>
  readonly deps: SessionManagerDeps
  revive(sessionId: string): Promise<Live>
  steeringInFlightOf(live: Live): Live['steeringInFlight']
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
  assertRegistered(sessionId: string): void
  assertSubagentCanPrompt(sessionId: string): Promise<void>
  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void
  waitsForWorktree(live: Live): boolean
}

/** Holds a message taken off the queue until it is sent again or dropped. */
export class Unqueue {
  constructor(private readonly host: UnqueueHost) {}

  async unqueue(
    sessionId: string,
    itemId: string,
    holdForUndo = false,
    holdForEdit = false,
  ): Promise<void> {
    const live = await this.host.revive(sessionId)
    const { queue } = live.thread.session
    const index = queue.findIndex((item) => item.id === itemId)
    if (index === -1) throw notQueued()
    const inFlight = this.host.steeringInFlightOf(live).get(itemId)
    if (inFlight?.phase === 'sending') throw notQueued()
    if (inFlight) {
      inFlight.cancelled = true
      this.host.steeringInFlightOf(live).delete(itemId)
    }
    const item = queue[index]!
    const queuedBy = live.queuedBy.get(itemId)
    const queuedLanguage = live.queuedLanguages.get(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((queued) => queued.id !== itemId)
    this.host.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.host.persist(live)
    this.host.touch(live.id)
    if (holdForUndo) {
      // Replacing an earlier held removal finalizes its attachment cleanup first.
      void this.discardHeldUnqueued(sessionId)
      const held: HeldUnqueuedPrompt = {
        item,
        index,
        beforeId: queue[index + 1]?.id ?? null,
        afterId: queue[index - 1]?.id ?? null,
        ...(queuedBy !== undefined ? { queuedBy } : {}),
        ...(queuedLanguage !== undefined ? { queuedLanguage } : {}),
        ...(meta !== undefined ? { kettuMeta: meta } : {}),
        releaseAttachments: true,
        expiresAt: this.host.now() + HELD_UNQUEUED_TTL_MS,
        timer: null,
      }
      this.host.unqueuedUndo.set(sessionId, held)
      this.armHeldUnqueuedTimer(sessionId, held, HELD_UNQUEUED_TTL_MS)
      return
    }
    if (holdForEdit) {
      this.discardHeldEdit(sessionId, itemId)
      const held: HeldUnqueuedPrompt = {
        item,
        index,
        beforeId: queue[index + 1]?.id ?? null,
        afterId: queue[index - 1]?.id ?? null,
        ...(queuedBy !== undefined ? { queuedBy } : {}),
        ...(queuedLanguage !== undefined ? { queuedLanguage } : {}),
        ...(meta !== undefined ? { kettuMeta: meta } : {}),
        releaseAttachments: false,
        expiresAt: this.host.now() + HELD_UNQUEUED_TTL_MS,
        timer: null,
      }
      let byItem = this.host.unqueuedEdits.get(sessionId)
      if (!byItem) {
        byItem = new Map()
        this.host.unqueuedEdits.set(sessionId, byItem)
      }
      byItem.set(itemId, held)
      this.armHeldEditTimer(sessionId, held, HELD_UNQUEUED_TTL_MS)
      return
    }
    meta?.onDropped?.()
    commentBatches.notifyDroppedCommentBatch(live.id, item, this.host.deps.commentBatches)
  }

  private armHeldUnqueuedTimer(sessionId: string, held: HeldUnqueuedPrompt, delayMs: number): void {
    commentBatches.armHeldTimer(
      held,
      delayMs,
      () => void this.discardHeldUnqueued(sessionId, held.item.id),
    )
  }

  private armHeldEditTimer(sessionId: string, held: HeldUnqueuedPrompt, delayMs: number): void {
    commentBatches.armHeldTimer(held, delayMs, () => this.discardHeldEdit(sessionId, held.item.id))
  }

  private isHeldStillRegistered(
    sessionId: string,
    held: HeldUnqueuedPrompt,
    source: 'undo' | 'edit',
  ): boolean {
    return commentBatches.isHeldRegistered(
      this.host.unqueuedUndo,
      this.host.unqueuedEdits,
      sessionId,
      held,
      source,
    )
  }

  private deleteRegisteredHold(
    sessionId: string,
    held: HeldUnqueuedPrompt,
    source: 'undo' | 'edit',
  ): void {
    commentBatches.deleteHeldEntry(
      this.host.unqueuedUndo,
      this.host.unqueuedEdits,
      sessionId,
      held,
      source,
    )
  }

  /**
   * Restores a recently removed or edit-held queued prompt to its original position. If the active
   * turn already finished while held, the queue is kept paused so the message is not sent unasked.
   */
  async restoreUnqueued(sessionId: string, itemId: string): Promise<{ restored: boolean }> {
    this.host.assertRegistered(sessionId)
    await this.host.assertSubagentCanPrompt(sessionId)
    this.host.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    const undoHeld = this.host.unqueuedUndo.get(sessionId)
    const editHeld = this.host.unqueuedEdits.get(sessionId)?.get(itemId)
    const source: 'undo' | 'edit' | null =
      undoHeld && undoHeld.item.id === itemId && !undoHeld.discarded
        ? 'undo'
        : editHeld && !editHeld.discarded
          ? 'edit'
          : null
    const held = source === 'undo' ? undoHeld! : source === 'edit' ? editHeld! : null
    if (!held || !source) return { restored: false }
    if (held.restoring) return held.restoring
    const discard = async (): Promise<void> => {
      if (source === 'undo') await this.discardHeldUnqueued(sessionId, itemId)
      else this.discardHeldEdit(sessionId, itemId)
    }
    if (this.host.now() >= held.expiresAt) {
      await discard()
      return { restored: false }
    }
    if (held.kettuMeta?.due && !held.kettuMeta.due()) {
      await discard()
      return { restored: false }
    }
    // Pause the expiry timer while revival runs, but keep the hold registered so a transient
    // revival failure leaves it retryable within its remaining window.
    if (held.timer) {
      clearTimeout(held.timer)
      held.timer = null
    }
    const run = Promise.resolve().then(async (): Promise<{ restored: boolean }> => {
      let consumed = false
      try {
        if (held.discarded || !this.isHeldStillRegistered(sessionId, held, source)) {
          return { restored: false }
        }
        const live = await this.host.revive(sessionId)
        if (held.discarded || !this.isHeldStillRegistered(sessionId, held, source)) {
          return { restored: false }
        }
        if (held.kettuMeta?.due && !held.kettuMeta.due()) {
          consumed = true
          await discard()
          return { restored: false }
        }
        const { status, queue, queuePaused } = live.thread.session
        if (queue.some((item) => item.id === held.item.id)) {
          consumed = true
          this.deleteRegisteredHold(sessionId, held, source)
          return { restored: true }
        }
        if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
          throw busyError(status)
        }
        const insertAt = restoreQueueIndex(queue, held)
        const restoredItem: QueuedPrompt = { ...held.item }
        const nextQueue = [...queue.slice(0, insertAt), restoredItem, ...queue.slice(insertAt)]
        if (held.queuedBy !== undefined) live.queuedBy.set(held.item.id, held.queuedBy)
        if (held.queuedLanguage !== undefined) {
          live.queuedLanguages.set(held.item.id, held.queuedLanguage)
        }
        if (held.kettuMeta !== undefined) live.kettuQueued.set(held.item.id, held.kettuMeta)
        const pause = queuePaused || (canSend(status) && !this.host.waitsForWorktree(live))
        this.host.update(live, {
          queue: nextQueue,
          ...(pause ? { queuePaused: true } : {}),
        })
        consumed = true
        this.deleteRegisteredHold(sessionId, held, source)
        this.host.persist(live)
        this.host.touch(live.id)
        return { restored: true }
      } finally {
        if (held.restoring === run) held.restoring = undefined
        if (!consumed && !held.discarded && this.isHeldStillRegistered(sessionId, held, source)) {
          const remaining = held.expiresAt - this.host.now()
          if (remaining > 0) {
            if (source === 'undo') this.armHeldUnqueuedTimer(sessionId, held, remaining)
            else this.armHeldEditTimer(sessionId, held, remaining)
          } else {
            void discard()
          }
        }
      }
    })
    held.restoring = run
    return run
  }

  /** Finalizes a held queued removal or edit once its window closes or draft write completes. */
  async discardUnqueued(sessionId: string, itemId: string): Promise<void> {
    await this.discardHeldUnqueued(sessionId, itemId)
    this.discardHeldEdit(sessionId, itemId)
  }

  async discardHeldUnqueued(sessionId: string, onlyItemId?: string): Promise<void> {
    await commentBatches.discardHeldUndoFrom(
      this.host.unqueuedUndo,
      sessionId,
      onlyItemId,
      this.host.deps.commentBatches,
      async (item) => {
        const ids = promptAttachmentIds(item)
        if (ids.length > 0) await this.host.deps.attachments?.release(ids)
      },
    )
  }

  discardHeldEdit(sessionId: string, onlyItemId?: string): void {
    commentBatches.discardHeldEditsFrom(
      this.host.unqueuedEdits,
      sessionId,
      onlyItemId,
      this.host.deps.commentBatches,
    )
  }
}
