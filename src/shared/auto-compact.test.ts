import { describe, expect, it } from 'vitest'
import { compactLabel, compactSpec, compactSteps, parseCompactValue } from './auto-compact'

describe('compactLabel', () => {
  it('writes in full a value its short form would round (#9509)', () => {
    expect(compactLabel('window', 128_000)).toBe('128K')
    expect(compactLabel('window', 128_001)).toBe('128001')
    expect(compactLabel('window', 127_960)).toBe('127960')
    expect(compactLabel('trigger', 128_500)).toBe('128.5K')
    expect(compactLabel('trigger', 999_960)).toBe('999960')
    expect(compactLabel('trigger', 1_500_000)).toBe('1.5M')
    expect(compactLabel('trigger', 1_000_001)).toBe('1000001')
    expect(compactLabel('percent', 83.3)).toBe('83.3%')
    expect(compactLabel('percent', 83.33)).toBe('83.33%')
  })

  it('reads back as the same value', () => {
    for (const value of [1_000, 10_050, 128_000, 128_001, 272_100, 999_999, 1_000_000, 1_100_000]) {
      expect(parseCompactValue('trigger', compactLabel('trigger', value))).toBe(value)
    }
  })

  it('keeps the offered steps short', () => {
    expect(
      compactSteps(compactSpec('codex')!).map((step) => compactLabel('trigger', step)),
    ).toEqual(['100K', '128K', '200K', '256K', '272K', '300K', '400K', '500K', '750K', '1M'])
  })
})
