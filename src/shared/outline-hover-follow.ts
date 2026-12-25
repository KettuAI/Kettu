// Scroll and vertical-translate synchronization for the session message outline hover list.
// Coordinates initial placement across delayed portal/top-layer mounts, smooth rail following,
// manual list scrolling, and close/reopen lifecycles.

// Exponential smoothing time constant while following along the rail; matches GlideHighlight's
// 200ms ease-out-quart so the highlight moves monotonically with the pointer.
export const OUTLINE_FOLLOW_TAU_MS = 42
export const OUTLINE_FOLLOW_EPSILON = 0.5

/** A row's height at the default interface text size. */
export const LIST_ROW = 32
export const LIST_PAD = 5
/** Height of the fixed total-turns header above the hover list at the default interface text size. */
export const LIST_HEAD = 28

export interface ListAlignmentInput {
  /** Pointed message index. */
  index: number
  /** Total user message rows in the outline. */
  rowCount: number
  /** Maximum visible height of the hover list. */
  maxList: number
  /** Target viewport Y coordinate to align the pointed row's vertical center with. */
  targetY: number
  /** Top edge of the available vertical bounds in viewport coordinates. */
  boundTop: number
  /** Bottom edge of the available vertical bounds in viewport coordinates. */
  boundBottom: number
  /** Current popup top in viewport coordinates while already open, or null on initial open. */
  currentTop: number | null
  /** A row's height at the interface text size in use. */
  rowHeight?: number
  /** Height of a fixed non-scrolling header above the scrollable rows. */
  headerHeight?: number
}

export interface ListAlignment {
  /** Popup top edge in viewport coordinates. */
  top: number
  /** List scrollTop in pixels. */
  scroll: number
}

const clampIndex = (value: number, max: number): number => Math.min(max, Math.max(0, value))
const clampRange = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

/**
 * Computes the hover list's vertical top and scrollTop so the pointed row stays level with
 * `targetY` and fully visible inside the list. On initial open it centers the row when possible
 * and absorbs viewport clamping with scrolling; while following along the rail (`currentTop !==
 * null`), it absorbs movement with scrolling first to keep the popup frame steady, moving the
 * frame once scroll hits either end or when the list cannot scroll.
 */
export function alignOutlineList({
  index,
  rowCount,
  maxList,
  targetY,
  boundTop,
  boundBottom,
  currentTop,
  rowHeight = LIST_ROW,
  headerHeight = 0,
}: ListAlignmentInput): ListAlignment {
  if (rowCount <= 0) return { top: boundTop, scroll: 0 }
  const safeIndex = clampIndex(index, rowCount - 1)
  const safeHeader = Math.max(0, headerHeight)
  const scrollTotal = 2 * LIST_PAD + rowCount * rowHeight
  const visibleList = Math.min(scrollTotal, Math.max(0, maxList - safeHeader))
  const visible = safeHeader + visibleList
  const maxScroll = Math.max(0, scrollTotal - visibleList)
  const rowTop = LIST_PAD + safeIndex * rowHeight
  const center = rowTop + rowHeight / 2
  const minTop = boundTop
  const maxTop = Math.max(minTop, boundBottom - visible)

  // Keep the pointed row fully inside the scrollable viewport whenever the list fits a row.
  const minVisibleScroll = rowTop + rowHeight + LIST_PAD - visibleList
  const maxVisibleScroll = rowTop - LIST_PAD
  let minRowScroll: number
  let maxRowScroll: number
  if (minVisibleScroll <= maxVisibleScroll) {
    minRowScroll = clampRange(minVisibleScroll, 0, maxScroll)
    maxRowScroll = clampRange(maxVisibleScroll, 0, maxScroll)
  } else {
    const fit = clampRange(center - visibleList / 2, 0, maxScroll)
    minRowScroll = fit
    maxRowScroll = fit
  }

  const wantedScroll =
    currentTop === null
      ? center - visibleList / 2
      : clampRange(currentTop, minTop, maxTop) + safeHeader + center - targetY
  const scrolled = clampRange(wantedScroll, minRowScroll, maxRowScroll)
  const top = clampRange(targetY - (safeHeader + center - scrolled), minTop, maxTop)
  const scroll = clampRange(top + safeHeader + center - targetY, minRowScroll, maxRowScroll)
  return { top, scroll }
}

