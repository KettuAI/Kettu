import { describe, expect, it } from 'vitest'
import {
  MODEL_PICKER_MAX_PROMOTIONS,
  applyModelPickerFill,
  recentFillIds,
  nextModelPickerFillState,
  resolveModelPickerFillList,
  shouldFillModelPickerList,
  type ModelPickerFillState,
} from './model-picker-fill'

/** Simulates synchronous useLayoutEffect passes until settled or hitting React's update limit. */
function runUntilSettled(
  moreCount: number,
  measure: (promoted: number) => {
    spareHeight: number
    moreHeight?: number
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

  it('reclaims More models row height when all remaining models fit without it', () => {
    // 135px spare + 30px More row = 165px >= 4 * 40px, so all 4 overflow models promote directly.
    const rowHeight = 40
    const moreRowHeight = 30
    const initialSpare = 135

    const result = runUntilSettled(4, (promoted) => {
      const remaining = 4 - promoted
      const moreVisible = remaining > 0
      const used = promoted * rowHeight - (moreVisible ? 0 : moreRowHeight)
      return {
        spareHeight: Math.max(0, initialSpare - used),
        moreHeight: moreVisible ? moreRowHeight : 0,
        popHeight: 386,
        baselineHeight: 386,
        cardOverflow: used > initialSpare,
        rowHeight,
      }
    })

    expect(result.state).toEqual({ sig: 'open1:omp', count: 4, phase: 'done' })
    expect(result.steps).toBe(2)
  })

  it('keeps More models when remaining models still exceed spare plus reclaimed More row height', () => {
    // 50px spare + 30px More row = 80px < 3 * 40px; only 1 fits while keeping More models visible.
    const rowHeight = 40
    const moreRowHeight = 30
    const initialSpare = 50

    const result = runUntilSettled(3, (promoted) => {
      const remaining = 3 - promoted
      const moreVisible = remaining > 0
      const used = promoted * rowHeight - (moreVisible ? 0 : moreRowHeight)
      return {
        spareHeight: Math.max(0, initialSpare - used),
        moreHeight: moreVisible ? moreRowHeight : 0,
        popHeight: 386,
        baselineHeight: 386,
        cardOverflow: used > initialSpare,
        rowHeight,
      }
    })

    expect(result.state).toEqual({ sig: 'open1:omp', count: 1, phase: 'done' })
    expect(result.steps).toBe(2)
  })

  it('reclaims More models height for a single remaining model', () => {
    // 14px spare + 30px More row = 44px >= 40px row.
    const rowHeight = 40
    const moreRowHeight = 30
    const initialSpare = 14

    const result = runUntilSettled(1, (promoted) => {
      const moreVisible = promoted === 0
      const used = promoted * rowHeight - (moreVisible ? 0 : moreRowHeight)
      return {
        spareHeight: Math.max(0, initialSpare - used),
        moreHeight: moreVisible ? moreRowHeight : 0,
        popHeight: 386,
        baselineHeight: 386,
        cardOverflow: used > initialSpare,
        rowHeight,
      }
    })

    expect(result.state).toEqual({ sig: 'open1:omp', count: 1, phase: 'done' })
    expect(result.steps).toBe(2)
  })

  it('shrinks cleanly if reclaiming More models overshoots due to taller promoted rows', () => {
    // Initial rowHeight estimate is 36px (54 + 30 = 84 >= 72), but promoted rows are 46px (92 - 30 = 62 > 54).
    const initialSpare = 54
    const moreRowHeight = 30
    const actualRowHeight = 46

    const result = runUntilSettled(2, (promoted) => {
      const remaining = 2 - promoted
      const moreVisible = remaining > 0
      const used = promoted * actualRowHeight - (moreVisible ? 0 : moreRowHeight)
      return {
        spareHeight: Math.max(0, initialSpare - used),
        moreHeight: moreVisible ? moreRowHeight : 0,
        popHeight: 386,
        baselineHeight: 386,
        cardOverflow: used > initialSpare,
        rowHeight: promoted === 0 ? 36 : actualRowHeight,
      }
    })

    expect(result.state).toEqual({ sig: 'open1:omp', count: 1, phase: 'done' })
    expect(result.steps).toBeLessThanOrEqual(4)
  })
})

