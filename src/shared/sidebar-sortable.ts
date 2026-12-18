// Pure vertical sortable collision, drop-bounds, and manual project move helpers.

/**
 * Trigger offset from the top of each vertical sortable item. Capped to half a single header row
 * (~16 px) so dragging a collapsed project onto an expanded project's folder header triggers a swap
 * immediately without requiring the pointer to travel halfway through the expanded session list,
 * while guaranteeing a hysteresis band of `sourceHeight + gap` so variable-height items never
 * oscillate back and forth after swapping.
 */
export const SORTABLE_HEADER_TRIGGER_PX = 16

/** Horizontal drop tolerance outside a standalone sortable list (such as Settings cards). */
export const SORTABLE_DROP_SLOP_X_PX = 24

/** Horizontal drop tolerance beyond an enclosing sidebar container (matches project-group-list). */
export const SORTABLE_SIDEBAR_SLOP_X_PX = 12

/** Vertical drop tolerance above the first item and below the last item of a sortable list. */
export const SORTABLE_DROP_SLOP_Y_PX = 28

export interface SortableRect {
  top: number
  bottom: number
  left: number
  right: number
  height: number
  width: number
}

export interface VerticalSortableCollisionParams {
  sourceId: string | number
  sourceIndex: number
  targetId: string | number
  targetIndex: number
  pointerY: number
  targetRect: Pick<SortableRect, 'top' | 'bottom' | 'height'>
  triggerPx?: number
}

/**
 * Resolves directional pointer collision between a dragged item and a candidate sibling in a
 * vertical sortable list:
 * - Moving down (`targetIndex > sourceIndex`): collides once `pointerY >= target.top + trigger`.
 * - Moving up (`targetIndex < sourceIndex`): collides once `pointerY <= target.top + trigger`.
 *
 * Because `target.top` shifts by `sourceHeight + gap` in the opposite direction after a swap, the
 * reverse threshold always sits strictly on the other side of `pointerY` by `sourceHeight + gap`,
 * eliminating swap oscillation for arbitrary combinations of collapsed and expanded item heights.
 */
export function resolveVerticalSortableCollision(
  params: VerticalSortableCollisionParams,
): { score: number } | null {
  const { sourceId, sourceIndex, targetId, targetIndex, pointerY, targetRect } = params
  if (sourceId === targetId || sourceIndex === targetIndex || targetRect.height <= 0) {
    return null
  }
  const triggerPx = params.triggerPx ?? SORTABLE_HEADER_TRIGGER_PX
  const triggerOffset = Math.min(targetRect.height / 2, triggerPx)
  const triggerY = targetRect.top + triggerOffset

  if (targetIndex > sourceIndex) {
    if (pointerY < triggerY) return null
    return { score: 1 / (1 + (pointerY - triggerY)) }
  }
  if (pointerY > triggerY) return null
  return { score: 1 / (1 + (triggerY - pointerY)) }
}

export interface SortableDropBoundsParams {
  point: { x: number; y: number }
  listRect: SortableRect | null
  /** Optional enclosing sidebar container so pointer drift into sidebar padding never cancels drops. */
  containerRect?: SortableRect | null
  /** True for pointer-initiated drops; keyboard drops always commit regardless of pointer position. */
  isPointerEvent: boolean
}

/**
 * Whether a completed drag should commit its reorder instead of canceling back to the prior order.
 * Keyboard drags always commit; pointer drags tolerate natural overshoot above the top item, below
 * the bottom item, and into sidebar padding while still canceling drags released far outside.
 */
export function isPointWithinSortableDropBounds(params: SortableDropBoundsParams): boolean {
  const { point, listRect, containerRect, isPointerEvent } = params
  if (!isPointerEvent) return true
  if (!listRect) return false

  const minX = containerRect
    ? Math.min(listRect.left, containerRect.left) - SORTABLE_SIDEBAR_SLOP_X_PX
    : listRect.left - SORTABLE_DROP_SLOP_X_PX
  const maxX = containerRect
    ? Math.max(listRect.right, containerRect.right) + SORTABLE_SIDEBAR_SLOP_X_PX
    : listRect.right + SORTABLE_DROP_SLOP_X_PX
  const minY = listRect.top - SORTABLE_DROP_SLOP_Y_PX
  const maxY = listRect.bottom + SORTABLE_DROP_SLOP_Y_PX

  return point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY
}

/**
 * Translates a manual project drag (`from` -> `to`) over the host's unpinned project paths into
 * the `projects.move(path, before)` arguments, or `null` when out of bounds or a no-op.
 */
export function computeManualProjectMove(
  shownPaths: readonly string[],
  from: number,
  to: number,
): { path: string; before: string | null } | null {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= shownPaths.length ||
    to >= shownPaths.length
  ) {
    return null
  }
  const order = [...shownPaths]
  const [path] = order.splice(from, 1)
  if (!path) return null
  order.splice(to, 0, path)
  return { path, before: order[to + 1] ?? null }
}

/**
 * Whether a sortable group should keep its lifted card state (`data-dragging`): true both while
 * actively dragged and throughout dnd-kit's drop animation (`isDropping`) so the Top Layer popover
 * keeps its opaque background and elevation until it settles back into the document flow.
 */
export function isSortableGroupLifted(state: {
  isDragging: boolean
  isDropping: boolean
}): boolean {
  return state.isDragging || state.isDropping
}
