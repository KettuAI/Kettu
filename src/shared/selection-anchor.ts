// Pure geometry for anchoring floating selection toolbars to the first selected visual line
// instead of a multi-line Range's full union bounding box.

export interface RectLike {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width?: number
  readonly height?: number
}

export interface SelectionRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface SelectionBounds {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

export interface FirstLineRectOptions {
  /** Maximum top-edge delta (CSS px) treated as belonging to the same visual line. */
  lineTolerance?: number
  /** Optional viewport or scroll-container bounds used to prefer visible lines and clamp edges. */
  bounds?: SelectionBounds | null
}

/** Default vertical tolerance (CSS px) for merging inline fragments on the same visual line. */
export const DEFAULT_SELECTION_LINE_TOLERANCE = 4

function normalizeRect(raw: RectLike | null | undefined): SelectionRect | null {
  if (!raw) return null
  const { left, top, right, bottom } = raw
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return null
  }
  const width = raw.width !== undefined && Number.isFinite(raw.width) ? raw.width : right - left
  const height = raw.height !== undefined && Number.isFinite(raw.height) ? raw.height : bottom - top
  return {
    left,
    top,
    right: Math.max(left, right),
    bottom: Math.max(top, bottom),
    width: Math.max(0, width),
    height: Math.max(0, height),
  }
}

function isNonEmptyRect(rect: SelectionRect): boolean {
  return rect.width > 0 && rect.height > 0
}

function hasAnyArea(rect: SelectionRect): boolean {
  return rect.width > 0 || rect.height > 0
}

function intersectsVertically(rect: SelectionRect, bounds: SelectionBounds): boolean {
  return rect.bottom > bounds.top && rect.top < bounds.bottom
}

/** Clamps a selection rectangle to `bounds` so anchored popovers stay inside the visible area. */
export function clampSelectionRect(rect: SelectionRect, bounds: SelectionBounds): SelectionRect {
  const minLeft = bounds.left
  const maxRight = Math.max(bounds.left, bounds.right)
  const minTop = bounds.top
  const maxBottom = Math.max(bounds.top, bounds.bottom)
  const left = Math.min(Math.max(rect.left, minLeft), maxRight)
  const right = Math.min(Math.max(rect.right, left), maxRight)
  const top = Math.min(Math.max(rect.top, minTop), maxBottom)
  const bottom = Math.min(Math.max(rect.bottom, top), maxBottom)
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  }
}

/**
 * Computes the merged rectangle of the first visual line in a DOM Range's `getClientRects()` list.
 *
 * Filters out zero-width and zero-height fragments (such as line-break boxes), selects the topmost
 * line (preferring the first line visible inside `bounds` when provided), merges every fragment
 * whose `top` lies within `lineTolerance` of that line's minimum `top`, and falls back to
 * `fallback` (typically `range.getBoundingClientRect()`) when no valid client rects exist.
 */
export function firstLineSelectionRect(
  clientRects: ArrayLike<RectLike> | null | undefined,
  fallback?: RectLike | null,
  options: FirstLineRectOptions = {},
): SelectionRect | null {
  const tolerance = Math.max(0, options.lineTolerance ?? DEFAULT_SELECTION_LINE_TOLERANCE)
  const bounds = options.bounds ?? null

  const valid: SelectionRect[] = []
  if (clientRects) {
    for (let i = 0; i < clientRects.length; i++) {
      const normalized = normalizeRect(clientRects[i])
      if (normalized && isNonEmptyRect(normalized)) valid.push(normalized)
    }
  }

  if (valid.length === 0) {
    const fb = normalizeRect(fallback)
    if (!fb || !hasAnyArea(fb)) return null
    return bounds ? clampSelectionRect(fb, bounds) : fb
  }

  let candidates = valid
  if (bounds) {
    const visible = valid.filter((rect) => intersectsVertically(rect, bounds))
    if (visible.length > 0) candidates = visible
  }

  let minTop = Infinity
  for (const rect of candidates) {
    if (rect.top < minTop) minTop = rect.top
  }

  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const rect of candidates) {
    if (rect.top - minTop > tolerance) continue
    if (rect.left < left) left = rect.left
    if (rect.top < top) top = rect.top
    if (rect.right > right) right = rect.right
    if (rect.bottom > bottom) bottom = rect.bottom
  }

  const merged: SelectionRect = {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  }
  return bounds ? clampSelectionRect(merged, bounds) : merged
}
