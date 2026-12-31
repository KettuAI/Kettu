// Keeps the pull requests and issues a window shows current with tiered cadence:
// active board references refresh within 30s-60s, while non-board references stay heavily cached.

import { classifyReferenceErrorMessage } from '@shared/git'
import { because } from '../spawn-counts'

/** How often an open reference pinned on the board is read again when checks are pending or just shown. */
export const BOARD_REFERENCE_PENDING_MS = 30_000
/** How often an open steady-state reference pinned on the board is read again. */
export const BOARD_REFERENCE_REFRESH_MS = 60_000
/** How often a non-board open reference that stays watched is read again (heavy cache tier). */
export const REFERENCE_REFRESH_MS = 5 * 60_000
/** A non-board reference watched again is read at once when its last read is older than this. */
export const REFERENCE_SHOWN_MS = 5 * 60_000
/** Minimum age before an explicit focus/visibility/reconnect re-sync re-reads a non-board live ref. */
export const REFERENCE_RESYNC_MS = 30_000
/** The most references one subscriber has watched; the rest are ignored. */
export const MAX_WATCHED_REFERENCES = 60

const TICK_MS = 15_000
const TRANSIENT_RETRY_STEPS_MS = [3_000, 10_000, 30_000, 60_000] as const
const RETRY_BOARD_MS = 30_000
const RETRY_MS = 60_000
const RETRY_MAX_MS = 30 * 60_000

function isTransientReferenceError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    if ('data' in error) {
      const data = (error as { data?: unknown }).data
      if (typeof data === 'object' && data !== null && 'reason' in data) {
        const reason = (data as { reason?: unknown }).reason
        if (typeof reason === 'string') return reason === 'network' || reason === 'timeout'
      }
    }
    if ('code' in error && (error as { code?: unknown }).code === 'timeout') {
      return true
    }
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message !== '' && classifyReferenceErrorMessage(message) === 'network'
}

function failureBackoffMs(count: number, isBoard: boolean, transient: boolean): number {
  if (transient) {
    const step = TRANSIENT_RETRY_STEPS_MS[count - 1]
    if (step !== undefined) return step
    const tailBase = TRANSIENT_RETRY_STEPS_MS[TRANSIENT_RETRY_STEPS_MS.length - 1]!
    return Math.min(tailBase * 2 ** (count - TRANSIENT_RETRY_STEPS_MS.length), RETRY_MAX_MS)
  }
  const base = isBoard ? RETRY_BOARD_MS : RETRY_MS
  return Math.min(base * 2 ** (count - 1), RETRY_MAX_MS)
}

export interface ReferenceWatchDeps {
  now: () => number
  /** When a reference was last read, whether it can still change, and whether checks are pending. */
  cached: (url: string) => { at: number; live: boolean; pending?: boolean } | undefined
  /** Reads a reference; `fresh` bypasses general caching for due board or explicit refreshes. */
  read: (url: string, fresh?: boolean) => Promise<unknown>
  /** Whether nobody can see the subscriber for now, so nothing is read again for it. */
  isResting?: (subscriberId: string) => boolean
}

export interface ReferenceWatchOptions {
  /** Re-read stale non-board live references (window focus, tab visibility, reconnect). */
  refresh?: boolean
}

export interface ReferenceWatcher {
  /** Replaces what a subscriber shows; an empty list releases it. */
  watch(
    subscriberId: string,
    urls: readonly string[],
    boardUrls?: readonly string[],
    options?: ReferenceWatchOptions,
  ): void
  /** Forces an immediate fresh read of currently watched live references (or `urls` when given). */
  refreshLive(urls?: readonly string[]): void
  /** Reads what grew stale while the subscriber rested. */
  resume(subscriberId: string): void
  watchers(url: string): string[]
  release(subscriberId: string): void
  stop(): void
}

interface SweepRequest {
  onShown: boolean
  refresh: boolean
  force: boolean
  targets: Set<string> | null
}

function mergeTargets(a: Set<string> | null, b: Set<string> | null): Set<string> | null {
  if (a === null || b === null) return null
  return new Set([...a, ...b])
}

