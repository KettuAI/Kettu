import { describe, expect, it } from 'vitest'
import {
  chartData,
  chartParts,
  columnIndex,
  filteredRows,
  columnName,
  compareWorkbooks,
  csvWorkbook,
  groupCells,
  parseCsv,
  parseRange,
  parseSheetResults,
  parseWorkbook,
  rangeName,
  resolveCells,
  sheetCsv,
  stylesOf,
  withResults,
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

describe('filters and charts', () => {
  const sheet: Workbook['sheets'][number] = {
    name: 'Q4',
    cells: {
      A1: 'Team',
      B1: 'Oct',
      C1: 'Nov',
      A2: 'Desktop',
      B2: 18400,
      C2: 19100,
      A3: 'iOS',
      B3: 9600,
      C3: { f: '=B3+100', v: 9700 },
      A4: 'Web',
      B4: 'n/a',
    },
    filter: { range: 'A1:C4', columns: { B: { rules: [{ op: '>', value: 10000 }] } } },
    charts: [{ type: 'column', data: 'A1:C4', at: 'E2', title: 'By month' }],
  }

  it('takes a filter and charts', () => {
    expect(parseWorkbook(book([sheet]))).toHaveProperty('book')
  })

  it('names what is wrong with a filter or a chart', () => {
    const parsed = parseWorkbook(
      book([
        {
          name: 'Q4',
          cells: {},
          filter: { range: 'A1:C4', columns: { E: { values: ['x'] }, B: { rules: [] } } },
          charts: [
            { type: 'radar', data: 'A1:A4', at: 'e2' } as never,
            { type: 'pie', data: 'A1:B4', at: 'E2', width: 10 },
          ],
        },
      ]),
    )
    expect('problems' in parsed && parsed.problems).toEqual([
      'sheets[0].filter.columns has E, outside A1:C4.',
      'sheets[0].filter.columns.B.rules must be a list of one or two {op, value}.',
      'sheets[0].charts[0].type must be one of column, bar, line, area, pie.',
      'sheets[0].charts[0].data must hold names and at least one value: two rows and two columns or more.',
      'sheets[0].charts[0].at must be a cell such as E2.',
      'sheets[0].charts[1].width must be from 120 to 2000 pixels.',
    ])
  })

  it('hides the rows a filter leaves out, never the header', () => {
    const b: Workbook = { sheets: [sheet] }
    expect(filteredRows(b, sheet)).toEqual([2, 3])
    const byValue = { ...sheet, filter: { range: 'A1:C4', columns: { A: { values: ['iOS'] } } } }
    expect(filteredRows({ sheets: [byValue] }, byValue)).toEqual([1, 3])
    const and = {
      ...sheet,
      filter: {
        range: 'A1:C4',
        columns: {
          C: {
            rules: [
              { op: '>=' as const, value: 9700 },
              { op: '<' as const, value: 19000 },
            ],
            and: true,
          },
        },
      },
    }
    expect(filteredRows({ sheets: [and] }, and)).toEqual([1, 3])
    // A formatted number shows text only a spreadsheet renders, so it is never counted out.
    const shown = {
      ...sheet,
      cells: { ...sheet.cells, B2: { v: 18400, s: { format: '$#,##0' } } },
      filter: { range: 'A1:C4', columns: { B: { values: ['$18,400'] } } },
    }
    expect(filteredRows({ sheets: [shown] }, shown)).toEqual([2, 3])
  })

  it('reads a chart by columns or by rows', () => {
    const b: Workbook = { sheets: [sheet] }
    const values = new Map(resolveCells(b, sheet).map((c) => [`${c.row},${c.col}`, c.value]))
    const at = (c: { row: number; col: number }) => values.get(`${c.row},${c.col}`)
    expect(chartData(sheet.charts![0]!, at)).toEqual({
      categories: ['Desktop', 'iOS', 'Web'],
      series: [
        { name: 'Oct', values: [18400, 9600, null] },
        { name: 'Nov', values: [19100, 9700, null] },
      ],
    })
    const rows = chartData({ type: 'line', data: 'A1:C3', at: 'E2', by: 'rows' }, at)
    expect(rows).toEqual({
      categories: ['Oct', 'Nov'],
      series: [
        { name: 'Desktop', values: [18400, 19100] },
        { name: 'iOS', values: [9600, 9700] },
      ],
    })
    expect(chartData(sheet.charts![0]!, at, new Set([2]))).toEqual({
      categories: ['Desktop', 'Web'],
      series: [
        { name: 'Oct', values: [18400, null] },
        { name: 'Nov', values: [19100, null] },
      ],
    })
    expect(chartParts({ type: 'pie', data: 'B2', at: 'A1' })).toBeNull()
  })

  it('counts a changed chart or filter as a change', () => {
    const before: Workbook = { sheets: [sheet] }
    const chart: Workbook = {
      sheets: [{ ...sheet, charts: [{ ...sheet.charts![0]!, type: 'line' }] }],
    }
    expect(compareWorkbooks(before, chart)).toEqual([
      { sheet: 'Q4', index: 0, range: 'E2', cells: 1 },
    ])
    const filter: Workbook = { sheets: [{ ...sheet, filter: undefined }] }
    expect(compareWorkbooks(before, filter)).toEqual([
      { sheet: 'Q4', index: 0, range: 'A1', cells: 0 },
    ])
  })
})

describe('formula results', () => {
  const totals: Workbook = {
    sheets: [
      {
        name: 'Q4',
        cells: {
          A1: 'Total',
          B1: 4,
          B2: 6,
          B3: '=SUM(B1:B2)',
          C3: { f: '=B3*2', s: { bold: true } },
        },
      },
      { name: 'Notes', cells: { A1: 'none' } },
    ],
  }

  it('keeps only the formula cells and plain values of what a viewer reports', () => {
    const results = parseSheetResults(
      [{ B3: 10, C3: 20, A1: 'not a formula', B1: 99, Z9: 1 }, { A1: 5 }],
      totals,
    )
    expect(results).toEqual([{ B3: 10, C3: 20 }, {}])
    expect(parseSheetResults([{ B3: Infinity, C3: { html: '<b>' } }], totals)).toEqual([{}, {}])
    expect(parseSheetResults([{ B3: 'x'.repeat(40_000) }], totals)).toEqual([{}, {}])
    expect(parseSheetResults({ B3: 10 }, totals)).toBeNull()
    expect(parseSheetResults([{}, {}, {}], totals)).toBeNull()
  })

  it("writes each result as its formula cell's last value, keeping its style", () => {
    const out = withResults(totals, [{ B3: 10, C3: 20 }, {}])
    expect(out.sheets[0]!.cells).toEqual({
      A1: 'Total',
      B1: 4,
      B2: 6,
      B3: { f: '=SUM(B1:B2)', v: 10 },
      C3: { f: '=B3*2', s: { bold: true }, v: 20 },
    })
    expect(out.sheets[1]).toBe(totals.sheets[1])
    const cells = resolveCells(out, out.sheets[0]!)
    expect(cells.find((c) => c.row === 2 && c.col === 1)).toMatchObject({
      value: 10,
      formula: '=SUM(B1:B2)',
    })
    expect(sheetCsv(out, out.sheets[0]!)).toContain('10')
  })
})
