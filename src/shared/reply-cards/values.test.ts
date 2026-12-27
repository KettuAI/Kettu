import { describe, expect, it } from 'vitest'
import { formatNumber, isNumeric, toNumber, unitOf, withUnit } from './values'

describe('reply-cards values (#12080)', () => {
  it('parses U+2212 minus and minus before currency symbols', () => {
    expect(toNumber('−12')).toBe(-12)
    expect(toNumber('−12 ms')).toBe(-12)
    expect(toNumber('-$25')).toBe(-25)
    expect(toNumber('−$25')).toBe(-25)
    expect(toNumber('-12')).toBe(-12)
    expect(toNumber('$-25')).toBe(-25)
    expect(toNumber('$−25')).toBe(-25)
    expect(toNumber('-US$25')).toBe(-25)
    expect(toNumber('−HK$25.5')).toBe(-25.5)
    expect(toNumber('-€12.34')).toBe(-12.34)
    expect(toNumber('~−$25')).toBe(-25)
  })

  it('keeps ranges, identifiers, and non-numbers unchanged', () => {
    expect(toNumber('10-20')).toBe(10)
    expect(toNumber('A-12')).toBe(-12)
    expect(toNumber('n/a')).toBeNaN()
    expect(isNumeric('10-20')).toBe(false)
    expect(isNumeric('A-12')).toBe(false)
    expect(isNumeric('n/a')).toBe(false)
    expect(isNumeric('−12')).toBe(true)
    expect(isNumeric('-$25')).toBe(true)
    expect(isNumeric('−$25')).toBe(true)
    expect(isNumeric('-12')).toBe(true)
    expect(isNumeric('-US$25')).toBe(true)
    expect(isNumeric('−HK$25')).toBe(true)
  })

  it('reads leading currency units when no trailing unit is present', () => {
    expect(unitOf('-$25')).toBe('$')
    expect(unitOf('−$25')).toBe('$')
    expect(unitOf('$25')).toBe('$')
    expect(unitOf('$-25')).toBe('$')
    expect(unitOf('-US$25')).toBe('US$')
    expect(unitOf('−€25')).toBe('€')
    expect(unitOf('180 ms')).toBe('ms')
    expect(unitOf('−12 ms')).toBe('ms')
    expect(unitOf('$12k')).toBe('k')
    expect(unitOf('10-20')).toBe('-20')
    expect(unitOf('A-12')).toBe('')
  })

  it('formats currency with the sign before the symbol', () => {
    expect(withUnit('-25', '$')).toBe('-$25')
    expect(withUnit('-12', 'ms')).toBe('-12 ms')
    expect(formatNumber(0.004)).toBe('0')
  })
})
