// Shared live diagram figure used in both the document viewer and the slides viewer. Draws via
// `PagePicture` (the same renderer as the diagram viewer) and handles all availability states
// (loading, deleted + Restore, other project, forbidden, missing page, not found, unavailable).

import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  AlertCircleIcon,
  ArrowExpand01Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Delete02Icon,
  FlowchartIcon,
  RefreshIcon,
  RotateClockwiseIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { EmbeddedDiagramSnapshot } from '@shared/diagram-embed'
import { drawPage } from '@shared/diagram/drawing'
import { writeMermaid } from '@shared/diagram/mermaid-write'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { PagePicture } from '../diagram/page-drawing'

/** Diagrams wider than the 720px reading column (including padding) break out like wide tables. */
const WIDE_THRESHOLD_PX = 720
const MARGIN_PX = 32
const COPY_FLASH_MS = 1500

export interface EmbeddedDiagramFigureProps {
  variant: 'document' | 'slide'
  id: string
  pageId?: string
  alt?: string
  snapshot?: EmbeddedDiagramSnapshot
  mode: 'view' | 'comment' | 'edit'
  driven: boolean
  onOpen?: (id: string, page?: string) => void
  onExpand?: (id: string, page?: string) => void
  onCopyMermaid?: (code: string) => Promise<void>
  onRestore?: (id: string) => void
  onRetry?: (id: string) => void
  onRemove?: () => void
  /** Extra data attributes forwarded onto the root element (e.g. slide part/element attributes). */
  dataPart?: string
}

