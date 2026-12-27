import { readThemeMix, resolveMixOwner } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import { resolveThemeBackgrounds, type ThemeBackgroundRegion } from '@shared/themes'
import { useDark } from '@renderer/hooks/use-dark'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'

/** The background the chosen theme, or the one mixed in for backgrounds, has for `region`. */
export function useThemeBackground(region: ThemeBackgroundRegion) {
  const dark = useDark()
  const mode = dark ? 'dark' : 'light'
  const state = useThemesStore((s) => s.state)
  const appearance = useSettingsStore((s) => s.settings.appearance)

  const safeMode = state.safeMode?.active === true
  const installedIds = state.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const owner = safeMode ? null : resolveMixOwner(state.chosen, mix.backgrounds, installedIds)
  const targetTheme = owner
    ? resolveEffectiveTheme(state, owner.id, { includeTweaks: owner.useTweaks })
    : null

  const spec = targetTheme ? resolveThemeBackgrounds(targetTheme, mode)?.[region] : undefined
  return { owner, spec }
}

/** Whether a theme draws its own picture behind `region`. */
export function useHasThemeBackground(region: ThemeBackgroundRegion): boolean {
  return useThemeBackground(region).spec !== undefined
}
