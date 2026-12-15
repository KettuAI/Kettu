import type { BundledTheme, ThemeRegistration } from 'shiki'
import { THEME_MODES, themeVariant, type Theme } from '@shared/themes'
import {
  DEFAULT_CODE_THEMES,
  getResolvedCustomCodeTheme,
  isBundledCodeTheme,
  type CodeTheme,
  type CodeThemes,
} from '@renderer/lib/theme-code-registry'
import { useThemesStore } from '@renderer/stores/themes'
import {
  isKettuCodeTheme,
  KETTU_CODE_THEMES,
  kettuCodeTheme,
  type KettuCodeTheme,
} from './kettu-code-theme'

export {
  DEFAULT_CODE_THEMES,
  isKettuCodeTheme,
  KETTU_CODE_THEMES,
  kettuCodeTheme,
  type CodeTheme,
  type CodeThemes,
  type KettuCodeTheme,
}

export const isCodeTheme = (id: string): id is BundledTheme => isBundledCodeTheme(id)

/** What Shiki and Streamdown take for a theme: its registration if custom/built in, else bundled id. */
export function codeThemeInput(theme: CodeTheme): BundledTheme | ThemeRegistration {
  const custom = getResolvedCustomCodeTheme(theme)
  if (custom) return custom
  if (isKettuCodeTheme(theme)) {
    return kettuCodeTheme(theme === KETTU_CODE_THEMES.dark ? 'dark' : 'light')
  }
  if (isCodeTheme(theme)) return theme
  return kettuCodeTheme('dark')
}

/** The themes code takes in each mode under a theme, or under the built-in one for null. */
export function codeThemes(theme: Theme | null): CodeThemes {
  const store = useThemesStore.getState()
  if (theme === store.shown) return store.codeThemes
  const [light, dark] = THEME_MODES.map((mode) => {
    const code = theme ? themeVariant(theme, mode)?.code : undefined
    return code !== undefined && isCodeTheme(code) ? code : DEFAULT_CODE_THEMES[mode]
  }) as [CodeTheme, CodeTheme]
  return { light, dark }
}

/** The shown theme's code themes; the same object while they stay the same. */
export function useCodeThemes(): CodeThemes {
  return useThemesStore((s) => s.codeThemes)
}