export function EmbeddedDiagramFigure({
  variant,
  id,
  pageId,
  alt,
  snapshot,
  mode,
  driven,
  onOpen,
  onExpand,
  onCopyMermaid,
  onRestore,
  onRetry,
  onRemove,
  dataPart,
}: EmbeddedDiagramFigureProps) {
  const { t } = useTranslation('viewers')
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef(0)

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const status = snapshot?.status ?? 'loading'
  const readyPage = status === 'ready' ? snapshot?.page : undefined
  const drawing = useMemo(() => (readyPage ? drawPage(readyPage) : null), [readyPage])

  const displayName = snapshot?.title || alt || t('embeddedDiagram.fallbackTitle')
  const pageName = readyPage && (snapshot?.pages?.length ?? 0) > 1 ? readyPage.name : undefined
  const naturalWidth = drawing ? Math.ceil(drawing.bounds.w + MARGIN_PX * 2) : 0
  const isWide = naturalWidth > WIDE_THRESHOLD_PX
  const minScrollWidth = isWide
    ? Math.min(naturalWidth, Math.max(Math.round(naturalWidth * 0.56), 540))
    : undefined

  const handleCopy = (event: MouseEvent) => {
    event.stopPropagation()
    if (!readyPage || !onCopyMermaid) return
    void onCopyMermaid(writeMermaid(readyPage)).then(
      () => {
        setCopied(true)
        clearTimeout(copyTimer.current)
        copyTimer.current = window.setTimeout(() => setCopied(false), COPY_FLASH_MS)
      },
      () => {},
    )
  }

  const handleOpen = (event: MouseEvent) => {
    event.stopPropagation()
    onOpen?.(id, pageId ?? readyPage?.id)
  }

  const handleExpand = (event: MouseEvent) => {
    event.stopPropagation()
    onExpand?.(id, pageId ?? readyPage?.id)
  }

  const handleRestore = (event: MouseEvent) => {
    event.stopPropagation()
    onRestore?.(id)
  }

  const handleRetry = (event: MouseEvent) => {
    event.stopPropagation()
    onRetry?.(id)
  }

  const handleRemove = (event: MouseEvent) => {
    event.stopPropagation()
    onRemove?.()
  }

  const statusCopy = (): { title: string; desc: string } => {
    switch (status) {
      case 'deleted':
        return {
          title: snapshot?.title
            ? t('embeddedDiagram.deletedTitleNamed', { title: snapshot.title })
            : t('embeddedDiagram.deletedTitle'),
          desc: t('embeddedDiagram.deletedDesc'),
        }
      case 'other_project':
        return {
          title: t('embeddedDiagram.otherProjectTitle'),
          desc: t('embeddedDiagram.otherProjectDesc'),
        }
      case 'forbidden':
        return {
          title: t('embeddedDiagram.forbiddenTitle'),
          desc: t('embeddedDiagram.forbiddenDesc'),
        }
      case 'missing_page':
        return {
          title: t('embeddedDiagram.missingPageTitle'),
          desc: t('embeddedDiagram.missingPageDesc', { page: pageId ?? '' }),
        }
      case 'not_diagram':
        return {
          title: t('embeddedDiagram.notDiagramTitle'),
          desc: t('embeddedDiagram.notDiagramDesc'),
        }
      case 'not_found':
        return {
          title: t('embeddedDiagram.notFoundTitle'),
          desc: t('embeddedDiagram.notFoundDesc'),
        }
      case 'too_many':
        return {
          title: t('embeddedDiagram.tooManyTitle'),
          desc: t('embeddedDiagram.tooManyDesc'),
        }
      case 'host_outdated':
        return {
          title: t('embeddedDiagram.hostOutdatedTitle'),
          desc: t('embeddedDiagram.hostOutdatedDesc'),
        }
      default:
        return {
          title: t('embeddedDiagram.unavailableTitle'),
          desc: t('embeddedDiagram.unavailableDesc'),
        }
    }
  }

  if (variant === 'slide') {
    const canClickOpen = driven && status === 'ready' && mode === 'view' && Boolean(onOpen)
    const canDoubleClickOpen = driven && status === 'ready' && mode === 'edit' && Boolean(onOpen)
    const refKey = pageId ? `${id}/${pageId}` : id
    return (
      <div
        className="slide-diagram"
        data-diagram-ref={refKey}
        data-diagram-label={displayName}
        data-part={dataPart}
        data-clickable={canClickOpen ? '' : undefined}
        onClick={(event) => {
          if (!canClickOpen) return
          event.stopPropagation()
          onOpen?.(id, pageId ?? readyPage?.id)
        }}
        onDoubleClick={(event) => {
          if (!canDoubleClickOpen) return
          event.stopPropagation()
          onOpen?.(id, pageId ?? readyPage?.id)
        }}
      >
        {status === 'ready' && drawing ? (
          <PagePicture drawing={drawing} title={displayName} margin={MARGIN_PX} most={4} />
        ) : status === 'loading' ? (
          <div className="slide-diagram__placeholder">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-72" />
          </div>
        ) : (
          <div className="slide-diagram__placeholder">
            <HugeiconsIcon icon={AlertCircleIcon} size={32} strokeWidth={1.9} aria-hidden />
            <p className="slide-diagram__placeholder-title">{statusCopy().title}</p>
            <p className="slide-diagram__placeholder-desc">{statusCopy().desc}</p>
            {driven && status === 'deleted' && onRestore && (
              <button type="button" className="slide-diagram__action" onClick={handleRestore}>
                <HugeiconsIcon icon={RotateClockwiseIcon} size={18} strokeWidth={1.9} aria-hidden />
                {t('embeddedDiagram.restore')}
              </button>
            )}
            {driven && status === 'missing_page' && onOpen && (
              <button
                type="button"
                className="slide-diagram__action"
                onClick={(event) => {
                  event.stopPropagation()
                  onOpen(id)
                }}
              >
                <HugeiconsIcon icon={ArrowUpRight01Icon} size={18} strokeWidth={1.9} aria-hidden />
                {t('embeddedDiagram.open')}
              </button>
            )}
            {driven && status === 'unavailable' && onRetry && (
              <button type="button" className="slide-diagram__action" onClick={handleRetry}>
                <HugeiconsIcon icon={RefreshIcon} size={18} strokeWidth={1.9} aria-hidden />
                {t('embeddedDiagram.retry')}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const canClickStage = driven && status === 'ready' && mode === 'view' && Boolean(onOpen)

  return (
    <div
      className="kd-embed-dg"
      data-wide={isWide ? '' : undefined}
      data-status={status}
      data-diagram-id={id}
      data-diagram-page={pageId || undefined}
    >
      <div className="kd-embed-dg__head">
        <div className="kd-embed-dg__title">
          <HugeiconsIcon
            icon={FlowchartIcon}
            size={16}
            strokeWidth={1.9}
            className="kd-embed-dg__icon"
            aria-hidden
          />
          <span className="kd-embed-dg__name" title={displayName}>
            {displayName}
          </span>
          {pageName && (
            <span className="kd-embed-dg__page" title={pageName}>
              · {pageName}
            </span>
          )}
        </div>
        <div className="kd-embed-dg__actions" data-visible={copied ? '' : undefined}>
          {status === 'ready' && onOpen && (
            <button
              type="button"
              className="kd-embed-dg__btn"
              title={t('embeddedDiagram.open')}
              aria-label={t('embeddedDiagram.open')}
              onClick={handleOpen}
            >
              <HugeiconsIcon icon={ArrowUpRight01Icon} size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          {status === 'ready' && onExpand && (
            <button
              type="button"
              className="kd-embed-dg__btn"
              title={t('embeddedDiagram.viewLarger')}
              aria-label={t('embeddedDiagram.viewLarger')}
              onClick={handleExpand}
            >
              <HugeiconsIcon icon={ArrowExpand01Icon} size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          {status === 'ready' && onCopyMermaid && (
            <button
              type="button"
              className="kd-embed-dg__btn"
              data-active={copied ? '' : undefined}
              title={copied ? t('embeddedDiagram.copiedMermaid') : t('embeddedDiagram.copyMermaid')}
              aria-label={
                copied ? t('embeddedDiagram.copiedMermaid') : t('embeddedDiagram.copyMermaid')
              }
              onClick={handleCopy}
            >
              <HugeiconsIcon
                icon={copied ? Tick02Icon : Copy01Icon}
                size={16}
                strokeWidth={1.9}
                aria-hidden
              />
            </button>
          )}
          {mode === 'edit' && onRemove && (
            <button
              type="button"
              className="kd-embed-dg__btn"
              title={t('embeddedDiagram.remove')}
              aria-label={t('embeddedDiagram.remove')}
              onClick={handleRemove}
            >
              <HugeiconsIcon icon={Delete02Icon} size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
        </div>
      </div>

      {status === 'ready' && drawing ? (
        <div
          className="kd-embed-dg__stage"
          data-clickable={canClickStage ? '' : undefined}
          onClick={canClickStage ? handleOpen : undefined}
        >
          <div
            className="kd-embed-dg__canvas"
            style={{
              width: '100%',
              maxWidth: `${naturalWidth}px`,
              ...(minScrollWidth !== undefined ? { minWidth: `${minScrollWidth}px` } : {}),
            }}
          >
            <PagePicture drawing={drawing} title={displayName} margin={MARGIN_PX} most={1} />
          </div>
        </div>
      ) : status === 'loading' ? (
        <div className="kd-embed-dg__skeleton">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : (
        <div className="kd-embed-dg__placeholder">
          <HugeiconsIcon
            icon={AlertCircleIcon}
            size={20}
            strokeWidth={1.9}
            className="kd-embed-dg__placeholder-icon"
            aria-hidden
          />
          <p className="kd-embed-dg__placeholder-title">{statusCopy().title}</p>
          <p className="kd-embed-dg__placeholder-desc">{statusCopy().desc}</p>
          {driven && status === 'deleted' && onRestore && (
            <button type="button" className="kd-embed-dg__action" onClick={handleRestore}>
              <HugeiconsIcon icon={RotateClockwiseIcon} size={14} strokeWidth={1.9} aria-hidden />
              {t('embeddedDiagram.restore')}
            </button>
          )}
          {driven && status === 'missing_page' && onOpen && (
            <button
              type="button"
              className="kd-embed-dg__action"
              onClick={(event) => {
                event.stopPropagation()
                onOpen(id)
              }}
            >
              <HugeiconsIcon icon={ArrowUpRight01Icon} size={14} strokeWidth={1.9} aria-hidden />
              {t('embeddedDiagram.open')}
            </button>
          )}
          {driven && status === 'unavailable' && onRetry && (
            <button type="button" className="kd-embed-dg__action" onClick={handleRetry}>
              <HugeiconsIcon icon={RefreshIcon} size={14} strokeWidth={1.9} aria-hidden />
              {t('embeddedDiagram.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
