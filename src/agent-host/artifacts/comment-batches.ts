// Host-side comment batch coordinator: tracks active batches per session/artifact, infers which
// comment thread an agent is working on from live writes and thread replies (never guessing), tags
// versions written during a batch, and settles unreached threads back to unsent drafts on Stop or
// turn end.

import {
  OWNER,
  isBatchActive,
  type CommentBatch,
  type CommentThread,
  type SentThreadScope,
} from '@shared/artifact-comments'
import { inferActiveCommentThread, type WriteMatchContext } from '@shared/artifact-comment-work'
import { documentSections } from '@shared/artifact-changes'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import type { ArtifactFocus, ArtifactWriting } from '@shared/artifacts'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { ulid } from './ids'
import type { ArtifactCallName, ArtifactCalls } from './model'
import type { FoundVersion } from './store'

export interface CommentBatchStoreHost {
  call<K extends ArtifactCallName>(
    name: K,
    params: ArtifactCalls[K]['params'],
  ): Promise<ArtifactCalls[K]['result']>
  get(id: string): Promise<FoundVersion>
  bytes(found: FoundVersion, file: FoundVersion['files'][number]): Promise<Buffer>
  threads(id: string): Promise<CommentThread[]>
  account(): string | null
  now(): number
  commented(id: string): void
  sendActivity(id: string): void
  batchUpdated?(id: string, batch: CommentBatch): void
  cancelSession?(sessionId: string): Promise<void>
  /** Removes any queued prompt bound to `batchId` from `sessionId` before it can be dispatched. */
  removeQueuedCommentBatch?(sessionId: string, batchId: string): boolean
  isSessionRunning?(sessionId: string): boolean
  hasQueuedMessages?(sessionId: string): boolean
  /** Exact comment batch ids owned by the session's currently running turn. */
  runningCommentBatchIds?(sessionId: string): ReadonlySet<string>
  /** Exact comment batch ids currently waiting in the session's prompt queue (including paused). */
  queuedCommentBatchIds?(sessionId: string): ReadonlySet<string>
  /** Whether the session's prompt queue is currently paused (e.g. after Stop). */
  isQueuePaused?(sessionId: string): boolean
  /** Whether a `sessions.queue` request with `requestId` was already delivered to `sessionId`. */
  wasRequestDelivered?(sessionId: string, requestId: string): Promise<boolean>
}

/** Grace period for a newly created queued batch whose `sessions.queue` RPC is still in flight. */
const ORPHAN_GRACE_MS = 5_000
/** Maximum recently stopped batch ids remembered to ignore late-arriving `sessions.queue` RPCs. */
const MAX_STOPPED_BATCH_IDS = 128

interface ActiveKey {
  artifactId: string
  sessionId: string
}

function keyOf(artifactId: string, sessionId: string): string {
  return `${artifactId}\0${sessionId}`
}

/** Extracts lightweight place-matching maps from the artifact's latest version. */
async function buildMatchContext(
  host: CommentBatchStoreHost,
  artifactId: string,
): Promise<WriteMatchContext | undefined> {
  const found = await host.get(artifactId).catch(() => null)
  if (!found) return undefined

  if (!found.type) {
    const canvasFile = found.files.find((f) => f.path === CANVAS_FILE)
    if (!canvasFile) return undefined
    try {
      const raw = (await host.bytes(found, canvasFile)).toString('utf8')
      const doc = parseCanvasDoc(raw)
      return { frameFiles: new Map(doc.pages.map((p) => [p.id, p.file])) }
    } catch {
      return undefined
    }
  }

  if (found.type.name === 'document') {
    const file = found.files.find((f) => f.path === DOCUMENT_ENTRY)
    if (!file) return undefined
    try {
      const raw = (await host.bytes(found, file)).toString('utf8')
      const sections = documentSections(raw)
      const map = new Map<string, { from: number; to: number }>()
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i]!
        if (!s.slug) continue
        const next = sections[i + 1]
        map.set(s.slug, { from: s.from, to: next ? next.from : raw.length })
      }
      return { sectionRanges: map }
    } catch {
      return undefined
    }
  }

  if (found.type.name === 'sheet') {
    const file = found.files.find((f) => f.path === CONTENT_ENTRIES.sheet)
    if (!file) return undefined
    try {
      const raw = (await host.bytes(found, file)).toString('utf8')
      const book = JSON.parse(raw) as { sheets?: { name?: unknown }[] }
      const map = new Map<string, number>()
      ;(book.sheets ?? []).forEach((s, index) => {
        if (typeof s.name === 'string') map.set(s.name.toLowerCase(), index + 1)
      })
      return { sheetNumbers: map }
    } catch {
      return undefined
    }
  }

  return undefined
}

