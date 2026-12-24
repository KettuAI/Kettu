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
  isSessionRunning?(sessionId: string): boolean
  hasQueuedMessages?(sessionId: string): boolean
}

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
  private reconciled = false

  constructor(private readonly host: CommentBatchStoreHost) {}

  clear(): void {
    this.active.clear()
    this.replied.clear()
    this.workingThread.clear()
    this.seq.clear()
    this.reconciled = false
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
    for (const batch of batches) {
      const alive =
        (this.host.isSessionRunning?.(batch.sessionId) ?? false) ||
        (this.host.hasQueuedMessages?.(batch.sessionId) ?? false)
      if (!alive) {
        const settled = await this.host
          .call('settleCommentBatch', {
            id: batch.artifactId,
            batchId: batch.id,
            status: 'stopped',
            at: this.host.now(),
            accountId: this.host.account(),
          })
          .catch(() => null)
        if (settled) {
          this.host.commented(batch.artifactId)
          this.host.batchUpdated?.(batch.artifactId, settled.batch)
        }
        continue
      }
      this.remember(batch)
    }
  }

  async list(artifactId: string): Promise<CommentBatch[]> {
    await this.reconcile()
    const batches = await this.host.call('commentBatches', {
      id: artifactId,
      project: null,
      accountId: this.host.account(),
    })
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
  }): Promise<CommentBatch> {
    await this.reconcile()
    const at = this.host.now()
    const batchId = input.batchId ?? `bat_${ulid(at)}`
    // If this session already has an active running batch or an in-flight turn, queue the new batch
    // behind it so settling the earlier turn never returns this batch's threads prematurely.
    const existingForSession = await this.host.call('activeCommentBatches', {
      sessionId: input.sessionId,
      accountId: this.host.account(),
    })
    const alreadyRunning =
      existingForSession.some((b) => b.status === 'running' && b.id !== batchId) ||
      (this.host.isSessionRunning?.(input.sessionId) ?? false)
    const batch = await this.host.call('startCommentBatch', {
      id: input.id,
      batchId,
      sentBy: OWNER,
      sessionId: input.sessionId,
      threadIds: input.threadIds,
      note: input.note ?? null,
      ...(input.sentComments !== undefined ? { sentComments: input.sentComments } : {}),
      queued: alreadyRunning,
      at,
      accountId: this.host.account(),
    })
    this.remember(batch)
    this.host.commented(input.id)
    this.host.sendActivity(input.id)
    this.host.batchUpdated?.(input.id, batch)
    return batch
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
    if (target.status === 'running') {
      await this.host.cancelSession?.(target.sessionId).catch(() => {})
    }
    const { batch } = await this.host.call('settleCommentBatch', {
      id: artifactId,
      batchId,
      status: 'stopped',
      at: this.host.now(),
      accountId: this.host.account(),
    })
    this.forget(artifactId, target.sessionId, batchId)
    this.host.commented(artifactId)
    this.host.sendActivity(artifactId)
    this.host.batchUpdated?.(artifactId, batch)
    return batch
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
   * Called when `sessionId`'s turn ends (normally or cancelled). Settles every `running` batch of
   * that session (returning unreached items to draft), then promotes the next `queued` batch if
   * the session still has queued messages waiting for its next turn (or stops orphaned queued ones).
   */
  async onTurnEnded(sessionId: string): Promise<void> {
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

    const running = activeForSession.filter((b) => b.status === 'running')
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
      if (settled) {
        this.host.commented(batch.artifactId)
        this.host.sendActivity(batch.artifactId)
        this.host.batchUpdated?.(batch.artifactId, settled.batch)
      }
    }

    if (queued.length === 0) return

    const hasMore =
      (this.host.hasQueuedMessages?.(sessionId) ?? false) ||
      (this.host.isSessionRunning?.(sessionId) ?? false)
    if (hasMore) {
      // Promote only the earliest queued batch for the next turn; remaining stay queued.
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
      // Session is completely idle with no queued turns left: safely return orphaned queued batches.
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
        if (settled) {
          this.host.commented(batch.artifactId)
          this.host.sendActivity(batch.artifactId)
          this.host.batchUpdated?.(batch.artifactId, settled.batch)
        }
      }
    }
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
