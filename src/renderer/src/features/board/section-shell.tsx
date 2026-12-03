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
  /** 分区收起态在标题栏右侧显示的紧凑摘要。 */
  rollup?: ReactNode
  /** 分区收起态摘要前可选的状态圆点。 */
  rollupDot?: 'live' | 'green' | 'danger' | null
  /** 主区下方原地次级展开栏内折叠的历史或溢出条数。 */
  remainingCount?: number
  /** 折叠区中是否包含失败或需要关注的条目。 */
  remainingHasFailure?: boolean
  /** 底部原地次级展开栏的语义文案（如“已结束”“已归档”“展开其余产物”）。 */
  moreLabel?: string
  /** 底部原地次级展开栏当前是否处于展开态。 */
  drawerOpen?: boolean
  onToggleDrawer?: () => void
  /** 标题栏右侧的非折展辅助动作（例如 Git 远端刷新按钮）。 */
  headerAction?: ReactNode
  /** 分区主体内容行。 */
  children: ReactNode
  /** 底部次级展开栏内呈现的历史或溢出内容行。 */
  drawerContent?: ReactNode
  /** 用于从侧边栏链接跳转时滚动定位到该分区的 ref 回调。 */
  sectionRef?: (element: HTMLElement | null) => void
  /** 仅展示单个分区时禁用拖拽排序。 */
  sortableDisabled?: boolean
}

/**
 * 看板分区外壳：
 * - Header 仅保留唯一整区折展入口（标题 + 箭头 + 收起态平滑滑入的摘要），不再放置 `+N` 第二下拉。
 * - 当同时存在主区活跃项与折叠历史/溢出项时，在主区与折叠区之间渲染原地底部展开栏。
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
  moreLabel,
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
                <span className="kb-rollup" aria-hidden={open}>
                  {rollupDot && (
                    <span className={cn('kb-rollup-dot', `kb-rollup-dot--${rollupDot}`)} />
                  )}
                  <span className="kb-rollup-text">{rollup}</span>
                </span>
              )}
            </button>
            {headerAction}
          </div>

          <div className="kb-sec-fold">
            <div>
              <div className="kb-sec-body">
                {children}
                {hasDrawer && (
                  <div className="kb-more-block">
                    <button
                      type="button"
                      className="kb-sec-more"
                      aria-expanded={drawerOpen}
                      aria-controls={drawerId}
                      title={drawerTitle}
                      onClick={onToggleDrawer}
                    >
                      {remainingHasFailure && (
                        <span className="kb-sec-more__dot" title={t('section.hasFailed')} />
                      )}
                      <span className="kb-sec-more__label">
                        {moreLabel ?? t('section.moreEnded')}
                      </span>
                      <span className="kb-sec-more__count">· {remainingCount}</span>
                      <PaneIcon icon={ArrowDown01Icon} size={11} className="kb-sec-more__chev" />
                    </button>
                    <Fold id={drawerId} open={drawerOpen}>
                      <div className="kb-more-drawer">{drawerContent}</div>
                    </Fold>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      )}
    </SortableGroup>
  )
}
