// Append-only transition checks for streaming Markdown pipelines.

/**
 * Checks whether `next` is a pure append onto `prev`.
 * When upstream supplies a lineage token (shared only across `entry.appendText` updates),
 * identity of that token plus monotonic length decides in O(1); otherwise falls back to exact
 * prefix comparison.
 */
export function isAppendOnlyTransition(
  prev: string,
  next: string,
  prevLineage?: symbol,
  nextLineage?: symbol,
): boolean {
  if (prev === next && prevLineage === nextLineage) return true
  if (prevLineage !== undefined || nextLineage !== undefined) {
    return prevLineage === nextLineage && next.length >= prev.length
  }
  if (prev.length === 0) return true
  if (next.length < prev.length) return false
  if (next.length === prev.length) return next === prev
  return next.startsWith(prev)
}

export interface SmoothStreamSyncInput {
  prevTarget: string
  nextTarget: string
  displayedLen: number
  streaming: boolean
  bypassed: boolean
  prevLineage?: symbol
  nextLineage?: symbol
}

export interface SmoothStreamSyncResult {
  isAppendOnly: boolean
  syncImmediately: boolean
  effectiveLen: number
}

/** Decides whether the smooth-stream buffer should keep draining or snap immediately to `nextTarget`. */
export function resolveSmoothStreamSync(input: SmoothStreamSyncInput): SmoothStreamSyncResult {
  const isAppendOnly = isAppendOnlyTransition(
    input.prevTarget,
    input.nextTarget,
    input.prevLineage,
    input.nextLineage,
  )
  const syncImmediately =
    !isAppendOnly ||
    input.bypassed ||
    (!input.streaming && input.displayedLen >= input.prevTarget.length)
  const effectiveLen = syncImmediately
    ? input.nextTarget.length
    : Math.min(input.displayedLen, input.nextTarget.length)
  return { isAppendOnly, syncImmediately, effectiveLen }
}
