// The window's look on the panel's page: the color mode, the chosen theme, the user's faces and
// reduce motion, written on <html> as the window writes them.

import type { SettingsFile } from '@shared/settings'
import type { Theme, ThemesState } from '@shared/themes'
import { showColorMode } from '@renderer/lib/color-mode'
import { applyThemeStyle } from '@renderer/lib/theme-style'
import { applyUserFonts } from '@renderer/lib/user-fonts'

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')

let shownTheme: string | undefined

export function applyAppearance(settings: SettingsFile): void {
  const { theme, reduceMotion, fonts } = settings.appearance
  const dark = theme === 'dark' || (theme === 'system' && darkQuery.matches)
  showColorMode(dark ? 'dark' : 'light', false)
  const root = document.documentElement
  root.dataset.reduceMotion = reduceMotion
  applyUserFonts(root, fonts)
}

export function applyTheme(state: ThemesState): void {
  const chosen = state.failed ? undefined : state.installed.find(({ id }) => id === state.chosen)
  const theme: Theme | null = chosen?.theme ?? null
  // Main's answers are new objects each time; a theme that stays the same is not written again.
  const key = JSON.stringify(theme)
  if (key === shownTheme) return
  shownTheme = key
  applyThemeStyle(theme)
}

/** Follows the system's color mode while the settings say to. */
export function followSystemMode(settings: () => SettingsFile | null): void {
  darkQuery.addEventListener('change', () => {
    const current = settings()
    if (current) applyAppearance(current)
  })
}
