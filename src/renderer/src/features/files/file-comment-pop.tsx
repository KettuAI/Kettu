import { useLayoutEffect, useRef, useState } from 'react'
import { Comment01Icon } from '@hugeicons/core-free-icons'
import { motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { QUOTE_LIMIT } from '@renderer/features/session/entries/quote-block'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import {
  clearReviewDraft,
  getReviewDraft,
  reviewDraftKey,
  setReviewDraft,
} from '@renderer/stores/file-reviews'
import { lineRef } from './file-quote'
import { nameOf } from './paths'

export interface AnchorBox {
  left: number
  top: number
  right: number
  bottom: number
}

const POP_W = 340
const GAP = 8
const EDGE = 10

interface FileCommentPopProps {
  panel: string
  /** Optional primary project path owning `panel`, used to remap drafts on rename/delete. */
  projectPath?: string
  /** Optional unique draft cache key (e.g. multi-root tab id); defaults to `path`. */
  draftPath?: string
  path: string
  range: [number, number]
  text: string
  at: AnchorBox
  onCancel: () => void
  toComposer?: boolean
  onSubmit: (comment: string) => void | false
}

/**
 * Floating inline review composer anchored beside the gutter-selected lines. Clicking anywhere
 * outside it dismisses without losing the unfinished draft text for that line range.
 */
export function FileCommentPop({
  panel,
  projectPath,
  draftPath,
  path,
  range,
  text,
  at,
  onCancel,
  toComposer = false,
  onSubmit,
}: FileCommentPopProps) {
  const { t } = useTranslation(['files', 'artifacts'])
  const [startLine, endLine] = range
  const draftKeyPath = draftPath ?? path
  const draftKey = reviewDraftKey(panel, draftKeyPath, startLine, endLine)
  const [body, setBody] = useState(() => getReviewDraft(panel, draftKeyPath, startLine, endLine))
  const [loadedDraftKey, setLoadedDraftKey] = useState(draftKey)
  if (loadedDraftKey !== draftKey) {
    setLoadedDraftKey(draftKey)
    setBody(getReviewDraft(panel, draftKeyPath, startLine, endLine))
  }
  const popRef = useRef<HTMLDivElement>(null)
  const reduce = useReducedMotionConfig()

  const isSummary = text.length > QUOTE_LIMIT
  const label = lineRef(nameOf(path), range)
  const placeholder = toComposer ? t('files:note.placeholder') : t('files:review.placeholder')

  useLayoutEffect(() => {
    const el = popRef.current
    const area = el?.offsetParent?.getBoundingClientRect()
    if (!el || !area) return
    const width = Math.min(POP_W, Math.max(220, area.width - EDGE * 2))
    el.style.setProperty('width', `${Math.round(width)}px`)
    const height = el.offsetHeight || 156
    const relTop = at.top - area.top
    const relBottom = at.bottom - area.top
    const relLeft = at.left - area.left
    const left = Math.min(Math.max(EDGE, relLeft + 12), Math.max(EDGE, area.width - width - EDGE))
    let top = relBottom + GAP
    if (top + height > area.height - EDGE) {
      top = relTop - height - GAP
    }
    top = Math.max(EDGE, Math.min(top, Math.max(EDGE, area.height - height - EDGE)))
    el.style.setProperty('left', `${Math.round(left)}px`)
    el.style.setProperty('top', `${Math.round(top)}px`)
    el.setAttribute('data-placed', '')
  }, [at.left, at.top, at.right, at.bottom])

  const updateBody = (next: string) => {
    setBody(next)
    setReviewDraft(panel, draftKeyPath, startLine, endLine, next, projectPath)
  }

  const submit = () => {
    const trimmed = body.trim()
    if (!trimmed && !toComposer) return
    if (onSubmit(trimmed) !== false) clearReviewDraft(panel, draftKeyPath, startLine, endLine)
  }

  const cancel = () => {
    clearReviewDraft(panel, draftKeyPath, startLine, endLine)
    onCancel()
  }

  return (
    <motion.div
      ref={popRef}
      role="dialog"
      data-file-comment-pop=""
      aria-label={
        toComposer ? t('files:note.title') : t('files:review.addTitle', { target: label })
      }
      className="kp-review-pop"
      initial={reduce ? false : { y: 6, opacity: 0 }}
      animate={{ y: 0, opacity: 1, transition: { duration: reduce ? 0 : 0.16 } }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }}
    >
      <div className="kp-review-pop__head">
        <span className="kp-review-pop__on">
          <Icon icon={Comment01Icon} size={14} />
          <span title={lineRef(path, range)}>{label}</span>
        </span>
        <span className="kp-review-pop__mode" data-summary={isSummary || undefined}>
          {isSummary
            ? t('files:review.summaryBadge', { chars: text.length })
            : t('files:review.codeBadge', { chars: text.length })}
        </span>
      </div>
      <textarea
        autoFocus
        value={body}
        rows={2}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => updateBody(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            isMod(event.nativeEvent) &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault()
            submit()
          }
        }}
        className="kp-review-pop__field"
      />
      <div className="kp-review-pop__foot">
        <Button variant="ghost" size="sm" onClick={cancel}>
          {t('artifacts:comments.cancel')}
        </Button>
        <Button size="sm" disabled={!toComposer && !body.trim()} onClick={submit}>
          {toComposer
            ? body.trim()
              ? t('files:review.toComposer')
              : t('files:preview.quoteShort')
            : t('files:review.addButton')}
          <kbd className="kp-review-pop__kbd">{formatShortcut('Mod+Enter')}</kbd>
        </Button>
      </div>
    </motion.div>
  )
}
