// Two-phase coordinator for sending artifact comment threads to a session.
// Snapshots the exact prompt text and unsent comment indices at click time, tracks already-enqueued
// operations across `artifacts.markSent` writeback failures so retries reconcile status without
// enqueueing a duplicate message, and assigns a reusable operation id for transport-level dedupe.

import { mayHaveArrived } from './pending-send'
import { randomId } from './random-id'
import { snapshotSentComments, type CommentThread, type SentThreadScope } from './artifact-comments'

export interface CommentSendArtifact {
  id: string
  title: string
  version: number
  project: string
}

export interface CommentSendOperation {
  readonly opId: string
  readonly artifactId: string
  readonly project: string
  readonly target: string
  readonly text: string
  readonly threadIds: readonly string[]
  readonly sentComments: readonly SentThreadScope[] | undefined
  readonly signature: string
  /** Phase 1 outcome once `sendToSession` succeeded; retries skip Phase 1 while this is `'sent'`. */
  enqueued: 'sent' | 'drafted' | null
}

export interface CommentSendTransport {
  sendToSession: (
    project: string,
    target: string,
    text: string,
    requestId: string,
  ) => Promise<'sent' | 'drafted'>
  markSent: (params: {
    id: string
    threadIds: string[]
    sessionId: string
    sentComments?: SentThreadScope[]
  }) => Promise<void>
  formatPrompt: (artifact: CommentSendArtifact, threads: readonly CommentThread[]) => string
  createOpId?: () => string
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
  ): CommentSendOperation
  execute(operation: CommentSendOperation): Promise<'sent' | 'drafted'>
  send(
    artifact: CommentSendArtifact,
    threads: readonly CommentThread[],
    target: string,
  ): Promise<'sent' | 'drafted'>
  retry(
    operation: CommentSendOperation,
    options?: {
      nextTarget?: string
      artifact?: CommentSendArtifact
      threads?: readonly CommentThread[]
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
): string {
  if (sentComments === undefined) {
    return `legacy:${threadIds.join(',')}`
  }
  return sentComments
    .map(
      (scope) =>
        `${scope.threadId}:${scope.comments
          .map((ref) => `${ref.n}@${ref.createdAt ?? ''}`)
          .join(',')}`,
    )
    .join('|')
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
  ): CommentSendOperation {
    const unique = dedupeThreads(threads)
    const threadIds = unique.map((thread) => thread.id)
    const sentComments = snapshotSentComments(unique)
    const signature = sendSignature(threadIds, sentComments)
    const existing = pendingMarkSent.get(syncKey(artifact.id, target, signature))
    if (existing) return existing
    return {
      opId: nextOpId(),
      artifactId: artifact.id,
      project: artifact.project,
      target,
      text: transport.formatPrompt(artifact, unique),
      threadIds,
      sentComments,
      signature,
      enqueued: null,
    }
  }

  async function execute(operation: CommentSendOperation): Promise<'sent' | 'drafted'> {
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
  ): Promise<'sent' | 'drafted'> {
    const op = createOperation(artifact, threads, target)
    return execute(op)
  }

  function retry(
    operation: CommentSendOperation,
    options?: {
      nextTarget?: string
      artifact?: CommentSendArtifact
      threads?: readonly CommentThread[]
    },
  ): Promise<'sent' | 'drafted'> {
    // Once Phase 1 already enqueued into `operation.target`, retry only reconciles `markSent`.
    if (operation.enqueued === 'sent') {
      return execute(operation)
    }
    // If Phase 1 failed and the user switched targets before retrying, start a fresh op on the new target.
    if (options?.nextTarget && options.nextTarget !== operation.target) {
      if (options.artifact && options.threads && options.threads.length > 0) {
        return send(options.artifact, options.threads, options.nextTarget)
      }
      const nextOp: CommentSendOperation = {
        opId: nextOpId(),
        artifactId: operation.artifactId,
        project: operation.project,
        target: options.nextTarget,
        text: operation.text,
        threadIds: [...operation.threadIds],
        sentComments: cloneSentComments(operation.sentComments),
        signature: operation.signature,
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
