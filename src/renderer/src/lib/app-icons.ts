import curledInkUrl from '@renderer/assets/kettu-icon-curled-ink.svg'
import curledNightUrl from '@renderer/assets/kettu-icon-curled-night.svg'
import curledSnowUrl from '@renderer/assets/kettu-icon-curled-snow.svg'
import curledWarmUrl from '@renderer/assets/kettu-icon-curled-warm.svg'
import inkSheetsUrl from '@renderer/assets/kettu-icon-ink-sheets.svg'
import inkUrl from '@renderer/assets/kettu-icon-ink.svg'
import orangeFlatUrl from '@renderer/assets/kettu-icon-orange-flat.svg'
import origamiIndigoUrl from '@renderer/assets/kettu-icon-origami-indigo.svg'
import origamiInkUrl from '@renderer/assets/kettu-icon-origami-ink.svg'
import origamiKettuUrl from '@renderer/assets/kettu-icon-origami-kettu.svg'
import origamiNightUrl from '@renderer/assets/kettu-icon-origami-night.svg'
import origamiOrangeUrl from '@renderer/assets/kettu-icon-origami-orange.svg'
import origamiPaperUrl from '@renderer/assets/kettu-icon-origami-paper.svg'
import origamiRoseUrl from '@renderer/assets/kettu-icon-origami-rose.svg'
import origamiSageUrl from '@renderer/assets/kettu-icon-origami-sage.svg'
import origamiWarmUrl from '@renderer/assets/kettu-icon-origami-warm.svg'
import paperSheetsUrl from '@renderer/assets/kettu-icon-paper-sheets.svg'
import paperUrl from '@renderer/assets/kettu-icon-paper.svg'
import kettuUrl from '@renderer/assets/kettu-icon.svg'
import { DEFAULT_SETTINGS, normalizeAppIcon, type AppIcon } from '@shared/settings'

/** Preview URL for each selectable desktop app icon. */
export const APP_ICON_URLS: Readonly<Record<AppIcon, string>> = {
  kettu: kettuUrl,
  ink: inkUrl,
  paper: paperUrl,
  'orange-flat': orangeFlatUrl,
  'ink-sheets': inkSheetsUrl,
  'paper-sheets': paperSheetsUrl,
  'origami-kettu': origamiKettuUrl,
  'origami-warm': origamiWarmUrl,
  'origami-orange': origamiOrangeUrl,
  'origami-ink': origamiInkUrl,
  'origami-paper': origamiPaperUrl,
  'origami-night': origamiNightUrl,
  'origami-sage': origamiSageUrl,
  'origami-indigo': origamiIndigoUrl,
  'origami-rose': origamiRoseUrl,
  'curled-warm': curledWarmUrl,
  'curled-night': curledNightUrl,
  'curled-snow': curledSnowUrl,
  'curled-ink': curledInkUrl,
}

/** Resolves an icon id (or legacy `'default'`) to its preview URL, falling back to `kettu`. */
export function appIconUrl(icon: AppIcon | string | null | undefined): string {
  const normalized = normalizeAppIcon(icon) ?? DEFAULT_SETTINGS.appearance.appIcon
  return APP_ICON_URLS[normalized]
}

/** Whether the app bundle's icon can follow the choice: only another icon than its own is written. */
export function syncsBundleIcon(icon: AppIcon | string | null | undefined): boolean {
  return (normalizeAppIcon(icon) ?? DEFAULT_SETTINGS.appearance.appIcon) !== 'kettu'
}
