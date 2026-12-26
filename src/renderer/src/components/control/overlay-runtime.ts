// Lightweight settings and theme bootstrap for standalone overlay windows.
// Applies the same DOM attributes and theme tokens as the main window without importing
// the main settings store, themes store, host RPC client, or full i18n catalogs.

import { useSyncExternalStore } from 'react'
import type { LanguageSetting } from '@shared/locale'
import {
  DEFAULT_CODE_SIZE,
  DEFAULT_TEXT_SIZE,
  DEFAULT_UI_SIZE,
  migrateCodeSize,
  normalizeTextSize,
  normalizeUiSize,
  shownReduceMotion,
  type SettingsFile,
} from '@shared/settings'
import type { ThemeTweak } from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  THEME_FORMAT,
  THEME_MODES,
  themePinnedMode,
  type Theme,
  type ThemeMode,
  type ThemesState,
  type ThemeVariant,
} from '@shared/themes'
import { showColorMode } from '@renderer/lib/color-mode'
import { syncReduceMotionStyles } from '@renderer/lib/conditional-styles'
import { invalidateThemeNoMotion } from '@renderer/lib/theme-no-motion'
import { applyThemeStyle, syncWindowTranslucencyAttr } from '@renderer/lib/theme-style'
import { applyUserFonts } from '@renderer/lib/user-fonts'

const darkQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null

let currentSettings: SettingsFile | null = null
let settingsLoaded = false
let shownThemeKey: string | undefined
let shownTheme: Theme | null = null
const listeners = new Set<() => void>()

type OverlayAppearance = Pick<
  SettingsFile['appearance'],
  | 'theme'
  | 'colorTheme'
  | 'themeMix'
  | 'uiSize'
  | 'textSize'
  | 'codeSize'
  | 'codeLigatures'
  | 'conversationWidth'
  | 'reduceMotion'
  | 'backgroundMotion'
  | 'powerSaving'
  | 'zoom'
  | 'fonts'
>

export interface OverlaySettings {
  appearance: OverlayAppearance
  computerUse: Pick<SettingsFile['computerUse'], 'stopShortcut'>
}

const FALLBACK_APPEARANCE: OverlayAppearance = {
  theme: 'system',
  colorTheme: 'default',
  themeMix: {},
  uiSize: DEFAULT_UI_SIZE,
  textSize: DEFAULT_TEXT_SIZE,
  codeSize: DEFAULT_CODE_SIZE,
  codeLigatures: false,
  conversationWidth: 'standard',
  reduceMotion: 'system',
  backgroundMotion: false,
  powerSaving: false,
  zoom: 1,
  fonts: {},
}

const FALLBACK_SETTINGS: OverlaySettings = {
  appearance: FALLBACK_APPEARANCE,
  computerUse: { stopShortcut: '' },
}

function emitSettings(): void {
  for (const listener of listeners) listener()
}

function subscribeSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getOverlaySettings(): OverlaySettings {
  return currentSettings ?? FALLBACK_SETTINGS
}

export function useOverlaySettings<T>(selector: (settings: OverlaySettings) => T): T {
  return useSyncExternalStore(
    subscribeSettings,
    () => selector(currentSettings ?? FALLBACK_SETTINGS),
    () => selector(FALLBACK_SETTINGS),
  )
}

function applyOverlayAppearance(appearance: OverlayAppearance, fade = false): void {
  const root = document.documentElement
  const { theme, uiSize, textSize, codeSize, codeLigatures, conversationWidth, zoom, fonts } =
    appearance
  const reduceMotion = shownReduceMotion(appearance)
  const dark = theme === 'dark' || (theme === 'system' && (darkQuery?.matches ?? false))
  showColorMode(dark ? 'dark' : 'light', fade)
  const textPx = normalizeTextSize(textSize) ?? DEFAULT_TEXT_SIZE
  const codePx = migrateCodeSize(codeSize) ?? DEFAULT_CODE_SIZE
  const codeOffset = codePx - DEFAULT_CODE_SIZE
  const uiPx = normalizeUiSize(uiSize) ?? DEFAULT_UI_SIZE
  root.dataset.uiSize = String(uiPx)
  root.style.setProperty('--ui-px', String(uiPx))
  root.dataset.textSize = String(textPx)
  root.style.setProperty('--prose-size', `${textPx}px`)
  root.dataset.codeSize = String(codePx)
  root.style.setProperty('--code-size-offset', `${codeOffset}px`)
  root.style.setProperty('--code-line-height-offset', `${Math.round(codeOffset * 1.7)}px`)
  root.style.setProperty('--code-ligatures', codeLigatures ? 'normal' : 'none')
  root.dataset.conversationWidth = conversationWidth
  root.dataset.reduceMotion = reduceMotion
  syncReduceMotionStyles(reduceMotion)
  invalidateThemeNoMotion()
  root.style.setProperty('--zoom', String(zoom))
  applyUserFonts(root, fonts)
}

