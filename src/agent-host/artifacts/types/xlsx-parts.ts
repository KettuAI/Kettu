// The parts of an .xlsx file ExcelJS neither reads nor writes: a sheet's filter criteria and its
// charts. They are added to the file ExcelJS wrote, and read from a file next to what ExcelJS reads.

import JSZip from 'jszip'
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
  SHEET_LIMITS,
  type CellRange,
  type CellValue,
  type ChartType,
  type FilterColumn,
  type FilterOperator,
  type FilterRule,
  type SheetChart,
  type SheetFilter,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'

/** Excel's own column width and row height in pixels, for columns and rows the sheet sizes not. */
const EXCEL_COLUMN_PX = 64
const EXCEL_ROW_PX = 20
const EMU_PER_PX = 9525

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DRAWING_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml'
const CHART_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'

// ------------------------------------------------------------------- XML

export interface XmlNode {
  /** Without its namespace prefix. */
  name: string
  /** By name without prefix. */
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, code: string) => {
    if (code === 'amp') return '&'
    if (code === 'lt') return '<'
    if (code === 'gt') return '>'
    if (code === 'quot') return '"'
    if (code === 'apos') return "'"
    const n = code.startsWith('#x') ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : ''
  })
}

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

const local = (name: string) => name.slice(name.indexOf(':') + 1)

/** A small reader for the well-formed XML of an Office file: elements, attributes and text. */
export function parseXml(source: string): XmlNode | null {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' }
  const stack: XmlNode[] = [root]
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g
  const attr = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  const text = source.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, '')
  let last = 0
  for (const match of text.matchAll(tag)) {
    const top = stack[stack.length - 1]!
    top.text += unescapeXml(text.slice(last, match.index))
    last = match.index + match[0].length
    const [, closing, name, attrs, selfClosing] = match
    if (closing) {
      if (stack.length > 1 && stack[stack.length - 1]!.name === local(name!)) stack.pop()
      continue
    }
    const node: XmlNode = { name: local(name!), attrs: {}, children: [], text: '' }
    for (const a of attrs!.matchAll(attr))
      node.attrs[local(a[1]!)] = unescapeXml(a[2] ?? a[3] ?? '')
    top.children.push(node)
    if (!selfClosing) stack.push(node)
  }
  return root.children[0] ?? null
}

function child(node: XmlNode | null | undefined, name: string): XmlNode | null {
  return node?.children.find((c) => c.name === name) ?? null
}

function children(node: XmlNode | null | undefined, name: string): XmlNode[] {
  return node?.children.filter((c) => c.name === name) ?? []
}

function find(node: XmlNode | null | undefined, name: string): XmlNode | null {
  if (!node) return null
  for (const c of node.children) {
    if (c.name === name) return c
    const deeper = find(c, name)
    if (deeper) return deeper
  }
  return null
}

function findAll(node: XmlNode | null | undefined, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node?.children ?? []) {
    if (c.name === name) out.push(c)
    findAll(c, name, out)
  }
  return out
}

// ------------------------------------------------------------------- package

/** A part's path from a relationship's target, relative to the part that names it. */
function resolvePart(from: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = from.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment !== '.' && segment !== '') parts.push(segment)
  }
  return parts.join('/')
}

function relsPath(part: string): string {
  const slash = part.lastIndexOf('/')
  return `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`
}

async function readText(zip: JSZip, path: string): Promise<string | null> {
  return (await zip.file(path)?.async('string')) ?? null
}

async function relations(zip: JSZip, part: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const xml = await readText(zip, relsPath(part))
  const root = xml ? parseXml(xml) : null
  for (const rel of children(root, 'Relationship')) {
    if (rel.attrs.Id && rel.attrs.Target && rel.attrs.TargetMode !== 'External') {
      out.set(rel.attrs.Id, resolvePart(part, rel.attrs.Target))
    }
  }
  return out
}

