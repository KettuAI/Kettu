// Collapsible user message card for an artifact comment batch sent to a session: shows the user's
// optional overall note above a compact "N comments · Artifact title" disclosure whose expanded
// numbered list jumps straight to each comment's spot in the artifact.

import { useState } from 'react'
import { ArrowDown01Icon, Comment01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { requestArtifactThreadFocus } from '@renderer/features/artifacts/comment-stash'
import { resolveSessionSidePanel } from '@renderer/features/shell/session-side-panel'
import { openArtifact, openArtifactTab } from '@renderer/stores/view'
import './comment-batch-card.css'

export function CommentBatchCard({
  sessionId,
  batch,
}: {
  sessionId: string
  batch: CommentBatchMessage
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)

  const jumpTo = (threadId: string) => {
    requestArtifactThreadFocus(batch.artifactId, threadId)
    const panel = resolveSessionSidePanel(sessionId)
    if (panel) {
      openArtifactTab(panel, batch.artifactId)
    } else {
      openArtifact(batch.artifactId)
    }
    emitAppEvent({
      kind: 'focus-artifact-thread',
      artifactId: batch.artifactId,
      threadId,
    })
  }

  return (
    <div className="ks-cbatch" data-kettu-slot="comment-batch-card">
      {batch.note && <p className="ks-cbatch__note">{batch.note}</p>}
      <button
        type="button"
        className="ks-cbatch__head"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        <Icon icon={Comment01Icon} size={15} stroke={1.9} />
        <span className="ks-cbatch__count">
          {t('commentBatch.count', { count: batch.items.length })}
        </span>
        {batch.title && (
          <>
            <span aria-hidden className="ks-cbatch__dot">
              ·
            </span>
            <small className="ks-cbatch__title">{batch.title}</small>
          </>
        )}
        <span aria-hidden className="ks-cbatch__car">
          <Icon icon={ArrowDown01Icon} size={13} stroke={2.1} />
        </span>
      </button>
      {open && (
        <ol className="ks-cbatch__list">
          {batch.items.map((item) => (
            <li key={item.threadId} value={item.n}>
              <button
                type="button"
                className="ks-cbatch__item"
                onClick={() => jumpTo(item.threadId)}
              >
                <span className="ks-cbatch__text">{item.text}</span>
                {item.where && <small className="ks-cbatch__where">{item.where}</small>}
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
