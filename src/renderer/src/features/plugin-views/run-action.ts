// Running an action a plugin declares for Search, which the host asks the plugin's script to answer.

import type { PluginViewPlace } from '@shared/plugin-views'
import { answerClick, type ClickedAction } from '@renderer/features/slots/answer'
import { focusedPane } from '@renderer/features/split/layout'
import { hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { currentLocale } from '@renderer/lib/i18n'
import { useProjectsStore } from '@renderer/stores/projects'
import { paneProjectPath, sessionsShown, useViewStore } from '@renderer/stores/view'

export interface PluginActionTarget extends ClickedAction {
  actionId: string
}

/** The session in front, or the project of a new one, when it is on the plugin's host. */
export function placeInFront(host: string | null): PluginViewPlace {
  const { main, layout, projectPath: selected } = useViewStore.getState()
  if (!sessionsShown(main)) return {}
  const { view } = focusedPane(layout)
  const { projects } = useProjectsStore.getState()
  const projectPath = paneProjectPath(view, selected, projects)
  if (projectPath === null || hostOfPath(projectPath) !== host) return {}
  return view.kind === 'session' ? { sessionId: view.sessionId } : { projectPath }
}

export function runPluginAction(target: PluginActionTarget): Promise<void> {
  const { hostId, pluginId, actionId } = target
  return answerClick(target, () =>
    hostAt(hostId, 'plugins.actionRun', {
      pluginId,
      actionId,
      ...placeInFront(hostId),
      locale: currentLocale(),
    }),
  )
}