/** Simulates adaptive-height ModelPicker layout passes with CSS baseline height + inline targetHeight. */
function runAdaptiveUntilSettled(
  options: {
    moreCount: number
    baselineHeight?: number
    initialSpare: number
    rowHeight: number | ((promoted: number) => number)
    actualRowHeight?: number | ((index: number) => number)
    moreRowHeight?: number
    maxHeight?: number
    minHeight?: number
    initial?: ModelPickerFillState
  },
  maxSteps = 45,
): {
  state: ModelPickerFillState
  steps: number
  finalPopHeight: number
  finalSpare: number
  finalOverflow: number
} {
  const {
    moreCount,
    baselineHeight = 386,
    initialSpare,
    rowHeight,
    actualRowHeight,
    moreRowHeight = 30,
    maxHeight = 800,
    minHeight = 209,
    initial = { sig: '', count: 0, phase: 'done', targetHeight: null },
  } = options
  const sig = 'open1:pi'
  let state = initial
  let steps = 0

  const measure = (promoted: number, targetHeight: number | null | undefined) => {
    const remaining = Math.max(0, moreCount - promoted)
    const moreVisible = remaining > 0
    const requestedHeight = targetHeight ?? baselineHeight
    const popHeight = Math.min(requestedHeight, maxHeight)
    let promotedTotal = 0
    for (let i = 0; i < promoted; i += 1) {
      promotedTotal +=
        typeof actualRowHeight === 'function'
          ? actualRowHeight(i)
          : (actualRowHeight ?? (typeof rowHeight === 'function' ? rowHeight(promoted) : rowHeight))
    }
    const used = promotedTotal - (moreVisible ? 0 : moreRowHeight)
    const available = initialSpare + (popHeight - baselineHeight)
    const spareHeight = Math.max(0, available - used)
    const overflowHeight = Math.max(0, used - available)
    return {
      remaining,
      popHeight,
      spareHeight,
      overflowHeight,
      cardOverflow: overflowHeight > 1,
      moreHeight: moreVisible ? moreRowHeight : 0,
      rowHeight: typeof rowHeight === 'function' ? rowHeight(promoted) : rowHeight,
    }
  }

  while (steps < maxSteps) {
    const promoted = state.sig === sig ? Math.min(state.count, moreCount) : 0
    const activeTarget = state.sig === sig ? state.targetHeight : null
    const m = measure(promoted, activeTarget)
    const next = nextModelPickerFillState({
      state,
      sig,
      promoted,
      remainingMoreCount: m.remaining,
      spareHeight: m.spareHeight,
      moreHeight: m.moreHeight,
      popHeight: m.popHeight,
      baselineHeight,
      cardOverflow: m.cardOverflow,
      overflowHeight: m.overflowHeight,
      rowHeight: m.rowHeight,
      adaptHeight: true,
      maxHeight,
      minHeight,
    })
    if (next === null) {
      return {
        state,
        steps,
        finalPopHeight: m.popHeight,
        finalSpare: m.spareHeight,
        finalOverflow: m.overflowHeight,
      }
    }
    state = next
    steps += 1
  }
  throw new Error(`Exceeded ${maxSteps} adaptive fill transitions without converging`)
}

