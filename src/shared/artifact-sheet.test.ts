import { describe, expect, it } from 'vitest'
import {
  columnIndex,
  columnName,
  compareWorkbooks,
  csvWorkbook,
  groupCells,
  parseCsv,
  parseRange,
  parseWorkbook,
  rangeName,
  resolveCells,
  sheetCsv,
  stylesOf,
  writeCells,
  type CellStyle,
  type Workbook,
} from './artifact-sheet'

const book = (sheets: Workbook['sheets'], styles?: Workbook['styles']): string =>
  JSON.stringify({ ...(styles && { styles }), sheets })

describe('addresses', () => {
  it('names columns past Z', () => {
    expect(columnName(0)).toBe('A')
    expect(columnName(25)).toBe('Z')
    expect(columnName(26)).toBe('AA')
    expect(columnName(701)).toBe('ZZ')
    expect(columnIndex('AA')).toBe(26)
    expect(columnIndex('a')).toBe(-1)
  })

  it('reads ranges with their corners in order', () => {
    expect(parseRange('D6:B4')).toEqual({ r1: 3, c1: 1, r2: 5, c2: 3 })
    expect(parseRange('$B$2')).toEqual({ r1: 1, c1: 1, r2: 1, c2: 1 })
    expect(parseRange('B2:')).toBeNull()
    expect(rangeName({ r1: 3, c1: 1, r2: 5, c2: 3 })).toBe('B4:D6')
  })
})

describe('parseWorkbook', () => {
  it('takes values, formulas, named styles, merges and frozen panes', () => {
    const parsed = parseWorkbook(
      book(
        [
          {
            name: 'Q4',
            cells: { A1: 'Team', B2: 18400, E2: '=SUM(B2:D2)', A9: { v: 'Total', s: 'bold' } },
            columns: { A: 132 },
            rows: { '1': 30 },
            merges: ['A10:C10'],
            freeze: { rows: 1, columns: 1 },
            formats: [{ range: 'B2:E9', style: { format: '$#,##0' } }],
          },
        ],
        { bold: { bold: true } },
      ),
    )
    expect('book' in parsed).toBe(true)
  })

  it('names each field that is wrong', () => {
    const parsed = parseWorkbook(
      book([
        {
          name: 'Bad/name',
          cells: { b2: 1, A1: { v: 1, s: 'missing' }, C3: { s: { color: 'red' } } },
          merges: ['A1:B2', 'B2:C3', 'D4'],
        },
      ]),
    )
    expect('problems' in parsed && parsed.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('sheets[0].name'),
        expect.stringContaining('b2'),
        expect.stringContaining('names the style missing'),
        expect.stringContaining('cells.C3.s.color'),
        expect.stringContaining('merges[1] overlaps'),
        expect.stringContaining('merges[2] is one cell'),
      ]),
    )
  })

  it('refuses repeated sheet names, unknown fields and no sheets', () => {
    expect(
      parseWorkbook(
        book([
          { name: 'A', cells: {} },
          { name: 'a', cells: {} },
        ]),
      ),
    ).toMatchObject({ problems: [expect.stringContaining('repeats')] })
    expect(parseWorkbook('{"sheets": [], "extra": 1}')).toMatchObject({
      problems: expect.arrayContaining([expect.stringContaining('extra')]),
    })
    expect(parseWorkbook('not json')).toMatchObject({ problems: [expect.stringContaining('JSON')] })
  })
})

