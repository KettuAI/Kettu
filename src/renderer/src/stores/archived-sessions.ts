// Capability-gated lazy archived session coordination: per-host aggregate archived stats,
// on-demand single-session/family summary hydration, and host-aware active session refresh.

import { create } from 'zustand'
import type {
  ArchivedSessionsStats,
  SessionSummary,
  SessionSummaryResult,
} from '@shared/agent-host'
import { ARCHIVED_SESSIONS_LAZY_FEATURE } from '@shared/remote/protocol'
import { errorMessage, hostAt, learnSessionHosts, sessionHost } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { loadHosts, useHostsStore } from './hosts'
import { registerSessionsArchiveBridge, useSessionsStore } from './sessions'
import { useWebHostStore } from './web-host'

/** Stable map key for a host id (`''` for this computer). */
export function archivedHostKey(hostId: string | null): string {
  return hostId ?? ''
}

interface ArchivedStatsStore {
  /**
   * Per-host archived aggregate counts (`null` when the host is legacy and already shipped all
   * archived sessions in `sessions.list`, or `undefined` before first sync).
   */
  byHost: Record<string, ArchivedSessionsStats | null | undefined>
  /** Monotonic version per host bumped whenever archived stats refresh or change. */
  version: Record<string, number>
  setStats(hostId: string | null, stats: ArchivedSessionsStats | null): void
  bumpVersion(hostId: string | null): void
  forget(hostId: string): void
}

export const useArchivedStatsStore = create<ArchivedStatsStore>()((set) => ({
  byHost: {},
  version: {},
  setStats(hostId, stats) {
    const key = archivedHostKey(hostId)
    set((state) => ({
      byHost: { ...state.byHost, [key]: stats },
      version: { ...state.version, [key]: (state.version[key] ?? 0) + 1 },
    }))
  },
  bumpVersion(hostId) {
    const key = archivedHostKey(hostId)
    set((state) => ({
      version: { ...state.version, [key]: (state.version[key] ?? 0) + 1 },
    }))
  },
  forget(hostId) {
    const key = archivedHostKey(hostId)
    set((state) => {
      if (!(key in state.byHost) && !(key in state.version)) return state
      const byHost = { ...state.byHost }
      const version = { ...state.version }
      delete byHost[key]
      delete version[key]
      return { byHost, version }
    })
  },
}))

/** Whether `hostId` advertises `ARCHIVED_SESSIONS_LAZY_FEATURE` (desktop local host always does). */
export function hostSupportsArchivedLazy(hostId: string | null): boolean {
  if (hostId === null) {
    if (!isWeb) return true
    const conn = useWebHostStore.getState().host?.connection
    return (
      conn?.state === 'online' && conn.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) === true
    )
  }
  const hosts = useHostsStore.getState().status?.hosts
  const match = hosts?.find((h) => h.id === hostId)
  return (
    match?.connection.state === 'online' &&
    match.connection.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) === true
  )
}

/** Reactive subscription to whether `hostId` supports lazy archived session RPCs. */
export function useHostSupportsArchivedLazy(hostId: string | null): boolean {
  const webSupports = useWebHostStore((state) => {
    if (!isWeb || hostId !== null) return false
    const conn = state.host?.connection
    return (
      conn?.state === 'online' && conn.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) === true
    )
  })
  const remoteSupports = useHostsStore((state) => {
    if (hostId === null) return false
    const match = state.status?.hosts?.find((h) => h.id === hostId)
    return (
      match?.connection.state === 'online' &&
      match.connection.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) === true
    )
  })
  if (hostId === null) return isWeb ? webSupports : true
  return remoteSupports
}

/** Ensures remote host welcome features are loaded from main before deciding `sessions.list` params. */
export async function ensureRemoteHostFeatures(hostId: string): Promise<void> {
  if (isWeb) return
  const hosts = useHostsStore.getState().status?.hosts
  const match = hosts?.find((h) => h.id === hostId)
  if (match?.connection.state === 'online') return
  await loadHosts()
}

function getSessionsById(): Record<string, SessionSummary> {
  return useSessionsStore.getState().byId
}

const statsInFlight = new Map<string, Promise<ArchivedSessionsStats | null>>()
const statsDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const STATS_DEBOUNCE_MS = 150

