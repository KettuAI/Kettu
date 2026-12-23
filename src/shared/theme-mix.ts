// Accessor for persisted theme mix overrides; defaults every slot to follow the chosen theme
// and keeps theme-supplied app and tray icons opt-in.

import type { ComponentId } from './theme-components/catalog'
import { BUILTIN_THEME_ID, THEME_ID, type InstalledTheme } from './themes'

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
  /** The theme each part of the interface takes its drawing from, when not the chosen one. */
  components: Readonly<Record<string, string>>
}

export const DEFAULT_THEME_MIX: ThemeMixSettings = {
  backgrounds: 'theme',
  fileIcons: 'theme',
  sounds: 'theme',
  code: 'theme',
  appIcon: false,
  trayIcon: false,
  components: {},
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
    components: readComponentPicks(appearance['themeComponents']),
  }
}

/** The picked theme by component id; what does not read follows the chosen theme. */
export function readComponentPicks(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && THEME_ID.test(entry[1]),
    ),
  )
}

/** A theme that brings components and nothing else: using it leaves the colors as they are. */
export function isComponentPack({ theme, components, hasCss }: InstalledTheme): boolean {
  const { light, dark, fonts, tokens, backgrounds, window, icons, sounds } = theme
  return (
    (components?.length ?? 0) > 0 &&
    !hasCss &&
    [light, dark, fonts, tokens, backgrounds, window, icons, sounds].every((part) => !part)
  )
}

/** The parts a theme draws, without those whose template or style has a mistake. */
export function workingComponents({
  components = [],
  componentProblems = [],
}: InstalledTheme): ComponentId[] {
  const wrong = new Set<string>(
    componentProblems.map(({ file }) => file.replace(/^components\/|\.(?:html|css)$/g, '')),
  )
  return components.filter((id) => !wrong.has(id))
}

/** Whether every part a component pack draws is the one in use. */
export function packInUse(item: InstalledTheme, picks: Readonly<Record<string, string>>): boolean {
  const drawn = workingComponents(item)
  return drawn.length > 0 && drawn.every((id) => picks[id] === item.id)
}

/** What using a theme changes: its own look, or for a component pack only the parts it draws. */
export function themeChoice(
  id: string,
  installed: readonly InstalledTheme[],
  picks: Readonly<Record<string, string>>,
): { colorTheme: string } | { themeComponents: Record<string, string> } {
  const item = installed.find((entry) => entry.id === id)
  if (!item || !isComponentPack(item)) return { colorTheme: id }
  return {
    themeComponents: {
      ...picks,
      ...Object.fromEntries(workingComponents(item).map((component) => [component, id])),
    },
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

export interface ResolvedMixOwner {
  id: string
  /** True when the owner's per-theme tweaks apply (false when explicitly forced to untweaked built-in). */
  useTweaks: boolean
}

/** Resolves a mix choice to an owner theme id and whether that theme's tweaks should apply. */
export function resolveMixOwner(
  chosenId: string,
  choice: ThemeMixChoice,
  installedIds: ReadonlySet<string> | readonly string[],
): ResolvedMixOwner {
  const installed = toIdSet(installedIds)
  if (choice === 'builtin' || choice === BUILTIN_THEME_ID) {
    return { id: BUILTIN_THEME_ID, useTweaks: false }
  }
  if (choice === 'theme') {
    if (chosenId === BUILTIN_THEME_ID) return { id: BUILTIN_THEME_ID, useTweaks: true }
    if (installed.has(chosenId)) return { id: chosenId, useTweaks: true }
    return { id: BUILTIN_THEME_ID, useTweaks: false }
  }
  if (installed.has(choice)) return { id: choice, useTweaks: true }
  if (chosenId === BUILTIN_THEME_ID) return { id: BUILTIN_THEME_ID, useTweaks: true }
  if (installed.has(chosenId)) return { id: chosenId, useTweaks: true }
  return { id: BUILTIN_THEME_ID, useTweaks: false }
}

/** Collects every theme id allowed to serve assets under the current theme, mix, and active tweaks. */
export function collectAllowedThemeIds(
  chosenId: string,
  mix: ThemeMixSettings,
  installedIds: ReadonlySet<string> | readonly string[],
  safeMode = false,
  tweakedIds?: ReadonlySet<string> | readonly string[],
): Set<string> {
  const allowed = new Set<string>()
  if (safeMode) return allowed
  const installed = toIdSet(installedIds)
  const tweaked = tweakedIds ? toIdSet(tweakedIds) : null
  const addOwner = (owner: ResolvedMixOwner): void => {
    if (owner.id === BUILTIN_THEME_ID) {
      if (owner.useTweaks && tweaked?.has(BUILTIN_THEME_ID)) allowed.add(BUILTIN_THEME_ID)
      return
    }
    if (installed.has(owner.id)) allowed.add(owner.id)
  }
  addOwner({
    id: chosenId === BUILTIN_THEME_ID || installed.has(chosenId) ? chosenId : BUILTIN_THEME_ID,
    useTweaks: chosenId === BUILTIN_THEME_ID || installed.has(chosenId),
  })
  addOwner(resolveMixOwner(chosenId, mix.backgrounds, installed))
  addOwner(resolveMixOwner(chosenId, mix.fileIcons, installed))
  addOwner(resolveMixOwner(chosenId, mix.sounds, installed))
  addOwner(resolveMixOwner(chosenId, mix.code, installed))
  for (const id of Object.values(mix.components)) if (installed.has(id)) allowed.add(id)
  return allowed
}
