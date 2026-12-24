// What words selected in a file's reading view offer: the document's small bar with Comment and
// Ask, and the comment's card under them. A viewer gives it the passage and where it lies.

import '@renderer/features/artifacts/viewer-shell.css'
import '@renderer/features/artifacts/viewer-tools.css'
import '@renderer/features/artifacts/document-sheet.css'
import '@renderer/features/artifacts/page-sheet.css'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Comment01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { CommentDraft } from '@renderer/features/artifacts/comment-pop'
import { lineRef, type FilePassage } from './file-quote'
import { nameOf } from './paths'

/** The agent Ask names, with its mark. */
export interface PassageAgent {
  name: string
  mark: ReactNode
}

/** Where the selected words lie, relative to the box the actions are laid out in. */
export interface PassageAt {
  x: number
  y: number
  width: number
  height: number
  /** First-line selection box for anchoring the floating toolbar above multi-line selections. */
  bar?: { x: number; y: number; width: number }
  /** The words themselves, marked while their comment is written. */
  range: Range | null
}

const HIGHLIGHT = 'file-note'
/** The comment card's widest, as under a document's block. */
const CARD_WIDTH = 560
const EDGE = 12

export function PassageActions({
  path,
  passage,
  at,
  width,
  agent,
  canComment,
  queued,
  onComment,
  onAsk,
  onWriting,
  onClose,
}: {
  path: string
  passage: FilePassage
  at: PassageAt
  /** The width of the box the actions are laid out in. */
  width: number
  agent: PassageAgent | null
  canComment: boolean
  queued: boolean
  onComment: (passage: FilePassage, note: string) => Promise<void>
  onAsk: (passage: FilePassage) => void
  /** The comment card opened, which holds the passage until `onClose`. */
  onWriting: () => void
  onClose: () => void
}) {
  const { t } = useTranslation(['artifacts', 'files'])
  const [writing, setWriting] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  // What had the focus when the card took it.
  const opener = useRef<Element | null>(null)
  const [half, setHalf] = useState(0)
  useLayoutEffect(() => setHalf((bar.current?.offsetWidth ?? 0) / 2 + 8), [agent, canComment])

  // The words stay marked while the card holds the focus.
  useEffect(() => {
    if (!writing || !at.range || typeof CSS === 'undefined' || !('highlights' in CSS)) return
    CSS.highlights.set(HIGHLIGHT, new Highlight(at.range))
    return () => void CSS.highlights.delete(HIGHLIGHT)
  }, [writing, at.range])

  // As a comment on a reply does: the control that had the focus gets it back, and the composer
  // takes it from the page the words were selected in.
  const close = () => {
    const back = opener.current
    const focused = document.activeElement
    const page = !back?.isConnected || back.contains(card.current) || holds(back, at.range)
    if (!focused || focused === document.body || card.current?.contains(focused)) {
      if (page) emitAppEvent({ kind: 'focus-composer' })
      else if (back instanceof HTMLElement) back.focus()
    }
    onClose()
  }

  if (writing) {
    const cardWidth = Math.min(CARD_WIDTH, Math.max(0, width - 2 * EDGE))
    const left = Math.max(EDGE, Math.min(width - cardWidth - EDGE, at.x))
    return (
      <div
        ref={card}
        className="ads-pop"
        style={{ top: at.y + at.height + 10, left, width: cardWidth }}
        data-file-comment-pop=""
      >
        <CommentDraft
          anchor={{
            version: 0,
            path,
            page: null,
            offset: null,
            tag: passage.lines ? lineRef(nameOf(path), passage.lines) : nameOf(path),
            text: passage.text,
            missing: false,
          }}
          at={null}
          inline
          sends
          waiting={queued ? t('files:note.queuedHint') : null}
          onCancel={close}
          onSave={(body) => onComment(passage, body)}
          onSaved={() => {
            window.getSelection()?.removeAllRanges()
            close()
          }}
        />
      </div>
    )
  }

  const barBox = at.bar ?? at
  const center = barBox.x + barBox.width / 2
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('doc.selection')}
      className="ads-selbar"
      style={{
        left: Math.max(half, Math.min(width - half, center)),
        top: Math.max(4, barBox.y - 44),
      }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {canComment && (
        <button
          type="button"
          className="avs-dock__btn"
          data-text=""
          onClick={() => {
            opener.current = document.activeElement
            onWriting()
            setWriting(true)
          }}
        >
          <Icon icon={Comment01Icon} size={15} />
          {t('doc.comment')}
        </button>
      )}
      {agent && (
        <button
          type="button"
          className="avs-dock__btn"
          data-text=""
          aria-label={t('sheet.ask', { agent: agent.name })}
          onClick={() => onAsk(passage)}
        >
          <span className="aps-ask__mark" aria-hidden>
            {agent.mark}
          </span>
          {t('doc.ask')}
        </button>
      )}
    </div>
  )
}

/** Whether the words of `range` lie in `el`, also in a shadow root in it, as Word's pages do. */
function holds(el: Element, range: Range | null): boolean {
  const node = range?.commonAncestorContainer
  const root = node?.getRootNode()
  return !!node && el.contains(root instanceof ShadowRoot ? root.host : node)
}
