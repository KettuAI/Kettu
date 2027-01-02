import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  shownSheetIndex,
  parseWorkbook,
  resolveCells,
  workbookText,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'
import { sheetCsv } from '@shared/sheet-csv'
import { hiddenLines } from '@shared/sheet-lines'
import { officeFileLost } from '../office-summary'
import { workbookXlsx, xlsxWorkbook } from './xlsx'
import { xlsxLosses } from './xlsx-losses'

type Change = (xml: string) => string

/** A file ExcelJS writes, with its parts changed to hold what ExcelJS does not write. */
async function made(
  fill: (sheet: ExcelJS.Worksheet, file: ExcelJS.Workbook) => void,
  parts: Record<string, Change> = {},
): Promise<Uint8Array> {
  const file = new ExcelJS.Workbook()
  fill(file.addWorksheet('Data'), file)
  const zip = await JSZip.loadAsync(await file.xlsx.writeBuffer())
  for (const [name, change] of Object.entries(parts)) {
    const before = await zip.file(name)!.async('string')
    const after = change(before)
    expect(after).not.toBe(before)
    zip.file(name, after)
  }
  return zip.generateAsync({ type: 'uint8array' })
}

const SHEET = 'xl/worksheets/sheet1.xml'
const part = async (bytes: Uint8Array, name: string) =>
  (await JSZip.loadAsync(bytes)).file(name)!.async('string')

/** The file opened, one cell changed as an edit does, saved back and opened again. */
async function savedBack(bytes: Uint8Array) {
  const { book, lost } = await xlsxWorkbook(bytes)
  const edited: Workbook = structuredClone(book)
  edited.sheets[0]!.cells.Z1 = 'edited'
  const checked = parseWorkbook(workbookText(edited))
  if ('problems' in checked) throw new Error(checked.problems.join(' '))
  const written = await workbookXlsx('Test', checked.book)
  const again = await xlsxWorkbook(written)
  // Nothing but the edited cell differs.
  for (const [i, sheet] of edited.sheets.entries()) {
    expect(resolveCells(again.book, again.book.sheets[i]!)).toEqual(resolveCells(edited, sheet))
  }
  return { book, lost, written, again: again.book }
}

const hides = ({ name, hidden, hiddenRows, hiddenColumns }: WorkbookSheet) => ({
  ...{ name, hidden, hiddenRows, hiddenColumns },
})

const grid = (sheet: ExcelJS.Worksheet) => {
  for (let r = 1; r <= 12; r++) sheet.getRow(r).values = [`r${r}`, r, r * 2, r * 3, r * 4]
}

