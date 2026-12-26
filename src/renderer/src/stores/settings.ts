import { useSyncExternalStore } from 'react'
import {
  DEFAULT_CODE_SIZE,
  DEFAULT_SETTINGS,
  DEFAULT_TEXT_SIZE,
  DEFAULT_UI_SIZE,
  migrateCodeSize,
  normalizeTextSize,
  normalizeUiSize,
  shownReduceMotion,
  type CodeSize,
  type ConversationWidth,
  type SettingsFile,
  type TextSize,
  type UiSize,
} from '@shared/settings'
import { syncReduceMotionStyles } from '@renderer/lib/conditional-styles'
import { showColorMode } from '@renderer/lib/color-mode'
import { applyLanguage } from '@renderer/lib/i18n'
import { setBackgroundMotion } from '@renderer/lib/page-visibility'
import { invalidateThemeNoMotion, themeNoMotion } from '@renderer/lib/theme-no-motion'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { applyUserFonts } from '@renderer/lib/user-fonts'
import { setFlushGap } from './frame-batch'
import {
  applySettings,
  mergeStructural,
  useSettingsStore,
  type SettingsStore,
} from './settings-store'
import { setThreadWidth } from './thread-width'

export { useSettingsStore, type SettingsStore }
export { applyUserFonts }

/** How often what agents write is drawn while power saving is on. */
const POWER_SAVING_FLUSH_MS = 200

const darkQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null

const reducedMotionQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null

const reducedMotionListeners = new Set<() => void>()
let reducedMotionListening = false

function subscribeOsReducedMotion(listener: () => void): () => void {
  if (!reducedMotionQuery) return () => {}
  if (!reducedMotionListening) {
    reducedMotionListening = true
    reducedMotionQuery.addEventListener('change', () => {
      for (const cb of reducedMotionListeners) cb()
    })
  }
  reducedMotionListeners.add(listener)
  return () => {
    reducedMotionListeners.delete(listener)
  }
}

function getOsReducedMotion(): boolean {
  return reducedMotionQuery?.matches ?? false
}

/** Applies the interface text size onto `:root`, which every interface step and row derives from. */
export function applyUiSize(root: HTMLElement, size: UiSize): void {
  const px = normalizeUiSize(size) ?? DEFAULT_UI_SIZE
  root.dataset.uiSize = String(px)
  root.style.setProperty('--ui-px', String(px))
}

/** Applies the selected text size in px onto `:root` (composer size; thread prose is 1 px less). */
export function applyTextSize(root: HTMLElement, size: TextSize): void {
  const px = normalizeTextSize(size) ?? DEFAULT_TEXT_SIZE
  root.dataset.textSize = String(px)
  root.style.setProperty('--prose-size', `${px}px`)
}

/** Applies the selected code font size in px onto `:root` via `--code-size-offset`. */
export function applyCodeSize(root: HTMLElement, size: CodeSize): void {
  const px = migrateCodeSize(size) ?? DEFAULT_CODE_SIZE
  const offset = px - DEFAULT_CODE_SIZE
  const lineHeightOffset = Math.round(offset * 1.7)
  root.dataset.codeSize = String(px)
  root.style.setProperty('--code-size-offset', `${offset}px`)
  root.style.setProperty('--code-line-height-offset', `${lineHeightOffset}px`)
}

/** Applies the code font's ligatures onto `:root`; the terminal keeps its own off. */
export function applyCodeLigatures(root: HTMLElement, on: boolean): void {
  root.style.setProperty('--code-ligatures', on ? 'normal' : 'none')
}

/** Applies the selected conversation width preset onto `:root`. */
export function applyConversationWidth(root: HTMLElement, width: ConversationWidth): void {
  root.dataset.conversationWidth = width
}

