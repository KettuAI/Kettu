// Bounded LRU cache for settled Markdown preprocessing, chunking, and block parsing.

export interface BoundedTextLruOptions {
  /** Maximum number of cached entries before evicting the least recently used entry. */
  maxEntries: number
  /** Maximum sum of tracked character weights across all cached entries. */
  maxChars: number
  /** Entries heavier than this are skipped so one giant blob never clears the whole cache. */
  maxEntryChars?: number
}

export const MARKDOWN_PREPROCESS_CACHE_ENTRIES = 300
export const MARKDOWN_PREPROCESS_CACHE_CHARS = 2_000_000
export const MARKDOWN_CHUNKS_CACHE_ENTRIES = 300
export const MARKDOWN_CHUNKS_CACHE_CHARS = 2_000_000
export const MARKDOWN_SLICES_CACHE_ENTRIES = 300
export const MARKDOWN_SLICES_CACHE_CHARS = 2_000_000
export const MARKDOWN_BLOCKS_CACHE_ENTRIES = 400
export const MARKDOWN_BLOCKS_CACHE_CHARS = 2_000_000
export const MARKDOWN_CACHE_MAX_ENTRY_CHARS = 128_000

interface CacheEntry<V> {
  value: V
  chars: number
}

/**
 * O(1) bounded LRU cache keyed by exact text strings, constrained by both entry count and
 * total character budget. Intended strictly for settled (non-streaming) Markdown artifacts.
 */
export class BoundedTextLruCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>()
  private readonly maxEntries: number
  private readonly maxChars: number
  private readonly maxEntryChars: number
  private chars = 0

  constructor(options: BoundedTextLruOptions) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries))
    this.maxChars = Math.max(1, Math.floor(options.maxChars))
    this.maxEntryChars = Math.max(
      1,
      Math.floor(options.maxEntryChars ?? Math.min(MARKDOWN_CACHE_MAX_ENTRY_CHARS, this.maxChars)),
    )
  }

  get size(): number {
    return this.entries.size
  }

  get totalChars(): number {
    return this.chars
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: V, weight = key.length): void {
    const chars = Math.max(1, Math.floor(weight))
    if (chars > this.maxEntryChars || chars > this.maxChars) return
    const existing = this.entries.get(key)
    if (existing) {
      this.chars -= existing.chars
      this.entries.delete(key)
    }
    this.entries.set(key, { value, chars })
    this.chars += chars
    this.evict()
  }

  getOrCompute(key: string, compute: (key: string) => V, weight = key.length): V {
    const cached = this.get(key)
    if (cached !== undefined) return cached
    const value = compute(key)
    this.set(key, value, weight)
    return value
  }

  clear(): void {
    this.entries.clear()
    this.chars = 0
  }

  private evict(): void {
    while (
      this.entries.size > 0 &&
      (this.entries.size > this.maxEntries || this.chars > this.maxChars)
    ) {
      const oldest = this.entries.entries().next().value
      if (!oldest) break
      const [key, entry] = oldest
      this.entries.delete(key)
      this.chars -= entry.chars
    }
  }
}
