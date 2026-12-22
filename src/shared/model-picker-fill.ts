// Pure state machine for ModelPicker's fill-the-list-first promotion from More models.
// Enforces a monotonic grow -> shrink -> done lifecycle so overshooting popover height or
// late card overflow can never oscillate between promoting and demoting rows.

export type ModelPickerFillPhase = 'grow' | 'shrink' | 'done'

export interface ModelPickerFillState {
  sig: string
  count: number
  phase: ModelPickerFillPhase
  /**
   * Adaptive popover height target (px) when eliminating leftover space smaller than one row.
   * Omitted or null keeps the popover's default CSS height.
   */
  targetHeight?: number | null
}

export interface ModelPickerFillStepInput {
  state: ModelPickerFillState
  sig: string
  promoted: number
  remainingMoreCount: number
  spareHeight: number
  /** Measured height (px) of the More models row while shown; reclaimed when all remaining models fit. */
  moreHeight?: number
  popHeight: number
  baselineHeight: number
  cardOverflow: boolean
  /** Measured overflow (px) of the list/card beyond its current box when cardOverflow is true. */
  overflowHeight?: number
  /** Measured height (px) of one rendered option row; promotes floor(spare / rowHeight) in one step. */
  rowHeight?: number
  /** Upper bound on promotions per cycle to stay strictly below React's nested update limit. */
  maxPromotions?: number
  /**
   * When true, eliminate leftover space smaller than one row while models remain under More models
   * by either promoting one more row and growing targetHeight or shrinking targetHeight by leftover.
   */
  adaptHeight?: boolean
  /** Maximum popover height (px) allowed by available room (--ui-mdpc-room). */
  maxHeight?: number
  /** Minimum popover height (px) required by the rail's own items so icons never overlap or clip. */
  minHeight?: number
}

export const MODEL_PICKER_MIN_SPARE_PX = 24
export const MODEL_PICKER_MAX_PROMOTIONS = 20

function isPositiveFinite(n: number | undefined): n is number {
  return n !== undefined && Number.isFinite(n) && n > 0
}

function makeState(
  sig: string,
  count: number,
  phase: ModelPickerFillPhase,
  adaptHeight: boolean,
  targetHeight?: number | null,
): ModelPickerFillState {
  if (!adaptHeight) {
    return { sig, count, phase }
  }
  return { sig, count, phase, targetHeight: targetHeight ?? null }
}

function growStep(
  spareHeight: number,
  moreHeight: number,
  remainingMoreCount: number,
  budget: number,
  rowHeight?: number,
): number {
  const limit = Math.min(remainingMoreCount, budget)
  if (limit <= 0) return 0
  const hasRowHeight = isPositiveFinite(rowHeight)
  const reclaim = isPositiveFinite(moreHeight) ? moreHeight : 0
  if (hasRowHeight) {
    // Reclaim the More models row height when doing so lets every remaining model fit directly.
    if (
      reclaim > 0 &&
      remainingMoreCount <= limit &&
      Math.floor((spareHeight + reclaim) / rowHeight) >= remainingMoreCount
    ) {
      return remainingMoreCount
    }
    const fit = Math.floor(spareHeight / rowHeight)
    return fit > 0 ? Math.min(fit, limit) : 0
  }
  const effectiveSpare = remainingMoreCount === 1 ? spareHeight + reclaim : spareHeight
  if (effectiveSpare < MODEL_PICKER_MIN_SPARE_PX) return 0
  return 1
}

function shrinkStep(promoted: number, excess: number, rowHeight?: number): number {
  if (excess > 0 && isPositiveFinite(rowHeight)) {
    return Math.min(promoted, Math.max(1, Math.floor(excess / rowHeight)))
  }
  return Math.min(promoted, 1)
}

