/**
 * Idle-settling virtualization policy for long session threads.
 *
 * Active wheel/trackpad scrolling never unmounts mounted items during contiguous motion
 * (preventing mid-scroll React + Markdown/Shiki unmount/remount storms). Instead:
 * - While scrolling, if the viewport approaches previously virtualized placeholders, the mounted
 *   range expands (with a lookahead buffer) unless total mounted items exceed a safety cap or the
 *   scroll jumps over an unmounted gap.
 * - A thread that is scrolled without a pause mounts every item it passes, so past twice the cap the
 *   far ones are evicted at once.
 * - After scrolling settles (idle debounce), items far outside the viewport are measured once and
 *   evicted to exact-height placeholders to keep DOM and heap bounded.
 */

export interface ThreadWindowConfig {
  /** Minimum rendered item count before virtualization activates. */
  windowThreshold: number
  /** Mounted items kept on each side of the visible range when evicting while idle. */
  overscanItems: number
  /** Lookahead items mounted ahead of the visible range during active scrolling. */
  expandBufferItems: number
  /** Hard ceiling on simultaneously mounted items during fast full-thread scrubs. */
  hardCapMounted: number
  /** Tail items pinned permanently mounted for smooth live streaming and bottom anchoring. */
  pinTail: number
  /** Minimum boundary delta before replacing an existing window during idle eviction. */
  hysteresis: number
  /** Quiet period after the last scroll event before evicting off-screen items. */
  idleEvictMs: number
}

export const DESKTOP_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 120,
  overscanItems: 40,
  expandBufferItems: 20,
  hardCapMounted: 180,
  pinTail: 10,
  hysteresis: 8,
  idleEvictMs: 350,
}

/** Tighter virtualization tier for desktop 2-3 pane splits so off-screen items evict sooner. */
export const DESKTOP_SPLIT_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 64,
  overscanItems: 24,
  expandBufferItems: 14,
  hardCapMounted: 110,
  pinTail: 10,
  hysteresis: 6,
  idleEvictMs: 320,
}

/** Compact virtualization tier for desktop 4+ pane grids to cap combined DOM across panes. */
export const DESKTOP_GRID_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 44,
  overscanItems: 16,
  expandBufferItems: 10,
  hardCapMounted: 76,
  pinTail: 8,
  hysteresis: 4,
  idleEvictMs: 280,
}

export const WEB_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 64,
  overscanItems: 28,
  expandBufferItems: 14,
  hardCapMounted: 140,
  pinTail: 10,
  hysteresis: 4,
  idleEvictMs: 300,
}

/** Selects the virtualization window config for the current runtime and split pane count. */
export function windowConfigForPanes(paneCount: number, web: boolean): ThreadWindowConfig {
  if (web) return WEB_WINDOW_CONFIG
  if (paneCount >= 4) return DESKTOP_GRID_WINDOW_CONFIG
  if (paneCount >= 2) return DESKTOP_SPLIT_WINDOW_CONFIG
  return DESKTOP_WINDOW_CONFIG
}

export interface IndexRange {
  start: number
  end: number
}

export interface VisibleEstimateInput {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  shownFrom: number
  totalItems: number
  /**
   * Optional per-item height lookup (measured placeholder height or estimated height) for indices
   * in `[shownFrom, totalItems - 1]`. When provided, maps the viewport span against cumulative
   * heights instead of assuming uniform item heights.
   */
  heightAt?: (index: number) => number
}

/**
 * Pure fallback estimator for the visible item index range inside a scrolled viewport.
 * Anchors on per-item measured/estimated heights when provided so mixed short and tall messages do
 * not drift from the actual viewport; falls back to proportional index ratio otherwise.
 */
