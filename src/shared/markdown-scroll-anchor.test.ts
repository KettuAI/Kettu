import { describe, expect, it } from 'vitest'
import {
  blockLineRanges,
  buildLineStarts,
  findPreviewAnchorLine,
  findPreviewScrollTopForLine,
  lineNumberAtOffset,
  type PreviewBlockMetric,
} from './markdown-scroll-anchor'

describe('markdown preview/edit bidirectional scroll anchor (#4758)', () => {
  it('computes 1-based line ranges accurately from character spans', () => {
    const text = '# Title\n\nParagraph line 1\nParagraph line 2\n\n```ts\nconst a = 1\n```\n'
    const starts = buildLineStarts(text)
    expect(lineNumberAtOffset(starts, 0)).toBe(1)
    expect(lineNumberAtOffset(starts, text.indexOf('Paragraph line 1'))).toBe(3)
    expect(lineNumberAtOffset(starts, text.indexOf('const a = 1'))).toBe(7)

    const spans: Array<readonly [number, number]> = [
      [0, text.indexOf('\n\n') + 1],
      [text.indexOf('Paragraph line 1'), text.indexOf('\n\n```') + 1],
      [text.indexOf('```ts'), text.length],
    ]
    expect(blockLineRanges(text, spans)).toEqual([
      [1, 1],
      [3, 4],
      [6, 8],
    ])
  })

  it('finds the anchored source line from preview scroll position and interpolates tall blocks', () => {
    const blocks: PreviewBlockMetric[] = [
      { startLine: 1, endLine: 1, top: 0, bottom: 40 },
      { startLine: 3, endLine: 13, top: 56, bottom: 256 },
      { startLine: 15, endLine: 20, top: 272, bottom: 372 },
    ]

    // At very top
    expect(findPreviewAnchorLine(blocks, 0, 20, 0)).toEqual({ line: 1, ratio: 0 })

    // Scrolled into top of block 2
    expect(findPreviewAnchorLine(blocks, 56, 20, 0.2)).toEqual({ line: 3, ratio: 0.2 })

    // Scrolled halfway through tall block 2 (lines 3..13 -> line 8)
    expect(findPreviewAnchorLine(blocks, 156, 20, 0.5)).toEqual({ line: 8, ratio: 0.5 })

    // Scrolled into inter-block gap between block 1 and block 2 -> anchors to block 2 start
    expect(findPreviewAnchorLine(blocks, 48, 20, 0.15)).toEqual({ line: 3, ratio: 0.15 })

    // Fallback by scroll ratio when no blocks exist
    expect(findPreviewAnchorLine([], 120, 41, 0.5)).toEqual({ line: 21, ratio: 0.5 })
  })

  it('maps editor top line back to preview scrollTop with block interpolation and ratio fallback', () => {
    const blocks: PreviewBlockMetric[] = [
      { startLine: 1, endLine: 1, top: 0, bottom: 40 },
      { startLine: 5, endLine: 15, top: 60, bottom: 260 },
      { startLine: 19, endLine: 24, top: 300, bottom: 420 },
    ]

    // Line 1 at top -> 0
    expect(findPreviewScrollTopForLine(blocks, { line: 1, ratio: 0 }, 500)).toBe(0)

    // Exact block start
    expect(findPreviewScrollTopForLine(blocks, { line: 5, ratio: 0.2 }, 500)).toBe(60)

    // Midway inside tall block (line 10 of 5..15 -> 60 + 0.5 * 200 = 160)
    expect(findPreviewScrollTopForLine(blocks, { line: 10, ratio: 0.4 }, 500)).toBe(160)

    // In blank-line gap between block 2 (endLine 15) and block 3 (startLine 19) -> line 17 is halfway (260..300 -> 280)
    expect(findPreviewScrollTopForLine(blocks, { line: 17, ratio: 0.6 }, 500)).toBe(280)

    // Clamped to maxScrollTop
    expect(findPreviewScrollTopForLine(blocks, { line: 24, ratio: 1 }, 350)).toBe(350)

    // Fallback to ratio when no blocks are mapped
    expect(findPreviewScrollTopForLine([], { line: 12, ratio: 0.4 }, 500)).toBe(200)
  })
})
