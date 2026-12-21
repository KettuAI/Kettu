// Pure target and open/close decision logic for toggling the active view's right side panel.

export interface SidePanelToggleTarget {
  panel: string
  projectPath: string | null
}

export type SidePanelToggleAction =
  | { kind: 'noop' }
  | { kind: 'open'; panel: string; projectPath: string | null }
  | { kind: 'close'; panel: string; dismissSwarmSessionId: string | null }

export interface SidePanelToggleInput {
  /** True while the Settings modal covers the workspace. */
  settingsOpen: boolean
  /** Current `view.main.kind`. */
  mainKind: string
  /** `data-side-panel` attribute when focus is currently inside a side panel. */
  focusedSidePanelKey: string | null
  /** Target resolved from `focusedSidePanelKey` when `mainKind` shows sessions. */
  sidePanelTarget: SidePanelToggleTarget | null
  /** Target resolved from the focused split pane when `mainKind` shows sessions. */
  focusedPaneTarget: SidePanelToggleTarget | null
  /** Target resolved for a task page that mounts a side panel (non-null when it has a folder). */
  taskTarget: SidePanelToggleTarget | null
  /** Currently visible side pane kind for the chosen target panel, or undefined when closed. */
  visiblePaneFor: (target: SidePanelToggleTarget) => string | undefined
  /** Session ID owned by `panel` (or null for non-session panels), for Swarm auto-open dismissal. */
  sessionIdFor: (panel: string) => string | null
}

/**
 * Resolves what `toggleSidePanel` should do for the current view and focus state:
 * - No-op while Settings is open or on pages without a side panel (Overview, Usage, Routines,
 *   Bots, Artifacts, Marketplace, etc.).
 * - For session / New session views, prefers the side panel holding focus (matching
 *   `resolveTerminalPanel`), falling back to the focused split pane's panel.
 * - For task views with a working folder, targets that task's side panel.
 * - Closes when a side pane is visibly open (dismissing Swarm auto-open when closing Swarm),
 *   otherwise reopens the last tab.
 */
export function resolveSidePanelToggleAction(input: SidePanelToggleInput): SidePanelToggleAction {
  if (input.settingsOpen) return { kind: 'noop' }

  let target: SidePanelToggleTarget | null = null
  if (input.mainKind === 'session' || input.mainKind === 'new') {
    target = input.focusedSidePanelKey
      ? (input.sidePanelTarget ?? input.focusedPaneTarget)
      : input.focusedPaneTarget
  } else if (input.mainKind === 'task') {
    target = input.taskTarget
  }

  if (!target || !target.panel) return { kind: 'noop' }

  const shown = input.visiblePaneFor(target)
  if (shown !== undefined) {
    return {
      kind: 'close',
      panel: target.panel,
      dismissSwarmSessionId: shown === 'swarm' ? input.sessionIdFor(target.panel) : null,
    }
  }

  return { kind: 'open', panel: target.panel, projectPath: target.projectPath }
}
