// A workbook to and from Excel's .xlsx with ExcelJS: values, formulas with their last values,
// styles, merges, column widths, row heights, frozen panes, filters and charts, the last two partly
// through `xlsx-parts`, since ExcelJS keeps neither. What a workbook cannot hold, such as pictures,
// theme colors and charts laid out unlike its own, is left out on the way in, and what of that is
// content is counted (`xlsx-losses`).

import ExcelJS from 'exceljs'
import {
  BORDER_SIDES,
  cellName,
  columnName,
  filteredRows,
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_ROW_HEIGHT,
  normalFormula,
  parseRange,
  parseWorkbook,
  PastLimits,
  renamedSheets,
  renameInFormula,
  resolveCells,
  SHEET_LIMITS,
  stylesOf,
  withExcelNames,
  writeCells,
  type BorderStyle,
  type CellStyle,
  type CellValue,
  type ResolvedCell,
  type Workbook,
  type WorkbookSheet,
} from '@shared/artifact-sheet'
import { officeLosses, type OfficeLoss } from '@shared/artifact-office-file'
import { readXlsxParts } from '@shared/xlsx-read'
import { xlsxLosses } from './xlsx-losses'
import { addXlsxParts } from './xlsx-parts'

/** Excel's day 0, from which it counts dates. */
const EXCEL_EPOCH = Date.UTC(1899, 11, 30)
const DAY_MS = 86_400_000

/** Pixels from Excel's column width in characters, and back, at Calibri 11's 7 px digit. */
const pxOfWidth = (chars: number) => Math.round(chars * 7 + 5)
const widthOfPx = (px: number) => Math.max(0, (px - 5) / 7)
/** Pixels from a row height in points, and back. */
const pxOfHeight = (points: number) => Math.round((points * 4) / 3)
const heightOfPx = (px: number) => (px * 3) / 4

function argb(color: string): string {
  return `FF${color.slice(1).toUpperCase()}`
}

function colorOf(color: Partial<ExcelJS.Color> | undefined): string | undefined {
  const value = color?.argb
  if (typeof value !== 'string' || !/^[0-9A-Fa-f]{6,8}$/.test(value)) return undefined
  return `#${value.slice(-6).toLowerCase()}`
}

const BORDER_IN: Record<string, BorderStyle> = {
  thin: 'thin',
  hair: 'thin',
  dotted: 'dotted',
  dashed: 'dashed',
  dashDot: 'dashed',
  dashDotDot: 'dashed',
  medium: 'medium',
  mediumDashed: 'dashed',
  mediumDashDot: 'dashed',
  mediumDashDotDot: 'dashed',
  slantDashDot: 'dashed',
  double: 'double',
  thick: 'thick',
}

function styleIn(cell: ExcelJS.Cell): CellStyle {
  const style: CellStyle = {}
  const font = cell.font ?? {}
  if (font.bold) style.bold = true
  if (font.italic) style.italic = true
  if (font.underline) style.underline = true
  if (font.strike) style.strike = true
  const color = colorOf(font.color)
  if (color && color !== '#000000') style.color = color
  if (typeof font.size === 'number' && font.size !== 11 && font.size <= SHEET_LIMITS.fontSize) {
    style.size = font.size
  }
  if (font.name && font.name !== 'Calibri' && font.name.length <= SHEET_LIMITS.font) {
    style.font = font.name
  }
  const fill = cell.fill
  if (fill?.type === 'pattern' && fill.pattern === 'solid') {
    const fg = colorOf(fill.fgColor)
    if (fg) style.fill = fg
  }
  const alignment = cell.alignment ?? {}
  if (alignment.horizontal === 'left' || alignment.horizontal === 'right') {
    style.align = alignment.horizontal
  } else if (alignment.horizontal === 'center' || alignment.horizontal === 'centerContinuous') {
    style.align = 'center'
  }
  if (alignment.vertical === 'top') style.valign = 'top'
  else if (alignment.vertical === 'middle') style.valign = 'middle'
  if (alignment.wrapText) style.wrap = true
  if (cell.numFmt && cell.numFmt !== 'General' && cell.numFmt.length <= SHEET_LIMITS.numberFormat) {
    style.format = cell.numFmt
  }
  const border = cell.border ?? {}
  for (const side of BORDER_SIDES) {
    const line = border[side]
    const kind = line?.style ? BORDER_IN[line.style] : undefined
    if (!kind) continue
    const lineColor = colorOf(line?.color)
    style.border = {
      ...style.border,
      [side]: lineColor ? { style: kind, color: lineColor } : { style: kind },
    }
  }
  return style
}

