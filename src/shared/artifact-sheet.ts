// The sheet type's content: a workbook in `workbook.json`, its sheets with their cells' values,
// formulas and styles, merges, column widths, row heights and frozen panes. Read alike by the
// host, which checks, compares, imports and exports it, and by the viewer and the window.

import { officeLosses, type OfficeLoss } from './artifact-office-file'
import {
  BOOK_PROTECTION,
  isProtection,
  SHEET_PROTECTION,
  type Protection,
} from './sheet-protection'

/** A cell's value as written: text, a number, true or false, or empty. */
export type CellValue = string | number | boolean | null

export const BORDER_STYLES = ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'] as const
export type BorderStyle = (typeof BORDER_STYLES)[number]

export interface BorderSide {
  style: BorderStyle
  /** `#rrggbb`; the text color when left out. */
  color?: string
}

export const BORDER_SIDES = ['top', 'right', 'bottom', 'left'] as const
export type BorderSideName = (typeof BORDER_SIDES)[number]

export interface CellStyle {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  /** The text color, `#rrggbb`. */
  color?: string
  /** The background, `#rrggbb`. */
  fill?: string
  /** The font size in points. */
  size?: number
  font?: string
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'middle' | 'bottom'
  wrap?: boolean
  /** A number format as Excel writes one, such as `$#,##0` or `0.0%`. */
  format?: string
  border?: Partial<Record<BorderSideName, BorderSide>>
  /** Whether the cell stays open to typing in Excel while its sheet is protected. */
  unlocked?: boolean
  /** Whether Excel keeps the cell's formula out of sight while its sheet is protected. */
  hideFormula?: boolean
}

/** A cell written out: its value, its formula with its last value, its style or a named one. */
export interface Cell {
  v?: CellValue
  /** A formula, with its `=`. */
  f?: string
  s?: string | CellStyle
  /** A number's text in the CSV file it is from, such as `1.10`; void once the number differs. */
  text?: string
  /** Whether `v` is an Excel error value (such as `#N/A`), rather than plain text. */
  error?: true
}

/** A cell as written in `cells`: its value alone, where text starting with `=` is a formula. */
export type CellInput = CellValue | Cell

export interface SheetFormat {
  range: string
  style: string | CellStyle
}

export interface WorkbookSheet {
  name: string
  /** By A1 address. */
  cells: Record<string, CellInput>
  /** Widths in pixels by column letters. */
  columns?: Record<string, number>
  /** Heights in pixels by row number from 1. */
  rows?: Record<string, number>
  merges?: string[]
  /** How many rows at the top and columns at the left stay in view. */
  freeze?: { rows?: number; columns?: number }
  /** Styles over ranges, under each cell's own. */
  formats?: SheetFormat[]
  /** The filter over a block of rows, its header row first, and what each column keeps. */
  filter?: SheetFilter
  /** Charts drawn over the grid from the sheet's own cells. */
  charts?: SheetChart[]
  /** Whether it has no tab; `very` as in Excel, whose menus do not offer to show it. */
  hidden?: true | 'very'
  /** Rows hidden by hand, as `5` or `8:12`; those its filter leaves out are not listed. */
  hiddenRows?: string[]
  /** Columns hidden, as `C` or `F:H`. */
  hiddenColumns?: string[]
  /** Its protection in Excel, kept for the file. */
  protection?: Protection
}

export const FILTER_OPERATORS = ['=', '!=', '>', '>=', '<', '<='] as const
export type FilterOperator = (typeof FILTER_OPERATORS)[number]

export interface FilterRule {
  op: FilterOperator
  value: string | number
}

/** What a filtered column keeps: rows whose shown text is one of `values`, or that pass `rules`. */
export type FilterColumn =
  { values: string[]; blank?: boolean } | { rules: FilterRule[]; and?: boolean }

export interface SheetFilter {
  /** The rows it covers, the header row first, as `A1:D20`. */
  range: string
  /** By column letters inside the range. */
  columns?: Record<string, FilterColumn>
}

export const CHART_TYPES = ['column', 'bar', 'line', 'area', 'pie'] as const
export type ChartType = (typeof CHART_TYPES)[number]

export interface SheetChart {
  type: ChartType
  /**
   * The cells it reads, as `A1:C7`: with `by` columns (the default) the first row names the series
   * and the first column the categories; with `by` rows the other way round.
   */
  data: string
  by?: 'columns' | 'rows'
  title?: string
  /** The cell its top left corner sits on. */
  at: string
  /** Its size in pixels. */
  width?: number
  height?: number
  /** Whether the series' names show; on when it has more than one series, and for a pie. */
  legend?: boolean
  /** Whether rows and columns that are hidden or filtered out are drawn too; off when left out. */
  hiddenCells?: boolean
}

/** A chart's size in pixels when the workbook gives none. */
export const CHART_WIDTH = 480
export const CHART_HEIGHT = 288

export interface Workbook {
  title?: string
  /** Named styles cells and formats may name. */
  styles?: Record<string, CellStyle>
  sheets: WorkbookSheet[]
  /** The protection of its structure in Excel, kept for the file. */
  protection?: Protection
}

export const SHEET_LIMITS = {
  sheets: 64,
  name: 31,
  rows: 10_000,
  columns: 256,
  cells: 200_000,
  text: 32_767,
  formula: 8_192,
  merges: 2_000,
  formats: 500,
  styles: 1_000,
  styleName: 40,
  font: 64,
  numberFormat: 100,
  width: 2_000,
  height: 2_000,
  fontSize: 200,
  charts: 20,
  chartTitle: 120,
  chartSize: 2_000,
  filterValues: 1_000,
  filterValue: 32_767,
} as const

/** The fills the viewer's tools offer, light enough for dark text in either theme. */
export const SHEET_FILLS = [
  { name: 'yellow', color: '#fff3bf' },
  { name: 'green', color: '#d3f9d8' },
  { name: 'blue', color: '#d0ebff' },
  { name: 'red', color: '#ffe3e3' },
  { name: 'gray', color: '#f1f3f5' },
] as const

/** The color of a border the tools draw. */
export const SHEET_BORDER_COLOR = '#000000'

/** Pixels a column and a row take when the workbook gives none. */
export const DEFAULT_COLUMN_WIDTH = 92
export const DEFAULT_ROW_HEIGHT = 30

/** A cell's place, from 0. */
export interface CellAt {
  row: number
  col: number
}

/** A rectangle of cells, from 0, its corners included. */
export interface CellRange {
  r1: number
  c1: number
  r2: number
  c2: number
}

