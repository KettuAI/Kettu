import { css as shellCss } from '@renderer/components/affect/app-shell'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as modelsCss } from '@renderer/components/affect/settings-models'
import { css as preferencesCss } from '@renderer/components/affect/settings-preferences'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'

const BOT_SETTINGS_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-app-shell', css: shellCss },
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
  { id: 'ui-settings-models', css: modelsCss },
  { id: 'ui-settings-preferences', css: preferencesCss },
]

/** The Settings stylesheets New Bot and Manage draw their cards, rows and controls with. */
export function BotSettingsStyles() {
  usePersistentStyles(BOT_SETTINGS_STYLES)
  return null
}