/** Fetches fresh `sessions.archivedStats` for `hostId` when supported, deduplicating concurrent calls. */
export function refreshArchivedStats(hostId: string | null): Promise<ArchivedSessionsStats | null> {
  const key = archivedHostKey(hostId)
  if (!hostSupportsArchivedLazy(hostId)) {
    useArchivedStatsStore.getState().setStats(hostId, null)
    return Promise.resolve(null)
  }
  const existing = statsInFlight.get(key)
  if (existing) return existing
  const run = hostAt(hostId, 'sessions.archivedStats', undefined)
    .then((stats) => {
      useArchivedStatsStore.getState().setStats(hostId, stats)
      return stats
    })
    .catch(() => useArchivedStatsStore.getState().byHost[key] ?? null)
    .finally(() => {
      if (statsInFlight.get(key) === run) statsInFlight.delete(key)
    })
  statsInFlight.set(key, run)
  return run
}

/** Schedules a debounced stats refresh after archive, unarchive, delete, or project mutations. */
export function scheduleArchivedStatsRefresh(hostId: string | null): void {
  if (!hostSupportsArchivedLazy(hostId)) return
  const key = archivedHostKey(hostId)
  const existing = statsDebounceTimers.get(key)
  if (existing !== undefined) clearTimeout(existing)
  statsDebounceTimers.set(
    key,
    setTimeout(() => {
      statsDebounceTimers.delete(key)
      void refreshArchivedStats(hostId)
    }, STATS_DEBOUNCE_MS),
  )
}

/** Clears cached stats, timers, and negative hydration misses for a removed/forgotten remote host. */
export function forgetArchivedHost(hostId: string): void {
  const key = archivedHostKey(hostId)
  const timer = statsDebounceTimers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    statsDebounceTimers.delete(key)
  }
  statsInFlight.delete(key)
  useArchivedStatsStore.getState().forget(hostId)
  for (const [cacheKey] of missingSummaryCache) {
    if (cacheKey.startsWith(`${key}\0`)) missingSummaryCache.delete(cacheKey)
  }
}

const HOST_OFFLINE_ERROR = Object.assign(new Error('Host is offline'), { code: 'host_offline' })

/**
 * Whether `hostId` is online without `ARCHIVED_SESSIONS_LAZY_FEATURE`, meaning its full active and
 * archived session list was already synced via `sessions.list({})`.
 */
function isHostLegacyOnline(hostId: string | null): boolean {
  if (hostId === null) {
    if (!isWeb) return false
    const conn = useWebHostStore.getState().host?.connection
    return (
      conn?.state === 'online' && conn.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) !== true
    )
  }
  const hosts = useHostsStore.getState().status?.hosts
  const match = hosts?.find((h) => h.id === hostId)
  return (
    match?.connection.state === 'online' &&
    match.connection.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) !== true
  )
}

export type SessionSummaryHydrationResult =
  | { status: 'found'; summary: SessionSummary }
  | { status: 'not_found' }
  | { status: 'error'; error: string }

const hydratingInFlight = new Map<string, Promise<SessionSummaryHydrationResult>>()
const missingSummaryCache = new Map<string, number>()
const MISSING_TTL_MS = 15_000

/** Clears negative hydration cache for `sessionId` when a fresh summary arrives. */
export function noteSessionPresent(sessionId: string): void {
  for (const key of missingSummaryCache.keys()) {
    if (key.endsWith(`\0${sessionId}`)) missingSummaryCache.delete(key)
  }
}

/**
 * Hydrates a single session's summary (and optionally its ancestor/descendant family) into
 * `useSessionsStore.byId` on demand, returning a structured outcome that distinguishes confirmed
 * missing sessions from transient RPC or offline failures.
 */
