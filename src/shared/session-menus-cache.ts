import type { SessionView } from './thread'

/** What names a session's models: its agent, the provider it is on and its options. */
export interface SessionMenus {
  agentId: SessionView['agentId'] | null
  provider: SessionView['provider'] | null
  config: SessionView['config']
}

/** Number of cached menu entries kept once unreferenced. */
export const SESSION_MENUS_READS_KEPT = 50

/** Backoff delays (ms) for retrying failed menu reads, up to three retries. */
export const SESSION_MENUS_RETRY_DELAYS_MS = [2_000, 10_000, 60_000] as const

interface CachedRead {
  updatedAt: number | null
  menus: SessionMenus
}

interface RetryState {
  updatedAt: number | null
  retriesScheduled: number
  exhausted: boolean
  timer: unknown | null
}

export interface SessionMenusCacheOptions {
  fetch: (sessionId: string) => Promise<SessionMenus>
  onError?: (sessionId: string, error: unknown) => void
  maxEntries?: number
  retryDelaysMs?: readonly number[]
  schedule?: (callback: () => void, delayMs: number) => unknown
  cancel?: (handle: unknown) => void
}

export interface SessionMenusCache {
  get(sessionId: string): SessionMenus | null
  subscribe(sessionId: string, listener: () => void): () => void
  retain(sessionId: string): () => void
  request(sessionId: string, updatedAt: number | null): void
}

/**
 * Caches model menus read for unloaded sessions. Entries with active subscribers are never
 * evicted; failed reads keep any prior cached value and retry with bounded backoff while mounted,
 * stopping when all subscribers unmount and resetting when the session updates.
 */
export function createSessionMenusCache(options: SessionMenusCacheOptions): SessionMenusCache {
  const maxEntries = options.maxEntries ?? SESSION_MENUS_READS_KEPT
  const retryDelaysMs = options.retryDelaysMs ?? SESSION_MENUS_RETRY_DELAYS_MS
  const scheduleTimer = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
  const cancelTimer =
    options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const reads = new Map<string, CachedRead>()
  const refs = new Map<string, number>()
  const desiredUpdatedAt = new Map<string, number | null>()
  const inFlight = new Map<string, { updatedAt: number | null }>()
  const retries = new Map<string, RetryState>()
  const listeners = new Map<string, Set<() => void>>()

  const notify = (sessionId: string): void => {
    const set = listeners.get(sessionId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  const clearRetryTimer = (state: RetryState | undefined): void => {
    if (!state || state.timer === null) return
    cancelTimer(state.timer)
    state.timer = null
  }

  const clearRetry = (sessionId: string): void => {
    const state = retries.get(sessionId)
    if (!state) return
    clearRetryTimer(state)
    retries.delete(sessionId)
  }

  const evict = (): void => {
    // The oldest unreferenced read goes first: a Map keeps insertion order, and entries still used
    // by mounted components are skipped so active views never lose their model names.
    for (const id of reads.keys()) {
      if (reads.size <= maxEntries) break
      if ((refs.get(id) ?? 0) > 0) continue
      reads.delete(id)
    }
    const retryCap = Math.max(maxEntries * 4, 32)
    if (retries.size > retryCap) {
      for (const [id, state] of retries) {
        if (retries.size <= retryCap) break
        if ((refs.get(id) ?? 0) > 0 || state.timer !== null) continue
        retries.delete(id)
      }
    }
  }

  const startRead = (sessionId: string, updatedAt: number | null): void => {
    inFlight.set(sessionId, { updatedAt })
    clearRetryTimer(retries.get(sessionId))
    void options.fetch(sessionId).then(
      (menus) => {
        inFlight.delete(sessionId)
        reads.delete(sessionId)
        reads.set(sessionId, { updatedAt, menus })
        clearRetry(sessionId)
        evict()
        notify(sessionId)
        if (
          (refs.get(sessionId) ?? 0) > 0 &&
          desiredUpdatedAt.has(sessionId) &&
          desiredUpdatedAt.get(sessionId) !== updatedAt
        ) {
          startRead(sessionId, desiredUpdatedAt.get(sessionId)!)
        }
      },
      (error: unknown) => {
        inFlight.delete(sessionId)
        options.onError?.(sessionId, error)
        if ((refs.get(sessionId) ?? 0) <= 0) return
        if (desiredUpdatedAt.has(sessionId) && desiredUpdatedAt.get(sessionId) !== updatedAt) {
          clearRetry(sessionId)
          startRead(sessionId, desiredUpdatedAt.get(sessionId)!)
          return
        }
        const existing = retries.get(sessionId)
        const state: RetryState =
          existing && existing.updatedAt === updatedAt
            ? existing
            : { updatedAt, retriesScheduled: 0, exhausted: false, timer: null }
        clearRetryTimer(state)
        if (state.retriesScheduled < retryDelaysMs.length) {
          const delayMs = retryDelaysMs[state.retriesScheduled]!
          state.retriesScheduled += 1
          state.exhausted = false
          state.timer = scheduleTimer(() => {
            state.timer = null
            if ((refs.get(sessionId) ?? 0) <= 0) return
            const latest = desiredUpdatedAt.has(sessionId)
              ? desiredUpdatedAt.get(sessionId)!
              : updatedAt
            request(sessionId, latest)
          }, delayMs)
        } else {
          state.exhausted = true
        }
        retries.delete(sessionId)
        retries.set(sessionId, state)
        evict()
      },
    )
  }

  const request = (sessionId: string, updatedAt: number | null): void => {
    if (!sessionId) return
    desiredUpdatedAt.set(sessionId, updatedAt)
    const retry = retries.get(sessionId)
    if (retry && retry.updatedAt !== updatedAt) {
      clearRetry(sessionId)
    }
    if (inFlight.has(sessionId)) return
    const kept = reads.get(sessionId)
    if (kept !== undefined && kept.updatedAt === updatedAt) {
      clearRetry(sessionId)
      reads.delete(sessionId)
      reads.set(sessionId, kept)
      return
    }
    const currentRetry = retries.get(sessionId)
    if (currentRetry && currentRetry.updatedAt === updatedAt) {
      if (currentRetry.timer !== null || currentRetry.exhausted) return
    }
    startRead(sessionId, updatedAt)
  }

  return {
    get(sessionId: string): SessionMenus | null {
      if (!sessionId) return null
      return reads.get(sessionId)?.menus ?? null
    },

    subscribe(sessionId: string, listener: () => void): () => void {
      if (!sessionId) return () => {}
      let set = listeners.get(sessionId)
      if (!set) listeners.set(sessionId, (set = new Set()))
      set.add(listener)
      return () => {
        const current = listeners.get(sessionId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) listeners.delete(sessionId)
      }
    },

    retain(sessionId: string): () => void {
      if (!sessionId) return () => {}
      refs.set(sessionId, (refs.get(sessionId) ?? 0) + 1)
      const kept = reads.get(sessionId)
      if (kept) {
        reads.delete(sessionId)
        reads.set(sessionId, kept)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        const next = (refs.get(sessionId) ?? 0) - 1
        if (next > 0) {
          refs.set(sessionId, next)
          return
        }
        refs.delete(sessionId)
        desiredUpdatedAt.delete(sessionId)
        clearRetryTimer(retries.get(sessionId))
        evict()
      }
    },

    request,
  }
}
