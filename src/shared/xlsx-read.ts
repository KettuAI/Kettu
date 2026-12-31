// The parts of an .xlsx file ExcelJS and SheetJS do not read: a sheet's filter criteria and its
// charts, read from the file's XML. Used by the host when it opens a file and by the Files pane's
// preview.

import JSZip from 'jszip'
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  chartLegend,
  chartParts,
  columnName,
  parseRange,
  SHEET_LIMITS,
  type CellRange,
  type ChartType,
  type FilterColumn,
  type FilterOperator,
  type FilterRule,
  type SheetChart,
  type SheetFilter,
  type WorkbookSheet,
} from './artifact-sheet'
import {
  child,
  children,
  find,
  findAll,
  parseXml,
  readText,
  relations,
  type XmlNode,
} from './office-xml'

/** Excel's own column width and row height in pixels, for columns and rows the sheet sizes not. */
export const EXCEL_COLUMN_PX = 64
export const EXCEL_ROW_PX = 20
export const EMU_PER_PX = 9525

export function columnPx(sheet: WorkbookSheet, col: number): number {
  return sheet.columns?.[columnName(col)] ?? EXCEL_COLUMN_PX
}

export function rowPx(sheet: WorkbookSheet, row: number): number {
  return sheet.rows?.[String(row + 1)] ?? EXCEL_ROW_PX
}

/** Each worksheet's name and part, in the workbook's order. */
export async function sheetParts(zip: JSZip): Promise<{ name: string; part: string }[]> {
  const xml = await readText(zip, 'xl/workbook.xml')
  const root = xml ? parseXml(xml) : null
  const rels = await relations(zip, 'xl/workbook.xml')
  return children(child(root, 'sheets'), 'sheet').flatMap((sheet) => {
    const part = rels.get(sheet.attrs.id ?? '')
    return part && sheet.attrs.name ? [{ name: sheet.attrs.name, part }] : []
  })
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

export interface FilterLimits {
  filterValues: number
  filterValue: number
}

export interface ParsedAutoFilter {
  filter: SheetFilter | null
  lostColumns: number
}

/**
 * Parses an `<autoFilter>` element into a `SheetFilter` and counts any `<filterColumn>` entries
 * whose criteria cannot be represented losslessly within `limits`. A column that exceeds the
 * limits or uses unsupported criteria is omitted whole rather than truncated so rows matching the
 * dropped criteria are never hidden.
 */
export function parseAutoFilter(
  node: XmlNode,
  limits: FilterLimits = SHEET_LIMITS,
): ParsedAutoFilter {
  const ref = node.attrs.ref
  const range = ref ? parseRange(ref) : null
  if (!range || range.r2 >= SHEET_LIMITS.rows || range.c2 >= SHEET_LIMITS.columns) {
    return { filter: null, lostColumns: 0 }
  }
  const columns: Record<string, FilterColumn> = {}
  let lostColumns = 0
  for (const column of children(node, 'filterColumn')) {
    if (column.children.length === 0) continue
    const offset = Number(column.attrs.colId)
    if (!Number.isSafeInteger(offset) || offset < 0 || range.c1 + offset > range.c2) {
      lostColumns++
      continue
    }
    const letters = columnName(range.c1 + offset)
    const filters = child(column, 'filters')
    const custom = child(column, 'customFilters')
    if (filters && column.children.length === 1) {
      if (filters.children.some((c) => c.name !== 'filter')) {
        lostColumns++
        continue
      }
      const items = children(filters, 'filter')
      if (items.length > limits.filterValues) {
        lostColumns++
        continue
      }
      const values = items.map((f) => f.attrs.val ?? '')
      if (values.some((v) => v.length > limits.filterValue)) {
        lostColumns++
        continue
      }
      const blank = filters.attrs.blank === '1' || filters.attrs.blank === 'true'
      columns[letters] = blank ? { values, blank } : { values }
    } else if (custom && column.children.length === 1) {
      if (custom.children.some((c) => c.name !== 'customFilter')) {
        lostColumns++
        continue
      }
      const items = children(custom, 'customFilter')
      if (items.length === 0 || items.length > 2) {
        lostColumns++
        continue
      }
      const rules: FilterRule[] = []
      let valid = true
      for (const f of items) {
        const op = OPERATOR_IN[f.attrs.operator ?? 'equal']
        let raw = f.attrs.val ?? ''
        // Even a fully escaped literal cannot exceed twice the limit before decoding.
        if ((op === '=' || op === '!=') && raw.length <= 2 * limits.filterValue) {
          raw = raw.replace(/~[~*?]|[*?]/g, (token) => {
            if (token.length === 1) valid = false
            return token.slice(1)
          })
        }
        if (!valid || !op || raw.length > limits.filterValue) {
          valid = false
          break
        }
        const n = Number(raw)
        rules.push({ op, value: raw.trim() !== '' && Number.isFinite(n) ? n : raw })
      }
      if (!valid) {
        lostColumns++
        continue
      }
      const and = custom.attrs.and === '1' || custom.attrs.and === 'true'
      columns[letters] = and ? { rules, and } : { rules }
    } else {
      lostColumns++
    }
  }
  return {
    filter:
      Object.keys(columns).length > 0
        ? { range: rangeOf(range), columns }
        : { range: rangeOf(range) },
    lostColumns,
  }
}

function filterIn(node: XmlNode): SheetFilter | null {
  return parseAutoFilter(node).filter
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

const off = (node: XmlNode | null): boolean =>
  node?.attrs.val === '0' || node?.attrs.val === 'false'

function titleOf(root: XmlNode | null): string {
  return findAll(child(child(root, 'chart'), 'title'), 't')
    .map((t) => t.text)
    .join('')
    .trim()
    .slice(0, SHEET_LIMITS.chartTitle)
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
  const values = series[0]!.values!.range
  const last = series[series.length - 1]!.values!.range
  /** The chart when its series run this way and every part lies where ours would read it. */
  const laidOut = (by: 'columns' | 'rows') => {
    const data: CellRange = {
      r1: values.r1 - 1,
      c1: values.c1 - 1,
      r2: by === 'columns' ? values.r2 : last.r2,
      c2: by === 'columns' ? last.c2 : values.c2,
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
          (!s.categories ||
            (parts.categories !== null && same(parts.categories, s.categories.range)))
        )
      })
    ) {
      return null
    }
    return { out, series: parts.series.length }
  }
  // One value a series says nothing of the way it runs; the other series, names and categories do.
  const read = laidOut('columns') ?? laidOut('rows')
  if (!read) return null
  const { out } = read
  const title = titleOf(root)
  if (title) out.title = title
  const legend = !!child(chart, 'legend')
  if (legend !== chartLegend(out as SheetChart, read.series)) out.legend = legend
  if (off(child(chart, 'plotVisOnly'))) out.hiddenCells = true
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

