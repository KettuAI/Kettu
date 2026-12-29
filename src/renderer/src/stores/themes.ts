import { create } from 'zustand'
import { pluginOfTheme } from '@shared/plugin-themes'
import {
  collectAllowedThemeIds,
  readThemeMix,
  resolveMixOwner,
  themeChoice,
} from '@shared/theme-mix'
import { hasThemeTweaks, resolveEffectiveTheme } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, themeVariant, type Theme, type ThemesState } from '@shared/themes'
import { componentSources, syncThemeComponents } from '@renderer/features/theme-components/sync'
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
  /** Whether a validated theme list has been received from main or the connected host. */
  loaded: boolean
  /** Timestamp (ms) when `state` was last synchronized with main or the connected host. */
  syncedAt: number
  /** The theme that shows: the chosen one, or null while the built-in one or safe mode does. */
  shown: Theme | null
  /** Installed id of the shown theme, or null for the built-in theme / safe mode. */
  shownId: string | null
  /** Monotonic counter bumped whenever active theme assets or styles change (cache-buster). */
  revision: number
  /** Active light/dark code theme ids (bundled, lifted, package JSON, or built-in). */
  codeThemes: CodeThemes
  /** Counts the changes of the shown theme's own CSS, which comes after its tokens. */
  cssChanges: number
}

export const useThemesStore = create<ThemesStore>()(() => ({
  state: { installed: [], chosen: BUILTIN_THEME_ID, failed: null },
  loaded: false,
  syncedAt: 0,
  shown: null,
  shownId: null,
  revision: 0,
  codeThemes: DEFAULT_CODE_THEMES,
  cssChanges: 0,
}))

/** The longest the first render waits for the parts a theme draws itself. */
const COMPONENTS_WAIT_MS = 600

/** Short freshness window (ms) so rapid navigation reuses an already-validated local theme list. */
export const LOCAL_THEMES_FRESH_MS = 30_000

let syncGeneration = 0
let runtimeWatchersInstalled = false
let lastMixKey = ''
let lastActiveTweakAssetKey = ''
let lastActiveTweakHasCss = false
let lastActivePackageKey = ''
let lastComponentsKey = ''
let lastCodeKey = ''
let lastPruneKey = ''
let lastHasCss = false
let appliedCssThemeId: string | null = null
let themesPushVersion = 0
let localThemesInFlight: { promise: Promise<ThemesState>; force: boolean } | null = null
let localThemesPendingForce: Promise<ThemesState> | null = null

let componentsReady: Promise<void> | null = null
type CssParser = typeof import('@shared/theme-css') & typeof import('@shared/theme-css-text')
let cssParser: Promise<CssParser> | null = null

/** Reads the parser of themes' own CSS, once, for the first theme that has some. */
function loadCssParser(): Promise<CssParser> {
  cssParser ??= Promise.all([import('@shared/theme-css'), import('@shared/theme-css-text')]).then(
    ([css, text]) => ({ ...css, ...text }),
    (error: unknown) => {
      cssParser = null
      throw error
    },
  )
  return cssParser
}

/** Puts the theme's own CSS in place, or takes it away, before anyone is told. */
function showThemeCss(css: string): void {
  if (!applyCustomThemeStyle(css)) return
  useThemesStore.setState(({ cssChanges }) => ({ cssChanges: cssChanges + 1 }))
}

function codeRuntimeSignature(
  state: ThemesState,
  shown: Theme | null,
  appearance: unknown,
  revision: number,
): string {
  if (state.safeMode?.active) return 'safe'
  const installedIds = state.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const owner = resolveMixOwner(state.chosen, mix.code, installedIds)
  const ownerTheme = resolveEffectiveTheme(state, owner.id, { includeTweaks: owner.useTweaks })
  const lightCode = ownerTheme ? (themeVariant(ownerTheme, 'light')?.code ?? null) : null
  const darkCode = ownerTheme ? (themeVariant(ownerTheme, 'dark')?.code ?? null) : null
  const lightBg = shown ? (themeVariant(shown, 'light')?.colors?.['bg-code-block'] ?? null) : null
  const darkBg = shown ? (themeVariant(shown, 'dark')?.colors?.['bg-code-block'] ?? null) : null
  return JSON.stringify([owner.id, revision, lightCode, darkCode, lightBg, darkBg])
}

