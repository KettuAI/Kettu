import { useId, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon, DragDropVerticalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BoardSectionId } from '@shared/board'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { SortableGroup } from '@renderer/features/sidebar/sortable-list'
import { cn } from '@renderer/lib/utils'
import { Fold } from './row-parts'

export interface BoardSectionProps {
  id: BoardSectionId
  index: number
  title: string
  open: boolean
  onToggleOpen: () => void
  /** Compact rollup shown on the right of the header only while the section itself is collapsed. */
  rollup?: ReactNode
  /** Optional status dot drawn before the collapsed rollup text. */
  rollupDot?: 'live' | 'green' | null
  /** Number of folded/historical items behind the header `+N` drawer trigger. */
  remainingCount?: number
  /** Whether any hidden item inside the `+N` drawer has a failure/attention state. */
  remainingHasFailure?: boolean
  /** Whether the `+N` drawer is currently expanded. */
  drawerOpen?: boolean
  onToggleDrawer?: () => void
  /** Optional action button placed on the right edge of the section header (e.g. Git fetch). */
  headerAction?: ReactNode
  /** Main visible rows inside the section. */
  children: ReactNode
  /** Folded/historical rows revealed by the `+N` drawer button. */
  drawerContent?: ReactNode
  /** Ref callback for scrolling this section into view when linked from the sidebar. */
  sectionRef?: (element: HTMLElement | null) => void
  /** Disables drag-to-reorder when only a single section is shown. */
  sortableDisabled?: boolean
}

/**
 * Flat board section shell aligned to the 14px left vertical spine:
 * - Drag grip floats in the left 0..14px gutter so titles stay flush on 14px.
 * - Dual-state header shows collapsed rollup summary when closed, and `+N` drawer trigger when open.
 */
export function BoardSection({
  id,
  index,
  title,
  open,
  onToggleOpen,
  rollup,
  rollupDot = null,
  remainingCount = 0,
  remainingHasFailure = false,
  drawerOpen = false,
  onToggleDrawer,
  headerAction,
  children,
  drawerContent,
  sectionRef,
  sortableDisabled = false,
}: BoardSectionProps) {
  const { t } = useTranslation('board')
  const drawerId = useId()
  const hasDrawer =
    remainingCount > 0 && drawerContent !== undefined && onToggleDrawer !== undefined

  const drawerTitle = remainingHasFailure
    ? t('section.drawerTitleFailed', { count: remainingCount, section: title })
    : t('section.drawerTitle', { count: remainingCount, section: title })

  return (
    <SortableGroup
      id={id}
      index={index}
      disabled={sortableDisabled}
      className="kb-rail-slot"
      label={title}
    >
      {(handleRef) => (
        <section
          ref={sectionRef}
          className="kb-sec"
          data-section={id}
          data-open={open}
          aria-label={title}
        >
          <div className="kb-sec-top">
            {!sortableDisabled && (
              <span
                ref={handleRef}
                className="kb-sec-grip"
                title={t('section.reorder')}
                aria-hidden
              >
                <PaneIcon icon={DragDropVerticalIcon} size={12} />
              </span>
            )}
            <button
              type="button"
              className="kb-sec-trigger"
              aria-expanded={open}
              aria-label={t('section.toggle', { section: title })}
              onClick={onToggleOpen}
            >
              <span className="kb-sec-title">{title}</span>
              <PaneIcon icon={ArrowRight01Icon} size={12} className="kb-sec-caret" />
              {rollup && (
                <span className="kb-rollup">
                  {rollupDot && (
                    <span className={cn('kb-rollup-dot', `kb-rollup-dot--${rollupDot}`)} />
                  )}
                  <span className="kb-rollup-text">{rollup}</span>
                </span>
              )}
            </button>
            {headerAction}
            {hasDrawer && (
              <button
                type="button"
                className="kb-sec-history-btn"
                aria-expanded={drawerOpen}
                aria-controls={drawerId}
                title={drawerTitle}
                onClick={onToggleDrawer}
              >
                {remainingHasFailure && (
                  <span className="kb-hist-dot" title={t('section.hasFailed')} />
                )}
                <span className="kb-hist-count">+{remainingCount}</span>
                <PaneIcon icon={ArrowDown01Icon} size={11} className="kb-hist-chev" />
              </button>
            )}
          </div>

          <div className="kb-sec-fold">
            <div>
              <div className="kb-sec-body">
                {children}
                {hasDrawer && (
                  <Fold id={drawerId} open={drawerOpen}>
                    <div className="kb-history-drawer">{drawerContent}</div>
                  </Fold>
                )}
              </div>
            </div>
          </div>
        </section>
      )}
    </SortableGroup>
  )
}
