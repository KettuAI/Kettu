// The rows of a long text in a fixed-width face, found without drawing them: a line that is too
// wide goes on in the next row, so every row is one line high and a view draws only those in it.

import type { Sliced } from './time-slices'

/** A line longer than this shows its start and how much is left out, until it is asked for. */
export const MAX_LINE_CHARS = 10_000
/** The columns of a row where lines do not wrap: past this even such a line goes on below. */
export const UNWRAPPED_COLUMNS = 2_000
/** The most matches a find counts. */
export const MAX_FOUND = 10_000

const TAB_COLUMNS = 8
const FIND_STEP = 1 << 18

export interface CodeRow {
  /** From 0. */
  line: number
  /** Whether the line starts here rather than going on from the row above. */
  first: boolean
  /** Where its text starts and ends in the whole text. */
  from: number
  to: number
  /** How many characters of the line are left out, in the row after what shows of it. */
  cut: number
}

export interface CodeRows {
  count: number
  row(index: number): CodeRow
  /** The row a place in the text is in; for one in a part left out, the row that says so. */
  rowOf(offset: number): number
  /** The line whose part left out holds the place, or null when the place shows. */
  cutAt(offset: number): number | null
}

function appendLineStarts(starts: number[], text: string, fromLen: number): void {
  if (fromLen > 0 && text.charCodeAt(fromLen - 1) === 10) {
    starts.push(fromLen)
  }
  for (let i = text.indexOf('\n', fromLen); i !== -1; i = text.indexOf('\n', i + 1)) {
    starts.push(i + 1)
  }
  if (starts.length > 1 && starts.at(-1) === text.length) starts.pop()
}

/** Where each line of the text starts. A line break at its very end starts no line. */
export function lineStarts(text: string): number[] {
  const starts = [0]
  appendLineStarts(starts, text, 0)
  return starts
}

/**
 * Incrementally extends `previousStarts` when `text` is a pure suffix append of `previousText`,
 * scanning only the newly appended bytes instead of rescanning from index 0.
 */
export function extendLineStarts(
  text: string,
  previousText: string,
  previousStarts: readonly number[],
): number[] {
  if (text === previousText) return previousStarts as number[]
  if (
    previousText.length === 0 ||
    text.length < previousText.length ||
    !text.startsWith(previousText)
  ) {
    return lineStarts(text)
  }
  const starts = previousStarts.slice()
  appendLineStarts(starts, text, previousText.length)
  return starts
}

const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/** At least as many columns as the character takes, so a row never runs over its width. */
function columnsOf(code: number): number {
  if (code === 9) return TAB_COLUMNS
  if (code < 0x300) return 1
  // Marks on the character before, and the second half of a character already counted.
  if (code < 0x370 || isLow(code) || code === 0x200d || code === 0xfe0f) return 0
  return code < 0x1100 ? 1 : 2
}

/** Where the rows of one line start, the first at `from`. */
function wrap(text: string, from: number, to: number, columns: number): number[] {
  const rows = [from]
  let start = from
  let used = 0
  // Just after the last space of the row, where it may end, and the columns up to there.
  let space = from
  let spaceUsed = 0
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i)
    const wide = columnsOf(code)
    if (used + wide > columns && i > start) {
      // A row ends at a space, unless that would leave more than half of it empty.
      const atSpace = spaceUsed > columns / 2
      start = atSpace ? space : i
      used = atSpace ? used - spaceUsed : 0
      space = start
      spaceUsed = 0
      rows.push(start)
    }
    used += wide
    if (code === 32) {
      space = i + 1
      spaceUsed = used
    }
  }
  return rows
}

/** The last index `i` with `values[i] <= value`, of ascending values that start at or below it. */
function lastAtMost(values: ArrayLike<number>, value: number): number {
  let low = 0
  let high = values.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (values[mid]! <= value) low = mid
    else high = mid - 1
  }
  return low
}

function lineEndOf(text: string, starts: readonly number[], line: number): number {
  if (line + 1 < starts.length) return starts[line + 1]! - 1
  const end = text.length
  return end > starts[line]! && text.endsWith('\n') ? end - 1 : end
}

