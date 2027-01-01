// Pure helper utilities shared by the agent-host git service.

import type { GitStatus } from '@shared/git'
import type { RepositorySummaryGitPart } from './repositories'

export function createEmitter<A extends unknown[]>(onError: (error: unknown) => void) {
  const listeners = new Set<(...args: A) => void>()
  return {
    on(listener: (...args: A) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(...args: A): void {
      for (const listener of [...listeners]) {
        try {
          listener(...args)
        } catch (error) {
          onError(error)
        }
      }
    },
  }
}

export function sameStatus(a: GitStatus, b: GitStatus): boolean {
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 })
}

export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key)!
  cache.delete(key)
  cache.set(key, value)
  return value
}

export function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** Inserts an LRU entry bounded by both entry count and total estimated byte size. */
export function lruSetWithByteBudget<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  limit: number,
  maxBytes: number,
  sizeOf: (item: V) => number,
): void {
  const itemBytes = sizeOf(value)
  cache.delete(key)
  if (itemBytes > maxBytes) return
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined || oldest === key) break
    cache.delete(oldest)
  }
  let total = 0
  for (const existing of cache.values()) total += sizeOf(existing)
  while (total > maxBytes && cache.size > 1) {
    const oldest = cache.keys().next().value
    if (oldest === undefined || oldest === key) break
    const evicted = cache.get(oldest)!
    cache.delete(oldest)
    total -= sizeOf(evicted)
  }
}

export function hasObservedRefsChange(previous: GitStatus | null, next: GitStatus): boolean {
  if (previous === null) return false
  return (
    previous.head.oid !== next.head.oid ||
    previous.head.branch !== next.head.branch ||
    previous.head.detached !== next.head.detached ||
    previous.upstream?.name !== next.upstream?.name ||
    previous.upstream?.ahead !== next.upstream?.ahead ||
    previous.upstream?.behind !== next.upstream?.behind ||
    previous.lastFetchedAt !== next.lastFetchedAt ||
    previous.remote?.name !== next.remote?.name ||
    previous.remote?.url !== next.remote?.url ||
    !sameJson(previous.operation, next.operation)
  )
}

/** Whether the branch reached its upstream between two reads, as a push has it do. */
export function hasReachedUpstream(previous: GitStatus | null, next: GitStatus): boolean {
  const before = previous?.upstream ?? null
  if (previous === null || !next.upstream) return false
  if (before === null) return true
  if (before.name !== next.upstream.name) return false
  // A commit pushed at once never shows as ahead.
  const moved = next.upstream.ahead === 0 && next.head.oid !== previous.head.oid
  return moved || next.upstream.ahead < before.ahead
}

/** Returns the branch name only when HEAD points to a commit (neither detached nor unborn). */
export function committedBranch(status: GitStatus | null | undefined): string | null {
  if (!status || status.head.detached || status.head.oid === null) return null
  return status.head.branch
}

export function summaryPartFromStatus(
  status: GitStatus,
  changedCount: number,
): RepositorySummaryGitPart {
  const unborn = status.head.oid === null
  const branch = status.head.branch
  return {
    branch,
    upstream: status.upstream ? status.upstream.name : null,
    ahead: status.upstream ? status.upstream.ahead : 0,
    behind: status.upstream ? status.upstream.behind : 0,
    changed: changedCount,
    github: status.remote?.github ?? null,
    gitlab: status.remote?.gitlab ?? null,
    ...(unborn ? { unborn: true as const } : {}),
    ...(status.head.detached && status.head.oid !== null ? { detachedAt: status.head.oid } : {}),
  }
}
