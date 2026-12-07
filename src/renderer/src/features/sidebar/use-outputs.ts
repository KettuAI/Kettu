import { useEffect, useState, useSyncExternalStore } from 'react'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import {
  createConcurrencyQueue,
  type QueuePriority,
  type QueueTask,
} from '@renderer/lib/async-queue'
import { host } from '@renderer/lib/host'

const NONE: SessionOutputs = { artifacts: [], references: [], reply: null, turnMs: null }

// 最近访问会话的产物摘要缓存，限制上限为 LRU 80 项，防止 500+ 会话下无限增长。
const MAX_KEPT_OUTPUTS = 80
// 限制同时打向 Agent Host / threads.db 的 sessions.outputs 并发数，避免总览页批量挂载时引发 IPC 风暴。
const MAX_CONCURRENT_OUTPUTS = 4

interface InFlightEntry {
  promise: Promise<SessionOutputs>
  task: QueueTask<SessionOutputs>
  /** 当前挂载中且等待该结果的组件数量。 */
  consumers: number
  /** 是否被显式 prefetchOutputs 固定（不可因单个组件卸载而取消）。 */
  pinned: boolean
}

const outputsQueue = createConcurrencyQueue(MAX_CONCURRENT_OUTPUTS)
const kept = new Map<string, { updatedAt: number; revision: number; outputs: SessionOutputs }>()
const inFlight = new Map<string, InFlightEntry>()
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
  outputsQueue.clearPending()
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
  for (const [key, entry] of inFlight.entries()) {
    if (key.startsWith(prefix)) {
      entry.task.cancelIfQueued()
      inFlight.delete(key)
    }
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

function requestOutputs(
  summary: Pick<SessionSummary, 'id' | 'updatedAt'>,
  options: { priority: QueuePriority; pinned: boolean },
): { key: string | null; entry: InFlightEntry | null; promise: Promise<SessionOutputs> } {
  const { id, updatedAt } = summary
  if (!id) return { key: null, entry: null, promise: Promise.resolve(NONE) }

  const rev = revisionBySession.get(id) ?? 0
  const stored = kept.get(id)
  if (stored && stored.updatedAt === updatedAt && stored.revision === rev) {
    return { key: null, entry: null, promise: Promise.resolve(stored.outputs) }
  }

  const key = `${id}:${updatedAt}:${rev}`
  const existing = inFlight.get(key)
  if (existing) {
    if (options.priority === 'high') existing.task.promote()
    if (options.pinned) existing.pinned = true
    else existing.consumers += 1
    return { key, entry: existing, promise: existing.promise }
  }

  const epoch = cacheEpoch
  const task = outputsQueue.enqueue<SessionOutputs>(
    () =>
      host('sessions.outputs', { sessionId: id }).then(
        (outputs) => {
          if (inFlight.get(key)?.task === task) inFlight.delete(key)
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
          if (inFlight.get(key)?.task === task) inFlight.delete(key)
          return NONE
        },
      ),
    { priority: options.priority, hasFallback: true, fallback: NONE },
  )

  const entry: InFlightEntry = {
    promise: task.promise,
    task,
    consumers: options.pinned ? 0 : 1,
    pinned: options.pinned,
  }
  inFlight.set(key, entry)
  return { key, entry, promise: entry.promise }
}

/**
 * Preloads a session's outputs before its hover card opens. Idempotent and deduplicates concurrent
 * requests for the same session version (`id:updatedAt:revision`).
 */
export function prefetchOutputs(
  summary: Pick<SessionSummary, 'id' | 'updatedAt'>,
  options?: { priority?: QueuePriority },
): Promise<SessionOutputs> {
  return requestOutputs(summary, {
    priority: options?.priority ?? 'high',
    pinned: true,
  }).promise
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
    const req = requestOutputs({ id, updatedAt }, { priority: 'normal', pinned: false })
    void req.promise.then((outputs) => {
      if (live) {
        setRead((prev) => (prev?.key === key && prev.outputs === outputs ? prev : { key, outputs }))
      }
    })
    return () => {
      live = false
      // 卸载时若该会话仍在排队尚未发出且无其他挂载消费者，立即从等待队列取消，避免离开总览页后空跑查询。
      if (req.entry) {
        req.entry.consumers = Math.max(0, req.entry.consumers - 1)
        if (req.entry.consumers === 0 && !req.entry.pinned && req.entry.task.cancelIfQueued()) {
          if (req.key && inFlight.get(req.key) === req.entry) inFlight.delete(req.key)
        }
      }
    }
  }, [id, updatedAt, key, cached])

  if (!id) return null
  if (cached !== null) return cached
  if (stored) return stored.outputs
  return read?.key === key ? read.outputs : null
}
