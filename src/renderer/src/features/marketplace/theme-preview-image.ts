// Where a theme's preview picture comes from: the package's image for the color mode the app is
// in now, or null so the caller renders the real interface instead.

import { themePreviewAsset, type Theme, type ThemeMode } from '@shared/themes'
import { useDark } from '@renderer/hooks/use-dark'
import { useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { useThemesStore } from '@renderer/stores/themes'

/** The color mode the app shows now. */
export function useColorMode(): ThemeMode {
  return useDark() ? 'dark' : 'light'
}

/**
 * The URL of an installed theme's preview image for `mode` (the app's current mode when left
 * out): its `previews` entry for that mode, a single-mode theme's own image, then the older
 * single `preview`; null when the package has none.
 */
export function useThemePreviewImage(
  themeId: string | null,
  theme: Theme | null | undefined,
  mode?: ThemeMode,
): string | null {
  const current = useColorMode()
  const revision = useThemesStore((s) => s.revision)
  return useThemeAssetUrl(themeId, themePreviewAsset(theme ?? null, mode ?? current), revision)
}
