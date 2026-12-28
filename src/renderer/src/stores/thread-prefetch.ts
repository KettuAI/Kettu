import { isHostOnline } from '@shared/remote/hosts'
import {
  KEEP_PREFETCHED_DESKTOP,
  KEEP_PREFETCHED_WEB,
  MAX_CONCURRENT_PREFETCHES,
  planPrefetchEvictions,
  shouldStartSessionPrefetch,
} from '@shared/thread-prefetch'
import { sessionHost } from '@renderer/lib/host'
import { otherHosts, useHostsStore } from './hosts'
import { useWebHostStore } from './web-host'

export interface ThreadPrefetchDeps {
  isWeb: () => boolean
  isTracked: (sessionId: string) => boolean
  isPinned: (sessionId: string) => boolean
  hasLiveViewer: (sessionId: string) => boolean
  replicaStatus: (sessionId: string) => 'loading' | 'ready' | 'error' | null
  hasInFlightSnapshot: (sessionId: string) => boolean
  startFetch: (sessionId: string) => Promise<void>
  evictReplica: (sessionIds: ReadonlySet<string>) => void
}

/** Checks whether the host owning `sessionId` is currently online for speculative prefetching. */
export function isPrefetchHostOnline(sessionId: string, web: boolean): boolean {
  const hostId = sessionHost(sessionId)
  if (hostId === null) {
    return web ? isHostOnline(useWebHostStore.getState().host?.connection) : true
  }
  const remote = otherHosts(useHostsStore.getState()).find((item) => item.id === hostId)
  return isHostOnline(remote?.connection)
}

/**
 * Isolated LRU pool for speculative sidebar session prefetches.
 * Keeps prefetched replicas completely separate from `watched`, `observed`, and `pinned`
 * so hovering or pressing sidebar rows never steals focus or evicts active conversations.
 */
export function createThreadPrefetcher(deps: ThreadPrefetchDeps) {
  const prefetched: string[] = []
  const inFlight = new Set<string>()

  const limit = (): number => (deps.isWeb() ? KEEP_PREFETCHED_WEB : KEEP_PREFETCHED_DESKTOP)

  const touch = (sessionId: string): void => {
    const idx = prefetched.indexOf(sessionId)
    if (idx >= 0) prefetched.splice(idx, 1)
    prefetched.push(sessionId)
  }

  const dropOverflow = (): void => {
    const dropped = planPrefetchEvictions(
      prefetched,
      limit(),
      (id) =>
        inFlight.has(id) ||
        deps.isTracked(id) ||
        deps.isPinned(id) ||
        deps.hasLiveViewer(id) ||
        deps.hasInFlightSnapshot(id),
    )
    if (dropped.size === 0) return
    for (let i = prefetched.length - 1; i >= 0; i--) {
      if (dropped.has(prefetched[i]!)) prefetched.splice(i, 1)
    }
    deps.evictReplica(dropped)
  }

  const take = (sessionId: string): boolean => {
    const idx = prefetched.indexOf(sessionId)
    if (idx < 0) return false
    prefetched.splice(idx, 1)
    return true
  }

  const isPrefetchOnly = (sessionId: string): boolean =>
    prefetched.includes(sessionId) && !deps.isTracked(sessionId) && !deps.isPinned(sessionId)

  const forget = (sessionId: string): void => {
    take(sessionId)
    inFlight.delete(sessionId)
  }

  const evictMatching = (only?: (sessionId: string) => boolean): void => {
    const dropped = new Set<string>()
    for (let i = prefetched.length - 1; i >= 0; i--) {
      const id = prefetched[i]!
      if (only && !only(id)) continue
      prefetched.splice(i, 1)
      inFlight.delete(id)
      if (!deps.isTracked(id) && !deps.isPinned(id)) dropped.add(id)
    }
    if (dropped.size > 0) deps.evictReplica(dropped)
  }

  const prefetch = (sessionId: string): Promise<void> => {
    const decision = shouldStartSessionPrefetch({
      sessionId,
      hostOnline: isPrefetchHostOnline(sessionId, deps.isWeb()),
      isTracked: deps.isTracked(sessionId) || deps.isPinned(sessionId),
      replicaStatus: deps.replicaStatus(sessionId),
      hasInFlightSnapshot: deps.hasInFlightSnapshot(sessionId) || inFlight.has(sessionId),
      inFlightPrefetches: inFlight.size,
      maxConcurrent: MAX_CONCURRENT_PREFETCHES,
    })
    if (decision === 'skip') return Promise.resolve()
    if (decision === 'touch') {
      if (prefetched.includes(sessionId)) touch(sessionId)
      return Promise.resolve()
    }
    touch(sessionId)
    inFlight.add(sessionId)
    return deps.startFetch(sessionId).finally(() => {
      inFlight.delete(sessionId)
      dropOverflow()
    })
  }

  return { prefetch, take, isPrefetchOnly, forget, evictMatching }
}