function plain(value: unknown): CellValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return value.slice(0, SHEET_LIMITS.text)
  if (typeof value === 'boolean') return value
  if (value instanceof Date) return (value.getTime() - EXCEL_EPOCH) / DAY_MS
  if (typeof value === 'object') {
    const o = value as {
      richText?: { text: string }[]
      text?: unknown
      error?: unknown
      result?: unknown
    }
    if (Array.isArray(o.richText))
      return o.richText
        .map((run) => run.text)
        .join('')
        .slice(0, SHEET_LIMITS.text)
    // A link's text, which may be rich text itself.
    if (o.text !== undefined) return plain(o.text)
    if (typeof o.error === 'string') return o.error
  }
  return null
}

/** What reading the sheets leaves out, counted over all of them. */
interface Left {
  past: PastLimits
  merges: number
  formulas: number
  texts: number
}

/** The text a cell holds, however it is written; undefined for any other value. */
function textLength(value: unknown): number {
  if (typeof value === 'string') return value.length
  const o = (value ?? {}) as { richText?: { text: string }[]; text?: unknown }
  if (Array.isArray(o.richText)) return o.richText.reduce((sum, run) => sum + run.text.length, 0)
  return o.text === undefined ? 0 : textLength(o.text)
}

function sheetIn(
  sheet: ExcelJS.Worksheet,
  name: string,
  renamed: (formula: string) => string,
  left: Left,
): { sheet: WorkbookSheet; cells: ResolvedCell[]; blanks: ResolvedCell[] } {
  const cells: ResolvedCell[] = []
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      if (cell.isMerged && cell.master !== cell) return
      if (rowNumber > SHEET_LIMITS.rows || colNumber > SHEET_LIMITS.columns) {
        // A cell that is only formatted, as whole columns often are, holds nothing to lose.
        const filled = !!cell.formula || (cell.value !== null && cell.value !== '')
        if (filled) left.past.leaves(rowNumber - 1, colNumber - 1)
        return
      }
      const formula =
        typeof cell.formula === 'string' && cell.formula !== '' ? renamed(cell.formula) : null
      const value = formula ? plain(cell.result) : plain(cell.value)
      const style = styleIn(cell)
      if (value === null && formula === null && Object.keys(style).length === 0) return
      if (formula && formula.length >= SHEET_LIMITS.formula) left.formulas++
      if (textLength(formula ? cell.result : cell.value) > SHEET_LIMITS.text) left.texts++
      cells.push({
        row: rowNumber - 1,
        col: colNumber - 1,
        value,
        formula: formula && formula.length < SHEET_LIMITS.formula ? normalFormula(formula) : null,
        style,
      })
    })
  })
  const blanks: ResolvedCell[] = []
  // ExcelJS walks either the filled cells or every address, so the cells it holds are looked up.
  for (let r = 1; r <= Math.min(sheet.rowCount, SHEET_LIMITS.rows); r++) {
    const row = sheet.findRow(r)
    for (let c = 1; c <= Math.min(row?.cellCount ?? 0, SHEET_LIMITS.columns); c++) {
      const cell = row?.findCell(c)
      if (cell?.type !== ExcelJS.ValueType.Null) continue
      const style = styleIn(cell)
      // Only what shows on an empty cell counts: fonts and formats alone would fill whole grids.
      if (!style.fill && !style.border) continue
      blanks.push({ row: r - 1, col: c - 1, value: null, formula: null, style })
    }
  }
  const out: WorkbookSheet = { name, cells: {} }
  const columns: Record<string, number> = {}
  sheet.columns?.forEach((column, i) => {
    if (i >= SHEET_LIMITS.columns || typeof column.width !== 'number') return
    const px = pxOfWidth(column.width)
    if (px !== DEFAULT_COLUMN_WIDTH && px >= 2)
      columns[columnName(i)] = Math.min(px, SHEET_LIMITS.width)
  })
  if (Object.keys(columns).length > 0) out.columns = columns
  const rows: Record<string, number> = {}
  sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    if (rowNumber > SHEET_LIMITS.rows || typeof row.height !== 'number') return
    const px = pxOfHeight(row.height)
    if (px !== DEFAULT_ROW_HEIGHT && px >= 4)
      rows[String(rowNumber)] = Math.min(px, SHEET_LIMITS.height)
  })
  if (Object.keys(rows).length > 0) out.rows = rows
  const merged = (sheet.model as { merges?: string[] }).merges ?? []
  const merges = merged
    .filter((merge) => {
      const range = parseRange(merge)
      return !!range && range.r2 < SHEET_LIMITS.rows && range.c2 < SHEET_LIMITS.columns
    })
    .slice(0, SHEET_LIMITS.merges)
  if (merges.length > 0) out.merges = merges
  left.merges += merged.length - merges.length
  left.past.nextSheet()
  const view = sheet.views?.find((v) => v.state === 'frozen') as
    { xSplit?: number; ySplit?: number } | undefined
  if (view && ((view.ySplit ?? 0) > 0 || (view.xSplit ?? 0) > 0)) {
    out.freeze = {
      ...(view.ySplit ? { rows: Math.min(view.ySplit, SHEET_LIMITS.rows - 1) } : {}),
      ...(view.xSplit ? { columns: Math.min(view.xSplit, SHEET_LIMITS.columns - 1) } : {}),
    }
  }
  return { sheet: out, cells, blanks }
}

