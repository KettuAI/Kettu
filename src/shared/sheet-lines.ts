// The rows and columns a sheet hides. A workbook lists them as `5`, `8:12` or `B:D`; everything
// that shows or writes out a sheet asks here which of its lines are left out.

import {
  columnName,
  filteredRows,
  parseLines,
  type HiddenLines,
  type LineSpan,
  type Workbook,
  type WorkbookSheet,
} from './artifact-sheet'

/** Lines, from 0 and in order, as a workbook lists them. */
export function linesText(kind: 'rows' | 'columns', spans: Iterable<LineSpan>): string[] {
  const joined: LineSpan[] = []
  for (const span of spans) {
    const last = joined.at(-1)
    if (last && span.from <= last.to + 1) last.to = Math.max(last.to, span.to)
    else joined.push({ ...span })
  }
  const name = kind === 'rows' ? (n: number) => String(n + 1) : columnName
  return joined.map(({ from, to }) => (from === to ? name(from) : `${name(from)}:${name(to)}`))
}

/** The rows or columns hidden by hand, in order. */
export function hiddenSpans(sheet: WorkbookSheet, kind: 'rows' | 'columns'): LineSpan[] {
  const listed = (kind === 'rows' ? sheet.hiddenRows : sheet.hiddenColumns) ?? []
  return listed.flatMap((text) => parseLines(kind, text) ?? []).sort((a, b) => a.from - b.from)
}

/** Which rows and columns of a sheet do not show, hidden by hand or by its filter. */
export function hiddenLines(book: Workbook, sheet: WorkbookSheet): HiddenLines {
  const rows = hiddenSpans(sheet, 'rows')
  const columns = hiddenSpans(sheet, 'columns')
  const filtered = new Set(filteredRows(book, sheet))
  const within = (spans: LineSpan[], n: number) => spans.some((s) => n >= s.from && n <= s.to)
  return {
    row: (row) => filtered.has(row) || within(rows, row),
    column: (col) => within(columns, col),
  }
}
