import { describe, expect, it } from 'vitest'
import {
  MODEL_PICKER_MORPH_EPSILON_PX,
  planTriggerWidthMorph,
  shouldRecordTriggerWidth,
} from './model-picker-morph'

describe('planTriggerWidthMorph', () => {
  it('seeds the initial resting width on first mount without animating', () => {
    let measured = false
    const plan = planTriggerWidthMorph({
      prevKey: undefined,
      nextKey: 'codex|gpt-5|high',
      reducedMotion: false,
      lastWidth: 0,
      currentWidth: 164,
      measureTargetWidth: () => {
        measured = true
        return 164
      },
    })

    expect(plan).toEqual({ kind: 'seed', nextWidth: 164 })
    expect(measured).toBe(false)
  })

  it('returns noop when triggerMorphKey is unchanged', () => {
    const plan = planTriggerWidthMorph({
      prevKey: 'codex|gpt-5|high',
      nextKey: 'codex|gpt-5|high',
      reducedMotion: false,
      lastWidth: 164,
      currentWidth: 164,
      measureTargetWidth: () => 200,
    })

    expect(plan).toEqual({ kind: 'noop' })
  })

  it('animates when width delta reaches or exceeds 1px', () => {
    const plan = planTriggerWidthMorph({
      prevKey: 'codex|gpt-5|medium',
      nextKey: 'codex|gpt-5|high',
      reducedMotion: false,
      lastWidth: 164,
      currentWidth: 164,
      measureTargetWidth: () => 148,
    })

    expect(plan).toEqual({ kind: 'animate', from: 164, to: 148 })
  })

  it('resets morph state on early return when |to - from| < 1 so data-morph cannot stick', () => {
    // Regression for #6658: if a second trigger key change arrives mid-morph and resolves to
    // essentially the same width (|to - from| < 1), returning reset clears data-morph and
    // morphingRef so ResizeObserver resumes tracking the real trigger width.
    const plan = planTriggerWidthMorph({
      prevKey: 'codex|gpt-5|high',
      nextKey: 'codex|gpt-5|xhigh',
      reducedMotion: false,
      lastWidth: 148,
      currentWidth: 160,
      measureTargetWidth: () => 148 + MODEL_PICKER_MORPH_EPSILON_PX - 0.4,
    })

    expect(plan).toEqual({ kind: 'reset', nextWidth: 148.6 })
    expect(shouldRecordTriggerWidth(false, 148.6)).toBe(true)
    expect(shouldRecordTriggerWidth(true, 148.6)).toBe(false)
    expect(shouldRecordTriggerWidth(false, 0)).toBe(false)
  })

  it('resets morph state when reducedMotion is enabled, key is empty, or lastWidth <= 0', () => {
    expect(
      planTriggerWidthMorph({
        prevKey: 'a',
        nextKey: 'b',
        reducedMotion: true,
        lastWidth: 150,
        currentWidth: 132,
        measureTargetWidth: () => 132,
      }),
    ).toEqual({ kind: 'reset', nextWidth: 132 })

    expect(
      planTriggerWidthMorph({
        prevKey: 'a',
        nextKey: '',
        reducedMotion: false,
        lastWidth: 150,
        currentWidth: 132,
        measureTargetWidth: () => 132,
      }),
    ).toEqual({ kind: 'reset', nextWidth: 132 })

    expect(
      planTriggerWidthMorph({
        prevKey: 'a',
        nextKey: 'b',
        reducedMotion: false,
        lastWidth: 0,
        currentWidth: 132,
        measureTargetWidth: () => 132,
      }),
    ).toEqual({ kind: 'reset', nextWidth: 132 })
  })
})
