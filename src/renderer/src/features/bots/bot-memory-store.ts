import { create } from 'zustand'
import { resolveBotHomeHostId } from '@shared/bot-memory-access'
import type {
  MemoryEntry,
  MemoryLayerBackendStatus,
  MemoryListResult,
  MemoryProvidersConfig,
  MemoryScope,
  PluginMemoryBackendInfo,
} from '@shared/memory'
import { botHost, hostAt } from '@renderer/lib/host'
import {
  beginMemoryProvidersOverviewRead,
  completeMemoryProvidersOverviewRead,
  useMemoryStore,
} from '@renderer/stores/memory'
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
  enabled: boolean
  botEnabled: boolean
  providers: MemoryProvidersConfig
  botLayer: MemoryLayerBackendStatus
  backends: PluginMemoryBackendInfo[]
}

export interface BotMemoryFreshness {
  hostKey: string
  version: number
}

export interface RefreshBotMemoryOptions {
  home?: string | null
  force?: boolean
  fetchList?: (scope: MemoryScope) => Promise<MemoryEntry[]>
}

/** Per-Bot memory cache + host-scoped bot layer backend metadata to avoid flashes across tab switches. */
export const useBotMemoryStore = create<{
  entries: Record<string, MemoryEntry[]>
  meta: Record<string, BotMemoryPageMeta>
  fetchedVersion: Record<string, BotMemoryFreshness>
  overviewByHost: Record<string, BotMemoryHostOverview>
}>(() => ({ entries: {}, meta: {}, fetchedVersion: {}, overviewByHost: {} }))

interface InFlightMemoryRequest {
  hostKey: string
  version: number
  promise: Promise<MemoryEntry[]>
}

const inFlight = new Map<string, InFlightMemoryRequest>()
const latestSeq = new Map<string, number>()
const overviewInFlight = new Map<string, Promise<BotMemoryHostOverview>>()

const hostKey = (home: string | null | undefined): string => home ?? ''

const memoryVersionFor = (key: string): number => useMemoryStore.getState().changes[key] ?? 0

/** Refreshes `memory.overview` on `home` to keep Bot layer routing and backend health up to date. */
export function refreshBotMemoryOverview(home: string | null): Promise<BotMemoryHostOverview> {
  const key = hostKey(home)
  const existing = overviewInFlight.get(key)
  if (existing) return existing
  const token = beginMemoryProvidersOverviewRead(home)
  const promise = hostAt(home, 'memory.overview', undefined)
    .then((overview) => {
      const providers = resolveProvidersConfig(overview)
      completeMemoryProvidersOverviewRead(home, providers, token)
      const next: BotMemoryHostOverview = {
        enabled: overview.enabled,
        botEnabled: overview.botEnabled ?? overview.enabled,
        providers,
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

/**
 * Fetches the first page (or full builtin list) for `botId`, skipping redundant RPCs when the
 * cached entries already match the host's current `memoryChanges` version (unless `force` or a
 * custom `fetchList` is passed), and coalescing concurrent requests at the same version.
 */
export function refreshBotMemory(
  botId: string,
  optionsOrFetch?: RefreshBotMemoryOptions | ((scope: MemoryScope) => Promise<MemoryEntry[]>),
): Promise<MemoryEntry[]> {
  const options: RefreshBotMemoryOptions =
    typeof optionsOrFetch === 'function' ? { fetchList: optionsOrFetch } : (optionsOrFetch ?? {})
  const { force = false, fetchList } = options
  const home = resolveBotHomeHostId({
    botId,
    homes: options.home !== undefined ? { [botId]: options.home } : undefined,
    learnedHostId: botHost(botId),
  })
  const key = hostKey(home)
  // Capture the host's memoryChanges version BEFORE firing `memory.query` so a mid-flight
  // `memory.changed` event is never misattributed to the stale in-flight response.
  const versionBeforeFetch = memoryVersionFor(key)

  const existing = inFlight.get(botId)
  if (
    existing &&
    !force &&
    !fetchList &&
    existing.hostKey === key &&
    existing.version === versionBeforeFetch
  ) {
    return existing.promise
  }

  if (!force && !fetchList) {
    const state = useBotMemoryStore.getState()
    const cached = state.entries[botId]
    const stamped = state.fetchedVersion[botId]
    if (
      cached !== undefined &&
      stamped !== undefined &&
      stamped.hostKey === key &&
      stamped.version === versionBeforeFetch
    ) {
      return existing ? existing.promise : Promise.resolve(cached)
    }
  }

  const seq = (latestSeq.get(botId) ?? 0) + 1
  latestSeq.set(botId, seq)
  const scope: MemoryScope = { layer: 'bot', botId }
  const promise = (
    fetchList
      ? fetchList(scope).then((items): MemoryListResult => ({ items, hasMore: false }))
      : hostAt(home, 'memory.query', { scope, offset: 0, limit: EXTERNAL_MEMORY_PAGE_SIZE })
  )
    .then((page) => {
      if (latestSeq.get(botId) !== seq) {
        return useBotMemoryStore.getState().entries[botId] ?? page.items
      }
      useBotMemoryStore.setState((s) => ({
        entries: { ...s.entries, [botId]: page.items },
        meta: {
          ...s.meta,
          [botId]: { hasMore: page.hasMore, total: page.total, mode: page.mode },
        },
        fetchedVersion: {
          ...s.fetchedVersion,
          [botId]: { hostKey: key, version: versionBeforeFetch },
        },
      }))
      return page.items
    })
    .finally(() => {
      if (inFlight.get(botId)?.promise === promise) inFlight.delete(botId)
    })
  inFlight.set(botId, { hostKey: key, version: versionBeforeFetch, promise })
  return promise
}

/** Loads the next page for `botId` and appends unique entries into the SWR store. */
export async function loadMoreBotMemory(
  botId: string,
  home?: string | null,
): Promise<MemoryListResult> {
  const seq = latestSeq.get(botId) ?? 0
  const current = useBotMemoryStore.getState().entries[botId] ?? []
  const targetHome = resolveBotHomeHostId({
    botId,
    homes: home !== undefined ? { [botId]: home } : undefined,
    learnedHostId: botHost(botId),
  })
  const page = await hostAt(targetHome, 'memory.query', {
    scope: { layer: 'bot', botId },
    offset: current.length,
    limit: EXTERNAL_MEMORY_PAGE_SIZE,
  })
  if ((latestSeq.get(botId) ?? 0) !== seq) {
    return page
  }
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
