// Bounded, deduplicated pagination for MCP tool and server lists. A broken or hostile server can
// repeat cursors, emit empty pages with a `nextCursor`, or emit endless unique cursors; this stops
// as soon as pagination fails to make progress or hits a cap, keeps everything already read, and
// logs only the server name (never URLs, arguments, secrets, or raw cursor tokens).

import type { LogFn } from '../storage'

/** Maximum pages read from one paginated MCP list before stopping with what was collected. */
export const MAX_MCP_LIST_PAGES = 100
/** Maximum unique items kept from one paginated MCP list. */
export const MAX_MCP_LIST_ITEMS = 2_000

export interface PaginatedPage<T> {
  items: readonly T[]
  nextCursor?: string | null
  /**
   * Optional keys of all items the upstream server returned on this page before local filtering
   * (for example `toolsOff` or held tools in `McpRouter`). When present, page progress is checked
   * against these keys so local filtering never stops pagination early on a healthy server.
   */
  progressKeys?: readonly string[]
}

export interface PaginateOptions<T> {
  /** Safe display name of the MCP server for logs (never a URL, command argument, or secret). */
  serverName?: string
  /** Safe label for a non-server source (such as `Codex`) when `serverName` is omitted. */
  source?: string
  /** Plural noun used in warning logs; defaults to `'tools'`. */
  itemLabel?: string
  log?: LogFn
  maxPages?: number
  maxItems?: number
  /** Unique key per item (typically its name), or `null` when the item has no usable key. */
  keyOf(item: T): string | null
  fetchPage(cursor: string | undefined): Promise<PaginatedPage<T>>
}

function safeName(name: string): string {
  const cleaned = name.replace(/[\r\n\p{Cc}]+/gu, ' ').trim()
  return cleaned || '(unnamed)'
}

export async function collectPaginatedItems<T>(options: PaginateOptions<T>): Promise<T[]> {
  const maxPages = Math.max(1, options.maxPages ?? MAX_MCP_LIST_PAGES)
  const maxItems = Math.max(1, options.maxItems ?? MAX_MCP_LIST_ITEMS)
  const itemLabel = options.itemLabel ?? 'tools'
  const target =
    options.source !== undefined
      ? safeName(options.source)
      : `MCP server ${safeName(options.serverName ?? '')}`
  const items: T[] = []
  const seenKeys = new Set<string>()
  const seenProgress = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let pages = 0

  const warn = (reason: string): void => {
    options.log?.('warn', `Stopped listing ${itemLabel} for ${target}: ${reason}`)
  }

  while (true) {
    pages++
    const page = await options.fetchPage(cursor)
    let added = false
    let truncated = false

    for (const item of page.items) {
      const key = options.keyOf(item)
      if (key !== null) {
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        added = true
      }
      if (items.length >= maxItems) {
        truncated = true
        break
      }
      items.push(item)
    }

    let hadProgress = added
    if (page.progressKeys !== undefined) {
      hadProgress = false
      for (const key of page.progressKeys) {
        if (!seenProgress.has(key)) {
          seenProgress.add(key)
          hadProgress = true
        }
      }
    }

    const next =
      typeof page.nextCursor === 'string' && page.nextCursor.length > 0
        ? page.nextCursor
        : undefined

    if (truncated || (items.length >= maxItems && next !== undefined)) {
      warn(`reached ${itemLabel} limit (${maxItems})`)
      break
    }
    if (next === undefined) break
    if (seenCursors.has(next)) {
      warn('pagination repeated a cursor')
      break
    }
    if (!hadProgress) {
      warn(`page returned no new ${itemLabel}`)
      break
    }
    if (pages >= maxPages) {
      warn(`reached page limit (${maxPages})`)
      break
    }
    seenCursors.add(next)
    cursor = next
  }

  return items
}
