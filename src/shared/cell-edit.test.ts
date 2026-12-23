import { describe, expect, it } from 'vitest'
import { editedCellText, shownCellText, typedNumber } from './cell-edit'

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
