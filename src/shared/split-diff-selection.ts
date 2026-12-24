// Pure logical (line, col) text selection and full-text extraction for the virtualized
// side-by-side diff view. Keeps selection state independent of mounted DOM rows so Cmd/Ctrl+A,
// long drags across folded or virtualized stretches, and copy always yield exact source text.

import {
  stripLineEol,
  type ColRange,
  type RenderedTextSpan,
  type SplitDiffLayout,
  type SplitFoldSegment,
} from './split-diff'

export type SplitSide = 'left' | 'right'

/** A caret point on one side of a split diff: 1-based line number and 0-based UTF-16 column. */
export interface SplitTextPoint {
  /** 1-based line number in the side's source file. */
  line: number
  /** 0-based UTF-16 code-unit offset within the line's text (excluding EOL). */
  col: number
}

/** A logical text selection on one side of a split diff, independent of DOM virtualization. */
export interface SplitTextSelection {
  side: SplitSide
  anchor: SplitTextPoint
  focus: SplitTextPoint
}

/** Normalized selection with `start` ordered before or equal to `end`. */
export interface NormalizedSplitSelection {
  side: SplitSide
  start: SplitTextPoint
  end: SplitTextPoint
}

export interface SplitLineSelectionRange {
  start: number
  end: number
  /** True when the selection continues onto a following line (so trailing/empty lines tint). */
  includesLineBreak: boolean
}

export interface SplitSelectionExtractOptions {
  /** Required when `isPartial` is true so sparse hunk line numbers map back to `lines` indices. */
  layout?: SplitDiffLayout
  isPartial?: boolean
}

export function compareSplitPoints(a: SplitTextPoint, b: SplitTextPoint): number {
  if (a.line !== b.line) return a.line - b.line
  return a.col - b.col
}

export function normalizeSplitSelection(selection: SplitTextSelection): NormalizedSplitSelection {
  if (compareSplitPoints(selection.anchor, selection.focus) <= 0) {
    return { side: selection.side, start: selection.anchor, end: selection.focus }
  }
  return { side: selection.side, start: selection.focus, end: selection.anchor }
}

export function isSplitSelectionCollapsed(selection: SplitTextSelection | null): boolean {
  if (!selection) return true
  return (
    selection.anchor.line === selection.focus.line && selection.anchor.col === selection.focus.col
  )
}

export function sameSplitSelection(
  a: SplitTextSelection | null,
  b: SplitTextSelection | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.side === b.side &&
    a.anchor.line === b.anchor.line &&
    a.anchor.col === b.anchor.col &&
    a.focus.line === b.focus.line &&
    a.focus.col === b.focus.col
  )
}

/** Returns a selection spanning the entire file on `side`, or `null` when the side has no lines. */
export function selectAllSplitSide(
  lines: readonly string[],
  side: SplitSide,
  options?: SplitSelectionExtractOptions,
): SplitTextSelection | null {
  if (options?.isPartial && options.layout) {
    let firstLine = Infinity
    let lastLine = -1
    let lastIndex = -1
    for (const seg of options.layout.segments) {
      if (seg.kind === 'fold' || seg.kind === 'note') continue
      const count = seg.kind === 'same' ? seg.count : side === 'left' ? seg.oldCount : seg.newCount
      if (count <= 0) continue
      const baseLine = side === 'left' ? seg.oldLine : seg.newLine
      const baseIndex = side === 'left' ? seg.oldIndex : seg.newIndex
      if (baseLine < firstLine) firstLine = baseLine
      const endLine = baseLine + count - 1
      if (endLine > lastLine) {
        lastLine = endLine
        lastIndex = baseIndex + count - 1
      }
    }
    if (!Number.isFinite(firstLine) || lastLine < 1 || lastIndex < 0) return null
    const endCol = stripLineEol(lines[lastIndex] ?? '').length
    if (firstLine === lastLine && endCol === 0) return null
    return {
      side,
      anchor: { line: firstLine, col: 0 },
      focus: { line: lastLine, col: endCol },
    }
  }

  if (lines.length === 0) return null
  const lastCol = stripLineEol(lines[lines.length - 1] ?? '').length
  if (lines.length === 1 && lastCol === 0) return null
  return {
    side,
    anchor: { line: 1, col: 0 },
    focus: { line: lines.length, col: lastCol },
  }
}

/**
 * Extracts the exact plain text covered by `selection` directly from `lines` (one side's source
 * lines), including lines hidden inside folded stretches and never including fold bar labels.
 * Strips CR/LF per line and joins multi-line results with `\n`.
 */
