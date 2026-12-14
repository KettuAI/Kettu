// Pure routing, folded substring matching, and range-offset mapping for Markdown preview Mod+F
// find in the Files pane. Shared outside the renderer DOM so routing and match indexing can be
// verified with fast, deterministic unit tests.

import { fold, foldText, matchSpans, MAX_MATCH_SPANS, type TextSpan } from './search-fold'

/** Maximum selected single-line length used to prefill the find input on Mod+F. */
export const FILE_FIND_PREFILL_MAX_CHARS = 100

/** Block separator inserted between distinct block elements so matches never bridge paragraphs. */
const BLOCK_SEPARATOR = '\u0000'

export interface MarkdownPreviewFindContext {
  shiftKey: boolean
  inCodeEditor: boolean
  inTerminal: boolean
  inBrowser: boolean
  settingsOpen: boolean
  layerOpen: boolean
  /** True when focus or event target lies inside `[data-files-panel]`. */
  inFilesPanel: boolean
  /** True when `usedPane()?.kind === 'files'`. */
  usedFilesPane: boolean
  /** True when the resolved Files panel currently renders a visible Markdown preview. */
  hasVisibleMarkdownReader: boolean
}

/**
 * Whether plain `Mod+F` should route to the right-side Files pane's Markdown preview find bar.
 * Never intercepts CodeMirror's own search, terminals, built-in browser, modals, or non-Markdown
 * file previews, and leaves main-thread `find-in-session` untouched when Files is not active.
 */
export function canTriggerMarkdownPreviewFind(ctx: MarkdownPreviewFindContext): boolean {
  if (
    ctx.shiftKey ||
    ctx.inCodeEditor ||
    ctx.inTerminal ||
    ctx.inBrowser ||
    ctx.settingsOpen ||
    ctx.layerOpen
  ) {
    return false
  }
  if (!ctx.inFilesPanel && !ctx.usedFilesPane) return false
  return ctx.hasVisibleMarkdownReader
}

export interface MarkdownFindChunk {
  text: string
  /** True when this chunk begins in a different block container than the previous chunk. */
  blockBreakBefore?: boolean
}

export interface MarkdownFindIndex {
  /** Start offset of each chunk in the joined raw text (matching chunk indices 1:1). */
  chunkStarts: number[]
  /** Length of each chunk in UTF-16 code units. */
  chunkLengths: number[]
  /** Folded representation of the joined text with mapping back to raw offsets. */
  folded: { text: string; from: number[] }
}

export interface MarkdownFindResult {
  spans: TextSpan[]
  capped: boolean
}

export interface MarkdownMatchPlacement {
  startChunk: number
  startOffset: number
  endChunk: number
  endOffset: number
}

/**
 * Builds a reusable folded search index over ordered text chunks. Inserting a NUL separator at
 * block boundaries prevents cross-paragraph false positives while allowing matches across inline
 * formatting spans (bold, italic, code, links, syntax-highlighted tokens).
 */
export function buildMarkdownFindIndex(chunks: readonly MarkdownFindChunk[]): MarkdownFindIndex {
  const chunkStarts: number[] = []
  const chunkLengths: number[] = []
  let joined = ''
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    if (i > 0 && chunk.blockBreakBefore) {
      joined += BLOCK_SEPARATOR
    }
    chunkStarts.push(joined.length)
    chunkLengths.push(chunk.text.length)
    joined += chunk.text
  }
  return {
    chunkStarts,
    chunkLengths,
    folded: fold(joined),
  }
}

/**
 * Finds folded substring matches for `query` against `index` in document order, capped at `limit`.
 * Matches the full folded phrase (including spaces, CJK, and single characters) so in-file search
 * behaves like an editor/browser find bar rather than multi-word full-text search.
 */
export function findMarkdownMatches(
  index: MarkdownFindIndex,
  query: string,
  limit = MAX_MATCH_SPANS,
): MarkdownFindResult {
  if (limit <= 0 || index.chunkStarts.length === 0) return { spans: [], capped: false }
  const needle = foldText(query)
  if (needle === '' || needle.includes(BLOCK_SEPARATOR)) return { spans: [], capped: false }
  const raw = matchSpans(index.folded.text, [needle], limit + 1)
  if (raw.length > limit) {
    return { spans: raw.slice(0, limit), capped: true }
  }
  return { spans: raw, capped: false }
}

/** Maps a folded match span back to chunk index and UTF-16 code-unit offsets for DOM Ranges. */
export function resolveMarkdownMatchRange(
  index: MarkdownFindIndex,
  span: TextSpan,
): MarkdownMatchPlacement | null {
  const { chunkStarts, chunkLengths, folded } = index
  if (chunkStarts.length === 0) return null
  const rawStart = folded.from[span.start]
  const rawEnd = folded.from[span.end]
  if (rawStart === undefined || rawEnd === undefined) return null

  const locate = (offset: number, ends: boolean): [chunk: number, localOffset: number] => {
    let low = 0
    let high = chunkStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (ends ? chunkStarts[mid]! < offset : chunkStarts[mid]! <= offset) low = mid
      else high = mid - 1
    }
    const len = chunkLengths[low]!
    return [low, Math.max(0, Math.min(offset - chunkStarts[low]!, len))]
  }

  const [startChunk, startOffset] = locate(rawStart, false)
  const [endChunk, endOffset] = locate(rawEnd, true)
  return { startChunk, startOffset, endChunk, endOffset }
}

/** Cyclic wrap-around step through `total` matches; returns -1 when there are no matches. */
export function stepMarkdownMatch(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return -1
  if (current < 0 || current >= total) return direction === 1 ? 0 : total - 1
  return (current + direction + total) % total
}

/** Keeps an active match index valid after content or query updates; -1 when `total` is 0. */
export function clampMarkdownMatchIndex(current: number, total: number): number {
  if (total <= 0) return -1
  if (current < 0) return 0
  return Math.min(current, total - 1)
}

/** Extracts a trimmed single-line selection suitable for prefilling the find input, or null. */
export function extractSingleLinePrefill(selectedText: string | null | undefined): string | null {
  if (!selectedText) return null
  const trimmed = selectedText.trim()
  if (trimmed === '' || trimmed.includes('\n') || trimmed.includes('\r')) return null
  if (trimmed.length > FILE_FIND_PREFILL_MAX_CHARS) return null
  return trimmed
}
