// Storage driver abstraction for Kettu's memory layers: `BuiltinMarkdownDriver` handles the
// default local Markdown directory layout, while `PluginMemoryDriver` delegates to a pluggable
// `memoryBackend` plugin via `PluginMemoryBackendDispatcher`.

import type { MemoryDraft, MemoryEntry, MemoryLayer, MemorySource } from '@shared/memory'
import type {
  PluginMemoryCapabilities,
  PluginMemorySessionContextResult,
  PluginMemoryStatusResult,
} from '@shared/plugin-memory'

/** Validated target scope passed to a `MemoryBackendDriver`. */
export interface MemoryDriverScope {
  layer: MemoryLayer
  /** Set when `layer === 'project'`; `key` is the portable cross-machine `projectKey`. */
  project?: { path: string; name: string; key: string }
  /** Set when `layer === 'bot'`. */
  bot?: { id: string; name: string }
}

/** Optional query and pagination parameters for `MemoryBackendDriver.list`. */
export interface MemoryListOptions {
  query?: string
  offset?: number
  limit?: number
}

/** Paged entries returned by a driver. */
export interface MemoryListPage {
  items: MemoryEntry[]
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
}

export type MemorySessionContext = PluginMemorySessionContextResult

/** Common storage interface implemented by `BuiltinMarkdownDriver` and `PluginMemoryDriver`. */
export interface MemoryBackendDriver {
  readonly id: string
  readonly isBuiltin: boolean
  readonly capabilities: Readonly<PluginMemoryCapabilities>
  list(scope: MemoryDriverScope, options?: MemoryListOptions): Promise<MemoryListPage>
  get(scope: MemoryDriverScope, id: string): Promise<MemoryEntry | null>
  create(scope: MemoryDriverScope, draft: MemoryDraft, source: MemorySource): Promise<MemoryEntry>
  update(
    scope: MemoryDriverScope,
    id: string,
    draft: MemoryDraft,
    source: MemorySource,
  ): Promise<MemoryEntry>
  delete(scope: MemoryDriverScope, id: string): Promise<boolean>
  getSessionContext(scope: MemoryDriverScope, maxBytes: number): Promise<MemorySessionContext>
  getStatus(): Promise<PluginMemoryStatusResult>
}

/** Lowercases text without diacritics so keyword queries match regardless of case or accents. */
export function foldMemoryQuery(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

/** Splits a query into folded whitespace-separated words; returns null when empty. */
export function splitMemoryQueryWords(query: string | undefined): string[] | null {
  if (!query) return null
  const words = foldMemoryQuery(query)
    .split(/\s+/)
    .filter((word) => word !== '')
  return words.length === 0 ? null : words
}

/** Whether `entry` contains every folded query word in its id, title, description, or body. */
export function matchesMemoryWords(entry: MemoryEntry, words: readonly string[]): boolean {
  const haystack = foldMemoryQuery(
    [entry.id, entry.title, entry.description, entry.body].join('\n'),
  )
  return words.every((word) => haystack.includes(word))
}