export class CommentBatchTracker {
  /** Active (`running` or `queued`) batches indexed by `artifactId\0sessionId`, oldest first. */
  private readonly active = new Map<string, CommentBatch[]>()
  /** Most recent thread an agent explicitly replied to inside its active batch (cleared on resolve_comment). */
  private readonly replied = new Map<string, string>()
  /** Currently inferred active thread per `artifactId\0sessionId`; null when unknown (never guessed). */
  private readonly workingThread = new Map<string, string | null>()
  /** Monotonic refresh counter per key so stale async inferences never overwrite newer state. */
  private readonly seq = new Map<string, number>()
  /** Optional `sessions.queue` requestId associated with each batchId for `mayHaveArrived` reconciliation. */
  private readonly requestIds = new Map<string, string>()
  /** Recently stopped batch ids so an in-flight `sessions.queue` RPC cannot enqueue after Stop. */
  private readonly stoppedBatchIds = new Set<string>()
  /** Per-session async serialization queue so turn start/end/drop/stop never race each other. */
  private readonly sessionOps = new Map<string, Promise<void>>()
  private reconciled = false

  constructor(private readonly host: CommentBatchStoreHost) {}

  clear(): void {
    this.active.clear()
    this.replied.clear()
    this.workingThread.clear()
    this.seq.clear()
    this.requestIds.clear()
    this.stoppedBatchIds.clear()
    this.sessionOps.clear()
    this.reconciled = false
  }

  private isBound(): boolean {
    return (
      typeof this.host.runningCommentBatchIds === 'function' &&
      typeof this.host.queuedCommentBatchIds === 'function'
    )
  }

  private withQueueState(batch: CommentBatch): CommentBatch {
    if (batch.status !== 'queued') {
      if (batch.queuePaused) {
        const copy = { ...batch }
        delete copy.queuePaused
        return copy
      }
      return batch
    }
    const paused = this.host.isQueuePaused?.(batch.sessionId) ?? false
    return paused ? { ...batch, queuePaused: true } : { ...batch, queuePaused: false }
  }

  private enqueueSessionOp<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionOps.get(sessionId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    this.sessionOps.set(sessionId, settled)
    void settled.finally(() => {
      if (this.sessionOps.get(sessionId) === settled) this.sessionOps.delete(sessionId)
    })
    return next
  }

  /** Returns the running batch id for `(artifactId, sessionId)`, or null when none is running. */
  runningBatchId(artifactId: string, sessionId: string): string | null {
    const list = this.active.get(keyOf(artifactId, sessionId))
    const running = list?.find((b) => b.status === 'running')
    return running?.id ?? null
  }

  /** Returns the currently inferred thread id being worked on by `(artifactId, sessionId)`. */
  activeThreadId(artifactId: string, sessionId: string): string | null {
    return this.workingThread.get(keyOf(artifactId, sessionId)) ?? null
  }

  /** Returns the active (`running` first, else `queued`) batch id for `(artifactId, sessionId)`. */
  activeBatchId(artifactId: string, sessionId: string): string | null {
    const list = this.active.get(keyOf(artifactId, sessionId))
    if (!list || list.length === 0) return null
    return (list.find((b) => b.status === 'running') ?? list[0])?.id ?? null
  }

