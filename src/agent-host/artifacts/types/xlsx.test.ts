import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { parseWorkbook, SHEET_LIMITS, workbookText, type Workbook } from '@shared/artifact-sheet'
import { sheetCsv } from '@shared/sheet-csv'
import { workbookXlsx, xlsxWorkbook } from './xlsx'

/** The workbook as Excel would hold it, read back from the exported file. */
async function exported(book: Workbook): Promise<Workbook> {
  expect(parseWorkbook(workbookText(book))).toHaveProperty('book')
  return (await xlsxWorkbook(await workbookXlsx('Test', book))).book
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

  it("keeps a filter's $ signs as they are written", async () => {
    const values = ['$&', "$'", '$`', '$$', '$1', '<$&>']
    const cells = Object.fromEntries([
      ['A1', 'Pattern'],
      ['B1', 'Price'],
      ...values.flatMap((value, i) => [
        [`A${i + 2}`, value],
        [`B${i + 2}`, i],
      ]),
    ])
    const filter = {
      range: 'A1:B7',
      columns: { A: { values }, B: { rules: [{ op: '!=', value: "$&$'$$" }] } },
    } as const
    const sheet = { name: 'S', cells, filter } as unknown as Workbook['sheets'][number]
    const charts = [{ type: 'column', data: 'A1:B3', at: 'D1', title: "$& $' $$" } as const]
    const bytes = await workbookXlsx('Test', { sheets: [{ ...sheet, charts }] })
    const read = await xlsxWorkbook(bytes)
    expect(read.book.sheets[0]).toMatchObject({ cells, filter, charts })
    expect(read.lost).toEqual([])
    const xml = await (
      await JSZip.loadAsync(bytes)
    )
      .file('xl/worksheets/sheet1.xml')!
      .async('string')
    expect(xml.match(/<autoFilter/g)).toHaveLength(1)
    expect(xml).toContain('<filter val="$&amp;"/><filter val="$\'"/>')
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
    const { book } = await xlsxWorkbook(new Uint8Array(await file.xlsx.writeBuffer()))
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
    const { book } = await xlsxWorkbook(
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
    const { book } = await xlsxWorkbook(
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

/**
 * The file as Python's openpyxl lays it out: targets from the root, drawings without a namespace
 * prefix, and comments in a folder.
 */
async function likeOpenpyxl(bytes: Uint8Array): Promise<Uint8Array> {
  const from = await JSZip.loadAsync(bytes)
  const to = new JSZip()
  const moved = (name: string) =>
    name.replace(/^xl\/comments(\d+)\.xml$/, 'xl/comments/comment$1.xml')
  for (const file of Object.values(from.files)) {
    if (file.dir) continue
    let xml = await file.async('string')
    if (file.name.startsWith('xl/worksheets/_rels/')) {
      xml = xml.replace(
        /Target="\.\.\/([^"]+)"/g,
        (_, part: string) => `Target="/${moved(`xl/${part}`)}"`,
      )
    }
    if (file.name.startsWith('xl/drawings/') && file.name.endsWith('.xml')) {
      xml = xml.replace(/<(\/?)xdr:/g, '<$1').replace('xmlns:xdr=', 'xmlns=')
    }
    to.file(moved(file.name), xml)
  }
  return to.generateAsync({ type: 'uint8array' })
}

describe('a file laid out as openpyxl writes it', () => {
  it('keeps its charts', async () => {
    const chart = { type: 'column', data: 'A1:B3', at: 'D1' } as const
    const cells = { A1: 'x', B1: 'y', A2: 'North', B2: 1, A3: 'South', B3: 2 }
    const book: Workbook = { sheets: [{ name: 'Rows', cells, charts: [chart] }] }
    const read = await xlsxWorkbook(await likeOpenpyxl(await workbookXlsx('Test', book)))
    expect(read.book.sheets[0]).toMatchObject({ cells, charts: [chart] })
    expect(read.lost).toEqual([])
  })

  it('opens with comments, tables and links, and says what is left out', async () => {
    const file = new ExcelJS.Workbook()
    const sheet = file.addWorksheet('Rows')
    sheet.getCell('A1').value = { text: 'Site', hyperlink: 'https://example.com' }
    sheet.getCell('A2').value = 2
    sheet.getCell('A2').note = 'Check this'
    sheet.addTable({ name: 'T', ref: 'E1', columns: [{ name: 'x' }], rows: [[1]] })
    const bytes = new Uint8Array(await file.xlsx.writeBuffer())
    const read = await xlsxWorkbook(await likeOpenpyxl(bytes))
    expect(read.book.sheets[0]!.cells).toMatchObject({ A1: 'Site', A2: 2, E2: 1 })
    expect(read.lost).toEqual([
      { kind: 'comments', count: 1 },
      { kind: 'links', count: 1 },
      { kind: 'tables', count: 1 },
    ])
  })
})

describe('what xlsxWorkbook says it left out', () => {
  type Fill = (file: ExcelJS.Workbook, sheet: ExcelJS.Worksheet) => void

  async function made(fill: Fill, parts: Record<string, string | ((xml: string) => string)> = {}) {
    const file = new ExcelJS.Workbook()
    fill(file, file.addWorksheet('Rows'))
    const zip = await JSZip.loadAsync(await file.xlsx.writeBuffer())
    for (const [name, part] of Object.entries(parts)) {
      zip.file(name, typeof part === 'string' ? part : part(await zip.file(name)!.async('string')))
    }
    return xlsxWorkbook(await zip.generateAsync({ type: 'uint8array' }))
  }
  const lost = async (...args: Parameters<typeof made>) => (await made(...args)).lost
  const fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } } as const

  it('counts rows and columns past the limits, and none up to them', async () => {
    const kept = await made((_, sheet) => {
      sheet.getCell('A1').value = 'change me'
      sheet.getCell('A10000').value = 'last row'
      sheet.getCell('IV1').value = 'last column'
      // Formatting past them, as whole formatted columns have, is nothing to lose.
      sheet.getCell('A10001').fill = fill
      sheet.getCell('IW1').fill = fill
    })
    expect(kept.lost).toEqual([])
    expect(kept.book.sheets[0]!.cells).toMatchObject({ A10000: 'last row', IV1: 'last column' })
    expect(
      await lost((_, sheet) => {
        sheet.getCell('A10000').value = 'last row'
        sheet.getCell('A10001').value = 'tail record'
      }),
    ).toEqual([{ kind: 'rows', count: 1 }])
    expect(
      await lost((_, sheet) => {
        sheet.getCell('IW1').value = 1
        sheet.getCell('IW2').value = 2
        sheet.getCell('IX2').value = { formula: 'A1+1' }
      }),
    ).toEqual([{ kind: 'columns', count: 2 }])
  })

  it('counts the content a workbook has no place for', async () => {
    const image = Buffer.from('iVBORw0KGgo=', 'base64')
    expect(
      await lost((file, sheet) => {
        sheet.getCell('A1').value = { text: 'Site', hyperlink: 'https://example.com' }
        sheet.getCell('A2').note = 'Check this'
        sheet.getCell('A3').dataValidation = { type: 'list', formulae: ['"a,b"'] }
        sheet.addConditionalFormatting({
          ref: 'B1:B9',
          rules: [{ type: 'expression', priority: 1, formulae: ['B1>1'], style: { fill } }],
        })
        sheet.getCell('C1').value = {
          formula: 'SUM(B1:B2*B1:B2)',
          shareType: 'array',
          ref: 'C1',
        } as ExcelJS.CellValue
        sheet.addTable({ name: 'T', ref: 'E1', columns: [{ name: 'x' }], rows: [[1]] })
        file.definedNames.add('Rows!$B$1:$B$2', 'Total')
        sheet.addImage(
          file.addImage({ buffer: image as unknown as ExcelJS.Buffer, extension: 'png' }),
          'G1:H2',
        )
      }),
    ).toEqual([
      { kind: 'formulas', count: 1 },
      { kind: 'pictures', count: 1 },
      { kind: 'comments', count: 1 },
      { kind: 'links', count: 1 },
      { kind: 'validations', count: 1 },
      { kind: 'conditions', count: 1 },
      { kind: 'tables', count: 1 },
      { kind: 'names', count: 1 },
    ])
  })

  it('counts parts only the file knows', async () => {
    const sheet = 'xl/worksheets/sheet1.xml'
    const drawing =
      '<xdr:wsDr><xdr:sp macro=""><xdr:spPr/></xdr:sp><mc:AlternateContent><mc:Choice>' +
      '<cx:chart r:id="rId1"/></mc:Choice><mc:Fallback><xdr:sp/></mc:Fallback>' +
      '</mc:AlternateContent></xdr:wsDr>'
    expect(
      await lost((_, s) => void (s.getCell('A1').value = 1), {
        'xl/drawings/drawing9.xml': drawing,
        'xl/pivotTables/pivotTable1.xml': '<pivotTableDefinition/>',
        'xl/externalLinks/externalLink1.xml': '<externalLink/>',
        'xl/vbaProject.bin': 'x',
        [sheet]: (xml) =>
          xml.replace(
            '</sheetData>',
            '</sheetData><autoFilter ref="A1:B9"><filterColumn colId="0"><top10 val="3"/>' +
              '</filterColumn><filterColumn colId="1"><filters><filter val="a"/></filters>' +
              '</filterColumn></autoFilter>',
          ),
      }),
    ).toEqual([
      { kind: 'filters', count: 1 },
      { kind: 'charts', count: 1 },
      { kind: 'shapes', count: 1 },
      { kind: 'pivots', count: 1 },
      { kind: 'external', count: 1 },
      { kind: 'macros', count: 1 },
    ])
  })

  it('reads all text of rich cells, linked and inline ones too, and counts what is cut', async () => {
    const runs = (...texts: string[]) => ({ richText: texts.map((text) => ({ text })) })
    const link = (text: unknown) =>
      ({ text, hyperlink: 'https://example.com' }) as unknown as ExcelJS.CellValue
    const read = await made(
      (_, sheet) => {
        sheet.getCell('A1').value = runs('ONE\n', 'TWO')
        sheet.getCell('A2').value = link(runs('Si', 'te'))
        sheet.getCell('A3').value = 'inline'
      },
      {
        'xl/worksheets/sheet1.xml': (xml) =>
          xml.replace(
            /<c r="A3"[^>]*>.*?<\/c>/,
            '<c r="A3" t="inlineStr"><is><r><t>L1\n</t></r><r><t>L2</t></r></is></c>',
          ),
      },
    )
    expect(read.book.sheets[0]!.cells).toMatchObject({ A1: 'ONE\nTWO', A3: 'L1\nL2' })
    expect(JSON.stringify(read.book.sheets[0]!.cells.A2)).toContain('Site')
    const half = 'x'.repeat(20_000)
    const long = await made((_, sheet) => {
      sheet.getCell('A1').value = link(runs(half, half))
    })
    expect(long.lost).toContainEqual({ kind: 'texts', count: 1 })
  })

  it('keeps both lines of a cell through a file, wrapped', async () => {
    const cells = { A1: { v: 'ONE\nTWO', s: 'w' } }
    const book = { styles: { w: { wrap: true } }, sheets: [{ name: 'S', cells }] }
    const file = new ExcelJS.Workbook()
    await file.xlsx.load((await workbookXlsx('Test', book as Workbook)) as unknown as ArrayBuffer)
    const cell = file.worksheets[0]!.getCell('A1')
    expect([cell.value, cell.alignment?.wrapText]).toEqual(['ONE\nTWO', true])
  })

  it('finds nothing lost in an ordinary file or one Kettu wrote', async () => {
    const ordinary = await made((file, sheet) => {
      sheet.getCell('A1').value = { richText: [{ text: 'a', font: { bold: true } }, { text: 'b' }] }
      sheet.getCell('A1').font = { color: { theme: 1 } }
      sheet.getCell('A2').value = { formula: 'SUM(B1:B2)', result: 3 }
      sheet.getCell('A3').value = 'line one\nline two'
      sheet.mergeCells('C1:D1')
      sheet.autoFilter = 'A1:B9'
      sheet.pageSetup.printArea = 'A1:B9'
      sheet.views = [{ state: 'frozen', ySplit: 1 }]
      file.addWorksheet('Notes', { state: 'hidden' }).getCell('A1').value = 'x'
    })
    expect(ordinary.lost).toEqual([])
    expect(ordinary.book.sheets.map((s) => s.hidden)).toEqual([undefined, true])
    const written = await workbookXlsx('Test', {
      sheets: [
        {
          name: 'Data',
          cells: { A1: 'x', B1: 'y', A2: 'a', B2: 1, A3: 'b', B3: 2 },
          filter: { range: 'A1:B3', columns: { A: { values: ['a'] } } },
          charts: [{ type: 'column', data: 'A1:B3', at: 'D1' }],
          merges: ['F1:G1'],
        },
      ],
    })
    expect((await xlsxWorkbook(written)).lost).toEqual([])
  })

  it('preserves native Excel error values distinct from same-text strings across round-trip', async () => {
    const errors = ['#N/A', '#DIV/0!', '#REF!', '#VALUE!', '#NAME?', '#NUM!', '#NULL!'] as const
    const source = new ExcelJS.Workbook()
    const sheet = source.addWorksheet('Data')
    errors.forEach((code, index) => {
      sheet.getCell(`A${index + 1}`).value = { error: code }
    })
    // Same display text as A1, but stored as a plain string cell.
    sheet.getCell('A8').value = '#N/A'
    sheet.getCell('B1').value = { formula: 'ISERROR(A1)', result: true }
    sheet.getCell('B2').value = { formula: '1/0', result: { error: '#DIV/0!' } }
    sheet.getCell('B3').value = { formula: '"#DIV/0!"', result: '#DIV/0!' }

    const initialBytes = new Uint8Array(await source.xlsx.writeBuffer())
    const imported = await xlsxWorkbook(initialBytes)
    expect(imported.lost).toEqual([])
    expect(parseWorkbook(workbookText(imported.book))).toHaveProperty('book')
    expect(imported.book.sheets[0]!.cells.A1).toEqual({ v: '#N/A', error: true })
    expect(imported.book.sheets[0]!.cells.A8).toBe('#N/A')
    expect(imported.book.sheets[0]!.cells.B2).toEqual({
      v: '#DIV/0!',
      f: '=1/0',
      error: true,
    })
    expect(imported.book.sheets[0]!.cells.B3).toEqual({
      v: '#DIV/0!',
      f: '="#DIV/0!"',
    })

    // Edit an unrelated cell and export back to .xlsx.
    const edited: Workbook = structuredClone(imported.book)
    edited.sheets[0]!.cells.C1 = 'note'
    const written = await workbookXlsx('Test', edited)

    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(written as unknown as ArrayBuffer)
    const outSheet = reloaded.worksheets[0]!
    errors.forEach((code, index) => {
      const cell = outSheet.getCell(`A${index + 1}`)
      expect(cell.type).toBe(ExcelJS.ValueType.Error)
      expect(cell.value).toEqual({ error: code })
    })
    expect(outSheet.getCell('A8').type).toBe(ExcelJS.ValueType.String)
    expect(outSheet.getCell('A8').value).toBe('#N/A')
    expect(outSheet.getCell('B1').formula).toBe('ISERROR(A1)')
    expect(outSheet.getCell('B1').result).toBe(true)
    expect(outSheet.getCell('B2').formula).toBe('1/0')
    expect(outSheet.getCell('B2').result).toEqual({ error: '#DIV/0!' })
    expect(outSheet.getCell('B3').formula).toBe('"#DIV/0!"')
    expect(outSheet.getCell('B3').result).toBe('#DIV/0!')
    expect(outSheet.getCell('C1').value).toBe('note')

    const xml = await (
      await JSZip.loadAsync(written)
    )
      .file('xl/worksheets/sheet1.xml')!
      .async('string')
    expect(xml).toContain('<c r="A1" t="e"><v>#N/A</v></c>')
    expect(xml).toMatch(/<c r="A8" t="s">/)
    expect(xml).toContain('<c r="B2" t="e"><f>1/0</f><v>#DIV/0!</v></c>')
    expect(xml).toContain('<c r="B3" t="str"><f>&quot;#DIV/0!&quot;</f><v>#DIV/0!</v></c>')
  })

  it('preserves 256-char multi-select filter values across CSV export and XLSX write-back (#13405)', async () => {
    const long256 = 'a'.repeat(256)
    const read = await made(
      (_, sheet) => {
        sheet.getCell('A1').value = 'Code'
        sheet.getCell('A2').value = long256
        sheet.getCell('A3').value = '12'
        sheet.getCell('A4').value = 'other'
        sheet.getRow(4).hidden = true
      },
      {
        'xl/worksheets/sheet1.xml': (xml) =>
          xml.replace(
            '</sheetData>',
            `</sheetData><autoFilter ref="A1:A4"><filterColumn colId="0"><filters><filter val="12"/><filter val="${long256}"/></filters></filterColumn></autoFilter>`,
          ),
      },
    )
    expect(read.lost).toEqual([])
    expect(read.book.sheets[0]!.filter).toEqual({
      range: 'A1:A4',
      columns: { A: { values: ['12', long256] } },
    })
    expect(parseWorkbook(workbookText(read.book))).toHaveProperty('book')

    const edited: Workbook = structuredClone(read.book)
    edited.sheets[0]!.cells.D1 = 'edit'
    expect(sheetCsv(edited, edited.sheets[0]!)).toBe(`Code,,,edit\r\n${long256},,,\r\n12,,,\r\n`)

    const written = await workbookXlsx('Test', edited)
    const xml = await (
      await JSZip.loadAsync(written)
    )
      .file('xl/worksheets/sheet1.xml')!
      .async('string')
    expect(xml).toContain(
      `<autoFilter ref="A1:A4"><filterColumn colId="0"><filters><filter val="12"/><filter val="${long256}"/></filters></filterColumn></autoFilter>`,
    )
    expect(xml).not.toMatch(/<row r="2"[^>]*hidden="1"/)
    expect(xml).not.toMatch(/<row r="3"[^>]*hidden="1"/)
    expect(xml).toMatch(/<row r="4"[^>]*hidden="1"/)
  })

  it('reports filter loss and avoids re-hiding visible rows when filter criteria exceed supported limits (#13405)', async () => {
    const overLimit = 'a'.repeat(SHEET_LIMITS.filterValue + 1)
    const overLong = await made(
      (_, sheet) => {
        sheet.getCell('A1').value = 'Code'
        sheet.getCell('A2').value = 'matched-long'
        sheet.getCell('A3').value = '12'
        sheet.getCell('A4').value = 'hidden-row'
        sheet.getRow(4).hidden = true
      },
      {
        'xl/worksheets/sheet1.xml': (xml) =>
          xml.replace(
            '</sheetData>',
            `</sheetData><autoFilter ref="A1:A4"><filterColumn colId="0"><filters><filter val="12"/><filter val="${overLimit}"/></filters></filterColumn></autoFilter>`,
          ),
      },
    )
    expect(overLong.lost).toEqual([{ kind: 'filters', count: 1 }])
    expect(overLong.book.sheets[0]!.filter).toEqual({ range: 'A1:A4' })
    expect(sheetCsv(overLong.book, overLong.book.sheets[0]!)).toBe('Code\r\nmatched-long\r\n12\r\n')
    const overLongXml = await (
      await JSZip.loadAsync(await workbookXlsx('Test', overLong.book))
    )
      .file('xl/worksheets/sheet1.xml')!
      .async('string')
    expect(overLongXml).not.toMatch(/<row r="2"[^>]*hidden="1"/)
    expect(overLongXml).not.toMatch(/<row r="3"[^>]*hidden="1"/)
    expect(overLongXml).toMatch(/<row r="4"[^>]*hidden="1"/)

    // Excess filter count (> filterValues), mixed dateGroupItem, and partially over-limit customFilters
    // must each report filter loss and drop that column criterion whole instead of truncating it.
    const manyFilters = Array.from(
      { length: SHEET_LIMITS.filterValues + 1 },
      (_, i) => `<filter val="v${i}"/>`,
    ).join('')
    for (const columnXml of [
      `<filters>${manyFilters}</filters>`,
      '<filters><filter val="12"/><dateGroupItem year="2026" dateTimeGrouping="year"/></filters>',
      `<customFilters><customFilter operator="equal" val="12"/><customFilter operator="equal" val="${overLimit}"/></customFilters>`,
    ]) {
      const read = await made(
        (_, sheet) => {
          sheet.getCell('A1').value = 'Code'
          sheet.getCell('A2').value = 'kept-row'
          sheet.getCell('A3').value = '12'
        },
        {
          'xl/worksheets/sheet1.xml': (xml) =>
            xml.replace(
              '</sheetData>',
              `</sheetData><autoFilter ref="A1:A3"><filterColumn colId="0">${columnXml}</filterColumn></autoFilter>`,
            ),
        },
      )
      expect(read.lost, columnXml.slice(0, 60)).toEqual([{ kind: 'filters', count: 1 }])
      expect(read.book.sheets[0]!.filter, columnXml.slice(0, 60)).toEqual({ range: 'A1:A3' })
      expect(sheetCsv(read.book, read.book.sheets[0]!), columnXml.slice(0, 60)).toBe(
        'Code\r\nkept-row\r\n12\r\n',
      )
    }
  })
})
