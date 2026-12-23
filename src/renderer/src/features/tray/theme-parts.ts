// The parts of the panel the theme in use draws. Always loaded, so it stays tiny: what reads and
// draws templates, and the window's strings they need, come in with the first theme that has some.

import type { ComponentType, ReactNode } from 'react'
import { create } from 'zustand'
import { readThemeMix } from '@shared/theme-mix'
import { BUILTIN_THEME_ID, type ThemesState } from '@shared/themes'
import { isTrayThemePart } from '@shared/tray'
import { componentSources, syncThemeComponents } from '@renderer/features/theme-components/sync'
import { applyLanguage } from '@renderer/lib/i18n'
import { applySettings } from '@renderer/stores/settings-store'
import type { AccountProps } from './limit-cells'
import type { TrayState } from './store'
import type { TrayWidgetProps } from './widgets'

interface ThemeParts {
  /** What draws a widget and an account from the theme's templates, given Kettu's own drawing. */
  views: {
    Widget: ComponentType<TrayWidgetProps & { children: ReactNode }>
    Account: ComponentType<AccountProps & { children: ReactNode }>
  } | null
  /** The first drawing waits for them, so the panel does not change its look as it opens. */
  held: boolean
}

export const useThemeParts = create<ThemeParts>()(() => ({ views: null, held: false }))

/** The longest the first drawing waits, as the window's does. */
const HOLD_MS = 600

let shownKey = '[]'
let generation = 0

/** The theme that shows, as the window tells it: none in safe mode or while the chosen one fails. */
function shownId({ safeMode, failed, installed, chosen }: ThemesState): string | null {
  if (safeMode?.active || failed || chosen === BUILTIN_THEME_ID) return null
  return installed.some(({ id }) => id === chosen) ? chosen : null
}

/** Brings in what the theme draws of the panel, once it, the user's picks or its files change. */
export function followThemeParts({ settings, themes, language }: TrayState): void {
  if (!settings || !themes) return
  const picks = readThemeMix(settings.appearance).components
  const sources = new Map(
    [...componentSources(themes, shownId(themes), picks)].filter(([id]) => isTrayThemePart(id)),
  )
  const drawn = sources.size > 0
  // The templates' formats and the limits read the window's own store.
  if (drawn) applySettings(settings)
  const from = new Set(sources.values())
  const key = JSON.stringify(
    drawn
      ? [
          settings.general.language,
          [...sources],
          themes.installed.flatMap(({ id, edits, assets, marketplace, github }) =>
            from.has(id) ? [[id, edits, assets, marketplace?.version, github?.commit]] : [],
          ),
        ]
      : [],
  )
  if (key === shownKey) return
  shownKey = key
  const mine = ++generation
  const current = (): boolean => mine === generation
  if (!drawn) {
    useThemeParts.setState({ views: null, held: false })
    void syncThemeComponents(sources, themes.installed, mine, current)
    return
  }
  const release = (): void => useThemeParts.setState({ held: false })
  if (language === null) {
    useThemeParts.setState({ held: true })
    setTimeout(release, HOLD_MS)
  }
  Promise.all([
    import('./themed'),
    applyLanguage(settings.general.language),
    syncThemeComponents(sources, themes.installed, mine, current),
  ])
    .then(([views]) => {
      if (current()) useThemeParts.setState({ views, held: false })
    })
    .catch((error: unknown) => {
      console.error('The menu bar panel could not load what the theme draws', error)
      if (current()) release()
    })
}
