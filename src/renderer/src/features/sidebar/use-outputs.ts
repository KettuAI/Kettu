import { useEffect, useState, useSyncExternalStore } from 'react'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import { host } from '@renderer/lib/host'

const NONE: SessionOutputs = { artifacts: [], references: [], reply: null, turnMs: null }

// 最近访问会话的产物摘要缓存，限制上限为 LRU 80 项，防止 500+ 会话下无限增长。
const MAX_KEPT_OUTPUTS = 80
const kept = new Map<string, { updatedAt: number; revision: number; outputs: SessionOutputs }>()
const inFlight = new Map<string, Promise<SessionOutputs>>()
const revisionBySession = new Map<string, number>()

function rememberOutputs(
  id: string,
  entry: { updatedAt: number; revision: number; outputs: SessionOutputs },
): void {
  kept.delete(id)
  kept.set(id, entry)
  while (kept.size > MAX_KEPT_OUTPUTS) {
    const oldest = kept.keys().next().value
    if (oldest === undefined) break
    kept.delete(oldest)
  }
}
const listeners = new Set<() => void>()
let cacheEpoch = 0

function notify(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Clears cached session output summaries (e.g. after switching accounts). */
export function clearSessionOutputsCache(): void {
  cacheEpoch += 1
  kept.clear()
  inFlight.clear()
  revisionBySession.clear()
  notify()
}

/**
 * Marks one session's cached outputs stale and triggers mounted readers (board & sidebar)
 * to revalidate while keeping the last known outputs visible until the fresh response arrives.
 */
export function invalidateSessionOutputs(sessionId: string): void {
  if (!sessionId) return
  const prefix = `${sessionId}:`
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key)
  }
  revisionBySession.set(sessionId, (revisionBySession.get(sessionId) ?? 0) + 1)
  if (revisionBySession.size > MAX_KEPT_OUTPUTS * 4) {
    for (const old of revisionBySession.keys()) {
      if (revisionBySession.size <= MAX_KEPT_OUTPUTS * 2) break
      if (!kept.has(old)) revisionBySession.delete(old)
    }
  }
  notify()
}

/**
 * Preloads a session's outputs before its hover card opens. Idempotent and deduplicates concurrent
 * requests for the same session version (`id:updatedAt:revision`).
 */
export function prefetchOutputs(
  summary: Pick<SessionSummary, 'id' | 'updatedAt'>,
): Promise<SessionOutputs> {
  const { id, updatedAt } = summary
  if (!id) return Promise.resolve(NONE)

  const rev = revisionBySession.get(id) ?? 0
  const stored = kept.get(id)
  if (stored && stored.updatedAt === updatedAt && stored.revision === rev) {
    return Promise.resolve(stored.outputs)
  }

  const key = `${id}:${updatedAt}:${rev}`
  const existing = inFlight.get(key)
  if (existing) return existing

  const epoch = cacheEpoch
  const pending = host('sessions.outputs', { sessionId: id }).then(
    (outputs) => {
      if (inFlight.get(key) === pending) inFlight.delete(key)
      if (cacheEpoch === epoch && (revisionBySession.get(id) ?? 0) === rev) {
        const current = kept.get(id)
        if (
          !current ||
          rev > current.revision ||
          (rev === current.revision && updatedAt >= current.updatedAt)
        ) {
          rememberOutputs(id, { updatedAt, revision: rev, outputs })
        }
      }
      return outputs
    },
    // A host that did not answer leaves the card its title and state without caching the failure.
    () => {
      if (inFlight.get(key) === pending) inFlight.delete(key)
      return NONE
    },
  )
  inFlight.set(key, pending)
  return pending
}

/**
 * What the session made, from its host. Returns `null` before the session has loaded once,
 * and keeps the last known outputs for the same `sessionId` while revalidating after `updatedAt`
 * or `revision` changes.
 */
export function useOutputs(summary: SessionSummary | null | undefined): SessionOutputs | null {
  const id = summary?.id ?? ''
  const updatedAt = summary?.updatedAt ?? 0
  const epoch = useSyncExternalStore(
    subscribe,
    () => cacheEpoch,
    () => 0,
  )
  const revision = useSyncExternalStore(
    subscribe,
    () => (id ? (revisionBySession.get(id) ?? 0) : 0),
    () => 0,
  )
  const [read, setRead] = useState<{ key: string; outputs: SessionOutputs } | null>(null)
  const key = `${epoch}:${id}:${updatedAt}:${revision}`
  const stored = id ? kept.get(id) : undefined
  const cached =
    stored && stored.updatedAt === updatedAt && stored.revision === revision ? stored.outputs : null

  useEffect(() => {
    if (!id || cached !== null) return
    let live = true
    void prefetchOutputs({ id, updatedAt }).then((outputs) => {
      if (live) {
        setRead((prev) => (prev?.key === key && prev.outputs === outputs ? prev : { key, outputs }))
      }
    })
    return () => {
      live = false
    }
  }, [id, updatedAt, key, cached])

  if (!id) return null
  if (cached !== null) return cached
  if (stored) return stored.outputs
  return read?.key === key ? read.outputs : null
}
