import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { parseWorkbook, workbookText, type Workbook } from '@shared/artifact-sheet'
import { workbookXlsx, xlsxWorkbook } from './xlsx'

/** The workbook as Excel would hold it, read back from the exported file. */
async function exported(book: Workbook): Promise<Workbook> {
  expect(parseWorkbook(workbookText(book))).toHaveProperty('book')
  return xlsxWorkbook(await workbookXlsx('Test', book))
}

/**
 * An .xlsx file of the workbook with each sheet in `names` under the name given there, which may be
 * longer than Excel takes. A text that reads as one of the short names changes too.
 */
async function named(book: Workbook, names: Record<string, string>): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(await workbookXlsx('Test', book))
  for (const file of Object.values(zip.files)) {
    if (!/^xl\/(workbook|worksheets\/\w+|charts\/\w+)\.xml$/.test(file.name)) continue
    let xml = await file.async('string')
    for (const [short, long] of Object.entries(names)) {
      const inFormula = file.name === 'xl/workbook.xml' ? long : long.replaceAll("'", "''")
      xml = xml.replaceAll(short, () => inFormula)
    }
    zip.file(file.name, xml)
  }
  return zip.generateAsync({ type: 'uint8array' })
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

  it('shortens sheet names past 31 UTF-16 units and keeps them unique', async () => {
    const smile = '\u{1F600}'
    const names = {
      Aaa: 'Quarterly revenue by region and product',
      Bbb: 'QUARTERLY REVENUE BY REGION AND COUNTRY',
      Ccc: `${smile.repeat(16)}A`,
      Ddd: `${smile.repeat(16)}B`,
    }
    const cells = { A1: 1 }
    const book = await xlsxWorkbook(
      await named(
        {
          sheets: [
            ...Object.keys(names).map((name) => ({ name, cells })),
            { name: 'quarterly revenue by region a 2', cells },
          ],
        },
        names,
      ),
    )
    expect(book.sheets.map((s) => s.name)).toEqual([
      'Quarterly revenue by region and',
      'QUARTERLY REVENUE BY REGION A 3',
      smile.repeat(15),
      `${smile.repeat(14)} 2`,
      'quarterly revenue by region a 2',
    ])
    expect(parseWorkbook(workbookText(book))).toHaveProperty('book')
  })

  it('has formulas and charts follow a shortened sheet name', async () => {
    const chart = { type: 'column', data: 'A1:B3', at: 'D1' } as const
    const long = "The team's plan for the whole of next year"
    const plain = 'Consolidated_results_of_every_region'
    const book = await xlsxWorkbook(
      await named(
        {
          sheets: [
            {
              name: 'Aaa',
              cells: { A1: 8, B1: 'x', A2: 'y', B2: 1, A3: 'z', B3: 2 },
              charts: [chart],
              filter: { range: 'A1:B3' },
            },
            { name: 'Bbb', cells: { A1: 1 } },
            {
              name: 'Other',
              cells: {
                A1: "='Aaa'!A1+Bbb!A1+Other!B9",
                A2: "=SUM('Aaa:Bbb'!A1)",
                A3: '=SUM(Bbb:Other!A1)+SUM(Bbb!A1:Bbb!B2)',
                A4: '=Bbb!A1&"Bbb!A1"',
                A5: "='[1]Bbb'!A1+[1]Bbb!A1+[1]Jan:Bbb!A1",
              },
            },
          ],
        },
        { Aaa: long, Bbb: plain },
      ),
    )
    const [first, second, other] = book.sheets
    expect(first!.name).toBe("The team's plan for the whole o")
    expect(second!.name).toBe('Consolidated_results_of_every_r')
    const a = "The team''s plan for the whole o"
    const b = second!.name
    const { A1, A2, A3, A4, A5 } = other!.cells
    expect(formula(A1)).toBe(`='${a}'!A1+'${b}'!A1+Other!B9`)
    expect(formula(A2)).toBe(`=SUM('${a}:${b}'!A1)`)
    expect(formula(A3)).toBe(`=SUM('${b}:Other'!A1)+SUM('${b}'!A1:'${b}'!B2)`)
    expect(formula(A4)).toBe(`='${b}'!A1&"${plain}!A1"`)
    expect(formula(A5)).toBe(`='[1]${plain}'!A1+[1]${plain}!A1+[1]Jan:${plain}!A1`)
    expect(first!.charts).toEqual([chart])
    expect(first!.filter).toEqual({ range: 'A1:B3' })
  })
})
