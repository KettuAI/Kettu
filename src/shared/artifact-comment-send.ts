// Two-phase coordinator for sending artifact comment threads to a session.
// Snapshots the exact prompt text and unsent comment indices at click time, tracks already-enqueued
// operations across writeback failures so retries reconcile status without enqueueing duplicates,
// and supports both comment-batch hosts (creating the batch before queueing with rollback on
// definite send failure) and legacy hosts (`artifacts.markSent`).

import { mayHaveArrived } from './pending-send'
import { randomId } from './random-id'
import { snapshotSentComments, type CommentThread, type SentThreadScope } from './artifact-comments'
import type { CommentBatchMessage } from './artifact-comments'

export interface CommentSendArtifact {
  id: string
  title: string
  version: number
  project: string
}

export interface CommentSendOperation {
  readonly opId: string
  /** Optional batch id when targeting a host that supports comment batches (`bat_<ulid>`). */
  readonly batchId: string | null
  readonly artifactId: string
  readonly project: string
  readonly target: string
  readonly note: string | null
  readonly text: string
  readonly commentBatch: CommentBatchMessage | null
  readonly threadIds: readonly string[]
  readonly sentComments: readonly SentThreadScope[] | undefined
  readonly signature: string
  /** Whether `startBatch` already succeeded for this operation. */
  batchStarted: boolean
  /** Phase 1 outcome once `sendToSession` succeeded; retries skip Phase 1 while this is `'sent'`. */
  enqueued: 'sent' | 'drafted' | null
}

export interface CommentSendTransport {
  sendToSession: (
    project: string,
    target: string,
    text: string,
    requestId: string,
    commentBatch?: CommentBatchMessage,
  ) => Promise<'sent' | 'drafted'>
  markSent: (params: {
    id: string
    threadIds: string[]
    sessionId: string
    sentComments?: SentThreadScope[]
  }) => Promise<void>
  /** When provided and `supportsBatches(artifactId, target)` is true, starts a batch before queueing. */
  startBatch?: (params: {
    id: string
    threadIds: string[]
    sessionId: string
    sentComments?: SentThreadScope[]
    note?: string | null
    batchId?: string
    requestId?: string
  }) => Promise<{ id: string }>
  /** Rolls back a started batch when `sendToSession` fails definitely (`!mayHaveArrived`). */
  stopBatch?: (params: { id: string; batchId: string }) => Promise<unknown>
  /** Reconciles a started batch after an ambiguous `mayHaveArrived` send failure. */
  reconcileBatch?: (params: {
    id: string
    batchId: string
    requestId?: string
  }) => Promise<{ status: string } | null>
  /** Returns whether this `(artifactId, target)` should use comment batches rather than legacy markSent. */
  supportsBatches?: (artifactId: string, target: string) => boolean
  /** Builds structured batch metadata carried alongside the unchanged prompt text. */
  formatBatchMessage?: (
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    batchId: string,
    note?: string,
  ) => CommentBatchMessage
  formatPrompt: (
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    note?: string,
  ) => string
  createOpId?: () => string
  createBatchId?: () => string
}

export type CommentSendPhase = 'enqueue' | 'markSent'

export class CommentSendError extends Error {
  readonly operation: CommentSendOperation
  readonly phase: CommentSendPhase
  override readonly cause: unknown
  readonly code?: string

  constructor(operation: CommentSendOperation, phase: CommentSendPhase, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'CommentSendError'
    this.operation = operation
    this.phase = phase
    this.cause = cause
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      typeof (cause as { code?: unknown }).code === 'string'
    ) {
      this.code = (cause as { code: string }).code
    }
  }
}

export interface CommentSendCoordinator {
  createOperation(
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    target: string,
    note?: string,
  ): CommentSendOperation
  execute(operation: CommentSendOperation): Promise<'sent' | 'drafted'>
  send(
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    target: string,
    note?: string,
  ): Promise<'sent' | 'drafted'>
  retry(
    operation: CommentSendOperation,
    options?: {
      nextTarget?: string
      artifact?: CommentSendArtifact
      threads?: readonly CommentThread[]
      note?: string
    },
  ): Promise<'sent' | 'drafted'>
  pendingSyncCount(): number
}

const MAX_PENDING_SYNC = 64

