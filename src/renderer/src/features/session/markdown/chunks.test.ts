import { describe, expect, it } from 'vitest'
import { CHUNK_SIZE, splitIntoChunks } from './chunks'

function makeParagraphs(count: number, bodyLength = 220): string {
  return Array.from(
    { length: count },
    (_, i) => `Paragraph ${i + 1}: ${'a'.repeat(bodyLength)}`,
  ).join('\n\n')
}

describe('splitIntoChunks', () => {
  it('uses a 3,000 character chunk size threshold', () => {
    expect(CHUNK_SIZE).toBe(3_000)
  })

  it('keeps messages up to CHUNK_SIZE in a single chunk', () => {
    const text = makeParagraphs(10, 200)
    expect(text.length).toBeLessThanOrEqual(CHUNK_SIZE)

    const result = splitIntoChunks(text)
    expect(result.chunks).toEqual([text])
    expect(result.retryAt).toBe(CHUNK_SIZE + 1)
  })

  it('splits messages past 3,000 characters on block boundaries and keeps a live tail', () => {
    const text = makeParagraphs(24, 220)
    expect(text.length).toBeGreaterThan(CHUNK_SIZE)

    const result = splitIntoChunks(text)
    expect(result.chunks.length).toBeGreaterThan(1)
    expect(result.chunks.join('')).toBe(text)
    expect(result.chunks[0]!.length).toBeGreaterThanOrEqual(CHUNK_SIZE)
  })

  it('reuses settled chunks incrementally as streamed text grows', () => {
    const initial = makeParagraphs(20, 220)
    const first = splitIntoChunks(initial)
    expect(first.chunks.length).toBeGreaterThan(1)

    const grown = `${initial}\n\nMore streamed prose.`
    const second = splitIntoChunks(grown, first)
    expect(second.chunks[0]).toBe(first.chunks[0])
    expect(second.chunks.join('')).toBe(grown)
  })

  it('falls back to a single chunk when footnotes or link definitions are present', () => {
    const base = makeParagraphs(20, 220)
    const withFootnote = `${base}\n\nNote[^1].\n\n[^1]: Footnote body.`
    expect(splitIntoChunks(withFootnote).chunks).toEqual([withFootnote])

    const withLinkDef = `${base}\n\n[ref]: https://example.com`
    expect(splitIntoChunks(withLinkDef).chunks).toEqual([withLinkDef])
  })
})
