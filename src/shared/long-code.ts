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

/** Where each line of the text starts. A line break at its very end starts no line. */
export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  if (starts.length > 1 && starts.at(-1) === text.length) starts.pop()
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

/** Lays the text out in rows of `columns`; the lines in `whole` are not cut. */
export function codeRows(
  text: string,
  starts: readonly number[],
  columns: number,
  whole: ReadonlySet<number>,
): CodeRows {
  const width = Math.max(1, Math.floor(columns))
  const tabs = text.includes('\t')
  const lines = starts.length

  const endOf = (line: number): number => {
    if (line + 1 < lines) return starts[line + 1]! - 1
    const end = text.length
    return end > starts[line]! && text.endsWith('\n') ? end - 1 : end
  }
  const shownEnd = (line: number): number => {
    const from = starts[line]!
    const end = endOf(line)
    if (end - from <= MAX_LINE_CHARS || whole.has(line)) return end
    const at = from + MAX_LINE_CHARS
    return isLow(text.charCodeAt(at)) ? at - 1 : at
  }

  // The rows of the lines drawn last, which are the ones asked for again.
  const wrapped = new Map<number, number[]>()
  const rowsOf = (line: number): number[] => {
    const known = wrapped.get(line)
    if (known) return known
    const rows = wrap(text, starts[line]!, shownEnd(line), width)
    if (wrapped.size > 500) wrapped.clear()
    wrapped.set(line, rows)
    return rows
  }

  // The first row of each line, and after them how many rows there are.
  const firstRows = new Uint32Array(lines + 1)
  for (let line = 0; line < lines; line++) {
    const end = shownEnd(line)
    const length = end - starts[line]!
    const rows =
      !tabs && length * 2 <= width
        ? 1
        : wrap(text, starts[line]!, end, width).length + (end < endOf(line) ? 1 : 0)
    firstRows[line + 1] = firstRows[line]! + rows
  }

  const lineOfRow = (row: number): number => lastAtMost(firstRows, row)
  const lineOf = (offset: number): number => lastAtMost(starts, offset)

  return {
    count: firstRows[lines]!,
    row(index) {
      const line = lineOfRow(index)
      const part = index - firstRows[line]!
      const rows = rowsOf(line)
      const end = shownEnd(line)
      if (part >= rows.length) {
        return { line, first: false, from: end, to: end, cut: endOf(line) - end }
      }
      return { line, first: part === 0, from: rows[part]!, to: rows[part + 1] ?? end, cut: 0 }
    },
    rowOf(offset) {
      const line = lineOf(offset)
      const rows = rowsOf(line)
      const end = shownEnd(line)
      const cut = offset >= end && end < endOf(line)
      return firstRows[line]! + (cut ? rows.length : lastAtMost(rows, offset))
    },
    cutAt(offset) {
      const line = lineOf(offset)
      const end = shownEnd(line)
      return offset >= end && end < endOf(line) ? line : null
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