/** A column's letters: 0 is A, 25 Z, 26 AA. */
export function columnName(col: number): string {
  let name = ''
  let n = col + 1
  while (n > 0) {
    const rest = (n - 1) % 26
    name = String.fromCharCode(65 + rest) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

/** A column's index from its letters, or -1 when they are not letters. */
export function columnIndex(letters: string): number {
  if (!/^[A-Z]{1,3}$/.test(letters)) return -1
  let n = 0
  for (const letter of letters) n = n * 26 + (letter.charCodeAt(0) - 64)
  return n - 1
}

/** A cell's place from its A1 address, with `$` allowed; null for anything else. */
export function parseCell(address: string): CellAt | null {
  const match = /^\$?([A-Z]{1,3})\$?([1-9][0-9]{0,6})$/.exec(address.trim().toUpperCase())
  if (!match) return null
  return { col: columnIndex(match[1]!), row: Number(match[2]) - 1 }
}

export function cellName(at: CellAt): string {
  return `${columnName(at.col)}${at.row + 1}`
}

/** A range from `A1:C3` or a single `B2`, corners in order; null for anything else. */
export function parseRange(text: string): CellRange | null {
  const [from, to, extra] = text.split(':')
  if (extra !== undefined || from === undefined) return null
  const a = parseCell(from)
  const b = to === undefined ? a : parseCell(to)
  if (!a || !b) return null
  return {
    r1: Math.min(a.row, b.row),
    c1: Math.min(a.col, b.col),
    r2: Math.max(a.row, b.row),
    c2: Math.max(a.col, b.col),
  }
}

/** `B2` for one cell, `B2:D4` for more. */
export function rangeName(range: CellRange): string {
  const from = cellName({ row: range.r1, col: range.c1 })
  return range.r1 === range.r2 && range.c1 === range.c2
    ? from
    : `${from}:${cellName({ row: range.r2, col: range.c2 })}`
}

/** The last row and column an Excel sheet has, from 0, which a hidden stretch may run on to. */
export const EXCEL_LAST_ROW = 1_048_575
export const EXCEL_LAST_COLUMN = 16_383

/** A stretch of rows or columns, from 0, its ends included. */
export interface LineSpan {
  from: number
  to: number
}

const rowIndex = (text: string) => (/^[1-9][0-9]{0,6}$/.test(text) ? Number(text) - 1 : -1)

/** The stretch `text` names, as `8:12` for rows or `B:D` for columns; null for anything else. */
export function parseLines(kind: 'rows' | 'columns', text: string): LineSpan | null {
  const [first, last = first, extra] = text.split(':')
  if (extra !== undefined || first === undefined || last === undefined) return null
  const index = kind === 'rows' ? rowIndex : columnIndex
  const from = index(first)
  const to = index(last)
  const end = kind === 'rows' ? EXCEL_LAST_ROW : EXCEL_LAST_COLUMN
  return from < 0 || to < from || to > end ? null : { from, to }
}

/** The sheet to show when the one at `asked` is asked for: itself, or the nearest not hidden. */
export function shownSheetIndex(sheets: readonly { hidden?: unknown }[], asked: number): number {
  const at = Math.min(Math.max(0, asked), sheets.length - 1)
  if (!sheets[at]?.hidden) return Math.max(0, at)
  const next = sheets.findIndex((sheet, i) => i > at && !sheet.hidden)
  return next >= 0
    ? next
    : Math.max(
        0,
        sheets.findLastIndex((sheet) => !sheet.hidden),
      )
}

function inLimits(range: CellRange): boolean {
  return range.r2 < SHEET_LIMITS.rows && range.c2 < SHEET_LIMITS.columns
}

const rangeCells = (r: CellRange): number => (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1)

function overlaps(a: CellRange, b: CellRange): boolean {
  return a.r1 <= b.r2 && b.r1 <= a.r2 && a.c1 <= b.c2 && b.c1 <= a.c2
}

/** Whether a name may name a sheet, as Excel allows one. */
export function isSheetName(name: string): boolean {
  return (
    name.trim() !== '' &&
    Array.from(name).length <= SHEET_LIMITS.name &&
    !/[[\]:*?/\\]/.test(name) &&
    !name.startsWith("'") &&
    !name.endsWith("'")
  )
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

/** A color as `#rrggbb` in lower case. */
export function normalColor(color: string): string {
  const hex = color.slice(1).toLowerCase()
  return hex.length === 3 ? `#${[...hex].map((c) => c + c).join('')}` : `#${hex}`
}

const STYLE_FIELDS = [
  'bold',
  'italic',
  'underline',
  'strike',
  'color',
  'fill',
  'size',
  'font',
  'align',
  'valign',
  'wrap',
  'format',
  'border',
  'unlocked',
  'hideFormula',
] as const

class Check {
  readonly problems: string[] = []

  add(problem: string): void {
    if (this.problems.length < 30) this.problems.push(problem)
  }

  fields(value: Record<string, unknown>, at: string, allowed: readonly string[]): void {
    const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
    if (unknown.length > 0) {
      this.add(
        `${at} has ${unknown.join(', ')}, which it does not take; it takes ${allowed.join(', ')}.`,
      )
    }
  }

  style(value: unknown, at: string): void {
    if (!isObject(value)) return void this.add(`${at} must be a style object.`)
    this.fields(value, at, STYLE_FIELDS)
    for (const key of [
      ...(['bold', 'italic', 'underline', 'strike', 'wrap'] as const),
      ...(['unlocked', 'hideFormula'] as const),
    ]) {
      if (value[key] !== undefined && typeof value[key] !== 'boolean') {
        this.add(`${at}.${key} must be true or false.`)
      }
    }
    for (const key of ['color', 'fill'] as const) {
      const color = value[key]
      if (color !== undefined && (typeof color !== 'string' || !COLOR.test(color))) {
        this.add(`${at}.${key} must be a color as #rrggbb.`)
      }
    }
    const size = value.size
    if (
      size !== undefined &&
      (typeof size !== 'number' || !(size >= 1 && size <= SHEET_LIMITS.fontSize))
    ) {
      this.add(`${at}.size must be a font size from 1 to ${SHEET_LIMITS.fontSize} points.`)
    }
    const font = value.font
    if (
      font !== undefined &&
      (typeof font !== 'string' || font.trim() === '' || font.length > SHEET_LIMITS.font)
    ) {
      this.add(`${at}.font must be a font name of at most ${SHEET_LIMITS.font} characters.`)
    }
    if (value.align !== undefined && !['left', 'center', 'right'].includes(value.align as string)) {
      this.add(`${at}.align must be left, center or right.`)
    }
    if (
      value.valign !== undefined &&
      !['top', 'middle', 'bottom'].includes(value.valign as string)
    ) {
      this.add(`${at}.valign must be top, middle or bottom.`)
    }
    const format = value.format
    if (
      format !== undefined &&
      (typeof format !== 'string' || format === '' || format.length > SHEET_LIMITS.numberFormat)
    ) {
      this.add(`${at}.format must be a number format such as "$#,##0" or "0.0%".`)
    }
    if (value.border !== undefined) {
      const border = value.border
      if (!isObject(border))
        return void this.add(`${at}.border must be {top, right, bottom, left}.`)
      this.fields(border, `${at}.border`, BORDER_SIDES)
      for (const side of BORDER_SIDES) {
        const line = border[side]
        if (line === undefined) continue
        const where = `${at}.border.${side}`
        if (!isObject(line)) {
          this.add(`${where} must be {style, color}.`)
          continue
        }
        this.fields(line, where, ['style', 'color'])
        if (!BORDER_STYLES.includes(line.style as BorderStyle)) {
          this.add(`${where}.style must be one of ${BORDER_STYLES.join(', ')}.`)
        }
        if (
          line.color !== undefined &&
          (typeof line.color !== 'string' || !COLOR.test(line.color))
        ) {
          this.add(`${where}.color must be a color as #rrggbb.`)
        }
      }
    }
  }

  styleRef(value: unknown, at: string, names: ReadonlySet<string>): void {
    if (typeof value === 'string') {
      if (!names.has(value)) this.add(`${at} names the style ${value}, which styles does not have.`)
    } else this.style(value, at)
  }

  range(value: unknown, at: string): CellRange | null {
    const range = typeof value === 'string' ? parseRange(value) : null
    if (!range) {
      this.add(`${at} must be a range such as "A1:C3".`)
      return null
    }
    if (!inLimits(range)) {
      this.add(
        `${at} reaches past the ${SHEET_LIMITS.rows} rows and ${SHEET_LIMITS.columns} columns a sheet holds.`,
      )
      return null
    }
    return range
  }
}

function checkCell(
  check: Check,
  value: unknown,
  at: string,
  names: ReadonlySet<string>,
  literal = false,
): void {
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) check.add(`${at} must be a finite number.`)
    return
  }
  if (typeof value === 'string') {
    const max = !literal && value.startsWith('=') ? SHEET_LIMITS.formula : SHEET_LIMITS.text
    if (value.length > max) check.add(`${at} is longer than the ${max} characters a cell holds.`)
    return
  }
  if (!isObject(value)) {
    return void check.add(`${at} must be text, a number, true, false, null or {v, f, s}.`)
  }
  check.fields(value, at, ['v', 'f', 's', 'text', 'error'])
  if (value.v !== undefined) {
    if (isObject(value.v) || Array.isArray(value.v)) check.add(`${at}.v must be a plain value.`)
    else checkCell(check, value.v, `${at}.v`, names, true)
  }
  if (value.f !== undefined) {
    const formula = value.f
    if (typeof formula !== 'string' || formula.replace(/^=/, '').trim() === '') {
      check.add(`${at}.f must be a formula such as "=SUM(B2:B9)".`)
    } else if (formula.length > SHEET_LIMITS.formula) {
      check.add(`${at}.f is longer than the ${SHEET_LIMITS.formula} characters a formula holds.`)
    }
  }
  if (value.s !== undefined) check.styleRef(value.s, `${at}.s`, names)
  const { text } = value
  if (text !== undefined && (typeof text !== 'string' || text.length > SHEET_LIMITS.text)) {
    check.add(`${at}.text must be a number's text as its CSV file has it.`)
  }
  if (value.error !== undefined && value.error !== true) {
    check.add(`${at}.error must be true, or left out.`)
  }
}

function checkSheet(
  check: Check,
  sheet: unknown,
  at: string,
  names: ReadonlySet<string>,
  counted: { cells: number; formatted: number },
): void {
  if (!isObject(sheet)) return void check.add(`${at} must be an object with a name and cells.`)
  check.fields(sheet, at, [
    'name',
    'cells',
    'columns',
    'rows',
    'merges',
    'freeze',
    'formats',
    'filter',
    'charts',
    'hidden',
    'hiddenRows',
    'hiddenColumns',
    'protection',
  ])
  if (sheet.hidden !== undefined && sheet.hidden !== true && sheet.hidden !== 'very') {
    check.add(`${at}.hidden must be true or "very", or left out.`)
  }
  for (const [key, kind, example] of [
    ['hiddenRows', 'rows', '"5" or "8:12"'],
    ['hiddenColumns', 'columns', '"C" or "F:H"'],
  ] as const) {
    const lines = sheet[key]
    if (lines === undefined) continue
    if (
      !Array.isArray(lines) ||
      lines.length > SHEET_LIMITS.rows ||
      !lines.every((line) => typeof line === 'string' && parseLines(kind, line))
    ) {
      check.add(`${at}.${key} must be a list of ${kind} such as ${example}.`)
    }
  }
  if (sheet.protection !== undefined && !isProtection(sheet.protection, SHEET_PROTECTION)) {
    check.add(`${at}.protection must be left as Kettu wrote it.`)
  }
  if (typeof sheet.name !== 'string' || !isSheetName(sheet.name)) {
    check.add(
      `${at}.name must be 1 to ${SHEET_LIMITS.name} characters without [ ] : * ? / \\ and not start or end with '.`,
    )
  }
  if (!isObject(sheet.cells)) return void check.add(`${at}.cells must be an object by A1 address.`)
  for (const [address, value] of Object.entries(sheet.cells)) {
    const cell = parseCell(address)
    if (!cell || address !== address.toUpperCase() || address.includes('$')) {
      check.add(`${at}.cells has ${address}, which is not an address such as B4.`)
      continue
    }
    if (cell.row >= SHEET_LIMITS.rows || cell.col >= SHEET_LIMITS.columns) {
      check.add(
        `${at}.cells has ${address}, past the ${SHEET_LIMITS.rows} rows and ${SHEET_LIMITS.columns} columns a sheet holds.`,
      )
      continue
    }
    counted.cells++
    checkCell(check, value, `${at}.cells.${address}`, names)
  }
  if (sheet.columns !== undefined) {
    if (!isObject(sheet.columns)) check.add(`${at}.columns must be widths by column letters.`)
    else {
      for (const [letters, width] of Object.entries(sheet.columns)) {
        const col = columnIndex(letters)
        if (col < 0 || col >= SHEET_LIMITS.columns)
          check.add(`${at}.columns has ${letters}, which is not a column.`)
        else if (typeof width !== 'number' || !(width >= 2 && width <= SHEET_LIMITS.width)) {
          check.add(
            `${at}.columns.${letters} must be a width from 2 to ${SHEET_LIMITS.width} pixels.`,
          )
        }
      }
    }
  }
  if (sheet.rows !== undefined) {
    if (!isObject(sheet.rows)) check.add(`${at}.rows must be heights by row number.`)
    else {
      for (const [row, height] of Object.entries(sheet.rows)) {
        const n = Number(row)
        if (!/^[1-9][0-9]*$/.test(row) || n > SHEET_LIMITS.rows)
          check.add(`${at}.rows has ${row}, which is not a row.`)
        else if (typeof height !== 'number' || !(height >= 4 && height <= SHEET_LIMITS.height)) {
          check.add(`${at}.rows.${row} must be a height from 4 to ${SHEET_LIMITS.height} pixels.`)
        }
      }
    }
  }
  if (sheet.merges !== undefined) {
    if (!Array.isArray(sheet.merges) || sheet.merges.length > SHEET_LIMITS.merges) {
      check.add(`${at}.merges must be a list of at most ${SHEET_LIMITS.merges} ranges.`)
    } else {
      const merged: CellRange[] = []
      sheet.merges.forEach((value, i) => {
        const range = check.range(value, `${at}.merges[${i}]`)
        if (!range) return
        if (range.r1 === range.r2 && range.c1 === range.c2) {
          check.add(`${at}.merges[${i}] is one cell; a merge spans two or more.`)
        } else if (merged.some((other) => overlaps(other, range))) {
          check.add(`${at}.merges[${i}] overlaps another merge.`)
        } else merged.push(range)
      })
    }
  }
  if (sheet.freeze !== undefined) {
    const freeze = sheet.freeze
    if (!isObject(freeze)) check.add(`${at}.freeze must be {rows, columns}.`)
    else {
      check.fields(freeze, `${at}.freeze`, ['rows', 'columns'])
      for (const [key, max] of [
        ['rows', SHEET_LIMITS.rows],
        ['columns', SHEET_LIMITS.columns],
      ] as const) {
        const n = freeze[key]
        if (
          n !== undefined &&
          (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) >= max)
        ) {
          check.add(`${at}.freeze.${key} must be a count from 0.`)
        }
      }
    }
  }
  if (sheet.formats !== undefined) {
    if (!Array.isArray(sheet.formats) || sheet.formats.length > SHEET_LIMITS.formats) {
      check.add(`${at}.formats must be a list of at most ${SHEET_LIMITS.formats} {range, style}.`)
    } else {
      sheet.formats.forEach((format, i) => {
        const where = `${at}.formats[${i}]`
        if (!isObject(format)) return void check.add(`${where} must be {range, style}.`)
        check.fields(format, where, ['range', 'style'])
        const range = check.range(format.range, `${where}.range`)
        if (range) counted.formatted += rangeCells(range)
        check.styleRef(format.style, `${where}.style`, names)
      })
    }
  }
  if (sheet.filter !== undefined) checkFilter(check, sheet.filter, `${at}.filter`)
  if (sheet.charts !== undefined) {
    if (!Array.isArray(sheet.charts) || sheet.charts.length > SHEET_LIMITS.charts) {
      check.add(`${at}.charts must be a list of at most ${SHEET_LIMITS.charts} charts.`)
    } else {
      sheet.charts.forEach((chart, i) => checkChart(check, chart, `${at}.charts[${i}]`))
    }
  }
}

