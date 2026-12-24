// Top progress and post-batch review notices rendered in the viewer's Notice bar.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { CommentThread } from '@shared/artifact-comments'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { Notice } from './viewer-notice'
import type { ArtifactAgentWork, ReviewCommentBatch, RunningCommentBatch } from './use-agent-work'
import './comment-notices.css'

/** Renders the running-batch or review-batch top notice when applicable, else null. */
export function CommentBatchNotice(input: {
  artifactId: string
  agentWork: ArtifactAgentWork
  followingSessionId: string | null
  canFollowSession: (sessionId: string) => boolean
  onToggleFollow: (sessionId: string) => void
  onRevealThread: (thread: CommentThread) => void
  onStartWalk: () => void
  onAllLooksGood: (threads: readonly CommentThread[]) => void
}): ReactNode {
  if (input.agentWork.runningBatch) {
    const running = input.agentWork.runningBatch
    return (
      <RunningBatchNotice
        artifactId={input.artifactId}
        running={running}
        following={input.followingSessionId === running.sessionId}
        onFollow={
          input.canFollowSession(running.sessionId)
            ? () => input.onToggleFollow(running.sessionId)
            : null
        }
        onRevealThread={input.onRevealThread}
      />
    )
  }
  if (input.agentWork.reviewBatch) {
    return (
      <ReviewBatchNotice
        artifactId={input.artifactId}
        review={input.agentWork.reviewBatch}
        onStartWalk={input.onStartWalk}
        onAllLooksGood={input.onAllLooksGood}
      />
    )
  }
  return null
}

function firstUserBody(thread: CommentThread): string {
  for (let i = thread.comments.length - 1; i >= 0; i--) {
    const c = thread.comments[i]!
    if (c.author.session === null) return c.body
  }
  return thread.comments[0]?.body ?? ''
}

/**
 * Top notice while an agent is working through a comment batch: shows count (`2 of 6`), active
 * comment text ONLY when strictly known (never guessing), Follow, and Stop.
 */
export function RunningBatchNotice({
  artifactId,
  running,
  following,
  onFollow,
  onRevealThread,
}: {
  artifactId: string
  running: RunningCommentBatch
  following: boolean
  onFollow: (() => void) | null
  onRevealThread: (thread: CommentThread) => void
}) {
  const { t } = useTranslation('artifacts')
  const [stopping, setStopping] = useState(false)
  const agent = running.agentName ?? t('comments.agent')
  const step = Math.min(running.done + 1, Math.max(1, running.total))
  // Only show specific thread wording when strictly inferred; otherwise show count only.
  const lead = running.activeThread
    ? t('comments.batchWorkingOn', { agent, current: step, total: running.total })
    : running.done > 0
      ? t('comments.batchWorkingProgress', { agent, done: running.done, total: running.total })
      : t('comments.batchWorkingCount', { agent, count: running.total })

  const activeSnippet = running.activeThread ? firstUserBody(running.activeThread) : null
  const rest = (
    <>
      {activeSnippet && (
        <>
          <span>{'\u00A0· '}</span>
          <button
            type="button"
            className="k-cnotice__jump"
            onClick={() => running.activeThread && onRevealThread(running.activeThread)}
          >
            {activeSnippet}
          </button>
        </>
      )}
      {running.queuedCount > 0 && (
        <span>{`\u00A0· ${t('comments.batchQueuedMore', { count: running.queuedCount })}`}</span>
      )}
    </>
  )

  const stop = () => {
    if (stopping) return
    setStopping(true)
    host('artifacts.stopCommentBatch', { id: artifactId, batchId: running.batch.id })
      .then(
        (stopped) => {
          const returned = stopped.items.filter((i) => i.outcome === 'returned').length
          toast(
            returned > 0
              ? t('comments.batchStoppedReturned', { count: returned })
              : t('comments.batchStopped'),
            undefined,
            { tone: 'info' },
          )
        },
        (reason: unknown) =>
          toast(t('comments.failed', { error: errorMessage(reason) }), undefined, {
            tone: 'warning',
          }),
      )
      .finally(() => setStopping(false))
  }

  return (
    <Notice
      lead={lead}
      rest={rest}
      keepRest={running.queuedCount > 0 && !activeSnippet}
      mark={
        <span aria-hidden className="k-cnotice__spin">
          {running.agentId ? (
            <AgentMark agent={running.agentId} size={14} hostId={running.hostId} mono dot={null} />
          ) : (
            <span className="k-vs-pulse" data-tone="writing" />
          )}
        </span>
      }
      actions={[
        ...(onFollow
          ? [
              {
                label: following ? t('comments.followingBatch') : t('viewer.follow.follow'),
                quiet: true,
                run: onFollow,
              },
            ]
          : []),
        {
          label: t('viewer.follow.stop'),
          busy: stopping,
          run: stop,
        },
      ]}
    />
  )
}

/**
 * Top notice once a comment batch finishes: summarizes how many comments changed and how many wait
 * for an answer, with One by one, Looks good (resolve all changed), and dismiss.
 */
export function ReviewBatchNotice({
  artifactId,
  review,
  onStartWalk,
  onAllLooksGood,
}: {
  artifactId: string
  review: ReviewCommentBatch
  onStartWalk: () => void
  onAllLooksGood: (threads: readonly CommentThread[]) => void
}) {
  const { t } = useTranslation('artifacts')
  const parts: string[] = []
  if (review.changedThreads.length > 0) {
    parts.push(t('comments.reviewChangedCount', { count: review.changedThreads.length }))
  }
  if (review.asksThreads.length > 0) {
    parts.push(t('comments.reviewAsksCount', { count: review.asksThreads.length }))
  }
  const lead =
    review.version !== null
      ? t('comments.reviewVersionDone', { version: review.version })
      : t('comments.reviewDone')

  const dismiss = () => {
    void host('artifacts.dismissCommentBatch', {
      id: artifactId,
      batchId: review.batch.id,
    }).catch(() => {})
  }

  return (
    <Notice
      lead={lead}
      rest={
        parts.length > 0 ? <span>{`\u00A0· ${parts.join(t('comments.reviewSep'))}`}</span> : null
      }
      keepRest
      actions={[
        {
          label: t('comments.oneByOne'),
          run: onStartWalk,
        },
        ...(review.changedThreads.length > 0
          ? [
              {
                label: t('comments.allLooksGood'),
                quiet: true,
                run: () => onAllLooksGood(review.changedThreads),
              },
            ]
          : []),
      ]}
      onClose={dismiss}
    />
  )
}