  /**
   * Reconciles any batches left in `running`/`queued` from an earlier process run where the target
   * session is no longer running or queued: settles them as `stopped` so unreached comments return
   * to unsent draft state and are never lost.
   */
  async reconcile(): Promise<void> {
    if (this.reconciled) return
    this.reconciled = true
    let batches: CommentBatch[]
    try {
      batches = await this.host.call('activeCommentBatches', {
        sessionId: null,
        accountId: this.host.account(),
      })
    } catch {
      return
    }
    this.active.clear()
    const bound = this.isBound()
    const now = this.host.now()
    for (const batch of batches) {
      if (bound) {
        const runningIds = this.host.runningCommentBatchIds!(batch.sessionId)
        const queuedIds = this.host.queuedCommentBatchIds!(batch.sessionId)
        if (runningIds.has(batch.id)) {
          const live =
            batch.status === 'queued'
              ? ((await this.host
                  .call('promoteCommentBatch', {
                    id: batch.artifactId,
                    batchId: batch.id,
                    at: now,
                    accountId: this.host.account(),
                  })
                  .catch(() => null)) ?? batch)
              : batch
          this.remember(live)
          continue
        }
        if (queuedIds.has(batch.id)) {
          this.remember(this.withQueueState(batch))
          continue
        }
        if (batch.status === 'queued' && now - batch.createdAt < ORPHAN_GRACE_MS) {
          this.remember(this.withQueueState(batch))
          continue
        }
        const settled = await this.host
          .call('settleCommentBatch', {
            id: batch.artifactId,
            batchId: batch.id,
            status: 'stopped',
            at: now,
            accountId: this.host.account(),
          })
          .catch(() => null)
        if (settled) {
          this.host.commented(batch.artifactId)
          this.host.batchUpdated?.(batch.artifactId, settled.batch)
        }
        continue
      }
      const alive =
        (this.host.isSessionRunning?.(batch.sessionId) ?? false) ||
        (this.host.hasQueuedMessages?.(batch.sessionId) ?? false)
      if (!alive) {
        const settled = await this.host
          .call('settleCommentBatch', {
            id: batch.artifactId,
            batchId: batch.id,
            status: 'stopped',
            at: now,
            accountId: this.host.account(),
          })
          .catch(() => null)
        if (settled) {
          this.host.commented(batch.artifactId)
          this.host.batchUpdated?.(batch.artifactId, settled.batch)
        }
        continue
      }
      this.remember(this.withQueueState(batch))
    }
  }

  async list(artifactId: string): Promise<CommentBatch[]> {
    await this.reconcile()
    const raw = await this.host.call('commentBatches', {
      id: artifactId,
      project: null,
      accountId: this.host.account(),
    })
    const batches = raw.map((batch) => this.withQueueState(batch))
    // Refresh active cache for this artifact so cache stays aligned with SQLite.
    for (const [key, list] of [...this.active]) {
      if (key.startsWith(`${artifactId}\0`)) {
        const kept = list.filter((b) =>
          batches.some((fresh) => fresh.id === b.id && isBatchActive(fresh)),
        )
        if (kept.length === 0) this.active.delete(key)
        else this.active.set(key, kept)
      }
    }
    for (const batch of batches) {
      if (isBatchActive(batch)) this.remember(batch)
    }
    return batches
  }

  async start(input: {
    id: string
    threadIds: string[]
    sessionId: string
    sentComments?: SentThreadScope[]
    note?: string | null
    batchId?: string
    requestId?: string
  }): Promise<CommentBatch> {
    await this.reconcile()
    return this.enqueueSessionOp(input.sessionId, async () => {
      const at = this.host.now()
      const batchId = input.batchId ?? `bat_${ulid(at)}`
      if (input.requestId) this.requestIds.set(batchId, input.requestId)
      let queued: boolean
      if (this.isBound()) {
        // Bound batches stay `queued` until the session actually opens (or steers into) a turn for
        // this exact `batchId`, so an unrelated turn ending before delivery cannot settle it.
        queued = !this.host.runningCommentBatchIds!(input.sessionId).has(batchId)
      } else {
        const existingForSession = await this.host.call('activeCommentBatches', {
          sessionId: input.sessionId,
          accountId: this.host.account(),
        })
        queued =
          existingForSession.some((b) => b.status === 'running' && b.id !== batchId) ||
          (this.host.isSessionRunning?.(input.sessionId) ?? false)
      }
      const created = await this.host.call('startCommentBatch', {
        id: input.id,
        batchId,
        sentBy: OWNER,
        sessionId: input.sessionId,
        threadIds: input.threadIds,
        note: input.note ?? null,
        ...(input.sentComments !== undefined ? { sentComments: input.sentComments } : {}),
        queued,
        at,
        accountId: this.host.account(),
      })
      const batch = this.withQueueState(created)
      this.remember(batch)
      this.host.commented(input.id)
      this.host.sendActivity(input.id)
      this.host.batchUpdated?.(input.id, batch)
      return batch
    })
  }

