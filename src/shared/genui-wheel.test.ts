import { describe, expect, it } from 'vitest'
import { buildGenUiBridgeScript } from './genui'
import {
  GENUI_MAX_WHEEL_DELTA_PX,
  GENUI_WHEEL_BRIDGE_SCRIPT,
  normalizeGenUiWheelDelta,
  parseGenUiWheelMessage,
} from './genui-wheel'

describe('genui wheel forwarding protocol (#11444)', () => {
  it('validates wheel bridge messages and rejects malformed or zero-delta payloads', () => {
    expect(
      parseGenUiWheelMessage({
        type: 'wheel',
        deltaX: 0,
        deltaY: 320,
        deltaMode: 0,
        prevented: true,
      }),
    ).toEqual({ deltaX: 0, deltaY: 320, deltaMode: 0, prevented: true })

    expect(
      parseGenUiWheelMessage({
        type: 'wheel',
        deltaX: -12,
        deltaY: 3,
        deltaMode: 1,
      }),
    ).toEqual({ deltaX: -12, deltaY: 3, deltaMode: 1, prevented: false })

    // Unknown deltaMode defaults to pixel mode (0).
    expect(
      parseGenUiWheelMessage({
        type: 'wheel',
        deltaX: 0,
        deltaY: -100,
        deltaMode: 99,
        prevented: false,
      }),
    ).toEqual({ deltaX: 0, deltaY: -100, deltaMode: 0, prevented: false })

    expect(parseGenUiWheelMessage({ type: 'resize', deltaX: 0, deltaY: 100 })).toBeNull()
    expect(parseGenUiWheelMessage({ type: 'wheel', deltaX: 0, deltaY: 0 })).toBeNull()
    expect(parseGenUiWheelMessage({ type: 'wheel', deltaX: Number.NaN, deltaY: 100 })).toBeNull()
    expect(parseGenUiWheelMessage({ type: 'wheel', deltaX: 0, deltaY: Infinity })).toBeNull()
    expect(parseGenUiWheelMessage({ type: 'wheel', deltaX: '10', deltaY: 10 })).toBeNull()
  })

  it('normalizes pixel, line, and page wheel modes and clamps extreme deltas', () => {
    expect(normalizeGenUiWheelDelta({ deltaX: 12, deltaY: -320, deltaMode: 0 }, 500, 800)).toEqual({
      dx: 12,
      dy: -320,
    })

    expect(normalizeGenUiWheelDelta({ deltaX: 2, deltaY: 3, deltaMode: 1 }, 500, 800)).toEqual({
      dx: 32,
      dy: 48,
    })

    expect(normalizeGenUiWheelDelta({ deltaX: 1, deltaY: -1, deltaMode: 2 }, 500, 800)).toEqual({
      dx: 800,
      dy: -500,
    })

    expect(normalizeGenUiWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 0, 0)).toEqual({
      dx: 0,
      dy: 100,
    })

    expect(
      normalizeGenUiWheelDelta({ deltaX: -99999, deltaY: 99999, deltaMode: 0 }, 500, 800),
    ).toEqual({
      dx: -GENUI_MAX_WHEEL_DELTA_PX,
      dy: GENUI_MAX_WHEEL_DELTA_PX,
    })
  })

  it('embeds the non-passive unhandled wheel bridge inside buildGenUiBridgeScript', () => {
    const script = buildGenUiBridgeScript('tok-1', {}, false, { mode: 'dark', vars: {} })
    expect(script).toContain(GENUI_WHEEL_BRIDGE_SCRIPT)
    expect(script).toContain("window.addEventListener('wheel', onWheel, { passive: false })")
    expect(script).toContain("post('wheel'")
    expect(script).toContain('e.defaultPrevented || e.ctrlKey || e.metaKey')
  })
})
