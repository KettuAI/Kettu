import { describe, expect, it } from 'vitest'
import { SHEET_LIMITS } from './artifact-sheet'
import { editedCellText, overCell, shownCellText, typedNumber } from './cell-edit'

describe('editedCellText', () => {
  it('keeps line breaks and outer spaces the edit did not touch', () => {
    expect(editedCellText('ONE\nTWO', 'ONE\nTWOx')).toBe('ONE\nTWOx')
    expect(editedCellText('  a\nb  ', '  a\nbc  ')).toBe('  a\nbc  ')
    expect(editedCellText('A\r\nB\rC ', 'A\nBx\nC ')).toBe('A\r\nBx\rC ')
    expect(editedCellText('A\r\nB', 'A\nB\nC')).toBe('A\r\nB\r\nC')
    expect(editedCellText('A\r\nB', 'AB')).toBe('AB')
    expect(editedCellText('\r\n\r\n', '\n')).toBe('\r\n')
    expect(editedCellText('A\r\nB', '')).toBe('')
  })

  it('gives back the text held when nothing was typed', () => {
    for (const held of ['', ' x ', 'A\r\nB', 'A\rB\n', '=SUM(A1,\r\nB1)']) {
      expect(editedCellText(held, shownCellText(held))).toBe(held)
    }
  })
})

describe('overCell', () => {
  it('tells text and formulas longer than a cell holds', () => {
    const { text, formula } = SHEET_LIMITS
    expect(overCell('x'.repeat(text))).toBeNull()
    expect(overCell('x'.repeat(text + 1))).toEqual({ length: text + 1, max: text })
    expect(overCell('='.padEnd(formula, 'A'))).toBeNull()
    expect(overCell('='.padEnd(formula + 1, 'A'))).toEqual({ length: formula + 1, max: formula })
  })
})

describe('typedNumber', () => {
  it('reads plain numbers and leaves text that a number would change', () => {
    expect(['12', '-0.5', '.5', '1.', '1e3', '0'].map(typedNumber)).toEqual([
      12, -0.5, 0.5, 1, 1000, 0,
    ])
    for (const text of ['', ' 12', '12\n', '007', '+861380000', '9007199254740993', '1,000']) {
      expect(typedNumber(text)).toBeNull()
    }
  })
})