function dedupeThreads(threads: readonly CommentThread[]): CommentThread[] {
  const seen = new Set<string>()
  const unique: CommentThread[] = []
  for (const thread of threads) {
    if (seen.has(thread.id)) continue
    seen.add(thread.id)
    unique.push(thread)
  }
  return unique
}

function sendSignature(
  threadIds: readonly string[],
  sentComments: readonly SentThreadScope[] | undefined,
  note: string | null,
): string {
  const base =
    sentComments === undefined
      ? `legacy:${threadIds.join(',')}`
      : sentComments
          .map(
            (scope) =>
              `${scope.threadId}:${scope.comments
                .map((ref) => `${ref.n}@${ref.createdAt ?? ''}`)
                .join(',')}`,
          )
          .join('|')
  return note ? `${base}#${note}` : base
}

function syncKey(artifactId: string, target: string, signature: string): string {
  return `${artifactId}\0${target}\0${signature}`
}

function cloneSentComments(
  sentComments: readonly SentThreadScope[] | undefined,
): SentThreadScope[] | undefined {
  if (sentComments === undefined) return undefined
  return sentComments.map((scope) => ({
    threadId: scope.threadId,
    comments: scope.comments.map((ref) => ({
      n: ref.n,
      ...(ref.createdAt !== undefined ? { createdAt: ref.createdAt } : {}),
    })),
  }))
}

