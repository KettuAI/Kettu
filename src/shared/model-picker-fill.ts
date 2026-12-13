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
  popHeight: number
  baselineHeight: number
  cardOverflow: boolean
  /** Upper bound on promotions per cycle to stay strictly below React's nested update limit. */
  maxPromotions?: number
}

export const MODEL_PICKER_MIN_SPARE_PX = 24
export const MODEL_PICKER_MAX_PROMOTIONS = 20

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
    popHeight,
    baselineHeight,
    cardOverflow,
  } = input
  const maxPromotions = input.maxPromotions ?? MODEL_PICKER_MAX_PROMOTIONS

  if (state.sig !== sig) {
    if (
      !cardOverflow &&
      remainingMoreCount > 0 &&
      spareHeight >= MODEL_PICKER_MIN_SPARE_PX &&
      maxPromotions > 0
    ) {
      return { sig, count: 1, phase: 'grow' }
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
      return { sig, count: promoted - 1, phase: promoted <= 1 ? 'done' : 'shrink' }
    }
    return { sig, count: promoted, phase: 'done' }
  }

  // phase === 'grow'
  if (exceeded) {
    return { sig, count: Math.max(0, promoted - 1), phase: promoted <= 1 ? 'done' : 'shrink' }
  }
  if (
    remainingMoreCount > 0 &&
    spareHeight >= MODEL_PICKER_MIN_SPARE_PX &&
    promoted < maxPromotions
  ) {
    return { sig, count: promoted + 1, phase: 'grow' }
  }
  return { sig, count: promoted, phase: 'done' }
}
