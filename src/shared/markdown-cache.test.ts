import { describe, expect, it, vi } from 'vitest'
import {
  BoundedTextLruCache,
  MARKDOWN_CACHE_MAX_ENTRY_CHARS,
  MARKDOWN_CHUNKS_CACHE_CHARS,
  MARKDOWN_CHUNKS_CACHE_ENTRIES,
} from './markdown-cache'

describe('BoundedTextLruCache', () => {
  it('returns cached values on hit and refreshes LRU recency', () => {
    const cache = new BoundedTextLruCache<string>({ maxEntries: 2, maxChars: 1000 })
    const compute = vi.fn((key: string) => `out:${key}`)

    expect(cache.getOrCompute('a', compute)).toBe('out:a')
    expect(cache.getOrCompute('b', compute)).toBe('out:b')
    // Touch 'a' so 'b' becomes least recently used.
    expect(cache.getOrCompute('a', compute)).toBe('out:a')
    expect(compute).toHaveBeenCalledTimes(2)

    // Inserting 'c' evicts 'b', keeping 'a' and 'c'.
    expect(cache.getOrCompute('c', compute)).toBe('out:c')
    expect(cache.has('a')).toBe(true)
    expect(cache.has('b')).toBe(false)
    expect(cache.has('c')).toBe(true)
    expect(cache.size).toBe(2)
  })

  it('enforces the total character budget by evicting oldest entries', () => {
    const cache = new BoundedTextLruCache<number>({
      maxEntries: 10,
      maxChars: 25,
      maxEntryChars: 20,
    })

    cache.set('1234567890', 1) // 10 chars
    cache.set('abcdefghij', 2) // 20 chars total
    expect(cache.size).toBe(2)
    expect(cache.totalChars).toBe(20)

    // Adding 10 more chars exceeds 25 -> evicts the oldest 10-char entry.
    cache.set('klmnopqrst', 3)
    expect(cache.has('1234567890')).toBe(false)
    expect(cache.has('abcdefghij')).toBe(true)
    expect(cache.has('klmnopqrst')).toBe(true)
    expect(cache.totalChars).toBe(20)
  })

  it('skips oversized entries without evicting warm entries', () => {
    const cache = new BoundedTextLruCache<string>({
      maxEntries: 5,
      maxChars: 100,
      maxEntryChars: 30,
    })

    cache.set('warm', 'ok')
    const compute = vi.fn((key: string) => key.toUpperCase())
    const giant = 'x'.repeat(31)
    expect(cache.getOrCompute(giant, compute)).toBe(giant.toUpperCase())
    expect(cache.has(giant)).toBe(false)
    expect(cache.has('warm')).toBe(true)
    expect(cache.size).toBe(1)
  })

  it('tracks char totals accurately across overwrites and clear', () => {
    const cache = new BoundedTextLruCache<string>({ maxEntries: 5, maxChars: 100 })
    cache.set('key', 'v1', 10)
    expect(cache.totalChars).toBe(10)
    cache.set('key', 'v2', 15)
    expect(cache.totalChars).toBe(15)
    expect(cache.get('key')).toBe('v2')
    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.totalChars).toBe(0)
  })

  it('caches 200k-char replies under the default cap while still rejecting giant blobs', () => {
    const cache = new BoundedTextLruCache<number>({
      maxEntries: MARKDOWN_CHUNKS_CACHE_ENTRIES,
      maxChars: MARKDOWN_CHUNKS_CACHE_CHARS,
    })
    const longReply = 'a'.repeat(200_000)
    cache.set(longReply, 1)
    expect(cache.has(longReply)).toBe(true)

    const giantBlob = 'b'.repeat(MARKDOWN_CACHE_MAX_ENTRY_CHARS + 1)
    cache.set(giantBlob, 2)
    expect(cache.has(giantBlob)).toBe(false)
    expect(cache.has(longReply)).toBe(true)
  })
})
