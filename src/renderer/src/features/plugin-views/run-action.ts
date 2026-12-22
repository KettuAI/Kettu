// Running an action a plugin declares for Search, which the host asks the plugin's script to answer.

import { answerClick, type ClickedAction } from '@renderer/features/slots/answer'
import { hostAt } from '@renderer/lib/host'

export interface PluginActionTarget extends ClickedAction {
  actionId: string
}

export function runPluginAction(target: PluginActionTarget): Promise<void> {
  const { hostId, pluginId, actionId } = target
  return answerClick(target, () => hostAt(hostId, 'plugins.actionRun', { pluginId, actionId }))
}
