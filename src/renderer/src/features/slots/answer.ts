// What a plugin's script answers a click with: a notice, an error that names what was clicked, or
// one of its views to open. The same for an action of Search and one of any slot.

import type { PluginViewActionResult } from '@shared/plugin-views'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { showPluginView } from './show-view'

export interface ClickedAction {
  /** The host the plugin is on, null being this computer. */
  hostId: string | null
  pluginId: string
  /** The action's title, which its failures name. */
  label: string
}

/** Runs what was clicked and shows the answer. Nothing throws: a failure is a toast. */
export async function answerClick(
  { hostId, pluginId, label }: ClickedAction,
  ask: () => Promise<PluginViewActionResult>,
): Promise<void> {
  const failed = (text: string, detail?: string) =>
    toast(
      text,
      {
        label: i18n.t('plugin-views:slots.openPlugin'),
        onClick: () => openPluginPage(pluginId, { hostId }),
      },
      { tone: 'warning', ...(detail ? { description: detail } : {}) },
    )
  try {
    const result = await ask()
    if (!result.ok) {
      const { code, detail } = result.error
      return failed(i18n.t(`plugin-views:actionError.${code}`, { label }), detail)
    }
    if (result.notice) toast(result.notice, undefined, { tone: 'success' })
    if (result.open) {
      const { view, params } = result.open
      showPluginView({ hostId, pluginId, viewId: view, params })
    }
  } catch (error) {
    failed(errorMessage(error))
  }
}