function adaptLeftoverStep(params: {
  sig: string
  promoted: number
  remainingMoreCount: number
  budget: number
  spareHeight: number
  moreHeight: number
  popHeight: number
  baselineHeight: number
  rowHeight: number
  maxHeight?: number
  minHeight?: number
}): ModelPickerFillState {
  const {
    sig,
    promoted,
    remainingMoreCount,
    budget,
    spareHeight,
    moreHeight,
    popHeight,
    baselineHeight,
    rowHeight,
    maxHeight,
    minHeight,
  } = params

  const contentHeight = Math.max(0, Math.floor(popHeight - spareHeight))
  const railFloor = isPositiveFinite(minHeight) ? Math.min(minHeight, baselineHeight) : 0
  const roomLimit = isPositiveFinite(maxHeight) ? maxHeight : Infinity
  const reclaim = isPositiveFinite(moreHeight) ? moreHeight : 0

  // Promoting the last remaining model removes the More models row, reclaiming its height too.
  const missing =
    remainingMoreCount === 1
      ? Math.max(0, Math.ceil(rowHeight - (spareHeight + reclaim)))
      : Math.max(0, Math.ceil(rowHeight - spareHeight))
  const grownHeight = Math.max(railFloor, Math.ceil(popHeight + missing))
  const hasRoomToGrow = grownHeight <= roomLimit
  const needsRailHeight = contentHeight < railFloor

  if (budget >= 1 && hasRoomToGrow && (spareHeight >= rowHeight / 2 || needsRailHeight)) {
    return makeState(sig, promoted + 1, 'grow', true, grownHeight)
  }

  return makeState(sig, promoted, 'done', true, contentHeight > 0 ? contentHeight : null)
}

/**
 * Computes the next fill-list state for a layout measurement pass, or `null` when settled
 * and no state update should be scheduled.
 */