function checkFilter(check: Check, filter: unknown, at: string): void {
  if (!isObject(filter)) return void check.add(`${at} must be {range, columns}.`)
  check.fields(filter, at, ['range', 'columns'])
  const range = check.range(filter.range, `${at}.range`)
  if (filter.columns === undefined) return
  if (!isObject(filter.columns)) return void check.add(`${at}.columns must be by column letters.`)
  for (const [letters, column] of Object.entries(filter.columns)) {
    const where = `${at}.columns.${letters}`
    const col = columnIndex(letters)
    if (col < 0) {
      check.add(`${at}.columns has ${letters}, which is not a column.`)
      continue
    }
    if (range && (col < range.c1 || col > range.c2)) {
      check.add(`${at}.columns has ${letters}, outside ${String(filter.range)}.`)
      continue
    }
    if (!isObject(column)) {
      check.add(`${where} must be {values} or {rules}.`)
      continue
    }
    if ('values' in column) {
      check.fields(column, where, ['values', 'blank'])
      const values = column.values
      if (
        !Array.isArray(values) ||
        values.length > SHEET_LIMITS.filterValues ||
        !values.every((v) => typeof v === 'string' && v.length <= SHEET_LIMITS.filterValue)
      ) {
        check.add(
          `${where}.values must be a list of at most ${SHEET_LIMITS.filterValues} texts, as the cells show them.`,
        )
      }
      if (column.blank !== undefined && typeof column.blank !== 'boolean') {
        check.add(`${where}.blank must be true or false.`)
      }
    } else if ('rules' in column) {
      check.fields(column, where, ['rules', 'and'])
      const rules = column.rules
      if (!Array.isArray(rules) || rules.length < 1 || rules.length > 2) {
        check.add(`${where}.rules must be a list of one or two {op, value}.`)
      } else {
        rules.forEach((rule, i) => {
          const there = `${where}.rules[${i}]`
          if (!isObject(rule)) return void check.add(`${there} must be {op, value}.`)
          check.fields(rule, there, ['op', 'value'])
          if (!FILTER_OPERATORS.includes(rule.op as FilterOperator)) {
            check.add(`${there}.op must be one of ${FILTER_OPERATORS.join(' ')}.`)
          }
          const value = rule.value
          if (
            !(typeof value === 'number' && Number.isFinite(value)) &&
            !(typeof value === 'string' && value.length <= SHEET_LIMITS.filterValue)
          ) {
            check.add(`${there}.value must be a number or a text.`)
          }
        })
      }
      if (column.and !== undefined && typeof column.and !== 'boolean') {
        check.add(`${where}.and must be true or false.`)
      }
    } else check.add(`${where} must be {values} or {rules}.`)
  }
}