/** Each worksheet's name and part, in the workbook's order. */
async function sheetParts(zip: JSZip): Promise<{ name: string; part: string }[]> {
  const xml = await readText(zip, 'xl/workbook.xml')
  const root = xml ? parseXml(xml) : null
  const rels = await relations(zip, 'xl/workbook.xml')
  return children(child(root, 'sheets'), 'sheet').flatMap((sheet) => {
    const part = rels.get(sheet.attrs.id ?? '')
    return part && sheet.attrs.name ? [{ name: sheet.attrs.name, part }] : []
  })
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
                  `<customFilter operator="${OPERATOR_OUT[rule.op]}" val="${escapeXml(String(rule.value))}"/>`,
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
    `<c:roundedCorners val="0"/><c:chart>${title}<c:plotArea><c:layout/>${plot}</c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  )
}

function columnPx(sheet: WorkbookSheet, col: number): number {
  return sheet.columns?.[columnName(col)] ?? EXCEL_COLUMN_PX
}

function rowPx(sheet: WorkbookSheet, row: number): number {
  return sheet.rows?.[String(row + 1)] ?? EXCEL_ROW_PX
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
      `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/></Relationships>`,
    ),
  )
  return id
}

/** Where a worksheet's later elements start, which a drawing must come before. */
const AFTER_DRAWING =
  /<(?:legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)[\s/>]|<\/worksheet>/

/**
 * Adds the filters' criteria and the charts of `book` to the .xlsx ExcelJS wrote for it, whose
 * sheets are in the workbook's order.
 */
export async function addXlsxParts(bytes: Uint8Array, book: Workbook): Promise<Uint8Array> {
  if (!book.sheets.some((s) => s.filter || (s.charts?.length ?? 0) > 0)) return bytes
  const zip = await JSZip.loadAsync(bytes)
  const parts = await sheetParts(zip)
  let types = (await readText(zip, '[Content_Types].xml')) ?? ''
  let drawings = 0
  let charts = 0
  for (const [index, sheet] of book.sheets.entries()) {
    const part = parts[index]?.part
    if (!part) continue
    let xml = await readText(zip, part)
    if (!xml) continue
    if (sheet.filter) {
      const filter = filterXml(sheet.filter)
      if (filter) xml = xml.replace(/<autoFilter\b[^>]*?(?:\/>|>[\s\S]*?<\/autoFilter>)/, filter)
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
          `<Override PartName="/${chartPart}" ContentType="${CHART_TYPE}"/></Types>`,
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
        `<Override PartName="/${drawingPart}" ContentType="${DRAWING_TYPE}"/></Types>`,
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

// ------------------------------------------------------------------- reading

const OPERATOR_IN: Record<string, FilterOperator> = {
  equal: '=',
  notEqual: '!=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  lessThan: '<',
  lessThanOrEqual: '<=',
}

function filterIn(node: XmlNode): SheetFilter | null {
  const ref = node.attrs.ref
  const range = ref ? parseRange(ref) : null
  if (!range || range.r2 >= SHEET_LIMITS.rows || range.c2 >= SHEET_LIMITS.columns) return null
  const columns: Record<string, FilterColumn> = {}
  for (const column of children(node, 'filterColumn')) {
    const offset = Number(column.attrs.colId)
    if (!Number.isSafeInteger(offset) || offset < 0 || range.c1 + offset > range.c2) continue
    const letters = columnName(range.c1 + offset)
    const filters = child(column, 'filters')
    const custom = child(column, 'customFilters')
    if (filters) {
      const values = children(filters, 'filter')
        .map((f) => f.attrs.val ?? '')
        .filter((v) => v.length <= SHEET_LIMITS.filterValue)
        .slice(0, SHEET_LIMITS.filterValues)
      const blank = filters.attrs.blank === '1' || filters.attrs.blank === 'true'
      columns[letters] = blank ? { values, blank } : { values }
    } else if (custom) {
      const rules: FilterRule[] = children(custom, 'customFilter')
        .slice(0, 2)
        .flatMap((f) => {
          const op = OPERATOR_IN[f.attrs.operator ?? 'equal']
          const raw = f.attrs.val ?? ''
          if (!op || raw.length > SHEET_LIMITS.filterValue) return []
          const n = Number(raw)
          return [{ op, value: raw.trim() !== '' && Number.isFinite(n) ? n : raw }]
        })
      if (rules.length === 0) continue
      const and = custom.attrs.and === '1' || custom.attrs.and === 'true'
      columns[letters] = and ? { rules, and } : { rules }
    }
  }
  return Object.keys(columns).length > 0
    ? { range: rangeOf(range), columns }
    : { range: rangeOf(range) }
}

function rangeOf(range: CellRange): string {
  const from = `${columnName(range.c1)}${range.r1 + 1}`
  const to = `${columnName(range.c2)}${range.r2 + 1}`
  return from === to ? from : `${from}:${to}`
}

/** A reference in a chart's formula: its sheet and range; null for anything else. */
function refIn(f: string | undefined): { sheet: string; range: CellRange } | null {
  const match = f
    ? /^(?:'((?:[^']|'')+)'|([^'!]+))!(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)$/.exec(
        f.trim(),
      )
    : null
  if (!match) return null
  const range = parseRange(match[3]!.replace(/\$/g, ''))
  return range ? { sheet: (match[1] ?? match[2]!).replace(/''/g, "'"), range } : null
}

const PLOTS: Record<string, ChartType> = {
  barChart: 'column',
  bar3DChart: 'column',
  lineChart: 'line',
  line3DChart: 'line',
  areaChart: 'area',
  area3DChart: 'area',
  pieChart: 'pie',
  pie3DChart: 'pie',
  doughnutChart: 'pie',
}

function same(a: CellRange, b: CellRange): boolean {
  return a.r1 === b.r1 && a.c1 === b.c1 && a.r2 === b.r2 && a.c2 === b.c2
}

/** A chart as the workbook keeps one, when its data is one block of the sheet laid out as ours. */
function chartIn(root: XmlNode, sheetName: string): Omit<SheetChart, 'at'> | null {
  const chart = child(root, 'chart')
  const plotArea = child(chart, 'plotArea')
  const plot = plotArea?.children.find((c) => c.name in PLOTS)
  if (!plot) return null
  let type = PLOTS[plot.name]!
  if (type === 'column' && child(plot, 'barDir')?.attrs.val === 'bar') type = 'bar'
  const series = children(plot, 'ser').map((ser) => ({
    name: refIn(find(child(ser, 'tx'), 'f')?.text),
    categories: refIn(find(child(ser, 'cat'), 'f')?.text),
    values: refIn(find(child(ser, 'val'), 'f')?.text),
  }))
  if (series.length === 0) return null
  const onSheet = (ref: { sheet: string } | null) => !ref || ref.sheet === sheetName
  if (
    !series.every((s) => s.values && onSheet(s.values) && onSheet(s.name) && onSheet(s.categories))
  ) {
    return null
  }
  const first = series[0]!
  const values = first.values!.range
  const by: 'columns' | 'rows' =
    values.c1 === values.c2 && values.r1 !== values.r2 ? 'columns' : 'rows'
  const data: CellRange =
    by === 'columns'
      ? {
          r1: values.r1 - 1,
          c1: values.c1 - 1,
          r2: values.r2,
          c2: series[series.length - 1]!.values!.range.c2,
        }
      : {
          r1: values.r1 - 1,
          c1: values.c1 - 1,
          r2: series[series.length - 1]!.values!.range.r2,
          c2: values.c2,
        }
  if (
    data.r1 < 0 ||
    data.c1 < 0 ||
    data.r2 >= SHEET_LIMITS.rows ||
    data.c2 >= SHEET_LIMITS.columns
  ) {
    return null
  }
  const out: Omit<SheetChart, 'at'> = { type, data: rangeOf(data), ...(by === 'rows' && { by }) }
  // Only a chart whose every part lies where ours would read it is kept.
  const parts = chartParts(out as SheetChart)
  if (
    !parts ||
    parts.series.length < series.length ||
    (type !== 'pie' && parts.series.length !== series.length) ||
    !series.every((s, i) => {
      const at = parts.series[i]!
      return (
        same(at.values, s.values!.range) &&
        (!s.name ||
          same(
            { r1: at.name.row, c1: at.name.col, r2: at.name.row, c2: at.name.col },
            s.name.range,
          )) &&
        (!s.categories || (parts.categories !== null && same(parts.categories, s.categories.range)))
      )
    })
  ) {
    return null
  }
  const title = findAll(child(chart, 'title'), 't')
    .map((t) => t.text)
    .join('')
    .trim()
    .slice(0, SHEET_LIMITS.chartTitle)
  if (title) out.title = title
  const legend = !!child(chart, 'legend')
  if (legend !== chartLegend(out as SheetChart, parts.series.length)) out.legend = legend
  return out
}

const clampSize = (px: number) => Math.round(Math.min(Math.max(px, 120), SHEET_LIMITS.chartSize))

function marker(
  node: XmlNode | null,
): { col: number; colOff: number; row: number; rowOff: number } | null {
  if (!node) return null
  const n = (name: string) => Number(child(node, name)?.text ?? NaN)
  const out = { col: n('col'), colOff: n('colOff'), row: n('row'), rowOff: n('rowOff') }
  return Object.values(out).every(Number.isFinite) ? out : null
}

/** A sheet's filter and charts from an .xlsx file, by sheet name. */
export async function readXlsxParts(
  bytes: Uint8Array,
  sheets: Map<string, WorkbookSheet>,
): Promise<Map<string, { filter?: SheetFilter; charts?: SheetChart[] }>> {
  const out = new Map<string, { filter?: SheetFilter; charts?: SheetChart[] }>()
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    return out
  }
  for (const { name, part } of await sheetParts(zip)) {
    const xml = await readText(zip, part)
    const root = xml ? parseXml(xml) : null
    if (!root) continue
    const found: { filter?: SheetFilter; charts?: SheetChart[] } = {}
    const auto = child(root, 'autoFilter')
    const filter = auto ? filterIn(auto) : null
    if (filter) found.filter = filter
    const sheet = sheets.get(name) ?? { name, cells: {} }
    const rels = await relations(zip, part)
    const charts: SheetChart[] = []
    for (const drawing of children(root, 'drawing')) {
      const drawingPart = rels.get(drawing.attrs.id ?? '')
      const drawingXml = drawingPart ? await readText(zip, drawingPart) : null
      const wsDr = drawingXml ? parseXml(drawingXml) : null
      if (!drawingPart || !wsDr) continue
      const drawingRels = await relations(zip, drawingPart)
      for (const anchor of wsDr.children) {
        if (charts.length >= SHEET_LIMITS.charts) break
        if (anchor.name !== 'twoCellAnchor' && anchor.name !== 'oneCellAnchor') continue
        const ref = find(anchor, 'graphicData')?.children.find((c) => c.name === 'chart')
        const chartPart = drawingRels.get(ref?.attrs.id ?? '')
        const chartXmlText = chartPart ? await readText(zip, chartPart) : null
        const chartRoot = chartXmlText ? parseXml(chartXmlText) : null
        const from = marker(child(anchor, 'from'))
        if (
          !chartRoot ||
          !from ||
          from.row >= SHEET_LIMITS.rows ||
          from.col >= SHEET_LIMITS.columns
        )
          continue
        const read = chartIn(chartRoot, name)
        if (!read) continue
        let width: number
        let height: number
        if (anchor.name === 'oneCellAnchor') {
          const ext = child(anchor, 'ext')
          width = Number(ext?.attrs.cx) / EMU_PER_PX
          height = Number(ext?.attrs.cy) / EMU_PER_PX
        } else {
          const to = marker(child(anchor, 'to'))
          if (!to) continue
          width = (to.colOff - from.colOff) / EMU_PER_PX
          for (let c = from.col; c < to.col && c < from.col + 10_000; c++)
            width += columnPx(sheet, c)
          height = (to.rowOff - from.rowOff) / EMU_PER_PX
          for (let r = from.row; r < to.row && r < from.row + 10_000; r++) height += rowPx(sheet, r)
        }
        if (!Number.isFinite(width) || !Number.isFinite(height)) continue
        const chart: SheetChart = {
          ...read,
          at: `${columnName(from.col)}${from.row + 1}`,
        } as SheetChart
        const w = clampSize(width)
        const h = clampSize(height)
        if (w !== CHART_WIDTH) chart.width = w
        if (h !== CHART_HEIGHT) chart.height = h
        charts.push(chart)
      }
    }
    if (charts.length > 0) found.charts = charts
    if (found.filter || found.charts) out.set(name, found)
  }
  return out
}
