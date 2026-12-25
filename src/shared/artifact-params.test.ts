import { describe, expect, it } from 'vitest'
import { commitNumberParam, parseLiveNumberParam, stepNumberParam } from './artifact-params'

describe('tweak number parameter editing (#11343)', () => {
  it('waits to apply while typing intermediate out-of-range digits instead of clamping mid-keystroke', () => {
    // Range 8..96: typing "2" then "4" must not clamp "2" to 8.
    expect(parseLiveNumberParam('2', 8, 96)).toBeNull()
    expect(parseLiveNumberParam('24', 8, 96)).toBe(24)

    // Range 100..2000: typing "4", "45", "450".
    expect(parseLiveNumberParam('4', 100, 2000)).toBeNull()
    expect(parseLiveNumberParam('45', 100, 2000)).toBeNull()
    expect(parseLiveNumberParam('450', 100, 2000)).toBe(450)

    // Above max does not clamp until commit.
    expect(parseLiveNumberParam('999', 8, 96)).toBeNull()
  })

  it('does not coerce empty input or a lone minus sign to 0 while typing', () => {
    expect(parseLiveNumberParam('', 8, 96)).toBeNull()
    expect(parseLiveNumberParam('   ', 8, 96)).toBeNull()
    expect(parseLiveNumberParam('-', -50, 50)).toBeNull()
    expect(parseLiveNumberParam('-.', -50, 50)).toBeNull()
    expect(parseLiveNumberParam('-12', -50, 50)).toBe(-12)
  })

  it('clamps out-of-range values and restores fallback for empty or invalid text on commit', () => {
    expect(commitNumberParam('2', 8, 96, 16)).toBe(8)
    expect(commitNumberParam('999', 8, 96, 16)).toBe(96)
    expect(commitNumberParam('24', 8, 96, 16)).toBe(24)
    expect(commitNumberParam('', 8, 96, 16)).toBe(16)
    expect(commitNumberParam('   ', 8, 96, 16)).toBe(16)
    expect(commitNumberParam('-', -50, 50, -10)).toBe(-10)
    expect(commitNumberParam('-12', -50, 50, 0)).toBe(-12)
    expect(commitNumberParam('-80', -50, 50, 0)).toBe(-50)
  })

  it('steps cleanly by param step within bounds without floating-point drift', () => {
    expect(stepNumberParam('16', 1, 1, 8, 96, 16)).toBe(17)
    expect(stepNumberParam('16', -1, 1, 8, 96, 16)).toBe(15)
    expect(stepNumberParam('96', 1, 1, 8, 96, 16)).toBe(96)
    expect(stepNumberParam('8', -1, 1, 8, 96, 16)).toBe(8)
    expect(stepNumberParam('0.1', 1, 0.2, 0, 1, 0)).toBe(0.3)
    expect(stepNumberParam('', 1, 2, 8, 96, 16)).toBe(18)
  })
})
