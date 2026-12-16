// Shared Settings stylesheets consumed by both the Settings modal and full-page Bot screens.

import { css as shellCss } from '@renderer/components/affect/app-shell'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import type { PersistentStyleSheet } from '@renderer/lib/persistent-styles'

/** Core Settings stylesheets (app shell, general cards/rows, security controls/badges). */
export const SETTINGS_CORE_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-app-shell', css: shellCss },
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
]