export interface XlsxRead {
  book: Workbook
  /** The content of the file the workbook does not hold. */
  lost: OfficeLoss[]
  /** Sheets hidden in the file, which a workbook shows like any other. */
  hiddenSheets: number
}

/** A workbook from an .xlsx file's bytes. Throws when it does not read. */
export async function xlsxWorkbook(bytes: Uint8Array): Promise<XlsxRead> {
  const file = new ExcelJS.Workbook()
  // ExcelJS cuts a longer name at 31 units, through a character too, and refuses the file when two
  // then match, so the sheets get their new names from the parsed file before it makes them.
  const originals = new Map<string, string>()
  const known = new Set<string>()
  let renamed = new Map<string, string>()
  Object.defineProperty(file, 'model', {
    set(model: { worksheets: { name?: string }[] }) {
      const all = model.worksheets.flatMap((sheet) => sheet.name ?? [])
      for (const name of all) known.add(name.toLowerCase())
      renamed = renamedSheets(
        all,
        (name) => name.length <= SHEET_LIMITS.name && !/^\s+$/.test(name),
      )
      for (const sheet of model.worksheets) {
        const next = sheet.name === undefined ? undefined : renamed.get(sheet.name.toLowerCase())
        if (next === undefined) continue
        originals.set(next, sheet.name!)
        sheet.name = next
      }
      Reflect.set(ExcelJS.Workbook.prototype, 'model', model, file)
    },
  })
  const follow = (formula: string) =>
    renamed.size > 0 ? renameInFormula(formula, renamed, known) : formula
  await file.xlsx.load(Buffer.from(bytes) as unknown as ArrayBuffer)
  const styles = new Map<string, { name: string; style: CellStyle }>()
  const sheets: WorkbookSheet[] = []
  const byName = new Map<string, WorkbookSheet>()
  const blanks: { sheet: WorkbookSheet; cells: ResolvedCell[] }[] = []
  let total = 0
  const left: Left = { past: new PastLimits(), merges: 0, formulas: 0, texts: 0 }
  for (const worksheet of file.worksheets.slice(0, SHEET_LIMITS.sheets)) {
    const read = sheetIn(worksheet, worksheet.name, follow, left)
    const kept = read.cells.slice(0, Math.max(0, SHEET_LIMITS.cells - total))
    total += kept.length
    left.past.cells += read.cells.length - kept.length
    read.sheet.cells = writeCells(kept, styles)
    blanks.push({ sheet: read.sheet, cells: read.blanks })
    sheets.push(read.sheet)
    byName.set(originals.get(worksheet.name) ?? worksheet.name, read.sheet)
  }
  // Empty cells take only the room every sheet's filled ones left.
  for (const { sheet, cells } of blanks) {
    for (const cell of cells) {
      if (total >= SHEET_LIMITS.cells || styles.size >= SHEET_LIMITS.styles) break
      Object.assign(sheet.cells, writeCells([cell], styles))
      total++
    }
  }
  for (const [name, parts] of await readXlsxParts(bytes, byName)) {
    const sheet = byName.get(name)
    if (!sheet) continue
    // Each is kept only when it passes the checks any write of it does.
    const passes = (extra: Partial<WorkbookSheet>) =>
      'book' in parseWorkbook(JSON.stringify({ sheets: [{ name: 'Sheet1', cells: {}, ...extra }] }))
    if (parts.filter && passes({ filter: parts.filter })) sheet.filter = parts.filter
    const charts = (parts.charts ?? []).filter((chart) => passes({ charts: [chart] }))
    if (charts.length > 0) sheet.charts = charts
  }
  const parts = await xlsxLosses(bytes, {
    charts: sheets.reduce((sum, sheet) => sum + (sheet.charts?.length ?? 0), 0),
    filterValues: SHEET_LIMITS.filterValues,
  })
  const filters = file.worksheets.filter(
    (sheet) => sheet.autoFilter && !byName.get(originals.get(sheet.name) ?? sheet.name)?.filter,
  ).length
  if (sheets.length === 0) sheets.push({ name: 'Sheet1', cells: {} })
  return {
    book: { ...(styles.size > 0 && { styles: stylesOf(styles) }), sheets },
    lost: officeLosses({
      ...parts,
      ...left.past.counts(),
      sheets: file.worksheets.length - Math.min(file.worksheets.length, SHEET_LIMITS.sheets),
      texts: left.texts,
      formulas: left.formulas + (parts.formulas ?? 0),
      merges: left.merges,
      filters: filters + (parts.filters ?? 0),
    }),
    hiddenSheets: file.worksheets.filter((sheet) => sheet.state !== 'visible').length,
  }
}

