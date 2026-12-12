import { create } from 'zustand'
import { pluginOfTheme } from '@shared/plugin-themes'
import { collectThemeCssAssetRefs, rewriteThemeCssUrls } from '@shared/theme-css'
import { collectAllowedThemeIds, readThemeMix } from '@shared/theme-mix'
import { hasThemeTweaks, resolveEffectiveTheme } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, type Theme, type ThemesState } from '@shared/themes'
import { hostAt } from '@renderer/lib/host'
import { pruneThemeAssetCache, resolveThemeAssetUrl } from '@renderer/lib/theme-assets'
import {
  DEFAULT_CODE_THEMES,
  prepareActiveCodeThemes,
  type CodeThemes,
} from '@renderer/lib/theme-code-registry'
import { syncThemeFonts } from '@renderer/lib/theme-fonts'
import {
  applyCustomThemeStyle,
  applyThemeStyle,
  syncWindowTranslucencyAttr,
} from '@renderer/lib/theme-style'
import { useSettingsStore } from './settings'

interface ThemesStore {
  state: ThemesState
  /** The theme that shows: the chosen one, or null while the built-in one or safe mode does. */
  shown: Theme | null
  /** Installed id of the shown theme, or null for the built-in theme / safe mode. */
  shownId: string | null
  /** Monotonic counter bumped whenever active theme assets or styles change (cache-buster). */
  revision: number
  /** Active light/dark code theme ids (bundled, lifted, package JSON, or built-in). */
  codeThemes: CodeThemes
}

export const useThemesStore = create<ThemesStore>()(() => ({
  state: { installed: [], chosen: BUILTIN_THEME_ID, failed: null },
  shown: null,
  shownId: null,
  revision: 0,
  codeThemes: DEFAULT_CODE_THEMES,
}))

let syncGeneration = 0
let runtimeWatchersInstalled = false
let lastMixKey = ''
let lastActiveTweakKey = ''

async function syncActivePackageRuntime(
  state: ThemesState,
  shownId: string | null,
  shown: Theme | null,
  revision: number,
  appearance: unknown,
): Promise<void> {
  const generation = ++syncGeneration
  const safeMode = state.safeMode?.active === true
  const mix = readThemeMix(appearance)
  const installedIds = state.installed.map((entry) => entry.id)
  const tweakedIds = Object.keys(state.tweaks ?? {})
  const allowed = collectAllowedThemeIds(state.chosen, mix, installedIds, safeMode, tweakedIds)
  pruneThemeAssetCache(allowed, revision)

  const cssPromise = (async () => {
    if (safeMode || !shownId || !shown) {
      applyCustomThemeStyle('')
      return
    }
    try {
      const rawCss = await window.kettu?.themes?.readCss?.(shownId)
      if (generation !== syncGeneration) return
      if (!rawCss) {
        applyCustomThemeStyle('')
        return
      }
      const refs = collectThemeCssAssetRefs(rawCss)
      const resolvedMap = new Map<string, string>()
      await Promise.all(
        refs.map(async ({ asset }) => {
          const url = await resolveThemeAssetUrl(shownId, asset, revision)
          if (url) resolvedMap.set(asset, url)
        }),
      )
      if (generation !== syncGeneration) return
      const rewritten = rewriteThemeCssUrls(rawCss, (asset) => resolvedMap.get(asset) ?? null)
      applyCustomThemeStyle(rewritten)
    } catch {
      if (generation === syncGeneration) applyCustomThemeStyle('')
    }
  })()

  const fontsPromise = syncThemeFonts(safeMode ? null : shownId, safeMode ? null : shown, revision)

  const codePromise = prepareActiveCodeThemes(state, shown, appearance, revision).then(
    (nextCode) => {
      if (generation !== syncGeneration) return
      const current = useThemesStore.getState().codeThemes
      if (current.light === nextCode.light && current.dark === nextCode.dark) return
      useThemesStore.setState({ codeThemes: nextCode })
    },
    () => {},
  )

  await Promise.all([cssPromise, fontsPromise, codePromise])
}

