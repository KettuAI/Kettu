import { describe, expect, it } from 'vitest'
import {
  AGY_AUTO_COMPACT_DEFAULT_PERCENT,
  AGY_AUTO_COMPACT_SINCE,
  compactLabel,
  compactSpec,
  compactSteps,
  hostSupportsAgyAutoCompact,
  isAgyAutoCompactThreshold,
  parseCompactValue,
  takesAutoCompact,
  takesKettuAutoCompact,
} from './auto-compact'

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

  it('validates Kettu-triggered Antigravity idle auto-compact thresholds separately from harness specs', () => {
    expect(AGY_AUTO_COMPACT_DEFAULT_PERCENT).toBe(85)
    expect(takesAutoCompact('antigravity')).toBe(false)
    expect(takesKettuAutoCompact('antigravity')).toBe(true)
    expect(takesKettuAutoCompact('antigravity~work')).toBe(true)
    expect(takesKettuAutoCompact('codex')).toBe(false)

    expect(isAgyAutoCompactThreshold(false)).toBe(true)
    expect(isAgyAutoCompactThreshold(10)).toBe(true)
    expect(isAgyAutoCompactThreshold(85)).toBe(true)
    expect(isAgyAutoCompactThreshold(100)).toBe(true)
    expect(isAgyAutoCompactThreshold(9)).toBe(false)
    expect(isAgyAutoCompactThreshold(101)).toBe(false)
    expect(isAgyAutoCompactThreshold(85.5)).toBe(false)
    expect(isAgyAutoCompactThreshold(true)).toBe(false)
    expect(isAgyAutoCompactThreshold(null)).toBe(false)
  })

  it('gates Antigravity idle auto-compact support on remote hosts >= 0.1.109 (#11457)', () => {
    expect(AGY_AUTO_COMPACT_SINCE).toBe('0.1.109')
    expect(hostSupportsAgyAutoCompact('0.1.108', false)).toBe(true)
    expect(hostSupportsAgyAutoCompact('0.1.108', true)).toBe(false)
    expect(hostSupportsAgyAutoCompact('0.1.107', true)).toBe(false)
    expect(hostSupportsAgyAutoCompact('0.1.109', true)).toBe(true)
    expect(hostSupportsAgyAutoCompact('0.1.110', true)).toBe(true)
    expect(hostSupportsAgyAutoCompact('0.0.0', true)).toBe(true)
    expect(hostSupportsAgyAutoCompact(undefined, true)).toBe(true)
  })
})
