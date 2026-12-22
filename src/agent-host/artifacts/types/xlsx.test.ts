import ExcelJS from 'exceljs'
import { describe, expect, it } from 'vitest'
import { parseWorkbook, workbookText, type Workbook } from '@shared/artifact-sheet'
import { workbookXlsx, xlsxWorkbook } from './xlsx'

/** The workbook as Excel would hold it, read back from the exported file. */
async function exported(book: Workbook): Promise<Workbook> {
  expect(parseWorkbook(workbookText(book))).toHaveProperty('book')
  return xlsxWorkbook(await workbookXlsx('Test', book))
}

const formula = (cell: unknown) => (cell as { f?: string }).f

describe('workbookXlsx', () => {
  it('exports a sheet under a name Excel keeps for itself', async () => {
    const book = await exported({
      sheets: [
        { name: 'History', cells: { A1: 42 } },
        { name: 'history_', cells: { A1: 7 } },
        {
          name: 'Other',
          cells: {
            A1: '=History!A1+history_!A1',
            A2: '=SUM(History!A1:History!B2)&"History!A1"',
            A3: { f: "='[Book.xlsx]History'!A1+[1]History!A1" },
          },
        },
      ],
    })
    expect(book.sheets.map((s) => s.name)).toEqual(['History_ 2', 'history_', 'Other'])
    const { A1, A2, A3 } = book.sheets[2]!.cells
    expect(formula(A1)).toBe("='History_ 2'!A1+history_!A1")
    expect(formula(A2)).toBe(`=SUM('History_ 2'!A1:'History_ 2'!B2)&"History!A1"`)
    expect(formula(A3)).toBe("='[Book.xlsx]History'!A1+[1]History!A1")
  })

  it('renames sheets past 31 UTF-16 units together with their references', async () => {
    const long = `${'\u{1F600}'.repeat(16)}Sheet`
    const twin = `${'\u{1F600}'.repeat(16)}Twin`
    const chart = { type: 'column', data: 'A1:B3', at: 'D1' } as const
    const book = await exported({
      sheets: [
        { name: long, cells: { A1: 8, B1: 'x', A2: 'y', B2: 1, A3: 'z', B3: 2 }, charts: [chart] },
        { name: twin, cells: { A1: 9 } },
        { name: "It's", cells: { A1: 1 } },
        { name: 'Other', cells: { A1: `='${long}'!A1`, A2: `='${twin}'!A1+'It''s'!A1` } },
      ],
    })
    const [first, second] = book.sheets.map((s) => s.name)
    expect(first).toBe('\u{1F600}'.repeat(15))
    expect(second).toBe(`${'\u{1F600}'.repeat(14)} 2`)
    const { A1, A2 } = book.sheets[3]!.cells
    expect(formula(A1)).toBe(`='${first}'!A1`)
    expect(formula(A2)).toBe(`='${second}'!A1+'It''s'!A1`)
    expect(book.sheets[0]!.charts).toHaveLength(1)
  })
})

describe('xlsxWorkbook', () => {
  it('keeps the fill of empty cells', async () => {
    const file = new ExcelJS.Workbook()
    const sheet = file.addWorksheet('Form')
    const fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } } as const
    sheet.getCell('B1').value = 'label'
    sheet.getCell('A1').fill = fill
    sheet.getCell('C3').fill = fill
    sheet.getCell('D1').font = { bold: true }
    const book = await xlsxWorkbook(new Uint8Array(await file.xlsx.writeBuffer()))
    expect(book.styles).toEqual({ s1: { fill: '#ff0000' } })
    expect(book.sheets[0]!.cells).toEqual({ A1: { s: 's1' }, B1: 'label', C3: { s: 's1' } })
    expect(parseWorkbook(workbookText(book))).toHaveProperty('book')
  })
})