export function createCommentSendCoordinator(
  transport: CommentSendTransport,
): CommentSendCoordinator {
  const pendingMarkSent = new Map<string, CommentSendOperation>()
  const nextOpId = transport.createOpId ?? randomId

  function rememberPendingSync(op: CommentSendOperation): void {
    const key = syncKey(op.artifactId, op.target, op.signature)
    pendingMarkSent.delete(key)
    pendingMarkSent.set(key, op)
    while (pendingMarkSent.size > MAX_PENDING_SYNC) {
      const oldest = pendingMarkSent.keys().next().value
      if (oldest === undefined) break
      pendingMarkSent.delete(oldest)
    }
  }

  function clearPendingSync(op: CommentSendOperation): void {
    const key = syncKey(op.artifactId, op.target, op.signature)
    if (pendingMarkSent.get(key) === op) pendingMarkSent.delete(key)
  }

  function createOperation(
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    target: string,
    note?: string,
  ): CommentSendOperation {
    const unique = dedupeThreads(threads)
    const threadIds = unique.map((thread) => thread.id)
    const sentComments = snapshotSentComments(unique)
    const cleanNote = note?.trim() ? note.trim() : null
    const signature = sendSignature(threadIds, sentComments, cleanNote)
    const existing = pendingMarkSent.get(syncKey(artifact.id, target, signature))
    if (existing) return existing
    const usesBatch =
      !!transport.startBatch && (transport.supportsBatches?.(artifact.id, target) ?? false)
    const batchId = usesBatch ? (transport.createBatchId?.() ?? null) : null
    const commentBatch =
      usesBatch && batchId && transport.formatBatchMessage
        ? transport.formatBatchMessage(artifact, unique, batchId, cleanNote ?? undefined)
        : null
    return {
      opId: nextOpId(),
      batchId,
      artifactId: artifact.id,
      project: artifact.project,
      target,
      note: cleanNote,
      text: transport.formatPrompt(artifact, unique, cleanNote ?? undefined),
      commentBatch,
      threadIds,
      sentComments,
      signature,
      batchStarted: false,
      enqueued: null,
    }
  }

  async function execute(operation: CommentSendOperation): Promise<'sent' | 'drafted'> {
    const usesBatch =
      !!transport.startBatch &&
      (transport.supportsBatches?.(operation.artifactId, operation.target) ?? false)

    if (usesBatch && transport.startBatch) {
      let startedBatchId: string | null = operation.batchId
      if (!operation.batchStarted) {
        const scoped = cloneSentComments(operation.sentComments)
        try {
          const started = await transport.startBatch({
            id: operation.artifactId,
            threadIds: [...operation.threadIds],
            sessionId: operation.target,
            ...(scoped !== undefined ? { sentComments: scoped } : {}),
            ...(operation.note !== null ? { note: operation.note } : {}),
            ...(operation.batchId !== null ? { batchId: operation.batchId } : {}),
            requestId: operation.opId,
          })
          startedBatchId = started.id
          operation.batchStarted = true
        } catch (reason) {
          throw new CommentSendError(operation, 'markSent', reason)
        }
      }
      if (operation.enqueued === null) {
        const meta =
          operation.commentBatch && startedBatchId
            ? { ...operation.commentBatch, batchId: startedBatchId }
            : (operation.commentBatch ?? undefined)
        try {
          operation.enqueued = await transport.sendToSession(
            operation.project,
            operation.target,
            operation.text,
            operation.opId,
            meta,
          )
        } catch (reason) {
          if (mayHaveArrived(reason)) {
            if (startedBatchId && transport.reconcileBatch) {
              const reconciled = await transport
                .reconcileBatch({
                  id: operation.artifactId,
                  batchId: startedBatchId,
                  requestId: operation.opId,
                })
                .catch(() => null)
              if (reconciled?.status === 'stopped') {
                operation.batchStarted = false
              } else {
                rememberPendingSync(operation)
              }
            } else {
              rememberPendingSync(operation)
            }
          } else if (startedBatchId && transport.stopBatch) {
            await transport
              .stopBatch({ id: operation.artifactId, batchId: startedBatchId })
              .catch(() => {})
            operation.batchStarted = false
          }
          throw new CommentSendError(operation, 'enqueue', reason)
        }
      }
      clearPendingSync(operation)
      return operation.enqueued
    }

    if (operation.enqueued === null) {
      try {
        operation.enqueued = await transport.sendToSession(
          operation.project,
          operation.target,
          operation.text,
          operation.opId,
        )
      } catch (reason) {
        // Sent anew rather than retried, it must still carry the same id.
        if (mayHaveArrived(reason)) rememberPendingSync(operation)
        throw new CommentSendError(operation, 'enqueue', reason)
      }
    }
    if (operation.enqueued === 'sent') {
      rememberPendingSync(operation)
      const scoped = cloneSentComments(operation.sentComments)
      try {
        await transport.markSent({
          id: operation.artifactId,
          threadIds: [...operation.threadIds],
          sessionId: operation.target,
          ...(scoped !== undefined ? { sentComments: scoped } : {}),
        })
      } catch (reason) {
        throw new CommentSendError(operation, 'markSent', reason)
      }
      clearPendingSync(operation)
    }
    return operation.enqueued
  }

  function send(
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    target: string,
    note?: string,
  ): Promise<'sent' | 'drafted'> {
    const op = createOperation(artifact, threads, target, note)
    return execute(op)
  }

  function retry(
    operation: CommentSendOperation,
    options?: {
      nextTarget?: string
      artifact?: CommentSendArtifact
      threads?: readonly CommentThread[]
      note?: string
    },
  ): Promise<'sent' | 'drafted'> {
    // Once Phase 1 already enqueued into `operation.target`, retry only reconciles `markSent`.
    if (operation.enqueued === 'sent') {
      return execute(operation)
    }
    // If Phase 1 failed and the user switched targets before retrying, start a fresh op on the new target.
    if (options?.nextTarget && options.nextTarget !== operation.target) {
      if (options.artifact && options.threads && options.threads.length > 0) {
        return send(
          options.artifact,
          options.threads,
          options.nextTarget,
          options.note ?? operation.note ?? undefined,
        )
      }
      const nextUsesBatch =
        !!transport.startBatch &&
        (transport.supportsBatches?.(operation.artifactId, options.nextTarget) ?? false)
      const nextBatchId = nextUsesBatch ? (transport.createBatchId?.() ?? null) : null
      const nextOp: CommentSendOperation = {
        opId: nextOpId(),
        batchId: nextBatchId,
        artifactId: operation.artifactId,
        project: operation.project,
        target: options.nextTarget,
        note: operation.note,
        text: operation.text,
        commentBatch:
          nextBatchId && operation.commentBatch
            ? { ...operation.commentBatch, batchId: nextBatchId }
            : null,
        threadIds: [...operation.threadIds],
        sentComments: cloneSentComments(operation.sentComments),
        signature: operation.signature,
        batchStarted: false,
        enqueued: null,
      }
      return execute(nextOp)
    }
    // Phase 1 failed on the same target: reuse `operation.opId`, `text`, and `sentComments` so the
    // host can deduplicate if the earlier queue request actually succeeded before timing out.
    return execute(operation)
  }

  return {
    createOperation,
    execute,
    send,
    retry,
    pendingSyncCount: () => pendingMarkSent.size,
  }
}
