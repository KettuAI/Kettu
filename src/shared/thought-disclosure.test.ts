import { describe, expect, it } from 'vitest'
import {
  INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS,
  LARGE_DISCLOSURE_DEFAULT_PX,
  LARGE_DISCLOSURE_MAX_PX,
  LARGE_DISCLOSURE_MIN_PX,
  PROGRESSIVE_MARKDOWN_CHUNK_STEP,
  SETTLED_CHUNK_MAX_LINES,
  THOUGHT_PREVIEW_MAX_CHARS,
  THOUGHT_PREVIEW_MAX_LINES,
  nextProgressiveChunkCount,
  resolveLargeDisclosureThreshold,
  shouldUseInstantDisclosure,
  sliceClampedThoughtPreview,
  splitLongSettledChunk,
} from './thought-disclosure'

describe('sliceClampedThoughtPreview', () => {
  it('returns short thinking blocks unchanged without truncating', () => {
    expect(sliceClampedThoughtPreview('')).toEqual({ markdown: '', truncated: false })

    const short = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join('\n')
    expect(sliceClampedThoughtPreview(short)).toEqual({ markdown: short, truncated: false })
  })

  it('truncates long multi-line thinking blocks at the line limit', () => {
    const long = Array.from({ length: 120 }, (_, i) => `Step ${i + 1}: inspect state`).join('\n')
    const result = sliceClampedThoughtPreview(long)
    expect(result.truncated).toBe(true)
    expect(result.markdown.split('\n')).toHaveLength(THOUGHT_PREVIEW_MAX_LINES)
    expect(result.markdown.startsWith('Step 1: inspect state')).toBe(true)
    expect(result.markdown.endsWith(`Step ${THOUGHT_PREVIEW_MAX_LINES}: inspect state`)).toBe(true)
  })

  it('truncates long dense lines at the character cap without splitting UTF-16 surrogates', () => {
    const emoji = '\u{1F680}'
    const prefix = 'a'.repeat(199)
    const longSingleLine = `${prefix}${emoji}${'b'.repeat(200)}`
    const result = sliceClampedThoughtPreview(longSingleLine, { maxLines: 10, maxChars: 200 })
    expect(result.truncated).toBe(true)
    expect(result.markdown.endsWith(emoji)).toBe(true)
    expect(result.markdown.length).toBe(201)
  })

  it('closes an open fenced code block when the preview cut lands inside it', () => {
    const lines = [
      'Checking implementation:',
      '```ts',
      ...Array.from({ length: 60 }, (_, i) => `const value${i} = ${i}`),
      '```',
      'Done.',
    ]
    const result = sliceClampedThoughtPreview(lines.join('\n'), { maxLines: 10, maxChars: 2_000 })
    expect(result.truncated).toBe(true)
    expect(result.markdown.endsWith('\n```')).toBe(true)

    const tildeLines = ['~~~~python', ...Array.from({ length: 40 }, (_, i) => `x = ${i}`), '~~~~']
    const tildeResult = sliceClampedThoughtPreview(tildeLines.join('\n'), {
      maxLines: 8,
      maxChars: 2_000,
    })
    expect(tildeResult.truncated).toBe(true)
    expect(tildeResult.markdown.endsWith('\n~~~~')).toBe(true)
  })

  it('closes an open display-math fence when cut mid-formula', () => {
    const lines = ['Formula:', '$$', ...Array.from({ length: 40 }, (_, i) => `a_${i} = ${i}`), '$$']
    const result = sliceClampedThoughtPreview(lines.join('\n'), { maxLines: 10, maxChars: 2_000 })
    expect(result.truncated).toBe(true)
    expect(result.markdown.endsWith('\n$$')).toBe(true)
  })

  it('preserves full markdown when link or footnote definitions appear after the cut point', () => {
    const withRef = [
      'See [spec][ref-1] for details.',
      ...Array.from({ length: 50 }, (_, i) => `Detail line ${i}`),
      '[ref-1]: https://example.com/spec',
    ].join('\n')
    expect(sliceClampedThoughtPreview(withRef)).toEqual({ markdown: withRef, truncated: false })

    const withFootnote = [
      'Note[^1] below.',
      ...Array.from({ length: 50 }, (_, i) => `Detail line ${i}`),
      '[^1]: Footnote body.',
    ].join('\n')
    expect(sliceClampedThoughtPreview(withFootnote)).toEqual({
      markdown: withFootnote,
      truncated: false,
    })
  })

  it('ignores reference-like syntax inside fenced code blocks after the cut point', () => {
    const withFencedDef = [
      ...Array.from({ length: 40 }, (_, i) => `Reasoning line ${i}`),
      '```md',
      '[not-a-ref]: https://example.com',
      '[^1]: not a footnote',
      '```',
    ].join('\n')
    const result = sliceClampedThoughtPreview(withFencedDef)
    expect(result.truncated).toBe(true)
    expect(result.markdown.length).toBeLessThanOrEqual(THOUGHT_PREVIEW_MAX_CHARS)
  })
})