async function syncActivePackageRuntime(
  state: ThemesState,
  shownId: string | null,
  shown: Theme | null,
  revision: number,
  appearance: unknown,
  syncScope: { css: boolean; components: boolean; code: boolean; prune: boolean },
): Promise<void> {
  const generation = ++syncGeneration
  const safeMode = state.safeMode?.active === true
  const mix = readThemeMix(appearance)
  const installedIds = state.installed.map((entry) => entry.id)
  const tweakedIds = Object.keys(state.tweaks ?? {})
  const allowed = collectAllowedThemeIds(state.chosen, mix, installedIds, safeMode, tweakedIds)

  const cssPromise = syncScope.css
    ? (async () => {
        if (safeMode || !shownId || !shown) {
          appliedCssThemeId = null
          showThemeCss('')
          return
        }
        try {
          const hasCss =
            state.installed.some((entry) => entry.id === shownId && entry.hasCss === true) ||
            state.tweaks?.[shownId]?.hasCss === true
          // Beside the CSS, not after it, so such a theme shows no later.
          if (hasCss) loadCssParser().catch(() => {})
          const rawCss = await window.kettu?.themes?.readCss?.(shownId)
          if (generation !== syncGeneration) return
          if (!rawCss) {
            appliedCssThemeId = shownId
            showThemeCss('')
            return
          }
          const { collectThemeCssAssetRefs, keepTextOffTrust, rewriteThemeCssUrls } =
            await loadCssParser()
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
          appliedCssThemeId = shownId
          showThemeCss(keepTextOffTrust(rewritten))
        } catch {
          // Keep already-applied CSS intact on a transient read error for the same active theme.
          if (generation === syncGeneration && appliedCssThemeId !== shownId) {
            appliedCssThemeId = null
            showThemeCss('')
          }
        }
      })()
    : Promise.resolve()

  const fontsPromise = syncThemeFonts(safeMode ? null : shownId, safeMode ? null : shown, revision)

  const codePromise = syncScope.code
    ? prepareActiveCodeThemes(state, shown, appearance, revision).then(
        (nextCode) => {
          if (generation !== syncGeneration) return
          const current = useThemesStore.getState().codeThemes
          if (current.light === nextCode.light && current.dark === nextCode.dark) return
          useThemesStore.setState({ codeThemes: nextCode })
        },
        () => {},
      )
    : Promise.resolve()

  if (syncScope.components) {
    componentsReady = syncThemeComponents(
      componentSources(state, shownId, mix.components),
      state.installed,
      revision,
      () => generation === syncGeneration,
    )
  }

  await Promise.all([
    cssPromise,
    fontsPromise,
    codePromise,
    syncScope.components ? componentsReady : Promise.resolve(),
  ])
  if (syncScope.prune && generation === syncGeneration) {
    pruneThemeAssetCache(allowed, revision, safeMode ? [] : state.installed)
  }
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
  const activeTweakRecord = nextId ? (state.tweaks?.[nextId] ?? null) : null
  // Only asset/file additions or removals invalidate cached media URLs; pure tweak values
  // (colors, options, blur, opacity, reading font) never bump `revision`.
  const activeTweakAssetKey = JSON.stringify(activeTweakRecord?.assets ?? null)
  const activeTweakHasCss = activeTweakRecord?.hasCss === true
  const activePackageKey = JSON.stringify([
    activeInstalled && {
      id: activeInstalled.id,
      hasCss: activeInstalled.hasCss === true,
      components: activeInstalled.components ?? null,
      assets: activeInstalled.assets ?? null,
    },
    // Any theme may lend a component, its icons or its sounds. The count alone says that files
    // changed: a version may stay the same with other files, or change with none.
    state.installed.map(({ edits = 0 }) => edits),
  ])
  // Main's answers are new objects each time; a theme that stays the same keeps its own.
  const sameTheme =
    nextId === previous.shownId && JSON.stringify(next) === JSON.stringify(previous.shown)
  const sameState = previous.loaded && JSON.stringify(state) === JSON.stringify(previous.state)
  const packageMetaChanged = activePackageKey !== lastActivePackageKey
  const tweakAssetsChanged = activeTweakAssetKey !== lastActiveTweakAssetKey
  const tweakCssChanged =
    activeTweakHasCss !== lastActiveTweakHasCss || options.forceCssResync === true
  const safeChanged = Boolean(state.safeMode?.active) !== Boolean(previous.state.safeMode?.active)
  const shownIdChanged = nextId !== previous.shownId
  const filesOrIdentityChanged =
    shownIdChanged || safeChanged || packageMetaChanged || tweakAssetsChanged
  const nextRevision = filesOrIdentityChanged ? previous.revision + 1 : previous.revision
  const hasCss = activeInstalled?.hasCss === true
  if (!sameTheme || safeChanged || hasCss !== lastHasCss) {
    applyThemeStyle(nextId, next, hasCss)
    lastHasCss = hasCss
  }
  useThemesStore.setState({
    state: sameState ? previous.state : state,
    loaded: true,
    syncedAt: Date.now(),
    shown: sameTheme ? previous.shown : next,
    shownId: nextId,
    revision: nextRevision,
    ...(safeMode ? { codeThemes: DEFAULT_CODE_THEMES } : {}),
  })
  const appearance = useSettingsStore.getState().settings.appearance
  const mix = readThemeMix(appearance)
  const mixKey = JSON.stringify(mix)
  const componentsKey = JSON.stringify([
    safeMode,
    nextRevision,
    [...componentSources(state, nextId, mix.components).entries()],
  ])
  const codeKey = codeRuntimeSignature(state, next, appearance, nextRevision)
  const installedIds = state.installed.map((entry) => entry.id)
  const tweakedIds = Object.keys(state.tweaks ?? {})
  const pruneKey = JSON.stringify([
    safeMode,
    nextRevision,
    [...collectAllowedThemeIds(state.chosen, mix, installedIds, safeMode, tweakedIds)].sort(),
  ])
  const cssNeedsSync = !previous.loaded || filesOrIdentityChanged || tweakCssChanged
  const componentsNeedSync = !previous.loaded || componentsKey !== lastComponentsKey
  const codeNeedsSync = !previous.loaded || codeKey !== lastCodeKey
  const pruneNeedsSync = !previous.loaded || pruneKey !== lastPruneKey
  const fontsMayNeedSync = !previous.loaded || !sameTheme || filesOrIdentityChanged
  lastMixKey = mixKey
  lastActiveTweakAssetKey = activeTweakAssetKey
  lastActiveTweakHasCss = activeTweakHasCss
  lastActivePackageKey = activePackageKey
  lastComponentsKey = componentsKey
  lastCodeKey = codeKey
  lastPruneKey = pruneKey
  if (cssNeedsSync || componentsNeedSync || codeNeedsSync || pruneNeedsSync || fontsMayNeedSync) {
    void syncActivePackageRuntime(state, nextId, next, nextRevision, appearance, {
      css: cssNeedsSync,
      components: componentsNeedSync,
      code: codeNeedsSync,
      prune: pruneNeedsSync,
    })
  }
}

