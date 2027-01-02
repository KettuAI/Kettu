import { DRAFT_BROWSER_PREFIX } from '@shared/browser'
import { allPanes, focusedPane } from '@renderer/features/split/layout'
import { sessionFolder } from '@renderer/lib/session-folder'
import { ownTab } from '@renderer/lib/window-role'
import { useProjectsStore } from './projects'
import { sessionArchived, useSessionsStore } from './sessions'
import {
  docKey,
  keepDoc,
  paneProjectPath,
  panelOf,
  shownPanel,
  taskPanel,
  useViewStore,
  type FileDocTab,
} from './view'

const DRAFT_NO_PROJECT_PREFIX = `${DRAFT_BROWSER_PREFIX}no-project:`

// The project each side panel works in, as its row and its opens say. A tab belongs to its panel,
// while a file's text and edits are the project's, shared by every panel that has it open.
export const panelProjects = new Map<string, string>()

/** A side panel's word on the project it works in. */
export function notePanel(panel: string, projectPath: string): void {
  panelProjects.set(panel, projectPath)
}

/** Removes a deleted session's panel mapping without dropping any shared open file buffers. */
export function forgetFilePanel(panel: string): void {
  panelProjects.delete(panel)
}

/** The side panel in view, when the target view works in `projectPath`. */
export function panelIn(projectPath: string, fromPanel = false): string | null {
  // The window of a tab shows its session's panel and no other.
  const own = ownTab()
  if (own) return own.sessionId
  const state = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  if (state.main.kind === 'bot') {
    const panel = shownPanel(state, projects)
    if (!panel) return null
    if (panelProjects.get(panel) === projectPath) return panel
    const summary = useSessionsStore.getState().byId[panel]
    return summary && sessionFolder(summary) === projectPath ? panel : null
  }
  if (state.main.kind === 'task') {
    const panel = taskPanel(state.main.taskId)
    return panelProjects.get(panel) === projectPath ? panel : null
  }
  if (fromPanel) {
    // Interactions inside the side panel (such as the file tree or Git pane) target the displayed
    // side panel, which in split view may belong to an unfocused pane kept open beside the focus.
    const displayed = shownPanel(state, projects)
    if (displayed) {
      if (panelProjects.get(displayed) === projectPath) return displayed
      const owner = allPanes(state.layout).find(
        (candidate) => panelOf(candidate.view, state.projectPath, projects) === displayed,
      )
      if (owner && paneProjectPath(owner.view, state.projectPath, projects) === projectPath) {
        return displayed
      }
    }
  }
  const view = focusedPane(state.layout).view
  const panel = panelOf(view, state.projectPath, projects)
  if (!panel) return null
  if (
    paneProjectPath(view, state.projectPath, projects) === projectPath ||
    panelProjects.get(panel) === projectPath
  ) {
    return panel
  }
  if (view.kind === 'session') {
    const summary = useSessionsStore.getState().byId[view.sessionId]
    if (summary && sessionFolder(summary) === projectPath) return panel
  }
  return null
}

/** Resolves the project owning `panel` from explicit notes, live session metadata, or draft keys. */
export function resolvePanelProject(panel: string): string | undefined {
  const noted = panelProjects.get(panel)
  if (noted) return noted
  const summary = useSessionsStore.getState().byId[panel]
  if (summary) {
    const folder = sessionFolder(summary)
    if (folder) return folder
  }
  if (panel.startsWith(DRAFT_BROWSER_PREFIX) && !panel.startsWith(DRAFT_NO_PROJECT_PREFIX)) {
    const path = panel.slice(DRAFT_BROWSER_PREFIX.length)
    if (path) return path
  }
  return undefined
}

/** All panels currently known to belong to `projectPath`, including unmounted panels with tabs. */
export function panelsOf(projectPath: string): string[] {
  const panels = new Set<string>()
  for (const [panel, project] of panelProjects) {
    if (project === projectPath) panels.add(panel)
  }
  for (const panel of Object.keys(useViewStore.getState().sideDocs)) {
    if (panels.has(panel) || panelProjects.has(panel)) continue
    if (resolvePanelProject(panel) === projectPath) panels.add(panel)
  }
  return [...panels]
}

/** Map of every noted or resolvable panel to its owning project path. */
export function panelProjectMap(): Map<string, string> {
  const owners = new Map<string, string>(panelProjects)
  for (const panel of Object.keys(useViewStore.getState().sideDocs)) {
    if (owners.has(panel)) continue
    const owner = resolvePanelProject(panel)
    if (owner) owners.set(panel, owner)
  }
  return owners
}

/** Whether `panel` belongs to an archived session not currently displayed in any pane. */
function isInactiveArchivedPanel(panel: string): boolean {
  const byId = useSessionsStore.getState().byId
  if (!byId[panel] || !sessionArchived(byId, panel)) return false
  const { layout } = useViewStore.getState()
  return !allPanes(layout).some(
    (pane) => pane.view.kind === 'session' && pane.view.sessionId === panel,
  )
}

/** Whether another active panel of the project (other than `except`) holds the tab `key`. */
export function heldElsewhere(projectPath: string, key: string, except: string): boolean {
  const { sideDocs } = useViewStore.getState()
  return panelsOf(projectPath).some(
    (panel) =>
      panel !== except &&
      !isInactiveArchivedPanel(panel) &&
      sideDocs[panel]?.some((tab) => docKey(tab) === key),
  )
}

/** Whether an open file currently holds unsaved edits or an in-flight save. */
export function hasUnsavedEdits<T extends { dirty: boolean; saving: boolean }>(
  file: T | undefined,
): file is T {
  return Boolean(file && (file.dirty || file.saving))
}

/** Pins `path` across every panel of `projectPath` so single-click previews cannot replace it. */
export function pinFileAcrossPanels(projectPath: string, path: string): void {
  const key = `file:${path}`
  for (const panel of panelsOf(projectPath)) keepDoc(panel, key)
}

/**
 * Pins any file preview tab in `panel` (other than `excludeId`) that holds unsaved edits before a
 * new preview open can replace it and release the shared buffer.
 */
export function pinUnsavedPreviewTab(
  panel: string,
  excludeId: string,
  isUnsaved: (id: string) => boolean,
): void {
  const existing = useViewStore
    .getState()
    .sideDocs[panel]?.find(
      (tab): tab is FileDocTab => tab.kind === 'file' && tab.preview && tab.id !== excludeId,
    )
  if (existing && isUnsaved(existing.id)) {
    keepDoc(panel, docKey(existing))
  }
}
