// What a plugin's script answers a click with: a notice, an error that names what was clicked, or
// one of its views to open. The same for an action of Search and one of any slot.

import type { PluginViewActionResult, PluginViewError } from '@shared/plugin-views'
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

/** Says that a plugin's part failed, in its words, with a way to the plugin. */
function failed({ hostId, pluginId }: ClickedAction, text: string, detail?: string): void {
  toast(
    text,
    {
      label: i18n.t('plugin-views:slots.openPlugin'),
      onClick: () => openPluginPage(pluginId, { hostId }),
    },
    { tone: 'warning', ...(detail ? { description: detail } : {}) },
  )
}

export function clickFailed(clicked: ClickedAction, { code, detail }: PluginViewError): void {
  failed(clicked, i18n.t(`plugin-views:actionError.${code}`, { label: clicked.label }), detail)
}

/**
 * Runs what was clicked and shows the answer. Nothing throws: a failure is a toast. `answered` takes
 * what the answer holds beyond a notice and a view.
 */
export async function answerClick<T extends PluginViewActionResult>(
  clicked: ClickedAction,
  ask: () => Promise<T>,
  answered?: (result: Extract<T, { ok: true }>) => void,
): Promise<void> {
  const { hostId, pluginId } = clicked
  try {
    const result = await ask()
    if (!result.ok) return clickFailed(clicked, result.error)
    answered?.(result as Extract<T, { ok: true }>)
    if (result.notice) toast(result.notice, undefined, { tone: 'success' })
    if (result.open) {
      const { view, params } = result.open
      showPluginView({ hostId, pluginId, viewId: view, params })
    }
  } catch (error) {
    failed(clicked, errorMessage(error))
  }
}
