import { describe, expect, it } from 'vitest'
import {
  buildMarkdownFindIndex,
  canTriggerMarkdownPreviewFind,
  clampMarkdownMatchIndex,
  extractSingleLinePrefill,
  FILE_FIND_PREFILL_MAX_CHARS,
  findMarkdownMatches,
  resolveMarkdownMatchRange,
  stepMarkdownMatch,
  type MarkdownPreviewFindContext,
} from './markdown-find'

const baseContext: MarkdownPreviewFindContext = {
  shiftKey: false,
  inCodeEditor: false,
  inTerminal: false,
  inBrowser: false,
  settingsOpen: false,
  layerOpen: false,
  inFilesPanel: false,
  usedFilesPane: false,
  hasVisibleMarkdownReader: true,
}

describe('canTriggerMarkdownPreviewFind', () => {
  it('triggers when focus is inside the Files panel and Markdown preview is visible', () => {
    expect(canTriggerMarkdownPreviewFind({ ...baseContext, inFilesPanel: true })).toBe(true)
  })

  it('triggers when Files was the last used pane and Markdown preview is visible', () => {
    expect(canTriggerMarkdownPreviewFind({ ...baseContext, usedFilesPane: true })).toBe(true)
  })

  it('does not trigger when focus is inside CodeMirror edit mode', () => {
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, inFilesPanel: true, inCodeEditor: true }),
    ).toBe(false)
  })

  it('does not trigger when the Files panel is not showing a Markdown preview', () => {
    expect(
      canTriggerMarkdownPreviewFind({
        ...baseContext,
        inFilesPanel: true,
        usedFilesPane: true,
        hasVisibleMarkdownReader: false,
      }),
    ).toBe(false)
  })

  it('does not interfere with main session, terminal, browser, shift shortcuts, settings, or overlays', () => {
    expect(canTriggerMarkdownPreviewFind(baseContext)).toBe(false)
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, inFilesPanel: true, shiftKey: true }),
    ).toBe(false)
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, usedFilesPane: true, inTerminal: true }),
    ).toBe(false)
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, usedFilesPane: true, inBrowser: true }),
    ).toBe(false)
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, inFilesPanel: true, settingsOpen: true }),
    ).toBe(false)
    expect(
      canTriggerMarkdownPreviewFind({ ...baseContext, inFilesPanel: true, layerOpen: true }),
    ).toBe(false)
  })
})

describe('buildMarkdownFindIndex and findMarkdownMatches', () => {
  it('matches case-insensitively, diacritic-insensitively, CJK, and across inline nodes', () => {
    const index = buildMarkdownFindIndex([
      { text: 'Café ' },
      { text: 'README', blockBreakBefore: false },
      { text: ' 配置说明' },
      { text: 'const readme = "cafe"', blockBreakBefore: true },
    ])

    const cafe = findMarkdownMatches(index, 'cafe')
    expect(cafe.capped).toBe(false)
    expect(cafe.spans).toHaveLength(2)
    expect(resolveMarkdownMatchRange(index, cafe.spans[0]!)).toEqual({
      startChunk: 0,
      startOffset: 0,
      endChunk: 0,
      endOffset: 4,
    })
    expect(resolveMarkdownMatchRange(index, cafe.spans[1]!)).toEqual({
      startChunk: 3,
      startOffset: 16,
      endChunk: 3,
      endOffset: 20,
    })

    // Crosses chunk 0 -> chunk 1 -> chunk 2 inside the same block.
    const crossInline = findMarkdownMatches(index, 'cafe readme 配置')
    expect(crossInline.spans).toHaveLength(1)
    expect(resolveMarkdownMatchRange(index, crossInline.spans[0]!)).toEqual({
      startChunk: 0,
      startOffset: 0,
      endChunk: 2,
      endOffset: 3,
    })
  })

  it('does not match across block boundaries', () => {
    const index = buildMarkdownFindIndex([
      { text: 'Hello' },
      { text: 'World', blockBreakBefore: true },
    ])
    expect(findMarkdownMatches(index, 'loWo').spans).toHaveLength(0)
    expect(findMarkdownMatches(index, 'Hello').spans).toHaveLength(1)
    expect(findMarkdownMatches(index, 'World').spans).toHaveLength(1)
  })

  it('supports single-character queries and enforces the span cap', () => {
    const index = buildMarkdownFindIndex([{ text: 'aaaaaa' }])
    const capped = findMarkdownMatches(index, 'a', 3)
    expect(capped.capped).toBe(true)
    expect(capped.spans).toHaveLength(3)

    const exact = findMarkdownMatches(index, 'a', 6)
    expect(exact.capped).toBe(false)
    expect(exact.spans).toHaveLength(6)
  })

  it('returns empty results for empty queries or empty documents', () => {
    const empty = buildMarkdownFindIndex([])
    expect(findMarkdownMatches(empty, 'test')).toEqual({ spans: [], capped: false })
    const nonEmpty = buildMarkdownFindIndex([{ text: 'abc' }])
    expect(findMarkdownMatches(nonEmpty, '')).toEqual({ spans: [], capped: false })
  })
})

describe('stepping, clamping, and prefill helpers', () => {
  it('wraps around cleanly in both directions', () => {
    expect(stepMarkdownMatch(-1, 0, 1)).toBe(-1)
    expect(stepMarkdownMatch(-1, 3, 1)).toBe(0)
    expect(stepMarkdownMatch(-1, 3, -1)).toBe(2)
    expect(stepMarkdownMatch(0, 3, 1)).toBe(1)
    expect(stepMarkdownMatch(2, 3, 1)).toBe(0)
    expect(stepMarkdownMatch(0, 3, -1)).toBe(2)
    expect(stepMarkdownMatch(1, 3, -1)).toBe(0)
  })

  it('clamps active index safely after match count changes', () => {
    expect(clampMarkdownMatchIndex(2, 0)).toBe(-1)
    expect(clampMarkdownMatchIndex(-1, 4)).toBe(0)
    expect(clampMarkdownMatchIndex(5, 3)).toBe(2)
    expect(clampMarkdownMatchIndex(1, 3)).toBe(1)
  })

  it('prefills only trimmed single-line selections within length limit', () => {
    expect(extractSingleLinePrefill('  hello world  ')).toBe('hello world')
    expect(extractSingleLinePrefill('   ')).toBeNull()
    expect(extractSingleLinePrefill('line 1\nline 2')).toBeNull()
    expect(extractSingleLinePrefill('a'.repeat(FILE_FIND_PREFILL_MAX_CHARS))).toHaveLength(
      FILE_FIND_PREFILL_MAX_CHARS,
    )
    expect(extractSingleLinePrefill('a'.repeat(FILE_FIND_PREFILL_MAX_CHARS + 1))).toBeNull()
  })
})
