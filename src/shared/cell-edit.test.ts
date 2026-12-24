import { describe, expect, it } from 'vitest'
import { parseCsv, SHEET_LIMITS } from './artifact-sheet'
import { editedCellText, overCell, shownCellText, typedNumber } from './cell-edit'
import { csvOver } from './sheet-csv'

describe('editedCellText', () => {
  it('keeps line breaks and outer spaces the edit did not touch', () => {
    expect(editedCellText('ONE\nTWO', 'ONE\nTWOx')).toBe('ONE\nTWOx')
    expect(editedCellText('  a\nb  ', '  a\nbc  ')).toBe('  a\nbc  ')
    expect(editedCellText('A\r\nB', 'A\nB\nC')).toBe('A\r\nB\r\nC')
    expect(editedCellText('A\r\nB', 'AB')).toBe('AB')
    expect(editedCellText('\r\n\r\n', '\n')).toBe('\r\n')
    expect(editedCellText('A\r\nB', '')).toBe('')
  })

  it('writes an edited cell that mixes line breaks with the one it uses most', () => {
    expect(editedCellText('A\rB\rC\n', 'Z\nB\nC\n\n')).toBe('Z\rB\rC\r\r')
    expect(editedCellText('A\rB\nC\n', 'A\nB\nCx\n')).toBe('A\nB\nCx\n')
    expect(editedCellText('A\rB\r\nC\r\n', 'A\nBx\nC\n')).toBe('A\r\nBx\r\nC\r\n')
    // As many of each: the first.
    expect(editedCellText('A\r\nB\rC ', 'A\nBx\nC ')).toBe('A\r\nBx\r\nC ')
  })

  it('keeps the last blank line typed into a CSV cell that mixes line breaks', () => {
    const csv = '"A\rB\n",x\r\n"C\rD\n",y\r\n'
    const typed = 'Z\nB\n\n'
    const cells = parseCsv(csv).map((row) => row.map((text) => ({ text, formula: null })))
    cells[0]![0] = { text: editedCellText(cells[0]![0]!.text, typed), formula: null }
    const saved = csvOver(csv, cells)
    expect(shownCellText(parseCsv(saved)[0]![0]!)).toBe(typed)
    // The cell nobody edited is as it was.
    expect(saved.endsWith('"C\rD\n",y\r\n')).toBe(true)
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
