import { create } from 'zustand'
import type {
  MemoryEntry,
  MemoryLayerBackendStatus,
  MemoryListResult,
  MemoryProvidersConfig,
  MemoryScope,
  PluginMemoryBackendInfo,
} from '@shared/memory'
import { host, hostAt } from '@renderer/lib/host'
import { EXTERNAL_MEMORY_PAGE_SIZE } from '@renderer/features/settings/memory-data'
import {
  resolveLayerStatus,
  resolveProvidersConfig,
} from '@renderer/features/settings/memory-providers'

export interface BotMemoryPageMeta {
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
}

export interface BotMemoryHostOverview {
  providers: MemoryProvidersConfig
  botLayer: MemoryLayerBackendStatus
  backends: PluginMemoryBackendInfo[]
}

/** Per-Bot memory cache + host-scoped bot layer backend metadata to avoid flashes across tab switches. */
export const useBotMemoryStore = create<{
  entries: Record<string, MemoryEntry[]>
  meta: Record<string, BotMemoryPageMeta>
  overviewByHost: Record<string, BotMemoryHostOverview>
}>(() => ({ entries: {}, meta: {}, overviewByHost: {} }))

const inFlight = new Map<string, Promise<MemoryEntry[]>>()
const overviewInFlight = new Map<string, Promise<BotMemoryHostOverview>>()

const hostKey = (home: string | null): string => home ?? ''

/** Refreshes `memory.overview` on `home` to keep Bot layer routing and backend health up to date. */
export function refreshBotMemoryOverview(home: string | null): Promise<BotMemoryHostOverview> {
  const key = hostKey(home)
  const existing = overviewInFlight.get(key)
  if (existing) return existing
  const promise = hostAt(home, 'memory.overview', undefined)
    .then((overview) => {
      const next: BotMemoryHostOverview = {
        providers: resolveProvidersConfig(overview),
        botLayer: resolveLayerStatus(overview, 'bot'),
        backends: overview.availableBackends ?? [],
      }
      useBotMemoryStore.setState((s) => ({
        overviewByHost: { ...s.overviewByHost, [key]: next },
      }))
      return next
    })
    .finally(() => {
      if (overviewInFlight.get(key) === promise) overviewInFlight.delete(key)
    })
  overviewInFlight.set(key, promise)
  return promise
}

/** Fetches the first page (or full builtin list) for `botId`, deduplicating concurrent requests. */
export function refreshBotMemory(
  botId: string,
  fetchList?: (scope: MemoryScope) => Promise<MemoryEntry[]>,
): Promise<MemoryEntry[]> {
  const existing = inFlight.get(botId)
  if (existing) return existing
  const scope: MemoryScope = { layer: 'bot', botId }
  const promise = (
    fetchList
      ? fetchList(scope).then((items): MemoryListResult => ({ items, hasMore: false }))
      : host('memory.query', { scope, offset: 0, limit: EXTERNAL_MEMORY_PAGE_SIZE })
  )
    .then((page) => {
      useBotMemoryStore.setState((s) => ({
        entries: { ...s.entries, [botId]: page.items },
        meta: {
          ...s.meta,
          [botId]: { hasMore: page.hasMore, total: page.total, mode: page.mode },
        },
      }))
      return page.items
    })
    .finally(() => {
      if (inFlight.get(botId) === promise) inFlight.delete(botId)
    })
  inFlight.set(botId, promise)
  return promise
}

/** Loads the next page for `botId` and appends unique entries into the SWR store. */
export async function loadMoreBotMemory(botId: string): Promise<MemoryListResult> {
  const current = useBotMemoryStore.getState().entries[botId] ?? []
  const page = await host('memory.query', {
    scope: { layer: 'bot', botId },
    offset: current.length,
    limit: EXTERNAL_MEMORY_PAGE_SIZE,
  })
  useBotMemoryStore.setState((s) => {
    const existing = s.entries[botId] ?? []
    const seen = new Set(existing.map((item) => item.id))
    const merged = [...existing, ...page.items.filter((item) => !seen.has(item.id))]
    return {
      entries: { ...s.entries, [botId]: merged },
      meta: {
        ...s.meta,
        [botId]: {
          hasMore: page.hasMore,
          total: page.total ?? s.meta[botId]?.total,
          mode: page.mode ?? s.meta[botId]?.mode,
        },
      },
    }
  })
  return page
}
