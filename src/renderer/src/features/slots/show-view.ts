// Where a plugin's view opens when its script asks for it: on its own page when it is one of the
// sidebar's, else in a tab beside the session in view when that runs on the plugin's computer, else
// on a page in the main area.

import { focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { openPluginMain, type PluginPageTarget } from '@renderer/stores/plugin-page'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  isNewSessionPanel,
  newSessionPanelHost,
  openPluginPane,
  paneProjectPath,
  panelOf,
  sessionsShown,
  useViewStore,
} from '@renderer/stores/view'

/** The side panel of the session in view, when it is on the host. */
function panelOn(hostId: string | null): string | null {
  const state = useViewStore.getState()
  if (!sessionsShown(state.main)) return null
  const projects = useProjectsStore.getState().projects
  const view = focusedPane(state.layout).view
  const panel = panelOf(view, state.projectPath, projects)
  if (!panel) return null
  const projectPath = paneProjectPath(view, state.projectPath, projects)
  const on =
    projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  return on === hostId ? panel : null
}

function isSidebarView({ hostId, pluginId, viewId }: PluginPageTarget): boolean {
  const pages = usePluginSurfacesStore.getState().byHost[hostId ?? '']?.slots['sidebar.page'] ?? []
  return pages.some(({ decl, plugin }) => plugin.pluginId === pluginId && decl.view === viewId)
}

export function showPluginView(target: PluginPageTarget): void {
  const panel = isSidebarView(target) ? null : panelOn(target.hostId)
  if (panel === null) return openPluginMain(target)
  const { pluginId, viewId, params } = target
  openPluginPane(panel, { pluginId, viewId, params })
}
