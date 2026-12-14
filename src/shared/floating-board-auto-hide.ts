/**
 * Pure state machine for temporarily collapsing a session's floating board rail when its right side
 * panel opens, and restoring it when the side panel closes unless the user took manual control.
 *
 * Per-panel invariant: a panel is never simultaneously visibly open (`open[panel] === true`) and
 * marked auto-hidden (`autoHidden[panel] === true`).
 */

export interface FloatingBoardAutoHideMaps {
  /** Panels whose floating board rail is currently expanded. */
  readonly open: Record<string, true>
  /** Panels whose floating board was temporarily collapsed because the right side panel opened. */
  readonly autoHidden: Record<string, true>
}

export interface FloatingBoardSidePanelTransition {
  /** Whether a visible right side panel was open for this panel before the state change. */
  readonly wasSidePanelOpen: boolean
  /** Whether a visible right side panel is open for this panel after the state change. */
  readonly isSidePanelOpen: boolean
  /** Whether the `thread.autoHideFloatingBoard` setting is currently enabled. */
  readonly enabled: boolean
  /** Whether this panel currently uses floating board layout (`boardPlacement === 'floating'`, non-phone, non-bot). */
  readonly floating: boolean
}

export interface FloatingBoardTransitionResult {
  readonly open: Record<string, true>
  readonly autoHidden: Record<string, true>
  readonly openChanged: boolean
  readonly autoHiddenChanged: boolean
  readonly changed: boolean
}

export interface FloatingBoardManualChangeOptions {
  /** Whether the `thread.autoHideFloatingBoard` setting is currently enabled. */
  readonly enabled?: boolean
  /** Whether a visible right side panel is currently open for this panel. */
  readonly sidePanelOpen?: boolean
}

export interface FloatingBoardManualChangeResult extends FloatingBoardTransitionResult {
  /** Resolved floating board open state for the panel after the manual action. */
  readonly nextOpen: boolean
  /** Whether an open right side panel for this panel should collapse to keep 3-column mutual exclusion. */
  readonly shouldCollapseSidePanel: boolean
}

export interface FloatingBoardBatchResult {
  readonly open: Record<string, true>
  readonly autoHidden: Record<string, true>
  readonly changed: boolean
}

/**
 * Sets or deletes a panel flag while placing the most recently updated entry last so LRU pruning
 * (`slice(-REMEMBERED_PANELS)`) keeps recently interacted panels.
 */
function setPanelFlag(
  map: Record<string, true>,
  panel: string,
  active: boolean,
): Record<string, true> {
  const had = map[panel] === true
  if (had === active) return map
  const next = { ...map }
  delete next[panel]
  if (active) next[panel] = true
  return next
}

/**
 * Reconciles one panel's floating board state across a right side-panel open/close transition:
 * - Closed -> open while floating board is expanded & auto-hide is active: collapses the board and
 *   records the temporary `autoHidden` marker.
 * - Open -> closed while `autoHidden` is recorded & auto-hide is active: restores the board and
 *   clears the `autoHidden` marker.
 * - Open -> open (tab switch within an already-open side panel): preserves either the auto-hidden
 *   state or a user's manual override without overwriting it.
 * - Inactive (`!enabled` or `!floating`) or closed -> closed with an orphan marker: clears any
 *   stale `autoHidden` marker without altering `open`.
 */
export function reconcileFloatingBoardSidePanelTransition(
  state: FloatingBoardAutoHideMaps,
  panel: string,
  transition: FloatingBoardSidePanelTransition,
): FloatingBoardTransitionResult {
  const currentlyOpen = state.open[panel] === true
  const currentlyAutoHidden = state.autoHidden[panel] === true
  let nextOpen = currentlyOpen
  let nextAutoHidden = currentlyAutoHidden

  if (!transition.enabled || !transition.floating) {
    nextAutoHidden = false
  } else if (!transition.wasSidePanelOpen && transition.isSidePanelOpen) {
    if (currentlyOpen) {
      nextOpen = false
      nextAutoHidden = true
    } else {
      nextAutoHidden = false
    }
  } else if (transition.wasSidePanelOpen && !transition.isSidePanelOpen) {
    if (currentlyAutoHidden) {
      nextOpen = true
      nextAutoHidden = false
    }
  } else if (!transition.isSidePanelOpen) {
    nextAutoHidden = false
  } else if (nextOpen && nextAutoHidden) {
    nextAutoHidden = false
  }

  const open = setPanelFlag(state.open, panel, nextOpen)
  const autoHidden = setPanelFlag(state.autoHidden, panel, nextAutoHidden)
  const openChanged = open !== state.open
  const autoHiddenChanged = autoHidden !== state.autoHidden
  return {
    open,
    autoHidden,
    openChanged,
    autoHiddenChanged,
    changed: openChanged || autoHiddenChanged,
  }
}

