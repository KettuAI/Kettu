import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import {
  parseSheetResults,
  parseWorkbook,
  resolveCells,
  sheetCsv,
  withResults,
  type Workbook,
} from '@shared/artifact-sheet'
import { readSheetFile } from '../import'
import { workbookXlsx, xlsxWorkbook } from './xlsx'

const BOOK: Workbook = {
  styles: {
    head: {
      bold: true,
      fill: '#f1f3f5',
      border: { bottom: { style: 'medium', color: '#333333' } },
    },
    money: { format: '$#,##0', align: 'right' },
  },
  sheets: [
    {
      name: 'Q4',
      cells: {
        A1: { v: 'Team', s: 'head' },
        B1: { v: 'Oct', s: 'head' },
        A2: 'Desktop',
        B2: 18400,
        A3: 'iOS',
        B3: 9600,
        A4: { v: 'Total', s: { bold: true, italic: true, color: '#1f7a4d' } },
        B4: { f: '=SUM(B2:B3)', v: 28000 },
        A6: 'Notes',
      },
      columns: { A: 132 },
      rows: { '1': 34 },
      merges: ['A6:C6'],
      freeze: { rows: 1, columns: 1 },
      formats: [{ range: 'B2:B4', style: 'money' }],
    },
    { name: 'Notes', cells: { A1: true, B1: 'plain' } },
  ],
}

describe('xlsx', () => {
  it('round-trips values, formulas, styles, merges, sizes and frozen panes', async () => {
    const back = await xlsxWorkbook(await workbookXlsx('Q4 budget', BOOK))
    expect('book' in parseWorkbook(JSON.stringify(back))).toBe(true)
    expect(back.sheets.map((s) => s.name)).toEqual(['Q4', 'Notes'])
    const [q4, notes] = back.sheets
    expect(q4!.merges).toEqual(['A6:C6'])
    expect(q4!.freeze).toEqual({ rows: 1, columns: 1 })
    expect(q4!.columns?.A).toBe(132)
    expect(q4!.rows?.['1']).toBe(34)
    const cells = new Map(resolveCells(back, q4!).map((c) => [`${c.row},${c.col}`, c]))
    expect(cells.get('0,0')).toMatchObject({
      value: 'Team',
      style: {
        bold: true,
        fill: '#f1f3f5',
        border: { bottom: { style: 'medium', color: '#333333' } },
      },
    })
    expect(cells.get('1,1')).toMatchObject({
      value: 18400,
      style: { format: '$#,##0', align: 'right' },
    })
    expect(cells.get('3,1')).toMatchObject({ formula: '=SUM(B2:B3)', value: 28000 })
    expect(cells.get('3,0')).toMatchObject({
      style: { bold: true, italic: true, color: '#1f7a4d' },
    })
    expect(resolveCells(back, notes!).map((c) => c.value)).toEqual([true, 'plain'])
  })

  it('reads a file Excel wrote with dates, shared formulas and rich text', async () => {
    const file = new ExcelJS.Workbook()
    const sheet = file.addWorksheet('Data')
    sheet.getCell('A1').value = new Date(Date.UTC(2026, 0, 2))
    sheet.getCell('A1').numFmt = 'yyyy-mm-dd'
    sheet.getCell('B1').value = { richText: [{ text: 'Hello ' }, { text: 'world' }] }
    sheet.getCell('C1').value = { formula: 'A1+1', result: 46025 } as ExcelJS.CellFormulaValue
    const book = await xlsxWorkbook(new Uint8Array(await file.xlsx.writeBuffer()))
    const cells = resolveCells(book, book.sheets[0]!)
    expect(cells[0]).toMatchObject({ value: 46024, style: { format: 'yyyy-mm-dd' } })
    expect(cells[1]).toMatchObject({ value: 'Hello world' })
    expect(cells[2]).toMatchObject({ formula: '=A1+1', value: 46025 })
  })

  it('imports a CSV or an xlsx file as a sheet and refuses anything else', async () => {
    const csv = await readSheetFile('/tmp/budget.csv', new TextEncoder().encode('a,1\nb,2\n'))
    expect(csv).toMatchObject({
      title: 'budget',
      type: 'sheet',
      files: [{ path: 'workbook.json' }],
    })
    const xlsx = await readSheetFile('/tmp/plan.XLSX', await workbookXlsx('Plan', BOOK))
    expect(xlsx).toMatchObject({ title: 'plan', type: 'sheet' })
    expect(await readSheetFile('/tmp/broken.xlsx', new Uint8Array([1, 2, 3]))).toEqual({
      failed: 'unreadable',
    })
    expect(await readSheetFile('/tmp/page.html', new Uint8Array())).toBeNull()
  })
})