type Corner = NonNullable<ReturnType<typeof marker>>

/** The pixels an anchor covers from its top left corner; null when it does not say. */
function anchorSize(
  anchor: XmlNode,
  from: Corner,
  sheet: WorkbookSheet,
): { width: number; height: number } | null {
  let width: number
  let height: number
  if (anchor.name === 'oneCellAnchor') {
    const ext = child(anchor, 'ext')
    width = Number(ext?.attrs.cx) / EMU_PER_PX
    height = Number(ext?.attrs.cy) / EMU_PER_PX
  } else {
    const to = marker(child(anchor, 'to'))
    if (!to) return null
    width = (to.colOff - from.colOff) / EMU_PER_PX
    for (let c = from.col; c < to.col && c < from.col + 10_000; c++) width += columnPx(sheet, c)
    height = (to.rowOff - from.rowOff) / EMU_PER_PX
    for (let r = from.row; r < to.row && r < from.row + 10_000; r++) height += rowPx(sheet, r)
  }
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  return { width: clampSize(width), height: clampSize(height) }
}

/** Where a chart that was not read lies, and its title when it says one. */
export type UnreadChart = Pick<SheetChart, 'at' | 'width' | 'height' | 'title'>

/** What `readXlsxParts` finds on one sheet. */
export interface XlsxSheetParts {
  filter?: SheetFilter
  charts?: SheetChart[]
  /** The charts a workbook cannot keep, or whose parts are damaged. */
  unread?: UnreadChart[]
}

/** A sheet's filter and charts from an .xlsx file, by sheet name, for the sheets in `sheets`. */
export async function readXlsxParts(
  bytes: Uint8Array,
  sheets: Map<string, WorkbookSheet>,
): Promise<Map<string, XlsxSheetParts>> {
  const out = new Map<string, XlsxSheetParts>()
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    return out
  }
  // A part that does not read is as good as missing, so it takes nothing else with it.
  const partIn = async (part: string | undefined): Promise<XmlNode | null> => {
    const xml = part ? await readText(zip, part).catch(() => null) : null
    return xml ? parseXml(xml) : null
  }
  const relationsIn = (part: string) => relations(zip, part).catch(() => new Map<string, string>())
  for (const { name, part } of await sheetParts(zip)) {
    const sheet = sheets.get(name)
    const root = sheet ? await partIn(part) : null
    if (!sheet || !root) continue
    const found: XlsxSheetParts = {}
    const auto = child(root, 'autoFilter')
    const filter = auto ? filterIn(auto) : null
    if (filter) found.filter = filter
    const rels = await relationsIn(part)
    const charts: SheetChart[] = []
    const unread: UnreadChart[] = []
    for (const drawing of children(root, 'drawing')) {
      const drawingPart = rels.get(drawing.attrs.id ?? '')
      const wsDr = await partIn(drawingPart)
      if (!drawingPart || !wsDr) continue
      const drawingRels = await relationsIn(drawingPart)
      for (const anchor of wsDr.children) {
        if (anchor.name !== 'twoCellAnchor' && anchor.name !== 'oneCellAnchor') continue
        const ref = find(anchor, 'graphicData')?.children.find((c) => c.name === 'chart')
        const from = marker(child(anchor, 'from'))
        if (!ref || !from) continue
        const chartRoot = await partIn(drawingRels.get(ref.attrs.id ?? ''))
        const size = anchorSize(anchor, from, sheet)
        const place = {
          at: `${columnName(from.col)}${from.row + 1}`,
          ...(size && size.width !== CHART_WIDTH && { width: size.width }),
          ...(size && size.height !== CHART_HEIGHT && { height: size.height }),
        }
        const fits =
          charts.length < SHEET_LIMITS.charts &&
          from.row < SHEET_LIMITS.rows &&
          from.col < SHEET_LIMITS.columns
        const read = chartRoot && size && fits ? chartIn(chartRoot, name) : null
        const title = titleOf(chartRoot)
        if (read) charts.push({ ...read, ...place })
        else unread.push({ ...place, ...(title && { title }) })
      }
    }
    if (charts.length > 0) found.charts = charts
    if (unread.length > 0) found.unread = unread
    if (found.filter || found.charts || found.unread) out.set(name, found)
  }
  return out
}
