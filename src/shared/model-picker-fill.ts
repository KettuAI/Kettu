// Pure state machine for ModelPicker's fill-the-list-first promotion from More models.
// Enforces a monotonic grow -> shrink -> done lifecycle so overshooting popover height or
// late card overflow can never oscillate between promoting and demoting rows.

export type ModelPickerFillPhase = 'grow' | 'shrink' | 'done'

export interface ModelPickerFillState {
  sig: string
  count: number
  phase: ModelPickerFillPhase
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
  /** Measured height (px) of one rendered option row; promotes floor(spare / rowHeight) in one step. */
  rowHeight?: number
  /** Upper bound on promotions per cycle to stay strictly below React's nested update limit. */
  maxPromotions?: number
}

export const MODEL_PICKER_MIN_SPARE_PX = 24
export const MODEL_PICKER_MAX_PROMOTIONS = 20

function growStep(
  spareHeight: number,
  moreHeight: number,
  remainingMoreCount: number,
  budget: number,
  rowHeight?: number,
): number {
  const limit = Math.min(remainingMoreCount, budget)
  if (limit <= 0) return 0
  const hasRowHeight = rowHeight !== undefined && Number.isFinite(rowHeight) && rowHeight > 0
  const reclaim = moreHeight > 0 && Number.isFinite(moreHeight) ? moreHeight : 0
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

function shrinkStep(
  promoted: number,
  popHeight: number,
  baselineHeight: number,
  rowHeight?: number,
): number {
  const excess = popHeight - baselineHeight
  if (excess > 0 && rowHeight !== undefined && Number.isFinite(rowHeight) && rowHeight > 0) {
    return Math.min(promoted, Math.max(1, Math.floor(excess / rowHeight)))
  }
  return Math.min(promoted, 1)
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
    rowHeight,
  } = input
  const maxPromotions = input.maxPromotions ?? MODEL_PICKER_MAX_PROMOTIONS

  if (state.sig !== sig) {
    if (!cardOverflow) {
      const step = growStep(spareHeight, moreHeight, remainingMoreCount, maxPromotions, rowHeight)
      if (step > 0) {
        return { sig, count: step, phase: 'grow' }
      }
    }
    return { sig, count: 0, phase: 'done' }
  }

  if (state.phase === 'done') {
    if (cardOverflow && promoted > 0) {
      return { sig, count: promoted - 1, phase: promoted <= 1 ? 'done' : 'shrink' }
    }
    return null
  }

  const exceeded = popHeight > baselineHeight || cardOverflow

  if (state.phase === 'shrink') {
    if (exceeded && promoted > 0) {
      const drop = shrinkStep(promoted, popHeight, baselineHeight, rowHeight)
      const nextCount = Math.max(0, promoted - drop)
      return { sig, count: nextCount, phase: nextCount <= 0 ? 'done' : 'shrink' }
    }
    return { sig, count: promoted, phase: 'done' }
  }

  // phase === 'grow'
  if (exceeded) {
    const drop = shrinkStep(promoted, popHeight, baselineHeight, rowHeight)
    const nextCount = Math.max(0, promoted - drop)
    return { sig, count: nextCount, phase: nextCount <= 0 ? 'done' : 'shrink' }
  }
  const step = growStep(
    spareHeight,
    moreHeight,
    remainingMoreCount,
    maxPromotions - promoted,
    rowHeight,
  )
  if (step > 0) {
    return { sig, count: promoted + step, phase: 'grow' }
  }
  return { sig, count: promoted, phase: 'done' }
}