/** Takes main's answer; the shown theme's tokens are written before anyone is told. */
export function receiveThemes(
  state: ThemesState,
  options: { forceCssResync?: boolean } = {},
): void {
  const safeMode = state.safeMode?.active === true
  const next = resolveEffectiveTheme(state, state.chosen)
  const activeInstalled =
    safeMode || state.failed ? undefined : state.installed.find(({ id }) => id === state.chosen)
  const nextId =
    safeMode || state.failed
      ? null
      : state.chosen === BUILTIN_THEME_ID
        ? hasThemeTweaks(state, BUILTIN_THEME_ID)
          ? BUILTIN_THEME_ID
          : null
        : (activeInstalled?.id ?? null)
  const previous = useThemesStore.getState()
  const activeTweakKey = JSON.stringify(nextId ? (state.tweaks?.[nextId] ?? null) : null)
  // Main's answers are new objects each time; a theme that stays the same keeps its own.
  const sameTheme =
    nextId === previous.shownId && JSON.stringify(next) === JSON.stringify(previous.shown)
  const tweakMetaChanged = activeTweakKey !== lastActiveTweakKey || options.forceCssResync === true
  const safeChanged = Boolean(state.safeMode?.active) !== Boolean(previous.state.safeMode?.active)
  const nextRevision =
    sameTheme && !safeChanged && !tweakMetaChanged ? previous.revision : previous.revision + 1
  if (!sameTheme || safeChanged) {
    applyThemeStyle(next)
  }
  useThemesStore.setState({
    state,
    shown: sameTheme ? previous.shown : next,
    shownId: nextId,
    revision: nextRevision,
    ...(safeMode ? { codeThemes: DEFAULT_CODE_THEMES } : {}),
  })
  const appearance = useSettingsStore.getState().settings.appearance
  const mixKey = JSON.stringify(readThemeMix(appearance))
  const shouldResyncRuntime =
    !sameTheme || safeChanged || tweakMetaChanged || mixKey !== lastMixKey || nextRevision === 1
  lastMixKey = mixKey
  lastActiveTweakKey = activeTweakKey
  if (shouldResyncRuntime) {
    void syncActivePackageRuntime(state, nextId, next, nextRevision, appearance)
  }
}

function installRuntimeWatchers(): void {
  if (runtimeWatchersInstalled) return
  runtimeWatchersInstalled = true

  useSettingsStore.subscribe((next, prev) => {
    if (next.settings.appearance === prev.settings.appearance) return
    const nextMixKey = JSON.stringify(readThemeMix(next.settings.appearance))
    if (nextMixKey === lastMixKey) return
    lastMixKey = nextMixKey
    const store = useThemesStore.getState()
    void syncActivePackageRuntime(
      store.state,
      store.shownId,
      store.shown,
      store.revision,
      next.settings.appearance,
    )
  })

  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const observer = new MutationObserver(() => {
      syncWindowTranslucencyAttr(useThemesStore.getState().shown)
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
  }
}

/**
 * A plugin's theme that cannot show stays chosen while its plugin is installed, so turning the
 * plugin off only shows the built-in theme until it is on again. Once the plugin is uninstalled the
 * built-in theme takes its place for good, as it does when the chosen theme is removed. A host that
 * cannot say keeps the choice.
 */
export async function leaveUninstalledPluginTheme(): Promise<void> {
  const { chosen, failed } = useThemesStore.getState().state
  const pluginId = failed?.id === chosen ? pluginOfTheme(chosen) : null
  if (pluginId === null) return
  const gone = await hostAt(null, 'plugins.list', undefined).then(
    ({ plugins }) => !plugins.some(({ id }) => id === pluginId),
    () => false,
  )
  const now = useThemesStore.getState().state
  if (!gone || now.chosen !== chosen || now.failed?.id !== chosen) return
  await useSettingsStore
    .getState()
    .update({ appearance: { colorTheme: BUILTIN_THEME_ID } })
    .catch((error: unknown) => console.error("Could not leave a plugin's theme", error))
}

/** The main window's part: every new list is checked for a plugin's theme left behind. */
export function followUninstalledPluginThemes(): void {
  useThemesStore.subscribe((s, previous) => {
    if (s.state !== previous.state) void leaveUninstalledPluginTheme()
  })
}

/** Loads the themes and follows every change; the first render waits for it. */
export async function initThemes(): Promise<void> {
  installRuntimeWatchers()
  window.kettu.themes.onChanged(receiveThemes)
  receiveThemes(await window.kettu.themes.get())
}

/**
 * Calls `listener` once the colors the tokens give may have changed: another color mode on
 * <html>, or another theme. For code that takes colors as values, such as xterm.js.
 */
export function onColorsChange(listener: () => void): () => void {
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  const unsubscribe = useThemesStore.subscribe((state, previous) => {
    if (state.shown !== previous.shown) listener()
  })
  return () => {
    observer.disconnect()
    unsubscribe()
  }
}
