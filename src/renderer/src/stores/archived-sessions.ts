// Capability-gated lazy archived session coordination: per-host aggregate archived stats,
// on-demand single-session/family summary hydration, and host-aware active session refresh.

import { create } from 'zustand'
import {
  DEFAULT_ARCHIVED_LIST_LIMIT,
  type ArchivedSessionItem,
  type ArchivedSessionsPage,
  type ArchivedSessionsStats,
  type HostParams,
  type SessionSummary,
  type SessionSummaryResult,
} from '@shared/agent-host'
import { ARCHIVED_SESSIONS_LAZY_FEATURE } from '@shared/remote/protocol'
import type { AgentId } from '@shared/thread'
import { hostOfSessionKey } from '@shared/session-keys'
import {
  errorCode,
  errorMessage,
  hostAt,
  learnSessionHosts,
  probeLocalSessionSummary,
  resolveSessionHost,
  sessionHostUnknownError,
} from '@renderer/lib/host'
import { isWeb, multiHost } from '@renderer/lib/platform'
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
  if (!multiHost) return
  const hosts = useHostsStore.getState().status?.hosts
  const match = hosts?.find((h) => h.id === hostId)
  if (match?.connection.state === 'online') return
  await loadHosts()
}

function getSessionsById(): Record<string, SessionSummary> {
  return useSessionsStore.getState().byId
}

// Monotonic per-host epoch bumped on `forgetArchivedHost` so late responses from before a
// forget/reconnect never write back into stores or trigger follow-up refreshes.
const hostEpochs = new Map<string, number>()

function getHostEpoch(key: string): number {
  return hostEpochs.get(key) ?? 0
}

function bumpHostEpoch(key: string): number {
  const next = getHostEpoch(key) + 1
  hostEpochs.set(key, next)
  return next
}

interface StatsFlight {
  token: number
  epoch: number
  startRev: number
  promise: Promise<ArchivedSessionsStats | null>
  followUpRequested: boolean
  followUpPromise: Promise<ArchivedSessionsStats | null> | null
  resolveFollowUp:
    | ((stats: ArchivedSessionsStats | null | PromiseLike<ArchivedSessionsStats | null>) => void)
    | null
}

const statsInFlight = new Map<string, StatsFlight>()
const statsDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const statsMutationRevs = new Map<string, number>()
const statsCommittedTokens = new Map<string, number>()
const statsCommittedRevs = new Map<string, number>()
const hostSessionsRefreshSeqs = new Map<string, number>()
let nextStatsToken = 0
const STATS_DEBOUNCE_MS = 150

function getStatsMutationRev(key: string): number {
  return statsMutationRevs.get(key) ?? 0
}

function clearStatsDebounceTimer(key: string): void {
  const existing = statsDebounceTimers.get(key)
  if (existing !== undefined) {
    clearTimeout(existing)
    statsDebounceTimers.delete(key)
  }
}

function invalidateInFlightStats(key: string): void {
  const active = statsInFlight.get(key)
  if (!active) return
  statsInFlight.delete(key)
  const resolve = active.resolveFollowUp
  active.resolveFollowUp = null
  resolve?.(null)
}

function ensureFollowUp(flight: StatsFlight): Promise<ArchivedSessionsStats | null> {
  flight.followUpRequested = true
  if (!flight.followUpPromise) {
    flight.followUpPromise = new Promise<ArchivedSessionsStats | null>((resolve) => {
      flight.resolveFollowUp = resolve
    })
  }
  return flight.followUpPromise
}

function isStatsTokenCurrent(key: string, epoch: number, token: number): boolean {
  return getHostEpoch(key) === epoch && token > (statsCommittedTokens.get(key) ?? 0)
}