export function createReferenceWatcher(deps: ReferenceWatchDeps): ReferenceWatcher {
  const subscribers = new Map<string, { all: string[]; board: Set<string> }>()
  const failures = new Map<string, { count: number; retryAt: number }>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let timerAt = Infinity
  let sweeping = false
  let pendingSweep: SweepRequest | null = null

  function watched(): { all: string[]; board: Set<string> } {
    const board = new Set<string>()
    const seen = new Set<string>()
    for (const [subscriberId, entry] of subscribers) {
      if (deps.isResting?.(subscriberId)) continue
      for (const url of entry.board) board.add(url)
      for (const url of entry.all) seen.add(url)
    }
    // Sweep board-pinned references ahead of heavily-cached background ones.
    const prioritized = [...seen].sort((a, b) => Number(board.has(b)) - Number(board.has(a)))
    return { all: prioritized, board }
  }

  function isDue(
    url: string,
    isBoard: boolean,
    req: SweepRequest,
    entry: { at: number; live: boolean; pending?: boolean } | undefined,
  ): boolean {
    const failed = failures.get(url)
    if (failed && deps.now() < failed.retryAt) return false
    if (!entry) return true
    if (!entry.live) return false
    if (req.force) return true
    const minAge = isBoard
      ? req.onShown || entry.pending
        ? BOARD_REFERENCE_PENDING_MS
        : BOARD_REFERENCE_REFRESH_MS
      : req.refresh
        ? REFERENCE_RESYNC_MS
        : req.onShown
          ? REFERENCE_SHOWN_MS
          : REFERENCE_REFRESH_MS
    return deps.now() - entry.at >= minAge
  }

  function noteFailure(url: string, isBoard: boolean, error: unknown): void {
    const count = (failures.get(url)?.count ?? 0) + 1
    const delay = failureBackoffMs(count, isBoard, isTransientReferenceError(error))
    failures.set(url, { count, retryAt: deps.now() + delay })
  }

  function queueSweep(next: SweepRequest): void {
    if (sweeping) {
      pendingSweep = pendingSweep
        ? {
            onShown: pendingSweep.onShown || next.onShown,
            refresh: pendingSweep.refresh || next.refresh,
            force: pendingSweep.force || next.force,
            targets: mergeTargets(pendingSweep.targets, next.targets),
          }
        : next
      return
    }
    void runSweep(next)
  }

  // One read at a time, so a long list never opens many gh processes at once.
  async function runSweep(req: SweepRequest): Promise<void> {
    if (sweeping) return
    sweeping = true
    try {
      const { all, board } = watched()
      const activeSet = new Set(all)
      for (const url of failures.keys()) if (!activeSet.has(url)) failures.delete(url)
      for (const url of all) {
        if (subscribers.size === 0) break
        if (req.targets !== null && !req.targets.has(url)) continue
        const isBoard = board.has(url)
        const cached = deps.cached(url)
        if (!isDue(url, isBoard, req, cached)) continue
        try {
          await deps.read(url, isBoard || req.refresh || req.force)
          failures.delete(url)
        } catch (error) {
          noteFailure(url, isBoard, error)
        }
      }
    } finally {
      sweeping = false
      if (subscribers.size > 0) {
        const next = pendingSweep
        pendingSweep = null
        if (next) void runSweep(next)
        else arm()
      } else {
        pendingSweep = null
      }
    }
  }

  function nextTickDelayMs(): number {
    const now = deps.now()
    let delay = TICK_MS
    for (const entry of failures.values()) {
      const untilRetry = entry.retryAt - now
      if (untilRetry < delay) delay = Math.max(1, untilRetry)
    }
    return delay
  }

  function arm(): void {
    if (subscribers.size === 0) return
    const delay = nextTickDelayMs()
    const targetAt = deps.now() + delay
    if (timer !== null && timerAt <= targetAt) return
    if (timer !== null) clearTimeout(timer)
    timerAt = targetAt
    timer = setTimeout(() => {
      timer = null
      timerAt = Infinity
      const sweep = { onShown: false, refresh: false, force: false, targets: null }
      because('timer', () => queueSweep(sweep))
    }, delay)
    timer.unref()
  }

  function pausePolling(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
    timerAt = Infinity
    pendingSweep = null
    // Drop expired backoff entries while preserving active backoffs across brief 1->0->1 toggles.
    const now = deps.now()
    for (const [url, entry] of failures) {
      if (now >= entry.retryAt) failures.delete(url)
    }
  }

  function stop(): void {
    subscribers.clear()
    failures.clear()
    pendingSweep = null
    if (timer !== null) clearTimeout(timer)
    timer = null
    timerAt = Infinity
  }

  return {
    watch(subscriberId, urls, boardUrls = [], options) {
      const boardSet = new Set(boardUrls)
      const next = [...new Set([...urls, ...boardUrls])].slice(0, MAX_WATCHED_REFERENCES)
      const cappedBoard = new Set([...boardSet].filter((url) => next.includes(url)))
      if (next.length === 0) subscribers.delete(subscriberId)
      else subscribers.set(subscriberId, { all: next, board: cappedBoard })
      if (subscribers.size === 0) {
        pausePolling()
        return
      }
      arm()
      queueSweep({
        onShown: true,
        refresh: options?.refresh === true,
        force: false,
        targets: null,
      })
    },
    refreshLive(urls) {
      if (subscribers.size === 0) return
      const targets = urls === undefined ? null : new Set(urls)
      if (targets !== null && targets.size === 0) return
      queueSweep({ onShown: false, refresh: false, force: true, targets })
    },
    resume(subscriberId) {
      const targets = new Set(subscribers.get(subscriberId)?.all)
      if (targets.size > 0) queueSweep({ onShown: true, refresh: true, force: false, targets })
    },
    watchers(url) {
      return [...subscribers].filter(([, entry]) => entry.all.includes(url)).map(([id]) => id)
    },
    release(subscriberId) {
      if (!subscribers.delete(subscriberId)) return
      if (subscribers.size === 0) pausePolling()
    },
    stop,
  }
}
