import { describe, expect, it } from 'vitest'
import { TRAY_LIMIT_KEYS, TRAY_LIMITS_STALE_MS } from '@shared/tray'
import { LimitReads, limitKeys } from './tray-limit-reads'

describe('LimitReads', () => {
  it('lets an account be read from openings at most once every five minutes', () => {
    const reads = new LimitReads()
    expect(reads.take(['a', 'b'], 0)).toEqual(['a', 'b'])
    expect(reads.take(['a', 'b'], 1_000)).toEqual([])
    expect(reads.take(['a', 'c'], 2_000)).toEqual(['c'])
    expect(reads.take(['a', 'b', 'c'], TRAY_LIMITS_STALE_MS - 1)).toEqual([])
    expect(reads.take(['a', 'b', 'c'], TRAY_LIMITS_STALE_MS)).toEqual(['a', 'b'])
    expect(reads.take(['c'], TRAY_LIMITS_STALE_MS + 2_000)).toEqual(['c'])
  })

  it('counts three quick openings as one read per account', () => {
    const reads = new LimitReads()
    const asked = [0, 400, 800].flatMap((at) => reads.take(['a', 'b'], at))
    expect(asked).toEqual(['a', 'b'])
  })

  it('does not hold an account back after the clock is set back', () => {
    const reads = new LimitReads()
    expect(reads.take(['a'], 10 * TRAY_LIMITS_STALE_MS)).toEqual(['a'])
    expect(reads.take(['a'], 0)).toEqual(['a'])
  })
})

describe('limitKeys', () => {
  it('takes a list of short strings, once each', () => {
    expect(limitKeys(['a', 'b', 'a'])).toEqual(['a', 'b'])
    expect(limitKeys([])).toEqual([])
  })

  it('refuses anything else', () => {
    expect(limitKeys('a')).toBeNull()
    expect(limitKeys([1])).toBeNull()
    expect(limitKeys([''])).toBeNull()
    expect(limitKeys(['x'.repeat(TRAY_LIMIT_KEYS.chars + 1)])).toBeNull()
    expect(limitKeys(Array.from({ length: TRAY_LIMIT_KEYS.max + 1 }, (_, i) => `k${i}`))).toBeNull()
  })
})