describe('nextModelPickerFillState (adaptHeight)', () => {
  it('promotes one more model and grows card by missing px when leftover is at least half a row', () => {
    // Pi with 5 initial models, 26 under More models, 44px two-line rows, 30px leftover (>= 22px).
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 30,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 400,
    })
    expect(result.finalPopHeight).toBe(400)
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBeLessThanOrEqual(3)
  })

  it('promotes one more model at the exact half-row boundary', () => {
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 22,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 408,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('does not promote and shrinks card by leftover when leftover is below half a row', () => {
    // 21px < 22px (half of 44px): keep 0 promoted and shrink popover from 386px to 365px.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 21,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 0,
      phase: 'done',
      targetHeight: 365,
    })
    expect(result.finalPopHeight).toBe(365)
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBe(1)
  })

  it('promotes whole rows first, then grows for remaining leftover >= half a row', () => {
    // 118px spare / 44px = 2 whole rows (88px) + 30px leftover (>= 22px) -> promotes 3, grows +14px.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 118,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 3,
      phase: 'done',
      targetHeight: 400,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBeLessThanOrEqual(4)
  })

  it('promotes whole rows first, then shrinks for remaining leftover < half a row', () => {
    // 104px spare / 44px = 2 whole rows (88px) + 16px leftover (< 22px) -> stays at 2, shrinks -16px.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 104,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 2,
      phase: 'done',
      targetHeight: 370,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBeLessThanOrEqual(3)
  })

  it('does not grow when leftover >= half a row but popover lacks room (--ui-mdpc-room)', () => {
    // Needs 400px to promote 1 more row, but maxHeight is 392px -> shrinks by 30px instead.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 30,
      rowHeight: 44,
      maxHeight: 392,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 0,
      phase: 'done',
      targetHeight: 356,
    })
    expect(result.finalPopHeight).toBe(356)
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('keeps rail height and promotes a row when shrinking would cut into the agent rail', () => {
    // Leftover is 16px (< 22px), so content without spring is 370px, but rail needs 378px.
    // Cannot shrink below 378px; promotes 1 more row and grows card to 414px instead.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 16,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 378,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 414,
    })
    expect(result.finalPopHeight).toBe(414)
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('caps rail floor at baselineHeight when rail already scrolls beyond baseline', () => {
    // Rail has 12 agents (520px > 386px baseline); content is 370px < 386px floor.
    // Promotes 1 row (+28px to 414px) instead of expanding the popover to 520px.
    const result = runAdaptiveUntilSettled({
      moreCount: 26,
      baselineHeight: 386,
      initialSpare: 16,
      rowHeight: 44,
      maxHeight: 760,
      minHeight: 520,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 414,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('keeps default height without shrinking when all remaining models fit', () => {
    // 135px spare + 30px More row = 165px >= 4 * 40px: all 4 promote, More disappears, 5px spare stays.
    const result = runAdaptiveUntilSettled({
      moreCount: 4,
      baselineHeight: 386,
      initialSpare: 135,
      rowHeight: 40,
      moreRowHeight: 30,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 4,
      phase: 'done',
      targetHeight: null,
    })
    expect(result.finalPopHeight).toBe(386)
    expect(result.finalOverflow).toBe(0)
  })

  it('absorbs small overshoot monotonically when taller promoted rows leave >= half a row if dropped', () => {
    // Initial rowHeight estimate 32px promotes 5; actual rows are 44px.
    // 4 * 44 = 176 overflows 160 by 16px (<= 22px half row), so it keeps 4 and grows to 402px.
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 386,
      initialSpare: 160,
      rowHeight: (promoted) => (promoted === 0 ? 32 : 44),
      actualRowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 4,
      phase: 'done',
      targetHeight: 402,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBeLessThanOrEqual(5)
  })

  it('drops overflowing row and shrinks leftover when taller promoted rows leave < half a row', () => {
    // 3 * 44 = 132 leaves 14px spare (< 22px); 4 * 44 = 176 overflows 146 by 30px (> 22px).
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 386,
      initialSpare: 146,
      rowHeight: (promoted) => (promoted === 0 ? 32 : 44),
      actualRowHeight: 44,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 3,
      phase: 'done',
      targetHeight: 372,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
    expect(result.steps).toBeLessThanOrEqual(5)
  })

  it('tightens targetHeight cleanly if the adaptively promoted row is shorter than estimated', () => {
    // Estimates 44px row for 30px spare -> grows to 400px, but actual promoted row is 32px.
    // Tightens targetHeight from 400px to 388px and settles with zero spare.
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 386,
      initialSpare: 30,
      rowHeight: 44,
      actualRowHeight: 32,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 388,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('adjusts targetHeight cleanly if the adaptively promoted row is slightly taller than estimated', () => {
    // Estimates 44px row for 30px spare -> grows to 400px, but actual promoted row is 52px (+8px).
    // Absorbs the 8px into 408px in shrink phase and settles without oscillating.
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 386,
      initialSpare: 30,
      rowHeight: 44,
      actualRowHeight: 52,
      maxHeight: 760,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 408,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })

  it('stays at baseline and allows list scrolling when base models already hit available room', () => {
    // Base models already overflow available room by 20px (initialSpare = -20).
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 300,
      initialSpare: -20,
      rowHeight: 44,
      maxHeight: 300,
      minHeight: 209,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 0,
      phase: 'done',
      targetHeight: null,
    })
    expect(result.finalPopHeight).toBe(300)
    expect(result.finalOverflow).toBe(20)
    expect(result.steps).toBe(1)
  })

  it('shrinks monotonically without re-growing when late cardOverflow occurs after settling', () => {
    const settled: ModelPickerFillState = {
      sig: 'open1:pi',
      count: 3,
      phase: 'done',
      targetHeight: 400,
    }
    // After settling, viewport tightens so only 1 promoted row fits in 360px with 12px spare.
    const result = runAdaptiveUntilSettled({
      moreCount: 20,
      baselineHeight: 360,
      initialSpare: 56,
      rowHeight: 44,
      actualRowHeight: 44,
      maxHeight: 360,
      minHeight: 209,
      initial: settled,
    })

    expect(result.state).toEqual({
      sig: 'open1:pi',
      count: 1,
      phase: 'done',
      targetHeight: 348,
    })
    expect(result.finalSpare).toBe(0)
    expect(result.finalOverflow).toBe(0)
  })
})

describe('shouldFillModelPickerList and resolveModelPickerFillList', () => {
  it('disables fillList when explicit favorite models are configured in flat list (#7454)', () => {
    expect(shouldFillModelPickerList({ hasFavorites: true })).toBe(false)
    expect(shouldFillModelPickerList({ isRolesView: false, hasFavorites: true })).toBe(false)
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: false,
        groupedHasFavorites: false,
        flatHasFavorites: true,
      }),
    ).toBe(false)
  })

  it('disables fillList when explicit favorite models are configured in grouped menu (#7454)', () => {
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: true,
        groupedHasFavorites: true,
        flatHasFavorites: true,
      }),
    ).toBe(false)
    // Provider-only pinned models make groupedHasFavorites true even when flatHasFavorites is false.
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: true,
        groupedHasFavorites: true,
        flatHasFavorites: false,
      }),
    ).toBe(false)
  })

  it('keeps fillList enabled in default unpinned view when not in Roles view', () => {
    expect(shouldFillModelPickerList({ hasFavorites: false })).toBe(true)
    expect(shouldFillModelPickerList({ isRolesView: false, hasFavorites: false })).toBe(true)
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: false,
        groupedHasFavorites: undefined,
        flatHasFavorites: false,
      }),
    ).toBe(true)
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: true,
        groupedHasFavorites: false,
        flatHasFavorites: false,
      }),
    ).toBe(true)
    // If official models are disabled so groupedSplit falls back to unpinned ranking,
    // groupedHasFavorites is false and fillList stays enabled even if stale official pins exist.
    expect(
      resolveModelPickerFillList({
        isRolesView: false,
        useGroupedMenu: true,
        groupedHasFavorites: false,
        flatHasFavorites: true,
      }),
    ).toBe(true)
  })

  it('keeps fillList disabled in Roles view regardless of favorites state', () => {
    expect(shouldFillModelPickerList({ isRolesView: true, hasFavorites: false })).toBe(false)
    expect(shouldFillModelPickerList({ isRolesView: true, hasFavorites: true })).toBe(false)
    expect(
      resolveModelPickerFillList({
        isRolesView: true,
        useGroupedMenu: false,
        groupedHasFavorites: false,
        flatHasFavorites: false,
      }),
    ).toBe(false)
    expect(
      resolveModelPickerFillList({
        isRolesView: true,
        useGroupedMenu: true,
        groupedHasFavorites: false,
        flatHasFavorites: false,
      }),
    ).toBe(false)
  })
})

