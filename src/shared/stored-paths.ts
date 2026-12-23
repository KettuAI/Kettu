// Replaces the paths in stored JSON, in its values and its keys, for a project that gets another
// folder: the host's files and what a client keeps on its own device follow the same rule.

/** What people and agents wrote: it stays as it was said, even when it begins with a path. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
  'answer',
  'before',
  'body',
  'botContext',
  'brief',
  'caption',
  'command',
  'comment',
  'comments',
  'content',
  'description',
  'detail',
  'details',
  'draft',
  'error',
  'goal',
  'hint',
  'howToAsk',
  'html',
  'instruction',
  'instructions',
  'label',
  'markdown',
  'message',
  'name',
  'note',
  'notes',
  'outcome',
  'output',
  'prompt',
  'question',
  'quote',
  'reason',
  'result',
  'stderr',
  'stdout',
  'summary',
  'systemPromptAppend',
  'text',
  'thought',
  'title',
  'yaml',
])

/** Names made of those, such as `generatedTitle`, `roleMarkdown` and `logExcerpt`. */
const TEXT_ENDINGS =
  /(?:Answer|Body|Comment|Description|Detail|Excerpt|Instructions?|Label|Markdown|Message|Name|Notes?|Output|Preview|Prompt|Question|Reason|Summary|Text|Title)$/

const isTextKey = (key: string): boolean => TEXT_KEYS.has(key) || TEXT_ENDINGS.test(key)

const isWritten = (item: unknown): boolean =>
  typeof item === 'string' ||
  (Array.isArray(item) && item.length > 0 && item.every((part) => typeof part === 'string'))

/** No path Kettu stores has a line break in it; an answer or a prompt often does. */
const LINE_BREAK = /[\r\n]/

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
  if (typeof value === 'string') return LINE_BREAK.test(value) ? value : (map.value(value) ?? value)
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
    const nextKey = LINE_BREAK.test(key) ? null : map.key(key)
    const kept = key === 'remoteStartedBy' || (isTextKey(key) && isWritten(item))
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