function startStatsRefresh(hostId: string | null): Promise<ArchivedSessionsStats | null> {
  const key = archivedHostKey(hostId)
  clearStatsDebounceTimer(key)
  const token = ++nextStatsToken
  const epoch = getHostEpoch(key)
  const startRev = getStatsMutationRev(key)

  let request: Promise<ArchivedSessionsStats>
  try {
    request = hostAt(hostId, 'sessions.archivedStats', undefined)
  } catch (error) {
    request = Promise.reject(error)
  }

  const flight: StatsFlight = {
    token,
    epoch,
    startRev,
    promise: Promise.resolve(null),
    followUpRequested: false,
    followUpPromise: null,
    resolveFollowUp: null,
  }
  const run: Promise<ArchivedSessionsStats | null> = request
    .then(
      (stats) => {
        if (!isStatsTokenCurrent(key, epoch, token)) {
          return getHostEpoch(key) === epoch
            ? (useArchivedStatsStore.getState().byHost[key] ?? null)
            : null
        }
        statsCommittedTokens.set(key, token)
        statsCommittedRevs.set(key, Math.max(statsCommittedRevs.get(key) ?? 0, startRev))
        useArchivedStatsStore.getState().setStats(hostId, stats)
        return stats
      },
      () =>
        getHostEpoch(key) === epoch ? (useArchivedStatsStore.getState().byHost[key] ?? null) : null,
    )
    .then((result) => {
      if (statsInFlight.get(key) === flight) {
        statsInFlight.delete(key)
      }
      const resolveFollowUp = flight.resolveFollowUp
      flight.resolveFollowUp = null

      if (getHostEpoch(key) !== epoch) {
        resolveFollowUp?.(null)
        return result
      }

      const currentRev = getStatsMutationRev(key)
      const latestCoveredRev = Math.max(startRev, statsCommittedRevs.get(key) ?? 0)
      const dirtyWithoutTimer = currentRev > latestCoveredRev && !statsDebounceTimers.has(key)

      if (flight.followUpRequested || dirtyWithoutTimer) {
        if (hostSupportsArchivedLazy(hostId)) {
          const next = statsInFlight.get(key)
            ? refreshArchivedStats(hostId)
            : startStatsRefresh(hostId)
          resolveFollowUp?.(next)
        } else if (flight.followUpRequested) {
          resolveFollowUp?.(refreshArchivedStats(hostId))
        } else {
          resolveFollowUp?.(null)
        }
      } else {
        resolveFollowUp?.(null)
      }
      return result
    })

  flight.promise = run
  statsInFlight.set(key, flight)
  return run
}

/** Fetches fresh `sessions.archivedStats` for `hostId` when supported, deduplicating concurrent calls. */
export function refreshArchivedStats(hostId: string | null): Promise<ArchivedSessionsStats | null> {
  const key = archivedHostKey(hostId)
  if (!hostSupportsArchivedLazy(hostId)) {
    clearStatsDebounceTimer(key)
    invalidateInFlightStats(key)
    statsCommittedTokens.set(key, ++nextStatsToken)
    useArchivedStatsStore.getState().setStats(hostId, null)
    return Promise.resolve(null)
  }
  clearStatsDebounceTimer(key)
  const existing = statsInFlight.get(key)
  if (existing) {
    if (getStatsMutationRev(key) > existing.startRev || existing.followUpRequested) {
      return ensureFollowUp(existing)
    }
    return existing.promise
  }
  return startStatsRefresh(hostId)
}

/** Schedules a debounced stats refresh after archive, unarchive, delete, or project mutations. */
export function scheduleArchivedStatsRefresh(hostId: string | null): void {
  if (!hostSupportsArchivedLazy(hostId)) return
  const key = archivedHostKey(hostId)
  statsMutationRevs.set(key, getStatsMutationRev(key) + 1)
  clearStatsDebounceTimer(key)
  const epoch = getHostEpoch(key)
  statsDebounceTimers.set(
    key,
    setTimeout(() => {
      statsDebounceTimers.delete(key)
      if (getHostEpoch(key) !== epoch || !hostSupportsArchivedLazy(hostId)) return
      if (statsInFlight.has(key)) return
      void startStatsRefresh(hostId)
    }, STATS_DEBOUNCE_MS),
  )
}