describe('xlsx filters and charts', () => {
  const book: Workbook = {
    sheets: [
      {
        name: "Q4 'plan' and more",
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
          A4: 'Web & more',
          B4: 4200,
          C4: 4300,
        },
        columns: { E: 120 },
        filter: {
          range: 'A1:C4',
          columns: {
            A: { values: ['Desktop', 'Web & more'], blank: true },
            B: {
              rules: [
                { op: '>', value: 1000 },
                { op: '<=', value: 'zz' },
              ],
              and: true,
            },
          },
        },
        charts: [
          { type: 'column', data: 'A1:C4', at: 'E2', title: 'By month' },
          { type: 'bar', data: 'A1:C3', at: 'E20', width: 360, height: 200, legend: false },
          { type: 'line', data: 'A1:C3', at: 'K2', by: 'rows' },
          { type: 'pie', data: 'A1:B4', at: 'K20' },
        ],
      },
      { name: 'Notes', cells: { A1: 'x' }, charts: [{ type: 'area', data: 'A1:B3', at: 'D1' }] },
    ],
  }

  it('round-trips a filter with its criteria and charts as charts', async () => {
    const bytes = await workbookXlsx('Q4', book)
    const back = await xlsxWorkbook(bytes)
    expect('book' in parseWorkbook(JSON.stringify(back))).toBe(true)
    expect(back.sheets[0]!.filter).toEqual(book.sheets[0]!.filter)
    expect(back.sheets[0]!.charts).toEqual(book.sheets[0]!.charts)
    expect(back.sheets[1]!.charts).toEqual(book.sheets[1]!.charts)
  })

  it('hides the rows the filter leaves out, so Excel shows them filtered', async () => {
    const file = new ExcelJS.Workbook()
    await file.xlsx.load((await workbookXlsx('Q4', book)) as unknown as ArrayBuffer)
    const sheet = file.worksheets[0]!
    expect([2, 3, 4].map((n) => sheet.getRow(n).hidden)).toEqual([false, true, false])
    expect(sheet.autoFilter).toBe('A1:C4')
  })

  it('writes computed formula results into exported xlsx and csv when the workbook has none', async () => {
    const raw: Workbook = {
      sheets: [
        {
          name: 'Q4',
          cells: {
            A1: 'Team',
            B1: 'Total',
            A2: 'Desktop',
            B2: 18400,
            A3: 'iOS',
            B3: 9600,
            A4: 'Sum',
            B4: '=SUM(B2:B3)',
          },
        },
      ],
    }
    const worked = parseSheetResults([{ B4: 28000, B2: 99999 }], raw)
    expect(worked).toEqual([{ B4: 28000 }])
    const book = withResults(raw, worked!)
    const bytes = await workbookXlsx('Q4', book)
    const file = new ExcelJS.Workbook()
    await file.xlsx.load(bytes as unknown as ArrayBuffer)
    expect(file.worksheets[0]!.getCell('B4').result).toBe(28000)
    expect(file.worksheets[0]!.getCell('B4').formula).toBe('SUM(B2:B3)')
    const back = await xlsxWorkbook(bytes)
    const total = resolveCells(back, back.sheets[0]!).find((c) => c.row === 3 && c.col === 1)
    expect(total).toMatchObject({ formula: '=SUM(B2:B3)', value: 28000 })
    expect(sheetCsv(book, book.sheets[0]!)).toContain('Sum,28000')
  })
})
