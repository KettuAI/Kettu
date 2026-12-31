// The parts of an .xlsx file ExcelJS does not write: a sheet's filter criteria, its charts and its
// protection, added to the file ExcelJS wrote. Reading them back is in the shared xlsx reader.

import JSZip from 'jszip'
import { readText, relsPath } from '@shared/office-xml'
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  chartData,
  chartLegend,
  chartParts,
  columnIndex,
  columnName,
  parseCell,
  parseRange,
  resolveCells,
  type CellRange,
  type CellValue,
  type FilterOperator,
  type SheetChart,
  type SheetFilter,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'
import { columnPx, EMU_PER_PX, rowPx, sheetParts } from '@shared/xlsx-read'
import { hasXlsxSettings, withBookSettings, withSheetSettings } from './xlsx-settings'

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DRAWING_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml'
const CHART_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'

// ------------------------------------------------------------------- XML

function escapeXml(text: string): string {
  return (
    text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  )
}

// ------------------------------------------------------------------- writing

const OPERATOR_OUT: Record<FilterOperator, string> = {
  '=': 'equal',
  '!=': 'notEqual',
  '>': 'greaterThan',
  '>=': 'greaterThanOrEqual',
  '<': 'lessThan',
  '<=': 'lessThanOrEqual',
}

function filterValue(op: FilterOperator, value: string | number): string {
  const text = String(value)
  return escapeXml(op === '=' || op === '!=' ? text.replace(/[~*?]/g, '~$&') : text)
}

function filterXml(filter: SheetFilter): string | null {
  const range = parseRange(filter.range)
  if (!range) return null
  const columns = Object.entries(filter.columns ?? {})
    .map(([letters, column]) => [columnIndex(letters) - range.c1, column] as const)
    .filter(([offset]) => offset >= 0)
    .sort(([a], [b]) => a - b)
    .map(([offset, column]) => {
      const inner =
        'values' in column
          ? `<filters${column.blank ? ' blank="1"' : ''}>${column.values
              .map((v) => `<filter val="${escapeXml(v)}"/>`)
              .join('')}</filters>`
          : `<customFilters${column.and ? ' and="1"' : ''}>${column.rules
              .map(
                (rule) =>
                  `<customFilter operator="${OPERATOR_OUT[rule.op]}" val="${filterValue(rule.op, rule.value)}"/>`,
              )
              .join('')}</customFilters>`
      return `<filterColumn colId="${offset}">${inner}</filterColumn>`
    })
  return `<autoFilter ref="${filter.range}">${columns.join('')}</autoFilter>`
}

/** A range in a formula on another part: `'Q4'!$B$2:$B$5`. */
function refOf(sheet: string, range: CellRange): string {
  const cell = (row: number, col: number) => `$${columnName(col)}$${row + 1}`
  const from = cell(range.r1, range.c1)
  const to = cell(range.r2, range.c2)
  return `'${sheet.replace(/'/g, "''")}'!${from === to ? from : `${from}:${to}`}`
}

function strRef(f: string, values: string[]): string {
  const points = values.map((v, i) => `<c:pt idx="${i}"><c:v>${escapeXml(v)}</c:v></c:pt>`)
  return `<c:strRef><c:f>${escapeXml(f)}</c:f><c:strCache><c:ptCount val="${values.length}"/>${points.join('')}</c:strCache></c:strRef>`
}

function numRef(f: string, values: (number | null)[]): string {
  const points = values.flatMap((v, i) =>
    v === null ? [] : [`<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`],
  )
  return `<c:numRef><c:f>${escapeXml(f)}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${points.join('')}</c:numCache></c:numRef>`
}

const AXES = '<c:axId val="500000001"/><c:axId val="500000002"/>'