  /** Whether `batchId` was explicitly stopped, so late-arriving queue RPCs drop it. */
  isStopped(batchId: string): boolean {
    return this.stoppedBatchIds.has(batchId)
  }

  private rememberStopped(batchId: string): void {
    this.stoppedBatchIds.delete(batchId)
    this.stoppedBatchIds.add(batchId)
    while (this.stoppedBatchIds.size > MAX_STOPPED_BATCH_IDS) {
      const oldest = this.stoppedBatchIds.values().next().value
      if (oldest === undefined) break
      this.stoppedBatchIds.delete(oldest)
    }
  }

  async stop(artifactId: string, batchId: string): Promise<CommentBatch> {
    await this.reconcile()
    const batches = await this.list(artifactId)
    const target = batches.find((b) => b.id === batchId)
    if (!target) {
      // Let DB throw canonical not_found.
      const res = await this.host.call('settleCommentBatch', {
        id: artifactId,
        batchId,
        status: 'stopped',
        at: this.host.now(),
        accountId: this.host.account(),
      })
      return res.batch
    }
    if (!isBatchActive(target)) return target
    let shouldCancel = false
    let removedFromQueue = false
    // Settle this batch as `stopped` BEFORE cancelling the session so the resulting `onTurnEnded`
    // cannot overwrite its status to `completed` and never touches other queued batches.
    const batch = await this.enqueueSessionOp(target.sessionId, async () => {
      this.rememberStopped(batchId)
      // Remove any queued prompt carrying `batchId` synchronously before awaiting SQLite so an
      // ending turn cannot drain and dispatch it while settlement is in flight.
      removedFromQueue = this.host.removeQueuedCommentBatch?.(target.sessionId, batchId) ?? false
      const runningIds = this.host.runningCommentBatchIds?.(target.sessionId)
      shouldCancel = runningIds
        ? runningIds.has(batchId)
        : target.status === 'running' && !removedFromQueue
      const { batch: settled } = await this.host.call('settleCommentBatch', {
        id: artifactId,
        batchId,
        status: 'stopped',
        at: this.host.now(),
        accountId: this.host.account(),
      })
      this.forget(artifactId, target.sessionId, batchId)
      this.requestIds.delete(batchId)
      this.host.commented(artifactId)
      this.host.sendActivity(artifactId)
      this.host.batchUpdated?.(artifactId, settled)
      return settled
    })
    if (shouldCancel) {
      await this.host.cancelSession?.(target.sessionId).catch(() => {})
      await this.onQueueChanged(target.sessionId)
    } else if (removedFromQueue) {
      await this.onQueueChanged(target.sessionId)
    }
    return batch
  }

  /**
   * Reconciles a batch whose `sessions.queue` delivery had an ambiguous transport outcome
   * (`mayHaveArrived`): keeps it active if the message is running or queued on the session, or
   * settles it back to draft immediately when the message never arrived.
   */
  async reconcileBatch(
    artifactId: string,
    batchId: string,
    requestId?: string,
  ): Promise<CommentBatch | null> {
    await this.reconcile()
    const list = await this.list(artifactId)
    const target = list.find((b) => b.id === batchId)
    if (!target) return null
    if (!isBatchActive(target)) return target
    if (!this.isBound()) return target
    return this.enqueueSessionOp(target.sessionId, async () => {
      const freshList = await this.host.call('commentBatches', {
        id: artifactId,
        project: null,
        accountId: this.host.account(),
      })
      const fresh = freshList.find((b) => b.id === batchId)
      if (!fresh || !isBatchActive(fresh)) return fresh ?? null

      const runningIds = this.host.runningCommentBatchIds!(fresh.sessionId)
      if (runningIds.has(batchId)) {
        const live =
          (fresh.status === 'queued'
            ? await this.host.call('promoteCommentBatch', {
                id: artifactId,
                batchId,
                at: this.host.now(),
                accountId: this.host.account(),
              })
            : fresh) ?? fresh
        this.remember(live)
        this.host.commented(artifactId)
        this.host.sendActivity(artifactId)
        this.host.batchUpdated?.(artifactId, live)
        return live
      }
      const queuedIds = this.host.queuedCommentBatchIds!(fresh.sessionId)
      if (queuedIds.has(batchId)) {
        const enriched = this.withQueueState(fresh)
        this.remember(enriched)
        this.host.batchUpdated?.(artifactId, enriched)
        return enriched
      }
      const rid = requestId ?? this.requestIds.get(batchId)
      const delivered = rid
        ? ((await this.host.wasRequestDelivered?.(fresh.sessionId, rid).catch(() => false)) ??
          false)
        : false
      const status = delivered ? 'completed' : 'stopped'
      const { batch: settled } = await this.host.call('settleCommentBatch', {
        id: artifactId,
        batchId,
        status,
        at: this.host.now(),
        accountId: this.host.account(),
      })
      this.forget(artifactId, fresh.sessionId, batchId)
      this.requestIds.delete(batchId)
      this.host.commented(artifactId)
      this.host.sendActivity(artifactId)
      this.host.batchUpdated?.(artifactId, settled)
      return settled
    })
  }

