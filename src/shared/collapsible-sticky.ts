/**
 * Pure sticky-header threshold, stuck-state detection, and collapse scroll-anchor math for
 * expanded ToolCallGroup and longer ToolCallCard blocks (#4234).
 */

export type CollapsibleBlockKind = 'group' | 'card'

/** Default minimum expanded body height (px) before a ToolCallCard enables sticky header & footer. */
export const CARD_STICKY_MIN_CONTENT_PX = 280

/** Lower bound (px) when adapting the card sticky threshold to short split panes. */
export const CARD_STICKY_MIN_VIEWPORT_FLOOR_PX = 180

/** Viewport-height fraction used to adapt the card sticky threshold on short panes. */
export const CARD_STICKY_VIEWPORT_RATIO = 0.4

/** Hysteresis band (px) so streaming height jitter near the threshold does not flicker chrome. */
export const CARD_STICKY_HYSTERESIS_PX = 40

/** Minimum expanded list height (px) before a ToolCallGroup enables sticky header behavior. */
export const GROUP_STICKY_MIN_CONTENT_PX = 84

/** Hysteresis band (px) for ToolCallGroup sticky deactivation. */
export const GROUP_STICKY_HYSTERESIS_PX = 20

/** Breathing room (px) left below the sticky edge when anchoring a collapsed block back into view. */
export const COLLAPSE_ANCHOR_MARGIN_PX = 12

/** Subpixel tolerance (px) for sticky boundary and anchor equality checks. */
export const STICKY_EPSILON_PX = 1

/** Drift tolerance (px) before post-collapse layout shifts trigger a scroll correction. */
export const COLLAPSE_DRIFT_EPSILON_PX = 2

export interface StickyEnableInput {
  kind: CollapsibleBlockKind
  open: boolean
  /** Measured height (px) of the block's inner content (excluding the collapse footer bar). */
  contentHeight: number
  /** Visible height (px) of the enclosing scroll container, if known. */
  viewportHeight?: number
  /** Whether sticky behavior was already enabled (applies hysteresis to prevent flicker). */
  previouslyEnabled?: boolean
}

export interface StickyHeaderMetrics {
  /** Outer block top in viewport coordinates (`getBoundingClientRect().top`). */
  blockTop: number
  /** Outer block bottom in viewport coordinates (`getBoundingClientRect().bottom`). */
  blockBottom: number
  /** Scroll container top in viewport coordinates (`getBoundingClientRect().top`). */
  viewportTop: number
  /** Sticky top clearance (px): 0 at top level, or enclosing sticky group header height. */
  stickyTopOffset: number
  /** Rendered height (px) of this sticky header bar. */
  headerHeight: number
}

export interface CollapseAnchorInput {
  /** Block top in viewport coordinates (`getBoundingClientRect().top`) before collapsing. */
  blockTop: number
  /** Scroll container top in viewport coordinates (`getBoundingClientRect().top`). */
  viewportTop: number
  /** Scroll container visible height (`clientHeight`). */
  viewportHeight: number
  /** Current scroll container `scrollTop`. */
  scrollTop: number
  /** Sticky top clearance (px): 0 at top level, or enclosing sticky group header height. */
  stickyTopOffset?: number
  /** Breathing room (px) below `stickyTopOffset` when anchoring. */
  anchorMargin?: number
  /** Optional upper bound (`scrollHeight - clientHeight`) if known. */
  maxScrollTop?: number
}