export function hydrateSessionSummaryResult(
  sessionId: string,
  hostIdHint?: string | null,
  options?: { includeFamily?: boolean; force?: boolean },
): Promise<SessionSummaryHydrationResult> {
  if (!sessionId) return Promise.resolve({ status: 'not_found' })
  const includeFamily = options?.includeFamily === true
  const currentById = getSessionsById()
  const existing = currentById[sessionId]
  if (
    existing &&
    !options?.force &&
    (!includeFamily || !existing.parentId || Boolean(currentById[existing.parentId]))
  ) {
    return Promise.resolve({ status: 'found', summary: existing })
  }

  const targetHostId = hostIdHint !== undefined ? hostIdHint : sessionHost(sessionId)
  if (!hostSupportsArchivedLazy(targetHostId)) {
    if (existing) return Promise.resolve({ status: 'found', summary: existing })
    if (isHostLegacyOnline(targetHostId)) return Promise.resolve({ status: 'not_found' })
    return Promise.resolve({ status: 'error', error: errorMessage(HOST_OFFLINE_ERROR) })
  }

  const cacheKey = `${archivedHostKey(targetHostId)}\0${sessionId}`
  if (!options?.force) {
    const missedAt = missingSummaryCache.get(cacheKey)
    if (missedAt !== undefined && Date.now() - missedAt < MISSING_TTL_MS) {
      return Promise.resolve({ status: 'not_found' })
    }
  }

  const flightKey = `${cacheKey}\0${includeFamily ? '1' : '0'}`
  const pending = hydratingInFlight.get(flightKey)
  if (pending) return pending

  let request: Promise<SessionSummaryResult>
  try {
    request = hostAt(targetHostId, 'sessions.summary', {
      sessionId,
      ...(includeFamily ? { includeFamily: true } : {}),
    })
  } catch (error) {
    return Promise.resolve({ status: 'error', error: errorMessage(error) })
  }

  const run: Promise<SessionSummaryHydrationResult> = request
    .then((result): SessionSummaryHydrationResult => {
      if (!result.summary) {
        missingSummaryCache.set(cacheKey, Date.now())
        return { status: 'not_found' }
      }
      missingSummaryCache.delete(cacheKey)
      const batch = [...(result.related ?? []), result.summary]
      if (targetHostId !== null) {
        learnSessionHosts(
          targetHostId,
          batch.map((item) => item.id),
        )
      }
      useSessionsStore.getState().upsertMany(batch, { hydrated: true })
      return { status: 'found', summary: result.summary }
    })
    .catch((error: unknown): SessionSummaryHydrationResult => ({
      status: 'error',
      error: errorMessage(error),
    }))
    .finally(() => {
      if (hydratingInFlight.get(flightKey) === run) hydratingInFlight.delete(flightKey)
    })
  hydratingInFlight.set(flightKey, run)
  return run
}

/**
 * Hydrates a single session's summary (and optionally its ancestor/descendant family) into
 * `useSessionsStore.byId` on demand. No-ops cleanly on legacy remote hosts.
 */
export function hydrateSessionSummary(
  sessionId: string,
  hostIdHint?: string | null,
  options?: { includeFamily?: boolean; force?: boolean },
): Promise<SessionSummary | null> {
  const existing = sessionId ? getSessionsById()[sessionId] : undefined
  return hydrateSessionSummaryResult(sessionId, hostIdHint, options).then((result) => {
    if (result.status === 'found') return result.summary
    if (result.status === 'error') return existing ?? null
    return null
  })
}

/**
 * Syncs one host's sessions into `useSessionsStore`:
 * - Capable hosts fetch `sessions.list({ excludeArchived: true })` and `sessions.archivedStats`
 *   in parallel so `byId` holds only active sessions while stats stay immediately accurate.
 * - Legacy remote hosts fall back to `sessions.list({})` with zero extra parameters or RPCs.
 */
export async function refreshHostSessions(
  hostId: string | null,
  options?: { clearHydrated?: boolean },
): Promise<SessionSummary[]> {
  if (hostId !== null) await ensureRemoteHostFeatures(hostId)
  const lazy = hostSupportsArchivedLazy(hostId)
  if (lazy) {
    const [summaries, stats] = await Promise.all([
      hostAt(hostId, 'sessions.list', { excludeArchived: true }),
      hostAt(hostId, 'sessions.archivedStats', undefined).catch(() => null),
    ])
    if (stats !== null) {
      useArchivedStatsStore.getState().setStats(hostId, stats)
    }
    useSessionsStore.getState().setAll(summaries, hostId, options)
    return summaries
  }
  const summaries = await hostAt(hostId, 'sessions.list', {})
  useArchivedStatsStore.getState().setStats(hostId, null)
  useSessionsStore.getState().setAll(summaries, hostId, options)
  return summaries
}

registerSessionsArchiveBridge({
  hostSupportsLazy: hostSupportsArchivedLazy,
  refreshLocal: () => refreshHostSessions(null),
  notePresent: noteSessionPresent,
  scheduleStatsRefresh: scheduleArchivedStatsRefresh,
})