function checkChart(check: Check, chart: unknown, at: string): void {
  if (!isObject(chart)) return void check.add(`${at} must be {type, data, at}.`)
  check.fields(chart, at, [
    'type',
    'data',
    'by',
    'title',
    'at',
    'width',
    'height',
    'legend',
    'hiddenCells',
  ])
  if (!CHART_TYPES.includes(chart.type as ChartType)) {
    check.add(`${at}.type must be one of ${CHART_TYPES.join(', ')}.`)
  }
  const data = check.range(chart.data, `${at}.data`)
  if (data && (data.r1 === data.r2 || data.c1 === data.c2)) {
    check.add(
      `${at}.data must hold names and at least one value: two rows and two columns or more.`,
    )
  }
  if (chart.by !== undefined && chart.by !== 'columns' && chart.by !== 'rows') {
    check.add(`${at}.by must be columns or rows.`)
  }
  if (
    chart.title !== undefined &&
    (typeof chart.title !== 'string' || chart.title.length > SHEET_LIMITS.chartTitle)
  ) {
    check.add(`${at}.title must be text of at most ${SHEET_LIMITS.chartTitle} characters.`)
  }
  const corner = typeof chart.at === 'string' ? parseCell(chart.at) : null
  if (
    !corner ||
    chart.at !== (chart.at as string).toUpperCase() ||
    (chart.at as string).includes('$')
  ) {
    check.add(`${at}.at must be a cell such as E2.`)
  } else if (corner.row >= SHEET_LIMITS.rows || corner.col >= SHEET_LIMITS.columns) {
    check.add(
      `${at}.at is past the ${SHEET_LIMITS.rows} rows and ${SHEET_LIMITS.columns} columns a sheet holds.`,
    )
  }
  for (const key of ['width', 'height'] as const) {
    const n = chart[key]
    if (n !== undefined && (typeof n !== 'number' || !(n >= 120 && n <= SHEET_LIMITS.chartSize))) {
      check.add(`${at}.${key} must be from 120 to ${SHEET_LIMITS.chartSize} pixels.`)
    }
  }
  if (chart.legend !== undefined && typeof chart.legend !== 'boolean') {
    check.add(`${at}.legend must be true or false.`)
  }
  if (chart.hiddenCells !== undefined && typeof chart.hiddenCells !== 'boolean') {
    check.add(`${at}.hiddenCells must be true or false.`)
  }
}

