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
/** Minimum spacing between visible streaming rAF flushes (~60 Hz ceiling on 120 Hz+ displays). */
export const MIN_VISIBLE_FLUSH_GAP_MS = 16
/** The longest a view that is being drawn keeps updates waiting. */
const MAX_HOLD_MS = 200

let frameId = 0
let pendingHiddenFrame = false
/** Extra minimum interval between visible flushes (e.g. power-saving); 0 uses the 60 Hz ceiling. */
let flushGap = 0
let flushedAt = 0
let lastRafFlushAt = Number.NEGATIVE_INFINITY
let inRequestFlush = false
let gapTimer: ReturnType<typeof setTimeout> | null = null
let hiddenSummaryTimer: ReturnType<typeof setTimeout> | null = null
let pendingFallbackCommit: ((summary: SessionSummary) => void) | undefined
let threadFlush: ThreadFlushFn | null = null
let summaryCommit: SummaryCommitFn | null = null
let summaryLookup: SummaryLookupFn | null = null
let visibilitySubscribed = false
let holdTimer: ReturnType<typeof setTimeout> | null = null
let heldFlush: ThreadFlushMode | null = null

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
        pendingHiddenFrame ||
        frameId !== 0 ||
        gapTimer !== null ||
        hiddenSummaryTimer !== null ||
        pendingSummaries.size > 0 ||
        pendingTurnEnded.size > 0
      ) {
        pendingHiddenFrame = false
        // What is in view first. The rest follows on the timer it has while the window is visible.
        flushFrame('frame')
      }
      return
    }
    if (frameId !== 0) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
      frameId = 0
      pendingHiddenFrame = true
    }
    if (clearGapTimer()) {
      pendingHiddenFrame = true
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

/**
 * Leaves at least `ms` between two flushes of a visible window, so that a fast stream is drawn a
 * few times a second instead of on every frame. What comes after a pause still shows at once.
 */
export function setFlushGap(ms: number): void {
  if (ms === flushGap) return
  flushGap = ms
  if (clearGapTimer()) scheduleFrameFlush()
}

function clearGapTimer(): boolean {
  if (gapTimer === null) return false
  clearTimeout(gapTimer)
  gapTimer = null
  return true
}

/**
 * Keeps the timed flushes waiting until the returned function is called, for `MAX_HOLD_MS` at most.
 * A large view, such as a session just chosen, is drawn in slices, and React starts it again from
 * nothing whenever a store changes meanwhile.
 */
export function holdFlushes(): () => void {
  if (holdTimer !== null) clearTimeout(holdTimer)
  const timer = setTimeout(release, MAX_HOLD_MS)
  function release(): void {
    if (holdTimer !== timer) return
    clearTimeout(timer)
    holdTimer = null
    const mode = heldFlush
    heldFlush = null
    if (mode === null) return
    // Once the view it waited for is painted, and not before.
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (isPageHidden()) pendingHiddenFrame = true
        else flushWhenFree(mode)
      })
    })
  }
  holdTimer = timer
  return release
}

/** `flushFrame` for a timer: while flushes are held it is made up for afterwards. */
export function flushWhenFree(mode: ThreadFlushMode): void {
  if (holdTimer === null) flushFrame(mode)
  else if (heldFlush !== 'all') heldFlush = mode
}

/** Schedules a unified animation-frame flush (visible/pinned/urgent patches plus summaries). */
export function scheduleFrameFlush(): void {
  ensureVisibilityFlush()
  if (isPageHidden()) {
    pendingHiddenFrame = true
    return
  }
  if (holdTimer !== null) {
    heldFlush ??= 'frame'
    return
  }
  if (frameId !== 0 || gapTimer !== null) return
  // Power-saving mode sleeps on a timer instead of spinning rAF; normal 60 Hz pacing rides rAF
  // directly so 60 Hz displays never miss a vsync due to setTimeout jitter.
  const wait = flushGap > MIN_VISIBLE_FLUSH_GAP_MS ? flushedAt + flushGap - performance.now() : 0
  if (wait > 0) {
    gapTimer = setTimeout(() => {
      gapTimer = null
      requestFlush()
    }, wait)
    return
  }
  requestFlush()
}

function requestFlush(): void {
  if (typeof requestAnimationFrame !== 'function') {
    flushFrame('all')
    return
  }
  const effectiveGap = Math.max(MIN_VISIBLE_FLUSH_GAP_MS, flushGap)
  inRequestFlush = true
  try {
    frameId = requestAnimationFrame((frameTime) => {
      frameId = 0
      const hasFrameTime = typeof frameTime === 'number' && Number.isFinite(frameTime)
      if (
        !inRequestFlush &&
        hasFrameTime &&
        !isPageHidden() &&
        frameTime >= lastRafFlushAt &&
        frameTime - lastRafFlushAt < effectiveGap
      ) {
        requestFlush()
        return
      }
      if (holdTimer !== null) {
        heldFlush ??= 'frame'
        return
      }
      runFlush('frame', hasFrameTime ? frameTime : Number.NEGATIVE_INFINITY)
    })
  } finally {
    inRequestFlush = false
  }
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

function runFlush(mode: ThreadFlushMode, rafTime: number): void {
  pendingHiddenFrame = false
  if (frameId !== 0) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
    frameId = 0
  }
  clearGapTimer()
  clearHiddenSummaryTimer()
  flushedAt = flushGap > MIN_VISIBLE_FLUSH_GAP_MS ? performance.now() : 0
  lastRafFlushAt = rafTime
  threadFlush?.(mode)
  flushSummaries()
}

/**
 * Synchronously flushes queued patches and summaries in strict order (patches -> summaries ->
 * turn-end callbacks). `'frame'` drains only visible/pinned/urgent thread batches so background
 * batches stay on their timer; `'all'` drains every queued thread batch.
 */
export function flushFrame(mode: ThreadFlushMode = 'all'): void {
  runFlush(mode, Number.NEGATIVE_INFINITY)
}