/**
 * Reconciles multiple panels in one atomic step (e.g. when terminal placement changes dock or
 * undock panels in bulk). Returns the original map references when nothing changes.
 */
export function reconcileFloatingBoardSidePanelMapTransition(
  state: FloatingBoardAutoHideMaps,
  panels: Iterable<string>,
  describe: (panel: string) => FloatingBoardSidePanelTransition,
): FloatingBoardBatchResult {
  let open = state.open
  let autoHidden = state.autoHidden
  let changed = false
  for (const panel of panels) {
    const step = reconcileFloatingBoardSidePanelTransition(
      { open, autoHidden },
      panel,
      describe(panel),
    )
    if (step.changed) {
      open = step.open
      autoHidden = step.autoHidden
      changed = true
    }
  }
  return { open, autoHidden, changed }
}

/**
 * Applies a manual floating-board toggle or explicit open/close action for `panel`.
 * Always clears `autoHidden` so the user's explicit choice is respected when the side panel later
 * collapses, including an explicit close (`open: false`) while already auto-hidden. When
 * `options.enabled` is true and the action leaves the floating board open while a side panel is
 * visible, signals that the open side panel should collapse for bidirectional mutual exclusion.
 */
export function applyManualFloatingBoardChange(
  state: FloatingBoardAutoHideMaps,
  panel: string,
  open?: boolean,
  options?: FloatingBoardManualChangeOptions,
): FloatingBoardManualChangeResult {
  const currentlyOpen = state.open[panel] === true
  const nextOpen = open ?? !currentlyOpen
  const nextOpenMap = setPanelFlag(state.open, panel, nextOpen)
  const nextAutoHiddenMap = setPanelFlag(state.autoHidden, panel, false)
  const openChanged = nextOpenMap !== state.open
  const autoHiddenChanged = nextAutoHiddenMap !== state.autoHidden
  const shouldCollapseSidePanel =
    nextOpen && options?.enabled === true && options?.sidePanelOpen === true
  return {
    open: nextOpenMap,
    autoHidden: nextAutoHiddenMap,
    nextOpen,
    shouldCollapseSidePanel,
    openChanged,
    autoHiddenChanged,
    changed: openChanged || autoHiddenChanged,
  }
}

/**
 * Applies the new-session default floating board state for `panel`.
 * If the session already has a visible side panel open and auto-hide is enabled, records the board
 * as auto-hidden instead of mounting it beside/over the open side panel so closing that side panel
 * reveals the board cleanly.
 */
export function applyNewSessionFloatingBoardDefault(
  state: FloatingBoardAutoHideMaps,
  panel: string,
  options: { readonly sidePanelOpen: boolean; readonly enabled: boolean },
): FloatingBoardTransitionResult {
  if (state.open[panel] === true || state.autoHidden[panel] === true) {
    return {
      open: state.open,
      autoHidden: state.autoHidden,
      openChanged: false,
      autoHiddenChanged: false,
      changed: false,
    }
  }
  if (options.enabled && options.sidePanelOpen) {
    const autoHidden = setPanelFlag(state.autoHidden, panel, true)
    return {
      open: state.open,
      autoHidden,
      openChanged: false,
      autoHiddenChanged: autoHidden !== state.autoHidden,
      changed: autoHidden !== state.autoHidden,
    }
  }
  const open = setPanelFlag(state.open, panel, true)
  return {
    open,
    autoHidden: state.autoHidden,
    openChanged: open !== state.open,
    autoHiddenChanged: false,
    changed: open !== state.open,
  }
}

/** Clears every temporary auto-hidden marker (e.g. placement change, setting toggle, layout reset). */
export function clearAllFloatingBoardAutoHidden(
  autoHidden: Record<string, true>,
): Record<string, true> {
  return Object.keys(autoHidden).length > 0 ? {} : autoHidden
}

/** Clears one panel's temporary auto-hidden marker (e.g. session removed or draft discarded). */
export function clearPanelFloatingBoardAutoHidden(
  autoHidden: Record<string, true>,
  panel: string,
): Record<string, true> {
  return setPanelFlag(autoHidden, panel, false)
}

/** Transfers a draft panel's temporary auto-hidden marker to the created session's panel key. */
export function handoffFloatingBoardAutoHidden(
  autoHidden: Record<string, true>,
  from: string,
  to: string,
): Record<string, true> {
  if (from === to) return autoHidden
  const hadFrom = autoHidden[from] === true
  const hadTo = autoHidden[to] === true
  if (!hadFrom && !hadTo) return autoHidden
  const next = { ...autoHidden }
  delete next[from]
  delete next[to]
  if (hadFrom) next[to] = true
  return next
}
