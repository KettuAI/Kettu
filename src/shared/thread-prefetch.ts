// Pure policy helpers for speculative sidebar session snapshot prefetching.

/** Maximum concurrent in-flight speculative session snapshot prefetches. */
export const MAX_CONCURRENT_PREFETCHES = 2
/** Maximum idle prefetched replicas retained outside watched/observed/pinned pools on desktop. */
export const KEEP_PREFETCHED_DESKTOP = 4
/** Maximum idle prefetched replicas retained on web clients. */
export const KEEP_PREFETCHED_WEB = 1
/**
 * Hover dwell time before speculatively prefetching a sidebar session snapshot.
 * Fast cursor sweeps across rows cancel before this delay fires, while pausing on a row
 * warms the snapshot ahead of a click.
 */
export const HOVER_SESSION_PREFETCH_DELAY_MS = 85

export interface PointerDownPrefetchEvent {
  pointerType?: string
  button?: number
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}

/**
 * Whether a `pointerdown` event represents a normal primary-button press that is about to open
 * the row's session (excluding touch, context menus, and modifier-assisted multi-select).
 */
export function shouldPrefetchOnPointerDown(event: PointerDownPrefetchEvent): boolean {
  if (event.pointerType === 'touch') return false
  if (event.button !== undefined && event.button !== 0) return false
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  return true
}

export interface SessionPrefetchDecisionInput {
  sessionId: string
  hostOnline: boolean
  isTracked: boolean
  replicaStatus: 'loading' | 'ready' | 'error' | null
  hasInFlightSnapshot: boolean
  inFlightPrefetches: number
  maxConcurrent?: number
}

/**
 * Decides whether a speculative session prefetch should issue an RPC now.
 * Ready, already loading, in-flight, tracked, offline-host, or over-concurrency requests skip.
 */
export function shouldStartSessionPrefetch(
  input: SessionPrefetchDecisionInput,
): 'start' | 'touch' | 'skip' {
  if (!input.sessionId) return 'skip'
  if (input.replicaStatus === 'ready') return input.isTracked ? 'skip' : 'touch'
  if (input.replicaStatus === 'loading' || input.hasInFlightSnapshot) return 'skip'
  if (input.isTracked) return 'skip'
  if (!input.hostOnline) return 'skip'
  const cap = input.maxConcurrent ?? MAX_CONCURRENT_PREFETCHES
  if (input.inFlightPrefetches >= cap) return 'skip'
  return 'start'
}

/**
 * Picks oldest prefetched-only sessions to evict beyond `limit`, never touching protected
 * (`watched`, `observed`, `pinned`, or still in-flight) sessions.
 */
export function planPrefetchEvictions(
  prefetched: readonly string[],
  limit: number,
  isProtected: (sessionId: string) => boolean,
): Set<string> {
  const dropped = new Set<string>()
  const safeLimit = Math.max(0, limit)
  let excess = prefetched.length - safeLimit
  if (excess <= 0) return dropped
  for (const id of prefetched) {
    if (excess <= 0) break
    if (isProtected(id)) continue
    dropped.add(id)
    excess--
  }
  return dropped
}
