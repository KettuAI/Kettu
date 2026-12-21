// Pure geometry, viewport transition, and one-shot reveal-gating helpers for VirtualRows.

/** Fixed row height matching `.kp-node` and `.kp-node__group` (`28px`). */
export const DEFAULT_VIRTUAL_ROW_HEIGHT = 28

/** Extra rows kept mounted above and below the viewport to keep scrolling smooth. */
export const VIRTUAL_ROW_OVERSCAN = 8

export interface VirtualViewport {
  top: number
  height: number
}

export interface VirtualWindow {
  first: number
  last: number
  totalHeight: number
  /** Whole-pixel translateY offset for the mounted row slice. */
  offsetY: number
}

/** Validates a configured row height, falling back to `DEFAULT_VIRTUAL_ROW_HEIGHT`. */
export function resolveVirtualRowHeight(rowHeight?: number | null): number {
  return typeof rowHeight === 'number' && Number.isFinite(rowHeight) && rowHeight > 0
    ? rowHeight
    : DEFAULT_VIRTUAL_ROW_HEIGHT
}

/**
 * Computes the mounted slice `[first, last)`, spacer height, and whole-pixel `offsetY` for a
 * fixed-height virtualized list, clamping `scrollTop` into `[0, maxScrollTop]` so shrinking lists
 * or overscroll bounce never produce out-of-bounds slices or fractional transforms.
 */
export function computeVirtualWindow(
  viewport: VirtualViewport,
  count: number,
  rowHeight: number,
  overscan = VIRTUAL_ROW_OVERSCAN,
): VirtualWindow {
  const rh = resolveVirtualRowHeight(rowHeight)
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  const safeOverscan = Number.isFinite(overscan) && overscan > 0 ? Math.floor(overscan) : 0
  const totalHeight = Math.round(safeCount * rh)
  const safeHeight = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0
  const maxScrollTop = Math.max(0, totalHeight - safeHeight)
  const clampedTop = Number.isFinite(viewport.top)
    ? Math.max(0, Math.min(viewport.top, maxScrollTop))
    : 0
  if (safeCount === 0) {
    return { first: 0, last: 0, totalHeight: 0, offsetY: 0 }
  }
  const first = Math.max(0, Math.min(safeCount, Math.floor(clampedTop / rh) - safeOverscan))
  const last = Math.max(
    first,
    Math.min(safeCount, Math.ceil((clampedTop + safeHeight) / rh) + safeOverscan),
  )
  return {
    first,
    last,
    totalHeight,
    offsetY: Math.round(first * rh),
  }
}

/**
 * Advances the virtualizer viewport state only when the container has a positive height and the
 * rendered row slice `[first, end)` changes (or initial height is first measured). Ignores zero
 * or invalid heights from hidden/detached containers and sub-row fluctuations that leave the
 * mounted slice unchanged, preserving referential identity to prevent redundant re-renders.
 */
export function nextVirtualViewport(
  prev: VirtualViewport,
  nextTop: number,
  nextHeight: number,
  rowHeight: number,
  overscan = VIRTUAL_ROW_OVERSCAN,
): VirtualViewport {
  if (!Number.isFinite(nextHeight) || nextHeight <= 0) return prev
  const rh = resolveVirtualRowHeight(rowHeight)
  const safeOverscan = Number.isFinite(overscan) && overscan > 0 ? Math.floor(overscan) : 0
  const safeTop = Number.isFinite(nextTop) ? Math.max(0, nextTop) : prev.top
  const safeHeight = Math.round(nextHeight)
  if (prev.height > 0) {
    const prevFirst = Math.max(0, Math.floor(prev.top / rh) - safeOverscan)
    const prevEnd = Math.ceil((prev.top + prev.height) / rh) + safeOverscan
    const nextFirst = Math.max(0, Math.floor(safeTop / rh) - safeOverscan)
    const nextEnd = Math.ceil((safeTop + safeHeight) / rh) + safeOverscan
    if (prevFirst === nextFirst && prevEnd === nextEnd) return prev
  }
  return { top: safeTop, height: safeHeight }
}

/**
 * Computes the minimal `scrollTop` needed to bring `index` fully inside the viewport, or `null`
 * when the container is unmeasured (`clientHeight <= 0`), the index is out of range, or the row is
 * already completely visible.
 */
export function computeRevealRowScrollTop(options: {
  scrollTop: number
  clientHeight: number
  paddingTop: number
  paddingBottom: number
  index: number
  rowHeight: number
  count?: number
}): number | null {
  const { scrollTop, clientHeight, paddingTop, paddingBottom, index, rowHeight, count } = options
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return null
  if (!Number.isInteger(index) || index < 0) return null
  if (count !== undefined && index >= count) return null
  const rh = resolveVirtualRowHeight(rowHeight)
  const padTop = Number.isFinite(paddingTop) && paddingTop > 0 ? paddingTop : 0
  const padBottom = Number.isFinite(paddingBottom) && paddingBottom > 0 ? paddingBottom : 0
  const current = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0
  const top = padTop + index * rh
  const bottom = top + rh + padBottom
  let target: number
  if (top < current) target = Math.max(0, Math.round(top))
  else if (bottom > current + clientHeight) target = Math.max(0, Math.round(bottom - clientHeight))
  else return null
  return target === current ? null : target
}

/**
 * Determines whether `VirtualRows` should programmatically scroll to `scrollTo` for the current
 * reveal key. When `scrollKey` is supplied, each non-null key reveals at most once (once `scrollTo`
 * resolves to a valid row and `clientHeight > 0`), preventing background refreshes or folder
 * expand/collapse index shifts from yanking the user's scroll position.
 */
export function shouldTriggerVirtualReveal(options: {
  scrollTo: number | null | undefined
  scrollKey?: string | number | null
  lastRevealedKey: string | number | null
  count: number
  clientHeight: number
}): boolean {
  const { scrollTo, scrollKey, lastRevealedKey, count, clientHeight } = options
  if (scrollTo === null || scrollTo === undefined) return false
  if (!Number.isInteger(scrollTo) || scrollTo < 0 || scrollTo >= count) return false
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return false
  if (scrollKey === null) return false
  const effectiveKey = scrollKey !== undefined ? scrollKey : scrollTo
  return effectiveKey !== lastRevealedKey
}
