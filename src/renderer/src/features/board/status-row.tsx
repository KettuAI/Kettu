import type { ReactNode } from 'react'
import type { BoardStatusTone } from '@shared/board'
import { cn } from '@renderer/lib/utils'

export interface StatusRowProps {
  /** Left 22x22 icon tile content (agent mark, terminal icon, or GitHub state icon). */
  icon: ReactNode
  /** Visual tone applied to the icon tile (`kb-mark--<tone>`). */
  iconTone?: BoardStatusTone | 'neutral'
  /** Shows a small status indicator dot at the top-right corner of the icon tile. */
  badgeDot?: boolean
  /** Primary single-line title (Row 1 Left). */
  title: ReactNode
  /** Optional short monospace metadata right after the title, e.g. `#3029`, `subagent`, `watch`. */
  subinfo?: ReactNode
  /** Optional numeric metric before the right-aligned label, e.g. `+184 -42` or a live clock. */
  metric?: ReactNode
  /** Strictly right-aligned short semantic status label (Row 1 Right). */
  label?: ReactNode
  /** Visual tone applied to the right-aligned label. */
  labelTone?: BoardStatusTone
  /** Row 2 Left: rich inline segments (branch pair, issue labels, current step, command output). */
  subtitle?: ReactNode
  /** Row 2 Right: icon-only action buttons (hidden/omitted when undefined). */
  trailing?: ReactNode
  /** Row 3 Col 2 ONLY: optional plugin single-line summary; never rendered when empty. */
  subother?: ReactNode
  /**
   * A reference row's time. It shares one cell at Row 2's end with `trailing`, which then shows
   * only on hover or focus and takes the time's place whole, so the two never overlap.
   */
  timeSlot?: ReactNode
  /** With `timeSlot`, actions that always show, in a cell of their own after it. */
  pinnedTrailing?: ReactNode
  /** With `timeSlot`, what Row 1's `subinfo` shows at Row 2's start when the row is narrow. */
  narrowSubinfo?: ReactNode
  /** Optional overlay hit target button/link placed underneath interactive trailing actions. */
  hitTarget?: ReactNode
  className?: string
}

/**
 * 看板 Agents / Terminals / Status 共享的统一三行视觉语法：
 * - 外层仅两列（22×22 图标 + 弹性主体列），避免 Row 1 右侧指标/徽标挤压 Row 2/3 可用宽度
 * - Row 1：标题 + 次元信息 | 指标 + 右对齐状态徽标
 * - Row 2：副标题（智能分支对 / 标签 / 步骤） | 可选右侧操作槽（hover-only 静默态不占位）
 * - Row 3：可选插件单行补充说明（空时不渲染）
 */
export function StatusRow({
  icon,
  iconTone = 'neutral',
  badgeDot = false,
  title,
  subinfo,
  metric,
  label,
  labelTone = 'info',
  subtitle,
  trailing,
  subother,
  timeSlot,
  pinnedTrailing,
  narrowSubinfo,
  hitTarget,
  className,
}: StatusRowProps) {
  const hasRight =
    (metric !== undefined && metric !== null) || (label !== undefined && label !== null)
  const hasSubtitle = subtitle !== undefined && subtitle !== null
  const hasTrailing = trailing !== undefined && trailing !== null
  const slotted = timeSlot !== undefined

  return (
    <div className={cn('kb-status-row', className)}>
      {hitTarget}
      <span className={cn('kb-mark', iconTone !== 'neutral' && `kb-mark--${iconTone}`)}>
        {icon}
        {badgeDot && <i className="kb-mark__badge" aria-hidden />}
      </span>
      <div className="kb-st-main">
        <div className="kb-st-row1">
          <div className="kb-st-head">
            <span className="kb-st-title" title={typeof title === 'string' ? title : undefined}>
              {title}
            </span>
            {subinfo !== undefined && subinfo !== null && subinfo !== '' && (
              <span
                className="kb-st-subinfo"
                title={typeof subinfo === 'string' ? subinfo : undefined}
              >
                {subinfo}
              </span>
            )}
          </div>
          {hasRight && (
            <div className="kb-st-right">
              {metric !== undefined && metric !== null && (
                <span className="kb-st-metric">{metric}</span>
              )}
              {label !== undefined && label !== null && (
                <span className={cn('kb-st-label', `kb-st-label--${labelTone}`)}>{label}</span>
              )}
            </div>
          )}
        </div>
        {slotted && (
          <div className="kb-st-row2 kb-ref-row2">
            <div className="kb-st-subtitle">
              {narrowSubinfo && (
                <span className="kb-ref-narrow-subinfo" aria-hidden>
                  {narrowSubinfo}
                </span>
              )}
              {subtitle}
            </div>
            <div className="kb-ref-slot">
              {timeSlot !== null && <span className="kb-ref-slot__time">{timeSlot}</span>}
              {hasTrailing && <div className="kb-ref-slot__actions">{trailing}</div>}
            </div>
            {pinnedTrailing && <div className="kb-st-trailing">{pinnedTrailing}</div>}
          </div>
        )}
        {!slotted && (hasSubtitle || hasTrailing) && (
          <div className="kb-st-row2">
            {hasSubtitle && <div className="kb-st-subtitle">{subtitle}</div>}
            {hasTrailing && <div className="kb-st-trailing">{trailing}</div>}
          </div>
        )}
        {subother !== undefined && subother !== null && subother !== '' && (
          <div className="kb-st-subother">{subother}</div>
        )}
      </div>
    </div>
  )
}

/**
 * Three-segment PR branch pair that only truncates the source branch (`head`) while always
 * keeping the arrow and target branch (`-> base`) fully readable.
 */
export function BranchPair({ head, base }: { head: string; base: string }) {
  return (
    <span className="kb-branch-pair" title={`${head} → ${base}`}>
      <code className="kb-sub-code kb-sub-code--head">{head}</code>
      <span className="kb-sub-arrow" aria-hidden>
        →
      </span>
      <code className="kb-sub-code kb-sub-code--base">{base}</code>
    </span>
  )
}
