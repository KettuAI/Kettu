// Sending comment threads to a session with snapshotted reply scope, comment batch tracking, and
// retry deduplication.

import {
  CommentSendError,
  createCommentSendCoordinator,
  type CommentSendArtifact,
  type CommentSendOperation,
} from '@shared/artifact-comment-send'
import type { CommentThread } from '@shared/artifact-comments'
import { host } from '@renderer/lib/host'
import { hasArtifactRecordNow } from './artifact-host'
import { commentsPrompt } from './anchors'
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

const coordinator = createCommentSendCoordinator({
  sendToSession: (project, target, text, requestId) =>
    sendToSession(project, target, text, [], { requestId }),
  markSent: (params) => host('artifacts.markSent', params),
  startBatch: (params) => host('artifacts.startCommentBatch', params),
  stopBatch: (params) => host('artifacts.stopCommentBatch', params),
  supportsBatches: (artifactId, target) =>
    target !== NEW_SESSION && hasArtifactRecordNow(artifactId, 'commentBatches'),
  createBatchId: newBatchId,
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
): Promise<'sent' | 'drafted'> {
  return coordinator.send(artifact, threads, target, note)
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
  },
): Promise<'sent' | 'drafted'> {
  return coordinator.retry(operation, options)
}
