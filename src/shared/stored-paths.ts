// Replaces the paths in stored JSON, in its values and its keys, for a project that gets another
// folder: the host's files and what a client keeps on its own device follow the same rule.

/** What people and agents wrote: it stays as it was said, even when it is just a path. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
  'text',
  'title',
  'customTitle',
  'prompt',
  'message',
  'body',
  'summary',
  'description',
  'error',
  'command',
  'name',
  'note',
  'brief',
  'before',
  'markdown',
])

export interface StoredPathMap {
  /** The new text of a value or a key, or null when it is no path that changes. */
  value(text: string): string | null
  key(key: string): string | null
  /** Whether an object is left as it is, as one that holds another computer's paths. */
  skip(value: Record<string, unknown>): boolean
}

/** `value` with its paths replaced; the same object when nothing in it changes. */
export function mapStoredPaths<T>(value: T, map: StoredPathMap): T {
  return walk(value, map) as T
}

function walk(value: unknown, map: StoredPathMap): unknown {
  if (typeof value === 'string') return map.value(value) ?? value
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const moved = walk(item, map)
      if (moved !== item) changed = true
      return moved
    })
    return changed ? next : value
  }
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  if (map.skip(record)) return value
  let changed = false
  const entries: { key: string; moved: boolean; item: unknown }[] = []
  const movedKeys = new Set<string>()
  for (const [key, item] of Object.entries(record)) {
    const nextKey = map.key(key)
    const kept = key === 'remoteStartedBy' || (typeof item === 'string' && TEXT_KEYS.has(key))
    const nextItem = kept ? item : walk(item, map)
    if (nextKey !== null) movedKeys.add(nextKey)
    if ((nextKey !== null && nextKey !== key) || nextItem !== item) changed = true
    entries.push({ key: nextKey ?? key, moved: nextKey !== null, item: nextItem })
  }
  if (!changed) return value
  const out: Record<string, unknown> = {}
  const taken = new Set<string>()
  for (const { key, moved, item } of entries) {
    // The project that moves brings its own settings over leftovers of a project long removed.
    if ((!moved && movedKeys.has(key)) || taken.has(key)) continue
    taken.add(key)
    Object.defineProperty(out, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return out
}