function installRuntimeWatchers(): void {
  if (runtimeWatchersInstalled) return
  runtimeWatchersInstalled = true

  useSettingsStore.subscribe((next, prev) => {
    if (next.settings.appearance === prev.settings.appearance) return
    const mix = readThemeMix(next.settings.appearance)
    const nextMixKey = JSON.stringify(mix)
    if (nextMixKey === lastMixKey) return
    lastMixKey = nextMixKey
    const store = useThemesStore.getState()
    const safeMode = store.state.safeMode?.active === true
    const componentsKey = JSON.stringify([
      safeMode,
      store.revision,
      [...componentSources(store.state, store.shownId, mix.components).entries()],
    ])
    const codeKey = codeRuntimeSignature(
      store.state,
      store.shown,
      next.settings.appearance,
      store.revision,
    )
    const installedIds = store.state.installed.map((entry) => entry.id)
    const tweakedIds = Object.keys(store.state.tweaks ?? {})
    const pruneKey = JSON.stringify([
      safeMode,
      store.revision,
      [
        ...collectAllowedThemeIds(store.state.chosen, mix, installedIds, safeMode, tweakedIds),
      ].sort(),
    ])
    const componentsNeedSync = componentsKey !== lastComponentsKey
    const codeNeedsSync = codeKey !== lastCodeKey
    const pruneNeedsSync = pruneKey !== lastPruneKey
    lastComponentsKey = componentsKey
    lastCodeKey = codeKey
    lastPruneKey = pruneKey
    if (!componentsNeedSync && !codeNeedsSync && !pruneNeedsSync) return
    void syncActivePackageRuntime(
      store.state,
      store.shownId,
      store.shown,
      store.revision,
      next.settings.appearance,
      {
        css: false,
        components: componentsNeedSync,
        code: codeNeedsSync,
        prune: pruneNeedsSync,
      },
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

/** Puts a theme on; a component pack only takes over the parts it draws. */
export function chooseTheme(id: string): Promise<void> {
  const { settings, update } = useSettingsStore.getState()
  const { installed } = useThemesStore.getState().state
  return update({ appearance: themeChoice(id, installed, settings.appearance.themeComponents) })
}

/** The main window's part: every new list is checked for a plugin's theme left behind. */
export function followUninstalledPluginThemes(): void {
  useThemesStore.subscribe((s, previous) => {
    if (s.state !== previous.state) void leaveUninstalledPluginTheme()
  })
}

function runLocalThemesLoad(force: boolean): Promise<ThemesState> {
  const versionAtStart = themesPushVersion
  const promise = (force ? window.kettu.themes.get({ force: true }) : window.kettu.themes.get())
    .then((next) => {
      if (themesPushVersion === versionAtStart || !useThemesStore.getState().loaded) {
        receiveThemes(next)
        return next
      }
      // A newer themes:changed push arrived while themes.get() was in flight; never revert.
      return useThemesStore.getState().state
    })
    .finally(() => {
      if (localThemesInFlight?.promise === promise) {
        localThemesInFlight = null
      }
    })
  localThemesInFlight = { promise, force }
  return promise
}

/** Monotonic count of `themes:changed` pushes received from main or the connected web host. */
export function localThemesPushVersion(): number {
  return themesPushVersion
}

/**
 * Loads the local host's themes once, reusing a recently synced snapshot during passive navigation
 * and coalescing concurrent reads. Pass `force: true` for explicit user-triggered refreshes.
 */
export function loadLocalThemes(options?: {
  force?: boolean
  bypassFreshness?: boolean
}): Promise<ThemesState> {
  const force = options?.force === true
  if (!force) {
    const store = useThemesStore.getState()
    if (
      !options?.bypassFreshness &&
      store.loaded &&
      Date.now() - store.syncedAt < LOCAL_THEMES_FRESH_MS
    ) {
      return Promise.resolve(store.state)
    }
    if (localThemesInFlight) return localThemesInFlight.promise
    if (localThemesPendingForce) return localThemesPendingForce
    return runLocalThemesLoad(false)
  }
  if (localThemesInFlight) {
    if (localThemesInFlight.force) return localThemesInFlight.promise
    if (!localThemesPendingForce) {
      const waitFor = localThemesInFlight.promise
      const followUp = waitFor
        .catch(() => undefined)
        .then(() => {
          if (localThemesPendingForce === followUp) {
            localThemesPendingForce = null
          }
          return runLocalThemesLoad(true)
        })
      localThemesPendingForce = followUp
    }
    return localThemesPendingForce
  }
  if (localThemesPendingForce) return localThemesPendingForce
  return runLocalThemesLoad(true)
}

/**
 * Ensures local themes reflect a mutation without issuing a redundant `themes.get()` round-trip
 * when `themes:changed` already delivered the updated snapshot while the mutation ran.
 */
export function syncLocalThemesAfterMutation(sinceVersion: number): Promise<ThemesState> {
  const store = useThemesStore.getState()
  if (store.loaded && themesPushVersion > sinceVersion) {
    return Promise.resolve(store.state)
  }
  return loadLocalThemes({ force: false, bypassFreshness: true })
}

/** Loads the themes and follows every change; the first render waits for it. */
export async function initThemes(): Promise<void> {
  installRuntimeWatchers()
  window.kettu.themes.onChanged((next) => {
    themesPushVersion += 1
    receiveThemes(next)
  })
  await loadLocalThemes({ force: false })
  // Read while the first render runs, it would let the theme's CSS show only after that.
  await cssParser?.catch(() => {})
  // Likewise for the parts it draws itself; a slow host is not waited for.
  await Promise.race([
    componentsReady,
    new Promise((resolve) => setTimeout(resolve, COMPONENTS_WAIT_MS)),
  ])
}

/**
 * Calls `listener` once the colors the tokens give may have changed: another color mode on
 * <html>, another theme, or that theme's own CSS, which comes a little later. For code that takes
 * colors as values, such as xterm.js.
 */
export function onColorsChange(listener: () => void): () => void {
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  const unsubscribe = useThemesStore.subscribe((state, previous) => {
    if (state.shown !== previous.shown || state.cssChanges !== previous.cssChanges) listener()
  })
  return () => {
    observer.disconnect()
    unsubscribe()
  }
}
