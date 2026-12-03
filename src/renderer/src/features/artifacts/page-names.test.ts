import { describe, expect, it } from 'vitest'
import { isNumberedName, pageChipCount, pageRowLabel } from './page-names'

describe('page names', () => {
  it.each([
    ['2 Session', true],
    ['0 Readme', true],
    ['10 Marketplace', true],
    ['3. Thread', true],
    ['4) Usage', true],
    ['12', true],
    ['  7 Routines', true],
    ['Welcome', false],
    ['2FA setup', false],
    ['3D view', false],
    ['Step 2', false],
    ['', false],
  ])('%j is numbered: %s', (name, numbered) => {
    expect(isNumberedName(name)).toBe(numbered)
  })

  it('counts every page after a numbered name and places an unnumbered one', () => {
    expect(pageChipCount('2 Session', 2, 14)).toEqual({ kind: 'total', count: 14 })
    expect(pageChipCount('Welcome', 0, 4)).toEqual({ kind: 'place', at: 1, count: 4 })
  })

  it('numbers only the rows whose names hold no number', () => {
    expect(pageRowLabel('0 Readme', 0)).toEqual({ number: null, name: '0 Readme' })
    expect(pageRowLabel('Welcome', 2)).toEqual({ number: 3, name: 'Welcome' })
  })
})
