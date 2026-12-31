import { BoundedMap } from './bounded-map'

/**
 * Bounded LRU cache backed by `BoundedMap` that keeps currently displayed (retained) entries alive
 * so a mounted picture never flickers or enters a refetch loop while many others are looked at.
 */
export class DisplayAwareCache {
  private readonly lru: BoundedMap<string, string>
  private readonly pins = new Map<string, number>()
  private readonly pinnedOverflow = new Map<string, string>()

  constructor(private readonly limit: number) {
    this.lru = new BoundedMap<string, string>(limit)
  }

  touch(key: string): void {
    this.lru.get(key)
  }

  put(current: Record<string, string>, key: string, value: string): Record<string, string> {
    // Reconcile if state was cleared externally (e.g. between tests).
    if (Object.keys(current).length === 0 && (this.lru.size > 0 || this.pinnedOverflow.size > 0)) {
      this.lru.clear()
      this.pinnedOverflow.clear()
    }
    this.pinnedOverflow.delete(key)
    let evictedKey: string | undefined
    if (!this.lru.has(key) && this.lru.size >= this.limit) {
      for (const candidate of this.lru.keys()) {
        if (!this.pins.has(candidate)) {
          evictedKey = candidate
          break
        }
      }
      if (evictedKey !== undefined) {
        this.lru.delete(evictedKey)
      } else {
        // Every entry in LRU is currently displayed; park the oldest pinned one until unmounted.
        const oldest = this.lru.keys().next().value
        if (oldest !== undefined) {
          const held = this.lru.get(oldest)
          this.lru.delete(oldest)
          if (held !== undefined) this.pinnedOverflow.set(oldest, held)
        }
      }
    }
    this.lru.set(key, value)
    if (evictedKey === undefined) return { ...current, [key]: value }
    const next = { ...current }
    delete next[evictedKey]
    next[key] = value
    return next
  }

  deletePrefix(current: Record<string, string>, prefix: string): Record<string, string> {
    let changed = false
    for (const key of Array.from(this.lru.keys())) {
      if (key.startsWith(prefix)) {
        this.lru.delete(key)
        changed = true
      }
    }
    for (const key of Array.from(this.pinnedOverflow.keys())) {
      if (key.startsWith(prefix)) {
        this.pinnedOverflow.delete(key)
        changed = true
      }
    }
    for (const key of Object.keys(current)) {
      if (key.startsWith(prefix)) {
        changed = true
        break
      }
    }
    if (!changed) return current
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(current)) {
      if (!key.startsWith(prefix)) next[key] = value
    }
    return next
  }

  retain(keys: readonly string[], onEvict: (evicted: readonly string[]) => void): () => void {
    const unique = Array.from(new Set(keys.filter(Boolean)))
    for (const key of unique) {
      this.pins.set(key, (this.pins.get(key) ?? 0) + 1)
      this.lru.get(key)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const dropped: string[] = []
      for (const key of unique) {
        const remaining = (this.pins.get(key) ?? 0) - 1
        if (remaining > 0) {
          this.pins.set(key, remaining)
        } else {
          this.pins.delete(key)
          if (this.pinnedOverflow.delete(key) && !this.lru.has(key)) {
            dropped.push(key)
          }
        }
      }
      if (dropped.length > 0) onEvict(dropped)
    }
  }
}
