// Sending comment threads to a session with snapshotted reply scope, comment batch tracking, and
// retry deduplication.

import {
  CommentSendError,
  createCommentSendCoordinator,
  type CommentSendArtifact,
  type CommentSendOperation,
} from '@shared/artifact-comment-send'
import type { CommentThread } from '@shared/artifact-comments'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { host } from '@renderer/lib/host'
import { hasArtifactRecordNow } from './artifact-host'
import { anchorLabel, commentsPrompt } from './anchors'
import { threadNumbers } from './comment-threads'
import { NEW_SESSION, sendToSession } from './send-targets'

export type CommentsArtifact = CommentSendArtifact
export { CommentSendError, type CommentSendOperation }

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function newBatchId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let time = Date.now()
  const head: string[] = []
  for (let i = 0; i < 10; i++) {
    head.push(CROCKFORD[time % 32]!)
    time = Math.floor(time / 32)
  }
  let out = head.reverse().join('')
  for (let i = 0; i < 16; i++) out += CROCKFORD[bytes[i]! & 31]!
  return `bat_${out}`
}

function lastUserBody(thread: CommentThread): string {
  for (let i = thread.comments.length - 1; i >= 0; i--) {
    const c = thread.comments[i]!
    if (c.author.session === null) return c.body
  }
  return thread.comments[0]?.body ?? ''
}

function buildBatchMessage(
  artifact: CommentsArtifact,
  threads: readonly CommentThread[],
  batchId: string,
  note?: string,
  allThreads?: readonly CommentThread[],
): CommentBatchMessage {
  const numbers = threadNumbers(allThreads ?? threads)
  return {
    batchId,
    artifactId: artifact.id,
    title: artifact.title,
    ...(note?.trim() ? { note: note.trim() } : {}),
    items: threads.map((thread, idx) => ({
      threadId: thread.id,
      n: numbers.get(thread.id) ?? idx + 1,
      text: lastUserBody(thread),
      where: anchorLabel(thread.anchor),
    })),
  }
}

let activeAllThreads: readonly CommentThread[] | undefined

const coordinator = createCommentSendCoordinator({
  sendToSession: (project, target, text, requestId, commentBatch) =>
    sendToSession(project, target, text, [], { requestId, commentBatch }),
  markSent: (params) => host('artifacts.markSent', params),
  startBatch: (params) => host('artifacts.startCommentBatch', params),
  stopBatch: (params) => host('artifacts.stopCommentBatch', params),
  reconcileBatch: (params) => host('artifacts.reconcileCommentBatch', params),
  supportsBatches: (artifactId, target) =>
    target !== NEW_SESSION && hasArtifactRecordNow(artifactId, 'commentBatches'),
  createBatchId: newBatchId,
  formatBatchMessage: (artifact, threads, batchId, note) =>
    buildBatchMessage(artifact, threads, batchId, note, activeAllThreads),
  formatPrompt: commentsPrompt,
})

/**
 * Sends the threads to a session as one user message (optionally with an overall note) and records
 * a comment batch on hosts that support it (or marks only the snapshotted comments sent on older
 * hosts). A new session gets the message drafted, and threads stay unsent until sent from there.
 */
export function sendThreads(
  artifact: CommentsArtifact,
  threads: readonly CommentThread[],
  target: string,
  note?: string,
  allThreads?: readonly CommentThread[],
): Promise<'sent' | 'drafted'> {
  activeAllThreads = allThreads
  try {
    return coordinator.send(artifact, threads, target, note)
  } finally {
    activeAllThreads = undefined
  }
}

/**
 * Retries a failed comment send operation without re-enqueueing when Phase 1 already succeeded,
 * and reusing the original `requestId` / `batchId` when Phase 1 failed on the same target session.
 */
export function retrySendOperation(
  operation: CommentSendOperation,
  options?: {
    nextTarget?: string
    artifact?: CommentsArtifact
    threads?: readonly CommentThread[]
    note?: string
    allThreads?: readonly CommentThread[]
  },
): Promise<'sent' | 'drafted'> {
  activeAllThreads = options?.allThreads
  try {
    return coordinator.retry(operation, options)
  } finally {
    activeAllThreads = undefined
  }
}
