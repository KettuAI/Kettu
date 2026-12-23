import { describe, expect, it } from 'vitest'
import { hasBypassRange, wrongBypassRanges } from './proxy-bypass'
import { BYPASS_EXAMPLES, WRONG_RANGES } from './proxy-bypass.examples'

describe('address ranges in a bypass list', () => {
  it('names the entries that are no range, and only those', () => {
    const fine = 'localhost, .internal; <local>\n*, [::1]:8080, http://a.example, 10.0.0.0/8:80'
    expect(wrongBypassRanges(`${WRONG_RANGES.join(',')},${fine}`)).toEqual(WRONG_RANGES)
    expect(wrongBypassRanges(fine)).toEqual([])
  })

  it('finds no range in a list of wrong ones', () => {
    expect(hasBypassRange(WRONG_RANGES.join(','))).toBe(false)
    expect(BYPASS_EXAMPLES.some(({ list }) => hasBypassRange(list))).toBe(true)
  })
})