function lineShownEnd(
  text: string,
  starts: readonly number[],
  whole: ReadonlySet<number>,
  line: number,
): number {
  const from = starts[line]!
  const end = lineEndOf(text, starts, line)
  if (end - from <= MAX_LINE_CHARS || whole.has(line)) return end
  const at = from + MAX_LINE_CHARS
  return isLow(text.charCodeAt(at)) ? at - 1 : at
}

function lineHasTab(text: string, from: number, end: number): boolean {
  const idx = text.indexOf('\t', from)
  return idx !== -1 && idx < end
}

function rowCountForLine(
  text: string,
  starts: readonly number[],
  whole: ReadonlySet<number>,
  width: number,
  line: number,
): number {
  const from = starts[line]!
  const fullEnd = lineEndOf(text, starts, line)
  const end =
    fullEnd - from <= MAX_LINE_CHARS || whole.has(line)
      ? fullEnd
      : isLow(text.charCodeAt(from + MAX_LINE_CHARS))
        ? from + MAX_LINE_CHARS - 1
        : from + MAX_LINE_CHARS
  const length = end - from
  if (length * 2 <= width && !lineHasTab(text, from, end)) return 1
  return wrap(text, from, end, width).length + (end < fullEnd ? 1 : 0)
}

function buildCodeRowsView(
  text: string,
  starts: readonly number[],
  firstRows: ArrayLike<number>,
  width: number,
  whole: ReadonlySet<number>,
  wrapped: Map<number, number[]>,
): CodeRows {
  const lines = starts.length
  const count = firstRows[lines]!
  const rowsOf = (line: number): number[] => {
    const known = wrapped.get(line)
    if (known) return known
    const rows = wrap(text, starts[line]!, lineShownEnd(text, starts, whole, line), width)
    if (wrapped.size > 500) wrapped.clear()
    wrapped.set(line, rows)
    return rows
  }
  const lineOfRow = (row: number): number => lastAtMost(firstRows, row)
  const lineOf = (offset: number): number => lastAtMost(starts, offset)

  return {
    count,
    row(index) {
      const line = lineOfRow(index)
      const part = index - firstRows[line]!
      const rows = rowsOf(line)
      const end = lineShownEnd(text, starts, whole, line)
      if (part >= rows.length) {
        return { line, first: false, from: end, to: end, cut: lineEndOf(text, starts, line) - end }
      }
      return { line, first: part === 0, from: rows[part]!, to: rows[part + 1] ?? end, cut: 0 }
    },
    rowOf(offset) {
      const line = lineOf(offset)
      const rows = rowsOf(line)
      const end = lineShownEnd(text, starts, whole, line)
      const cut = offset >= end && end < lineEndOf(text, starts, line)
      return firstRows[line]! + (cut ? rows.length : lastAtMost(rows, offset))
    },
    cutAt(offset) {
      const line = lineOf(offset)
      const end = lineShownEnd(text, starts, whole, line)
      return offset >= end && end < lineEndOf(text, starts, line) ? line : null
    },
  }
}

/** Lays the text out in rows of `columns`; the lines in `whole` are not cut. */
export function codeRows(
  text: string,
  starts: readonly number[],
  columns: number,
  whole: ReadonlySet<number>,
): CodeRows {
  const width = Math.max(1, Math.floor(columns))
  const lines = starts.length
  const firstRows = new Uint32Array(lines + 1)
  for (let line = 0; line < lines; line++) {
    firstRows[line + 1] = firstRows[line]! + rowCountForLine(text, starts, whole, width, line)
  }
  return buildCodeRowsView(text, starts, firstRows, width, whole, new Map<number, number[]>())
}

export interface CodeLayoutSnapshot {
  readonly starts: readonly number[]
  readonly rows: CodeRows | null
  /** Maximum character length across all logical lines (excluding line breaks). */
  readonly widestLine: number
  /** How many lines were laid out on the most recent update. */
  readonly lastComputedLines: number
}

export interface IncrementalCodeLayout {
  update(text: string, columns: number | undefined, whole: ReadonlySet<number>): CodeLayoutSnapshot
}

