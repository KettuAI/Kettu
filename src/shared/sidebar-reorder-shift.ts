// Pure sidebar session/task drag-reorder drop index, shift displacement, and lifted-row geometry.

/** Standard sidebar row height in px (`--sidebar-row-height`). */
export const SIDEBAR_ROW_HEIGHT_PX = 30

/** Standard vertical gap between adjacent sidebar rows in px (`--kettu-side-row-gap`). */
export const SIDEBAR_ROW_GAP_PX = 2

/** Default vertical shift distance for a displaced sibling row (`30 + 2 = 32 px`). */
export const SIDEBAR_ROW_SHIFT_PX = SIDEBAR_ROW_HEIGHT_PX + SIDEBAR_ROW_GAP_PX

/** Sibling shift transition duration in ms. */
export const SIDEBAR_SORT_SHIFT_DURATION_MS = 250

/** Post-drop settle transition duration in ms (both `motion.li layout` and lifted row settle). */
export const SIDEBAR_SORT_SETTLE_DURATION_MS = 250

/** Minimal row geometry descriptor for midpoint drop resolution and shift computation. */
export interface SidebarReorderRowDescriptor {
  id: string
  section: string
  pastLimit?: boolean
}

export interface SidebarReorderRowMeasurement extends SidebarReorderRowDescriptor {
  /** Unshifted vertical midpoint of the row header box in viewport px. */
  midY: number
}

export interface ResolvedSidebarReorderTarget {
  targetId: string
  position: 'before' | 'after'
  fromIndex: number
  toIndex: number
}

/**
 * Resolves the final zero-based index `movedId` would occupy inside `ids` after moving before or
 * after `targetId`, or `null` when the move is invalid or leaves the order unchanged.
 */
export function resolveReorderDropIndex(
  ids: readonly string[],
  movedId: string,
  targetId: string,
  position: 'before' | 'after',
): number | null {
  if (movedId === targetId) return null
  const fromIndex = ids.indexOf(movedId)
  if (fromIndex < 0) return null
  const rawTargetIndex = ids.indexOf(targetId)
  if (rawTargetIndex < 0) return null
  const targetInRemaining = rawTargetIndex > fromIndex ? rawTargetIndex - 1 : rawTargetIndex
  const toIndex = position === 'after' ? targetInRemaining + 1 : targetInRemaining
  if (toIndex === fromIndex) return null
  return toIndex
}

/**
 * Resolves the midpoint drop target for `rowId` at `pointerY` within the same section only.
 * Returns `null` when the section has fewer than 2 rows or the pointer rests on a no-op slot.
 */
export function resolveMidpointReorderTarget(
  items: readonly SidebarReorderRowMeasurement[],
  rowId: string,
  pointerY: number,
): ResolvedSidebarReorderTarget | null {
  const dragged = items.find((item) => item.id === rowId)
  if (!dragged) return null
  const sectionItems = items.filter((item) => item.section === dragged.section)
  if (sectionItems.length < 2) return null

  const ids = sectionItems.map((item) => item.id)
  const fromIndex = ids.indexOf(rowId)
  if (fromIndex < 0) return null

  let targetId: string | null = null
  let position: 'before' | 'after' = 'after'
  for (const item of sectionItems) {
    if (pointerY < item.midY) {
      targetId = item.id
      position = 'before'
      break
    }
    targetId = item.id
    position = 'after'
  }
  if (!targetId) return null

  const toIndex = resolveReorderDropIndex(ids, rowId, targetId, position)
  if (toIndex === null) return null

  return { targetId, position, fromIndex, toIndex }
}

/**
 * Computes per-row vertical shifts (`translateY(+/-stepPx)`) for sibling rows in the dragged row's
 * section so an open gap appears at the active drop index:
 * - Dragging down (`toIndex > fromIndex`): rows in `(fromIndex, toIndex]` shift by `-stepPx`.
 * - Dragging up (`toIndex < fromIndex`): rows in `[toIndex, fromIndex)` shift by `+stepPx`.
 * - Rows in other sections, the dragged source row itself, and rows marked `pastLimit` (beyond the
 *   5-row collapse limit) never shift.
 */
