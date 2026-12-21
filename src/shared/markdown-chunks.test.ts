import { describe, expect, it } from 'vitest'
import {
  MARKDOWN_CHUNK_CONTAIN_ATTR,
  MARKDOWN_CHUNK_LAST_ATTR,
  MARKDOWN_DISPLAY_MATH_ATTR,
  resolveMarkdownContainCutoff,
  syncMarkdownChunkAttributes,
  type MarkdownChunkElement,
} from './markdown-chunks'

class FakeChunkElement implements MarkdownChunkElement {
  readonly attrs = new Map<string, string>()
  writes = 0

  constructor(initial: readonly string[] = []) {
    for (const name of initial) this.attrs.set(name, '')
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    this.writes++
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    this.writes++
  }
}

describe('syncMarkdownChunkAttributes', () => {
  it('handles an empty list without throwing', () => {
    expect(() => syncMarkdownChunkAttributes([], 0)).not.toThrow()
  })

  it('marks a single chunk with data-chunk-last and leaves containment off', () => {
    const chunk = new FakeChunkElement()
    syncMarkdownChunkAttributes([chunk], 0)

    expect(chunk.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)).toBe(true)
    expect(chunk.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)).toBe(false)
  })

  it('moves data-chunk-last to the new tail and applies containment below cutoff while streaming', () => {
    const chunks = [
      new FakeChunkElement(),
      new FakeChunkElement(),
      new FakeChunkElement([MARKDOWN_DISPLAY_MATH_ATTR]),
      new FakeChunkElement(),
    ]

    // First 2 chunks: below containment threshold (cutoff = 0).
    syncMarkdownChunkAttributes(chunks.slice(0, 2), 0)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)).toBe(false)
    expect(chunks[1]!.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)).toBe(true)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)).toBe(false)

    // Append chunk 3 (with display math) and chunk 4 (cutoff = 2, then cutoff = 3).
    syncMarkdownChunkAttributes(chunks, 3)
    expect(chunks.map((c) => c.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR))).toEqual([
      false,
      false,
      false,
      true,
    ])
    // Display-math chunk (index 2) stays uncontained to preserve CSS equation counters.
    expect(chunks.map((c) => c.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR))).toEqual([
      true,
      true,
      false,
      false,
    ])

    // Re-syncing identical state performs zero redundant DOM attribute writes.
    const writesBefore = chunks.map((c) => c.writes)
    syncMarkdownChunkAttributes(chunks, 3)
    expect(chunks.map((c) => c.writes)).toEqual(writesBefore)
  })

  it('restores data-chunk-last and clears containment when chunks shrink or reset', () => {
    const chunks = [new FakeChunkElement(), new FakeChunkElement(), new FakeChunkElement()]
    syncMarkdownChunkAttributes(chunks, 2)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)).toBe(true)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)).toBe(false)

    // Shrink back to a single chunk (cutoff = 0).
    syncMarkdownChunkAttributes(chunks.slice(0, 1), 0)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)).toBe(false)
    expect(chunks[0]!.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)).toBe(true)
  })
})

describe('resolveMarkdownContainCutoff', () => {
  it('keeps streaming tails uncontained until at least four chunks exist', () => {
    expect(resolveMarkdownContainCutoff(0, true)).toBe(0)
    expect(resolveMarkdownContainCutoff(1, true)).toBe(0)
    expect(resolveMarkdownContainCutoff(3, true)).toBe(0)
    expect(resolveMarkdownContainCutoff(4, true)).toBe(2)
    expect(resolveMarkdownContainCutoff(7, true)).toBe(5)
  })

  it('contains all chunks of settled multi-chunk markdown', () => {
    expect(resolveMarkdownContainCutoff(0, false)).toBe(0)
    expect(resolveMarkdownContainCutoff(1, false)).toBe(0)
    expect(resolveMarkdownContainCutoff(2, false)).toBe(2)
    expect(resolveMarkdownContainCutoff(12, false)).toBe(12)
  })
})