export function estimateVisibleIndexRange({
  scrollTop,
  clientHeight,
  scrollHeight,
  shownFrom,
  totalItems,
  heightAt,
}: VisibleEstimateInput): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= 0) return null
  const lastIndex = totalItems - 1
  if (renderedCount === 1) return { start: shownFrom, end: shownFrom }

  const safeClient = Number.isFinite(clientHeight) && clientHeight > 0 ? clientHeight : 0
  const safeScrollHeight = Number.isFinite(scrollHeight) && scrollHeight > 0 ? scrollHeight : 0
  const maxScroll = Math.max(0, safeScrollHeight - safeClient)
  const clampedTop = Number.isFinite(scrollTop)
    ? Math.min(maxScroll, Math.max(0, scrollTop))
    : maxScroll

  if (heightAt) {
    if (safeScrollHeight > 0 && safeScrollHeight <= safeClient) {
      return { start: shownFrom, end: lastIndex }
    }
    const heights = new Float64Array(renderedCount)
    let totalHeight = 0
    for (let i = 0; i < renderedCount; i++) {
      const raw = heightAt(shownFrom + i)
      const h = Number.isFinite(raw) && raw > 0 ? raw : 1
      heights[i] = h
      totalHeight += h
    }
    const scale = safeScrollHeight > 0 ? totalHeight / safeScrollHeight : 1
    const viewTop = Math.min(totalHeight, Math.max(0, clampedTop * scale))
    const viewBottom = Math.min(totalHeight, Math.max(viewTop, (clampedTop + safeClient) * scale))

    let start = shownFrom
    let end = lastIndex
    let acc = 0
    let foundStart = false
    for (let i = 0; i < renderedCount; i++) {
      const nextAcc = acc + heights[i]!
      if (!foundStart && nextAcc > viewTop) {
        start = shownFrom + i
        foundStart = true
      }
      if (foundStart && nextAcc >= viewBottom) {
        end = shownFrom + i
        break
      }
      acc = nextAcc
    }
    if (!foundStart) {
      start = lastIndex
      end = lastIndex
    }
    return { start, end: Math.max(start, end) }
  }

  const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, clampedTop / maxScroll)) : 1
  const center = shownFrom + Math.round(ratio * (renderedCount - 1))
  return {
    start: Math.max(shownFrom, center - 4),
    end: Math.min(lastIndex, center + 4),
  }
}

/**
 * Computes the initial render start when opening a session at its end: covers roughly 1.4 screens
 * by estimated height so short first screens do not cascade progressive showFrom or older fetches.
 */
export function computeInitialShownFrom<T>(
  items: readonly T[],
  estimate: (item: T) => number,
  viewportHeight: number,
  minItems: number,
  maxItems: number,
): number {
  const total = items.length
  if (total <= minItems) return 0
  const targetHeight = Math.max(viewportHeight * 1.4, 1200)
  const floor = Math.max(0, total - Math.max(minItems, maxItems))
  let height = 0
  let start = total
  while (start > floor) {
    start--
    height += Math.max(20, estimate(items[start]!))
    const count = total - start
    if (count >= minItems && height >= targetHeight) break
  }
  return start
}

export type GapViewportDecision =
  | { kind: 'keep' }
  | { kind: 'advance'; nextStart: number }
  | { kind: 'clear' }
  | { kind: 'window'; start: number; end: number }

/**
 * Decides how to handle a return/jump placeholder gap for the current viewport:
 * - keep untouched while the viewport is far above `gapStart`;
 * - advance a small slice when scrolling down near `gapStart`;
 * - hand over to bidirectional windowing when jumping deep inside the gap.
 */
export function advanceGapForViewport(
  gapStart: number,
  gapEnd: number,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
  nextWindowEnd: number,
): GapViewportDecision {
  if (gapStart < 0 || gapStart >= gapEnd) return { kind: 'clear' }
  if (visible.end + config.expandBufferItems < gapStart) return { kind: 'keep' }

  // Fast scroll deep into the gap: switch to a window around the viewport instead of mounting
  // every skipped item along the way.
  if (visible.start > gapStart + config.overscanItems) {
    const lastIndex = totalItems - 1
    const start = Math.max(shownFrom, visible.start - config.overscanItems)
    const end = Math.min(lastIndex, visible.end + config.overscanItems)
    return { kind: 'window', start, end }
  }

  const nextStart = Math.min(
    gapEnd,
    Math.max(visible.end + config.expandBufferItems + 1, nextWindowEnd),
  )
  return nextStart >= gapEnd ? { kind: 'clear' } : { kind: 'advance', nextStart }
}

/**
 * Fits `[needStart, needEnd]` within `hardCapMounted` while always keeping `[visStart, visEnd]`
 * mounted so visible items are never evicted.
 */