export function extractSplitSelectionText(
  lines: readonly string[],
  selection: SplitTextSelection | null,
  options?: SplitSelectionExtractOptions,
): string | null {
  if (!selection || isSplitSelectionCollapsed(selection)) return null
  const { start, end } = normalizeSplitSelection(selection)
  if (lines.length === 0) return null

  if (options?.isPartial && options.layout) {
    const out: string[] = []
    for (const seg of options.layout.segments) {
      if (seg.kind === 'fold' || seg.kind === 'note') continue
      const count =
        seg.kind === 'same' ? seg.count : selection.side === 'left' ? seg.oldCount : seg.newCount
      if (count <= 0) continue
      const baseLine = selection.side === 'left' ? seg.oldLine : seg.newLine
      const baseIndex = selection.side === 'left' ? seg.oldIndex : seg.newIndex
      if (baseLine + count - 1 < start.line || baseLine > end.line) continue
      for (let k = 0; k < count; k++) {
        const lineNum = baseLine + k
        if (lineNum < start.line || lineNum > end.line) continue
        const text = stripLineEol(lines[baseIndex + k] ?? '')
        const from = lineNum === start.line ? Math.max(0, Math.min(start.col, text.length)) : 0
        const to = lineNum === end.line ? Math.max(0, Math.min(end.col, text.length)) : text.length
        out.push(text.slice(from, Math.max(from, to)))
      }
    }
    return out.length > 0 ? out.join('\n') : null
  }

  const startLine = Math.max(1, Math.min(start.line, lines.length))
  const endLine = Math.max(startLine, Math.min(end.line, lines.length))

  if (startLine === endLine) {
    const text = stripLineEol(lines[startLine - 1] ?? '')
    const from = Math.max(0, Math.min(start.col, text.length))
    const to = Math.max(from, Math.min(end.col, text.length))
    return from === to ? null : text.slice(from, to)
  }

  const out: string[] = []
  const firstText = stripLineEol(lines[startLine - 1] ?? '')
  const from = Math.max(0, Math.min(start.col, firstText.length))
  out.push(firstText.slice(from))

  for (let lineNum = startLine + 1; lineNum < endLine; lineNum++) {
    out.push(stripLineEol(lines[lineNum - 1] ?? ''))
  }

  const lastText = stripLineEol(lines[endLine - 1] ?? '')
  const to = Math.max(0, Math.min(end.col, lastText.length))
  out.push(lastText.slice(0, to))

  return out.join('\n')
}

/** Returns the selected column range on 1-based `lineNumber` for `side`, or `null` if unselected. */
export function splitSelectionRangeForLine(
  selection: SplitTextSelection | null,
  side: SplitSide,
  lineNumber: number,
  lineLength: number,
): SplitLineSelectionRange | null {
  if (!selection || selection.side !== side || isSplitSelectionCollapsed(selection)) return null
  const { start, end } = normalizeSplitSelection(selection)
  if (lineNumber < start.line || lineNumber > end.line) return null

  const colStart = lineNumber === start.line ? Math.max(0, Math.min(start.col, lineLength)) : 0
  const colEnd = lineNumber === end.line ? Math.max(0, Math.min(end.col, lineLength)) : lineLength
  const includesLineBreak = lineNumber < end.line
  if (colStart >= colEnd && !includesLineBreak) return null
  return { start: colStart, end: Math.max(colStart, colEnd), includesLineBreak }
}

/** True when a folded unchanged segment lies inside the active selection on `side`. */
export function foldInSplitSelection(
  selection: SplitTextSelection | null,
  side: SplitSide,
  fold: Pick<SplitFoldSegment, 'oldLine' | 'newLine' | 'count'>,
): boolean {
  if (!selection || selection.side !== side || isSplitSelectionCollapsed(selection)) return false
  if (fold.count <= 0) return false
  const { start, end } = normalizeSplitSelection(selection)
  const foldStart = side === 'left' ? fold.oldLine : fold.newLine
  const foldEnd = foldStart + fold.count - 1
  return start.line <= foldEnd && end.line >= foldStart
}

export interface RenderedSelectionSpan extends RenderedTextSpan {
  selected: boolean
}

/** Splits already-merged syntax/word/find spans at the active text selection's `[start, end]`. */
export function applySplitSelectionSpans(
  spans: readonly RenderedTextSpan[],
  range: ColRange | null,
): RenderedSelectionSpan[] {
  if (!range || range[1] <= range[0]) {
    return spans.map((span) => ({ ...span, selected: false }))
  }
  const [selStart, selEnd] = range
  const out: RenderedSelectionSpan[] = []
  let col = 0

  for (const span of spans) {
    const len = span.text.length
    const spanEnd = col + len
    if (spanEnd <= selStart || col >= selEnd) {
      out.push({ ...span, selected: false })
      col = spanEnd
      continue
    }
    if (col < selStart) {
      out.push({ ...span, text: span.text.slice(0, selStart - col), selected: false })
    }
    const midStart = Math.max(col, selStart) - col
    const midEnd = Math.min(spanEnd, selEnd) - col
    if (midEnd > midStart) {
      out.push({ ...span, text: span.text.slice(midStart, midEnd), selected: true })
    }
    if (spanEnd > selEnd) {
      out.push({ ...span, text: span.text.slice(selEnd - col), selected: false })
    }
    col = spanEnd
  }
  return out
}

