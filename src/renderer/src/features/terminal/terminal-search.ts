// Lightweight, zero-dependency terminal buffer search with native xterm.js decoration
// highlighting (works identically in WebGL and DOM renderers).

import type { IBufferCell, IBufferLine, IDecoration, IMarker, Terminal } from '@xterm/xterm'
import { createCssColorResolver } from '@renderer/lib/css-color'

export interface SearchOptions {
  caseSensitive: boolean
  regex: boolean
}

export interface SearchRunOptions {
  /** Keep the user's current match and viewport scroll position during live updates. */
  preserveCurrent?: boolean
}

export interface SearchSpan {
  /** Absolute buffer line. */
  line: number
  /** Zero-based starting cell column on `line`. */
  col: number
  /** Width in terminal cells. */
  length: number
}

export interface SearchMatch {
  /** Absolute buffer line where the match starts. */
  line: number
  /** Zero-based column offset on `line`. */
  col: number
  /** Width in terminal cells on the starting line. */
  length: number
  /** Physical row spans covered by this match (more than one when wrapped). */
  spans: SearchSpan[]
}

export interface SearchSummary {
  total: number
  /** 1-based index of the active match, or 0 when there is none. */
  current: number
  invalidRegex: boolean
}

const MAX_MATCHES = 1_500

interface HighlightPalette {
  matchBg?: string
  matchFg?: string
  activeBg?: string
  activeFg?: string
}

interface CellRun {
  /** UTF-16 start index inside the logical line string. */
  charStart: number
  /** UTF-16 end index (exclusive) inside the logical line string. */
  charEnd: number
  /** Physical buffer row. */
  row: number
  /** Zero-based cell column on `row`. */
  col: number
  /** Width in terminal cells (1 for standard, 2 for wide glyphs). */
  width: number
}

function toHex6(value: string): string | undefined {
  const hex = /^#([0-9a-f]{6})/i.exec(value.trim())
  if (hex) return `#${hex[1]}`
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value.trim())
  if (rgb) {
    const channel = (n: string) =>
      Math.max(0, Math.min(255, Number.parseInt(n, 10)))
        .toString(16)
        .padStart(2, '0')
    return `#${channel(rgb[1]!)}${channel(rgb[2]!)}${channel(rgb[3]!)}`
  }
  return undefined
}

/** Reads the `#RRGGBB` decoration colors from the active CSS theme tokens. */
function readHighlightPalette(): HighlightPalette {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return {}
  const css = getComputedStyle(document.documentElement)
  const resolver = createCssColorResolver({
    root: document.documentElement,
    resolveVar: (name) => css.getPropertyValue(name).trim(),
  })
  try {
    const resolveHex = (name: string) => {
      const raw = css.getPropertyValue(name).trim()
      const resolved = raw ? (resolver.resolve(raw) ?? raw) : ''
      return toHex6(resolved)
    }
    return {
      matchBg: resolveHex('--terminal-match'),
      matchFg: resolveHex('--terminal-match-fg'),
      activeBg: resolveHex('--terminal-match-active'),
      activeFg: resolveHex('--terminal-match-active-fg'),
    }
  } finally {
    resolver.dispose()
  }
}

