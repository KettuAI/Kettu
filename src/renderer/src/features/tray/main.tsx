import './tray.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveLocale } from '@shared/locale'
import type { TrayPanelApi } from '@shared/tray'
import { ThemeUiIconsProvider } from '@renderer/lib/themed-hugeicons'
import { applyAppearance, applyTheme, followSystemMode } from './appearance'
import { showLanguage } from './i18n'
import { trayController, useTrayStore } from './store'
import { followThemeParts } from './theme-parts'
import { TrayRoot } from './tray-panel'

// The panel's page has its own preload, which exposes these calls alone.
const api = window.kettu as unknown as TrayPanelApi
const controller = trayController(api)

// The look and the language follow the settings and the theme as they are read and change.
useTrayStore.subscribe((state, previous) => {
  const { settings, themes } = state
  if (settings && settings !== previous.settings) {
    applyAppearance(settings)
    const locale = resolveLocale(settings.general.language, api.systemLocale)
    if (locale !== state.language) {
      showLanguage(locale).then(
        () => useTrayStore.setState({ language: locale }),
        (error: unknown) => console.error('The menu bar panel could not read its strings', error),
      )
    }
  }
  if (themes && themes !== previous.themes) applyTheme(themes)
  if (settings !== previous.settings || themes !== previous.themes) followThemeParts(state)
})
followSystemMode(() => {
  const { shown, settings } = useTrayStore.getState()
  return shown ? settings : null
})

api.tray.onShown(() => controller.open())
api.tray.onHidden(() => controller.close())
// A new page starts as shown.
controller.open()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeUiIconsProvider>
      <TrayRoot api={api} controller={controller} />
    </ThemeUiIconsProvider>
  </StrictMode>,
)