describe('what an .xlsx file hides', () => {
  it('is hidden still after saving back', async () => {
    const bytes = await made((sheet, file) => {
      grid(sheet)
      for (const r of [2, 3, 5]) sheet.getRow(r).hidden = true
      sheet.getRow(20).height = 15
      sheet.getRow(20).hidden = true
      sheet.getColumn(2).hidden = true
      sheet.getColumn(4).hidden = true
      sheet.getColumn(4).width = 30
      sheet.getColumn(9).hidden = true
      file.addWorksheet('Notes', { state: 'hidden' }).getCell('A1').value = 'x'
      file.addWorksheet('Rates', { state: 'veryHidden' }).getCell('A1').value = 0.2
    })
    const { book, lost, again, written } = await savedBack(bytes)
    expect(lost).toEqual([])
    expect(book.sheets.map(hides)).toEqual([
      {
        name: 'Data',
        hidden: undefined,
        hiddenRows: ['2:3', '5', '20'],
        hiddenColumns: ['B', 'D', 'I'],
      },
      { name: 'Notes', hidden: true },
      { name: 'Rates', hidden: 'very' },
    ])
    expect(again.sheets.map(hides)).toEqual(book.sheets.map(hides))
    expect(again.sheets[0]!.columns?.D).toBe(book.sheets[0]!.columns?.D)
    const file = new ExcelJS.Workbook()
    await file.xlsx.load(written as unknown as ArrayBuffer)
    expect(file.worksheets.map((sheet) => sheet.state)).toEqual(['visible', 'hidden', 'veryHidden'])
    expect([2, 3, 4, 5].map((r) => !!file.worksheets[0]!.getRow(r).hidden)).toEqual([
      ...[true, true, false, true],
    ])
  })

  it('takes rows and columns of no size as hidden', async () => {
    const bytes = await made(grid, {
      [SHEET]: (xml) =>
        xml
          .replace('<row r="4"', '<row r="4" ht="0" customHeight="1"')
          .replace(
            '<sheetData>',
            '<cols><col min="3" max="3" width="0" customWidth="1"/></cols>$&',
          ),
    })
    const { again } = await savedBack(bytes)
    expect(hides(again.sheets[0]!)).toMatchObject({ hiddenRows: ['4'], hiddenColumns: ['C'] })
  })

  it('runs to the last row and column when all past the content are hidden', async () => {
    const bytes = await made(
      (sheet) => {
        grid(sheet)
        sheet.getRow(14).height = 15
      },
      {
        [SHEET]: (xml) =>
          xml
            .replace('<sheetFormatPr ', '<sheetFormatPr zeroHeight="1" ')
            .replace('<sheetData>', '<cols><col min="7" max="16384" hidden="1"/></cols>$&')
            .replace('<sheetFormatPr ', '<?note <sheetData >?>$&')
            .replace('<dimension ', '<sheetPr codeName="sheetData"/><!-- <sheetData> -->$&'),
      },
    )
    const { book, lost, again, written } = await savedBack(bytes)
    expect(lost).toEqual([])
    expect(hides(book.sheets[0]!)).toMatchObject({
      hiddenRows: ['13', '15:1048576'],
      hiddenColumns: ['G:XFD'],
    })
    expect(hides(again.sheets[0]!)).toEqual(hides(book.sheets[0]!))
    const xml = await part(written, SHEET)
    expect(xml).toMatch(/<sheetFormatPr [^>]*zeroHeight="1"/)
    expect(xml.match(/<row /g)).toHaveLength(14)
  })

  it.each([
    ['100:1048575', '100:1048576', 99],
    ['20:500000', '20:1048576', 19],
    ['500000:1000000', '10001:1048576', 10_000],
    ['5:10000', '5:10000', 10_000],
  ])('writes %s without a row for each line it hides', async (listed, back, most) => {
    const cells = { A1: 'x', A3: 'y' }
    const written = await workbookXlsx('Test', {
      sheets: [{ name: 'Data', cells, hiddenRows: [listed] }],
    })
    const xml = await part(written, SHEET)
    expect(xml.match(/<row /g)!.length).toBeLessThanOrEqual(most)
    const { book } = await xlsxWorkbook(written)
    expect(book.sheets[0]).toMatchObject({ cells, hiddenRows: [back] })
  })

  it('tells rows hidden by hand from those a filter leaves out', async () => {
    const bytes = await made(
      (sheet) => {
        grid(sheet)
        sheet.autoFilter = 'A1:E6'
        for (const r of [3, 4, 5, 6, 9]) sheet.getRow(r).hidden = true
      },
      {
        [SHEET]: (xml) =>
          xml.replace(
            /<autoFilter ref="A1:E6"\/>/,
            '<autoFilter ref="A1:E6"><filterColumn colId="0"><filters><filter val="r2"/><filter val="r5"/></filters></filterColumn></autoFilter>',
          ),
      },
    )
    const { book, again } = await savedBack(bytes)
    const [sheet] = again.sheets
    // Row 5 passes the filter, so it is hidden by hand.
    expect(sheet!.hiddenRows).toEqual(['5', '9'])
    expect(sheet!.filter).toEqual(book.sheets[0]!.filter)
    const lines = hiddenLines(again, sheet!)
    expect(Array.from({ length: 10 }, (_, r) => lines.row(r))).toEqual([
      ...[false, false, true, true, true, true, false, false, true, false],
    ])
  })

  it('counts a dropped filter between processing instructions on an empty sheet', async () => {
    const zip = new JSZip()
    zip.file(
      SHEET,
      '<worksheet><sheetData/><?probe <!-- ?>' +
        '<autoFilter ref="A1:A2"><filterColumn colId="0"><top10 val="2"/></filterColumn></autoFilter>' +
        '<?probe --> ?></worksheet>',
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const lost = await xlsxLosses(bytes, { charts: 0, filterValues: 1 })
    expect(lost.filters).toBe(1)
  })

  it('counts links after prefixed cells, ignoring markup in cell text', async () => {
    const zip = new JSZip()
    zip.file(
      SHEET,
      '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>' +
        '<![CDATA[</x:sheetData><hyperlink ref="A1"/>]]></x:t></x:is></x:c></x:row></x:sheetData>' +
        '<x:hyperlinks><x:hyperlink ref="A1" location="sheetData!A1"/></x:hyperlinks></x:worksheet>',
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const lost = await xlsxLosses(bytes, { charts: 0, filterValues: 1 })
    expect(lost.links).toBe(1)
  })

  it.each([
    ['<customFilter val="*foo*"/>', 'seafood'],
    ['<customFilter val="*sheetData*"/>', 'sheetDataPro'],
    ['<customFilter val="a?b"/>', 'axb'],
    ['<customFilter operator="notEqual" val="a?b"/>', 'foo'],
  ])('drops only the column containing %s', async (rule, text) => {
    const fill = (sheet: ExcelJS.Worksheet) => {
      sheet.getColumn(1).values = ['ID', 'a~~b', '~*?', '~*x']
      sheet.getColumn(2).values = ['Text', text, 'axb', 'afoo']
      sheet.getColumn(3).values = ['Key', 'a', 'a*', 'a']
      for (const row of [3, 4]) sheet.getRow(row).hidden = true
    }
    const column = (id: number, rules: string) =>
      `<filterColumn colId="${id}"><customFilters>${rules}</customFilters></filterColumn>`
    const filter =
      '<autoFilter ref="A1:C4">' +
      column(0, '<customFilter val="a~~~~b"/><customFilter val="~~~*~?"/>') +
      column(1, `<customFilter val="other"/>${rule}`) +
      column(2, '<customFilter operator="lessThanOrEqual" val="a*"/>') +
      '</autoFilter>'
    const insert = (xml: string) => xml.replace('</sheetData>', `$&${filter}`)
    const { book, lost, again } = await savedBack(await made(fill, { [SHEET]: insert }))
    const sheet = book.sheets[0]!
    expect(lost).toEqual([{ kind: 'filters', count: 1 }])
    expect(Object.keys(sheet.filter?.columns ?? {})).toEqual(['A', 'C'])
    expect(sheet.hiddenRows).toEqual(['3'])
    expect(sheetCsv(book, sheet)).toBe(`ID,Text,Key\r\na~~b,${text},a\r\n`)
    expect(again.sheets[0]!.filter).toEqual(sheet.filter)
  })

  it('opens on a sheet that shows, and refuses a workbook that shows none', async () => {
    const sheets: WorkbookSheet[] = [
      { name: 'Notes', cells: { A1: 'x' }, hidden: true },
      { name: 'Data', cells: { A1: 1 } },
      { name: 'End', cells: {}, hidden: true },
    ]
    const workbook = await part(await workbookXlsx('Test', { sheets }), 'xl/workbook.xml')
    expect(workbook).toContain('activeTab="1"')
    expect([0, 1, 2, 9].map((i) => shownSheetIndex(sheets, i))).toEqual([1, 1, 1, 1])
    const none = parseWorkbook(JSON.stringify({ sheets: [sheets[0], sheets[2]] }))
    expect(none).toEqual({ problems: ['Every sheet is hidden; one at least must show.'] })
  })
})

const HASHED =
  'algorithmName="SHA-512" hashValue="gA1+/z==" saltValue="c2FsdA==" spinCount="100000"'
const guard =
  (more = '', inner = ''): Change =>
  (xml) =>
    xml.replace('</sheetData>', `$&<sheetProtection ${HASHED} sheet="1"${more}/>${inner}`)

describe("an .xlsx file's protection", () => {
  it('keeps protection before a filter that mentions sheetData', async () => {
    const filter =
      '<autoFilter ref="A1:A12"><filterColumn colId="0"><filters><filter val="sheetData"/>' +
      '</filters></filterColumn></autoFilter>'
    const bytes = await made(grid, { [SHEET]: guard('', filter) })
    const { book, lost } = await xlsxWorkbook(bytes)
    expect(book.sheets[0]!.protection).toMatchObject({ sheet: '1' })
    expect(lost).toEqual([])
  })

  it('is written back as it was, with the cells left open', async () => {
    const bytes = await made(
      (sheet, file) => {
        grid(sheet)
        sheet.getCell('B2').protection = { locked: false }
        sheet.getCell('G4').protection = { locked: false }
        sheet.getCell('C3').value = { formula: 'B3*2', result: 6 }
        sheet.getCell('C3').protection = { locked: true, hidden: true }
        file.addWorksheet('Old').getCell('A1').value = 1
      },
      {
        [SHEET]: guard(' objects="1" scenarios="1" formatCells="0" selectLockedCells="1"'),
        'xl/worksheets/sheet2.xml': (xml) =>
          xml.replace('</sheetData>', '$&<sheetProtection password="CC1A" sheet="1"/>'),
        'xl/workbook.xml': (xml) =>
          xml.replace(
            '<sheets>',
            '<workbookProtection lockStructure="1" workbookPassword="AB12"/>$&',
          ),
      },
    )
    const { lost, written } = await savedBack(bytes)
    expect(lost).toEqual([])
    expect(await officeFileLost('a.xlsx', bytes, true)).toEqual([{ kind: 'protection', count: 3 }])
    const protection = /<(?:sheet|workbook)Protection[^>]*>/g
    for (const name of [SHEET, 'xl/worksheets/sheet2.xml', 'xl/workbook.xml']) {
      const was = (await part(bytes, name)).match(protection)
      expect(was).toHaveLength(1)
      expect((await part(written, name)).match(protection)).toEqual(was)
    }
    expect(await part(written, SHEET)).toMatch(/<\/sheetData><sheetProtection/)
    const file = new ExcelJS.Workbook()
    await file.xlsx.load(written as unknown as ArrayBuffer)
    const cell = (name: string) => file.worksheets[0]!.getCell(name).protection
    expect(cell('B2')).toMatchObject({ locked: false })
    expect(cell('G4')).toMatchObject({ locked: false })
    expect(cell('C3')).toMatchObject({ locked: true, hidden: true })
    expect(cell('B3')).toBeUndefined()
  })

  it('counts as left out when it cannot be read in full', async () => {
    const lost = async (fill: (sheet: ExcelJS.Worksheet) => void, change: Change) =>
      officeFileLost('a.xlsx', await made(fill, { [SHEET]: change }))
    const one = [{ kind: 'protection', count: 1 }]
    const ranges =
      '<protectedRanges><protectedRange password="CC1A" sqref="A1:A3" name="In"/></protectedRanges>'
    expect(await lost(grid, guard('', ranges))).toEqual(one)
    expect(await lost(grid, guard(' other="1"'))).toEqual(one)
    const open = (sheet: ExcelJS.Worksheet) => {
      grid(sheet)
      sheet.getColumn(8).protection = { locked: false }
    }
    expect(await lost(open, guard())).toEqual(one)
    expect(await lost(grid, guard())).toEqual([])
    const book = await made(grid, {
      'xl/workbook.xml': (xml) =>
        xml.replace('<workbookPr', '<fileSharing userName="a" reservationPassword="CC1A"/>$&'),
    })
    expect(await officeFileLost('a.xlsx', book)).toEqual(one)
  })

  it('takes no other attribute from a workbook', () => {
    const book = (protection: object) =>
      parseWorkbook(JSON.stringify({ sheets: [{ name: 'S', cells: {}, protection }] }))
    expect(book({ sheet: '1' })).toHaveProperty('book')
    expect(book({ sheet: '1"/><x' })).toHaveProperty('problems')
    expect(book({ onload: '1' })).toHaveProperty('problems')
  })
})
