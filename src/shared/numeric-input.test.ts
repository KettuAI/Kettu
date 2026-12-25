import { describe, expect, it } from 'vitest'
import {
  commitNumberInput,
  parseFiniteNumber,
  parseLiveNumber,
  resolveGeometryNumber,
  stepNumberInput,
} from './numeric-input'

describe('parseFiniteNumber', () => {
  it('rejects blank, whitespace-only, and non-finite inputs', () => {
    for (const raw of ['', ' ', '\t\n', 'abc', '-', '.', 'NaN', 'Infinity', '-Infinity']) {
      expect(parseFiniteNumber(raw)).toBeNull()
    }
  })

  it('parses zero, negative, and decimal numbers cleanly', () => {
    expect(Object.is(parseFiniteNumber('0'), 0)).toBe(true)
    expect(Object.is(parseFiniteNumber('-0'), 0)).toBe(true)
    expect(parseFiniteNumber('-42')).toBe(-42)
    expect(parseFiniteNumber('12.5')).toBe(12.5)
    expect(parseFiniteNumber(' -3.75 ')).toBe(-3.75)
  })
})

describe('resolveGeometryNumber', () => {
  it('restores rounded fallback on blank or non-numeric input without reporting a change', () => {
    expect(resolveGeometryNumber('', 320)).toEqual({ value: 320, text: '320', changed: false })
    expect(resolveGeometryNumber('   ', 240.4)).toEqual({ value: 240, text: '240', changed: false })
    expect(resolveGeometryNumber('abc', 1280, { min: 64, max: 8000 })).toEqual({
      value: 1280,
      text: '1280',
      changed: false,
    })
    expect(resolveGeometryNumber('', 720, { min: 64, max: 8000 })).toEqual({
      value: 720,
      text: '720',
      changed: false,
    })
  })

  it('commits explicit 0, negative, decimal, and bounded geometry edits', () => {
    expect(resolveGeometryNumber('0', 320)).toEqual({ value: 0, text: '0', changed: true })
    expect(resolveGeometryNumber('-40', 320)).toEqual({ value: -40, text: '-40', changed: true })
    expect(resolveGeometryNumber('120.6', 320)).toEqual({ value: 121, text: '121', changed: true })
    expect(resolveGeometryNumber('320.4', 320)).toEqual({ value: 320, text: '320', changed: false })
    expect(resolveGeometryNumber('0', 1280, { min: 64, max: 8000 })).toEqual({
      value: 64,
      text: '64',
      changed: true,
    })
    expect(resolveGeometryNumber('9999', 1280, { min: 64, max: 8000 })).toEqual({
      value: 8000,
      text: '8000',
      changed: true,
    })
  })
})

describe('parseLiveNumber, commitNumberInput, and stepNumberInput', () => {
  it('defers clamping intermediate digits and empty text while typing', () => {
    expect(parseLiveNumber('', { min: 10, max: 100 })).toBeNull()
    expect(parseLiveNumber('   ', { min: 10, max: 100 })).toBeNull()
    expect(parseLiveNumber('5', { min: 10, max: 100 })).toBeNull()
    expect(parseLiveNumber('150', { min: 10, max: 100 })).toBeNull()
    expect(parseLiveNumber('50', { min: 10, max: 100 })).toBe(50)
    expect(parseLiveNumber('-', { min: -50, max: 50 })).toBeNull()
    expect(parseLiveNumber('-12.5', { min: -50, max: 50 })).toBe(-12.5)
    expect(parseLiveNumber('0')).toBe(0)
    expect(parseLiveNumber('')).toBeNull()
  })

  it('clamps valid numbers into bounds and restores fallback when empty or invalid on commit', () => {
    expect(commitNumberInput('', 25, { min: 10, max: 100 })).toEqual({ value: 25, valid: false })
    expect(commitNumberInput('   ', 25, { min: 10, max: 100 })).toEqual({
      value: 25,
      valid: false,
    })
    expect(commitNumberInput('-', 25, { min: -50, max: 50 })).toEqual({ value: 25, valid: false })
    expect(commitNumberInput('5', 25, { min: 10, max: 100 })).toEqual({ value: 10, valid: true })
    expect(commitNumberInput('250', 25, { min: 10, max: 100 })).toEqual({
      value: 100,
      valid: true,
    })
    expect(commitNumberInput('50.5', 25, { min: 10, max: 100 })).toEqual({
      value: 50.5,
      valid: true,
    })
    expect(commitNumberInput('0', 25)).toEqual({ value: 0, valid: true })
  })

  it('steps without floating-point drift and respects fractional bounds', () => {
    expect(stepNumberInput('25', 1, 1, 25, { min: 10, max: 100 })).toBe(26)
    expect(stepNumberInput('10', -1, 1, 10, { min: 10, max: 100 })).toBe(10)
    expect(stepNumberInput('0.1', 1, 0.2, 0, { min: 0, max: 1 })).toBe(0.3)
    expect(stepNumberInput('', 1, 5, 25, { min: 10, max: 100 })).toBe(30)
    expect(stepNumberInput('1', -1, 1, 1, { min: 0.5, max: 10 })).toBe(0.5)
  })
})
