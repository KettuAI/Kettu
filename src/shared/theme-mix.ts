// Accessor for persisted theme mix overrides; defaults every slot to follow the chosen theme
// and keeps theme-supplied app and tray icons opt-in.

import { BUILTIN_THEME_ID, THEME_ID } from './themes'

export type ThemeMixSlot = 'backgrounds' | 'fileIcons' | 'sounds' | 'code'

/** `'theme'` follows the active theme, `'builtin'` uses built-in Kettu, or an installed theme id. */
export type ThemeMixChoice = 'theme' | 'builtin' | (string & {})

export interface ThemeMixSettings {
  backgrounds: ThemeMixChoice
  fileIcons: ThemeMixChoice
  sounds: ThemeMixChoice
  code: ThemeMixChoice
  appIcon: boolean
  trayIcon: boolean
}

export const DEFAULT_THEME_MIX: ThemeMixSettings = {
  backgrounds: 'theme',
  fileIcons: 'theme',
  sounds: 'theme',
  code: 'theme',
  appIcon: false,
  trayIcon: false,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeMixChoice(value: unknown): ThemeMixChoice {
  if (typeof value !== 'string') return 'theme'
  if (value === 'theme' || value === 'builtin' || value === BUILTIN_THEME_ID) {
    return value === BUILTIN_THEME_ID ? 'builtin' : value
  }
  return THEME_ID.test(value) ? value : 'theme'
}

/**
 * Reads optional persisted mix choices from `appearance`; falls back to "follow theme" for every
 * mix slot and `false` for opt-in app/tray icons when not configured.
 */
export function readThemeMix(appearance: unknown): ThemeMixSettings {
  if (!isRecord(appearance)) return { ...DEFAULT_THEME_MIX }
  const rawMix = isRecord(appearance['themeMix']) ? appearance['themeMix'] : null
  const appIconOptIn =
    appearance['appIcon'] === 'theme' ||
    appearance['useThemeAppIcon'] === true ||
    rawMix?.['appIcon'] === true
  const trayIconOptIn =
    appearance['trayIconStyle'] === 'theme' ||
    appearance['useThemeTrayIcon'] === true ||
    rawMix?.['trayIcon'] === true
  return {
    backgrounds: normalizeMixChoice(rawMix?.['backgrounds'] ?? rawMix?.['background']),
    fileIcons: normalizeMixChoice(rawMix?.['fileIcons']),
    sounds: normalizeMixChoice(rawMix?.['sounds']),
    code: normalizeMixChoice(rawMix?.['code']),
    appIcon: appIconOptIn,
    trayIcon: trayIconOptIn,
  }
}

function toIdSet(installedIds: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return installedIds instanceof Set ? installedIds : new Set(installedIds)
}

/** Resolves a mix choice to an installed theme id, or `BUILTIN_THEME_ID` when built-in applies. */
export function resolveMixThemeId(
  chosenId: string,
  choice: ThemeMixChoice,
  installedIds: ReadonlySet<string> | readonly string[],
): string {
  const installed = toIdSet(installedIds)
  if (choice === 'builtin' || choice === BUILTIN_THEME_ID) return BUILTIN_THEME_ID
  if (choice === 'theme') {
    return chosenId !== BUILTIN_THEME_ID && installed.has(chosenId) ? chosenId : BUILTIN_THEME_ID
  }
  if (installed.has(choice)) return choice
  return chosenId !== BUILTIN_THEME_ID && installed.has(chosenId) ? chosenId : BUILTIN_THEME_ID
}

/** Collects every installed theme id allowed to serve assets under the current theme and mix. */
export function collectAllowedThemeIds(
  chosenId: string,
  mix: ThemeMixSettings,
  installedIds: ReadonlySet<string> | readonly string[],
  safeMode = false,
): Set<string> {
  const allowed = new Set<string>()
  if (safeMode) return allowed
  const installed = toIdSet(installedIds)
  const addIfInstalled = (id: string): void => {
    if (id !== BUILTIN_THEME_ID && installed.has(id)) allowed.add(id)
  }
  addIfInstalled(chosenId)
  addIfInstalled(resolveMixThemeId(chosenId, mix.backgrounds, installed))
  addIfInstalled(resolveMixThemeId(chosenId, mix.fileIcons, installed))
  addIfInstalled(resolveMixThemeId(chosenId, mix.sounds, installed))
  addIfInstalled(resolveMixThemeId(chosenId, mix.code, installed))
  return allowed
}
