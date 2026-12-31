// A sheet as CSV: on its own, as an export, or over the file it was opened from, where what did
// not change keeps the file's own bytes, such as its quotes and line ends, so only edits differ.

import {
  resolveCells,
  SHEET_LIMITS,
  usedRange,
  type Workbook,
  type WorkbookSheet,
} from './artifact-sheet'
import { hiddenLines } from './sheet-lines'

export interface CsvCell {
  text: string
  formula: string | null
  /** True when the exported text comes from a string value rather than a number, boolean or formula. */
  isText?: boolean
}

const EMPTY: CsvCell = { text: '', formula: null }
const PURE_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const FORMULA_PREFIX = /^[=+\-@\t\r]/

/** Every row of a sheet as CSV has it, up to its last filled cell, hidden ones included. */
export function csvCells(book: Workbook, sheet: WorkbookSheet): CsvCell[][] {
  const cells = resolveCells(book, sheet)
  const used = usedRange(cells)
  if (!used) return []
  const grid = Array.from({ length: used.r2 + 1 }, () => Array<CsvCell>(used.c2 + 1).fill(EMPTY))
  for (const { row, col, value, formula, text } of cells) {
    if (row > used.r2 || col > used.c2) continue
    const shown = value ?? formula
    grid[row]![col] = {
      text: text ?? (typeof shown === 'boolean' ? String(shown).toUpperCase() : `${shown ?? ''}`),
      formula,
      ...(typeof value === 'string' ? { isText: true } : {}),
    }
  }
  return grid
}