/** The workbook in `text`, or what is wrong with it, each problem naming the field to fix. */
export function parseWorkbook(text: string): { book: Workbook } | { problems: string[] } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { problems: [`workbook.json is not JSON: ${(error as Error).message}.`] }
  }
  const check = new Check()
  if (!isObject(value)) return { problems: ['workbook.json must be an object with sheets.'] }
  check.fields(value, 'The workbook', ['title', 'styles', 'sheets', 'protection'])
  if (value.protection !== undefined && !isProtection(value.protection, BOOK_PROTECTION)) {
    check.add('protection must be left as Kettu wrote it.')
  }
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 200)) {
    check.add('title must be text of at most 200 characters.')
  }
  const names = new Set<string>()
  if (value.styles !== undefined) {
    if (!isObject(value.styles)) check.add('styles must be named styles, by name.')
    else {
      const entries = Object.entries(value.styles)
      if (entries.length > SHEET_LIMITS.styles) {
        check.add(
          `styles holds ${entries.length}; a workbook holds at most ${SHEET_LIMITS.styles}.`,
        )
      }
      for (const [name, style] of entries) {
        if (!/^[A-Za-z0-9_-]+$/.test(name) || name.length > SHEET_LIMITS.styleName) {
          check.add(`styles has ${name}; a style's name is letters, digits, - and _.`)
          continue
        }
        names.add(name)
        check.style(style, `styles.${name}`)
      }
    }
  }
  const sheets = value.sheets
  if (!Array.isArray(sheets) || sheets.length === 0 || sheets.length > SHEET_LIMITS.sheets) {
    check.add(`sheets must be a list of 1 to ${SHEET_LIMITS.sheets} sheets.`)
  } else {
    const counted = { cells: 0, formatted: 0 }
    const seen = new Set<string>()
    sheets.forEach((sheet, i) => {
      checkSheet(check, sheet, `sheets[${i}]`, names, counted)
      const name =
        isObject(sheet) && typeof sheet.name === 'string' ? sheet.name.toLowerCase() : null
      if (name !== null) {
        if (seen.has(name)) check.add(`sheets[${i}].name repeats another sheet's name.`)
        seen.add(name)
      }
    })
    if (sheets.every((sheet) => isObject(sheet) && sheet.hidden)) {
      check.add('Every sheet is hidden; one at least must show.')
    }
    if (counted.cells > SHEET_LIMITS.cells) {
      check.add(`The workbook has ${counted.cells} cells; it holds at most ${SHEET_LIMITS.cells}.`)
    } else if (counted.cells + counted.formatted > SHEET_LIMITS.cells) {
      check.add(
        `Format ranges cover ${counted.formatted} cells; cells and formats together hold at most ${SHEET_LIMITS.cells}. Narrow the format ranges.`,
      )
    }
  }
  return check.problems.length > 0
    ? { problems: check.problems }
    : { book: value as unknown as Workbook }
}

/** A cell as every reader takes it: its value, its formula and its whole style. */
export interface ResolvedCell {
  row: number
  col: number
  value: CellValue
  formula: string | null
  style: CellStyle
  /** The number's text in its CSV file, while it still is that number. */
  text?: string
  /** Whether `value` is an Excel error value (such as `#N/A`), rather than plain text. */
  error?: true
}

function styleOf(style: string | CellStyle | undefined, book: Workbook): CellStyle {
  if (style === undefined) return {}
  return typeof style === 'string' ? (book.styles?.[style] ?? {}) : style
}

function mergeStyle(under: CellStyle, over: CellStyle): CellStyle {
  const border = under.border || over.border ? { ...under.border, ...over.border } : undefined
  return { ...under, ...over, ...(border && { border }) }
}

/** A formula with one `=` at its start. */
export function normalFormula(formula: string): string {
  return `=${formula.replace(/^=/, '')}`
}

/** Whether `text` is how a CSV file writes the number a cell holds now. */
export function isTextOf(text: string, cell: { v?: unknown; f?: unknown }): boolean {
  return (
    typeof cell.v === 'number' && !cell.f && text.trim() !== '' && Number(text.trim()) === cell.v
  )
}

/**
 * The cells of a sheet that hold a value, a formula or a style, the formats' styles laid under
 * each cell's own, row by row; a format reaches cells that are otherwise empty too.
 */
export function resolveCells(book: Workbook, sheet: WorkbookSheet): ResolvedCell[] {
  const out = new Map<string, ResolvedCell>()
  const at = (row: number, col: number): ResolvedCell => {
    const key = `${row},${col}`
    let cell = out.get(key)
    if (!cell) {
      cell = { row, col, value: null, formula: null, style: {} }
      out.set(key, cell)
    }
    return cell
  }
  let formatted = 0
  for (const format of sheet.formats ?? []) {
    const range = parseRange(format.range)
    if (!range || !inLimits(range)) continue
    const area = rangeCells(range)
    if (formatted + area > SHEET_LIMITS.cells) continue
    formatted += area
    const style = styleOf(format.style, book)
    for (let row = range.r1; row <= range.r2; row++) {
      for (let col = range.c1; col <= range.c2; col++) {
        const cell = at(row, col)
        cell.style = mergeStyle(cell.style, style)
      }
    }
  }
  for (const [address, input] of Object.entries(sheet.cells)) {
    const place = parseCell(address)
    if (!place) continue
    const cell = at(place.row, place.col)
    if (input === null || typeof input !== 'object') {
      if (typeof input === 'string' && input.startsWith('=')) cell.formula = normalFormula(input)
      else cell.value = input
      continue
    }
    if (input.f !== undefined) cell.formula = normalFormula(input.f)
    if (input.v !== undefined) cell.value = input.v
    const { text } = input
    if (text !== undefined && isTextOf(text, input)) cell.text = text
    if (input.error === true && typeof cell.value === 'string' && cell.value !== '') {
      cell.error = true
    }
    cell.style = mergeStyle(cell.style, styleOf(input.s, book))
  }
  return [...out.values()]
    .filter(
      (cell) => cell.value !== null || cell.formula !== null || Object.keys(cell.style).length > 0,
    )
    .sort((a, b) => a.row - b.row || a.col - b.col)
}

/** The cells a sheet's content reaches, empty ones inside it included; null when it has none. */
export function usedRange(cells: readonly ResolvedCell[]): CellRange | null {
  let range: CellRange | null = null
  for (const cell of cells) {
    if (cell.value === null && cell.formula === null) continue
    range ??= { r1: 0, c1: 0, r2: 0, c2: 0 }
    range.r2 = Math.max(range.r2, cell.row)
    range.c2 = Math.max(range.c2, cell.col)
  }
  return range
}

function sortedKeys(style: CellStyle): CellStyle {
  const out: Record<string, unknown> = {}
  for (const key of STYLE_FIELDS) {
    const value = style[key]
    if (value === undefined || value === false) continue
    if (key === 'border') {
      const border = value as CellStyle['border']
      const sides: Record<string, BorderSide> = {}
      for (const side of BORDER_SIDES) {
        const line = border?.[side]
        if (line)
          sides[side] = line.color
            ? { style: line.style, color: normalColor(line.color) }
            : { style: line.style }
      }
      if (Object.keys(sides).length > 0) out.border = sides
    } else if (key === 'color' || key === 'fill') out[key] = normalColor(value as string)
    else out[key] = value
  }
  return out as CellStyle
}

/**
 * Writes resolved cells back as a sheet's cells, the styles named once in `styles` as s1, s2 and
 * so on, so a workbook made from the viewer or a file stays small.
 */
export function writeCells(
  cells: readonly ResolvedCell[],
  styles: Map<string, { name: string; style: CellStyle }>,
): Record<string, CellInput> {
  const out: Record<string, CellInput> = {}
  for (const cell of cells) {
    const style = sortedKeys(cell.style)
    let name: string | undefined
    if (Object.keys(style).length > 0) {
      const key = JSON.stringify(style)
      let named = styles.get(key)
      if (!named) {
        named = { name: `s${styles.size + 1}`, style }
        styles.set(key, named)
      }
      name = named.name
    }
    const address = cellName(cell)
    if (
      cell.formula === null &&
      name === undefined &&
      cell.text === undefined &&
      cell.error === undefined
    ) {
      if (cell.value === null) continue
      // Text that starts with `=` but is no formula is written out, so it is not read as one.
      out[address] =
        typeof cell.value === 'string' && cell.value.startsWith('=')
          ? { v: cell.value }
          : cell.value
      continue
    }
    const written: Cell = {}
    if (cell.value !== null) written.v = cell.value
    if (cell.formula !== null) written.f = cell.formula
    if (name !== undefined) written.s = name
    if (cell.text !== undefined) written.text = cell.text
    if (cell.error) written.error = true
    out[address] = written
  }
  return out
}

