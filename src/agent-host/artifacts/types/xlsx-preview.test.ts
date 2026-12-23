import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import type { SheetChart, Workbook, WorkbookSheet } from '@shared/artifact-sheet'
import { previewCharts } from '@shared/xlsx-preview'
import { officeSummary } from '../office-summary'
import { workbookXlsx, xlsxWorkbook } from './xlsx'

/** The charts the Files pane shows of a file, which parses only the sheets that are not hidden. */
async function shown(bytes: Uint8Array) {
  const index = XLSX.read(bytes, { type: 'array', sheets: [] })
  const sheets = index.SheetNames.flatMap((_, i) =>
    index.Workbook?.Sheets?.[i]?.Hidden ? [] : [i],
  )
  const book = XLSX.read(bytes, { type: 'array', dense: true, cellStyles: true, sheets })
  // Every sheet is named, the hidden ones without having been parsed.
  const named = book.SheetNames.map((name) => [name, book.Sheets[name]] as const)
  return previewCharts(bytes, Object.fromEntries(named))
}

const drawn = async (bytes: Uint8Array, sheet = 'Sales') =>
  (await shown(bytes)).get(sheet)?.map((chart) => chart.data) ?? []

async function changed(
  bytes: Uint8Array,
  parts: Record<string, (xml: string) => string>,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes)
  for (const [name, change] of Object.entries(parts)) {
    const before = await zip.file(name)!.async('string')
    const after = change(before)
    expect(after).not.toBe(before)
    zip.file(name, after)
  }
  return zip.generateAsync({ type: 'uint8array' })
}

const cells = {
  ...{ A1: 'Region', B1: 'Amount', C1: 'Budget' },
  ...{ A2: 'East', B2: 10, C2: 20, A3: 'West', B3: 90, C3: 100 },
}
const chart: SheetChart = { type: 'column', data: 'A1:B3', at: 'E1' }
const sales = (more: Partial<WorkbookSheet> = {}): WorkbookSheet => ({
  name: 'Sales',
  cells,
  charts: [chart],
  ...more,
})
const saved = (...sheets: WorkbookSheet[]) => workbookXlsx('Test', { sheets } satisfies Workbook)

/**
 * A file with the parts and markup Excel itself writes: shared strings, a hidden column and rows a
 * filter hides, a hidden sheet, and charts with their styles' alternate content. The second chart
 * compares two series over one category, the third is of a kind only newer versions have.
 */