export function nextModelPickerFillState(
  input: ModelPickerFillStepInput,
): ModelPickerFillState | null {
  const {
    state,
    sig,
    promoted,
    remainingMoreCount,
    spareHeight,
    moreHeight = 0,
    popHeight,
    baselineHeight,
    cardOverflow,
    overflowHeight,
    rowHeight,
    adaptHeight = false,
    maxHeight,
    minHeight,
  } = input
  const maxPromotions = input.maxPromotions ?? MODEL_PICKER_MAX_PROMOTIONS

  if (state.sig !== sig) {
    if (!cardOverflow) {
      const step = growStep(spareHeight, moreHeight, remainingMoreCount, maxPromotions, rowHeight)
      if (step > 0) {
        return makeState(sig, step, 'grow', adaptHeight, null)
      }
      if (
        adaptHeight &&
        remainingMoreCount > 0 &&
        spareHeight > 0 &&
        isPositiveFinite(rowHeight) &&
        spareHeight < rowHeight
      ) {
        return adaptLeftoverStep({
          sig,
          promoted: 0,
          remainingMoreCount,
          budget: maxPromotions,
          spareHeight,
          moreHeight,
          popHeight,
          baselineHeight,
          rowHeight,
          maxHeight,
          minHeight,
        })
      }
    }
    return makeState(sig, 0, 'done', adaptHeight, null)
  }

  if (state.phase === 'done') {
    if (cardOverflow && promoted > 0) {
      const nextCount = promoted - 1
      return makeState(
        sig,
        nextCount,
        nextCount <= 0 && !adaptHeight ? 'done' : 'shrink',
        adaptHeight,
        null,
      )
    }
    return null
  }

  const effectiveBaseline = state.targetHeight ?? baselineHeight
  const overflow = isPositiveFinite(overflowHeight) ? overflowHeight : 0
  const excess = Math.max(0, popHeight - effectiveBaseline, overflow)
  const exceeded = popHeight > effectiveBaseline || cardOverflow

  if (state.phase === 'shrink') {
    if (exceeded && promoted > 0) {
      if (
        adaptHeight &&
        state.targetHeight == null &&
        remainingMoreCount > 0 &&
        isPositiveFinite(rowHeight) &&
        excess > 0 &&
        excess < rowHeight
      ) {
        const neededHeight = Math.ceil(popHeight + overflow)
        const spareIfDropped = rowHeight - excess
        const contentIfDropped = effectiveBaseline - spareIfDropped
        const railFloor = isPositiveFinite(minHeight) ? Math.min(minHeight, baselineHeight) : 0
        const roomLimit = isPositiveFinite(maxHeight) ? maxHeight : Infinity
        if (
          neededHeight <= roomLimit &&
          (spareIfDropped >= rowHeight / 2 || contentIfDropped < railFloor)
        ) {
          return makeState(sig, promoted, 'shrink', true, neededHeight)
        }
      }
      const drop = shrinkStep(promoted, excess, rowHeight)
      const nextCount = Math.max(0, promoted - drop)
      return makeState(
        sig,
        nextCount,
        nextCount <= 0 && !adaptHeight ? 'done' : 'shrink',
        adaptHeight,
        null,
      )
    }
    if (adaptHeight && remainingMoreCount > 0 && spareHeight > 0) {
      const contentHeight = Math.max(0, Math.floor(popHeight - spareHeight))
      return makeState(sig, promoted, 'done', true, contentHeight > 0 ? contentHeight : null)
    }
    return makeState(sig, promoted, 'done', adaptHeight, state.targetHeight ?? null)
  }

  // phase === 'grow'
  if (exceeded) {
    if (adaptHeight && isPositiveFinite(rowHeight) && excess > 0) {
      const neededHeight = Math.ceil(popHeight + overflow)
      const roomLimit = isPositiveFinite(maxHeight) ? maxHeight : Infinity
      if (state.targetHeight == null && remainingMoreCount > 0 && excess < rowHeight) {
        const spareIfDropped = rowHeight - excess
        const contentIfDropped = effectiveBaseline - spareIfDropped
        const railFloor = isPositiveFinite(minHeight) ? Math.min(minHeight, baselineHeight) : 0
        if (
          neededHeight <= roomLimit &&
          (spareIfDropped >= rowHeight / 2 || contentIfDropped < railFloor)
        ) {
          return makeState(sig, promoted, 'shrink', true, neededHeight)
        }
      } else if (
        state.targetHeight != null &&
        neededHeight <= roomLimit &&
        neededHeight - baselineHeight <= rowHeight
      ) {
        return makeState(sig, promoted, 'shrink', true, neededHeight)
      }
    }
    const drop = shrinkStep(promoted, excess, rowHeight)
    const nextCount = Math.max(0, promoted - drop)
    return makeState(
      sig,
      nextCount,
      nextCount <= 0 && !adaptHeight ? 'done' : 'shrink',
      adaptHeight,
      null,
    )
  }

  if (adaptHeight && state.targetHeight != null) {
    if (remainingMoreCount === 0) {
      if (spareHeight > 0) {
        const tightened = Math.max(0, Math.floor(popHeight - spareHeight))
        return makeState(
          sig,
          promoted,
          'done',
          true,
          tightened <= baselineHeight ? null : tightened,
        )
      }
      return makeState(sig, promoted, 'done', true, state.targetHeight)
    }
    if (spareHeight > 0) {
      const contentHeight = Math.max(0, Math.floor(popHeight - spareHeight))
      const railFloor = isPositiveFinite(minHeight) ? Math.min(minHeight, baselineHeight) : 0
      if (contentHeight < railFloor && isPositiveFinite(rowHeight)) {
        return adaptLeftoverStep({
          sig,
          promoted,
          remainingMoreCount,
          budget: maxPromotions - promoted,
          spareHeight,
          moreHeight,
          popHeight,
          baselineHeight,
          rowHeight,
          maxHeight,
          minHeight,
        })
      }
      return makeState(sig, promoted, 'done', true, contentHeight > 0 ? contentHeight : null)
    }
    return makeState(sig, promoted, 'done', true, state.targetHeight)
  }

  const step = growStep(
    spareHeight,
    moreHeight,
    remainingMoreCount,
    maxPromotions - promoted,
    rowHeight,
  )
  if (step > 0) {
    return makeState(sig, promoted + step, 'grow', adaptHeight, null)
  }
  if (
    adaptHeight &&
    remainingMoreCount > 0 &&
    spareHeight > 0 &&
    isPositiveFinite(rowHeight) &&
    spareHeight < rowHeight
  ) {
    return adaptLeftoverStep({
      sig,
      promoted,
      remainingMoreCount,
      budget: maxPromotions - promoted,
      spareHeight,
      moreHeight,
      popHeight,
      baselineHeight,
      rowHeight,
      maxHeight,
      minHeight,
    })
  }
  return makeState(sig, promoted, 'done', adaptHeight, null)
}