/** Named styles as a workbook keeps them, from what `writeCells` collected. */
export function stylesOf(
  styles: Map<string, { name: string; style: CellStyle }>,
): Record<string, CellStyle> {
  return Object.fromEntries([...styles.values()].map(({ name, style }) => [name, style]))
}

/** A workbook as `workbook.json` holds it. */
export function workbookText(book: Workbook): string {
  return `${JSON.stringify(book, null, 2)}\n`
}

// ------------------------------------------------------------------- CSV

/** The rows of a CSV text: quoted fields may hold commas, quotes as "" and line breaks. */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += char
      continue
    }
    if (char === '"' && field === '') quoted = true
    else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += char
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** A CSV field as a cell: a number where it reads as one, a formula where it starts with `=`. */
function csvCell(field: string): CellInput | undefined {
  if (field === '') return undefined
  // A leading zero or plus is part of an id or a phone number, which a number would drop.
  if (NUMBER.test(field.trim()) && !/^\s*(?:\+|-?0\d)/.test(field)) {
    const n = Number(field.trim())
    // Past the safe integers a double no longer tells neighbors apart, so an id stays text.
    const exact = /e/i.test(field) || Math.abs(n) <= Number.MAX_SAFE_INTEGER
    if (exact && Number.isFinite(n) && String(n).length <= 17) {
      if (String(n) === field) return n
      if (field.length <= SHEET_LIMITS.text) return { v: n, text: field }
    }
  }
  return field.length > SHEET_LIMITS.text ? field.slice(0, SHEET_LIMITS.text) : field
}

/**
 * A workbook of one sheet from a CSV text. Past the limits a sheet holds, the rest is left out,
 * and `lost` counts what of it was not empty.
 */
export function readCsvWorkbook(
  text: string,
  name: string,
): { book: Workbook; lost: OfficeLoss[] } {
  const cells: Record<string, CellInput> = {}
  let count = 0
  const past = new PastLimits()
  let texts = 0
  let formulas = 0
  parseCsv(text).forEach((fields, row) => {
    fields.forEach((field, col) => {
      const cell = csvCell(field)
      if (cell === undefined) return
      if (past.leaves(row, col)) return
      if (count >= SHEET_LIMITS.cells) {
        past.cells++
        return
      }
      if (field.length > SHEET_LIMITS.text) texts++
      const address = cellName({ row, col })
      if (typeof cell === 'string' && cell.length > SHEET_LIMITS.formula && cell.startsWith('=')) {
        cells[address] = { v: cell }
        formulas++
      } else cells[address] = cell
      count++
    })
  })
  return {
    book: { sheets: [{ name: sheetNameFrom(name), cells }] },
    lost: officeLosses({ ...past.counts(), texts, formulas }),
  }
}

/** Counts what a file holds past the rows, columns and cells a sheet does. */
export class PastLimits {
  cells = 0
  private rows = 0
  private lastRow = -1
  private readonly columns = new Set<number>()

  /** Whether the filled cell lies outside, counting it when it does; rows come in order. */
  leaves(row: number, col: number): boolean {
    if (row >= SHEET_LIMITS.rows) {
      if (row !== this.lastRow) this.rows++
      this.lastRow = row
      return true
    }
    if (col < SHEET_LIMITS.columns) return false
    this.columns.add(col)
    return true
  }

  /** Forgets the last row, for the next sheet. */
  nextSheet(): void {
    this.lastRow = -1
  }

  counts(): { rows: number; columns: number; cells: number } {
    return { rows: this.rows, columns: this.columns.size, cells: this.cells }
  }
}

