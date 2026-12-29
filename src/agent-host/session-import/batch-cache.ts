// Batch-scoped lookup cache for bulk session imports (migration.apply and sessions.importBatch).
// Prevents repeated O(N*M) full disk rescans and redundant protocol listSessions pagination when
// many items miss the global discovery cache, and propagates optional cancellation into lookups.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { ListedSession } from '../connection'
import type { CachedDiscoveryEntry } from './discovery-service'

export class SessionImportCancelledError extends Error {
  constructor() {
    super('Session import cancelled')
    this.name = 'SessionImportCancelledError'
  }
}

export interface DiscoveryTargetSnapshot {
  /** All discovered sessions for one (harnessId, canonicalConfigDir), unbounded by CACHE_LIMIT. */
  byId: Map<string, CachedDiscoveryEntry>
  /** Internal/subagent session IDs confirmed on disk that cannot be natively resumed. */
  internalIds: Set<string>
}

export interface SessionImportBatchState {
  /** Single disk scan promise per (harnessId, canonicalConfigDir) for this batch. */
  diskScans: Map<string, Promise<DiscoveryTargetSnapshot | null>>
  /** Resolved disk snapshots for synchronous internal-session lookups after resolveCandidate. */
  resolvedDiskScans: Map<string, DiscoveryTargetSnapshot | null>
  /** Single paginated protocol listSessions promise per (agentId, cwdKey or '*'). */
  protocolLists: Map<string, Promise<Map<string, ListedSession>>>
  /** Agents whose global listSessions(null) failed and fell back to per-project listing. */
  listAllUnsupported: Set<string>
  /** Optional cancellation signal for stopping remaining batch work cleanly. */
  signal?: AbortSignal
}

const batchStorage = new AsyncLocalStorage<SessionImportBatchState>()

/** Returns the active batch-import cache if currently inside `withSessionImportBatch`. */
export function currentSessionImportBatch(): SessionImportBatchState | undefined {
  return batchStorage.getStore()
}

/**
 * Runs `fn` with a fresh batch-scoped lookup cache (reusing an outer batch when no separate
 * `signal` is supplied) so bulk imports scan each config folder and agent session list once.
 */
export function withSessionImportBatch<T>(
  fn: () => Promise<T>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const existing = batchStorage.getStore()
  if (existing && (!options?.signal || options.signal === existing.signal)) {
    return fn()
  }
  const state: SessionImportBatchState = {
    diskScans: new Map(),
    resolvedDiskScans: new Map(),
    protocolLists: new Map(),
    listAllUnsupported: new Set(),
    ...(options?.signal ? { signal: options.signal } : {}),
  }
  return batchStorage.run(state, fn)
}