export interface CollapseDriftInput {
  /** Block top in viewport coordinates after collapse layout settles. */
  blockTop: number
  /** Scroll container top in viewport coordinates. */
  viewportTop: number
  /** Current scroll container `scrollTop`. */
  scrollTop: number
  /** Current maximum scrollable offset (`Math.max(0, scrollHeight - clientHeight)`). */
  maxScrollTop: number
  /** Sticky top clearance (px): 0 at top level, or enclosing sticky group header height. */
  stickyTopOffset?: number
  /** Breathing room (px) below `stickyTopOffset` used as target placement. */
  anchorMargin?: number
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * Resolves the expanded content-height threshold for enabling sticky header & bottom collapse on a
 * `ToolCallCard`. Stays at `CARD_STICKY_MIN_CONTENT_PX` on normal windows and scales gently down
 * on short split panes without dipping below `CARD_STICKY_MIN_VIEWPORT_FLOOR_PX`.
 */
export function resolveCardStickyThreshold(viewportHeight?: number): number {
  if (viewportHeight === undefined || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return CARD_STICKY_MIN_CONTENT_PX
  }
  const scaled = Math.round(viewportHeight * CARD_STICKY_VIEWPORT_RATIO)
  return clamp(scaled, CARD_STICKY_MIN_VIEWPORT_FLOOR_PX, CARD_STICKY_MIN_CONTENT_PX)
}

/**
 * Determines whether an expanded `ToolCallGroup` or `ToolCallCard` should enable sticky header
 * behavior (and for cards, the lightweight bottom collapse footer bar).
 */
export function shouldEnableCollapsibleSticky({
  kind,
  open,
  contentHeight,
  viewportHeight,
  previouslyEnabled = false,
}: StickyEnableInput): boolean {
  if (!open || !Number.isFinite(contentHeight) || contentHeight <= 0) return false
  if (kind === 'group') {
    const threshold = previouslyEnabled
      ? GROUP_STICKY_MIN_CONTENT_PX - GROUP_STICKY_HYSTERESIS_PX
      : GROUP_STICKY_MIN_CONTENT_PX
    return contentHeight >= threshold
  }
  const enter = resolveCardStickyThreshold(viewportHeight)
  const exit = Math.max(120, enter - CARD_STICKY_HYSTERESIS_PX)
  return contentHeight >= (previouslyEnabled ? exit : enter)
}

/**
 * Resolves the top sticky clearance (px) for a `ToolCallCard` nested inside an expanded sticky
 * `ToolCallGroup`, so nested card headers stack cleanly below the outer group header.
 */
export function resolveNestedStickyOffset(
  outerGroupSticky: boolean,
  outerHeaderHeight: number,
): number {
  if (!outerGroupSticky || !Number.isFinite(outerHeaderHeight) || outerHeaderHeight <= 0) return 0
  return Math.round(outerHeaderHeight)
}

/**
 * Returns true while the sticky header is actively pinned to the scroll container's sticky line
 * (top scrolled past the sticky line, with remaining block content still below the header).
 */
export function isStickyHeaderStuck({
  blockTop,
  blockBottom,
  viewportTop,
  stickyTopOffset,
  headerHeight,
}: StickyHeaderMetrics): boolean {
  if (
    !Number.isFinite(blockTop) ||
    !Number.isFinite(blockBottom) ||
    !Number.isFinite(viewportTop) ||
    !Number.isFinite(stickyTopOffset) ||
    !Number.isFinite(headerHeight) ||
    headerHeight <= 0 ||
    blockBottom <= blockTop
  ) {
    return false
  }
  const stickyLine = viewportTop + Math.max(0, stickyTopOffset)
  return blockTop < stickyLine - STICKY_EPSILON_PX && blockBottom > stickyLine + headerHeight
}

/**
 * Computes the `scrollTop` that anchors a collapsing block's top back into view when the user
 * collapses from mid-block (sticky header) or the bottom collapse bar. Returns `null` when the
 * block's top is already visible at or below the sticky clearance so no unnecessary scroll occurs.
 */
export function computeCollapseAnchorScrollTop({
  blockTop,
  viewportTop,
  viewportHeight,
  scrollTop,
  stickyTopOffset = 0,
  anchorMargin = COLLAPSE_ANCHOR_MARGIN_PX,
  maxScrollTop,
}: CollapseAnchorInput): number | null {
  if (
    !Number.isFinite(blockTop) ||
    !Number.isFinite(viewportTop) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(scrollTop) ||
    viewportHeight <= 0
  ) {
    return null
  }
  const clearance = Math.max(0, Number.isFinite(stickyTopOffset) ? stickyTopOffset : 0)
  const margin = Math.max(0, Number.isFinite(anchorMargin) ? anchorMargin : 0)
  const relativeTop = blockTop - viewportTop
  if (relativeTop >= clearance - STICKY_EPSILON_PX) {
    return null
  }
  const blockScrollY = scrollTop + relativeTop
  let target = Math.max(0, blockScrollY - clearance - margin)
  if (maxScrollTop !== undefined && Number.isFinite(maxScrollTop)) {
    target = clamp(target, 0, Math.max(0, maxScrollTop))
  }
  if (Math.abs(target - scrollTop) <= STICKY_EPSILON_PX) {
    return null
  }
  return Math.round(target)
}

/**
 * Computes a follow-up `scrollTop` correction if asynchronous layout changes above the collapsed
 * block (for example `content-visibility: auto` items entering view) shifted the block away from
 * its anchored position. Returns `null` when already settled or clamped at scroll bounds.
 */
export function computeCollapseDriftCorrection({
  blockTop,
  viewportTop,
  scrollTop,
  maxScrollTop,
  stickyTopOffset = 0,
  anchorMargin = COLLAPSE_ANCHOR_MARGIN_PX,
}: CollapseDriftInput): number | null {
  if (
    !Number.isFinite(blockTop) ||
    !Number.isFinite(viewportTop) ||
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(maxScrollTop)
  ) {
    return null
  }
  const safeMax = Math.max(0, maxScrollTop)
  const clearance = Math.max(0, Number.isFinite(stickyTopOffset) ? stickyTopOffset : 0)
  const margin = Math.max(0, Number.isFinite(anchorMargin) ? anchorMargin : 0)
  const targetRelativeTop = clearance + margin
  const delta = blockTop - viewportTop - targetRelativeTop
  if (Math.abs(delta) <= COLLAPSE_DRIFT_EPSILON_PX) return null
  const next = clamp(Math.round(scrollTop + delta), 0, safeMax)
  if (Math.abs(next - scrollTop) <= STICKY_EPSILON_PX) return null
  return next
}