  /** Called when a session opens or steers a turn for the message bound to `batchId`. */
  onBatchTurnStarted(sessionId: string, batchId: string): Promise<void> {
    return this.enqueueSessionOp(sessionId, async () => {
      let activeForSession: CommentBatch[]
      try {
        activeForSession = await this.host.call('activeCommentBatches', {
          sessionId,
          accountId: this.host.account(),
        })
      } catch {
        return
      }
      const target = activeForSession.find((b) => b.id === batchId)
      if (!target) return
      if (target.status === 'running') {
        this.remember(target)
        return
      }
      const promoted = await this.host
        .call('promoteCommentBatch', {
          id: target.artifactId,
          batchId: target.id,
          at: this.host.now(),
          accountId: this.host.account(),
        })
        .catch(() => null)
      if (!promoted) return
      this.remember(promoted)
      this.host.commented(promoted.artifactId)
      this.host.sendActivity(promoted.artifactId)
      this.host.batchUpdated?.(promoted.artifactId, promoted)
    })
  }

  /** Called when a queued prompt carrying `batchId` is removed or discarded from the session queue. */
  onBatchDropped(sessionId: string, batchId: string): Promise<void> {
    return this.enqueueSessionOp(sessionId, async () => {
      let activeForSession: CommentBatch[]
      try {
        activeForSession = await this.host.call('activeCommentBatches', {
          sessionId,
          accountId: this.host.account(),
        })
      } catch {
        return
      }
      const target = activeForSession.find((b) => b.id === batchId)
      if (!target) return
      const settled = await this.host
        .call('settleCommentBatch', {
          id: target.artifactId,
          batchId: target.id,
          status: 'stopped',
          at: this.host.now(),
          accountId: this.host.account(),
        })
        .catch(() => null)
      this.forget(target.artifactId, sessionId, batchId)
      this.requestIds.delete(batchId)
      if (settled) {
        this.host.commented(target.artifactId)
        this.host.sendActivity(target.artifactId)
        this.host.batchUpdated?.(target.artifactId, settled.batch)
      }
    })
  }

  /** Refreshes `queuePaused` on any queued batches of `sessionId` and broadcasts updates. */
  onQueueChanged(sessionId: string): Promise<void> {
    return this.enqueueSessionOp(sessionId, async () => {
      let activeForSession: CommentBatch[]
      try {
        activeForSession = await this.host.call('activeCommentBatches', {
          sessionId,
          accountId: this.host.account(),
        })
      } catch {
        return
      }
      for (const batch of activeForSession) {
        if (batch.status !== 'queued') continue
        const enriched = this.withQueueState(batch)
        this.remember(enriched)
        this.host.batchUpdated?.(enriched.artifactId, enriched)
      }
    })
  }

  async dismiss(artifactId: string, batchId: string): Promise<void> {
    await this.host.call('dismissCommentBatch', {
      id: artifactId,
      batchId,
      at: this.host.now(),
      accountId: this.host.account(),
    })
    this.host.commented(artifactId)
  }

  /** Called when an agent replies to a thread. Updates explicit signal and batch cache. */
  onAgentReply(
    artifactId: string,
    sessionId: string,
    threadId: string,
    writing: ArtifactWriting | null,
    focus: ArtifactFocus | null,
  ): void {
    const key = keyOf(artifactId, sessionId)
    const running = this.runningBatch(artifactId, sessionId)
    if (!running) return
    const item = running.items.find((i) => i.threadId === threadId)
    if (item && item.outcome === 'queued') {
      item.outcome = 'asked'
      item.updatedAt = this.host.now()
    }
    this.replied.set(key, threadId)
    this.refreshActiveThread({ artifactId, sessionId }, writing, focus)
  }

