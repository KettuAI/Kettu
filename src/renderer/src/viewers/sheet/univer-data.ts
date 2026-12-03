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
  type ResolvedCell,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'

/** The header sizes the window's design takes: the column letters' row and the row numbers. */
export const COLUMN_HEADER_HEIGHT = 26
export const ROW_HEADER_WIDTH = 44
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
  const columnData: Record<number, { w: number }> = {}
  for (const [letters, width] of Object.entries(sheet.columns ?? {})) {
    const col = columnIndex(letters)
    if (col >= 0) columnData[col] = { w: width }
  }
  const rowData: Record<number, { h: number }> = {}
  for (const [row, height] of Object.entries(sheet.rows ?? {}))
    rowData[Number(row) - 1] = { h: height }
  const frozenRows = sheet.freeze?.rows ?? 0
  const frozenColumns = sheet.freeze?.columns ?? 0
  return {
    id,
    name: sheet.name,
    cellData: cellMatrix,
    mergeData,
    columnData,
    rowData,
    rowCount: Math.min(SHEET_LIMITS.rows, Math.max(rows + ROOM_ROWS, 200)),
    columnCount: Math.min(SHEET_LIMITS.columns, Math.max(columns + 4, ROOM_COLUMNS)),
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
  book.sheets.forEach((sheet, index) => {
    const id = sheetId(index)
    order.push(id)
    sheets[id] = { ...sheetData(book, sheet, id), defaultStyle: { ff: face, fs: 10 } }
  })
  return {
    id: 'workbook',
    name: book.title ?? '',
    locale: LocaleType.EN_US,
    sheetOrder: order,
    styles: {},
    sheets,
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

function valueOf(data: ICellData): CellValue {
  const v = data.v
  if (v === null || v === undefined) return null
  if (data.t === CellValueType.BOOLEAN) return v === true || v === 1 || v === 'TRUE' || v === 'true'
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v
  return String(v).slice(0, SHEET_LIMITS.text)
}

/**
 * The grid's saved data as a workbook, with the title of the workbook it was made from; `face`,
 * the font it gave every cell, is left out of the cells' styles.
 */
export function workbookOf(data: IWorkbookData, title: string | undefined, face: string): Workbook {
  const styles = new Map<string, { name: string; style: CellStyle }>()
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
        const formula =
          typeof cell.f === 'string' && cell.f.length > 1 && cell.f.length <= SHEET_LIMITS.formula
            ? normalFormula(cell.f)
            : null
        const value = valueOf(cell)
        if (value === null && formula === null && Object.keys(style).length === 0) continue
        total++
        cells.push({ row: rowIndex, col: colIndex, value, formula, style })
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
    sheets.push(out)
  }
  return {
    ...(title !== undefined && { title }),
    ...(styles.size > 0 && { styles: stylesOf(styles) }),
    sheets: sheets.length > 0 ? sheets : [{ name: 'Sheet1', cells: {} }],
  }
}

/** A cell's address as the formula bar names it. */
export function addressOf(row: number, col: number): string {
  return cellName({ row, col })
}
