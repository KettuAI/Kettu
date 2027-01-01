import '@renderer/styles/affect/settings-appearance.css'
import '@renderer/styles/affect/settings-harnesses.css'
import '@renderer/styles/affect/settings-remote.css'
import '@renderer/styles/affect/settings-shortcuts.css'
import '@renderer/styles/affect/settings-ssh.css'
import '@renderer/styles/affect/settings-model-line.css'
import '@renderer/styles/sync-settings.css'
import { css as integrationsCss } from '@renderer/components/affect/integrations'
import { css as modelsCss } from '@renderer/components/affect/settings-models'
import { SETTINGS_CORE_STYLES } from '@renderer/features/settings/settings-styles'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'

/** With the search field and the item tiles of the skills and MCP page. */
const BOT_STYLES: readonly PersistentStyleSheet[] = [
  ...SETTINGS_CORE_STYLES,
  { id: 'ui-settings-models', css: modelsCss },
  { id: 'ui-screen-integrations', css: integrationsCss },
]

/** The Settings stylesheets New Bot and Manage draw their cards, rows and controls with. */
export function BotSettingsStyles() {
  usePersistentStyles(BOT_STYLES)
  return null
}
