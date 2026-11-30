import { useState, type KeyboardEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Comment01Icon,
  SentIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { NEW_SESSION, sendToSession } from '@renderer/features/artifacts/send-targets'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { errorMessage } from '@renderer/lib/host'
import {
  clearFileReviews,
  editFileReview,
  hoverFileReview,
  removeFileReview,
  useFileReviews,
  type FileReviewItem,
} from '@renderer/stores/file-reviews'
import { openFile } from '@renderer/stores/files'
import { addComment } from '@renderer/stores/reply-comments'
import { panelSession } from '@renderer/stores/view'
import { formatFileReviewsPrompt, lineRef } from './file-quote'
import { quoteInComposer } from './mention-lines'
import { nameOf } from './paths'

interface FileReviewDockProps {
  panel: string
  projectPath: string
}

/**
 * Bottom review confirmation dock inside the Files workspace: accumulates inline comments across
 * files and lets the user either move them into the session composer or confirm & send directly.
 */
export function FileReviewDock({ panel, projectPath }: FileReviewDockProps) {
  const { t } = useTranslation(['files', 'common'])
  const reviews = useFileReviews(panel)
  const sessionId = panelSession(panel)
  const [expanded, setExpanded] = useState(false)
  const [sending, setSending] = useState(false)

  if (reviews.length === 0) return null

  const fileCount = new Set(reviews.map((item) => item.path)).size

  const putInComposer = () => {
    if (sessionId) {
      for (const item of reviews) {
        addComment(sessionId, {
          id: item.id,
          entryId: `file:${item.path}`,
          passage: lineRef(item.path, [item.startLine, item.endLine]),
          start: item.startLine,
          end: item.endLine,
          comment: item.comment,
          file: {
            projectPath: item.projectPath,
            path: item.path,
            startLine: item.startLine,
            endLine: item.endLine,
            text: item.text,
          },
        })
      }
      clearFileReviews(panel)
      toast(t('files:review.movedToComposer', { count: reviews.length }))
      return
    }
    const prompt = formatFileReviewsPrompt(reviews)
    void sendToSession(projectPath, NEW_SESSION, prompt).then(() => {
      clearFileReviews(panel)
      toast(t('files:review.movedToComposer', { count: reviews.length }))
    })
  }

  const confirmAndSend = async () => {
    if (sending) return
    setSending(true)
    try {
      const prompt = formatFileReviewsPrompt(reviews)
      const target = sessionId ?? NEW_SESSION
      const how = await sendToSession(projectPath, target, prompt)
      clearFileReviews(panel)
      toast(
        how === 'sent'
          ? t('files:review.sent', { count: reviews.length })
          : t('files:review.movedToComposer', { count: reviews.length }),
      )
    } catch (error: unknown) {
      const missed = sessionId ? quoteInComposer(sessionId, formatFileReviewsPrompt(reviews)) : null
      if (missed === null && sessionId) {
        clearFileReviews(panel)
        toast(t('files:review.movedToComposer', { count: reviews.length }))
      } else {
        toast(errorMessage(error))
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="kp-review-dock" aria-label={t('files:review.dockLabel')}>
      {expanded && (
        <ol className="kp-review-dock__list" onPointerLeave={() => hoverFileReview(null)}>
          {reviews.map((item, index) => (
            <ReviewDockRow
              key={item.id}
              panel={panel}
              item={item}
              number={index + 1}
              onJump={() => openFile(item.projectPath, item.path, item.startLine)}
            />
          ))}
        </ol>
      )}
      <div className="kp-review-dock__bar">
        <button
          type="button"
          className="kp-review-dock__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <PaneIcon icon={Comment01Icon} size={14} />
          <span className="kp-review-dock__summary">
            {t('files:review.summary', { count: reviews.length, files: fileCount })}
          </span>
          <PaneIcon icon={expanded ? ArrowDown01Icon : ArrowUp01Icon} size={14} />
        </button>
        <div className="kp-review-dock__acts">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => clearFileReviews(panel)}
            disabled={sending}
          >
            {t('files:review.clear')}
          </Button>
          <Button variant="secondary" size="sm" onClick={putInComposer} disabled={sending}>
            {t('files:review.toComposer')}
          </Button>
          <Button
            size="sm"
            loading={sending}
            icon={<PaneIcon icon={SentIcon} size={14} />}
            onClick={() => void confirmAndSend()}
          >
            {t('files:review.confirmSend', { count: reviews.length })}
          </Button>
        </div>
      </div>
    </section>
  )
}

function ReviewDockRow({
  panel,
  item,
  number,
  onJump,
}: {
  panel: string
  item: FileReviewItem
  number: number
  onJump: () => void
}) {
  const { t } = useTranslation('files')
  const [editing, setEditing] = useState<string | null>(null)
  const refLabel = lineRef(nameOf(item.path), [item.startLine, item.endLine])

  const commit = () => {
    const trimmed = editing?.trim()
    if (trimmed && trimmed !== item.comment) editFileReview(panel, item.id, trimmed)
    setEditing(null)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setEditing(null)
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    commit()
  }

  return (
    <li className="kp-review-dock__row" onPointerEnter={() => hoverFileReview(item.id)}>
      <span className="ks-reply-num" aria-hidden>
        {number}
      </span>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          className="kp-review-dock__ref"
          title={lineRef(item.path, [item.startLine, item.endLine])}
          onClick={onJump}
        >
          {refLabel}
        </button>
        {editing === null ? (
          <button
            type="button"
            className="kp-review-dock__text"
            onClick={() => setEditing(item.comment)}
          >
            {item.comment}
          </button>
        ) : (
          <textarea
            autoFocus
            rows={1}
            value={editing}
            aria-label={t('review.editLabel', { number })}
            onChange={(event) => setEditing(event.target.value)}
            onKeyDown={onKeyDown}
            onBlur={commit}
            className="kp-review-dock__edit"
          />
        )}
      </div>
      <button
        type="button"
        aria-label={t('review.removeLabel', { number })}
        className="kp-review-dock__remove"
        onClick={() => removeFileReview(panel, item.id)}
      >
        <PaneIcon icon={Cancel01Icon} size={13} />
      </button>
    </li>
  )
}