function buildPattern(query: string, options: SearchOptions): RegExp | null {
  if (!query) return null
  const flags = options.caseSensitive ? 'g' : 'gi'
  if (options.regex) {
    return new RegExp(query, flags)
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(escaped, flags)
}

function trimmedEndCol(line: IBufferLine, limit: number, scratch: IBufferCell | undefined): number {
  for (let c = limit - 1; c >= 0; c--) {
    const cell = line.getCell(c, scratch)
    if (!cell) continue
    if (cell.getCode() !== 0 || cell.getChars() !== '') {
      return Math.min(limit, c + Math.max(1, cell.getWidth()))
    }
  }
  return 0
}

/**
 * Appends a physical buffer row into a logical line string and cell map, handling wide glyphs
 * (CJK/emoji), multi-code-unit cells, and implicit wrap padding before a wide glyph.
 */
function appendPhysicalRow(
  line: IBufferLine,
  row: number,
  cols: number,
  nextLine: IBufferLine | undefined,
  scratch: IBufferCell | undefined,
  nextScratch: IBufferCell | undefined,
  runs: CellRun[],
  baseOffset: number,
): string {
  const limit = Math.min(line.length, cols)
  const nextWrapped = Boolean(nextLine && nextLine.isWrapped)
  let endCol: number
  if (!nextWrapped) {
    endCol = trimmedEndCol(line, limit, scratch)
  } else {
    endCol = limit
    // When a double-width glyph does not fit in the last column, xterm leaves a single null
    // padding cell at the end of the row and wraps the glyph to col 0 of the next row.
    if (limit > 0) {
      const last = line.getCell(limit - 1, scratch)
      const firstNext = nextLine?.getCell(0, nextScratch)
      if (
        last &&
        last.getWidth() === 1 &&
        last.getCode() === 0 &&
        last.getChars() === '' &&
        firstNext &&
        firstNext.getWidth() === 2
      ) {
        endCol = limit - 1
      }
    }
  }

  let text = ''
  let col = 0
  while (col < endCol) {
    const cell = line.getCell(col, scratch)
    if (!cell) {
      col++
      continue
    }
    const rawWidth = cell.getWidth()
    if (rawWidth === 0) {
      col++
      continue
    }
    const width = Math.min(rawWidth > 0 ? rawWidth : 1, endCol - col)
    const rawChars = cell.getChars()
    const chars = rawChars.length > 0 ? rawChars : ' '
    const charStart = baseOffset + text.length
    text += chars
    const charEnd = baseOffset + text.length
    runs.push({ charStart, charEnd, row, col, width })
    col += rawWidth > 0 ? rawWidth : 1
  }
  return text
}

/** Converts a UTF-16 match range `[startChar, endChar)` into physical row cell spans. */
function matchToSpans(
  runs: readonly CellRun[],
  startChar: number,
  endChar: number,
  cols: number,
): SearchSpan[] {
  if (runs.length === 0 || startChar >= endChar) return []
  let lo = 0
  let hi = runs.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (runs[mid]!.charEnd <= startChar) lo = mid + 1
    else hi = mid
  }
  const spans: SearchSpan[] = []
  for (let i = lo; i < runs.length; i++) {
    const run = runs[i]!
    if (run.charStart >= endChar) break
    const spanEnd = Math.min(cols, run.col + run.width)
    const last = spans.at(-1)
    if (last && last.line === run.row) {
      last.length = Math.max(1, spanEnd - last.col)
    } else {
      spans.push({
        line: run.row,
        col: run.col,
        length: Math.max(1, spanEnd - run.col),
      })
    }
  }
  return spans
}

/**
 * Scans the active terminal buffer, stitching wrapped lines so matches crossing a wrap boundary
 * or containing wide characters map to exact terminal cell coordinates.
 */
export function findMatchesInTerminal(
  term: Terminal,
  query: string,
  options: SearchOptions,
): { matches: SearchMatch[]; invalidRegex: boolean } {
  if (!query) return { matches: [], invalidRegex: false }
  let pattern: RegExp | null
  try {
    pattern = buildPattern(query, options)
  } catch {
    return { matches: [], invalidRegex: true }
  }
  if (!pattern) return { matches: [], invalidRegex: false }

  const buffer = term.buffer.active
  const cols = Math.max(1, term.cols)
  const totalLines = buffer.length
  const scratch = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : undefined
  const nextScratch = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : undefined
  const matches: SearchMatch[] = []

  let row = 0
  while (row < totalLines && matches.length < MAX_MATCHES) {
    const startRow = row
    const runs: CellRun[] = []
    let combined = ''

    while (row < totalLines) {
      const line = buffer.getLine(row)
      if (!line) break
      if (row > startRow && !line.isWrapped) break
      const next = row + 1 < totalLines ? buffer.getLine(row + 1) : undefined
      combined += appendPhysicalRow(
        line,
        row,
        cols,
        next,
        scratch,
        nextScratch,
        runs,
        combined.length,
      )
      row++
    }

    if (combined.length === 0) continue
    pattern.lastIndex = 0
    for (const match of matchAllSafe(combined, pattern)) {
      const matchText = match[0]
      if (!matchText) continue
      const spans = matchToSpans(runs, match.index, match.index + matchText.length, cols)
      const first = spans[0]
      if (!first) continue
      matches.push({
        line: first.line,
        col: first.col,
        length: first.length,
        spans,
      })
      if (matches.length >= MAX_MATCHES) break
    }
  }

  return { matches, invalidRegex: false }
}