async function excelFile(plotVisOnly = 1): Promise<Uint8Array> {
  const zip = new JSZip()
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const drawingMl = 'http://schemas.openxmlformats.org/drawingml/2006'
  const mc = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
  const kind = 'application/vnd.openxmlformats-officedocument'
  const put = (name: string, xml: string) => zip.file(name, head + xml)
  const rels = (name: string, ...items: [type: string, target: string][]) =>
    put(
      name,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
        .map(([type, to], i) => `<Relationship Id="rId${i + 1}" Type="${type}" Target="${to}"/>`)
        .join('')}</Relationships>`,
    )
  const parts = {
    'xl/workbook.xml': `${kind}.spreadsheetml.sheet.main+xml`,
    'xl/worksheets/sheet1.xml': `${kind}.spreadsheetml.worksheet+xml`,
    'xl/worksheets/sheet2.xml': `${kind}.spreadsheetml.worksheet+xml`,
    'xl/sharedStrings.xml': `${kind}.spreadsheetml.sharedStrings+xml`,
    'xl/styles.xml': `${kind}.spreadsheetml.styles+xml`,
    'xl/drawings/drawing1.xml': `${kind}.drawing+xml`,
    'xl/charts/chart1.xml': `${kind}.drawingml.chart+xml`,
    'xl/charts/chart2.xml': `${kind}.drawingml.chart+xml`,
    'xl/charts/chartEx1.xml': 'application/vnd.ms-office.chartex+xml',
  }
  put(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      Object.entries(parts)
        .map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`)
        .join('') +
      '</Types>',
  )
  rels('_rels/.rels', [`${office}/officeDocument`, 'xl/workbook.xml'])
  put(
    'xl/workbook.xml',
    `<workbook xmlns="${main}" xmlns:r="${office}" ${mc} mc:Ignorable="x15 xr">` +
      '<fileVersion appName="xl" lastEdited="7" lowestEdited="7" rupBuild="29231"/><workbookPr/>' +
      '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="15840"/></bookViews>' +
      '<sheets><sheet name="Sales" sheetId="1" r:id="rId1"/>' +
      '<sheet name="Notes" sheetId="2" state="hidden" r:id="rId2"/></sheets>' +
      '<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Sales!$A$1:$D$4</definedName></definedNames>' +
      '<calcPr calcId="191029"/></workbook>',
  )
  rels(
    'xl/_rels/workbook.xml.rels',
    [`${office}/worksheet`, 'worksheets/sheet1.xml'],
    [`${office}/worksheet`, 'worksheets/sheet2.xml'],
    [`${office}/styles`, 'styles.xml'],
    [`${office}/sharedStrings`, 'sharedStrings.xml'],
  )
  const words = ['Region', 'Code', 'Amount', 'Budget', 'East', 'e', 'West', 'w', 'North', 'n']
  put(
    'xl/sharedStrings.xml',
    `<sst xmlns="${main}" count="11" uniqueCount="10">${words.map((w) => `<si><t>${w}</t></si>`).join('')}</sst>`,
  )
  put(
    'xl/styles.xml',
    `<styleSheet xmlns="${main}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>',
  )
  const row = (r: number, [a, b]: [number, number], values: string, hidden = '') =>
    `<row r="${r}" spans="1:4"${hidden} x14ac:dyDescent="0.25"><c r="A${r}" t="s"><v>${a}</v></c>` +
    `<c r="B${r}" t="s"><v>${b}</v></c>${values}</row>`
  const numbers = (r: number, c: number, d: number) =>
    `<c r="C${r}"><v>${c}</v></c><c r="D${r}"><v>${d}</v></c>`
  const sheet = (inner: string) =>
    `<worksheet xmlns="${main}" xmlns:r="${office}" ${mc} mc:Ignorable="x14ac" ` +
    `xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac">${inner}` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
  put(
    'xl/worksheets/sheet1.xml',
    sheet(
      '<sheetPr filterMode="1"/><dimension ref="A1:D4"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>' +
        '<sheetFormatPr defaultRowHeight="15" x14ac:dyDescent="0.25"/>' +
        '<cols><col min="2" max="2" width="0" hidden="1" customWidth="1"/></cols><sheetData>' +
        row(1, [0, 1], '<c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c>') +
        row(2, [4, 5], numbers(2, 10, 20)) +
        row(3, [6, 7], numbers(3, 90, 100), ' hidden="1"') +
        row(4, [8, 9], numbers(4, 40, 50), ' hidden="1"') +
        '</sheetData><autoFilter ref="A1:D4"><filterColumn colId="0"><filters><filter val="East"/></filters></filterColumn></autoFilter>',
    ) + '<drawing r:id="rId1"/></worksheet>',
  )
  put(
    'xl/worksheets/sheet2.xml',
    `${sheet('<dimension ref="A1"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>')}</worksheet>`,
  )
  rels('xl/worksheets/_rels/sheet1.xml.rels', [`${office}/drawing`, '../drawings/drawing1.xml'])
  const frame = (ns: string, uri: string, id: number) =>
    `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id + 1}" name="Chart ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${uri}">` +
    `<${ns}:chart xmlns:${ns}="${uri}" xmlns:r="${office}" r:id="rId${id}"/></a:graphicData></a:graphic></xdr:graphicFrame>`
  const anchor = (col: number, inner: string) =>
    `<xdr:twoCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:to><xdr:col>${col + 6}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>17</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>${inner}<xdr:clientData/></xdr:twoCellAnchor>`
  const chartEx = 'http://schemas.microsoft.com/office/drawing/2014/chartex'
  put(
    'xl/drawings/drawing1.xml',
    `<xdr:wsDr xmlns:xdr="${drawingMl}/spreadsheetDrawing" xmlns:a="${drawingMl}/main">` +
      anchor(5, frame('c', `${drawingMl}/chart`, 1)) +
      anchor(12, frame('c', `${drawingMl}/chart`, 2)) +
      anchor(
        19,
        `<mc:AlternateContent ${mc}><mc:Choice xmlns:cx1="${chartEx}" Requires="cx1">${frame('cx', chartEx, 3)}</mc:Choice>` +
          '<mc:Fallback><xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="0" name=""/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp></mc:Fallback></mc:AlternateContent>',
      ) +
      '</xdr:wsDr>',
  )
  rels(
    'xl/drawings/_rels/drawing1.xml.rels',
    [`${office}/chart`, '../charts/chart1.xml'],
    [`${office}/chart`, '../charts/chart2.xml'],
    ['http://schemas.microsoft.com/office/2014/relationships/chartEx', '../charts/chartEx1.xml'],
  )
  const text = (f: string) =>
    `<c:strRef><c:f>${f}</c:f><c:strCache><c:ptCount val="0"/></c:strCache></c:strRef>`
  const ser = (i: number, col: string, last: number) => {
    const ref = (c: string) => `Sales!$${c}$2${last > 2 ? `:$${c}$${last}` : ''}`
    return (
      `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx>${text(`Sales!$${col}$1`)}</c:tx>` +
      `<c:spPr><a:solidFill><a:schemeClr val="accent${i + 1}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>` +
      `<c:cat>${text(ref('B'))}</c:cat><c:val><c:numRef><c:f>${ref(col)}</c:f></c:numRef></c:val></c:ser>`
    )
  }
  const chartPart = (title: string, series: string) =>
    `<c:chartSpace xmlns:c="${drawingMl}/chart" xmlns:a="${drawingMl}/main" xmlns:r="${office}"><c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>` +
    `<mc:AlternateContent ${mc}><mc:Choice Requires="c14" xmlns:c14="http://schemas.microsoft.com/office/drawing/2007/8/2/chart"><c14:style val="102"/></mc:Choice><mc:Fallback><c:style val="2"/></mc:Fallback></mc:AlternateContent>` +
    `<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:pPr><a:defRPr/></a:pPr><a:r><a:rPr lang="en-US"/><a:t>${title}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>` +
    `<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}` +
    '<c:gapWidth val="219"/><c:overlap val="-27"/><c:axId val="1"/><c:axId val="2"/></c:barChart></c:plotArea>' +
    `<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="${plotVisOnly}"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  put('xl/charts/chart1.xml', chartPart('By region', ser(0, 'C', 4) + ser(1, 'D', 4)))
  put('xl/charts/chart2.xml', chartPart('East', ser(0, 'C', 2) + ser(1, 'D', 2)))
  put(
    'xl/charts/chartEx1.xml',
    `<cx:chartSpace xmlns:a="${drawingMl}/main" xmlns:cx="${chartEx}"><cx:chart><cx:title><cx:tx><cx:rich><a:p><a:r><a:t>Bridge</a:t></a:r></a:p></cx:rich></cx:tx></cx:title>` +
      '<cx:plotArea><cx:plotAreaRegion><cx:series layoutId="waterfall"/></cx:plotAreaRegion></cx:plotArea></cx:chart></cx:chartSpace>',
  )
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

describe('the charts of a previewed workbook', () => {
  it('stay when another sheet is hidden', async () => {
    const bytes = await saved(sales(), { name: 'Notes', cells: { A1: 'Legend' } })
    const hidden = await changed(bytes, {
      'xl/workbook.xml': (xml) =>
        xml.replace(
          /(<sheet [^>]*name="Notes"[^>]*?)(?: state="visible")?(?=[ /])/,
          (all) => `${all.replace(' state="visible"', '')} state="hidden"`,
        ),
    })
    expect((await xlsxWorkbook(hidden)).book.sheets[1]!.hidden).toBe(true)
    expect(await shown(hidden)).toEqual(await shown(bytes))
    expect(await drawn(hidden)).toEqual([
      { categories: ['East', 'West'], series: [{ name: 'Amount', values: [10, 90] }] },
    ])
  })

  it('are told apart when one does not read', async () => {
    const second: SheetChart = { ...chart, data: 'A1:C3', at: 'E20', title: 'Both' }
    const bytes = await saved(sales({ charts: [chart, second] }), { ...sales(), name: 'Other' })
    const broken = await changed(bytes, {
      'xl/charts/chart2.xml': (xml) => xml.replaceAll('barChart', 'radarChart'),
    })
    const charts = await shown(broken)
    expect(charts.get('Other')).toHaveLength(1)
    expect(charts.get('Sales')).toEqual([
      expect.objectContaining({ row: 0, col: 4, data: expect.anything() }),
      { row: 19, col: 4, chart: { at: 'E20', title: 'Both' }, data: null },
    ])
    expect((await xlsxWorkbook(broken)).lost).toEqual([{ kind: 'charts', count: 1 }])
    const zip = await JSZip.loadAsync(bytes)
    zip.remove('xl/charts/chart2.xml')
    const missing = await shown(await zip.generateAsync({ type: 'uint8array' }))
    expect(missing.get('Sales')!.map((c) => c.data === null)).toEqual([false, true])
  })

  it('leave out what the filter or a person hid, unless told to draw it', async () => {
    const filter = { range: 'A1:C3', columns: { A: { values: ['East'] } } }
    const all: SheetChart = { ...chart, hiddenCells: true }
    const byRows: SheetChart = { ...chart, data: 'A1:C3', by: 'rows' }
    const bytes = await saved(sales({ filter, charts: [chart, all, byRows] }))
    const both = { categories: ['East', 'West'], series: [{ name: 'Amount', values: [10, 90] }] }
    expect(await drawn(bytes)).toEqual([
      { categories: ['East'], series: [{ name: 'Amount', values: [10] }] },
      both,
      { categories: ['Amount', 'Budget'], series: [{ name: 'East', values: [10, 20] }] },
    ])
    const read = await xlsxWorkbook(bytes)
    expect(read.book.sheets[0]!.charts).toEqual([chart, all, byRows])
    expect(read.lost).toEqual([])
    const column = await changed(await saved(sales({ charts: [chart, all, byRows] })), {
      'xl/worksheets/sheet1.xml': (xml) =>
        xml.replace('<sheetData>', '<cols><col min="2" max="2" hidden="1"/></cols><sheetData>'),
    })
    expect(await drawn(column)).toEqual([
      { categories: ['East', 'West'], series: [] },
      both,
      {
        categories: ['Budget'],
        series: [
          { name: 'East', values: [20] },
          { name: 'West', values: [100] },
        ],
      },
    ])
  })

  it.each([
    ['one category, two series', { data: 'A1:C2' }],
    ['one category, two series, by rows', { data: 'A1:B3', by: 'rows' }],
    ['two categories, one series', { data: 'A1:B3' }],
    ['two categories, one series, by rows', { data: 'A1:C2', by: 'rows' }],
    ['one category, one series', { data: 'A1:B2' }],
    ['one category, one series, by rows', { data: 'A1:B2', by: 'rows' }],
  ] as const)('read back with %s', async (_, layout) => {
    for (const type of ['column', 'bar', 'line', 'area'] as const) {
      const made: SheetChart = { type, at: 'E1', ...layout }
      const bytes = await saved(sales({ charts: [made] }))
      const read = await xlsxWorkbook(bytes)
      expect(read.book.sheets[0]!.charts).toEqual([made])
      expect(read.lost).toEqual([])
      expect(await officeSummary('a.xlsx', bytes)).toMatchObject({ charts: 1, droppedCharts: 0 })
      expect(await drawn(bytes)).toHaveLength(1)
      expect((await shown(bytes)).get('Sales')![0]).toMatchObject({ chart: made })
    }
  })

  it('read as in a file Excel wrote', async () => {
    const bytes = await excelFile()
    // The names' column is hidden, so numbers stand for the categories.
    expect((await shown(bytes)).get('Sales')).toMatchObject([
      {
        chart: { data: 'B1:D4', title: 'By region' },
        data: {
          categories: ['1'],
          series: [
            { name: 'Amount', values: [10] },
            { name: 'Budget', values: [20] },
          ],
        },
      },
      { chart: { data: 'B1:D2', title: 'East' }, data: { categories: ['1'] } },
      { chart: { at: 'T1', title: 'Bridge' }, data: null },
    ])
    const read = await xlsxWorkbook(bytes)
    expect(read.book.sheets[0]!.charts?.map((c) => c.data)).toEqual(['B1:D4', 'B1:D2'])
    expect(read.lost).toEqual([{ kind: 'charts', count: 1 }])
    const again = await workbookXlsx('Test', read.book)
    expect((await xlsxWorkbook(again)).book.sheets[0]!.charts).toEqual(read.book.sheets[0]!.charts)
    const every = await drawn(await excelFile(0))
    expect(every[0]).toEqual({
      categories: ['e', 'w', 'n'],
      series: [
        { name: 'Amount', values: [10, 90, 40] },
        { name: 'Budget', values: [20, 100, 50] },
      ],
    })
  })
})