/**
 * Maintains incremental line starts, row offsets, and widest-line tracking across streaming
 * appends so growing long code blocks only split and wrap newly appended text.
 */
export function createIncrementalCodeLayout(): IncrementalCodeLayout {
  let prevText = ''
  let prevWidth: number | undefined = undefined
  let prevWhole: ReadonlySet<number> | null = null
  let starts: number[] = []
  let firstRows: number[] = [0]
  let wrapped = new Map<number, number[]>()
  let widestLine = 0
  let snapshot: CodeLayoutSnapshot | null = null

  return {
    update(text, columns, whole) {
      const width = columns === undefined ? undefined : Math.max(1, Math.floor(columns))
      if (snapshot !== null && text === prevText && width === prevWidth && whole === prevWhole) {
        return snapshot
      }

      const isSameText = snapshot !== null && text === prevText
      const isAppend =
        snapshot !== null &&
        prevText.length > 0 &&
        text.length > prevText.length &&
        text.startsWith(prevText)

      let dirtyFromLine = 0
      if (isSameText) {
        dirtyFromLine = starts.length
      } else if (isAppend) {
        const prevEndsWithNewline = prevText.charCodeAt(prevText.length - 1) === 10
        dirtyFromLine = prevEndsWithNewline ? starts.length : Math.max(0, starts.length - 1)
        appendLineStarts(starts, text, prevText.length)
        for (let line = dirtyFromLine; line < starts.length; line++) {
          const len = lineEndOf(text, starts, line) - starts[line]!
          if (len > widestLine) widestLine = len
        }
      } else {
        starts = lineStarts(text)
        widestLine = 0
        for (let line = 0; line < starts.length; line++) {
          const len = lineEndOf(text, starts, line) - starts[line]!
          if (len > widestLine) widestLine = len
        }
      }

      let rows: CodeRows | null = null
      let lastComputedLines = 0

      if (width !== undefined) {
        const canExtendRows = isAppend && width === prevWidth && whole === prevWhole
        if (canExtendRows) {
          if (dirtyFromLine < starts.length) wrapped.delete(dirtyFromLine)
          firstRows.length = dirtyFromLine + 1
          for (let line = dirtyFromLine; line < starts.length; line++) {
            firstRows.push(firstRows[line]! + rowCountForLine(text, starts, whole, width, line))
          }
          lastComputedLines = starts.length - dirtyFromLine
        } else {
          wrapped = new Map<number, number[]>()
          firstRows = new Array<number>(starts.length + 1)
          firstRows[0] = 0
          for (let line = 0; line < starts.length; line++) {
            firstRows[line + 1] =
              firstRows[line]! + rowCountForLine(text, starts, whole, width, line)
          }
          lastComputedLines = starts.length
        }
        rows = buildCodeRowsView(text, starts, firstRows, width, whole, wrapped)
      } else {
        wrapped = new Map<number, number[]>()
        firstRows = [0]
      }

      prevText = text
      prevWidth = width
      prevWhole = whole
      snapshot = { starts, rows, widestLine, lastComputedLines }
      return snapshot
    },
  }
}

export interface CodeMatch {
  from: number
  to: number
}

/** Every place `query` stands in the text, in any case, up to `MAX_FOUND` and one more. */
export function* findInCode(text: string, query: string): Sliced<CodeMatch[]> {
  const found: CodeMatch[] = []
  if (query === '') return found
  const pattern = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&'), 'gi')
  let after = 0
  for (let base = 0; base < text.length; base += FIND_STEP) {
    // Reaches into the next step for a match that starts in this one.
    const part = text.slice(base, base + FIND_STEP + query.length - 1)
    pattern.lastIndex = Math.max(0, after - base)
    for (let match = pattern.exec(part); match; match = pattern.exec(part)) {
      const from = base + match.index
      if (match.index >= FIND_STEP) break
      after = from + match[0].length
      found.push({ from, to: after })
      if (found.length > MAX_FOUND) return found
    }
    yield
  }
  return found
}

/** The first match that ends after a place, or the first of all when none does. */
export function matchAfter(matches: readonly CodeMatch[], offset: number): number {
  const at = matches.findIndex((match) => match.to > offset)
  return at === -1 ? 0 : at
}
