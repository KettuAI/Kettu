// Registry and async loader for lifted bundled Shiki themes and format 2 package TextMate themes.

import type { BundledTheme, ThemeRegistration } from 'shiki'
import { bundledThemes, bundledThemesInfo } from 'shiki/themes'
import {
  DEFAULT_CODE_BLOCK_BG,
  liftBundledShikiTheme,
  liftCodeThemeColors,
  sanitizePackageCodeTheme,
} from '@shared/code-contrast'
import { readThemeMix, resolveMixOwner } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  gradientFallbackColor,
  parseColor,
  THEME_MODES,
  themeFallbacks,
  themeVariant,
  type Rgba,
  type Theme,
  type ThemeMode,
  type ThemesState,
} from '@shared/themes'
import {
  KETTU_CODE_THEMES,
  type KettuCodeTheme,
} from '@renderer/features/session/markdown/kettu-code-theme'

export { KETTU_CODE_THEMES, type KettuCodeTheme }
export type CodeTheme = BundledTheme | KettuCodeTheme | (string & {})
export type CodeThemes = Record<ThemeMode, CodeTheme>

export const DEFAULT_CODE_THEMES: CodeThemes = KETTU_CODE_THEMES

const BUNDLED: ReadonlySet<string> = new Set(bundledThemesInfo.map((info) => info.id))

export const isBundledCodeTheme = (id: string): id is BundledTheme => BUNDLED.has(id)

export const isPackageCodeThemeAsset = (value: string): boolean =>
  value.startsWith('assets/') && value.toLowerCase().endsWith('.json')

const resolvedCustomThemes = new Map<string, ThemeRegistration>()

export function getResolvedCustomCodeTheme(id: string): ThemeRegistration | undefined {
  return resolvedCustomThemes.get(id)
}

type CustomCodeThemeListener = (id: string, registration: ThemeRegistration) => void

const customThemeListeners = new Set<CustomCodeThemeListener>()

/**
 * Tells `listener` every custom code theme, those already here at once and each later one before
 * the interface switches to it. The diff views register them this way, so their library loads
 * with the first diff and not with the app.
 */
export function followCustomCodeThemes(listener: CustomCodeThemeListener): () => void {
  for (const [id, registration] of resolvedCustomThemes) listener(id, registration)
  customThemeListeners.add(listener)
  return () => void customThemeListeners.delete(listener)
}

function hashKey(value: string): string {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function codeBlockBgOf(theme: Theme | null, mode: ThemeMode): Rgba {
  const colors = theme ? themeVariant(theme, mode)?.colors : undefined
  if (!colors) return DEFAULT_CODE_BLOCK_BG[mode]
  let raw = colors['bg-code-block']
  if (!raw) {
    const fallbacks = new Map(themeFallbacks(colors))
    const from = fallbacks.get('bg-code-block')
    if (from) raw = colors[from]
  }
  if (!raw) return DEFAULT_CODE_BLOCK_BG[mode]
  const parsed = parseColor(raw) ?? gradientFallbackColor(raw)
  return parsed ? { ...parsed, a: 1 } : DEFAULT_CODE_BLOCK_BG[mode]
}

function bgSignature(bg: Rgba): string {
  return `${Math.round(bg.r * 255)}-${Math.round(bg.g * 255)}-${Math.round(bg.b * 255)}`
}

function registerLiftedTheme(id: string, registration: ThemeRegistration): void {
  resolvedCustomThemes.set(id, registration)
  for (const listener of customThemeListeners) listener(id, registration)
}

async function resolveModeCodeTheme(
  mode: ThemeMode,
  surfaceTheme: Theme | null,
  codeOwnerId: string,
  codeOwnerTheme: Theme | null,
  revision: number,
): Promise<CodeTheme> {
  const code = codeOwnerTheme ? themeVariant(codeOwnerTheme, mode)?.code : undefined
  if (!code) return DEFAULT_CODE_THEMES[mode]

  const bg = codeBlockBgOf(surfaceTheme, mode)
  const bgSig = bgSignature(bg)

  if (isBundledCodeTheme(code)) {
    const customId = `kettu-lifted-${mode}-${hashKey(`${code}:${bgSig}`)}`
    if (resolvedCustomThemes.has(customId)) return customId
    try {
      const mod = await bundledThemes[code]()
      const lifted = liftBundledShikiTheme(mod.default, customId, mode, bg)
      if (!lifted) return code
      registerLiftedTheme(customId, lifted)
      return customId
    } catch {
      return code
    }
  }

  if (isPackageCodeThemeAsset(code)) {
    const customId = `kettu-pkg-${mode}-${hashKey(`${codeOwnerId}:${revision}:${code}:${bgSig}`)}`
    if (resolvedCustomThemes.has(customId)) return customId
    try {
      const rawText = await window.kettu?.themes?.readCodeTheme?.(codeOwnerId, code)
      if (!rawText) return DEFAULT_CODE_THEMES[mode]
      const parsed: unknown = JSON.parse(rawText)
      const sanitized = sanitizePackageCodeTheme(parsed, customId, mode)
      if (!sanitized) return DEFAULT_CODE_THEMES[mode]
      const lifted = liftCodeThemeColors(sanitized, bg)
      registerLiftedTheme(customId, lifted)
      return customId
    } catch {
      return DEFAULT_CODE_THEMES[mode]
    }
  }

  return DEFAULT_CODE_THEMES[mode]
}

// Loads and lifts code themes for both light and dark modes, respecting safe mode and themeMix.code.
export async function prepareActiveCodeThemes(
  state: ThemesState,
  surfaceTheme: Theme | null,
  appearance: unknown,
  revision: number,
): Promise<CodeThemes> {
  if (state.safeMode?.active) return DEFAULT_CODE_THEMES
  const installedIds = state.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const owner = resolveMixOwner(state.chosen, mix.code, installedIds)
  const codeOwnerTheme = resolveEffectiveTheme(state, owner.id, { includeTweaks: owner.useTweaks })
  if (!codeOwnerTheme) return DEFAULT_CODE_THEMES

  const [light, dark] = (await Promise.all(
    THEME_MODES.map((mode) =>
      resolveModeCodeTheme(mode, surfaceTheme, owner.id, codeOwnerTheme, revision),
    ),
  )) as [CodeTheme, CodeTheme]
  return { light, dark }
}
