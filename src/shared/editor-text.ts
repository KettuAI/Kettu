// Pure text and line-ending helpers for the Files pane's editor, kept free of editor imports.

export type LineBreak = '\n' | '\r\n' | '\r'

/** A file's text split into logical lines alongside the exact line break after each line. */
export interface ParsedEditorText {
  lines: string[]
  /** One entry per line break (`breaks.length === lines.length - 1`). */
  breaks: LineBreak[]
  /** Primary line break used for newly inserted lines. */
  defaultBreak: LineBreak
}

/** A change in document positions, where every line break counts as one character. */
export interface LineChange {
  from: number
  to: number
  /** The inserted text as lines, so no line break in it is ambiguous. */
  insert: string[]
}

/** Summary of one atomic document edit in 1-based line coordinates before the edit. */
export interface LineBreakEdit {
  /** 1-based line number of `fromA` in the document before the edit. */
  startLine: number
  /** 1-based line number of `toA` in the document before the edit. */
  endLine: number
  /** Number of line breaks inserted by this edit (`inserted.lines - 1`). */
  insertedBreaks: number
  /**
   * True for a pure insertion starting with a line break at the end of a non-last line (such as
   * pressing Enter at line end): keeps that line's existing break intact and appends new breaks
   * after it so untouched lines keep their original disk endings.
   */
  keepTrailingBreak?: boolean
  /**
   * True when deleting the break between a line and an immediately following empty non-last line:
   * keeps the first line's break and drops the deleted empty line's break so Enter + Backspace
   * restores the exact original line endings.
   */
  dropNextBreak?: boolean
}

/** The line break a file uses, by its first one; LF when it has none. */
export function lineBreakOf(text: string): LineBreak {
  const at = text.search(/[\r\n]/)
  if (at < 0 || text[at] === '\n') return '\n'
  return text[at + 1] === '\n' ? '\r\n' : '\r'
}

/**
 * The primary line break for newly inserted lines: the most frequent break in `breaks`, breaking
 * ties by earliest occurrence in the file, and LF when the file has no line breaks.
 */