describe('applyModelPickerFill', () => {
  const favorites = [
    { id: 'gemini-4-neon' },
    { id: 'gemini-helium' },
    { id: 'gemini-pro-orchestrator-neon' },
  ]
  const moreModels = [
    { id: 'claude-opus-5-5' },
    { id: 'claude-sonnet-5-5' },
    { id: 'gemini-carbon' },
    { id: 'gemini-hydrogen' },
    { id: 'gemini-pro-orchestrator-carbon' },
  ]

  it('promotes zero models from More models when hasFavorites is true in flat list (#7454)', () => {
    const fillList = resolveModelPickerFillList({
      isRolesView: false,
      useGroupedMenu: false,
      flatHasFavorites: true,
    })
    expect(fillList).toBe(false)

    const result = applyModelPickerFill({
      models: favorites,
      more: moreModels,
      fillList,
      promotedCount: 2,
    })

    expect(result.promoted).toBe(0)
    expect(result.visibleModels.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-helium',
      'gemini-pro-orchestrator-neon',
    ])
    expect(result.remainingMore.map((m) => m.id)).toEqual(moreModels.map((m) => m.id))
  })

  it('keeps unpinned active model trailing row without promoting More models when hasFavorites is true', () => {
    const withUnpinnedActive = [...favorites, { id: 'gemini-carbon' }]
    const remaining = moreModels.filter((m) => m.id !== 'gemini-carbon')
    const fillList = resolveModelPickerFillList({
      isRolesView: false,
      useGroupedMenu: false,
      flatHasFavorites: true,
    })

    const result = applyModelPickerFill({
      models: withUnpinnedActive,
      more: remaining,
      fillList,
      promotedCount: 3,
    })

    expect(result.promoted).toBe(0)
    expect(result.visibleModels.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-helium',
      'gemini-pro-orchestrator-neon',
      'gemini-carbon',
    ])
    expect(result.remainingMore.map((m) => m.id)).toEqual(remaining.map((m) => m.id))
  })

  it('promotes zero models from More models when hasFavorites is true in grouped menu (#7454)', () => {
    const groupedFavorites = [{ id: 'provider:custom:m1' }, { id: 'gemini-4-neon' }]
    const groupedMore = [{ id: 'provider:custom:m2' }, { id: 'claude-opus-5-5' }]
    const fillList = resolveModelPickerFillList({
      isRolesView: false,
      useGroupedMenu: true,
      groupedHasFavorites: true,
      flatHasFavorites: false,
    })
    expect(fillList).toBe(false)

    const result = applyModelPickerFill({
      models: groupedFavorites,
      more: groupedMore,
      fillList,
      promotedCount: 2,
    })

    expect(result.promoted).toBe(0)
    expect(result.visibleModels.map((m) => m.id)).toEqual(['provider:custom:m1', 'gemini-4-neon'])
    expect(result.remainingMore.map((m) => m.id)).toEqual(['provider:custom:m2', 'claude-opus-5-5'])
  })

  it('promotes leading More models when hasFavorites is false and preserves source order if provided', () => {
    const fillList = resolveModelPickerFillList({
      isRolesView: false,
      useGroupedMenu: true,
      groupedHasFavorites: false,
      flatHasFavorites: false,
    })
    expect(fillList).toBe(true)

    const flatResult = applyModelPickerFill({
      models: favorites,
      more: moreModels,
      fillList,
      promotedCount: 2,
    })
    expect(flatResult.promoted).toBe(2)
    expect(flatResult.visibleModels.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-helium',
      'gemini-pro-orchestrator-neon',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ])
    expect(flatResult.remainingMore.map((m) => m.id)).toEqual([
      'gemini-carbon',
      'gemini-hydrogen',
      'gemini-pro-orchestrator-carbon',
    ])

    const sourceOrder = [
      'claude-opus-5-5',
      'gemini-4-neon',
      'claude-sonnet-5-5',
      'gemini-helium',
      'gemini-pro-orchestrator-neon',
      'gemini-carbon',
      'gemini-hydrogen',
      'gemini-pro-orchestrator-carbon',
    ]
    const orderedResult = applyModelPickerFill({
      models: favorites,
      more: moreModels,
      fillList,
      promotedCount: 2,
      order: sourceOrder,
    })
    expect(orderedResult.promoted).toBe(2)
    expect(orderedResult.visibleModels.map((m) => m.id)).toEqual([
      'claude-opus-5-5',
      'gemini-4-neon',
      'claude-sonnet-5-5',
      'gemini-helium',
      'gemini-pro-orchestrator-neon',
    ])
    expect(orderedResult.remainingMore.map((m) => m.id)).toEqual([
      'gemini-carbon',
      'gemini-hydrogen',
      'gemini-pro-orchestrator-carbon',
    ])
  })

  it('fills under favorites with recently used models only, in their order (#8687)', () => {
    const more = [...moreModels, { id: 'off', disabled: true }]
    const fillOnly = recentFillIds(
      ['gemini-hydrogen', 'gemini-helium', 'off', 'gemini-hydrogen', 'claude-opus-5-5'],
      more,
    )
    expect(fillOnly).toEqual(['gemini-hydrogen', 'claude-opus-5-5'])

    const fill = (promotedCount: number) =>
      applyModelPickerFill({ models: favorites, more, fillList: true, promotedCount, fillOnly })
    expect(fill(1).candidates.map((m) => m.id)).toEqual(['claude-opus-5-5'])
    const full = fill(9)
    expect(full.promoted).toBe(2)
    expect(full.candidates).toEqual([])
    expect(full.visibleModels.map((m) => m.id)).toEqual([
      ...favorites.map((m) => m.id),
      'gemini-hydrogen',
      'claude-opus-5-5',
    ])
    expect(full.remainingMore.map((m) => m.id)).toEqual([
      'claude-sonnet-5-5',
      'gemini-carbon',
      'gemini-pro-orchestrator-carbon',
      'off',
    ])
  })
})