  /** Called when an agent calls `resolve_comment` (marks thread changed). Clears explicit signal. */
  onAgentMarkedChanged(
    artifactId: string,
    sessionId: string,
    threadId: string,
    writing: ArtifactWriting | null,
    focus: ArtifactFocus | null,
  ): void {
    const key = keyOf(artifactId, sessionId)
    const running = this.runningBatch(artifactId, sessionId)
    if (running) {
      const item = running.items.find((i) => i.threadId === threadId)
      if (item) {
        item.outcome = 'changed'
        item.updatedAt = this.host.now()
      }
    }
    if (this.replied.get(key) === threadId) this.replied.delete(key)
    this.refreshActiveThread({ artifactId, sessionId }, writing, focus)
  }

  /** Called when an agent's live writing place or focus moves. */
  onWriteSignal(
    artifactId: string,
    sessionId: string,
    writing: ArtifactWriting | null,
    focus: ArtifactFocus | null,
  ): void {
    if (!this.runningBatch(artifactId, sessionId)) return
    // Moving to a new write supersedes an earlier reply signal once a real place arrives.
    if (writing?.live && writing.place) {
      this.replied.delete(keyOf(artifactId, sessionId))
    }
    this.refreshActiveThread({ artifactId, sessionId }, writing, focus)
  }

  /**
   * Called when `sessionId`'s turn ends (normally or cancelled). When `endedBatchIds` is supplied,
   * settles ONLY the running batches that belonged to that turn, and keeps queued batches whose
   * message is still in the session queue (even while paused).
   */
  async onTurnEnded(sessionId: string, endedBatchIds?: readonly string[]): Promise<void> {
    return this.enqueueSessionOp(sessionId, async () => {
      let activeForSession: CommentBatch[]
      try {
        activeForSession = await this.host.call('activeCommentBatches', {
          sessionId,
          accountId: this.host.account(),
        })
      } catch {
        return
      }
      if (activeForSession.length === 0) return

      const endedSet = endedBatchIds !== undefined ? new Set(endedBatchIds) : null
      const running = activeForSession.filter(
        (b) => b.status === 'running' && (endedSet === null || endedSet.has(b.id)),
      )
      const queued = activeForSession.filter((b) => b.status === 'queued')
      const at = this.host.now()

      for (const batch of running) {
        const settled = await this.host
          .call('settleCommentBatch', {
            id: batch.artifactId,
            batchId: batch.id,
            status: 'completed',
            at,
            accountId: this.host.account(),
          })
          .catch(() => null)
        this.forget(batch.artifactId, sessionId, batch.id)
        this.requestIds.delete(batch.id)
        if (settled) {
          this.host.commented(batch.artifactId)
          this.host.sendActivity(batch.artifactId)
          this.host.batchUpdated?.(batch.artifactId, settled.batch)
        }
      }

      if (queued.length === 0) return

      if (this.isBound()) {
        const runningIds = this.host.runningCommentBatchIds!(sessionId)
        const queuedIds = this.host.queuedCommentBatchIds!(sessionId)
        for (const batch of queued) {
          if (runningIds.has(batch.id)) {
            const promoted = await this.host
              .call('promoteCommentBatch', {
                id: batch.artifactId,
                batchId: batch.id,
                at,
                accountId: this.host.account(),
              })
              .catch(() => null)
            if (promoted) {
              this.remember(promoted)
              this.host.commented(promoted.artifactId)
              this.host.sendActivity(promoted.artifactId)
              this.host.batchUpdated?.(promoted.artifactId, promoted)
            }
            continue
          }
          if (queuedIds.has(batch.id)) {
            const enriched = this.withQueueState(batch)
            this.remember(enriched)
            this.host.batchUpdated?.(enriched.artifactId, enriched)
            continue
          }
          // Leave very fresh queued batches alone while their `sessions.queue` RPC may still be
          // in flight during an unrelated turn's completion.
          if (at - batch.createdAt < ORPHAN_GRACE_MS) continue
          const settled = await this.host
            .call('settleCommentBatch', {
              id: batch.artifactId,
              batchId: batch.id,
              status: 'stopped',
              at,
              accountId: this.host.account(),
            })
            .catch(() => null)
          this.forget(batch.artifactId, sessionId, batch.id)
          this.requestIds.delete(batch.id)
          if (settled) {
            this.host.commented(batch.artifactId)
            this.host.sendActivity(batch.artifactId)
            this.host.batchUpdated?.(batch.artifactId, settled.batch)
          }
        }
        return
      }

      const hasMore =
        (this.host.hasQueuedMessages?.(sessionId) ?? false) ||
        (this.host.isSessionRunning?.(sessionId) ?? false)
      if (hasMore) {
        const next = queued[0]!
        const promoted = await this.host
          .call('promoteCommentBatch', {
            id: next.artifactId,
            batchId: next.id,
            at,
            accountId: this.host.account(),
          })
          .catch(() => null)
        if (promoted) {
          this.remember(promoted)
          this.host.commented(promoted.artifactId)
          this.host.sendActivity(promoted.artifactId)
          this.host.batchUpdated?.(promoted.artifactId, promoted)
        }
      } else {
        for (const batch of queued) {
          const settled = await this.host
            .call('settleCommentBatch', {
              id: batch.artifactId,
              batchId: batch.id,
              status: 'stopped',
              at,
              accountId: this.host.account(),
            })
            .catch(() => null)
          this.forget(batch.artifactId, sessionId, batch.id)
          this.requestIds.delete(batch.id)
          if (settled) {
            this.host.commented(batch.artifactId)
            this.host.sendActivity(batch.artifactId)
            this.host.batchUpdated?.(batch.artifactId, settled.batch)
          }
        }
      }
    })
  }