export interface ModelPickerFillEligibility {
  /** Whether the picker is currently showing the Roles list instead of an agent's models. */
  isRolesView?: boolean
  /** Whether the active model list comes from the user's explicit favorite/pinned models. */
  hasFavorites: boolean
}

/**
 * Whether a model picker may promote leading rows from "More models" into its primary list to fill
 * spare popover height. Disabled in the Roles view and whenever the user has configured explicit
 * favorite models: only the recently used ones of `recentFillIds` then fill the room they leave.
 */
export function shouldFillModelPickerList({
  isRolesView = false,
  hasFavorites,
}: ModelPickerFillEligibility): boolean {
  return !isRolesView && !hasFavorites
}

export interface ResolveModelPickerFillListInput {
  isRolesView: boolean
  useGroupedMenu: boolean
  groupedHasFavorites?: boolean
  flatHasFavorites: boolean
}

/**
 * Resolves `fillList` for a unified model picker that switches between flat and grouped menus.
 */
export function resolveModelPickerFillList({
  isRolesView,
  useGroupedMenu,
  groupedHasFavorites,
  flatHasFavorites,
}: ResolveModelPickerFillListInput): boolean {
  const hasFavorites = useGroupedMenu ? Boolean(groupedHasFavorites) : flatHasFavorites
  return shouldFillModelPickerList({ isRolesView, hasFavorites })
}

/**
 * The models under More models that may fill the room favorites leave: the recently used ones, the
 * latest first.
 */
export function recentFillIds(
  recent: readonly string[],
  more: readonly { id: string; disabled?: boolean }[],
): string[] {
  const open = new Set(more.filter((m) => !m.disabled).map((m) => m.id))
  return [...new Set(recent)].filter((id) => open.has(id))
}

export interface ModelPickerFillPartition<T extends { id: string }> {
  promoted: number
  /** The models that may still be promoted, the next first. */
  candidates: T[]
  visibleModels: T[]
  remainingMore: T[]
}

/**
 * Splits primary and overflow models after applying fill-list promotion.
 * When `fillList` is false, zero models from `more` are promoted regardless of `promotedCount`.
 * With `fillOnly`, only the models it names are promoted, in its order.
 */
export function applyModelPickerFill<T extends { id: string }>(params: {
  models: readonly T[]
  more: readonly T[]
  fillList: boolean
  promotedCount: number
  order?: readonly string[]
  fillOnly?: readonly string[]
}): ModelPickerFillPartition<T> {
  const { models, more, fillList, promotedCount, order, fillOnly } = params
  const pool = fillOnly ? fillOnly.flatMap((id) => more.find((m) => m.id === id) ?? []) : more
  const promoted = fillList ? Math.min(Math.max(0, Math.floor(promotedCount)), pool.length) : 0
  const filled = pool.slice(0, promoted)
  const place = order ? new Map(order.map((id, i) => [id, i])) : null
  const inOrder = (list: readonly T[]): T[] =>
    place
      ? [...list].sort((a, b) => (place.get(a.id) ?? place.size) - (place.get(b.id) ?? place.size))
      : [...list]
  const remainingMore = inOrder(promoted > 0 ? more.filter((m) => !filled.includes(m)) : more)
  return {
    promoted,
    candidates: fillOnly ? pool.slice(promoted) : remainingMore,
    visibleModels: inOrder([...models, ...filled]),
    remainingMore,
  }
}
