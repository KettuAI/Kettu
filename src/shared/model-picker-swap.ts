// Pure transition logic and base swap CSS for ModelPicker's Swap text switcher.
// Prevents outgoing [data-out] nodes from overlapping readable text in both normal and
// reduced-motion modes, and keeps footer captions truncated beside the right-side key hints.

export const MODEL_PICKER_SWAP_OUT_MS = 260

export interface SwapLine<T> {
  id: string
  node: T
}

export interface SwapState<T> {
  shownId: string
  outgoing: SwapLine<T> | null
}

export interface SwapTransitionInput<T> {
  state: SwapState<T>
  nextId: string
  previous: SwapLine<T>
  reducedMotion: boolean
  /** Whether an outgoing [data-out] node may be retained for exit animation (default true). */
  allowOutgoing?: boolean
}

export interface ReducedMotionSignals {
  reduceMotionAttr?: string | null
  motionNoneAttr?: boolean
  prefersReducedMotion?: boolean
}

/** Resolves whether ModelPicker transitions should disable outgoing swap animations. */
export function isModelPickerReducedMotion(signals: ReducedMotionSignals): boolean {
  return (
    signals.reduceMotionAttr === 'always' ||
    signals.motionNoneAttr === true ||
    signals.prefersReducedMotion === true
  )
}

/**
 * Computes the next Swap state when `id` or reduced-motion policy changes.
 * Returns `state` unchanged (same reference) when no state update is needed.
 */
export function nextModelPickerSwapState<T>(input: SwapTransitionInput<T>): SwapState<T> {
  const { state, nextId, previous, reducedMotion, allowOutgoing = true } = input
  const canRetainOutgoing = allowOutgoing && !reducedMotion

  if (state.shownId !== nextId) {
    return {
      shownId: nextId,
      outgoing: canRetainOutgoing ? previous : null,
    }
  }

  if (!canRetainOutgoing && state.outgoing !== null) {
    return {
      shownId: state.shownId,
      outgoing: null,
    }
  }

  return state
}

/**
 * Returns the outgoing line that may be rendered alongside the active line, or `null` when
 * outgoing rendering is suppressed (reduced motion or instant-replace mode).
 */
export function resolveVisibleOutgoingSwap<T>(
  outgoing: SwapLine<T> | null,
  options: { reducedMotion: boolean; allowOutgoing?: boolean },
): SwapLine<T> | null {
  if (!outgoing || options.reducedMotion || options.allowOutgoing === false) return null
  return outgoing
}

/**
 * Base CSS for ModelPicker's footer row, Swap grid, and outgoing [data-out] fallback.
 * - Static `opacity: 0; pointer-events: none` on `.ui-mdpc__swap-item[data-out]` guarantees that
 *   even when CSS animations are disabled, an outgoing node can never overlap readable text.
 * - `.ui-mdpc__caption .ui-mdpc__swap-item[data-out]` yields immediately so only the active footer
 *   caption is visible during transitions.
 * - `.ui-mdpc__swap` uses `minmax(0, 1fr)` while `.ui-mdpc__keys` stays `flex-shrink: 0` so long
 *   captions truncate cleanly without crowding or overlapping the right-side key hints.
 */
export const MODEL_PICKER_SWAP_CSS = `
.ui-mdpc__foot { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 36px; padding: 6px 8px 6px 12px; border-top: 0.5px solid var(--ui-mdpc-line); }
.ui-mdpc__caption { flex: 1 1 0%; min-width: 0; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-mdpc-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ui-mdpc__dot { color: var(--ui-mdpc-faint); }
.ui-mdpc__swap { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
.ui-mdpc__swap-item { grid-area: 1 / 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; animation: ui-mdpc-swap-in 320ms ease; }
.ui-mdpc__swap-item[data-out] { opacity: 0; pointer-events: none; animation: ui-mdpc-swap-out 220ms ease both; }
/* The caption may take two lines - a price or a long description is never cut off on one */
.ui-mdpc__caption .ui-mdpc__swap-item { display: -webkit-box; white-space: normal; text-overflow: clip; overflow-wrap: anywhere; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.ui-mdpc__caption .ui-mdpc__swap-item[data-out] { display: none; opacity: 0; pointer-events: none; }
.ui-mdpc__keys { display: flex; flex: none; flex-shrink: 0; gap: 2px; }
.ui-mdpc__keys kbd { display: grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: var(--aui-radius-sm, 5px); box-shadow: inset 0 0 0 0.5px var(--ui-mdpc-line-strong); font-family: inherit; font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-mdpc-muted); }

@keyframes ui-mdpc-swap-in { from { opacity: 0; filter: blur(2px); } to { opacity: 1; filter: none; } }
@keyframes ui-mdpc-swap-out { from { opacity: 1; } to { opacity: 0; filter: blur(2px); } }
`.trim()

/** Reduced-motion overrides ensuring outgoing [data-out] swap nodes are hidden immediately. */
export const MODEL_PICKER_SWAP_REDUCED_MOTION_CSS = `
@media (prefers-reduced-motion: reduce) {
  .ui-mdpc .ui-mdpc__swap-item[data-out] { display: none !important; opacity: 0 !important; pointer-events: none !important; }
}
:root[data-reduce-motion="always"] .ui-mdpc .ui-mdpc__swap-item[data-out],
:root[data-motion-none] .ui-mdpc .ui-mdpc__swap-item[data-out] { display: none !important; opacity: 0 !important; pointer-events: none !important; }
`.trim()