export function applyAppearance(settings: SettingsFile, fade = false): void {
  const root = document.documentElement
  const {
    theme,
    uiSize,
    textSize,
    codeSize,
    codeLigatures,
    conversationWidth,
    backgroundMotion,
    powerSaving,
    zoom,
    fonts,
  } = settings.appearance
  const reduceMotion = shownReduceMotion(settings.appearance)
  const dark = theme === 'dark' || (theme === 'system' && (darkQuery?.matches ?? false))
  showColorMode(dark ? 'dark' : 'light', fade)
  applyUiSize(root, uiSize)
  applyTextSize(root, textSize)
  applyCodeSize(root, codeSize)
  applyCodeLigatures(root, codeLigatures)
  applyConversationWidth(root, conversationWidth)
  root.dataset.reduceMotion = reduceMotion
  syncReduceMotionStyles(reduceMotion)
  invalidateThemeNoMotion()
  setBackgroundMotion(backgroundMotion)
  setFlushGap(powerSaving ? POWER_SAVING_FLUSH_MS : 0)
  root.style.setProperty('--zoom', String(zoom))
  applyUserFonts(root, fonts)
}

function sameAppliedAppearance(
  a: SettingsFile['appearance'],
  b: SettingsFile['appearance'],
): boolean {
  if (a === b) return true
  return (
    a.theme === b.theme &&
    a.uiSize === b.uiSize &&
    a.textSize === b.textSize &&
    a.codeSize === b.codeSize &&
    a.codeLigatures === b.codeLigatures &&
    a.conversationWidth === b.conversationWidth &&
    a.reduceMotion === b.reduceMotion &&
    a.backgroundMotion === b.backgroundMotion &&
    a.powerSaving === b.powerSaving &&
    a.zoom === b.zoom &&
    mergeStructural(a.fonts, b.fonts) === a.fonts
  )
}

/**
 * Loads the settings, applies appearance as attributes on <html> and the language, whose strings
 * are here once it resolves, and follows every change.
 */
export async function initSettings(): Promise<void> {
  applyAppearance(DEFAULT_SETTINGS)
  darkQuery?.addEventListener('change', () => {
    const { settings, loaded } = useSettingsStore.getState()
    applyAppearance(settings, loaded)
  })
  useSettingsStore.subscribe((state, previous) => {
    // The settings read at launch replace the defaults at once; later changes fade.
    if (!sameAppliedAppearance(state.settings.appearance, previous.settings.appearance)) {
      applyAppearance(state.settings, previous.loaded)
    }
    // Switching the preset after launch clears any prior drag override so it takes effect at once.
    if (
      previous.loaded &&
      state.settings.appearance.conversationWidth !== previous.settings.appearance.conversationWidth
    ) {
      setThreadWidth(null)
    }
    if (state.settings.general.language !== previous.settings.general.language) {
      void applyLanguage(state.settings.general.language)
    }
  })
  window.kettu.settings.onChanged((settings) => applySettings(settings))
  const settings = await window.kettu.settings.get()
  applySettings(settings, { loaded: true })
  applyAppearance(settings)
  await applyLanguage(settings.general.language)
}

/** Whether reduced motion is active via app settings, OS preference, or the active theme. */
export function prefersReducedMotion(): boolean {
  return (
    shownReduceMotion(useSettingsStore.getState().settings.appearance) === 'always' ||
    (typeof document !== 'undefined' &&
      document.documentElement?.dataset?.reduceMotion === 'always') ||
    getOsReducedMotion() ||
    themeNoMotion()
  )
}

/** Subscribes to reduced motion (app setting, OS prefers-reduced-motion, or theme no-motion). */
export function usePrefersReducedMotion(): boolean {
  const always = useSettingsStore((s) => shownReduceMotion(s.settings.appearance) === 'always')
  const osReduced = useSyncExternalStore(subscribeOsReducedMotion, getOsReducedMotion, () => false)
  const themeReduced = useSyncExternalStore(onThemeStyleChange, themeNoMotion, () => false)
  return always || osReduced || themeReduced
}
