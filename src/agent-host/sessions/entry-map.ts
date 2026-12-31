/**
 * Manager-wide map scoped by `(sessionId, entryId)` so per-session entry ids (e.g. `e:1`)
 * from different sessions can never overwrite or settle each other.
 */
export class SessionEntryMap<V> {
  private readonly bySession = new Map<string, Map<string, V>>()

  get size(): number {
    let total = 0
    for (const entries of this.bySession.values()) total += entries.size
    return total
  }

  has(sessionId: string, entryId: string): boolean {
    return this.bySession.get(sessionId)?.has(entryId) ?? false
  }

  hasAny(sessionId: string): boolean {
    return this.bySession.has(sessionId)
  }

  get(sessionId: string, entryId: string): V | undefined {
    return this.bySession.get(sessionId)?.get(entryId)
  }

  set(sessionId: string, entryId: string, value: V): void {
    let entries = this.bySession.get(sessionId)
    if (!entries) {
      entries = new Map()
      this.bySession.set(sessionId, entries)
    }
    entries.set(entryId, value)
  }

  delete(sessionId: string, entryId: string): boolean {
    const entries = this.bySession.get(sessionId)
    if (!entries) return false
    const deleted = entries.delete(entryId)
    if (entries.size === 0) this.bySession.delete(sessionId)
    return deleted
  }

  take(sessionId: string, entryId: string): V | undefined {
    const entries = this.bySession.get(sessionId)
    if (!entries || !entries.has(entryId)) return undefined
    const value = entries.get(entryId)
    entries.delete(entryId)
    if (entries.size === 0) this.bySession.delete(sessionId)
    return value
  }

  takeSession(sessionId: string): [string, V][] {
    const entries = this.bySession.get(sessionId)
    if (!entries) return []
    this.bySession.delete(sessionId)
    return [...entries]
  }

  takeAll(): V[] {
    const all: V[] = []
    for (const entries of this.bySession.values()) {
      for (const value of entries.values()) all.push(value)
    }
    this.bySession.clear()
    return all
  }

  clear(): void {
    this.bySession.clear()
  }
}
