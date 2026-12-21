import { describe, expect, it } from 'vitest'
import { hasMultiHostHeadings, pinsUnderHostHeadings } from './sidebar-pins'

describe('sidebar host headings by arrangement', () => {
  it('shows host headings only with two or more hosts shown By computer', () => {
    expect(hasMultiHostHeadings(null)).toBe(false)
    expect(hasMultiHostHeadings(undefined)).toBe(false)
    expect(hasMultiHostHeadings([])).toBe(false)
    expect(hasMultiHostHeadings([null])).toBe(false)
    expect(hasMultiHostHeadings(['remote-1'])).toBe(false)
    expect(hasMultiHostHeadings([null, 'remote-1'])).toBe(true)
    expect(hasMultiHostHeadings([null, 'remote-1'], true)).toBe(false)
  })

  it('keeps pins under host headings only By computer', () => {
    expect(pinsUnderHostHeadings([null, 'remote-1'], false)).toBe(true)
    expect(pinsUnderHostHeadings([null, 'remote-1'], undefined)).toBe(true)
    expect(pinsUnderHostHeadings([null, 'remote-1'], true)).toBe(false)
    expect(pinsUnderHostHeadings([null], false)).toBe(false)
  })
})