function matchAllSafe(text: string, pattern: RegExp): RegExpExecArray[] {
  const results: RegExpExecArray[] = []
  let m: RegExpExecArray | null
  while ((m = pattern.exec(text)) !== null) {
    results.push(m)
    if (m[0].length === 0) {
      pattern.lastIndex++
      if (pattern.lastIndex > text.length) break
    }
    if (results.length >= MAX_MATCHES) break
  }
  return results
}

/** Manages search highlights and navigation on a single xterm.js instance. */
export class TerminalSearchController {
  private matches: SearchMatch[] = []
  private currentIndex = -1
  private markers: IMarker[] = []
  private decorations: IDecoration[] = []
  private activeMarkers: IMarker[] = []
  private activeDecorations: IDecoration[] = []

  constructor(private readonly term: Terminal) {}

  search(query: string, options: SearchOptions, runOptions: SearchRunOptions = {}): SearchSummary {
    const preserve = Boolean(runOptions.preserveCurrent)
    const prevMatch =
      preserve && this.currentIndex >= 0 ? this.matches[this.currentIndex] : undefined
    // Read the live marker line before clearing so scrollback eviction shifts are tracked.
    const trackedLine =
      this.activeMarkers.length > 0 ? this.activeMarkers[0]!.line : prevMatch?.line
    const prevAnchor =
      prevMatch !== undefined
        ? {
            line: trackedLine !== undefined && trackedLine >= 0 ? trackedLine : null,
            col: prevMatch.col,
            index: this.currentIndex,
          }
        : null

    this.clearDecorations()
    const { matches, invalidRegex } = findMatchesInTerminal(this.term, query, options)
    this.matches = matches
    if (invalidRegex || matches.length === 0) {
      this.currentIndex = -1
      return { total: 0, current: 0, invalidRegex }
    }

    const palette = readHighlightPalette()
    if (preserve) {
      this.currentIndex = this.resolvePreservedIndex(matches, prevAnchor)
      this.renderAll(palette)
      this.drawActive(this.matches[this.currentIndex]!, palette)
      return this.summary()
    }

    this.currentIndex = this.pickViewportIndex(matches)
    this.renderAll(palette)
    this.focusMatch(this.currentIndex, palette)
    return this.summary()
  }

  step(delta: 1 | -1): SearchSummary {
    if (this.matches.length === 0) return { total: 0, current: 0, invalidRegex: false }
    const count = this.matches.length
    this.currentIndex = (this.currentIndex + delta + count) % count
    this.focusMatch(this.currentIndex, readHighlightPalette())
    return this.summary()
  }

  refreshTheme(): void {
    if (this.matches.length === 0) return
    const palette = readHighlightPalette()
    this.clearDecorations()
    this.renderAll(palette)
    if (this.currentIndex >= 0) this.drawActive(this.matches[this.currentIndex]!, palette)
  }

  clear(): void {
    this.matches = []
    this.currentIndex = -1
    this.clearDecorations()
  }

