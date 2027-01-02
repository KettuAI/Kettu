// The selection bar for source files and fullscreen previews.
import './preview-floating-chat.css'

import { useLayoutEffect, useRef, type RefObject } from 'react'
import { Comment01Icon, QuoteDownIcon, SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { formatShortcut } from '@renderer/lib/platform'
import type { AnchorRect } from './file-note-model'

const EDGE_MARGIN = 10
const TOOLBAR_GAP = 8
const ESTIMATED_WIDTH = 224
const ESTIMATED_HEIGHT = 36

export interface PreviewSelectionToolbarProps {
  /** Viewport bounding box of the selected lines or text. */
  rect: AnchorRect
  /** Positioned ancestor container (typically `.kp-doc__body`). */
  containerRef: RefObject<HTMLElement | null>
  /** Attaches selection as context chip, expands the floating chat, and focuses input. */
  onAskAgent?: () => void
  onComment?: () => void
  /** Attaches selection as context chip and focuses the floating chat input. */
  onQuoteToChat: () => void
}

/**
 * Floating dark pill toolbar positioned right above (or below near the top edge) a code or diff
 * selection in fullscreen preview.
 */
export function PreviewSelectionToolbar({
  rect,
  containerRef,
  onAskAgent,
  onComment,
  onQuoteToChat,
}: PreviewSelectionToolbarProps) {
  const { t } = useTranslation(['files', 'artifacts'])
  const toolbarRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current
    if (!toolbar) return
    const container = containerRef.current
    const width = toolbar.offsetWidth || ESTIMATED_WIDTH
    const height = toolbar.offsetHeight || ESTIMATED_HEIGHT
    const containerRect = container?.getBoundingClientRect() ?? {
      left: 0,
      top: 0,
      width: window.innerWidth,
      height: window.innerHeight,
    }

    const anchorCenterX = (rect.left + rect.right) / 2 - containerRect.left
    const maxLeft = Math.max(EDGE_MARGIN, containerRect.width - width - EDGE_MARGIN)
    const left = Math.max(EDGE_MARGIN, Math.min(maxLeft, anchorCenterX - width / 2))

    const preferredTop = rect.top - containerRect.top - height - TOOLBAR_GAP
    const fallbackTop = rect.bottom - containerRect.top + TOOLBAR_GAP
    const top =
      preferredTop >= EDGE_MARGIN
        ? preferredTop
        : Math.min(Math.max(EDGE_MARGIN, containerRect.height - height - EDGE_MARGIN), fallbackTop)

    toolbar.style.left = `${Math.round(left)}px`
    toolbar.style.top = `${Math.round(top)}px`
    toolbar.style.visibility = 'visible'
  }, [rect.left, rect.right, rect.top, rect.bottom, containerRef])

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('floatingChat.selectionToolbarLabel')}
      data-preview-selection-toolbar=""
      className="kfc-sel-pop"
      style={{ left: EDGE_MARGIN, top: EDGE_MARGIN, visibility: 'hidden' }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {onAskAgent && (
        <button
          type="button"
          className="kfc-sel-btn kfc-sel-btn--primary"
          data-preview-ask-agent=""
          onClick={onAskAgent}
        >
          <PaneIcon icon={SparklesIcon} size={13} />
          <span>{t('floatingChat.askAgent')}</span>
        </button>
      )}
      <button
        type="button"
        className="kfc-sel-btn"
        data-preview-quote-chat=""
        onClick={onQuoteToChat}
      >
        <PaneIcon icon={QuoteDownIcon} size={13} />
        <span>{onComment ? t('preview.quoteShort') : t('floatingChat.quoteToChat')}</span>
        {!onComment && <kbd className="kfc-sel-kbd">{formatShortcut('Mod+L')}</kbd>}
      </button>
      {onComment && (
        <button type="button" className="kfc-sel-btn" onClick={onComment}>
          <PaneIcon icon={Comment01Icon} size={13} />
          <span>{t('artifacts:doc.comment')}</span>
        </button>
      )}
    </div>
  )
}