function csvField(value: string): string {
  return /[",\n\r]/.test(value) || value !== value.trim() ? `"${value.replace(/"/g, '""')}"` : value
}

/** Prefixes exported text cells that start with a formula-trigger character unless they are numbers. */
function exportedCsvText(cell: CsvCell): string {
  if (cell.isText && FORMULA_PREFIX.test(cell.text) && !PURE_NUMBER.test(cell.text)) {
    return `'${cell.text}`
  }
  return cell.text
}

/**
 * A sheet as CSV: each cell's value, a formula's last value where the workbook has one, else the
 * formula itself, which a spreadsheet reads back as the formula. Hidden rows and columns are left
 * out.
 */
export function sheetCsv(book: Workbook, sheet: WorkbookSheet): string {
  const hidden = hiddenLines(book, sheet)
  return csvCells(book, sheet)
    .filter((_, row) => !hidden.row(row))
    .map((row) => row.filter((_, col) => !hidden.column(col)))
    .map((row) => `${row.map((cell) => csvField(exportedCsvText(cell))).join(',')}\r\n`)
    .join('')
}

interface Field {
  /** As the file writes it. */
  raw: string
  value: string
}

interface Row {
  fields: Field[]
  /** Its line end; empty on a last line without one. */
  end: string
}

/** A CSV text's rows, read by the rules `parseCsv` reads them. */
function rowsOf(source: string): Row[] {
  const rows: Row[] = []
  let fields: Field[] = []
  let value = ''
  let start = 0
  let quoted = false
  const field = (at: number) => {
    fields.push({ raw: source.slice(start, at), value })
    value = ''
  }
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (quoted) {
      if (char !== '"') value += char
      else if (source[i + 1] === '"') {
        value += '"'
        i++
      } else quoted = false
    } else if (char === '"' && value === '') quoted = true
    else if (char === ',') {
      field(i)
      start = i + 1
    } else if (char === '\n' || char === '\r') {
      field(i)
      const end = char === '\r' && source[i + 1] === '\n' ? '\r\n' : char
      rows.push({ fields, end })
      fields = []
      i += end.length - 1
      start = i + 1
    } else value += char
  }
  if (start < source.length || fields.length > 0) {
    field(source.length)
    rows.push({ fields, end: '' })
  }
  return rows
}

const same = (field: Field | undefined, cell: CsvCell | undefined): boolean => {
  const { text, formula } = cell ?? EMPTY
  const value = field?.value ?? ''
  if (formula !== null) return value === formula
  // Only oversized '=' fields import as text. Replacing a formula with its text is an edit.
  if (value.startsWith('=') && value.length <= SHEET_LIMITS.formula) return false
  return value === text
}

function sameRow(row: Row, cells: readonly CsvCell[]): boolean {
  for (let i = 0; i < Math.max(row.fields.length, cells.length); i++) {
    if (!same(row.fields[i], cells[i])) return false
  }
  return true
}

/** How many items there are without the empty ones at the end. */
function filled<T>(items: readonly T[], empty: (item: T) => boolean): number {
  let n = items.length
  while (n > 0 && empty(items[n - 1]!)) n--
  return n
}

/**
 * How many of `cells` lie past the file's last filled row, which may have moved down with rows put
 * in above it: it is the row alike, else the one that shares most fields with it, else the one in
 * its place.
 */
function rowsPast(old: readonly Row[], cells: readonly CsvCell[][]): number {
  const last = old.at(-1)
  if (!last) return cells.length
  let at = old.length - 1
  let most = 0
  for (let i = at; i < cells.length; i++) {
    if (sameRow(last, cells[i]!)) return cells.length - 1 - i
    const shared = last.fields.filter((f, col) => f.value !== '' && same(f, cells[i]![col])).length
    if (shared > most) {
      most = shared
      at = i
    }
  }
  return Math.max(0, cells.length - 1 - at)
}

/** `cells` as CSV text, written as `file`, the text it replaces, writes what is still the same. */
export function csvOver(file: string, cells: readonly CsvCell[][]): string {
  const bom = file.startsWith('\uFEFF') ? '\uFEFF' : ''
  const rows = rowsOf(file.slice(bom.length))
  const blank = (row: Row) => row.fields.every((field) => field.value === '')
  const old = rows.slice(0, filled(rows, blank))
  const after = rows.slice(old.length)
  // Rows filled in past the last one take the file's empty rows there.
  const kept = cells.length - rowsPast(old, cells)
  // Rows alike at the start and at the end are the same rows; between them, by their place.
  let head = 0
  while (head < old.length && head < kept && sameRow(old[head]!, cells[head]!)) head++
  let tail = 0
  while (
    tail < Math.min(old.length, kept) - head &&
    sameRow(old.at(-1 - tail)!, cells[kept - 1 - tail]!)
  ) {
    tail++
  }
  const widest = (counts: number[]) => counts.reduce((most, n) => Math.max(most, n), 0)
  const fileWidth = widest(old.map((row) => row.fields.length))
  const fileFilled = widest(old.map((row) => filled(row.fields, (f) => f.value === '')))
  const width = cells[0]?.length ?? 0
  // A column added past the file's last widens every row, and one gone from its end narrows them.
  const wider = Math.max(0, width - fileWidth) - Math.max(0, fileFilled - width)
  const lineEnd = rows.find((row) => row.end !== '')?.end ?? '\r\n'
  const out = cells.map((line, i): Row => {
    const past = i >= kept
    const from = past
      ? after[i - kept]
      : i >= kept - tail
        ? old[i - kept + old.length]
        : i < old.length - tail
          ? old[i]
          : undefined
    if (from && blank(from) && line.every((cell) => cell.text === '')) return from
    const count =
      from && !past
        ? Math.max(
            from.fields.length + wider,
            filled(line, (cell) => cell.text === ''),
            1,
          )
        : Math.max(width, fileWidth + wider, past && from ? from.fields.length : 0)
    const fields = Array.from({ length: count }, (_, col): Field => {
      const was = from?.fields[col]
      const cell = line[col] ?? EMPTY
      if (was && same(was, cell)) return was
      const value = exportedCsvText(cell)
      const raw = csvField(value)
      const quote = was?.raw.startsWith('"') && !raw.startsWith('"')
      return { raw: quote ? `"${raw}"` : raw, value }
    })
    return { fields, end: from?.end ?? lineEnd }
  })
  const all = [...out, ...after.slice(cells.length - kept)]
  const endless = rows.at(-1)?.end === ''
  return (
    bom +
    all
      .map((row, i) => {
        const end = i === all.length - 1 && endless ? '' : row.end || lineEnd
        return row.fields.map((field) => field.raw).join(',') + end
      })
      .join('')
  )
}