export interface SplitYLineHit {
  /** 1-based line number on `side`. */
  line: number
  /** 0-based index into `lines`. */
  lineIndex: number
  /** When `edge` is `'before'` or `'after'`, snap col to 0 or line end rather than pointer X. */
  edge: 'before' | 'inside' | 'after'
}

/**
 * Resolves a content-space Y coordinate on `side` to the nearest 1-based line number, cleanly
 * handling coordinates above the first row, below the last row, over fold bars, and over zero-height
 * change markers.
 */
export function lineAtSplitY(
  layout: SplitDiffLayout,
  side: SplitSide,
  contentY: number,
): SplitYLineHit | null {
  const segments = layout.segments
  let firstHit: SplitYLineHit | null = null
  let lastHit: SplitYLineHit | null = null

  const segmentLines = (seg: (typeof segments)[number]) => {
    if (seg.kind === 'fold' || seg.kind === 'note') return null
    const count = seg.kind === 'same' ? seg.count : side === 'left' ? seg.oldCount : seg.newCount
    if (count <= 0) return null
    return {
      y: side === 'left' ? seg.yl : seg.yr,
      h: side === 'left' ? seg.hl : seg.hr,
      baseLine: side === 'left' ? seg.oldLine : seg.newLine,
      baseIndex: side === 'left' ? seg.oldIndex : seg.newIndex,
      count,
      notes: seg.kind === 'change' ? seg.notes : undefined,
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const info = segmentLines(seg)
    if (info) {
      if (!firstHit) {
        firstHit = { line: info.baseLine, lineIndex: info.baseIndex, edge: 'before' }
      }
      if (contentY < info.y) {
        if (!lastHit) return { line: info.baseLine, lineIndex: info.baseIndex, edge: 'before' }
        return { line: info.baseLine, lineIndex: info.baseIndex, edge: 'before' }
      }
      if (contentY < info.y + info.h) {
        let adjustedY = contentY
        if (info.notes) {
          for (const note of info.notes) {
            if (note.side !== side) continue
            if (contentY >= note.y + note.height) {
              adjustedY -= note.height
            } else if (contentY >= note.y) {
              const upper = contentY < note.y + note.height / 2
              const k = upper ? note.afterOffset : Math.min(info.count - 1, note.afterOffset + 1)
              return {
                line: info.baseLine + k,
                lineIndex: info.baseIndex + k,
                edge: upper ? 'after' : 'before',
              }
            }
          }
        }
        const k = Math.max(
          0,
          Math.min(info.count - 1, Math.floor((adjustedY - info.y) / layout.rowHeight)),
        )
        return {
          line: info.baseLine + k,
          lineIndex: info.baseIndex + k,
          edge: 'inside',
        }
      }
      lastHit = {
        line: info.baseLine + info.count - 1,
        lineIndex: info.baseIndex + info.count - 1,
        edge: 'after',
      }
      continue
    }

    if (seg.kind === 'fold' || seg.kind === 'note') {
      const y = side === 'left' ? seg.yl : seg.yr
      const h = side === 'left' ? seg.hl : seg.hr
      if (contentY >= y && contentY < y + h) {
        const upperHalf = contentY < y + h / 2
        if (upperHalf && lastHit) {
          return { ...lastHit, edge: 'after' }
        }
        // Look ahead for the next visible line segment below the fold.
        for (let j = i + 1; j < segments.length; j++) {
          const nextInfo = segmentLines(segments[j]!)
          if (nextInfo) {
            return { line: nextInfo.baseLine, lineIndex: nextInfo.baseIndex, edge: 'before' }
          }
        }
        if (lastHit) return { ...lastHit, edge: 'after' }
      }
    }
  }

  return lastHit ?? firstHit
}

const WORD_CHAR_RE = /[\p{L}\p{N}_$]/u
const SPACE_CHAR_RE = /\s/

/** Computes `[start, end]` UTF-16 word boundaries around `col` on a single line (double-click). */
export function wordBoundsAt(lineText: string, col: number): ColRange {
  const len = lineText.length
  if (len === 0) return [0, 0]
  const idx = Math.max(0, Math.min(col, len - 1))
  const ch = lineText[idx]!
  const classify = (c: string) => (WORD_CHAR_RE.test(c) ? 1 : SPACE_CHAR_RE.test(c) ? 2 : 3)
  const cls = classify(ch)
  let start = idx
  let end = idx + 1
  while (start > 0 && classify(lineText[start - 1]!) === cls) start--
  while (end < len && classify(lineText[end]!) === cls) end++
  return [start, end]
}
