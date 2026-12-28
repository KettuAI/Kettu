// A workbook in `workbook.json` as the grid's own data, and the grid's data back as a workbook,
// so what the user edits in the grid is saved in Kettu's format.

import {
  BooleanNumber,
  BorderStyleTypes,
  CellValueType,
  HorizontalAlign,
  LocaleType,
  VerticalAlign,
  WrapStrategy,
  type IBorderData,
  type ICellData,
  type IStyleData,
  type IWorkbookData,
  type IWorksheetData,
} from '@univerjs/presets'
import {
  BORDER_SIDES,
  cellName,
  columnIndex,
  columnName,
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_ROW_HEIGHT,
  EXCEL_LAST_COLUMN,
  EXCEL_LAST_ROW,
  isTextOf,
  normalColor,
  normalFormula,
  parseRange,
  rangeName,
  resolveCells,
  SHEET_BORDER_COLOR,
  SHEET_LIMITS,
  stylesOf,
  writeCells,
  type BorderStyle,
  type CellStyle,
  type CellValue,
  type FilterColumn,
  type FilterOperator,
  type FilterRule,
  type LineSpan,
  type ResolvedCell,
  type SheetFilter,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'
import { hiddenSpans, linesText } from '@shared/sheet-lines'

import { COLUMN_HEADER_HEIGHT, ROW_HEADER_WIDTH } from './metrics'

/** How far past its content a sheet's grid reaches, so there is room to type into. */
const ROOM_ROWS = 100
const ROOM_COLUMNS = 26

const BORDER_IN: Record<BorderStyle, BorderStyleTypes> = {
  thin: BorderStyleTypes.THIN,
  medium: BorderStyleTypes.MEDIUM,
  thick: BorderStyleTypes.THICK,
  dashed: BorderStyleTypes.DASHED,
  dotted: BorderStyleTypes.DOTTED,
  double: BorderStyleTypes.DOUBLE,
}

const SIDE_KEYS = { top: 't', right: 'r', bottom: 'b', left: 'l' } as const

/** The resource the grid's filter plugin keeps every sheet's filter in, by sheet id. */
const FILTER_RESOURCE = 'SHEET_FILTER_PLUGIN'

const OPERATORS: Record<FilterOperator, string> = {
  '=': 'equal',
  '!=': 'notEqual',
  '>': 'greaterThan',
  '>=': 'greaterThanOrEqual',
  '<': 'lessThan',
  '<=': 'lessThanOrEqual',
}

interface GridFilterColumn {
  colId: number
  filters?: { blank?: true; filters?: string[] }
  customFilters?: { and?: 1; customFilters: { val: string | number; operator?: string }[] }
}

interface GridFilter {
  ref: { startRow: number; endRow: number; startColumn: number; endColumn: number }
  filterColumns?: GridFilterColumn[]
}

function gridFilter(filter: SheetFilter): GridFilter | null {
  const range = parseRange(filter.range)
  if (!range) return null
  const filterColumns: GridFilterColumn[] = []
  for (const [letters, column] of Object.entries(filter.columns ?? {})) {
    const colId = columnIndex(letters)
    if (colId < 0) continue
    filterColumns.push(
      'values' in column
        ? { colId, filters: { filters: column.values, ...(column.blank && { blank: true }) } }
        : {
            colId,
            customFilters: {
              ...(column.and && { and: 1 as const }),
              customFilters: column.rules.map((rule) => ({
                val: rule.value,
                operator: OPERATORS[rule.op],
              })),
            },
          },
    )
  }
  return {
    ref: { startRow: range.r1, endRow: range.r2, startColumn: range.c1, endColumn: range.c2 },
    filterColumns: filterColumns.sort((a, b) => a.colId - b.colId),
  }
}

function filterOf(value: unknown): SheetFilter | null {
  const grid = value as Partial<GridFilter> | null
  const ref = grid?.ref
  if (
    !ref ||
    ![ref.startRow, ref.endRow, ref.startColumn, ref.endColumn].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    ref.endRow >= SHEET_LIMITS.rows ||
    ref.endColumn >= SHEET_LIMITS.columns
  ) {
    return null
  }
  const columns: Record<string, FilterColumn> = {}
  for (const column of grid.filterColumns ?? []) {
    if (
      !Number.isSafeInteger(column.colId) ||
      column.colId < ref.startColumn ||
      column.colId > ref.endColumn
    ) {
      continue
    }
    const letters = columnName(column.colId)
    if (column.filters) {
      const rawValues = column.filters.filters ?? []
      if (
        rawValues.length > SHEET_LIMITS.filterValues ||
        rawValues.some((v) => typeof v !== 'string' || v.length > SHEET_LIMITS.filterValue)
      ) {
        continue
      }
      const values = rawValues
      columns[letters] = column.filters.blank ? { values, blank: true } : { values }
    } else if (column.customFilters) {
      const rawRules = column.customFilters.customFilters
      if (rawRules.length === 0 || rawRules.length > 2) continue
      const rules: FilterRule[] = []
      let valid = true
      for (const f of rawRules) {
        const op = (Object.keys(OPERATORS) as FilterOperator[]).find(
          (key) => OPERATORS[key] === (f.operator ?? 'equal'),
        )
        const value = f.val
        if (
          !op ||
          (typeof value !== 'number' && typeof value !== 'string') ||
          (typeof value === 'string' && value.length > SHEET_LIMITS.filterValue)
        ) {
          valid = false
          break
        }
        rules.push({ op, value })
      }
      if (valid && rules.length > 0) {
        columns[letters] = column.customFilters.and ? { rules, and: true } : { rules }
      }
    }
  }
  const range = rangeName({
    r1: ref.startRow,
    c1: ref.startColumn,
    r2: ref.endRow,
    c2: ref.endColumn,
  })
  return Object.keys(columns).length > 0 ? { range, columns } : { range }
}

function styleData(style: CellStyle): IStyleData {
  const data: IStyleData = {}
  if (style.bold) data.bl = BooleanNumber.TRUE
  if (style.italic) data.it = BooleanNumber.TRUE
  if (style.underline) data.ul = { s: BooleanNumber.TRUE }
  if (style.strike) data.st = { s: BooleanNumber.TRUE }
  if (style.color) data.cl = { rgb: normalColor(style.color) }
  if (style.fill) data.bg = { rgb: normalColor(style.fill) }
  if (style.size) data.fs = style.size
  if (style.font) data.ff = style.font
  if (style.align) {
    data.ht =
      style.align === 'left'
        ? HorizontalAlign.LEFT
        : style.align === 'center'
          ? HorizontalAlign.CENTER
          : HorizontalAlign.RIGHT
  }
  if (style.valign) {
    data.vt =
      style.valign === 'top'
        ? VerticalAlign.TOP
        : style.valign === 'middle'
          ? VerticalAlign.MIDDLE
          : VerticalAlign.BOTTOM
  }
  if (style.wrap) data.tb = WrapStrategy.WRAP
  if (style.format) data.n = { pattern: style.format }
  if (style.border) {
    const border: IBorderData = {}
    for (const side of BORDER_SIDES) {
      const line = style.border[side]
      if (!line) continue
      border[SIDE_KEYS[side]] = {
        s: BORDER_IN[line.style],
        cl: { rgb: line.color ? normalColor(line.color) : SHEET_BORDER_COLOR },
      }
    }
    data.bd = border
  }
  return data
}

/** What of a cell the grid neither shows nor changes, which it carries along with the cell. */
type KeptOfCell = Pick<ResolvedCell, 'text'> &
  Pick<CellStyle, 'unlocked' | 'hideFormula'> & {
    error?: { value: string; formula: string | null }
  }

/** What of a sheet the grid has no place for, by the sheet's id. */
export type KeptOfSheet = Pick<WorkbookSheet, 'charts' | 'hidden' | 'protection'> & {
  /** Where rows or columns hidden to Excel's last one, past the grid, start. */
  endless?: { rows?: number; columns?: number }
}

export function keptOfSheet(sheet: WorkbookSheet): KeptOfSheet {
  const { charts, hidden, protection } = sheet
  const rows = hiddenSpans(sheet, 'rows').at(-1)
  const columns = hiddenSpans(sheet, 'columns').at(-1)
  return {
    ...(charts?.length && { charts }),
    ...(hidden && { hidden }),
    ...(protection && { protection }),
    endless: {
      ...(rows?.to === EXCEL_LAST_ROW && { rows: rows.from }),
      ...(columns?.to === EXCEL_LAST_COLUMN && { columns: columns.from }),
    },
  }
}

function cellData(cell: ResolvedCell): ICellData {
  const data: ICellData = {}
  if (cell.formula !== null) data.f = cell.formula
  if (cell.value !== null) {
    if (typeof cell.value === 'boolean') {
      data.v = cell.value ? 1 : 0
      data.t = CellValueType.BOOLEAN
    } else {
      data.v = cell.value
      data.t = typeof cell.value === 'number' ? CellValueType.NUMBER : CellValueType.STRING
    }
  }
  if (Object.keys(cell.style).length > 0) data.s = styleData(cell.style)
  const { text, error, style } = cell
  const kept: KeptOfCell = {
    ...(text !== undefined && { text }),
    ...(error &&
      typeof cell.value === 'string' && {
        error: { value: cell.value, formula: cell.formula },
      }),
    ...(style.unlocked && { unlocked: true }),
    ...(style.hideFormula && { hideFormula: true }),
  }
  if (Object.keys(kept).length > 0) data.custom = kept
  return data
}

function sheetData(book: Workbook, sheet: WorkbookSheet, id: string): Partial<IWorksheetData> {
  const cells = resolveCells(book, sheet)
  const cellMatrix: Record<number, Record<number, ICellData>> = {}
  let rows = 0
  let columns = 0
  for (const cell of cells) {
    ;(cellMatrix[cell.row] ??= {})[cell.col] = cellData(cell)
    rows = Math.max(rows, cell.row + 1)
    columns = Math.max(columns, cell.col + 1)
  }
  const mergeData = (sheet.merges ?? []).flatMap((merge) => {
    const range = parseRange(merge)
    if (!range) return []
    rows = Math.max(rows, range.r2 + 1)
    columns = Math.max(columns, range.c2 + 1)
    return [{ startRow: range.r1, endRow: range.r2, startColumn: range.c1, endColumn: range.c2 }]
  })
  // Lines hidden past the content are in the grid too, and the start of a stretch to the end.
  const hidden = { rows: hiddenSpans(sheet, 'rows'), columns: hiddenSpans(sheet, 'columns') }
  for (const { from, to } of hidden.rows) {
    rows = Math.max(rows, (to === EXCEL_LAST_ROW ? from : to) + 1)
  }
  for (const { from, to } of hidden.columns) {
    columns = Math.max(columns, (to === EXCEL_LAST_COLUMN ? from : to) + 1)
  }
  const rowCount = Math.min(SHEET_LIMITS.rows, Math.max(rows + ROOM_ROWS, 200))
  const columnCount = Math.min(SHEET_LIMITS.columns, Math.max(columns + 4, ROOM_COLUMNS))
  const columnData: Record<number, { w?: number; hd?: BooleanNumber }> = {}
  for (const [letters, width] of Object.entries(sheet.columns ?? {})) {
    const col = columnIndex(letters)
    if (col >= 0) columnData[col] = { w: width }
  }
  const rowData: Record<number, { h?: number; hd?: BooleanNumber }> = {}
  for (const [row, height] of Object.entries(sheet.rows ?? {}))
    rowData[Number(row) - 1] = { h: height }
  for (const [spans, data, count] of [
    [hidden.rows, rowData, rowCount],
    [hidden.columns, columnData, columnCount],
  ] as const) {
    for (const { from, to } of spans) {
      for (let i = from; i <= Math.min(to, count - 1); i++) (data[i] ??= {}).hd = BooleanNumber.TRUE
    }
  }
  const frozenRows = sheet.freeze?.rows ?? 0
  const frozenColumns = sheet.freeze?.columns ?? 0
  return {
    id,
    name: sheet.name,
    cellData: cellMatrix,
    mergeData,
    columnData,
    rowData,
    rowCount,
    columnCount,
    hidden: sheet.hidden ? BooleanNumber.TRUE : BooleanNumber.FALSE,
    defaultColumnWidth: DEFAULT_COLUMN_WIDTH,
    defaultRowHeight: DEFAULT_ROW_HEIGHT,
    rowHeader: { width: ROW_HEADER_WIDTH },
    columnHeader: { height: COLUMN_HEADER_HEIGHT },
    freeze: {
      xSplit: frozenColumns,
      ySplit: frozenRows,
      startRow: frozenRows > 0 ? frozenRows : -1,
      startColumn: frozenColumns > 0 ? frozenColumns : -1,
    },
    showGridlines: BooleanNumber.TRUE,
  }
}

/** A sheet's id in the grid's data, by its place in the workbook. */
export function sheetId(index: number): string {
  return `sheet-${index}`
}

/** The grid's data for a workbook; `face` is the font cells take when they name none. */
export function univerData(book: Workbook, face: string): Partial<IWorkbookData> {
  const sheets: Record<string, Partial<IWorksheetData>> = {}
  const order: string[] = []
  const filters: Record<string, GridFilter> = {}
  book.sheets.forEach((sheet, index) => {
    const id = sheetId(index)
    order.push(id)
    sheets[id] = { ...sheetData(book, sheet, id), defaultStyle: { ff: face, fs: 10 } }
    const filter = sheet.filter ? gridFilter(sheet.filter) : null
    if (filter) filters[id] = filter
  })
  return {
    id: 'workbook',
    name: book.title ?? '',
    locale: LocaleType.EN_US,
    sheetOrder: order,
    styles: {},
    sheets,
    resources: [{ name: FILTER_RESOURCE, data: JSON.stringify(filters) }],
  }
}

const BORDER_OUT: Partial<Record<BorderStyleTypes, BorderStyle>> = {
  [BorderStyleTypes.THIN]: 'thin',
  [BorderStyleTypes.HAIR]: 'thin',
  [BorderStyleTypes.DOTTED]: 'dotted',
  [BorderStyleTypes.DASHED]: 'dashed',
  [BorderStyleTypes.DASH_DOT]: 'dashed',
  [BorderStyleTypes.DASH_DOT_DOT]: 'dashed',
  [BorderStyleTypes.MEDIUM_DASHED]: 'dashed',
  [BorderStyleTypes.MEDIUM_DASH_DOT]: 'dashed',
  [BorderStyleTypes.MEDIUM_DASH_DOT_DOT]: 'dashed',
  [BorderStyleTypes.SLANT_DASH_DOT]: 'dashed',
  [BorderStyleTypes.DOUBLE]: 'double',
  [BorderStyleTypes.MEDIUM]: 'medium',
  [BorderStyleTypes.THICK]: 'thick',
}

const COLOR = /^#[0-9a-fA-F]{6}$/

function color(value: unknown): string | undefined {
  const rgb =
    typeof value === 'object' && value !== null ? (value as { rgb?: unknown }).rgb : undefined
  return typeof rgb === 'string' && COLOR.test(rgb) ? rgb.toLowerCase() : undefined
}

function styleOf(data: IStyleData | null | undefined | void, face: string): CellStyle {
  if (!data) return {}
  const style: CellStyle = {}
  if (data.bl === BooleanNumber.TRUE) style.bold = true
  if (data.it === BooleanNumber.TRUE) style.italic = true
  if (data.ul?.s === BooleanNumber.TRUE) style.underline = true
  if (data.st?.s === BooleanNumber.TRUE) style.strike = true
  const text = color(data.cl)
  if (text && text !== SHEET_BORDER_COLOR) style.color = text
  const fill = color(data.bg)
  if (fill) style.fill = fill
  if (
    typeof data.fs === 'number' &&
    data.fs !== 10 &&
    data.fs >= 1 &&
    data.fs <= SHEET_LIMITS.fontSize
  ) {
    style.size = data.fs
  }
  if (typeof data.ff === 'string' && data.ff !== face && data.ff.length <= SHEET_LIMITS.font) {
    style.font = data.ff
  }
  if (data.ht === HorizontalAlign.LEFT) style.align = 'left'
  else if (data.ht === HorizontalAlign.CENTER) style.align = 'center'
  else if (data.ht === HorizontalAlign.RIGHT) style.align = 'right'
  if (data.vt === VerticalAlign.TOP) style.valign = 'top'
  else if (data.vt === VerticalAlign.MIDDLE) style.valign = 'middle'
  if (data.tb === WrapStrategy.WRAP) style.wrap = true
  const pattern = data.n?.pattern
  if (
    typeof pattern === 'string' &&
    pattern !== '' &&
    pattern.length <= SHEET_LIMITS.numberFormat
  ) {
    style.format = pattern
  }
  for (const side of BORDER_SIDES) {
    const line = data.bd?.[SIDE_KEYS[side]]
    const kind = line ? BORDER_OUT[line.s] : undefined
    if (!kind) continue
    const lineColor = color(line?.cl)
    style.border = {
      ...style.border,
      [side]:
        lineColor && lineColor !== SHEET_BORDER_COLOR
          ? { style: kind, color: lineColor }
          : { style: kind },
    }
  }
  return style
}

/**
 * The text of a cell the grid keeps as rich text, as it does one of several lines typed in place:
 * its lines end in `\r` and the whole in one more line end, and other control characters mark
 * places in it. Null for any other cell.
 */
export function richText(data: Pick<ICellData, 'p'> | null | undefined): string | null {
  const stream = data?.p?.body?.dataStream
  if (!stream) return null
  return (
    stream
      .replace(/\r?\n$/, '')
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
  )
}

/** A formula's result as far as a cell holds it, never ending in half a character. */
function resultText(text: string): string {
  if (text.length <= SHEET_LIMITS.text) return text
  return text.slice(0, SHEET_LIMITS.text).replace(/[\ud800-\udbff]$/, '')
}

/** What a cell holds; text past the limit stays whole, so the save is refused and nothing is lost. */
function valueOf(data: ICellData): CellValue {
  const rich = data.f ? null : richText(data)
  if (rich) return rich
  const v = data.v
  if (v === null || v === undefined) return null
  if (data.t === CellValueType.BOOLEAN) return v === true || v === 1 || v === 'TRUE' || v === 'true'
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v
  // Text typed after an apostrophe is kept plain, its lines ended as in rich text.
  const text = data.t === CellValueType.FORCE_STRING ? String(v).replace(/\r\n?/g, '\n') : String(v)
  return data.f ? resultText(text) : text
}

/** The lines the grid hides by hand, the last of them run on from `endless` past the grid. */
function hiddenOf(
  kind: 'rows' | 'columns',
  data: Record<number, { hd?: BooleanNumber } | null | undefined> | undefined,
  count: number | undefined,
  endless: number | undefined,
): string[] {
  const spans: LineSpan[] = Object.keys(data ?? {})
    .map(Number)
    .filter((n) => n < SHEET_LIMITS[kind] && data?.[n]?.hd === BooleanNumber.TRUE)
    .sort((a, b) => a - b)
    .map((n) => ({ from: n, to: n }))
  if (endless === undefined) return linesText(kind, spans)
  const to = kind === 'rows' ? EXCEL_LAST_ROW : EXCEL_LAST_COLUMN
  const last = spans.at(-1)
  if (endless >= SHEET_LIMITS[kind]) spans.push({ from: endless, to })
  else if (last && last.to === Math.min(count ?? 0, SHEET_LIMITS[kind]) - 1) last.to = to
  return linesText(kind, spans)
}

function savedFilters(data: IWorkbookData): Record<string, unknown> {
  const saved = data.resources?.find((r) => r.name === FILTER_RESOURCE)?.data
  if (!saved) return {}
  try {
    const parsed = JSON.parse(saved) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * The grid's saved data as a workbook, with the title and protection of the workbook it was made
 * from; `face`, the font it gave every cell, is left out of the cells' styles. What the grid does
 * not hold of a sheet, such as its charts, is given by the sheet's id.
 */
export function workbookOf(
  data: IWorkbookData,
  { title, protection }: Pick<Workbook, 'title' | 'protection'>,
  face: string,
  kept: ReadonlyMap<string, KeptOfSheet>,
): Workbook {
  const styles = new Map<string, { name: string; style: CellStyle }>()
  const filters = savedFilters(data)
  const named = data.styles ?? {}
  const sheets: WorkbookSheet[] = []
  let total = 0
  for (const id of data.sheetOrder.slice(0, SHEET_LIMITS.sheets)) {
    const sheet = data.sheets[id]
    if (!sheet) continue
    const cells: ResolvedCell[] = []
    for (const [rowKey, row] of Object.entries(sheet.cellData ?? {})) {
      const rowIndex = Number(rowKey)
      if (!row || rowIndex >= SHEET_LIMITS.rows) continue
      for (const [colKey, cell] of Object.entries(row) as [
        string,
        ICellData | null | undefined,
      ][]) {
        const colIndex = Number(colKey)
        if (!cell || colIndex >= SHEET_LIMITS.columns || total >= SHEET_LIMITS.cells) continue
        const style = styleOf(typeof cell.s === 'string' ? named[cell.s] : cell.s, face)
        const { text, error, unlocked, hideFormula } = (cell.custom ?? {}) as KeptOfCell
        if (unlocked) style.unlocked = true
        if (hideFormula) style.hideFormula = true
        const formula =
          typeof cell.f === 'string' && cell.f.length > 1 ? normalFormula(cell.f) : null
        const value = valueOf(cell)
        // Lines typed in place show as lines again only in a cell that wraps, as in Excel.
        if (value !== cell.v && typeof value === 'string' && value.includes('\n')) style.wrap = true
        if (value === null && formula === null && Object.keys(style).length === 0) continue
        total++
        const same = text !== undefined && isTextOf(text, { v: value, f: formula })
        const sameError =
          error !== undefined &&
          typeof value === 'string' &&
          value !== '' &&
          value === error.value &&
          formula === error.formula
        cells.push({
          ...{ row: rowIndex, col: colIndex, value, formula, style },
          ...(same && { text }),
          ...(sameError && { error: true as const }),
        })
      }
    }
    cells.sort((a, b) => a.row - b.row || a.col - b.col)
    const out: WorkbookSheet = {
      name: sheet.name ?? `Sheet${sheets.length + 1}`,
      cells: writeCells(cells, styles),
    }
    const columns: Record<string, number> = {}
    for (const [colKey, column] of Object.entries(sheet.columnData ?? {})) {
      const col = Number(colKey)
      const width = column?.w
      if (col >= SHEET_LIMITS.columns || typeof width !== 'number') continue
      if (Math.round(width) !== DEFAULT_COLUMN_WIDTH && width >= 2) {
        columns[columnName(col)] = Math.min(Math.round(width), SHEET_LIMITS.width)
      }
    }
    if (Object.keys(columns).length > 0) out.columns = columns
    const rows: Record<string, number> = {}
    for (const [rowKey, row] of Object.entries(sheet.rowData ?? {})) {
      const index = Number(rowKey)
      const height = row?.h
      // A height the grid fitted to the content on its own is not the user's.
      if (
        index >= SHEET_LIMITS.rows ||
        typeof height !== 'number' ||
        row?.ia === BooleanNumber.TRUE
      )
        continue
      if (Math.round(height) !== DEFAULT_ROW_HEIGHT && height >= 4) {
        rows[String(index + 1)] = Math.min(Math.round(height), SHEET_LIMITS.height)
      }
    }
    if (Object.keys(rows).length > 0) out.rows = rows
    const merges = (sheet.mergeData ?? [])
      .filter((m) => m.endRow < SHEET_LIMITS.rows && m.endColumn < SHEET_LIMITS.columns)
      .map((m) => rangeName({ r1: m.startRow, c1: m.startColumn, r2: m.endRow, c2: m.endColumn }))
      .filter((name) => name.includes(':'))
    if (merges.length > 0) out.merges = merges.slice(0, SHEET_LIMITS.merges)
    const ySplit = sheet.freeze?.ySplit ?? 0
    const xSplit = sheet.freeze?.xSplit ?? 0
    if (ySplit > 0 || xSplit > 0) {
      out.freeze = { ...(ySplit > 0 && { rows: ySplit }), ...(xSplit > 0 && { columns: xSplit }) }
    }
    const filter = filterOf(filters[id])
    if (filter) out.filter = filter
    const its = kept.get(id)
    if (its?.charts && its.charts.length > 0) out.charts = its.charts
    if (its?.protection) out.protection = its.protection
    if (sheet.hidden === BooleanNumber.TRUE) out.hidden = its?.hidden ?? true
    const hiddenRows = hiddenOf('rows', sheet.rowData, sheet.rowCount, its?.endless?.rows)
    if (hiddenRows.length > 0) out.hiddenRows = hiddenRows
    const hiddenColumns = hiddenOf(
      ...(['columns', sheet.columnData, sheet.columnCount, its?.endless?.columns] as const),
    )
    if (hiddenColumns.length > 0) out.hiddenColumns = hiddenColumns
    sheets.push(out)
  }
  return {
    ...(title !== undefined && { title }),
    ...(styles.size > 0 && { styles: stylesOf(styles) }),
    sheets: sheets.length > 0 ? sheets : [{ name: 'Sheet1', cells: {} }],
    ...(protection && { protection }),
  }
}

/** A cell's address as the formula bar names it. */
export function addressOf(row: number, col: number): string {
  return cellName({ row, col })
}
