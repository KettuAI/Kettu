import { describe, expect, it } from 'vitest'
import {
  MODEL_PICKER_MAX_PROMOTIONS,
  nextModelPickerFillState,
  type ModelPickerFillState,
} from './model-picker-fill'

/** Simulates synchronous useLayoutEffect passes until settled or hitting React's update limit. */
function runUntilSettled(
  moreCount: number,
  measure: (promoted: number) => {
    spareHeight: number
    popHeight: number
    baselineHeight: number
    cardOverflow: boolean
    rowHeight?: number
  },
  initial: ModelPickerFillState = { sig: '', count: 0, phase: 'done' },
  sig = 'open1:omp',
  maxSteps = 45,
): { state: ModelPickerFillState; steps: number } {
  let state = initial
  let steps = 0
  while (steps < maxSteps) {
    const promoted = state.sig === sig ? Math.min(state.count, moreCount) : 0
    const remainingMoreCount = Math.max(0, moreCount - promoted)
    const m = measure(promoted)
    const next = nextModelPickerFillState({
      state,
      sig,
      promoted,
      remainingMoreCount,
      ...m,
    })
    if (next === null) return { state, steps }
    state = next
    steps += 1
  }
  throw new Error(`Exceeded ${maxSteps} fill transitions without converging (infinite loop)`)
}

describe('nextModelPickerFillState', () => {
  it('converges without oscillating when promoting >= 2 tall rows overshoots baseline height (#5636)', () => {
    // Reproduces OMP's multi-provider model picker: 40 models in More, ~48px rows, 88px initial spare.
    // At promoted = 1, spare is 40px (>= 24px threshold) so it tries promoted = 2;
    // at promoted = 2, total height exceeds baseline by 8px, which previously oscillated 2 <-> 1.
    const rowHeight = 48
    const baselineHeight = 400
    const initialSpare = 88

    const result = runUntilSettled(40, (promoted) => {
      const used = promoted * rowHeight
      const spareHeight = Math.max(0, initialSpare - used)
      const popHeight = baselineHeight + Math.max(0, used - initialSpare)
      return { spareHeight, popHeight, baselineHeight, cardOverflow: false }
    })

    expect(result.state).toEqual({ sig: 'open1:omp', count: 1, phase: 'done' })
    expect(result.steps).toBeLessThan(10)
  })

  it('shrinks monotonically without re-growing when late cardOverflow occurs after settling', () => {
    // Suppose 3 rows were promoted, then tight viewport clamping forces cardOverflow until <= 1 row,
    // even while spareHeight stays >= 24px once overflow clears at count = 1.
    const settled: ModelPickerFillState = { sig: 'open1:omp', count: 3, phase: 'done' }
    const result = runUntilSettled(
      20,
      (promoted) => ({
        spareHeight: promoted <= 1 ? 30 : 0,
        popHeight: 360,
        baselineHeight: 360,
        cardOverflow: promoted > 1,
      }),
      settled,
    )

    expect(result.state).toEqual({ sig: 'open1:omp', count: 1, phase: 'done' })
    expect(result.steps).toBeLessThan(10)
  })

  it('promotes cleanly when every promoted row fits within spare height', () => {
    // 3 rows fit cleanly (3 * 36 = 108 <= 120, leaving 12px < 24px spare).
    const result = runUntilSettled(10, (promoted) => ({
      spareHeight: Math.max(0, 120 - promoted * 36),
      popHeight: 420,
      baselineHeight: 420,
      cardOverflow: false,
    }))

    expect(result.state).toEqual({ sig: 'open1:omp', count: 3, phase: 'done' })
    expect(result.steps).toBeLessThan(10)
  })

  it('stops within the promotion safety bound even if spareHeight never decreases', () => {
    const result = runUntilSettled(100, () => ({
      spareHeight: 100,
      popHeight: 400,
      baselineHeight: 400,
      cardOverflow: false,
    }))

    expect(result.state).toEqual({
      sig: 'open1:omp',
      count: MODEL_PICKER_MAX_PROMOTIONS,
      phase: 'done',
    })
    expect(result.steps).toBeLessThanOrEqual(MODEL_PICKER_MAX_PROMOTIONS + 2)
  })

  it('promotes floor(spare / rowHeight) rows in a single grow step when rowHeight is measured', () => {
    const rowHeight = 36
    const initialSpare = 360

    const result = runUntilSettled(40, (promoted) => ({
      spareHeight: Math.max(0, initialSpare - promoted * rowHeight),
      popHeight: 520,
      baselineHeight: 520,
      cardOverflow: false,
      rowHeight,
    }))

    expect(result.state).toEqual({ sig: 'open1:omp', count: 10, phase: 'done' })
    // 1 step to jump straight to 10 + 1 verification step to settle as done.
    expect(result.steps).toBe(2)
  })

  it('shrinks back cleanly when one-step promotion overshoots due to taller promoted rows', () => {
    const initialSpare = 160
    const baselineHeight = 400
    const actualRowHeight = 44

    const result = runUntilSettled(20, (promoted) => {
      const used = promoted * actualRowHeight
      return {
        spareHeight: Math.max(0, initialSpare - used),
        popHeight: baselineHeight + Math.max(0, used - initialSpare),
        baselineHeight,
        cardOverflow: false,
        // Before promoting, only a 32px row is visible; promoted rows measure 44px.
        rowHeight: promoted === 0 ? 32 : actualRowHeight,
      }
    })

    // 3 * 44 = 132 <= 160 fits; 4 * 44 = 176 overshoots.
    expect(result.state).toEqual({ sig: 'open1:omp', count: 3, phase: 'done' })
    expect(result.steps).toBeLessThanOrEqual(4)
  })
})
