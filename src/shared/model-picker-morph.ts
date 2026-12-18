// Pure transition logic for ModelPicker's trigger width morph.
// Ensures early returns (including |to - from| < 1) always clear any active morph state so
// `data-morph` and `morphingRef` cannot get stuck and leave the cached trigger width stale.

export const MODEL_PICKER_MORPH_EPSILON_PX = 1

export type TriggerWidthMorphPlan =
  | { kind: 'seed'; nextWidth: number }
  | { kind: 'noop' }
  | { kind: 'reset'; nextWidth: number }
  | { kind: 'animate'; from: number; to: number }

export interface TriggerWidthMorphInput {
  prevKey: string | undefined
  nextKey: string | undefined
  reducedMotion: boolean
  lastWidth: number
  currentWidth: number
  /** Natural target width after clearing inline width and hiding exiting swap items. */
  measureTargetWidth: () => number
}

/**
 * Decides how the trigger width morph should react to a `triggerMorphKey` update.
 * Any non-animating early return after a key change emits `reset` so the caller clears
 * inline width, removes `data-morph`, resets `morphingRef`, and updates `lastWidth`.
 */
export function planTriggerWidthMorph(input: TriggerWidthMorphInput): TriggerWidthMorphPlan {
  if (input.prevKey === undefined) {
    return { kind: 'seed', nextWidth: input.currentWidth }
  }
  if (input.prevKey === input.nextKey) {
    return { kind: 'noop' }
  }
  if (!input.nextKey || input.reducedMotion) {
    return { kind: 'reset', nextWidth: input.currentWidth }
  }
  const from = input.lastWidth
  if (from <= 0) {
    return { kind: 'reset', nextWidth: input.currentWidth }
  }
  const to = input.measureTargetWidth()
  if (Math.abs(to - from) < MODEL_PICKER_MORPH_EPSILON_PX) {
    return { kind: 'reset', nextWidth: to }
  }
  return { kind: 'animate', from, to }
}

/** Whether ResizeObserver should update the cached resting width of the trigger. */
export function shouldRecordTriggerWidth(morphing: boolean, measuredWidth: number): boolean {
  return !morphing && measuredWidth > 0
}