/** The start of `text` in at most `max` UTF-16 units, as Excel counts, with no character split. */
function clipName(text: string, max: number): string {
  let out = ''
  for (const char of text) {
    if (out.length + char.length > max) break
    out += char
  }
  return out.replace(/[\s']+$/, '')
}

/** Whether Excel takes a sheet name as it is: it keeps History for itself, in any case. */
function isExcelName(name: string): boolean {
  return name.length <= SHEET_LIMITS.name && name.toLowerCase() !== 'history'
}

/** A name a sheet may take, in Excel too, made from any text. */
export function sheetNameFrom(text: string): string {
  const cleaned = clipName(
    text.replace(/[[\]:*?/\\]/g, ' ').replace(/^[\s']+/, ''),
    SHEET_LIMITS.name,
  )
  if (cleaned === '') return 'Sheet1'
  return isExcelName(cleaned) ? cleaned : `${cleaned}_`
}

/**
 * New names for the sheets among `names` whose own name does not fit, by the old one in lower case:
 * each one a sheet may take in Excel, and unlike every other name in the workbook.
 */
export function renamedSheets(
  names: readonly string[],
  fits: (name: string) => boolean,
): Map<string, string> {
  const taken = new Set(names.map((name) => name.toLowerCase()))
  const renamed = new Map<string, string>()
  for (const name of names) {
    if (fits(name)) continue
    const base = sheetNameFrom(name)
    let next = base
    for (let n = 2; taken.has(next.toLowerCase()); n++) {
      next = `${clipName(base, SHEET_LIMITS.name - ` ${n}`.length)} ${n}`
    }
    taken.add(next.toLowerCase())
    renamed.set(name.toLowerCase(), next)
  }
  return renamed
}

/**
 * A formula with the sheets it names renamed by `renamed`; its keys and `sheets`, the names of all
 * the workbook's sheets, are in lower case.
 */
export function renameInFormula(
  formula: string,
  renamed: ReadonlyMap<string, string>,
  sheets: ReadonlySet<string>,
): string {
  // No sheet's name holds a `[`: it starts another workbook's, whose sheets keep their names.
  const rename = (names: string[]): string | null =>
    names.some((name) => renamed.has(name.toLowerCase())) &&
    !names.some((name) => name.includes('['))
      ? `'${names
          .map((name) => renamed.get(name.toLowerCase()) ?? name)
          .join(':')
          .replace(/'/g, "''")}'!`
      : null
  // Texts are matched first, so a sheet's name inside one stays.
  return formula.replace(
    /"(?:[^"]|"")*"|'((?:[^']|'')*)'!|(?:([^\s'"!+\-*/^&=<>(),;:{}%@#]+):)?([^\s'"!+\-*/^&=<>(),;:{}%@#]+)!/g,
    (all, quoted?: string, first?: string, last?: string) => {
      if (quoted !== undefined) return rename(quoted.replace(/''/g, "'").split(':')) ?? all
      if (last === undefined) return all
      if (first === undefined) return rename([last]) ?? all
      // `Jan:Mar!A1` spans sheets, while in `Jan!A1:Jan!B2` what stands before the `:` is a cell.
      if (first.startsWith('[') || (sheets.has(first.toLowerCase()) && !parseCell(first))) {
        return rename([first, last]) ?? all
      }
      return `${first}:${rename([last]) ?? `${last}!`}`
    },
  )
}

/**
 * The workbook with every sheet under a name Excel takes, unique in it, and the formulas that
 * name a renamed sheet following it; the same workbook when no name has to change.
 */
export function withExcelNames(book: Workbook): Workbook {
  if (book.sheets.every((sheet) => isExcelName(sheet.name))) return book
  const sheets = new Set(book.sheets.map((sheet) => sheet.name.toLowerCase()))
  const renamed = renamedSheets(
    book.sheets.map((sheet) => sheet.name),
    isExcelName,
  )
  const cellOf = (input: CellInput): CellInput => {
    if (typeof input === 'string') {
      return input.startsWith('=') ? renameInFormula(input, renamed, sheets) : input
    }
    if (input === null || typeof input !== 'object' || input.f === undefined) return input
    return { ...input, f: renameInFormula(input.f, renamed, sheets) }
  }
  return {
    ...book,
    sheets: book.sheets.map((sheet) => ({
      ...sheet,
      name: renamed.get(sheet.name.toLowerCase()) ?? sheet.name,
      cells: Object.fromEntries(
        Object.entries(sheet.cells).map(([address, input]) => [address, cellOf(input)]),
      ),
    })),
  }
}

// ------------------------------------------------------------------- changes

/** A rectangle of cells a later version changed, on one sheet. */
export interface ChangedRange {
  sheet: string
  /** The sheet's place in the later workbook, from 0. */
  index: number
  /** As `B4:D6`. */
  range: string
  /** How many of its cells changed. */
  cells: number
}

// A formula's cached result is the engine's, not a change: only the formula counts.
function cellKey(cell: ResolvedCell): string {
  return JSON.stringify([
    cell.formula === null ? cell.value : null,
    cell.formula === null ? Boolean(cell.error) : false,
    cell.formula,
    sortedKeys(cell.style),
  ])
}

/** Groups cells into rectangles, row by row: each run along a row grown down while it repeats. */
export function groupCells(cells: readonly CellAt[]): { range: CellRange; cells: number }[] {
  const left = new Set(cells.map((c) => `${c.row},${c.col}`))
  const sorted = [...cells].sort((a, b) => a.row - b.row || a.col - b.col)
  const out: { range: CellRange; cells: number }[] = []
  for (const start of sorted) {
    if (!left.has(`${start.row},${start.col}`)) continue
    let c2 = start.col
    while (left.has(`${start.row},${c2 + 1}`)) c2++
    let r2 = start.row
    const rowFull = (row: number) => {
      for (let col = start.col; col <= c2; col++) if (!left.has(`${row},${col}`)) return false
      return true
    }
    while (rowFull(r2 + 1)) r2++
    for (let row = start.row; row <= r2; row++) {
      for (let col = start.col; col <= c2; col++) left.delete(`${row},${col}`)
    }
    out.push({
      range: { r1: start.row, c1: start.col, r2, c2 },
      cells: (r2 - start.row + 1) * (c2 - start.col + 1),
    })
  }
  return out
}

function layoutKey(sheet: WorkbookSheet): string {
  return JSON.stringify([
    sheet.columns ?? {},
    sheet.rows ?? {},
    sheet.freeze ?? {},
    sheet.filter ?? {},
    sheet.hidden ?? false,
    sheet.hiddenRows ?? [],
    sheet.hiddenColumns ?? [],
    sheet.protection ?? {},
  ])
}

/**
 * What changed from one workbook to the next, by sheet in the later one's order and by range in
 * each: cells whose value, formula or style differ, merges added or removed, and a whole sheet
 * that is new. A sheet whose only change is its layout counts as its first cell. Sheets are
 * matched by name; one renamed reads as new.
 */
export function compareWorkbooks(before: Workbook, after: Workbook): ChangedRange[] {
  const out: ChangedRange[] = []
  const old = new Map(before.sheets.map((sheet) => [sheet.name.toLowerCase(), sheet]))
  for (const [index, sheet] of after.sheets.entries()) {
    const now = resolveCells(after, sheet)
    const was = old.get(sheet.name.toLowerCase())
    if (!was) {
      const used = usedRange(now) ?? { r1: 0, c1: 0, r2: 0, c2: 0 }
      out.push({
        sheet: sheet.name,
        index,
        range: rangeName(used),
        cells: now.filter((c) => c.value !== null || c.formula !== null).length,
      })
      continue
    }
    const then = new Map(
      resolveCells(before, was).map((cell) => [`${cell.row},${cell.col}`, cellKey(cell)]),
    )
    const changed: CellAt[] = []
    for (const cell of now) {
      const key = `${cell.row},${cell.col}`
      if (then.get(key) !== cellKey(cell)) changed.push(cell)
      then.delete(key)
    }
    for (const key of then.keys()) {
      const [row, col] = key.split(',').map(Number) as [number, number]
      changed.push({ row, col })
    }
    const merges = new Set(was.merges ?? [])
    const mergesNow = new Set(sheet.merges ?? [])
    for (const merge of [...mergesNow]
      .filter((m) => !merges.has(m))
      .concat([...merges].filter((m) => !mergesNow.has(m)))) {
      const range = parseRange(merge)
      if (range) changed.push({ row: range.r1, col: range.c1 })
    }
    const charts = new Set((was.charts ?? []).map((chart) => JSON.stringify(chart)))
    const chartsNow = new Set((sheet.charts ?? []).map((chart) => JSON.stringify(chart)))
    for (const chart of [...(sheet.charts ?? []), ...(was.charts ?? [])]) {
      const key = JSON.stringify(chart)
      if (charts.has(key) && chartsNow.has(key)) continue
      const corner = parseCell(chart.at)
      if (corner) changed.push(corner)
    }
    const groups = groupCells(changed)
    if (groups.length === 0 && layoutKey(was) !== layoutKey(sheet)) {
      out.push({ sheet: sheet.name, index, range: 'A1', cells: 0 })
      continue
    }
    for (const group of groups)
      out.push({ sheet: sheet.name, index, range: rangeName(group.range), cells: group.cells })
  }
  return out
}

/** Whether two workbooks hold the same sheets, cells, merges and layout, however written. */
export function sameWorkbook(a: Workbook, b: Workbook): boolean {
  return (
    a.sheets.length === b.sheets.length &&
    a.sheets.every((sheet, i) => sheet.name === b.sheets[i]!.name) &&
    compareWorkbooks(a, b).length === 0
  )
}

// ------------------------------------------------------------------- filters

function ruleHolds(rule: FilterRule, value: CellValue): boolean {
  const numeric = (v: unknown): number =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  const target = numeric(rule.value)
  if (!Number.isNaN(target)) {
    const n = numeric(value)
    // A number compared with text or an empty cell only ever differs from it.
    if (Number.isNaN(n)) return rule.op === '!='
    switch (rule.op) {
      case '=':
        return n === target
      case '!=':
        return n !== target
      case '>':
        return n > target
      case '>=':
        return n >= target
      case '<':
        return n < target
      case '<=':
        return n <= target
    }
  }
  const text = (value === null ? '' : String(value)).toLowerCase()
  const wanted = String(rule.value).toLowerCase()
  switch (rule.op) {
    case '=':
      return text === wanted
    case '!=':
      return text !== wanted
    case '>':
      return text > wanted
    case '>=':
      return text >= wanted
    case '<':
      return text < wanted
    case '<=':
      return text <= wanted
  }
}

/** Whether a cell's value passes a column's filter. */
export function filterKeeps(column: FilterColumn, value: CellValue): boolean {
  const empty = value === null || value === ''
  if ('values' in column) {
    if (empty) return column.blank === true
    const text = value === true ? 'TRUE' : value === false ? 'FALSE' : String(value)
    return column.values.includes(text)
  }
  const results = column.rules.map((rule) => ruleHolds(rule, value))
  return column.and ? results.every(Boolean) : results.some(Boolean)
}

/**
 * The rows, from 0, a sheet's filter hides, by the values its cells hold (a formula's last value);
 * the header row is never hidden. A list of values names cells by the text they show, which for a
 * number with a format only a spreadsheet renders, so such a cell is never counted out by it.
 */
export function filteredRows(book: Workbook, sheet: WorkbookSheet): number[] {
  const filter = sheet.filter
  const range = filter ? parseRange(filter.range) : null
  const columns = Object.entries(filter?.columns ?? {}).map(
    ([letters, column]) => [columnIndex(letters), column] as const,
  )
  if (!range || columns.length === 0) return []
  const cells = new Map<string, ResolvedCell>()
  for (const cell of resolveCells(book, sheet)) cells.set(`${cell.row},${cell.col}`, cell)
  const keeps = (column: FilterColumn, cell: ResolvedCell | undefined): boolean => {
    const value = cell?.value ?? null
    if ('values' in column && typeof value === 'number' && cell?.style.format) return true
    return filterKeeps(column, value)
  }
  const out: number[] = []
  for (let row = range.r1 + 1; row <= range.r2; row++) {
    if (!columns.every(([col, column]) => keeps(column, cells.get(`${row},${col}`)))) {
      out.push(row)
    }
  }
  return out
}

// ------------------------------------------------------------------- charts

/** Where a chart's names, categories and each series' values lie. */
export interface ChartParts {
  categories: CellRange | null
  series: { name: CellAt; values: CellRange }[]
}

export function chartParts(chart: SheetChart): ChartParts | null {
  const data = parseRange(chart.data)
  if (!data || data.r1 === data.r2 || data.c1 === data.c2) return null
  if (chart.by === 'rows') {
    return {
      categories: { r1: data.r1, c1: data.c1 + 1, r2: data.r1, c2: data.c2 },
      series: Array.from({ length: data.r2 - data.r1 }, (_, i) => ({
        name: { row: data.r1 + 1 + i, col: data.c1 },
        values: { r1: data.r1 + 1 + i, c1: data.c1 + 1, r2: data.r1 + 1 + i, c2: data.c2 },
      })),
    }
  }
  return {
    categories: { r1: data.r1 + 1, c1: data.c1, r2: data.r2, c2: data.c1 },
    series: Array.from({ length: data.c2 - data.c1 }, (_, i) => ({
      name: { row: data.r1, col: data.c1 + 1 + i },
      values: { r1: data.r1 + 1, c1: data.c1 + 1 + i, r2: data.r2, c2: data.c1 + 1 + i },
    })),
  }
}

function cellsOf(range: CellRange): CellAt[] {
  const out: CellAt[] = []
  for (let row = range.r1; row <= range.r2; row++) {
    for (let col = range.c1; col <= range.c2; col++) out.push({ row, col })
  }
  return out
}

export interface ChartData {
  categories: string[]
  series: { name: string; values: (number | null)[] }[]
}

/** Which rows and columns, from 0, a sheet does not show, hidden by hand or by its filter. */
export interface HiddenLines {
  row(row: number): boolean
  column(col: number): boolean
}

/**
 * What a chart draws, from the values its cells hold now; text that is no number is a gap. What is
 * `hidden` is left out, a category together with its values, unless the chart draws hidden cells.
 */
export function chartData(
  chart: SheetChart,
  valueAt: (at: CellAt) => CellValue | undefined,
  hidden?: HiddenLines,
): ChartData | null {
  const parts = chartParts(chart)
  if (!parts) return null
  const byRows = chart.by === 'rows'
  const skipped = chart.hiddenCells ? undefined : hidden
  // A category runs across the series, so the line it lies on is the other way than theirs.
  const pointShown = (at: CellAt) => !(byRows ? skipped?.column(at.col) : skipped?.row(at.row))
  const seriesShown = (at: CellAt) => !(byRows ? skipped?.row(at.row) : skipped?.column(at.col))
  const text = (value: CellValue | undefined) =>
    value === null || value === undefined ? '' : String(value)
  const number = (value: CellValue | undefined): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value)
    }
    return null
  }
  return {
    // Names in a hidden row or column give way to numbers, as in Excel.
    categories: parts.categories
      ? cellsOf(parts.categories)
          .filter(pointShown)
          .map((at, i) => (seriesShown(at) ? text(valueAt(at)) : String(i + 1)))
      : [],
    series: parts.series
      .map((series, i) => ({ series, i }))
      .filter(({ series }) => seriesShown(series.name))
      .map(({ series, i }) => ({
        name: text(valueAt(series.name)) || `Series ${i + 1}`,
        values: cellsOf(series.values)
          .filter(pointShown)
          .map((at) => number(valueAt(at))),
      })),
  }
}

