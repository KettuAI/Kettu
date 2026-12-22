import type { ComponentId } from '@shared/theme-components/catalog'
import type { ThemeComponentLayout } from '@shared/theme-components/layout'
import { readThemeMix } from '@shared/theme-mix'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { useThemeComponentsStore, type ActiveComponent } from './active'

/** The template that draws this part, or null while Kettu draws it itself. */
export function useThemeComponent<Id extends ComponentId>(id: Id): ActiveComponent<Id> | null {
  return useThemeComponentsStore((s) => (s.active[id] as ActiveComponent<Id> | undefined) ?? null)
}

/** How the theme arranges a group, from the theme that draws it; undefined when it says nothing. */
export function useThemeLayout(id: ComponentId): ThemeComponentLayout | undefined {
  const pick = useSettingsStore((s) => readThemeMix(s.settings.appearance).components[id] ?? null)
  return useThemesStore((s) => {
    if (s.state.safeMode?.active) return undefined
    if (pick === null) return s.shown?.layout?.[id]
    return s.state.installed.find((item) => item.id === pick)?.theme.layout?.[id]
  })
}