describe('large disclosure thresholds and progressive chunk stepping', () => {
  it('scales large-disclosure threshold across viewport heights with floor and cap', () => {
    expect(resolveLargeDisclosureThreshold()).toBe(LARGE_DISCLOSURE_DEFAULT_PX)
    expect(resolveLargeDisclosureThreshold(0)).toBe(LARGE_DISCLOSURE_DEFAULT_PX)
    expect(resolveLargeDisclosureThreshold(Number.NaN)).toBe(LARGE_DISCLOSURE_DEFAULT_PX)
    expect(resolveLargeDisclosureThreshold(400)).toBe(LARGE_DISCLOSURE_MIN_PX)
    expect(resolveLargeDisclosureThreshold(900)).toBe(765)
    expect(resolveLargeDisclosureThreshold(1600)).toBe(LARGE_DISCLOSURE_MAX_PX)
  })

  it('applies hysteresis around the large-disclosure boundary', () => {
    expect(shouldUseInstantDisclosure({ contentHeight: 0, viewportHeight: 900 })).toBe(false)
    expect(shouldUseInstantDisclosure({ contentHeight: 228, viewportHeight: 900 })).toBe(false)
    expect(shouldUseInstantDisclosure({ contentHeight: 764, viewportHeight: 900 })).toBe(false)
    expect(shouldUseInstantDisclosure({ contentHeight: 765, viewportHeight: 900 })).toBe(true)
    expect(
      shouldUseInstantDisclosure({
        contentHeight: 710,
        viewportHeight: 900,
        previouslyLarge: true,
      }),
    ).toBe(true)
    expect(
      shouldUseInstantDisclosure({
        contentHeight: 650,
        viewportHeight: 900,
        previouslyLarge: true,
      }),
    ).toBe(false)
  })

  it('advances progressive chunk mounting monotonically up to total', () => {
    expect(INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS).toBe(1)
    expect(PROGRESSIVE_MARKDOWN_CHUNK_STEP).toBe(2)
    expect(nextProgressiveChunkCount(1, 10)).toBe(3)
    expect(nextProgressiveChunkCount(3, 10)).toBe(5)
    expect(nextProgressiveChunkCount(9, 10)).toBe(10)
    expect(nextProgressiveChunkCount(10, 10)).toBe(10)
    expect(nextProgressiveChunkCount(1, 0)).toBe(0)
  })
})

describe('splitLongSettledChunk', () => {
  it('keeps short chunks unsplit', () => {
    const short = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join('\n')
    expect(splitLongSettledChunk(short)).toEqual([{ text: short, continued: false }])
  })

  it('splits long single-newline paragraphs with continued markers when hardBreaks is enabled', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `Step ${i + 1}: check \`ToolCallCard\``)
    const input = lines.join('\n')
    const slices = splitLongSettledChunk(input, {
      maxLines: SETTLED_CHUNK_MAX_LINES,
      hardBreaks: true,
    })
    expect(slices.length).toBeGreaterThan(2)
    expect(slices.slice(0, -1).every((s) => s.continued)).toBe(true)
    expect(slices.at(-1)?.continued).toBe(false)
    expect(slices.map((s) => s.text).join('\n')).toBe(input)
  })

  it('splits long top-level unordered lists seamlessly without splitting ordered lists', () => {
    const ul = Array.from({ length: 100 }, (_, i) => `- Bullet item ${i + 1}`).join('\n')
    const ulSlices = splitLongSettledChunk(ul, { maxLines: 30 })
    expect(ulSlices.length).toBeGreaterThan(2)
    expect(ulSlices.slice(0, -1).every((s) => s.continued)).toBe(true)
    expect(ulSlices.map((s) => s.text).join('\n')).toBe(ul)

    const ol = Array.from({ length: 100 }, (_, i) => `${i + 1}. Ordered item ${i + 1}`).join('\n')
    expect(splitLongSettledChunk(ol, { maxLines: 30 })).toEqual([{ text: ol, continued: false }])
  })

  it('never splits inside fenced code blocks, unclosed inline code spans, or reference definitions', () => {
    const fenced = [
      '```ts',
      ...Array.from({ length: 80 }, (_, i) => `const x${i} = ${i}`),
      '```',
    ].join('\n')
    expect(splitLongSettledChunk(fenced, { maxLines: 20 })).toEqual([
      { text: fenced, continued: false },
    ])

    const withRef = [
      ...Array.from({ length: 80 }, (_, i) => `Line ${i} [ref][r1]`),
      '[r1]: https://example.com',
    ].join('\n')
    expect(splitLongSettledChunk(withRef, { maxLines: 20 })).toEqual([
      { text: withRef, continued: false },
    ])
  })
})
