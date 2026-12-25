import { describe, expect, it } from 'vitest'
import { parseClockInput } from './clock-input'

describe('parseClockInput', () => {
  it('normalizes valid 24-hour times to HH:mm', () => {
    expect(parseClockInput('8:00')).toBe('08:00')
    expect(parseClockInput('08:00')).toBe('08:00')
    expect(parseClockInput('0800')).toBe('08:00')
    expect(parseClockInput('0:00')).toBe('00:00')
    expect(parseClockInput('0000')).toBe('00:00')
    expect(parseClockInput('23:59')).toBe('23:59')
    expect(parseClockInput('2359')).toBe('23:59')
  })

  it('accepts fullwidth colons and surrounding whitespace', () => {
    expect(parseClockInput('8：00')).toBe('08:00')
    expect(parseClockInput('08：00')).toBe('08:00')
    expect(parseClockInput(' 8:00 ')).toBe('08:00')
    expect(parseClockInput('\t0800\n')).toBe('08:00')
    expect(parseClockInput('  8：05  ')).toBe('08:05')
  })

  it('rejects ambiguous, empty, malformed, and out-of-range inputs', () => {
    expect(parseClockInput('800')).toBeNull()
    expect(parseClockInput('24:00')).toBeNull()
    expect(parseClockInput('2400')).toBeNull()
    expect(parseClockInput('8:60')).toBeNull()
    expect(parseClockInput('0860')).toBeNull()
    expect(parseClockInput('')).toBeNull()
    expect(parseClockInput('   ')).toBeNull()
    expect(parseClockInput('8:5')).toBeNull()
    expect(parseClockInput('8:00:00')).toBeNull()
    expect(parseClockInput('-1:00')).toBeNull()
    expect(parseClockInput('abc')).toBeNull()
  })
})