function axesXml(flat: boolean): string {
  const [catPos, valPos] = flat ? ['l', 'b'] : ['b', 'l']
  return (
    `<c:catAx><c:axId val="500000001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${catPos}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>` +
    `<c:valAx><c:axId val="500000002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${valPos}"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:crossAx val="500000001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
  )
}

/** A chart as DrawingML, its references on `sheetName` and caches of the values it has now. */
export function chartXml(book: Workbook, sheet: WorkbookSheet, chart: SheetChart): string | null {
  const parts = chartParts(chart)
  if (!parts) return null
  const values = new Map<string, CellValue>()
  for (const cell of resolveCells(book, sheet)) values.set(`${cell.row},${cell.col}`, cell.value)
  const data = chartData(chart, (at) => values.get(`${at.row},${at.col}`))
  if (!data) return null
  const pie = chart.type === 'pie'
  const series = (pie ? parts.series.slice(0, 1) : parts.series).map((s, i) => {
    const marker = chart.type === 'line' ? '<c:marker><c:symbol val="none"/></c:marker>' : ''
    const invert =
      chart.type === 'column' || chart.type === 'bar' ? '<c:invertIfNegative val="0"/>' : ''
    const cat = parts.categories
      ? `<c:cat>${strRef(refOf(sheet.name, parts.categories), data.categories)}</c:cat>`
      : ''
    const tail = chart.type === 'line' ? '<c:smooth val="0"/>' : ''
    return (
      `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>` +
      `<c:tx>${strRef(refOf(sheet.name, { r1: s.name.row, c1: s.name.col, r2: s.name.row, c2: s.name.col }), [data.series[i]!.name])}</c:tx>` +
      `${invert}${marker}${cat}<c:val>${numRef(refOf(sheet.name, s.values), data.series[i]!.values)}</c:val>${tail}</c:ser>`
    )
  })
  let plot: string
  switch (chart.type) {
    case 'column':
    case 'bar':
      plot =
        `<c:barChart><c:barDir val="${chart.type === 'bar' ? 'bar' : 'col'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series.join('')}<c:gapWidth val="150"/>${AXES}</c:barChart>` +
        axesXml(chart.type === 'bar')
      break
    case 'line':
      plot = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series.join('')}<c:marker val="1"/>${AXES}</c:lineChart>${axesXml(false)}`
      break
    case 'area':
      plot = `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series.join('')}${AXES}</c:areaChart>${axesXml(false)}`
      break
    case 'pie':
      plot = `<c:pieChart><c:varyColors val="1"/>${series.join('')}<c:firstSliceAng val="0"/></c:pieChart>`
      break
  }
  const title = chart.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : '<c:autoTitleDeleted val="1"/>'
  const legend = chartLegend(chart, parts.series.length)
    ? '<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>'
    : ''
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
    `<c:roundedCorners val="0"/><c:chart>${title}<c:plotArea><c:layout/>${plot}</c:plotArea>${legend}<c:plotVisOnly val="${chart.hiddenCells ? 0 : 1}"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  )
}

/** The cell and offset in pixels where a length from the start of `from` ends. */
function walk(from: number, length: number, size: (i: number) => number): [number, number] {
  let at = from
  let left = length
  while (left >= size(at) && at < from + 10_000) {
    left -= size(at)
    at++
  }
  return [at, left]
}

function anchorXml(sheet: WorkbookSheet, chart: SheetChart, id: number, rel: string): string {
  const corner = parseCell(chart.at) ?? { row: 0, col: 0 }
  const [toCol, colOff] = walk(corner.col, chart.width ?? CHART_WIDTH, (c) => columnPx(sheet, c))
  const [toRow, rowOff] = walk(corner.row, chart.height ?? CHART_HEIGHT, (r) => rowPx(sheet, r))
  const name = escapeXml(chart.title || `Chart ${id}`)
  return (
    '<xdr:twoCellAnchor editAs="oneCell">' +
    `<xdr:from><xdr:col>${corner.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${corner.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:to><xdr:col>${toCol}</xdr:col><xdr:colOff>${Math.round(colOff * EMU_PER_PX)}</xdr:colOff><xdr:row>${toRow}</xdr:row><xdr:rowOff>${Math.round(rowOff * EMU_PER_PX)}</xdr:rowOff></xdr:to>` +
    `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id + 1}" name="${name}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL}" r:id="${rel}"/></a:graphicData></a:graphic>` +
    '</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>'
  )
}

