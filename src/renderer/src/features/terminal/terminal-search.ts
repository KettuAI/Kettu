// Lightweight, zero-dependency terminal buffer search with native xterm.js decoration
// highlighting (works identically in WebGL and DOM renderers).

import type { IDecoration, IMarker, Terminal } from '@xterm/xterm'
import { createCssColorResolver } from '@renderer/lib/css-color'

export interface SearchOptions {
  caseSensitive: boolean
  regex: boolean
}

export interface SearchMatch {
  /** Absolute buffer line where the match starts. */
  line: number
  /** Zero-based column offset on `line`. */
  col: number
  /** Width in terminal columns. */
  length: number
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

/**
 * Scans the active terminal buffer, stitching wrapped lines so matches crossing a wrap boundary
 * are found accurately.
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
  const matches: SearchMatch[] = []

  let row = 0
  while (row < totalLines && matches.length < MAX_MATCHES) {
    const startRow = row
    const segments: { row: number; text: string; startIdx: number }[] = []
    let combined = ''

    while (row < totalLines) {
      const line = buffer.getLine(row)
      if (!line) break
      if (row > startRow && !line.isWrapped) break
      // Keep trailing spaces on wrapped rows so column offsets stay exact.
      const next = row + 1 < totalLines ? buffer.getLine(row + 1) : undefined
      const trimRight = !(next && next.isWrapped)
      const text = line.translateToString(trimRight)
      segments.push({ row, text, startIdx: combined.length })
      combined += text
      row++
    }

    if (combined.length === 0) continue
    pattern.lastIndex = 0
    for (const match of matchAllSafe(combined, pattern)) {
      const matchText = match[0]
      if (!matchText) continue
      const offset = match.index
      // Locate the physical row and column for the match start.
      let segIdx = segments.length - 1
      while (segIdx > 0 && segments[segIdx]!.startIdx > offset) segIdx--
      const seg = segments[segIdx]!
      const col = offset - seg.startIdx
      const visibleLen = Math.min(matchText.length, Math.max(1, cols - col))
      matches.push({ line: seg.row, col, length: visibleLen })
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
  private activeMarker: IMarker | null = null
  private activeDecoration: IDecoration | null = null

  constructor(private readonly term: Terminal) {}

  search(query: string, options: SearchOptions): SearchSummary {
    this.clearDecorations()
    const { matches, invalidRegex } = findMatchesInTerminal(this.term, query, options)
    this.matches = matches
    if (invalidRegex || matches.length === 0) {
      this.currentIndex = -1
      return { total: 0, current: 0, invalidRegex }
    }

    // Start from the match nearest to the bottom of the current viewport, as native terminals do.
    const viewTop = this.term.buffer.active.viewportY
    const viewBottom = viewTop + this.term.rows
    let initial = matches.length - 1
    for (let i = matches.length - 1; i >= 0; i--) {
      if (matches[i]!.line >= viewTop && matches[i]!.line < viewBottom) {
        initial = i
        break
      }
    }
    this.currentIndex = initial
    this.renderAll()
    this.focusMatch(this.currentIndex)
    return this.summary()
  }

  step(delta: 1 | -1): SearchSummary {
    if (this.matches.length === 0) return { total: 0, current: 0, invalidRegex: false }
    const count = this.matches.length
    this.currentIndex = (this.currentIndex + delta + count) % count
    this.focusMatch(this.currentIndex)
    return this.summary()
  }

  refreshTheme(): void {
    if (this.matches.length === 0) return
    this.clearDecorations()
    this.renderAll()
    if (this.currentIndex >= 0) this.drawActive(this.matches[this.currentIndex]!)
  }

  clear(): void {
    this.matches = []
    this.currentIndex = -1
    this.clearDecorations()
  }

  private summary(): SearchSummary {
    return {
      total: this.matches.length,
      current: this.currentIndex >= 0 ? this.currentIndex + 1 : 0,
      invalidRegex: false,
    }
  }

  private renderAll(): void {
    const palette = readHighlightPalette()
    const cursorLine = this.term.buffer.active.baseY + this.term.buffer.active.cursorY
    for (const match of this.matches) {
      const marker = this.term.registerMarker(match.line - cursorLine)
      if (!marker) continue
      const decoration = this.term.registerDecoration({
        marker,
        anchor: 'left',
        x: match.col,
        width: match.length,
        height: 1,
        backgroundColor: palette.matchBg,
        foregroundColor: palette.matchFg,
        layer: 'top',
      })
      this.markers.push(marker)
      if (decoration) this.decorations.push(decoration)
    }
  }

  private focusMatch(index: number): void {
    const match = this.matches[index]
    if (!match) return
    this.drawActive(match)
    // Center the match vertically in the viewport when it lies outside the visible region.
    const viewTop = this.term.buffer.active.viewportY
    const viewBottom = viewTop + this.term.rows
    if (match.line < viewTop || match.line >= viewBottom) {
      const target = Math.max(0, match.line - Math.floor(this.term.rows / 2))
      this.term.scrollToLine(target)
    }
  }

  private drawActive(match: SearchMatch): void {
    this.activeDecoration?.dispose()
    this.activeMarker?.dispose()
    this.activeDecoration = null
    this.activeMarker = null

    const palette = readHighlightPalette()
    const cursorLine = this.term.buffer.active.baseY + this.term.buffer.active.cursorY
    const marker = this.term.registerMarker(match.line - cursorLine)
    if (!marker) return
    const decoration = this.term.registerDecoration({
      marker,
      anchor: 'left',
      x: match.col,
      width: match.length,
      height: 1,
      backgroundColor: palette.activeBg,
      foregroundColor: palette.activeFg,
      layer: 'top',
    })
    this.activeMarker = marker
    this.activeDecoration = decoration ?? null
  }

  private clearDecorations(): void {
    this.activeDecoration?.dispose()
    this.activeMarker?.dispose()
    this.activeDecoration = null
    this.activeMarker = null
    for (const d of this.decorations.splice(0)) d.dispose()
    for (const m of this.markers.splice(0)) m.dispose()
  }
}