  private pickViewportIndex(matches: readonly SearchMatch[]): number {
    // Start from the match nearest to the bottom of the current viewport, as native terminals do.
    const viewTop = this.term.buffer.active.viewportY
    const viewBottom = viewTop + this.term.rows
    for (let i = matches.length - 1; i >= 0; i--) {
      if (matches[i]!.line >= viewTop && matches[i]!.line < viewBottom) {
        return i
      }
    }
    return matches.length - 1
  }

  private resolvePreservedIndex(
    matches: readonly SearchMatch[],
    anchor: { line: number | null; col: number; index: number } | null,
  ): number {
    if (!anchor) return this.pickViewportIndex(matches)
    if (anchor.line !== null) {
      const exact = matches.findIndex((m) => m.line === anchor.line && m.col === anchor.col)
      if (exact >= 0) return exact
      let bestOnLine = -1
      let bestDist = Infinity
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i]!
        if (m.line !== anchor.line) continue
        const dist = Math.abs(m.col - anchor.col)
        if (dist < bestDist) {
          bestDist = dist
          bestOnLine = i
        }
      }
      if (bestOnLine >= 0) return bestOnLine
    }
    return Math.max(0, Math.min(anchor.index, matches.length - 1))
  }

  private summary(): SearchSummary {
    return {
      total: this.matches.length,
      current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
      invalidRegex: false,
    }
  }

  private renderAll(palette: HighlightPalette): void {
    const cursorLine = this.term.buffer.active.baseY + this.term.buffer.active.cursorY
    for (const match of this.matches) {
      for (let i = 0; i < match.spans.length; i++) {
        const span = match.spans[i]!
        const marker = this.term.registerMarker(span.line - cursorLine)
        if (!marker) continue
        const decoration = this.term.registerDecoration({
          marker,
          anchor: 'left',
          x: span.col,
          width: span.length,
          height: 1,
          backgroundColor: palette.matchBg,
          foregroundColor: palette.matchFg,
          layer: 'top',
          overviewRulerOptions:
            i === 0 && palette.matchBg ? { color: palette.matchBg, position: 'full' } : undefined,
        })
        this.markers.push(marker)
        if (decoration) this.decorations.push(decoration)
      }
    }
  }

  private focusMatch(index: number, palette: HighlightPalette): void {
    const match = this.matches[index]
    if (!match) return
    this.drawActive(match, palette)
    // Center the match vertically in the viewport when it lies outside the visible region.
    const viewTop = this.term.buffer.active.viewportY
    const viewBottom = viewTop + this.term.rows
    if (match.line < viewTop || match.line >= viewBottom) {
      const target = Math.max(0, match.line - Math.floor(this.term.rows / 2))
      this.term.scrollToLine(target)
    }
  }

  private drawActive(match: SearchMatch, palette: HighlightPalette): void {
    this.clearActiveDecorations()
    const cursorLine = this.term.buffer.active.baseY + this.term.buffer.active.cursorY
    for (let i = 0; i < match.spans.length; i++) {
      const span = match.spans[i]!
      const marker = this.term.registerMarker(span.line - cursorLine)
      if (!marker) continue
      const decoration = this.term.registerDecoration({
        marker,
        anchor: 'left',
        x: span.col,
        width: span.length,
        height: 1,
        backgroundColor: palette.activeBg,
        foregroundColor: palette.activeFg,
        layer: 'top',
        overviewRulerOptions:
          i === 0 && palette.activeBg ? { color: palette.activeBg, position: 'full' } : undefined,
      })
      this.activeMarkers.push(marker)
      if (decoration) this.activeDecorations.push(decoration)
    }
  }

  private clearActiveDecorations(): void {
    for (const d of this.activeDecorations.splice(0)) d.dispose()
    for (const m of this.activeMarkers.splice(0)) m.dispose()
  }

  private clearDecorations(): void {
    this.clearActiveDecorations()
    for (const d of this.decorations.splice(0)) d.dispose()
    for (const m of this.markers.splice(0)) m.dispose()
  }
}