/** Whether a chart shows its legend. */
export function chartLegend(chart: SheetChart, series: number): boolean {
  return chart.legend ?? (chart.type === 'pie' || series > 1)
}

/**
 * What the grid worked out for each sheet's formula cells, by sheet in order and then by A1
 * address. A workbook an agent wrote holds its formulas without results, so an export takes them
 * from a viewer that calculated it.
 */
export type SheetResults = Record<string, CellValue>[]

/**
 * The results a viewer reported for `book`, kept only for its formula cells and as plain values a
 * cell holds; null when the report is not a list of sheets. A viewer's report is untrusted.
 */
export function parseSheetResults(value: unknown, book: Workbook): SheetResults | null {
  if (!Array.isArray(value) || value.length > book.sheets.length) return null
  return book.sheets.map((sheet, index) => {
    const reported: unknown = value[index]
    const out: Record<string, CellValue> = {}
    if (typeof reported !== 'object' || reported === null || Array.isArray(reported)) return out
    for (const [address, input] of Object.entries(sheet.cells)) {
      const formula =
        typeof input === 'string'
          ? input.startsWith('=')
          : typeof input === 'object' && input !== null && input.f !== undefined
      if (!formula || !Object.hasOwn(reported, address)) continue
      const result = (reported as Record<string, unknown>)[address]
      if (
        result === null ||
        typeof result === 'boolean' ||
        (typeof result === 'number' && Number.isFinite(result)) ||
        (typeof result === 'string' && result.length <= SHEET_LIMITS.text)
      ) {
        out[address] = result
      }
    }
    return out
  })
}

/** `book` with each formula cell's last value set to its result, where `results` has one. */
export function withResults(book: Workbook, results: SheetResults): Workbook {
  return {
    ...book,
    sheets: book.sheets.map((sheet, index) => {
      const found = results[index]
      if (!found || Object.keys(found).length === 0) return sheet
      const cells: Record<string, CellInput> = {}
      for (const [address, input] of Object.entries(sheet.cells)) {
        const result = Object.hasOwn(found, address) ? found[address] : undefined
        if (result === undefined) cells[address] = input
        else if (typeof input === 'string' && input.startsWith('='))
          cells[address] = { f: input, v: result }
        else if (typeof input === 'object' && input !== null && input.f !== undefined) {
          const next: Cell = { ...input, v: result }
          if (result !== input.v) delete next.error
          cells[address] = next
        } else cells[address] = input
      }
      return { ...sheet, cells }
    }),
  }
}