  private runningBatch(artifactId: string, sessionId: string): CommentBatch | null {
    const list = this.active.get(keyOf(artifactId, sessionId))
    return list?.find((b) => b.status === 'running') ?? null
  }

  private remember(batch: CommentBatch): void {
    const key = keyOf(batch.artifactId, batch.sessionId)
    const list = this.active.get(key) ?? []
    const idx = list.findIndex((b) => b.id === batch.id)
    if (idx >= 0) list[idx] = batch
    else list.push(batch)
    this.active.set(key, list)
  }

  private forget(artifactId: string, sessionId: string, batchId: string): void {
    const key = keyOf(artifactId, sessionId)
    const list = this.active.get(key)
    if (list) {
      const next = list.filter((b) => b.id !== batchId)
      if (next.length === 0) this.active.delete(key)
      else this.active.set(key, next)
    }
    this.replied.delete(key)
    this.workingThread.delete(key)
  }

  private refreshActiveThread(
    { artifactId, sessionId }: ActiveKey,
    writing: ArtifactWriting | null,
    focus: ArtifactFocus | null,
  ): void {
    const key = keyOf(artifactId, sessionId)
    const n = (this.seq.get(key) ?? 0) + 1
    this.seq.set(key, n)
    void this.computeActiveThread(artifactId, sessionId, writing, focus).then((next) => {
      if (this.seq.get(key) !== n) return
      const prev = this.workingThread.get(key) ?? null
      if (prev === next) return
      if (next === null) this.workingThread.delete(key)
      else this.workingThread.set(key, next)
      this.host.sendActivity(artifactId)
    })
  }

  private async computeActiveThread(
    artifactId: string,
    sessionId: string,
    writing: ArtifactWriting | null,
    focus: ArtifactFocus | null,
  ): Promise<string | null> {
    const running = this.runningBatch(artifactId, sessionId)
    if (!running) return null
    const remainingIds = new Set(
      running.items
        .filter((i) => i.outcome === 'queued' || i.outcome === 'asked')
        .map((i) => i.threadId),
    )
    if (remainingIds.size === 0) return null
    const threads = await this.host.threads(artifactId).catch(() => [])
    const candidates = threads.filter(
      (t) => remainingIds.has(t.id) && t.resolvedAt === null && t.changedAt == null,
    )
    const context = await buildMatchContext(this.host, artifactId)
    return inferActiveCommentThread({
      candidates,
      repliedThreadId: this.replied.get(keyOf(artifactId, sessionId)) ?? null,
      writing,
      focus,
      context,
    })
  }
}
