import { SETTINGS_CORE_STYLES } from '@renderer/features/settings/settings-styles'
import { usePersistentStyles } from '@renderer/lib/persistent-styles'

/** The Settings stylesheets New Bot and Manage draw their cards, rows and controls with. */
export function BotSettingsStyles() {
  usePersistentStyles(SETTINGS_CORE_STYLES)
  return null
}
