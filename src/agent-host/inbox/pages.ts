// Reads the inbox a page at a time. A page starts after the last item of the one before it, by
// keys an item keeps while it stays open or finished, so items that come or go between two pages
// shift nothing; whatever moves is announced by its own `agentInbox.changed`.

import { AGENT_INBOX_LIMITS, type AgentInboxItem, type AgentInboxStatus } from '@shared/agent-inbox'
import { invalidParams } from '../errors'

interface PageKey {
  status: AgentInboxStatus
  at: number
  id: string
}

export interface AgentInboxPage {
  items: AgentInboxItem[]
  /** Reads the next page; absent on the last. */
  nextCursor?: string
}

function keyOf(item: AgentInboxItem): PageKey {
  return {
    status: item.status,
    at: item.status === 'open' ? item.createdAt : (item.done?.at ?? item.updatedAt),
    id: item.id,
  }
}

/** Open items first, then finished ones, the newest first in both. */
function compareKeys(a: PageKey, b: PageKey): number {
  if (a.status !== b.status) return a.status === 'open' ? -1 : 1
  if (a.at !== b.at) return b.at - a.at
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
}

function parseCursor(cursor: string): PageKey {
  const match = /^(open|done):(-?\d+(?:\.\d+)?):(.+)$/s.exec(cursor)
  if (!match) throw invalidParams('cursor is not one agentInbox.list returned')
  return { status: match[1] as AgentInboxStatus, at: Number(match[2]), id: match[3]! }
}

/** The first of `items` whose JSON fits in `maxBytes` together, at least one. */
export function fitItems(items: readonly AgentInboxItem[], maxBytes: number): AgentInboxItem[] {
  let bytes = 0
  for (let i = 0; i < items.length; i++) {
    bytes += Buffer.byteLength(JSON.stringify(items[i])) + 1
    if (bytes > maxBytes && i > 0) return items.slice(0, i)
  }
  return [...items]
}

/** The page of at most `size` items after `cursor`, or the first. */
export function pageOfItems(
  items: readonly AgentInboxItem[],
  size: number,
  cursor?: string,
): AgentInboxPage {
  if (!Number.isSafeInteger(size) || size < 1) {
    throw invalidParams('page must be a positive integer')
  }
  const after = cursor === undefined ? null : parseCursor(cursor)
  const rest = items
    .map((item) => ({ item, key: keyOf(item) }))
    .filter(({ key }) => after === null || compareKeys(key, after) > 0)
    .sort((a, b) => compareKeys(a.key, b.key))
  const page = fitItems(
    rest.slice(0, size).map(({ item }) => item),
    AGENT_INBOX_LIMITS.maxPageBytes,
  )
  if (page.length === rest.length) return { items: page }
  const { status, at, id } = keyOf(page.at(-1)!)
  return { items: page, nextCursor: `${status}:${at}:${id}` }
}