function relsXml(rels: { id: string; type: string; target: string }[]): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<Relationships xmlns="${PKG_REL}">${rels
      .map((r) => `<Relationship Id="${r.id}" Type="${REL}/${r.type}" Target="${r.target}"/>`)
      .join('')}</Relationships>`
  )
}

/** Adds a relationship to a part's rels, made when it has none; its id. */
async function addRelation(
  zip: JSZip,
  part: string,
  type: string,
  target: string,
): Promise<string> {
  const path = relsPath(part)
  const xml = await readText(zip, path)
  if (!xml) {
    zip.file(path, relsXml([{ id: 'rId1', type, target }]))
    return 'rId1'
  }
  const taken = new Set([...xml.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]))
  let n = taken.size + 1
  while (taken.has(`rId${n}`)) n++
  const id = `rId${n}`
  zip.file(
    path,
    xml.replace(
      '</Relationships>',
      () => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/></Relationships>`,
    ),
  )
  return id
}

/** Where a worksheet's later elements start, which a drawing must come before. */
const AFTER_DRAWING =
  /<(?:legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)[\s/>]|<\/worksheet>/

/**
 * Adds the filters' criteria, the charts and the protection of `book` to the .xlsx ExcelJS wrote for it, whose
 * sheets are in the workbook's order.
 */
export async function addXlsxParts(bytes: Uint8Array, book: Workbook): Promise<Uint8Array> {
  const drawn = book.sheets.some((s) => s.filter || (s.charts?.length ?? 0) > 0)
  if (!drawn && !hasXlsxSettings(book)) return bytes
  const zip = await JSZip.loadAsync(bytes)
  const parts = await sheetParts(zip)
  zip.file(
    'xl/workbook.xml',
    withBookSettings((await readText(zip, 'xl/workbook.xml')) ?? '', book),
  )
  let types = (await readText(zip, '[Content_Types].xml')) ?? ''
  let drawings = 0
  let charts = 0
  for (const [index, sheet] of book.sheets.entries()) {
    const part = parts[index]?.part
    if (!part) continue
    let xml = await readText(zip, part)
    if (!xml) continue
    xml = withSheetSettings(xml, sheet)
    if (sheet.filter) {
      const filter = filterXml(sheet.filter)
      if (filter)
        xml = xml.replace(/<autoFilter\b[^>]*?(?:\/>|>[\s\S]*?<\/autoFilter>)/, () => filter)
    }
    const made = (sheet.charts ?? []).flatMap((chart) => {
      const chartText = chartXml(book, sheet, chart)
      return chartText ? [{ chart, chartText }] : []
    })
    if (made.length > 0) {
      drawings++
      const drawingPart = `xl/drawings/drawing${drawings}.xml`
      const anchors: string[] = []
      for (const [i, { chart, chartText }] of made.entries()) {
        charts++
        const chartPart = `xl/charts/chart${charts}.xml`
        zip.file(chartPart, chartText)
        types = types.replace(
          '</Types>',
          () => `<Override PartName="/${chartPart}" ContentType="${CHART_TYPE}"/></Types>`,
        )
        anchors.push(anchorXml(sheet, chart, i + 1, `rId${i + 1}`))
      }
      zip.file(
        drawingPart,
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
          `${anchors.join('')}</xdr:wsDr>`,
      )
      zip.file(
        relsPath(drawingPart),
        relsXml(
          made.map((_, i) => ({
            id: `rId${i + 1}`,
            type: 'chart',
            target: `../charts/chart${charts - made.length + i + 1}.xml`,
          })),
        ),
      )
      types = types.replace(
        '</Types>',
        () => `<Override PartName="/${drawingPart}" ContentType="${DRAWING_TYPE}"/></Types>`,
      )
      const rel = await addRelation(zip, part, 'drawing', `../drawings/drawing${drawings}.xml`)
      const at = AFTER_DRAWING.exec(xml)
      if (at) xml = `${xml.slice(0, at.index)}<drawing r:id="${rel}"/>${xml.slice(at.index)}`
    }
    zip.file(part, xml)
  }
  zip.file('[Content_Types].xml', types)
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}