describe('resolveCells and writeCells', () => {
  it('lays formats under cell styles and writes them back with named styles', () => {
    const parsed = parseWorkbook(
      book(
        [
          {
            name: 'S',
            cells: { A1: { v: 'x', s: 'head' }, B1: '=A1', B2: 3 },
            formats: [{ range: 'A1:B1', style: { fill: '#EEE' } }],
          },
        ],
        { head: { bold: true } },
      ),
    )
    if (!('book' in parsed)) throw new Error('invalid')
    const cells = resolveCells(parsed.book, parsed.book.sheets[0]!)
    expect(cells[0]).toMatchObject({ value: 'x', style: { fill: '#EEE', bold: true } })
    expect(cells[1]).toMatchObject({ formula: '=A1', style: { fill: '#EEE' } })
    const styles = new Map<string, { name: string; style: CellStyle }>()
    const written = writeCells(cells, styles)
    expect(written).toEqual({
      A1: { v: 'x', s: 's1' },
      B1: { f: '=A1', s: 's2' },
      B2: 3,
    })
    expect(stylesOf(styles)).toEqual({
      s1: { bold: true, fill: '#eeeeee' },
      s2: { fill: '#eeeeee' },
    })
  })
})

describe('CSV', () => {
  it('reads quoted fields, quotes, line breaks and a BOM', () => {
    expect(parseCsv('﻿a,"b,c","d ""e"""\r\n"f\ng",2\n')).toEqual([
      ['a', 'b,c', 'd "e"'],
      ['f\ng', '2'],
    ])
  })

  it('round-trips a sheet, numbers as numbers', () => {
    const made = csvWorkbook('Team,Oct\nDesktop,18400\n"A, B",-1.5\n', 'budget.csv')
    expect(made.sheets[0]!.cells).toEqual({
      A1: 'Team',
      B1: 'Oct',
      A2: 'Desktop',
      B2: 18400,
      A3: 'A, B',
      B3: -1.5,
    })
    expect(made.sheets[0]!.name).toBe('budget.csv')
    expect(sheetCsv(made, made.sheets[0]!)).toBe('Team,Oct\r\nDesktop,18400\r\n"A, B",-1.5\r\n')
  })

  it('writes a formula as its last value when it has one', () => {
    const made: Workbook = {
      sheets: [{ name: 'S', cells: { A1: 2, B1: { f: '=A1*2', v: 4 }, C1: '=A1' } }],
    }
    expect(sheetCsv(made, made.sheets[0]!)).toBe('2,4,=A1\r\n')
  })
})

describe('compareWorkbooks', () => {
  it('groups changed cells into ranges by sheet', () => {
    const before: Workbook = {
      sheets: [
        { name: 'Q4', cells: { B4: 1, C4: 2, D4: 3, B5: 1, C5: 2, D5: 3, A1: 'x' } },
        { name: 'Notes', cells: { A1: 'same' } },
      ],
    }
    const after: Workbook = {
      sheets: [
        {
          name: 'Q4',
          cells: {
            B4: 9,
            C4: 9,
            D4: 9,
            B5: 9,
            C5: 9,
            D5: 9,
            A1: 'x',
            F9: { v: 1, s: { bold: true } },
          },
        },
        { name: 'Notes', cells: { A1: 'same' } },
        { name: 'New', cells: { A1: 1, C2: 2 } },
      ],
    }
    expect(compareWorkbooks(before, after)).toEqual([
      { sheet: 'Q4', index: 0, range: 'B4:D5', cells: 6 },
      { sheet: 'Q4', index: 0, range: 'F9', cells: 1 },
      { sheet: 'New', index: 2, range: 'A1:C2', cells: 2 },
    ])
  })

  it('counts a style change and a removed cell', () => {
    const before: Workbook = { sheets: [{ name: 'S', cells: { A1: 1, A2: 2 } }] }
    const after: Workbook = {
      sheets: [{ name: 'S', cells: { A1: { v: 1, s: { italic: true } } } }],
    }
    expect(compareWorkbooks(before, after)).toEqual([
      { sheet: 'S', index: 0, range: 'A1:A2', cells: 2 },
    ])
  })

  it('groups an L shape into two rectangles', () => {
    expect(
      groupCells([
        { row: 0, col: 0 },
        { row: 0, col: 1 },
        { row: 1, col: 0 },
      ]).map((g) => rangeName(g.range)),
    ).toEqual(['A1:B1', 'A2'])
  })
})
