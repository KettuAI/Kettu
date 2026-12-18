/** Minimum width (px) reserved for the Bot status text so the Bot name stays visible. */
export const BOT_WORK_BAR_MIN_STATUS_WIDTH = 120

/**
 * Fallback floor (px) for status text once secondary actions are collapsed and the permission
 * badge is shortened. If even this cannot fit inside `.ks-bar` (for example in the narrowest
 * 360px main pane with both Review approval and Stop, or a long localized level name), the
 * permission badge moves into the overflow menu so the bar never overflows its rounded card.
 */
export const BOT_WORK_BAR_MIN_EMERGENCY_STATUS_WIDTH = 40

/**
 * Progressive collapse tiers for `BotWorkBar`:
 * - `expanded`: all inline actions and full permission badge fit with >= 120px for status text.
 * - `collapsed`: secondary actions move into the trailing overflow menu; full badge stays inline.
 * - `compact`: secondary actions stay in the menu; permission badge shortens to the mode name only.
 * - `badge-in-menu`: extreme narrow fallback where even the compact badge would overflow `.ks-bar`,
 *   moving the full permission label to the top of the overflow menu.
 */
export type BotWorkBarMode = 'expanded' | 'collapsed' | 'compact' | 'badge-in-menu'

export interface BotWorkBarMetrics {
  /** Inner content width of `.ks-bar` (`clientWidth - paddingLeft - paddingRight`). */
  availableWidth: number
  /** Flex gap between items in `.ks-bar`. */
  gap: number
  /** Width of always-visible leading items (avatar + optional attention dot, incl. margins). */
  leadingWidth: number
  /** Number of always-visible leading items (1 for avatar, 2 when attention dot is shown). */
  leadingCount: number
  /** Width of always-visible primary actions (`Review approval` + `Stop`). */
  primaryActionsWidth: number
  /** Number of always-visible primary actions (0, 1, or 2). */
  primaryActionsCount: number
  /** Width of the full permission badge, or 0 when no execution level is shown. */
  fullBadgeWidth: number
  /** Width of the shortened mode-only permission badge, or 0 when no execution level is shown. */
  shortBadgeWidth: number
  /** Total width of collapsible secondary actions (`Show in project`, `Tell Bot`, `Copy`). */
  secondaryActionsWidth: number
  /** Number of collapsible secondary actions (1..3). */
  secondaryActionsCount: number
  /** Width of the trailing 26x26 overflow menu trigger button. */
  moreButtonWidth: number
}

function rowWidth(fixedWidth: number, itemCount: number, statusWidth: number, gap: number): number {
  return fixedWidth + statusWidth + Math.max(0, itemCount - 1) * gap
}

/**
 * Computes the `BotWorkBar` layout tier from measured item widths and `.ks-bar`'s available
 * inner width. Because all inputs are independent of the currently rendered tier, resizing back
 * and forth is strictly deterministic with zero flicker or oscillation.
 */
export function resolveBotWorkBarMode(metrics: BotWorkBarMetrics): BotWorkBarMode {
  if (metrics.availableWidth <= 0) return 'expanded'

  const hasBadge = metrics.fullBadgeWidth > 0
  const hasSecondary = metrics.secondaryActionsCount > 0
  const baseCount = metrics.leadingCount + 1 /* status <p> */ + metrics.primaryActionsCount
  const baseFixed = metrics.leadingWidth + metrics.primaryActionsWidth

  const expandedCount = baseCount + (hasBadge ? 1 : 0) + metrics.secondaryActionsCount
  const expandedNeeded = rowWidth(
    baseFixed + (hasBadge ? metrics.fullBadgeWidth : 0) + metrics.secondaryActionsWidth,
    expandedCount,
    BOT_WORK_BAR_MIN_STATUS_WIDTH,
    metrics.gap,
  )
  if (Math.ceil(expandedNeeded) <= metrics.availableWidth) {
    return 'expanded'
  }

  const collapsedCount = baseCount + (hasBadge ? 1 : 0) + (hasSecondary ? 1 : 0)
  const collapsedNeeded = rowWidth(
    baseFixed +
      (hasBadge ? metrics.fullBadgeWidth : 0) +
      (hasSecondary ? metrics.moreButtonWidth : 0),
    collapsedCount,
    BOT_WORK_BAR_MIN_STATUS_WIDTH,
    metrics.gap,
  )
  if (!hasBadge || Math.ceil(collapsedNeeded) <= metrics.availableWidth) {
    return 'collapsed'
  }

  const compactCount = baseCount + 1 /* short badge */ + (hasSecondary ? 1 : 0)
  const compactNeeded = rowWidth(
    baseFixed + metrics.shortBadgeWidth + (hasSecondary ? metrics.moreButtonWidth : 0),
    compactCount,
    BOT_WORK_BAR_MIN_EMERGENCY_STATUS_WIDTH,
    metrics.gap,
  )
  if (!hasSecondary || Math.ceil(compactNeeded) <= metrics.availableWidth) {
    return 'compact'
  }

  return 'badge-in-menu'
}

const BOT_NAME_PLACEHOLDER = '\u0000BOT_NAME\u0000'

/**
 * Strips the `<b>` and `<span>` markup used by `<Trans>` in `work.barRunning` / `work.barWaiting` /
 * `work.barRan` so the status `<p>` element's `title` exposes the full plain status text even
 * when truncated, without disturbing angle brackets inside the Bot's own name.
 */
export function formatBotWorkStatusTitle(
  translateWithPlaceholder: (placeholder: string) => string,
  botName: string,
): string {
  return translateWithPlaceholder(BOT_NAME_PLACEHOLDER)
    .replace(/<\/?(?:b|span)>/g, '')
    .replaceAll(BOT_NAME_PLACEHOLDER, botName)
}