function clampNeededRange(
  needStart: number,
  needEnd: number,
  visStart: number,
  visEnd: number,
  hardCapMounted: number,
): IndexRange {
  if (needEnd - needStart + 1 <= hardCapMounted) {
    return { start: needStart, end: needEnd }
  }
  const visibleCount = visEnd - visStart + 1
  if (visibleCount >= hardCapMounted) {
    return { start: visStart, end: visEnd }
  }
  const slack = hardCapMounted - visibleCount
  const halfSlack = Math.floor(slack / 2)
  let start = Math.max(needStart, visStart - halfSlack)
  const end = Math.min(needEnd, start + hardCapMounted - 1)
  start = Math.max(needStart, end - hardCapMounted + 1)
  return { start, end }
}

/**
 * Computes the next mounted window during active scrolling. Returns `null` when no state change is
 * needed (either below threshold, not yet virtualized, or the visible band plus lookahead already
 * lies inside the current mounted window).
 */
export function expandWindowForScroll(
  current: IndexRange | null,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= config.windowThreshold) return null
  const lastIndex = totalItems - 1
  const visStart = Math.min(lastIndex, Math.max(shownFrom, visible.start))
  const visEnd = Math.min(lastIndex, Math.max(visStart, visible.end))

  if (current === null) {
    // Evicting waits for the scrolling to settle, unless what has mounted meanwhile has no end.
    return renderedCount > config.hardCapMounted * 2
      ? clampNeededRange(shownFrom, lastIndex, visStart, visEnd, config.hardCapMounted)
      : null
  }

  const needStart = Math.max(shownFrom, visStart - config.expandBufferItems)
  const needEnd = Math.min(lastIndex, visEnd + config.expandBufferItems)

  if (needStart >= current.start && needEnd <= current.end) return null

  // Disjoint fast jump (e.g. scrollbar drag over an unmounted span): mount only the target band
  // instead of materializing all skipped off-screen placeholders between `current` and `need`.
  if (needEnd + 1 < current.start || needStart - 1 > current.end) {
    const jumped = clampNeededRange(needStart, needEnd, visStart, visEnd, config.hardCapMounted)
    if (jumped.start === current.start && jumped.end === current.end) return null
    return jumped
  }

  let nextStart = Math.min(current.start, needStart)
  let nextEnd = Math.max(current.end, needEnd)

  // Safety valve for scrubbing across thousands of entries in a single continuous gesture: trim
  // only the far side opposite the visible band without mounting unrequested items outside `need`.
  if (nextEnd - nextStart + 1 > config.hardCapMounted) {
    if (needEnd - needStart + 1 >= config.hardCapMounted) {
      const clamped = clampNeededRange(needStart, needEnd, visStart, visEnd, config.hardCapMounted)
      nextStart = clamped.start
      nextEnd = clamped.end
    } else if (needStart < current.start) {
      nextStart = needStart
      nextEnd = Math.min(current.end, nextStart + config.hardCapMounted - 1)
    } else {
      nextEnd = needEnd
      nextStart = Math.max(current.start, nextEnd - config.hardCapMounted + 1)
    }
  }

  if (nextStart === current.start && nextEnd === current.end) return null
  return { start: nextStart, end: nextEnd }
}

/**
 * Computes the target mounted window once scrolling has settled. Returns `null` when the current
 * window already covers the visible items and is close enough (within `hysteresis`), or when
 * virtualization is not needed.
 */
export function computeIdleWindow(
  current: IndexRange | null,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= config.windowThreshold) return null

  const lastIndex = totalItems - 1
  const visStart = Math.min(lastIndex, Math.max(shownFrom, visible.start))
  const visEnd = Math.min(lastIndex, Math.max(visStart, visible.end))
  const start = Math.max(shownFrom, visStart - config.overscanItems)
  const end = Math.min(lastIndex, visEnd + config.overscanItems)

  // If the retained overscan covers everything rendered, no eviction is necessary.
  if (start <= shownFrom && end >= lastIndex - config.pinTail) {
    return current === null ? null : { start: shownFrom, end: lastIndex }
  }

  if (
    current !== null &&
    visStart >= current.start &&
    visEnd <= current.end &&
    Math.abs(current.start - start) < config.hysteresis &&
    Math.abs(current.end - end) < config.hysteresis
  ) {
    return null
  }

  return { start, end }
}
