// Sending comment threads to a session with snapshotted reply scope and retry deduplication.

import {
  CommentSendError,
  createCommentSendCoordinator,
  type CommentSendArtifact,
  type CommentSendOperation,
} from '@shared/artifact-comment-send'
import type { CommentThread } from '@shared/artifact-comments'
import { host } from '@renderer/lib/host'
import { commentsPrompt } from './anchors'
import { sendToSession } from './send-targets'

export type CommentsArtifact = CommentSendArtifact
export { CommentSendError, type CommentSendOperation }

const coordinator = createCommentSendCoordinator({
  sendToSession: (project, target, text, requestId) =>
    sendToSession(project, target, text, [], { requestId }),
  markSent: (params) => host('artifacts.markSent', params),
  formatPrompt: commentsPrompt,
})

/**
 * Sends the threads to a session as one user message and marks only the snapshotted comments sent;
 * a new session gets the message drafted, and they stay unsent until it is sent from there.
 */
export function sendThreads(
  artifact: CommentsArtifact,
  threads: readonly CommentThread[],
  target: string,
): Promise<'sent' | 'drafted'> {
  return coordinator.send(artifact, threads, target)
}

/**
 * Retries a failed comment send operation without re-enqueueing when Phase 1 already succeeded,
 * and reusing the original `requestId` when Phase 1 failed on the same target session.
 */
export function retrySendOperation(
  operation: CommentSendOperation,
  options?: {
    nextTarget?: string
    artifact?: CommentsArtifact
    threads?: readonly CommentThread[]
  },
): Promise<'sent' | 'drafted'> {
  return coordinator.retry(operation, options)
}