export function computeSidebarRowShifts(
  items: readonly SidebarReorderRowDescriptor[],
  draggedId: string,
  target: { targetId: string; position: 'before' | 'after' } | null,
  stepPx: number = SIDEBAR_ROW_SHIFT_PX,
): ReadonlyMap<string, number> {
  const shifts = new Map<string, number>()
  if (!target || stepPx <= 0 || !Number.isFinite(stepPx)) return shifts

  const dragged = items.find((item) => item.id === draggedId)
  if (!dragged) return shifts
  const sectionItems = items.filter((item) => item.section === dragged.section)
  if (sectionItems.length < 2) return shifts

  const ids = sectionItems.map((item) => item.id)
  const fromIndex = ids.indexOf(draggedId)
  const toIndex = resolveReorderDropIndex(ids, draggedId, target.targetId, target.position)
  if (fromIndex < 0 || toIndex === null) return shifts

  if (toIndex > fromIndex) {
    for (let i = fromIndex + 1; i <= toIndex; i++) {
      const item = sectionItems[i]!
      if (!item.pastLimit) shifts.set(item.id, -stepPx)
    }
    return shifts
  }

  // When dragging a tail row upward, skip shifting if another unshifted past-limit row sits
  // between the target range and the source slot so shifted rows never overlap a stationary row.
  for (let i = toIndex; i < fromIndex; i++) {
    if (sectionItems[i]!.pastLimit) return shifts
  }
  for (let i = toIndex; i < fromIndex; i++) {
    shifts.set(sectionItems[i]!.id, stepPx)
  }
  return shifts
}

/**
 * Computes the vertical pointer grab offset inside the source row, clamped to `[0, sourceHeight]`
 * so the lifted row never jumps when the drag activates after pointer movement.
 */
export function computeGrabOffsetY(params: {
  initialPointerY: number
  sourceTop: number
  sourceHeight: number
}): number {
  const maxOffset = Math.max(0, params.sourceHeight)
  const raw = params.initialPointerY - params.sourceTop
  return Math.min(maxOffset, Math.max(0, raw))
}

/** Computes the viewport Y coordinate of the lifted row copy following the pointer vertically. */
export function computeLiftedRowTop(pointerY: number, grabOffsetY: number): number {
  return pointerY - grabOffsetY
}

function parseSingleTranslateY(translateValue: string | null | undefined): number {
  if (!translateValue || translateValue === 'none') return 0
  const parts = translateValue.trim().split(/\s+/)
  if (parts.length < 2) return 0
  const y = Number.parseFloat(parts[1]!)
  return Number.isFinite(y) ? y : 0
}

function parseMatrixTransformY(transformValue: string | null | undefined): number {
  if (!transformValue || transformValue === 'none') return 0
  const trimmed = transformValue.trim()
  if (trimmed.startsWith('matrix3d(') && trimmed.endsWith(')')) {
    const values = trimmed.slice(9, -1).split(',')
    if (values.length === 16) {
      const y = Number.parseFloat(values[13]!)
      return Number.isFinite(y) ? y : 0
    }
    return 0
  }
  if (trimmed.startsWith('matrix(') && trimmed.endsWith(')')) {
    const values = trimmed.slice(7, -1).split(',')
    if (values.length === 6) {
      const y = Number.parseFloat(values[5]!)
      return Number.isFinite(y) ? y : 0
    }
  }
  return 0
}

/**
 * Extracts the combined live Y translation (in px) from computed CSS `translate` and `transform`
 * values so midpoint hit-testing measures unshifted layout geometry even mid-transition.
 */
export function parseCssTranslateY(
  translateValue: string | null | undefined,
  transformValue?: string | null,
): number {
  return parseSingleTranslateY(translateValue) + parseMatrixTransformY(transformValue)
}
