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
  /** Reveals `trailing` only on hover/focus (used by native agent/terminal quick icons). */
  trailingOnHover?: boolean
  /** Row 3 Col 2 ONLY: optional plugin single-line summary; never rendered when empty. */
  subother?: ReactNode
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
  trailingOnHover = false,
  subother,
  hitTarget,
  className,
}: StatusRowProps) {
  const hasRight =
    (metric !== undefined && metric !== null) || (label !== undefined && label !== null)
  const hasSubtitle = subtitle !== undefined && subtitle !== null
  const hasTrailing = trailing !== undefined && trailing !== null
  const hoverOverlayTrailing = hasSubtitle && hasTrailing && trailingOnHover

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
        {(hasSubtitle || hasTrailing) && (
          <div className={cn('kb-st-row2', hoverOverlayTrailing && 'kb-st-row2--hover-trail')}>
            {hasSubtitle && <div className="kb-st-subtitle">{subtitle}</div>}
            {hasTrailing && (
              <div className={cn('kb-st-trailing', trailingOnHover && 'kb-st-trailing--hover')}>
                {trailing}
              </div>
            )}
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