const BORDER_OUT: Record<BorderStyle, ExcelJS.BorderStyle> = {
  thin: 'thin',
  medium: 'medium',
  thick: 'thick',
  dashed: 'dashed',
  dotted: 'dotted',
  double: 'double',
}

function styleOut(target: ExcelJS.Cell, style: CellStyle): void {
  const font: Partial<ExcelJS.Font> = {}
  if (style.bold) font.bold = true
  if (style.italic) font.italic = true
  if (style.underline) font.underline = true
  if (style.strike) font.strike = true
  if (style.color) font.color = { argb: argb(style.color) }
  if (style.size) font.size = style.size
  if (style.font) font.name = style.font
  if (Object.keys(font).length > 0) target.font = font
  if (style.fill) {
    target.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(style.fill) } }
  }
  if (style.align || style.valign || style.wrap) {
    target.alignment = {
      ...(style.align && { horizontal: style.align }),
      ...(style.valign && { vertical: style.valign }),
      ...(style.wrap && { wrapText: true }),
    }
  }
  if (style.format) target.numFmt = style.format
  if (style.border) {
    const border: Partial<ExcelJS.Borders> = {}
    for (const side of BORDER_SIDES) {
      const line = style.border[side]
      if (!line) continue
      border[side] = {
        style: BORDER_OUT[line.style],
        ...(line.color && { color: { argb: argb(line.color) } }),
      }
    }
    target.border = border
  }
}

/** A workbook as an .xlsx file, which Excel calculates again when it opens. */
export async function workbookXlsx(title: string, workbook: Workbook): Promise<Uint8Array> {
  const book = withExcelNames(workbook)
  const file = new ExcelJS.Workbook()
  file.title = book.title ?? title
  file.calcProperties.fullCalcOnLoad = true
  for (const sheet of book.sheets) {
    const rows = sheet.freeze?.rows ?? 0
    const columns = sheet.freeze?.columns ?? 0
    const worksheet = file.addWorksheet(sheet.name, {
      views: rows > 0 || columns > 0 ? [{ state: 'frozen', xSplit: columns, ySplit: rows }] : [],
    })
    for (const [letters, px] of Object.entries(sheet.columns ?? {})) {
      worksheet.getColumn(letters).width = widthOfPx(px)
    }
    for (const [row, px] of Object.entries(sheet.rows ?? {})) {
      worksheet.getRow(Number(row)).height = heightOfPx(px)
    }
    for (const cell of resolveCells(book, sheet)) {
      const target = worksheet.getCell(cellName(cell))
      if (cell.formula !== null) {
        target.value = {
          formula: cell.formula.slice(1),
          ...(cell.value !== null && { result: cell.value }),
        } as ExcelJS.CellFormulaValue
      } else if (cell.value !== null) target.value = cell.value
      styleOut(target, cell.style)
    }
    for (const merge of sheet.merges ?? []) worksheet.mergeCells(merge)
    if (sheet.filter) {
      worksheet.autoFilter = sheet.filter.range
      // Excel shows a filter's rows as they were saved, so the ones it leaves out are hidden here.
      for (const row of filteredRows(book, sheet)) worksheet.getRow(row + 1).hidden = true
    }
  }
  return addXlsxParts(new Uint8Array(await file.xlsx.writeBuffer()), book)
}
