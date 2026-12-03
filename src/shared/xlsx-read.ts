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