export function dominantLineBreak(breaks: readonly LineBreak[]): LineBreak {
  if (breaks.length === 0) return '\n'
  let lf = 0
  let crlf = 0
  let cr = 0
  const order: LineBreak[] = []
  for (const br of breaks) {
    if (br === '\n') {
      if (lf === 0) order.push('\n')
      lf++
    } else if (br === '\r\n') {
      if (crlf === 0) order.push('\r\n')
      crlf++
    } else {
      if (cr === 0) order.push('\r')
      cr++
    }
  }
  const countOf = (br: LineBreak): number => (br === '\n' ? lf : br === '\r\n' ? crlf : cr)
  let best = order[0]!
  let bestCount = countOf(best)
  for (let i = 1; i < order.length; i++) {
    const candidate = order[i]!
    const count = countOf(candidate)
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

/**
 * Splits `text` on every physical line break (`\r\n`, `\n`, or lone `\r`, matching CodeMirror's
 * default line boundaries) while recording each break so unmodified files round-trip byte-for-byte.
 */
export function splitEditorText(text: string): ParsedEditorText {
  const lines: string[] = []
  const breaks: LineBreak[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 10) {
      lines.push(text.slice(start, i))
      breaks.push('\n')
      start = i + 1
    } else if (code === 13) {
      lines.push(text.slice(start, i))
      if (text.charCodeAt(i + 1) === 10) {
        breaks.push('\r\n')
        i++
      } else {
        breaks.push('\r')
      }
      start = i + 1
    }
  }
  lines.push(text.slice(start))
  return { lines, breaks, defaultBreak: dominantLineBreak(breaks) }
}

/**
 * Reconstructs disk text from logical lines and their per-line breaks. A CR and an LF with nothing
 * between them would read as one break, so one of the two is written as CRLF, which joins with no
 * neighbor. That is the `fallback` one: inserted breaks are always of that kind, so a break the
 * file came with stays as it is next to an inserted one.
 */
export function joinEditorLines(
  lines: readonly string[],
  breaks: readonly LineBreak[],
  fallback: LineBreak = '\n',
): string {
  if (lines.length === 0) return ''
  if (lines.length === 1) return lines[0]!
  const breakAt = (index: number): LineBreak => breaks[index] ?? fallback
  const joins = (index: number): boolean =>
    index >= 0 &&
    lines[index + 1] === '' &&
    index + 2 < lines.length &&
    breakAt(index) === '\r' &&
    breakAt(index + 1) === '\n'
  const parts: string[] = [lines[0]!]
  for (let i = 1; i < lines.length; i++) {
    const own = breakAt(i - 1)
    const widened =
      own === '\r' ? fallback === '\r' && joins(i - 1) : fallback !== '\r' && joins(i - 2)
    parts.push(widened ? '\r\n' : own, lines[i]!)
  }
  return parts.join('')
}

/**
 * Serializes `draftText` (such as an LF-normalized `<textarea>` value) back to disk text while
 * preserving the original line breaks from `baseText`. Untouched prefix and suffix lines keep
 * their exact per-line endings (including in mixed-ending files), and newly inserted breaks use
 * `baseText`'s dominant line break (`\r\n`, `\r`, or `\n`).
 */
export function preserveEditorLineBreaks(baseText: string, draftText: string): string {
  const base = splitEditorText(baseText)
  const draft = splitEditorText(draftText)
  const draftBreakCount = draft.lines.length - 1
  if (draftBreakCount <= 0) return draft.lines[0] ?? ''
  if (draft.lines.length === base.lines.length) {
    return joinEditorLines(draft.lines, base.breaks, base.defaultBreak)
  }
  const shorter = Math.min(base.lines.length, draft.lines.length)
  let head = 0
  while (head < shorter && base.lines[head] === draft.lines[head]) head++
  let tail = 0
  while (
    tail < shorter - head &&
    base.lines[base.lines.length - 1 - tail] === draft.lines[draft.lines.length - 1 - tail]
  ) {
    tail++
  }
  const keepSuffix = Math.min(Math.max(0, tail - 1), base.breaks.length, draftBreakCount)
  const keepPrefix = Math.min(head, base.breaks.length - keepSuffix, draftBreakCount - keepSuffix)
  const middleCount = draftBreakCount - keepPrefix - keepSuffix
  const breaks: LineBreak[] = []
  for (let i = 0; i < keepPrefix; i++) breaks.push(base.breaks[i]!)
  for (let i = 0; i < middleCount; i++) breaks.push(base.defaultBreak)
  for (let i = base.breaks.length - keepSuffix; i < base.breaks.length; i++) {
    breaks.push(base.breaks[i]!)
  }
  return joinEditorLines(draft.lines, breaks, base.defaultBreak)
}

/** Whether two per-line break arrays have the same length and exact sequence of endings. */
export function sameLineBreaks(a: readonly LineBreak[], b: readonly LineBreak[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Updates `oldBreaks` across a sorted, non-overlapping list of atomic edits. Preserves every
 * untouched line break (returning `oldBreaks` by reference when no breaks are added or removed) and
 * assigns `defaultBreak` to newly inserted breaks.
 */
export function applyLineBreakEdits(
  oldBreaks: readonly LineBreak[],
  defaultBreak: LineBreak,
  edits: readonly LineBreakEdit[],
): readonly LineBreak[] {
  if (edits.length === 0) return oldBreaks
  let touchesBreaks = false
  for (const edit of edits) {
    if (edit.endLine > edit.startLine || edit.insertedBreaks > 0) {
      touchesBreaks = true
      break
    }
  }
  if (!touchesBreaks) return oldBreaks

  const next: LineBreak[] = []
  let cursor = 0
  for (const edit of edits) {
    const startIdx = edit.startLine - 1
    const endIdx = edit.endLine - 1
    if (
      edit.dropNextBreak &&
      endIdx === startIdx + 1 &&
      edit.insertedBreaks === 0 &&
      endIdx < oldBreaks.length
    ) {
      for (let i = cursor; i <= startIdx; i++) next.push(oldBreaks[i]!)
      cursor = endIdx + 1
      continue
    }
    const keepEnd =
      edit.keepTrailingBreak &&
      startIdx === endIdx &&
      edit.insertedBreaks > 0 &&
      startIdx < oldBreaks.length
        ? startIdx + 1
        : startIdx
    for (let i = cursor; i < keepEnd; i++) next.push(oldBreaks[i]!)
    for (let i = 0; i < edit.insertedBreaks; i++) next.push(defaultBreak)
    cursor = Math.max(endIdx, keepEnd)
  }
  for (let i = cursor; i < oldBreaks.length; i++) next.push(oldBreaks[i]!)
  return next
}

/**
 * The one change that turns `before` into `after`, both as lines: the lines between their common
 * start and common end. A reload that changes a few lines then keeps the cursor and scroll.
 */
export function lineChange(before: string[], after: string[]): LineChange | null {
  const shorter = Math.min(before.length, after.length)
  let head = 0
  while (head < shorter && before[head] === after[head]) head++
  let tail = 0
  while (
    tail < shorter - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++
  }
  if (head === before.length && head === after.length) return null

  const starts = [0]
  for (const line of before) starts.push(starts.at(-1)! + line.length + 1)
  const start = (line: number) => starts[line]!
  const end = (line: number) => starts[line + 1]! - 1
  const removed = before.length - head - tail
  const added = after.slice(head, after.length - tail)

  if (removed > 0 && added.length > 0) {
    return { from: start(head), to: end(head + removed - 1), insert: added }
  }
  if (removed > 0) {
    // Whole lines go, with one line break: the one before them, or after them at the start.
    return head > 0
      ? { from: end(head - 1), to: end(head + removed - 1), insert: [] }
      : { from: 0, to: start(removed), insert: [] }
  }
  return head > 0
    ? { from: end(head - 1), to: end(head - 1), insert: ['', ...added] }
    : { from: 0, to: 0, insert: [...added, ''] }
}
