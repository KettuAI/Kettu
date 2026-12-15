// Coalesces session.patches and session.summary updates arriving within one animation frame so
// patches, summaries, and turn-end callbacks always commit in strict order without tearing.

import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'

export type ThreadFlushMode = 'frame' | 'all'

type ThreadFlushFn = (mode: ThreadFlushMode) => void
type SummaryCommitFn = (summaries: readonly SessionSummary[]) => void
type SummaryLookupFn = (id: string) => SessionSummary | undefined
type TurnEndedFn = (summary: SessionSummary) => void

/** Short timer for batching session.summary bursts while the page is hidden and rAF is paused. */
const HIDDEN_SUMMARY_FLUSH_MS = 100

let frameId = 0
let hiddenSummaryTimer: ReturnType<typeof setTimeout> | null = null
let pendingFallbackCommit: ((summary: SessionSummary) => void) | undefined
let threadFlush: ThreadFlushFn | null = null
let summaryCommit: SummaryCommitFn | null = null
let summaryLookup: SummaryLookupFn | null = null
let visibilitySubscribed = false

const pendingSummaries = new Map<string, SessionSummary>()
const pendingTurnEnded = new Map<string, { summary: SessionSummary; callback: TurnEndedFn }>()

function clearHiddenSummaryTimer(): void {
  if (hiddenSummaryTimer !== null) {
    clearTimeout(hiddenSummaryTimer)
    hiddenSummaryTimer = null
  }
}

function scheduleHiddenSummaryFlush(): void {
  if (hiddenSummaryTimer !== null) return
  hiddenSummaryTimer = setTimeout(() => {
    hiddenSummaryTimer = null
    const fallback = pendingFallbackCommit
    pendingFallbackCommit = undefined
    flushSummaries(fallback)
  }, HIDDEN_SUMMARY_FLUSH_MS)
}

function ensureVisibilityFlush(): void {
  if (visibilitySubscribed) return
  visibilitySubscribed = true
  // Flush queued frames as soon as the window becomes visible, and batch summaries with a short
  // timer if the window hides while summaries are still pending for a paused rAF.
  subscribePageVisibility((hidden) => {
    if (!hidden) {
      if (
        frameId !== 0 ||
        hiddenSummaryTimer !== null ||
        pendingSummaries.size > 0 ||
        pendingTurnEnded.size > 0
      ) {
        flushFrame('all')
      }
      return
    }
    if (pendingSummaries.size > 0 || pendingTurnEnded.size > 0) {
      scheduleHiddenSummaryFlush()
    }
  })
}

/** Registers the thread-patch flush callback invoked during frame and background flushes. */
export function registerThreadFrameFlush(fn: ThreadFlushFn): void {
  threadFlush = fn
}

/** Registers the session-summary batch commit and current-summary lookup callbacks. */
export function registerSummaryFrameHandlers(
  commit: SummaryCommitFn,
  lookup: SummaryLookupFn,
): void {
  summaryCommit = commit
  summaryLookup = lookup
}

/** Schedules a unified animation-frame flush (visible/pinned/urgent patches plus summaries). */
export function scheduleFrameFlush(): void {
  ensureVisibilityFlush()
  if (frameId !== 0) return
  if (typeof requestAnimationFrame !== 'function') {
    flushFrame('all')
    return
  }
  frameId = requestAnimationFrame(() => {
    frameId = 0
    flushFrame('frame')
  })
}

/**
 * Enqueues a `session.summary` update:
 * - Deduplicates per session within the batch while tracking every running -> non-running turn-end
 *   transition in chronological order.
 * - Batches on rAF while visible, batches on a short timer while the page is hidden, and commits
 *   synchronously in non-rAF environments (such as unit tests).
 */
export function enqueueSessionSummary(
  summary: SessionSummary,
  onTurnEnded?: TurnEndedFn,
  fallbackCommit?: (summary: SessionSummary) => void,
  fallbackLookup?: SummaryLookupFn,
): void {
  const lookup = fallbackLookup ?? summaryLookup
  const prev = pendingSummaries.get(summary.id) ?? lookup?.(summary.id)
  if (onTurnEnded && prev && isActivelyRunning(prev) && !isActivelyRunning(summary)) {
    pendingTurnEnded.delete(summary.id)
    pendingTurnEnded.set(summary.id, { summary, callback: onTurnEnded })
  }
  pendingSummaries.set(summary.id, summary)

  if (typeof requestAnimationFrame !== 'function') {
    flushSummaries(fallbackCommit)
    return
  }
  ensureVisibilityFlush()
  if (isPageHidden()) {
    if (fallbackCommit) pendingFallbackCommit = fallbackCommit
    scheduleHiddenSummaryFlush()
    return
  }
  scheduleFrameFlush()
}

/** Drops any pending summary and turn-end callback for `sessionId` before optimistic updates. */
export function cancelPendingSummary(sessionId: string): void {
  pendingSummaries.delete(sessionId)
  pendingTurnEnded.delete(sessionId)
  if (pendingSummaries.size === 0 && pendingTurnEnded.size === 0) {
    clearHiddenSummaryTimer()
    pendingFallbackCommit = undefined
  }
}

/** Drops pending summaries matching `predicate` before a host-wide `setAll` replacement. */
export function cancelPendingSummariesWhere(predicate: (summary: SessionSummary) => boolean): void {
  for (const [id, summary] of pendingSummaries) {
    if (predicate(summary)) {
      pendingSummaries.delete(id)
      pendingTurnEnded.delete(id)
    }
  }
  if (pendingSummaries.size === 0 && pendingTurnEnded.size === 0) {
    clearHiddenSummaryTimer()
    pendingFallbackCommit = undefined
  }
}

function flushSummaries(fallbackCommit?: (summary: SessionSummary) => void): void {
  clearHiddenSummaryTimer()
  const fallback = fallbackCommit ?? pendingFallbackCommit
  pendingFallbackCommit = undefined
  if (pendingSummaries.size === 0 && pendingTurnEnded.size === 0) return
  const summaries = [...pendingSummaries.values()]
  const ended = [...pendingTurnEnded.values()]
  pendingSummaries.clear()
  pendingTurnEnded.clear()

  if (summaries.length > 0) {
    if (summaryCommit) {
      summaryCommit(summaries)
    } else if (fallback) {
      for (const summary of summaries) fallback(summary)
    }
  }
  for (const item of ended) {
    item.callback(item.summary)
  }
}

/**
 * Synchronously flushes queued patches and summaries in strict order (patches -> summaries ->
 * turn-end callbacks). `'frame'` drains only visible/pinned/urgent thread batches so background
 * batches stay on their timer; `'all'` drains every queued thread batch.
 */
export function flushFrame(mode: ThreadFlushMode = 'all'): void {
  if (frameId !== 0) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
    frameId = 0
  }
  clearHiddenSummaryTimer()
  threadFlush?.(mode)
  flushSummaries()
}