/** Clears cached stats, timers, in-flight requests, and hydration caches for a removed/forgotten remote host. */
export function forgetArchivedHost(hostId: string): void {
  const key = archivedHostKey(hostId)
  bumpHostEpoch(key)
  clearStatsDebounceTimer(key)
  invalidateInFlightStats(key)
  hostSessionsRefreshSeqs.set(key, (hostSessionsRefreshSeqs.get(key) ?? 0) + 1)
  useArchivedStatsStore.getState().forget(hostId)
  const prefix = `${key}\0`
  for (const cacheKey of missingSummaryCache.keys()) {
    if (cacheKey.startsWith(prefix)) missingSummaryCache.delete(cacheKey)
  }
  for (const flightKey of hydratingInFlight.keys()) {
    if (flightKey.startsWith(prefix)) hydratingInFlight.delete(flightKey)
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
  | { status: 'error'; error: string; code?: 'host_unknown' }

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

  const embeddedHost = hostOfSessionKey(sessionId)
  const targetHostId =
    embeddedHost !== null
      ? embeddedHost
      : hostIdHint !== undefined
        ? hostIdHint
        : resolveSessionHost(sessionId)
  if (targetHostId === undefined) {
    return probeLocalSessionSummary(sessionId).then(
      (probed): Promise<SessionSummaryHydrationResult> | SessionSummaryHydrationResult => {
        if (!probed) {
          return {
            status: 'error',
            code: 'host_unknown',
            error: errorMessage(sessionHostUnknownError()),
          }
        }
        if (!includeFamily) {
          useSessionsStore.getState().upsertMany([probed], { hydrated: true })
          return { status: 'found', summary: probed }
        }
        return hydrateSessionSummaryResult(sessionId, null, options)
      },
      (error: unknown): SessionSummaryHydrationResult => ({
        status: 'error',
        error: errorMessage(error),
      }),
    )
  }
  if (!hostSupportsArchivedLazy(targetHostId)) {
    if (existing) return Promise.resolve({ status: 'found', summary: existing })
    if (isHostLegacyOnline(targetHostId)) return Promise.resolve({ status: 'not_found' })
    return Promise.resolve({ status: 'error', error: errorMessage(HOST_OFFLINE_ERROR) })
  }

  const hostKey = archivedHostKey(targetHostId)
  const cacheKey = `${hostKey}\0${sessionId}`
  if (options?.force) {
    missingSummaryCache.delete(cacheKey)
  } else {
    const missedAt = missingSummaryCache.get(cacheKey)
    if (missedAt !== undefined && Date.now() - missedAt < MISSING_TTL_MS) {
      return Promise.resolve({ status: 'not_found' })
    }
  }

  const flightKey = `${cacheKey}\0${includeFamily ? '1' : '0'}`
  const pending = hydratingInFlight.get(flightKey)
  if (pending) return pending

  const epoch = getHostEpoch(hostKey)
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
      if (getHostEpoch(hostKey) !== epoch) {
        return { status: 'error', error: errorMessage(HOST_OFFLINE_ERROR) }
      }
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

const DISCONNECT_ERROR_CODES = new Set(['host_restarted', 'host_offline', 'window_revoked'])

export interface HostSessionsSnapshot {
  summaries: SessionSummary[]
  lazy: boolean
  stats: ArchivedSessionsStats | null
}

interface SnapshotMeta {
  hostKey: string
  epoch: number
  statsToken: number
  startRev: number
}

const snapshotMeta = new WeakMap<HostSessionsSnapshot, SnapshotMeta>()

/**
 * Fetches one host's session list (and archived stats when supported) without mutating stores yet,
 * so callers can discard stale responses before committing them.
 */
export async function fetchHostSessions(
  hostId: string | null,
  options?: { shouldContinue?: () => boolean },
): Promise<HostSessionsSnapshot | null> {
  const key = archivedHostKey(hostId)
  const epoch = getHostEpoch(key)
  if (hostId !== null) await ensureRemoteHostFeatures(hostId)
  if (getHostEpoch(key) !== epoch) return null
  if (options?.shouldContinue && !options.shouldContinue()) return null
  const lazy = hostSupportsArchivedLazy(hostId)
  const statsToken = ++nextStatsToken
  const startRev = getStatsMutationRev(key)
  if (lazy) {
    const [summaries, stats] = await Promise.all([
      hostAt(hostId, 'sessions.list', { excludeArchived: true }),
      hostAt(hostId, 'sessions.archivedStats', undefined).catch((error: unknown) => {
        const code = errorCode(error)
        if (code !== null && DISCONNECT_ERROR_CODES.has(code)) throw error
        return null
      }),
    ])
    if (getHostEpoch(key) !== epoch) return null
    const snapshot: HostSessionsSnapshot = { summaries, lazy: true, stats }
    snapshotMeta.set(snapshot, { hostKey: key, epoch, statsToken, startRev })
    return snapshot
  }
  const summaries = await hostAt(hostId, 'sessions.list', {})
  if (getHostEpoch(key) !== epoch) return null
  const snapshot: HostSessionsSnapshot = { summaries, lazy: false, stats: null }
  snapshotMeta.set(snapshot, { hostKey: key, epoch, statsToken, startRev })
  return snapshot
}

/** Commits a fetched session snapshot into `useArchivedStatsStore` and `useSessionsStore`. */
export function applyHostSessionsSnapshot(
  hostId: string | null,
  snapshot: HostSessionsSnapshot,
  options?: { clearHydrated?: boolean },
): SessionSummary[] {
  const key = archivedHostKey(hostId)
  const meta = snapshotMeta.get(snapshot)
  const hasMeta = meta !== undefined && meta.hostKey === key
  if (hasMeta && getHostEpoch(key) !== meta.epoch) {
    return []
  }
  hostSessionsRefreshSeqs.set(key, (hostSessionsRefreshSeqs.get(key) ?? 0) + 1)
  if (snapshot.lazy) {
    if (snapshot.stats !== null) {
      if (!hasMeta || isStatsTokenCurrent(key, meta.epoch, meta.statsToken)) {
        statsCommittedTokens.set(key, hasMeta ? meta.statsToken : ++nextStatsToken)
        if (hasMeta) {
          statsCommittedRevs.set(key, Math.max(statsCommittedRevs.get(key) ?? 0, meta.startRev))
        }
        useArchivedStatsStore.getState().setStats(hostId, snapshot.stats)
      }
    }
  } else if (!hasMeta || isStatsTokenCurrent(key, meta.epoch, meta.statsToken)) {
    statsCommittedTokens.set(key, hasMeta ? meta.statsToken : ++nextStatsToken)
    useArchivedStatsStore.getState().setStats(hostId, null)
  }
  useSessionsStore.getState().setAll(snapshot.summaries, hostId, options)
  return snapshot.summaries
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
  const key = archivedHostKey(hostId)
  const epoch = getHostEpoch(key)
  const seq = (hostSessionsRefreshSeqs.get(key) ?? 0) + 1
  hostSessionsRefreshSeqs.set(key, seq)
  const isCurrent = (): boolean =>
    getHostEpoch(key) === epoch && hostSessionsRefreshSeqs.get(key) === seq
  const snapshot = await fetchHostSessions(hostId, { shouldContinue: isCurrent })
  if (!snapshot || !isCurrent()) return []
  return applyHostSessionsSnapshot(hostId, snapshot, options)
}

registerSessionsArchiveBridge({
  hostSupportsLazy: hostSupportsArchivedLazy,
  refreshLocal: () => refreshHostSessions(null),
  notePresent: noteSessionPresent,
  scheduleStatsRefresh: scheduleArchivedStatsRefresh,
})

export type LazyArchivedErrorKind = 'page' | 'more'

export interface LazyArchivedPageRequest {
  hostId: string | null
  pageKey: string
  params: Omit<HostParams<'sessions.listArchived'>, 'cursor'>
}

export interface LazyArchivedState {
  hostId: string | null
  /**
   * Key of the query that produced `items`, `nextCursor`, counts, and facets. Preserved across
   * failed first-page refreshes so preview rows and cursors remain bound to their original query.
   */
  dataPageKey: string | null
  /** Key of the latest first-page request that settled (succeeded or failed). */
  settledPageKey: string | null
  loadingPage: boolean
  retryingPage: boolean
  items: ArchivedSessionItem[]
  nextCursor: string | null
  total: number
  totalArchived: number
  projectFacets: ArchivedSessionsPage['projectFacets']
  agentFacets: ArchivedSessionsPage['agentFacets']
  loaded: boolean
  loadingMore: boolean
  error: string | null
  errorKind: LazyArchivedErrorKind | null
  errorPageKey: string | null
}

export interface LazyArchivedPagination {
  getState(): LazyArchivedState
  subscribe(listener: () => void): () => void
  /** Loads page 1 for `request`, cancelling any in-flight page or pagination request. */
  loadPage(request: LazyArchivedPageRequest): void
  /**
   * Loads the next page for the active query when `state.nextCursor` belongs to it. No-ops while
   * previewing a previous query or while a first-page load or failure is active.
   */
  loadMore(): void
  /**
   * Retries the active failure: reloads page 1 without a cursor after a first-page failure, or
   * resumes cursor pagination after a `loadMore` failure for the current query.
   */
  retry(): void
  /** Cancels any in-flight request without clearing retained preview items. */
  cancel(): void
  /** Pauses lazy loading (e.g. host offline or legacy), resetting state if the host changed. */
  pause(hostId: string | null): void
  /** Optimistically removes restored or deleted session ids from the current snapshot. */
  pruneIds(removedIds: readonly string[]): void
}

export function emptyLazyArchivedState(hostId: string | null): LazyArchivedState {
  return {
    hostId,
    dataPageKey: null,
    settledPageKey: null,
    loadingPage: false,
    retryingPage: false,
    items: [],
    nextCursor: null,
    total: 0,
    totalArchived: 0,
    projectFacets: [],
    agentFacets: [],
    loaded: false,
    loadingMore: false,
    error: null,
    errorKind: null,
    errorPageKey: null,
  }
}

export function buildLazyArchivedPageKey(
  hostId: string | null,
  projectFilter: string | null,
  agentFilter: AgentId | null,
  query: string,
  statsVersion: number,
): string {
  return `${archivedHostKey(hostId)}\0${projectFilter ?? ''}\0${agentFilter ?? ''}\0${query}\0${statsVersion}`
}

export function buildLazyArchivedPageParams(
  projectFilter: string | null,
  agentFilter: AgentId | null,
  query: string,
  noProjectKey: string,
  limit = DEFAULT_ARCHIVED_LIST_LIMIT,
): Omit<HostParams<'sessions.listArchived'>, 'cursor'> {
  return {
    limit,
    ...(projectFilter === noProjectKey
      ? { projectPath: null }
      : projectFilter !== null
        ? { projectPath: projectFilter }
        : {}),
    ...(agentFilter !== null ? { agentId: agentFilter } : {}),
    ...(query ? { query } : {}),
  }
}

/**
 * Whether `state.nextCursor` belongs to `(hostId, pageKey)` and can safely paginate it. False when
 * previewing a previous query's list or when the current query's first page failed.
 */
export function canPaginateLazyArchived(
  state: LazyArchivedState,
  hostId: string | null,
  pageKey: string,
): boolean {
  return (
    state.hostId === hostId &&
    state.dataPageKey === pageKey &&
    state.nextCursor !== null &&
    !(state.errorKind === 'page' && state.errorPageKey === pageKey)
  )
}

/** Creates an isolated pagination controller for a Settings > Archived view instance. */
export function createLazyArchivedPagination(initialHostId: string | null): LazyArchivedPagination {
  let state = emptyLazyArchivedState(initialHostId)
  let activeRequest: LazyArchivedPageRequest | null = null
  let requestSeq = 0
  const listeners = new Set<() => void>()

  const setState = (next: LazyArchivedState): void => {
    if (next === state) return
    state = next
    for (const listener of listeners) listener()
  }

  const startPageLoad = (request: LazyArchivedPageRequest, retrying: boolean): void => {
    activeRequest = request
    const seq = ++requestSeq
    const { hostId, pageKey, params } = request
    const hostKey = archivedHostKey(hostId)
    const epoch = getHostEpoch(hostKey)
    const base = state.hostId === hostId ? state : emptyLazyArchivedState(hostId)
    setState({
      ...base,
      loadingPage: true,
      retryingPage: retrying,
      loadingMore: false,
      error: null,
      errorKind: null,
      errorPageKey: null,
    })

    let pending: Promise<ArchivedSessionsPage>
    try {
      pending = hostAt(hostId, 'sessions.listArchived', params)
    } catch (error) {
      pending = Promise.reject(error)
    }

    void pending.then(
      (page) => {
        if (requestSeq !== seq) return
        if (getHostEpoch(hostKey) !== epoch) {
          if (state.hostId === hostId) setState(emptyLazyArchivedState(hostId))
          return
        }
        setState({
          hostId,
          dataPageKey: pageKey,
          settledPageKey: pageKey,
          loadingPage: false,
          retryingPage: false,
          items: page.items,
          nextCursor: page.nextCursor,
          total: page.total,
          totalArchived: page.totalArchived,
          projectFacets: page.projectFacets,
          agentFacets: page.agentFacets,
          loaded: true,
          loadingMore: false,
          error: null,
          errorKind: null,
          errorPageKey: null,
        })
      },
      (error: unknown) => {
        if (requestSeq !== seq) return
        if (getHostEpoch(hostKey) !== epoch) {
          if (state.hostId === hostId) setState(emptyLazyArchivedState(hostId))
          return
        }
        const prev = state.hostId === hostId ? state : emptyLazyArchivedState(hostId)
        setState({
          ...prev,
          settledPageKey: pageKey,
          loadingPage: false,
          retryingPage: false,
          loadingMore: false,
          error: errorMessage(error),
          errorKind: 'page',
          errorPageKey: pageKey,
        })
      },
    )
  }

  const loadMore = (): void => {
    const request = activeRequest
    if (
      !request ||
      state.loadingPage ||
      state.loadingMore ||
      !canPaginateLazyArchived(state, request.hostId, request.pageKey)
    ) {
      return
    }
    const cursor = state.nextCursor
    if (cursor === null) return
    const { hostId, pageKey, params } = request
    const hostKey = archivedHostKey(hostId)
    const epoch = getHostEpoch(hostKey)
    const seq = ++requestSeq
    setState({
      ...state,
      loadingMore: true,
      error: null,
      errorKind: null,
      errorPageKey: null,
    })

    let pending: Promise<ArchivedSessionsPage>
    try {
      pending = hostAt(hostId, 'sessions.listArchived', { ...params, cursor })
    } catch (error) {
      pending = Promise.reject(error)
    }

    void pending.then(
      (page) => {
        if (requestSeq !== seq) return
        if (getHostEpoch(hostKey) !== epoch) {
          if (state.hostId === hostId) setState(emptyLazyArchivedState(hostId))
          return
        }
        if (state.hostId !== hostId || state.dataPageKey !== pageKey) return
        const seen = new Set(state.items.map((item) => item.summary.id))
        const appended = page.items.filter((item) => !seen.has(item.summary.id))
        setState({
          ...state,
          items: appended.length > 0 ? [...state.items, ...appended] : state.items,
          nextCursor: page.nextCursor,
          total: page.total,
          totalArchived: page.totalArchived,
          projectFacets: page.projectFacets,
          agentFacets: page.agentFacets,
          loaded: true,
          loadingMore: false,
          error: null,
          errorKind: null,
          errorPageKey: null,
        })
      },
      (error: unknown) => {
        if (requestSeq !== seq) return
        if (getHostEpoch(hostKey) !== epoch) {
          if (state.hostId === hostId) setState(emptyLazyArchivedState(hostId))
          return
        }
        if (state.hostId !== hostId || state.dataPageKey !== pageKey) return
        setState({
          ...state,
          loadingMore: false,
          error: errorMessage(error),
          errorKind: 'more',
          errorPageKey: pageKey,
        })
      },
    )
  }

  const retry = (): void => {
    const request = activeRequest
    if (!request || state.loadingPage || state.loadingMore) return
    if (
      state.errorKind === 'more' &&
      state.errorPageKey === request.pageKey &&
      canPaginateLazyArchived(state, request.hostId, request.pageKey)
    ) {
      loadMore()
      return
    }
    if (
      state.errorKind === 'page' ||
      state.hostId !== request.hostId ||
      state.dataPageKey !== request.pageKey
    ) {
      startPageLoad(request, true)
    }
  }

  const cancel = (): void => {
    requestSeq++
    if (state.loadingPage || state.retryingPage || state.loadingMore) {
      setState({
        ...state,
        loadingPage: false,
        retryingPage: false,
        loadingMore: false,
      })
    }
  }

  const pause = (hostId: string | null): void => {
    requestSeq++
    activeRequest = null
    if (state.hostId !== hostId) {
      setState(emptyLazyArchivedState(hostId))
      return
    }
    if (state.loadingPage || state.retryingPage || state.loadingMore) {
      setState({
        ...state,
        loadingPage: false,
        retryingPage: false,
        loadingMore: false,
      })
    }
  }

  const pruneIds = (removedIds: readonly string[]): void => {
    if (removedIds.length === 0) return
    const drop = new Set(removedIds)
    const nextItems = state.items.filter((item) => !drop.has(item.summary.id))
    const removedCount = state.items.length - nextItems.length
    if (removedCount === 0) return
    setState({
      ...state,
      items: nextItems,
      total: Math.max(0, state.total - removedCount),
      totalArchived: Math.max(0, state.totalArchived - removedCount),
    })
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    loadPage: (request) => startPageLoad(request, false),
    loadMore,
    retry,
    cancel,
    pause,
    pruneIds,
  }
}