function mergeOverlayVariant(
  base: ThemeVariant | undefined,
  patch: ThemeTweak[ThemeMode] | undefined,
): ThemeVariant {
  const colors = { ...(base?.colors ?? {}), ...(patch?.colors ?? {}) }
  const tokens =
    base?.tokens || patch?.tokens
      ? { ...(base?.tokens ?? {}), ...(patch?.tokens ?? {}) }
      : undefined
  const win = patch?.window === null ? undefined : (patch?.window ?? base?.window)
  return {
    colors,
    ...(tokens && Object.keys(tokens).length > 0 ? { tokens } : {}),
    ...(win ? { window: win } : {}),
  }
}

function resolveOverlayTheme(state: ThemesState): Theme | null {
  if (state.safeMode?.active) return null
  const id = state.chosen
  if (state.failed && state.failed.id === id) return null
  const base =
    id === BUILTIN_THEME_ID
      ? null
      : (state.installed.find((entry) => entry.id === id)?.theme ?? null)
  if (id !== BUILTIN_THEME_ID && !base) return null
  const tweak = state.tweaks?.[id]?.tweak
  if (!tweak) return base

  const hasVariantPatch = (mode: ThemeMode): boolean => {
    const v = tweak[mode]
    if (!v) return false
    return Boolean(
      (v.colors && Object.keys(v.colors).length > 0) ||
      (v.tokens && Object.keys(v.tokens).length > 0) ||
      v.window !== undefined,
    )
  }
  const hasAnyPatch =
    Boolean(tweak.fonts && Object.keys(tweak.fonts).length > 0) ||
    Boolean(tweak.tokens && Object.keys(tweak.tokens).length > 0) ||
    tweak.window !== undefined ||
    hasVariantPatch('light') ||
    hasVariantPatch('dark')
  if (!hasAnyPatch) return base

  const pinned = themePinnedMode(base)
  const merged: Theme = {
    format: THEME_FORMAT,
    name: base?.name ?? 'Kettu',
  }
  if (base?.fonts || tweak.fonts) {
    merged.fonts = { ...(base?.fonts ?? {}), ...(tweak.fonts ?? {}) }
  }
  if (base?.tokens || tweak.tokens) {
    merged.tokens = { ...(base?.tokens ?? {}), ...(tweak.tokens ?? {}) }
  }
  if (tweak.window !== null) {
    const win = tweak.window ?? base?.window
    if (win) merged.window = win
  }
  const modes: readonly ThemeMode[] = pinned ? [pinned] : THEME_MODES
  for (const mode of modes) {
    merged[mode] = mergeOverlayVariant(base?.[mode], tweak[mode])
  }
  return merged
}

function applyOverlayThemes(state: ThemesState): void {
  const next = resolveOverlayTheme(state)
  const key = JSON.stringify(next)
  if (key === shownThemeKey) return
  shownThemeKey = key
  shownTheme = next
  applyThemeStyle(state.chosen, next, state.installed.find(({ id }) => id === state.chosen)?.hasCss)
}

/**
 * Loads settings and themes for an overlay window, applies appearance and theme tokens,
 * and keeps them synced with subsequent changes.
 */
export async function initOverlayRuntime(
  onLanguage?: (language: LanguageSetting) => Promise<void> | void,
): Promise<void> {
  applyOverlayAppearance(FALLBACK_APPEARANCE)

  darkQuery?.addEventListener('change', () => {
    applyOverlayAppearance(currentSettings?.appearance ?? FALLBACK_APPEARANCE, settingsLoaded)
  })

  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const observer = new MutationObserver(() => {
      syncWindowTranslucencyAttr(shownTheme)
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
  }

  window.kettu.settings.onChanged((next) => {
    const prev = currentSettings
    currentSettings = next
    if (!prev || next.appearance !== prev.appearance) {
      applyOverlayAppearance(next.appearance, settingsLoaded)
    }
    if (!prev || next.general.language !== prev.general.language) {
      void onLanguage?.(next.general.language)
    }
    emitSettings()
  })

  window.kettu.themes.onChanged(applyOverlayThemes)

  const [settings, themes] = await Promise.all([
    window.kettu.settings.get(),
    window.kettu.themes.get(),
  ])
  currentSettings = settings
  settingsLoaded = true
  applyOverlayAppearance(settings.appearance)
  applyOverlayThemes(themes)
  emitSettings()
  await onLanguage?.(settings.general.language)
}