export interface OutlineListView {
  scrollTop: number
  style: {
    translate: string
  }
}

export interface OutlineFollowTarget {
  top: number
  scroll: number
}

export interface OutlineFollowScheduler {
  requestFrame: (callback: (now: number) => void) => number
  cancelFrame: (id: number) => void
  prefersReducedMotion: () => boolean
}

interface OutlineFollowState<V extends OutlineListView> {
  anchorOffset: number
  baseTop: number
  currentTop: number
  targetTop: number
  currentScroll: number
  targetScroll: number
  frame: number | null
  lastTime: number | null
  /** View instance that has already received this open cycle's initial alignment, if any. */
  syncedView: V | null
}

export interface OutlineHoverFollow<V extends OutlineListView = OutlineListView> {
  /** Tracks the hover list DOM node and applies pending initial alignment as soon as it mounts. */
  attach: (nextView: V | null) => void
  /** Starts a new open cycle with its initial anchor offset and alignment target. */
  open: (anchorOffset: number, aligned: OutlineFollowTarget) => void
  /** Applies pending initial alignment if open and the attached view has not been synced yet. */
  sync: () => boolean
  /** Keeps the pointed row aligned while moving along the rail or when layout/rows change. */
  follow: (railTop: number, computeTarget: (currentTop: number) => OutlineFollowTarget) => void
  /** Finishes any in-flight follow animation or unsynced initial mount without clobbering manual scroll. */
  settle: () => void
  /** Cancels any scheduled follow animation frame. */
  stop: () => void
  /** Marks the hover list closed while keeping visual state intact through its exit transition. */
  close: () => void
  /** Cancels frames and drops all open/follow state on unmount, hide, or session switch. */
  reset: () => void
  /** Whether the hover list is currently open. */
  isOpen: () => boolean
}

export function applyOutlineFollow(
  view: OutlineListView,
  baseTop: number,
  top: number,
  scroll: number,
): void {
  const dy = top - baseTop
  view.style.translate = Math.abs(dy) < 0.05 ? '' : `0 ${dy}px`
  view.scrollTop = scroll
}

export function createOutlineHoverFollow<V extends OutlineListView = OutlineListView>(
  scheduler: OutlineFollowScheduler,
): OutlineHoverFollow<V> {
  let open = false
  let view: V | null = null
  let state: OutlineFollowState<V> | null = null

  const stop = (): void => {
    if (state && state.frame !== null) {
      scheduler.cancelFrame(state.frame)
      state.frame = null
      state.lastTime = null
    }
  }

  const sync = (): boolean => {
    if (!open || !state || !view) return false
    if (state.syncedView === view) return false
    applyOutlineFollow(view, state.baseTop, state.currentTop, state.currentScroll)
    state.syncedView = view
    return true
  }

  const attach = (nextView: V | null): void => {
    view = nextView
    if (nextView === null) {
      // Preserve syncedView while open so merged-ref re-attachments on the same DOM node never
      // reset user scrolling; drop follow state once the list is both closed and unmounted.
      if (!open) {
        stop()
        state = null
      }
      return
    }
    sync()
  }

  const openList = (anchorOffset: number, aligned: OutlineFollowTarget): void => {
    stop()
    open = true
    state = {
      anchorOffset,
      baseTop: aligned.top,
      currentTop: aligned.top,
      targetTop: aligned.top,
      currentScroll: aligned.scroll,
      targetScroll: aligned.scroll,
      frame: null,
      lastTime: null,
      syncedView: null,
    }
  }

  const follow = (
    railTop: number,
    computeTarget: (currentTop: number) => OutlineFollowTarget,
  ): void => {
    if (!open || !state) return
    const liveView = view

    // Pick up manual wheel scrolling performed while the pointer was inside the list, but never
    // read a freshly mounted view's pre-sync scrollTop = 0.
    if (liveView && state.frame === null && state.syncedView === liveView) {
      state.currentScroll = liveView.scrollTop
    }

    const baseTop = railTop + state.anchorOffset
    if (baseTop !== state.baseTop) {
      const shift = baseTop - state.baseTop
      state.baseTop = baseTop
      state.currentTop += shift
      state.targetTop += shift
    }

    const aligned = computeTarget(state.targetTop)
    state.targetTop = aligned.top
    state.targetScroll = aligned.scroll

    // If a portal or top-layer wrapper has not mounted the list view yet, retain the latest
    // target so attach() applies it immediately upon mount.
    if (!liveView) {
      stop()
      state.currentTop = aligned.top
      state.currentScroll = aligned.scroll
      return
    }

    if (state.syncedView !== liveView) {
      stop()
      state.currentTop = aligned.top
      state.currentScroll = aligned.scroll
      applyOutlineFollow(liveView, state.baseTop, state.currentTop, state.currentScroll)
      state.syncedView = liveView
      return
    }

    if (
      scheduler.prefersReducedMotion() ||
      (Math.abs(state.targetTop - state.currentTop) < OUTLINE_FOLLOW_EPSILON &&
        Math.abs(state.targetScroll - state.currentScroll) < OUTLINE_FOLLOW_EPSILON)
    ) {
      stop()
      state.currentTop = state.targetTop
      state.currentScroll = state.targetScroll
      applyOutlineFollow(liveView, state.baseTop, state.currentTop, state.currentScroll)
      return
    }

    if (state.frame !== null) return
    const activeState = state
    let done = false
    const step = (now: number): void => {
      if (state !== activeState || !view || !open) {
        if (activeState.frame !== null) {
          activeState.frame = null
          activeState.lastTime = null
        }
        done = true
        return
      }
      let alpha: number
      if (activeState.lastTime === null) {
        if (now === 0) {
          alpha = 1
        } else {
          activeState.lastTime = now
          alpha = 1 - Math.exp(-16 / OUTLINE_FOLLOW_TAU_MS)
        }
      } else {
        const dt = Math.min(64, Math.max(1, now - activeState.lastTime))
        activeState.lastTime = now
        alpha = 1 - Math.exp(-dt / OUTLINE_FOLLOW_TAU_MS)
      }
      activeState.currentTop += (activeState.targetTop - activeState.currentTop) * alpha
      activeState.currentScroll += (activeState.targetScroll - activeState.currentScroll) * alpha
      const doneTop =
        Math.abs(activeState.targetTop - activeState.currentTop) < OUTLINE_FOLLOW_EPSILON
      const doneScroll =
        Math.abs(activeState.targetScroll - activeState.currentScroll) < OUTLINE_FOLLOW_EPSILON
      if (doneTop && doneScroll) {
        activeState.currentTop = activeState.targetTop
        activeState.currentScroll = activeState.targetScroll
        activeState.frame = null
        activeState.lastTime = null
        done = true
        applyOutlineFollow(
          view,
          activeState.baseTop,
          activeState.currentTop,
          activeState.currentScroll,
        )
        return
      }
      applyOutlineFollow(
        view,
        activeState.baseTop,
        activeState.currentTop,
        activeState.currentScroll,
      )
      activeState.frame = scheduler.requestFrame(step)
    }
    const frameId = scheduler.requestFrame(step)
    if (!done && state === activeState) activeState.frame = frameId
  }

  const settle = (): void => {
    if (!state) return
    const wasAnimating = state.frame !== null
    if (wasAnimating) {
      scheduler.cancelFrame(state.frame!)
      state.frame = null
      state.lastTime = null
    }
    if (!view) return
    if (wasAnimating || state.syncedView !== view) {
      state.currentTop = state.targetTop
      state.currentScroll = state.targetScroll
      applyOutlineFollow(view, state.baseTop, state.targetTop, state.targetScroll)
      state.syncedView = view
    }
  }

  const close = (): void => {
    stop()
    open = false
    if (!view) {
      state = null
    }
  }

  const reset = (): void => {
    stop()
    open = false
    state = null
  }

  return {
    attach,
    open: openList,
    sync,
    follow,
    settle,
    stop,
    close,
    reset,
    isOpen: () => open,
  }
}
