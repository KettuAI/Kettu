// The page where a theme that is here is customized, whatever brought it, Kettu's own included: a live
// preview, the options the theme declares, the user's own background, reading font and code colors,
// its export and a style sheet of their own.

import { useInstalledText } from './use-item-text'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  Copy01Icon,
  CursorCircleSelection01Icon,
  Delete02Icon,
  File02Icon,
  FileExportIcon,
  Flag01Icon,
  FolderOpenIcon,
  InformationCircleIcon,
  LockIcon,
  Tick02Icon,
  Undo02Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { bundledThemesInfo } from 'shiki/themes'
import { validateThemeCss, type ThemeAssetKind } from '@shared/theme-css'
import { isComponentPack, packInUse, readThemeMix } from '@shared/theme-mix'
import { classifyThemeAsset } from '@shared/theme-package'
import { CoalescedSaveQueue, FrameCoalescer } from '@shared/theme-tweak-queue'
import {
  colorToPickerHex,
  computeDarkenOverlayFixes,
  countLegacyThemeTweaks,
  emptyThemeTweak,
  hasThemeTweaks,
  INLINE_CODE_PRESETS,
  inlineCodeContrastRatio,
  matchInlineCodePreset,
  mergeThemeWithTweak,
  pruneEmptyThemeTweak,
  resolveThemeOptionValues,
  setInlineCodeColors,
  stripLegacyThemeTweaks,
  type InlineCodePresetId,
  type ThemeBackgroundPatch,
  type ThemeTweak,
  type ThemeTweakAssetCategory,
  type ThemeVariantTweak,
} from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  parseColor,
  resolveThemeBackgrounds,
  resolveThemeIcons,
  resolveThemeLocalizedText,
  resolveThemeWindow,
  THEME_BACKGROUND_FITS,
  THEME_BACKGROUND_REGIONS,
  THEME_FONTS,
  themePinnedMode,
  themeVariant,
  type InstalledTheme,
  type Theme,
  type ThemeBackgroundFit,
  type ThemeBackgroundRegion,
  type ThemeMode,
  type ThemeOption,
  type ThemeOptionSwatch,
  type ThemeOptionValue,
} from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { isCodeTheme } from '@renderer/features/session/markdown/code-themes'
import { SettingSelect, SettingSwitch } from '@renderer/features/settings/controls'
import {
  BUILTIN_COLORS,
  themeColors,
  themeContrast,
} from '@renderer/features/settings/theme-colors'
import { useReason } from '@renderer/features/settings/theme-reason'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { isPackageCodeThemeAsset } from '@renderer/lib/theme-code-registry'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  chooseTheme,
  loadLocalThemes,
  localThemesPushVersion,
  receiveThemes,
  syncLocalThemesAfterMutation,
  useThemesStore,
} from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { checkCommunityListingUpdate } from './detail-update-check'
import { ItemBones, ItemFrame, ItemGone, ItemNotice, type ItemBack } from './item-frame'
import { listingLinks } from './item-page-facts'
import { ItemReport } from './item-report'
import { LeaveDialog } from './leave-dialog'
import { listingAbout, useShareAction } from './use-listed-item'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import {
  installsFact,
  licenseFact,
  linkFact,
  sourceFact,
  updatedFact,
  versionFact,
} from './market-facts'
import { KETTU_HANDLE, KETTU_MAKER, listingMaker, type Maker } from './makers'
import { SwatchTile } from './market-tiles'
import { MarketButton, MarketStatus, Shelf, Tray, type MarketFact } from './market-ui'
import { itemKey, updateFor } from './model'
import { checkPluginUpdate } from './plugin-actions'
import { openPluginPage } from './plugin-landing'
import { openPublishSource, type PublishSource } from './publish-flow'
import { askAgent } from './published-model'
import { SaveThemeDialog } from './save-theme-dialog'
import { useSourceListing } from './share-hooks'
import { setInspecting } from '@renderer/features/theme-components/sync'
import { ThemeComponentsSection } from './theme-components'
import { themeUsedToast, uninstallMarketplaceTheme } from './theme-hooks'
import { ThemeTweakPreview } from './theme-tweak-preview'
import { useBackLabel } from './use-item-back'

function cloneTweak(tweak: ThemeTweak): ThemeTweak {
  return structuredClone(tweak)
}

function ensureVariant(tweak: ThemeTweak, mode: ThemeMode): ThemeVariantTweak {
  const existing = tweak[mode]
  if (existing) return existing
  const created: ThemeVariantTweak = {}
  tweak[mode] = created
  return created
}

function assetShortName(assetPath: string): string {
  const slash = assetPath.lastIndexOf('/')
  return slash >= 0 ? assetPath.slice(slash + 1) : assetPath
}

function resolveSwatchColor(swatch: ThemeOptionSwatch, mode: ThemeMode): string {
  return typeof swatch === 'string' ? swatch : swatch[mode]
}

function formatRangeValue(value: number, max: number, unit: string | undefined): string {
  if (unit === '%' && max <= 1) return `${Math.round(value * 100)}%`
  const rounded = Number(value.toFixed(2))
  return `${rounded}${unit ?? ''}`
}

function rangeStep(min: number, max: number, step: number | undefined): number {
  if (step && step > 0) return step
  return max - min <= 2 ? 0.05 : 1
}

export function ThemeHome({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const themesState = useThemesStore((s) => s.state)
  const themesLoaded = useThemesStore((s) => s.loaded)
  const revision = useThemesStore((s) => s.revision)
  const appDark = useDark()
  const [checkedMissingId, setCheckedMissingId] = useState<string | null>(null)

  useEffect(() => {
    const current = useThemesStore.getState()
    const present =
      id === BUILTIN_THEME_ID || current.state.installed.some((item) => item.id === id)
    if (current.loaded && present) {
      void loadLocalThemes().catch(() => {})
      return
    }
    let active = true
    const request = loadLocalThemes({ bypassFreshness: current.loaded })
    void request
      .catch(() => undefined)
      .finally(() => {
        if (active) setCheckedMissingId(id)
      })
    return () => {
      active = false
    }
  }, [id])

  const isBuiltIn = id === BUILTIN_THEME_ID
  const baseInstalled: InstalledTheme | null = useMemo(
    () => (isBuiltIn ? null : (themesState.installed.find((item) => item.id === id) ?? null)),
    [id, isBuiltIn, themesState.installed],
  )
  const loadedOnce =
    (themesLoaded && (isBuiltIn || baseInstalled !== null)) || checkedMissingId === id
  const way: ItemBack = { label: useBackLabel(tab), onBack: back }

  if (!isBuiltIn && !baseInstalled) {
    return (
      <ItemFrame back={way}>
        {loadedOnce ? (
          <ItemGone title={t('market.item.goneTitle')} line={t('market.item.goneLine')} />
        ) : (
          <ItemBones />
        )}
      </ItemFrame>
    )
  }

  return (
    <ThemeHomeInner
      key={id}
      id={id}
      isBuiltIn={isBuiltIn}
      baseInstalled={baseInstalled}
      revision={revision}
      appDark={appDark}
      back={way}
    />
  )
}

interface PendingSave {
  id: string
  tweak: ThemeTweak
  cssText?: string | null
  seq: number
}

function ThemeHomeInner({
  id,
  isBuiltIn,
  baseInstalled,
  revision,
  appDark,
  back,
}: {
  id: string
  isBuiltIn: boolean
  baseInstalled: InstalledTheme | null
  revision: number
  appDark: boolean
  back: ItemBack
}) {
  const { t, i18n } = useTranslation(['marketplace', 'settings', 'common', 'files', 'components'])
  const locale = i18n.language
  const scope = useHostScope()
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const reason = useReason()
  const [resolvingPublish, setResolvingPublish] = useState(false)
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const themesState = useThemesStore((s) => s.state)
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)

  const baseTheme: Theme | null = baseInstalled?.theme ?? null
  const text = useInstalledText()
  const ownText = baseInstalled ? text.theme(baseInstalled) : null
  const themeName = ownText?.name ?? 'Kettu'
  const pinnedMode = useMemo(() => themePinnedMode(baseTheme), [baseTheme])
  const storedRecord = themesState.tweaks?.[id] ?? null
  const isTweaked = hasThemeTweaks(themesState, id)
  // A pack of components alone has no look of its own to preview or adjust.
  const isPack = baseInstalled !== null && isComponentPack(baseInstalled)
  const isActive = isPack
    ? packInUse(baseInstalled, appearance.themeComponents)
    : themesState.chosen === id && !themesState.failed
  const safeModeActive = themesState.safeMode?.active === true

  const storedTweak = useMemo(() => storedRecord?.tweak ?? emptyThemeTweak(), [storedRecord])
  const storedTweakKey = useMemo(() => JSON.stringify(storedTweak), [storedTweak])

  const [selectedMode, setSelectedMode] = useState<ThemeMode>(
    () => pinnedMode ?? (appDark ? 'dark' : 'light'),
  )
  const editMode: ThemeMode = pinnedMode ?? selectedMode
  const otherMode: ThemeMode | null = pinnedMode ? null : editMode === 'light' ? 'dark' : 'light'

  const [localDraft, setLocalDraft] = useState<{
    baseKey: string
    seq: number
    tweak: ThemeTweak
  } | null>(null)

  const [draftCss, setDraftCss] = useState('')
  const [cssLoaded, setCssLoaded] = useState(false)
  const [cssExpanded, setCssExpanded] = useState(() => storedRecord?.hasCss === true)
  const [bgRegion, setBgRegion] = useState<ThemeBackgroundRegion>('window')
  const [customInlineCodeMode, setCustomInlineCodeMode] = useState<ThemeMode | null>(null)
  const [customFgDraft, setCustomFgDraft] = useState<{ mode: ThemeMode; value: string } | null>(
    null,
  )
  const [customBgDraft, setCustomBgDraft] = useState<{ mode: ThemeMode; value: string } | null>(
    null,
  )

  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const draftTweak =
    localDraft && (saving || localDraft.baseKey === storedTweakKey) ? localDraft.tweak : storedTweak

  // Single-flight coalesced save queue so rapid slider/picker drags keep their debounce window,
  // never flood IPC, and never replay intermediate frames.
  const saveQueueRef = useRef<CoalescedSaveQueue<PendingSave> | null>(null)
  const draftFrameRef = useRef<FrameCoalescer<{
    baseKey: string
    seq: number
    tweak: ThemeTweak
  }> | null>(null)
  const seqRef = useRef(0)
  const resetSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const reasonRef = useRef(reason)
  useEffect(() => {
    reasonRef.current = reason
  }, [reason])

  const getDraftFrame = useCallback(() => {
    if (draftFrameRef.current === null) {
      draftFrameRef.current = new FrameCoalescer({
        commit: (next) => {
          if (mountedRef.current) setLocalDraft(next)
        },
      })
    }
    return draftFrameRef.current
  }, [])

  const getSaveQueue = useCallback(() => {
    if (saveQueueRef.current === null) {
      saveQueueRef.current = new CoalescedSaveQueue<PendingSave>({
        merge: (previous, next) => ({
          ...next,
          ...(next.cssText === undefined &&
          previous.id === next.id &&
          previous.cssText !== undefined
            ? { cssText: previous.cssText }
            : {}),
        }),
        onSavingChange: (active) => {
          if (mountedRef.current) setSaving(active)
        },
        save: async (next) => {
          try {
            const result = await window.kettu.themes.setTweak(next.id, {
              tweak: pruneEmptyThemeTweak(next.tweak),
              ...(next.cssText !== undefined ? { cssText: next.cssText } : {}),
            })
            if (next.seq <= resetSeqRef.current) return true
            if (!result.ok) {
              if (mountedRef.current) setSaveError(reasonRef.current(result.error))
              return false
            }
            if (mountedRef.current) setSaveError(null)
            const savedTweak = result.state.tweaks?.[next.id]?.tweak ?? emptyThemeTweak()
            const savedKey = JSON.stringify(savedTweak)
            if (mountedRef.current) {
              setLocalDraft((prev) => {
                if (!prev) return null
                if (prev.seq <= next.seq && !saveQueueRef.current?.hasPending()) return null
                return { ...prev, baseKey: savedKey }
              })
            }
            receiveThemes(result.state, { forceCssResync: next.cssText !== undefined })
            return true
          } catch (error) {
            if (next.seq > resetSeqRef.current && mountedRef.current) {
              setSaveError(errorMessage(error))
            }
            return false
          }
        },
      })
    }
    return saveQueueRef.current
  }, [])

  const runQueue = useCallback((): Promise<boolean> => {
    return saveQueueRef.current ? saveQueueRef.current.flush() : Promise.resolve(true)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      draftFrameRef.current?.cancel()
      void saveQueueRef.current?.flush()
    }
  }, [])

  // Load user's tweak theme.css when mounted or when external sync changes hasCss.
  useEffect(() => {
    let cancelled = false
    void window.kettu.themes
      .readTweakCss(id)
      .then((css) => {
        if (!cancelled) {
          setDraftCss(css)
          setCssLoaded(true)
          if (css.trim().length > 0) setCssExpanded(true)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDraftCss('')
          setCssLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [id, storedRecord?.hasCss])

  const commitTweak = useCallback(
    (updater: (next: ThemeTweak) => void, immediate = false) => {
      const queue = getSaveQueue()
      const draftFrame = getDraftFrame()
      const latest = queue.latest()
      const base = latest?.id === id ? latest.tweak : draftTweak
      const next = cloneTweak(base)
      updater(next)
      const pruned = pruneEmptyThemeTweak(next)
      const seq = ++seqRef.current
      const draftSnapshot = { baseKey: storedTweakKey, seq, tweak: pruned }
      const payload: PendingSave = { id, tweak: pruned, seq }
      if (immediate) {
        draftFrame.flush(draftSnapshot)
        void queue.flush(payload)
      } else {
        // Coalesce rapid slider/color ticks to one React render per animation frame and debounce IPC.
        draftFrame.schedule(draftSnapshot)
        queue.schedule(payload, 160)
      }
    },
    [draftTweak, getDraftFrame, getSaveQueue, id, storedTweakKey],
  )

  const availableAssetsMap = useMemo(() => {
    const map = new Map<string, ThemeAssetKind>()
    for (const asset of baseInstalled?.assets ?? []) {
      const classified = classifyThemeAsset(asset)
      if (classified.ok) map.set(asset, classified.kind)
    }
    for (const asset of storedRecord?.assets ?? []) {
      const classified = classifyThemeAsset(asset)
      if (classified.ok) map.set(asset, classified.kind)
    }
    return map
  }, [baseInstalled, storedRecord])

  const cssValidation = useMemo(() => {
    if (draftCss.trim().length === 0) return { ok: true as const, assets: [] as string[] }
    return validateThemeCss(draftCss, availableAssetsMap, { file: 'theme.css' })
  }, [draftCss, availableAssetsMap])

  const commitCss = useCallback(
    (nextCss: string, immediate = false) => {
      setDraftCss(nextCss)
      if (nextCss.trim().length > 0) {
        const checked = validateThemeCss(nextCss, availableAssetsMap, { file: 'theme.css' })
        if (!checked.ok) return
      }
      const queue = getSaveQueue()
      const latest = queue.latest()
      const seq = ++seqRef.current
      const payload: PendingSave = {
        id,
        tweak: latest?.id === id ? latest.tweak : draftTweak,
        cssText: nextCss,
        seq,
      }
      if (immediate) {
        void queue.flush(payload).then((ok) => {
          if (ok && nextCss.trim().length > 0) {
            toast(t('marketplace:themes.home.css.appliedToast'), undefined, { tone: 'success' })
          }
        })
      } else {
        queue.schedule(payload, 350)
      }
    },
    [availableAssetsMap, draftTweak, getSaveQueue, id, t],
  )

  const effectiveTheme = useMemo(
    () => mergeThemeWithTweak(baseTheme, draftTweak),
    [baseTheme, draftTweak],
  )
  const resolvedOptionValues = useMemo(
    () => resolveThemeOptionValues(baseTheme, draftTweak.options),
    [baseTheme, draftTweak.options],
  )
  const legacyCount = useMemo(() => countLegacyThemeTweaks(draftTweak), [draftTweak])

  const effectiveResolvedColors = useMemo(
    () => ({
      light: themeColors(effectiveTheme, 'light'),
      dark: themeColors(effectiveTheme, 'dark'),
    }),
    [effectiveTheme],
  )
  const effectiveModeColors = effectiveResolvedColors[editMode]
  const effectiveModeBackgrounds = useMemo(
    () => resolveThemeBackgrounds(effectiveTheme, editMode),
    [effectiveTheme, editMode],
  )

  // Defer contrast auditing and darken-overlay search so continuous slider/color ticks stay at frame rate.
  const deferredTheme = useDeferredValue(effectiveTheme)
  const deferredResolvedColors = useMemo(
    () =>
      deferredTheme === effectiveTheme
        ? effectiveResolvedColors
        : {
            light: themeColors(deferredTheme, 'light'),
            dark: themeColors(deferredTheme, 'dark'),
          },
    [deferredTheme, effectiveTheme, effectiveResolvedColors],
  )
  const deferredModeBackgrounds = useMemo(
    () =>
      deferredTheme === effectiveTheme
        ? effectiveModeBackgrounds
        : resolveThemeBackgrounds(deferredTheme, editMode),
    [deferredTheme, effectiveTheme, effectiveModeBackgrounds, editMode],
  )
  const deferredModeWindow = useMemo(
    () => resolveThemeWindow(deferredTheme, editMode),
    [deferredTheme, editMode],
  )
  const deferredCode = deferredTheme ? themeVariant(deferredTheme, editMode)?.code : undefined
  const ignoreSyntaxContrast = Boolean(
    deferredCode && (isCodeTheme(deferredCode) || isPackageCodeThemeAsset(deferredCode)),
  )

  const allContrastIssues = useMemo(
    () => themeContrast(deferredTheme, deferredResolvedColors),
    [deferredTheme, deferredResolvedColors],
  )
  const modeContrastIssues = useMemo(
    () => allContrastIssues.filter((issue) => issue.mode === editMode),
    [allContrastIssues, editMode],
  )
  const otherModeContrastCount = useMemo(
    () => (otherMode ? allContrastIssues.filter((issue) => issue.mode === otherMode).length : 0),
    [allContrastIssues, otherMode],
  )

  const darkenFixes = useMemo(
    () =>
      computeDarkenOverlayFixes(
        deferredResolvedColors,
        editMode,
        deferredModeBackgrounds,
        deferredModeWindow,
        undefined,
        { ignoreSyntax: ignoreSyntaxContrast },
      ),
    [
      deferredResolvedColors,
      editMode,
      deferredModeBackgrounds,
      deferredModeWindow,
      ignoreSyntaxContrast,
    ],
  )

  const regionDarkenFixes = useMemo(
    () => darkenFixes.filter((fix) => fix.region === bgRegion),
    [darkenFixes, bgRegion],
  )

  const applyDarkenOverlay = useCallback(
    (onlyRegion?: ThemeBackgroundRegion) => {
      const targets = onlyRegion
        ? darkenFixes.filter((fix) => fix.region === onlyRegion)
        : darkenFixes
      if (targets.length === 0) return
      commitTweak((next) => {
        const variant = ensureVariant(next, editMode)
        variant.backgrounds ??= {}
        for (const fix of targets) {
          const prevPatch = variant.backgrounds[fix.region]
          const baseSpec = effectiveModeBackgrounds?.[fix.region]
          variant.backgrounds[fix.region] = {
            ...(prevPatch && prevPatch !== null ? prevPatch : {}),
            ...(baseSpec && (!prevPatch || !prevPatch.src) ? { src: baseSpec.src } : {}),
            overlay: fix.overlay,
            overlayOpacity: fix.overlayOpacity,
          }
        }
      }, true)
      toast(t('marketplace:themes.tweaks.darkenApplied'), undefined, { tone: 'success' })
    },
    [commitTweak, darkenFixes, editMode, effectiveModeBackgrounds, t],
  )

  const handleDarkenAll = useCallback(() => applyDarkenOverlay(), [applyDarkenOverlay])

  const applyTheme = async () => {
    const { colorTheme, themeComponents } = useSettingsStore.getState().settings.appearance
    try {
      await chooseTheme(id)
      themeUsedToast(themeName, id, { colorTheme, themeComponents })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  const handleResetAll = async () => {
    if (clearing) return
    resetSeqRef.current = ++seqRef.current
    draftFrameRef.current?.cancel()
    saveQueueRef.current?.cancel()
    setClearing(true)
    setSaveError(null)
    try {
      const nextState = await window.kettu.themes.clearTweak(id)
      setLocalDraft(null)
      setDraftCss('')
      setCssExpanded(false)
      receiveThemes(nextState, { forceCssResync: true })
      toast(t('marketplace:themes.home.resetToast', { name: themeName }), undefined, {
        tone: 'success',
      })
    } catch (error) {
      setSaveError(errorMessage(error))
    } finally {
      setClearing(false)
    }
  }

  const handleClearLegacy = () => {
    commitTweak((next) => {
      const cleaned = stripLegacyThemeTweaks(next)
      for (const key of Object.keys(next) as (keyof ThemeTweak)[]) {
        if (key !== 'version') delete next[key]
      }
      Object.assign(next, cleaned)
    }, true)
    toast(t('marketplace:themes.home.legacyClearedToast', { name: themeName }), undefined, {
      tone: 'success',
    })
  }

  const pickAsset = async (category: ThemeTweakAssetCategory): Promise<string | null> => {
    setSaveError(null)
    try {
      const res = await window.kettu.themes.pickTweakAsset(id, category)
      if (res.status === 'cancelled') return null
      if (res.status === 'failed') {
        setSaveError(reason(res.error))
        return null
      }
      receiveThemes(res.state)
      return res.asset
    } catch (error) {
      setSaveError(errorMessage(error))
      return null
    }
  }

  const setOptionValue = (option: ThemeOption, value: ThemeOptionValue, immediate = true) => {
    commitTweak((next) => {
      next.options ??= {}
      if (value === option.default) {
        delete next.options[option.id]
      } else {
        next.options[option.id] = value
      }
    }, immediate)
  }

  // Personal background override state: keep compact 1-row state until user picks a custom image.
  const userModeBgPatch = draftTweak[editMode]?.backgrounds?.[bgRegion]
  const userSharedBgPatch = draftTweak.backgrounds?.[bgRegion]
  const userHasBgOverride =
    (userModeBgPatch !== undefined && userModeBgPatch !== null && Boolean(userModeBgPatch.src)) ||
    (userSharedBgPatch !== undefined &&
      userSharedBgPatch !== null &&
      Boolean(userSharedBgPatch.src)) ||
    THEME_BACKGROUND_REGIONS.some((region) => {
      const m = draftTweak[editMode]?.backgrounds?.[region]
      const s = draftTweak.backgrounds?.[region]
      return Boolean((m && m.src) || (s && s.src))
    })
  const activeRegionBg = effectiveModeBackgrounds?.[bgRegion]

  const updateRegionBg = (patch: Partial<ThemeBackgroundPatch>, immediate = false) => {
    commitTweak((next) => {
      const variant = ensureVariant(next, editMode)
      variant.backgrounds ??= {}
      const prev = variant.backgrounds[bgRegion]
      const currentObj: ThemeBackgroundPatch = prev && prev !== null ? { ...prev } : {}
      const baseSrc = activeRegionBg?.src
      if (!currentObj.src && !patch.src && baseSrc) {
        currentObj.src = baseSrc
      }
      variant.backgrounds[bgRegion] = { ...currentObj, ...patch }
    }, immediate)
  }

  const removeUserBg = () => {
    commitTweak((next) => {
      if (next[editMode]?.backgrounds) delete next[editMode]!.backgrounds![bgRegion]
      if (next.backgrounds) delete next.backgrounds[bgRegion]
    }, true)
  }

  const customFontFamilies = useMemo(() => {
    const faces = [...(baseTheme?.fonts?.faces ?? []), ...(draftTweak.fonts?.faces ?? [])]
    return [...new Set(faces.map((face) => face.family))]
  }, [baseTheme, draftTweak.fonts?.faces])

  const proseFontOptions = useMemo(
    () => [
      { value: '__inherit__', label: t('marketplace:themes.tweaks.type.followTheme') },
      ...THEME_FONTS.prose.map((face) => ({
        value: face,
        label: t(`marketplace:themes.tweaks.type.fontNames.${face}`, { defaultValue: face }),
      })),
      ...customFontFamilies.map((family) => ({ value: family, label: family })),
    ],
    [customFontFamilies, t],
  )
  const currentProseFont = draftTweak.fonts?.prose ?? '__inherit__'

  const shikiOptions = useMemo(() => {
    const sorted = [...bundledThemesInfo].sort((a, b) => a.displayName.localeCompare(b.displayName))
    return [
      { value: '__inherit__', label: t('marketplace:themes.tweaks.type.followTheme') },
      ...sorted.map((item) => ({
        value: item.id,
        label: `${item.displayName} (${item.type})`,
      })),
    ]
  }, [t])
  const currentCodeOverride =
    typeof draftTweak[editMode]?.code === 'string' &&
    !draftTweak[editMode]!.code!.startsWith('assets/')
      ? draftTweak[editMode]!.code!
      : '__inherit__'

  // Inline code color override state (per light/dark mode).
  const inlineCodePreset = useMemo(
    () => matchInlineCodePreset(draftTweak, editMode),
    [draftTweak, editMode],
  )
  const customInlineOpen = inlineCodePreset === 'custom' || customInlineCodeMode === editMode
  const activeInlineChip: 'theme' | InlineCodePresetId | 'custom' = customInlineOpen
    ? 'custom'
    : inlineCodePreset
  const effectiveSurfaceBg =
    effectiveModeColors['bg-app'] ?? BUILTIN_COLORS[editMode]['bg-app'] ?? ''
  const effectiveInlineFg =
    effectiveModeColors['code-inline'] ?? BUILTIN_COLORS[editMode]['code-inline'] ?? ''
  const effectiveInlineBg =
    effectiveModeColors['bg-code-inline'] ?? BUILTIN_COLORS[editMode]['bg-code-inline'] ?? ''
  const shownInlineFg =
    customFgDraft?.mode === editMode
      ? customFgDraft.value
      : (draftTweak[editMode]?.colors?.['code-inline'] ?? effectiveInlineFg)
  const shownInlineBg =
    customBgDraft?.mode === editMode
      ? customBgDraft.value
      : (draftTweak[editMode]?.colors?.['bg-code-inline'] ?? effectiveInlineBg)
  const inlineFgValid = parseColor(shownInlineFg) !== null
  const inlineBgValid = parseColor(shownInlineBg) !== null
  const inlineContrast = useMemo(
    () => inlineCodeContrastRatio(shownInlineFg, shownInlineBg, effectiveSurfaceBg),
    [shownInlineFg, shownInlineBg, effectiveSurfaceBg],
  )
  const inlineFgPickerHex = useMemo(
    () => colorToPickerHex(inlineFgValid ? shownInlineFg : effectiveInlineFg, effectiveSurfaceBg),
    [inlineFgValid, shownInlineFg, effectiveInlineFg, effectiveSurfaceBg],
  )
  const inlineBgPickerHex = useMemo(
    () => colorToPickerHex(inlineBgValid ? shownInlineBg : effectiveInlineBg, effectiveSurfaceBg),
    [inlineBgValid, shownInlineBg, effectiveInlineBg, effectiveSurfaceBg],
  )

  const selectInlineCodePreset = (choice: 'theme' | InlineCodePresetId | 'custom') => {
    setCustomFgDraft(null)
    setCustomBgDraft(null)
    if (choice === 'theme') {
      setCustomInlineCodeMode(null)
      commitTweak((next) => setInlineCodeColors(next, editMode, null), true)
      return
    }
    if (choice === 'custom') {
      setCustomInlineCodeMode(editMode)
      return
    }
    setCustomInlineCodeMode(null)
    const preset = INLINE_CODE_PRESETS.find((item) => item.id === choice)
    if (!preset) return
    commitTweak((next) => setInlineCodeColors(next, editMode, preset[editMode]), true)
  }

  const updateInlineCodeInput = (
    channel: 'fg' | 'bg',
    rawValue: string,
    immediate = false,
    fromPicker = false,
  ) => {
    setCustomInlineCodeMode(editMode)
    if (channel === 'fg') {
      if (immediate || fromPicker) {
        if (customFgDraft !== null) setCustomFgDraft(null)
      } else {
        setCustomFgDraft({ mode: editMode, value: rawValue })
      }
    } else if (immediate || fromPicker) {
      if (customBgDraft !== null) setCustomBgDraft(null)
    } else {
      setCustomBgDraft({ mode: editMode, value: rawValue })
    }
    const trimmed = rawValue.trim()
    if (!parseColor(trimmed)) return
    commitTweak(
      (next) =>
        setInlineCodeColors(next, editMode, channel === 'fg' ? { fg: trimmed } : { bg: trimmed }),
      immediate,
    )
  }

  // Conditional theme app/tray icons opt-in: shown ONLY when the theme actually bundles icon files.
  const baseIcons = useMemo(
    () => (baseTheme ? resolveThemeIcons(baseTheme, editMode) : undefined),
    [baseTheme, editMode],
  )
  const themeHasDesktopIcons = Boolean(
    !isWeb &&
    baseTheme &&
    (baseIcons?.app ||
      baseIcons?.tray ||
      baseTheme.icons?.app ||
      baseTheme.icons?.tray ||
      baseTheme.light?.icons?.app ||
      baseTheme.light?.icons?.tray ||
      baseTheme.dark?.icons?.app ||
      baseTheme.dark?.icons?.tray),
  )
  const mix = readThemeMix(appearance)
  const themeIconsAllowed = mix.appIcon || mix.trayIcon
  const toggleThemeIcons = (checked: boolean) => {
    const nextMix = { ...appearance.themeMix, appIcon: checked, trayIcon: checked }
    void useSettingsStore
      .getState()
      .update({ appearance: { themeMix: nextMix } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  // Marketplace update check
  const standings = communityInstalled?.standings
  const updateVer =
    baseInstalled?.marketplace && !catalogOff
      ? updateFor(
          standings?.[baseInstalled.marketplace.listingId],
          baseInstalled.marketplace.version,
        )
      : null

  const updateMarketplaceTheme = () => {
    const listingId = baseInstalled?.marketplace?.listingId
    if (!listingId || updating) return
    setUpdating(true)
    const pushVersion = localThemesPushVersion()
    void window.kettu.themes
      .installMarketplace(listingId, { update: true })
      .then(async (result) => {
        if (result.status === 'installed') {
          await syncLocalThemesAfterMutation(pushVersion)
          void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          toast(t('marketplace:themes.toast.updated', { name: themeName }), undefined, {
            tone: 'success',
          })
        } else if (result.status === 'failed') {
          setSaveError(reason(result.error))
        }
      })
      .catch((error: unknown) => setSaveError(errorMessage(error)))
      .finally(() => setUpdating(false))
  }

  const revealInFiles = () => {
    if (isBuiltIn || baseInstalled?.plugin) return
    void window.kettu.themes
      .reveal(id)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const openListing = baseInstalled?.marketplace
    ? () =>
        openMarketplace({
          item: itemKey({ kind: 'community', id: baseInstalled.marketplace!.listingId }),
          tab: 'all',
        })
    : undefined
  const openPlugin = baseInstalled?.plugin
    ? () => openPluginPage(baseInstalled.plugin!.id)
    : undefined

  const listingId = baseInstalled?.marketplace?.listingId ?? null
  const listing = useSourceListing(listingId)
  const version = baseInstalled?.marketplace?.version ?? baseTheme?.version ?? null
  const maker: Maker | null = isBuiltIn
    ? KETTU_MAKER
    : listing
      ? listingMaker(listing)
      : baseInstalled?.marketplace?.handle
        ? listingMaker({
            handle: baseInstalled.marketplace.handle,
            official:
              baseInstalled.marketplace.official === true ||
              baseInstalled.marketplace.handle === KETTU_HANDLE,
          })
        : baseTheme?.author
          ? { name: baseTheme.author, page: null, shape: 'person' }
          : null
  const source: MarketFact | null = isBuiltIn
    ? { label: t('market.facts.source'), value: t('settings:appearance.theme.builtIn') }
    : baseInstalled?.plugin
      ? {
          label: t('market.facts.partOf'),
          value: baseInstalled.plugin.title,
          onClick: openPlugin,
        }
      : baseInstalled?.marketplace
        ? (listing && linkFact(t, listingLinks(listing))) || {
            label: t('market.facts.source'),
            value: t('themes.fromMarketplace'),
            onClick: openListing,
          }
        : baseInstalled?.github
          ? sourceFact(t, `https://github.com/${baseInstalled.github.repo}`)!
          : { label: t('market.facts.source'), value: t('settings:appearance.theme.file') }

  const isLocalTheme = !isBuiltIn && !baseInstalled?.plugin && !baseInstalled?.marketplace

  const launchPublishSource = (next: PublishSource) => openPublishSource(next)

  const handleHeaderPublish = async () => {
    // Non-local themes (built-in, Marketplace, plugin) or locally tweaked themes export first
    // so tweaks are baked into a validated Format 2 package, then hand off straight to Step 2.
    if (!isLocalTheme || isTweaked || isWeb) {
      setSaveDialogOpen(true)
      return
    }
    setResolvingPublish(true)
    try {
      const { themes } = await scope.request('market.localThemes', undefined)
      const found = themes.find((item) => item.id === id)
      if (found?.path) {
        openPublishSource({ kind: 'folder', path: found.path, draftId: null })
      } else {
        setSaveDialogOpen(true)
      }
    } catch {
      setSaveDialogOpen(true)
    } finally {
      setResolvingPublish(false)
    }
  }

  const handleCheckUpdates = async () => {
    if (checkingUpdates) return
    if (baseInstalled?.marketplace) {
      setCheckingUpdates(true)
      try {
        await checkCommunityListingUpdate({
          scope,
          listingId: baseInstalled.marketplace.listingId,
          installedVersion: baseInstalled.marketplace.version,
          name: themeName,
          cloudOff: catalogOff,
        })
      } finally {
        setCheckingUpdates(false)
      }
      return
    }
    if (baseInstalled?.plugin) {
      const owner = scope.useMarketplaceStore
        .getState()
        .plugins?.find((item) => item.id === baseInstalled.plugin!.id)
      if (owner && owner.source.kind !== 'local') {
        if (owner.source.kind === 'kettu' && catalogOff) {
          toast(t('marketplace:updates.cloudOff'), undefined, { tone: 'warning' })
          return
        }
        setCheckingUpdates(true)
        try {
          await checkPluginUpdate(scope, owner)
        } finally {
          setCheckingUpdates(false)
        }
        return
      }
    }
    toast(t('marketplace:updates.notFromMarketplace'))
  }

  const removable = !isBuiltIn && !baseInstalled?.plugin
  const share = useShareAction(listing?.shareUrl)
  const [reporting, setReporting] = useState(false)
  const actions: (ItemAction | null | false)[] = [
    share.action,
    !isBuiltIn && {
      label: t(checkingUpdates ? 'updates.checking' : 'updates.check'),
      icon: ArrowReloadHorizontalIcon,
      disabled: checkingUpdates,
      onSelect: () => void handleCheckUpdates(),
    },
    {
      label: t('components:inspect.start'),
      icon: CursorCircleSelection01Icon,
      onSelect: () => setInspecting(true),
    },
    {
      label: t('themes.home.export.savePackage'),
      icon: FileExportIcon,
      onSelect: () => setSaveDialogOpen(true),
    },
    removable && {
      label: isWeb
        ? t('files:preview.copyPath')
        : t('settings:agents.showIn', { name: fileManagerName() }),
      icon: isWeb ? Copy01Icon : FolderOpenIcon,
      onSelect: revealInFiles,
    },
    !cloudOff && {
      label: t(
        isLocalTheme && !isTweaked ? 'themes.home.publishToMarket' : 'themes.home.exportAndPublish',
      ),
      icon: Upload01Icon,
      disabled: resolvingPublish,
      onSelect: () => void handleHeaderPublish(),
    },
    listing !== null &&
      !listing.mine && {
        label: t('market.do.report'),
        icon: Flag01Icon,
        onSelect: () => setReporting(true),
      },
    isTweaked && {
      label: t('market.theme.reset'),
      icon: Undo02Icon,
      disabled: clearing || safeModeActive,
      onSelect: () => void handleResetAll(),
    },
    removable && {
      label: t(listingId ? 'market.do.uninstall' : 'settings:appearance.theme.remove'),
      icon: Delete02Icon,
      danger: true,
      divider: true,
      onSelect: () => {
        if (listingId) {
          void uninstallMarketplaceTheme({
            id,
            name: themeName,
            listingId,
            formatReason: reason,
            onRemoved: back.onBack,
          })
          return
        }
        setRemoveOpen(true)
      },
    },
  ]

  const modeSwitcher = useMemo(
    () =>
      pinnedMode ? (
        <span
          className="mx-tweak-mode-lock"
          title={t('marketplace:themes.tweaks.modeLockedHint', {
            mode: t(`settings:appearance.colorMode.${pinnedMode}`),
          })}
        >
          <Icon icon={LockIcon} size={13} />
          <span>{t(`marketplace:themes.modeOnly.${pinnedMode}`)}</span>
        </span>
      ) : (
        <SegmentedControl
          variant="tray"
          size="sm"
          className="ui-segc--row"
          aria-label={t('marketplace:themes.tweaks.editModeLabel')}
          value={editMode}
          onChange={setSelectedMode}
          options={(['light', 'dark'] as const).map((mode) => ({
            value: mode,
            label: t(`settings:appearance.colorMode.${mode}`),
          }))}
        />
      ),
    [editMode, pinnedMode, t],
  )

  const declaredOptions = baseTheme?.options ?? []

  const looks = {
    light: effectiveTheme ? themeVariant(effectiveTheme, 'light')?.colors : undefined,
    dark: effectiveTheme ? themeVariant(effectiveTheme, 'dark')?.colors : undefined,
  }
  const talk = {
    name: themeName,
    kind: 'theme' as const,
    tile: <SwatchTile light={looks.light} dark={looks.dark} />,
    installed: true,
    version,
  }
  // One thing at a time, the most pressing first.
  const notice = safeModeActive ? (
    <ItemNotice icon={InformationCircleIcon} warn title={t('themes.tweaks.safeModePaused')} />
  ) : updateVer ? (
    <ItemNotice icon={ArrowUp02Icon} title={t('market.is.updateReady', { version: updateVer })}>
      <MarketButton deed="new" busy={updating} onClick={updateMarketplaceTheme}>
        {t(updating ? 'market.is.updating' : 'market.do.update')}
      </MarketButton>
    </ItemNotice>
  ) : legacyCount > 0 ? (
    <ItemNotice
      icon={InformationCircleIcon}
      title={t('themes.home.legacyNotice', { count: legacyCount })}
    >
      <MarketButton onClick={handleClearLegacy}>{t('themes.home.clearLegacy')}</MarketButton>
    </ItemNotice>
  ) : null

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'theme', id })}
        back={back}
        tile={<SwatchTile light={looks.light} dark={looks.dark} size="big" />}
        name={themeName}
        kindLabel={t('market.one.theme')}
        line={isBuiltIn ? t('themes.builtInDescription') : ownText?.description}
        about={
          listing
            ? listingAbout(listing, talk)
            : { listing: null, maker, mine: isLocalTheme, repository: null, ...talk }
        }
        action={
          !isActive && (
            <ItemButton deed="own" onClick={() => void applyTheme()}>
              {t('market.do.use')}
            </ItemButton>
          )
        }
        menu={<MoreMenu name={themeName} actions={actions} />}
        state={
          <MarketStatus tone={isActive ? 'ok' : 'off'}>
            {saving
              ? t('themes.tweaks.saving')
              : isActive
                ? t(isTweaked ? 'market.is.tweaked' : 'market.is.inUse')
                : t(isTweaked ? 'market.is.adjusted' : 'market.is.installed')}
          </MarketStatus>
        }
        facts={[
          installsFact(t, listing?.visibility === 'private' ? null : listing?.installs),
          {
            label: t('market.facts.modes'),
            value: pinnedMode ? t(`themes.modeOnly.${pinnedMode}`) : t('market.facts.bothModes'),
          },
          versionFact(t, version),
          updatedFact(t, listing?.updatedAt),
          licenseFact(t, baseTheme?.license ?? listing?.license),
          source,
        ]}
        notice={notice}
      >
        {saveError && (
          <div className="mx-tweak-error" role="alert">
            <span>{saveError}</span>
            <button
              type="button"
              className="mx-tweak-error__close"
              onClick={() => setSaveError(null)}
            >
              {t('common:actions.dismiss')}
            </button>
          </div>
        )}

        {!isPack && (
          <ThemeTweakPreview
            themeId={id}
            effectiveTheme={effectiveTheme}
            editMode={editMode}
            modeColors={effectiveModeColors}
            revision={revision}
            contrastIssues={modeContrastIssues}
            otherMode={otherMode}
            otherModeIssueCount={otherModeContrastCount}
            darkenFixes={darkenFixes}
            onDarkenOverlay={handleDarkenAll}
            headerExtra={modeSwitcher}
            quietOk
            className="mx-theme-home__preview"
          />
        )}

        {declaredOptions.length > 0 && (
          <Shelf title={t('marketplace:themes.home.optionsTitle')} note={declaredOptions.length}>
            <Tray className="mkt-tweaks">
              {declaredOptions.map((option) => {
                const value = resolvedOptionValues[option.id] ?? option.default
                const label = resolveThemeLocalizedText(option.label, locale)
                const description = resolveThemeLocalizedText(option.description, locale)

                if (option.type === 'toggle') {
                  const checked = value === true
                  return (
                    <div key={option.id} className="mx-theme-set-row">
                      <div className="mx-theme-set-row__text">
                        <b>{label}</b>
                        {description && <small>{description}</small>}
                      </div>
                      <div className="mx-theme-set-row__ctrl">
                        <SettingSwitch
                          label={label}
                          checked={checked}
                          disabled={safeModeActive}
                          onChange={(nextChecked) => setOptionValue(option, nextChecked, true)}
                        />
                      </div>
                    </div>
                  )
                }

                if (option.type === 'range') {
                  const numValue = typeof value === 'number' ? value : option.default
                  const step = rangeStep(option.min, option.max, option.step)
                  return (
                    <div key={option.id} className="mx-theme-set-row">
                      <div className="mx-theme-set-row__text">
                        <b>{label}</b>
                        {description && <small>{description}</small>}
                      </div>
                      <div className="mx-theme-set-row__ctrl mx-theme-range-wrap">
                        <input
                          type="range"
                          aria-label={label}
                          className="mx-theme-range"
                          min={option.min}
                          max={option.max}
                          step={step}
                          value={numValue}
                          disabled={safeModeActive}
                          onChange={(event) =>
                            setOptionValue(option, Number(event.target.value), false)
                          }
                          onBlur={() => void runQueue()}
                        />
                        <span className="mx-theme-range-val">
                          {formatRangeValue(numValue, option.max, option.unit)}
                        </span>
                      </div>
                    </div>
                  )
                }

                // choice
                const currentChoice = typeof value === 'string' ? value : option.default
                const usePills =
                  option.choices.some((c) => c.swatch !== undefined) || option.choices.length <= 4
                if (usePills) {
                  return (
                    <div key={option.id} className="mx-theme-set-row mx-theme-set-row--col">
                      <div className="mx-theme-set-row__text">
                        <b>{label}</b>
                        {description && <small>{description}</small>}
                      </div>
                      <div className="mx-theme-choice-pills" role="radiogroup" aria-label={label}>
                        {option.choices.map((choice) => {
                          const cLabel = resolveThemeLocalizedText(choice.label, locale)
                          const selected = currentChoice === choice.value
                          return (
                            <button
                              key={choice.value}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              disabled={safeModeActive}
                              className="mx-theme-choice-pill"
                              data-active={selected || undefined}
                              onClick={() => setOptionValue(option, choice.value, true)}
                            >
                              {choice.swatch && (
                                <span
                                  className="mx-theme-swatch-dot"
                                  style={{
                                    backgroundColor: resolveSwatchColor(choice.swatch, editMode),
                                  }}
                                  aria-hidden
                                />
                              )}
                              <span>{cLabel}</span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                }

                return (
                  <div key={option.id} className="mx-theme-set-row">
                    <div className="mx-theme-set-row__text">
                      <b>{label}</b>
                      {description && <small>{description}</small>}
                    </div>
                    <div className="mx-theme-set-row__ctrl">
                      <SettingSelect
                        label={label}
                        value={currentChoice}
                        options={option.choices.map((choice) => ({
                          value: choice.value,
                          label: resolveThemeLocalizedText(choice.label, locale),
                        }))}
                        onChange={(nextVal) => setOptionValue(option, nextVal, true)}
                      />
                    </div>
                  </div>
                )
              })}
            </Tray>
          </Shelf>
        )}

        {baseInstalled && <ThemeComponentsSection item={baseInstalled} />}

        {!isPack && (
          <Shelf title={t('marketplace:themes.home.overridesTitle')}>
            <Tray className="mkt-tweaks">
              {/* 1. Background image */}
              <div
                className={
                  userHasBgOverride ? 'mx-theme-set-row mx-theme-set-row--col' : 'mx-theme-set-row'
                }
              >
                <div className="mx-theme-set-row__head">
                  <div className="mx-theme-set-row__text">
                    <b>{t('marketplace:themes.home.background.title')}</b>
                    <small>
                      {userHasBgOverride
                        ? t('marketplace:themes.home.background.activeDesc')
                        : t('marketplace:themes.home.background.emptyDesc')}
                    </small>
                  </div>
                  <div className="mx-theme-set-row__ctrl">
                    {userHasBgOverride && activeRegionBg?.src && (
                      <span className="mx-theme-bg-name">{assetShortName(activeRegionBg.src)}</span>
                    )}
                    <MarketButton
                      disabled={safeModeActive}
                      onClick={() =>
                        void pickAsset('background').then((asset) => {
                          if (!asset) return
                          updateRegionBg(
                            {
                              src: asset,
                              fit: activeRegionBg?.fit ?? 'cover',
                              position: activeRegionBg?.position ?? 'center',
                              overlay:
                                activeRegionBg?.overlay ??
                                effectiveModeColors['bg-app'] ??
                                BUILTIN_COLORS[editMode]['bg-app'],
                              overlayOpacity: activeRegionBg?.overlayOpacity ?? 0.72,
                            },
                            true,
                          )
                        })
                      }
                    >
                      {userHasBgOverride
                        ? t('marketplace:themes.home.background.replace')
                        : t('marketplace:themes.home.background.choose')}
                    </MarketButton>
                    {userHasBgOverride && (
                      <MarketButton look="quiet" disabled={safeModeActive} onClick={removeUserBg}>
                        {t('marketplace:themes.tweaks.remove')}
                      </MarketButton>
                    )}
                  </div>
                </div>

                {userHasBgOverride && (
                  <div className="mx-theme-bg-sub">
                    <div className="mx-theme-bg-sub__item">
                      <span>{t('marketplace:themes.home.background.region')}</span>
                      <SettingSelect
                        label={t('marketplace:themes.home.background.region')}
                        value={bgRegion}
                        options={THEME_BACKGROUND_REGIONS.map((region) => ({
                          value: region,
                          label: t(`marketplace:themes.tweaks.background.regions.${region}`),
                        }))}
                        onChange={(val) => setBgRegion(val as ThemeBackgroundRegion)}
                      />
                    </div>

                    {activeRegionBg && (
                      <>
                        <div className="mx-theme-bg-sub__item">
                          <span>{t('marketplace:themes.tweaks.background.fit')}</span>
                          <SettingSelect
                            label={t('marketplace:themes.tweaks.background.fit')}
                            value={activeRegionBg.fit ?? 'cover'}
                            options={THEME_BACKGROUND_FITS.map((fit) => ({
                              value: fit,
                              label: t(`marketplace:themes.tweaks.background.fits.${fit}`),
                            }))}
                            onChange={(val) =>
                              updateRegionBg({ fit: val as ThemeBackgroundFit }, true)
                            }
                          />
                        </div>

                        <div className="mx-theme-bg-sub__item">
                          <span>{t('marketplace:themes.home.background.blur')}</span>
                          <div className="mx-theme-range-wrap">
                            <input
                              type="range"
                              aria-label={t('marketplace:themes.home.background.blur')}
                              className="mx-theme-range mx-theme-range--sm"
                              min={0}
                              max={64}
                              step={1}
                              value={activeRegionBg.blur ?? 0}
                              onChange={(event) =>
                                updateRegionBg({ blur: Number(event.target.value) })
                              }
                              onBlur={() => void runQueue()}
                            />
                            <span className="mx-theme-range-val">
                              {Math.round(activeRegionBg.blur ?? 0)}px
                            </span>
                          </div>
                        </div>

                        <div className="mx-theme-bg-sub__item">
                          <span>{t('marketplace:themes.home.background.overlayOpacity')}</span>
                          <div className="mx-theme-range-wrap">
                            <input
                              type="range"
                              aria-label={t('marketplace:themes.home.background.overlayOpacity')}
                              className="mx-theme-range mx-theme-range--sm"
                              min={0}
                              max={1}
                              step={0.02}
                              value={
                                activeRegionBg.overlay ? (activeRegionBg.overlayOpacity ?? 0.5) : 0
                              }
                              onChange={(event) => {
                                const val = Number(event.target.value)
                                const fallbackOverlay =
                                  activeRegionBg.overlay && parseColor(activeRegionBg.overlay)
                                    ? activeRegionBg.overlay
                                    : (effectiveModeColors['bg-app'] ??
                                      BUILTIN_COLORS[editMode]['bg-app'])
                                updateRegionBg({ overlay: fallbackOverlay, overlayOpacity: val })
                              }}
                              onBlur={() => void runQueue()}
                            />
                            <span className="mx-theme-range-val">
                              {Math.round(
                                (activeRegionBg.overlay
                                  ? (activeRegionBg.overlayOpacity ?? 0.5)
                                  : 0) * 100,
                              )}
                              %
                            </span>
                          </div>
                        </div>
                      </>
                    )}

                    {regionDarkenFixes.length > 0 && (
                      <div className="mx-tweak-inline-warn mx-theme-bg-sub__full" role="status">
                        <span className="mx-tweak-inline-warn__text">
                          <Icon icon={Alert02Icon} size={14} />
                          <span>{t('marketplace:themes.tweaks.background.contrastShortfall')}</span>
                        </span>
                        <MarketButton onClick={() => applyDarkenOverlay(bgRegion)}>
                          {t('marketplace:themes.tweaks.darkenOverlay')}
                        </MarketButton>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 2. Reading font */}
              <div className="mx-theme-set-row">
                <div className="mx-theme-set-row__text">
                  <b>{t('marketplace:themes.home.readingFont.title')}</b>
                  <small>{t('marketplace:themes.home.readingFont.desc')}</small>
                </div>
                <div className="mx-theme-set-row__ctrl">
                  <SettingSelect
                    label={t('marketplace:themes.home.readingFont.title')}
                    value={currentProseFont}
                    options={proseFontOptions}
                    onChange={(val) =>
                      commitTweak((next) => {
                        if (val === '__inherit__') {
                          if (next.fonts) delete next.fonts.prose
                        } else {
                          next.fonts ??= {}
                          next.fonts.prose = val
                        }
                      }, true)
                    }
                  />
                </div>
              </div>

              {/* 3. Code theme */}
              <div className="mx-theme-set-row">
                <div className="mx-theme-set-row__text">
                  <b>{t('marketplace:themes.home.codeTheme.title')}</b>
                  <small>
                    {t('marketplace:themes.home.codeTheme.desc', {
                      mode: t(`settings:appearance.colorMode.${editMode}`),
                    })}
                  </small>
                </div>
                <div className="mx-theme-set-row__ctrl">
                  <SettingSelect
                    label={t('marketplace:themes.home.codeTheme.title')}
                    value={currentCodeOverride}
                    options={shikiOptions}
                    onChange={(val) =>
                      commitTweak((next) => {
                        if (val === '__inherit__') {
                          if (next[editMode]) delete next[editMode]!.code
                        } else {
                          const variant = ensureVariant(next, editMode)
                          variant.code = val
                        }
                      }, true)
                    }
                  />
                </div>
              </div>

              {/* 4. Inline code colors (--code-inline / --bg-code-inline) */}
              <div className="mx-theme-set-row mx-theme-set-row--col">
                <div className="mx-theme-set-row__head">
                  <div className="mx-theme-set-row__text">
                    <b>
                      <span>{t('marketplace:themes.home.inlineCode.title')}</span>
                      <span className="mx-theme-ic-tag">--code-inline</span>
                    </b>
                    <small>{t('marketplace:themes.home.inlineCode.desc')}</small>
                  </div>
                  <div className="mx-theme-set-row__ctrl">
                    <span className="mx-theme-ic-note">
                      {t('marketplace:themes.home.inlineCode.perMode')}
                    </span>
                    {inlineCodePreset !== 'theme' && (
                      <MarketButton
                        look="quiet"
                        disabled={safeModeActive}
                        onClick={() => selectInlineCodePreset('theme')}
                      >
                        {t('marketplace:themes.home.inlineCode.reset')}
                      </MarketButton>
                    )}
                  </div>
                </div>

                <div
                  className="mx-theme-choice-pills"
                  role="radiogroup"
                  aria-label={t('marketplace:themes.home.inlineCode.title')}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={activeInlineChip === 'theme'}
                    disabled={safeModeActive}
                    className="mx-theme-choice-pill"
                    data-active={activeInlineChip === 'theme' || undefined}
                    onClick={() => selectInlineCodePreset('theme')}
                  >
                    <span>{t('marketplace:themes.home.inlineCode.followTheme')}</span>
                  </button>
                  {INLINE_CODE_PRESETS.map((preset) => {
                    const selected = activeInlineChip === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={safeModeActive}
                        className="mx-theme-choice-pill"
                        data-active={selected || undefined}
                        onClick={() => selectInlineCodePreset(preset.id)}
                      >
                        <span
                          className="mx-theme-swatch-dot"
                          style={{ backgroundColor: preset[editMode].fg }}
                          aria-hidden
                        />
                        <span>{t(`marketplace:themes.home.inlineCode.presets.${preset.id}`)}</span>
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={activeInlineChip === 'custom'}
                    disabled={safeModeActive}
                    className="mx-theme-choice-pill"
                    data-active={activeInlineChip === 'custom' || undefined}
                    onClick={() => selectInlineCodePreset('custom')}
                  >
                    <span>{t('marketplace:themes.home.inlineCode.custom')}</span>
                  </button>
                </div>

                {customInlineOpen && (
                  <div className="mx-theme-ic-custom">
                    <label className="mx-theme-ic-field">
                      <span>{t('marketplace:themes.home.inlineCode.textColor')}</span>
                      <span className="mx-theme-ic-pill" data-invalid={!inlineFgValid || undefined}>
                        <input
                          type="color"
                          className="mx-theme-ic-picker"
                          disabled={safeModeActive}
                          aria-label={t('marketplace:themes.home.inlineCode.textColor')}
                          value={inlineFgPickerHex}
                          onChange={(event) =>
                            updateInlineCodeInput('fg', event.target.value, false, true)
                          }
                          onBlur={() => void runQueue()}
                        />
                        <input
                          type="text"
                          className="mx-theme-ic-input mx-theme-ic-input--short"
                          spellCheck={false}
                          disabled={safeModeActive}
                          aria-label={t('marketplace:themes.home.inlineCode.textColorValue')}
                          aria-invalid={!inlineFgValid || undefined}
                          value={shownInlineFg}
                          onChange={(event) =>
                            updateInlineCodeInput('fg', event.target.value, false, true)
                          }
                        />
                      </span>
                    </label>

                    <label className="mx-theme-ic-field">
                      <span>{t('marketplace:themes.home.inlineCode.bgColor')}</span>
                      <span className="mx-theme-ic-pill" data-invalid={!inlineBgValid || undefined}>
                        <input
                          type="color"
                          className="mx-theme-ic-picker"
                          disabled={safeModeActive}
                          aria-label={t('marketplace:themes.home.inlineCode.bgColor')}
                          value={inlineBgPickerHex}
                          onChange={(event) =>
                            updateInlineCodeInput('bg', event.target.value, false, true)
                          }
                          onBlur={() => void runQueue()}
                        />
                        <input
                          type="text"
                          className="mx-theme-ic-input"
                          spellCheck={false}
                          disabled={safeModeActive}
                          aria-label={t('marketplace:themes.home.inlineCode.bgColorValue')}
                          aria-invalid={!inlineBgValid || undefined}
                          value={shownInlineBg}
                          onChange={(event) =>
                            updateInlineCodeInput('bg', event.target.value, false, true)
                          }
                        />
                      </span>
                    </label>

                    {inlineFgValid && inlineBgValid && inlineContrast ? (
                      <span
                        className="mx-theme-ic-ratio"
                        data-tone={inlineContrast.meetsAA ? 'ok' : 'warn'}
                        role="status"
                      >
                        {inlineContrast.meetsAA
                          ? t('marketplace:themes.home.inlineCode.contrastOk', {
                              ratio: inlineContrast.ratio.toFixed(1),
                            })
                          : t('marketplace:themes.home.inlineCode.contrastWarn', {
                              ratio: inlineContrast.ratio.toFixed(1),
                            })}
                      </span>
                    ) : (
                      <span className="mx-theme-ic-invalid" role="alert">
                        {t('marketplace:themes.home.inlineCode.invalidColor')}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* 5. Conditional theme icons opt-in (only if theme bundles app/tray icons) */}
              {themeHasDesktopIcons && (
                <div className="mx-theme-set-row">
                  <div className="mx-theme-set-row__text">
                    <b>{t('marketplace:themes.home.themeIcons.title')}</b>
                    <small>{t('marketplace:themes.home.themeIcons.desc')}</small>
                  </div>
                  <div className="mx-theme-set-row__ctrl">
                    <SettingSwitch
                      label={t('marketplace:themes.home.themeIcons.title')}
                      checked={themeIconsAllowed}
                      onChange={toggleThemeIcons}
                    />
                  </div>
                </div>
              )}
            </Tray>
          </Shelf>
        )}

        {!isPack && (
          <Shelf title={t('marketplace:themes.home.customizeTitle')}>
            <Tray className="mkt-tweaks">
              <div className="mx-theme-set-row">
                <div className="mx-theme-set-row__text">
                  <b>{t('marketplace:themes.home.agent.title')}</b>
                  <small>{t('marketplace:themes.home.agent.desc')}</small>
                </div>
                <div className="mx-theme-set-row__ctrl">
                  <MarketButton
                    onClick={() =>
                      askAgent(
                        t('marketplace:themes.home.agent.prompt', { name: themeName, id }),
                        null,
                      )
                    }
                  >
                    {t('marketplace:themes.home.agent.action')}
                  </MarketButton>
                </div>
              </div>

              <div className="mx-theme-set-row">
                <div className="mx-theme-set-row__text">
                  <b>{t('marketplace:themes.home.export.title')}</b>
                  <small>{t('marketplace:themes.home.export.desc')}</small>
                </div>
                <div className="mx-theme-set-row__ctrl">
                  {!isBuiltIn && !baseInstalled?.plugin && (
                    <MarketButton look="quiet" onClick={revealInFiles}>
                      {isWeb
                        ? t('files:preview.copyPath')
                        : t('settings:agents.showIn', { name: fileManagerName() })}
                    </MarketButton>
                  )}
                  <MarketButton onClick={() => setSaveDialogOpen(true)}>
                    {t('marketplace:themes.home.export.savePackage')}
                  </MarketButton>
                </div>
              </div>

              {/* Collapsible Custom CSS disclosure */}
              <div className="mx-theme-css-disclosure">
                <button
                  type="button"
                  className="mx-theme-css-disclosure__trigger"
                  aria-expanded={cssExpanded}
                  onClick={() => setCssExpanded((open) => !open)}
                >
                  <div className="mx-theme-set-row__text">
                    <b>
                      {t('marketplace:themes.home.css.title')}
                      <span className="mx-theme-css-tag">
                        {draftCss.trim().length > 0
                          ? t('marketplace:themes.home.css.filled')
                          : t('marketplace:themes.home.css.optional')}
                      </span>
                    </b>
                    <small>{t('marketplace:themes.home.css.desc')}</small>
                  </div>
                  <span className="mx-theme-css-chev" data-open={cssExpanded || undefined}>
                    <Icon icon={ArrowRight01Icon} size={15} />
                  </span>
                </button>

                {cssExpanded && (
                  <div className="mx-theme-css-disclosure__body">
                    <Textarea
                      className="mx-tweak-css-editor"
                      rows={8}
                      spellCheck={false}
                      disabled={safeModeActive}
                      placeholder={t('marketplace:themes.tweaks.css.placeholder')}
                      value={cssLoaded ? draftCss : ''}
                      aria-invalid={!cssValidation.ok || undefined}
                      onChange={(event) => commitCss(event.target.value)}
                    />
                    <div className="mx-tweak-css-status">
                      {cssValidation.ok ? (
                        <span className="mx-theme-css-hint">
                          {draftCss.trim().length > 0 ? (
                            <span className="mx-tweak-css-ok">
                              <Icon icon={Tick02Icon} size={14} />
                              <span>{t('marketplace:themes.tweaks.css.valid')}</span>
                            </span>
                          ) : (
                            t('marketplace:themes.home.css.hint')
                          )}
                        </span>
                      ) : (
                        <span className="mx-tweak-css-err" role="alert">
                          <Icon icon={Alert02Icon} size={14} />
                          <span>{reason(cssValidation.error)}</span>
                        </span>
                      )}
                      <MarketButton
                        disabled={!cssValidation.ok || safeModeActive}
                        onClick={() => commitCss(draftCss, true)}
                      >
                        {t('marketplace:themes.tweaks.css.apply')}
                      </MarketButton>
                    </div>
                  </div>
                )}
              </div>
            </Tray>
          </Shelf>
        )}
      </ItemPage>
      {share.dialog}
      {listing && (
        <ItemReport
          about={listingAbout(listing, talk)}
          listing={{ id: listing.id, name: themeName }}
          open={reporting}
          onOpenChange={setReporting}
        />
      )}
      <SaveThemeDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        themeId={id}
        baseTheme={baseTheme}
        onBeforeExport={runQueue}
        onPublishExported={launchPublishSource}
      />

      {removable && (
        <LeaveDialog
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          tile={<SwatchTile light={looks.light} dark={looks.dark} />}
          name={themeName}
          kindLabel={t('market.one.theme')}
          title={t('settings:appearance.theme.removeTitle', { name: themeName })}
          rows={[{ key: 'files', icon: File02Icon, title: t('market.leave.themeFiles') }]}
          note={t('settings:appearance.theme.removeDescription')}
          confirm={t('settings:appearance.theme.removeConfirm')}
          action={async () => {
            const pushVersion = localThemesPushVersion()
            await window.kettu.themes.remove(id)
            await syncLocalThemesAfterMutation(pushVersion)
            toast(t('market.get.gone', { name: themeName }), undefined, { tone: 'success' })
            back.onBack()
          }}
        />
      )}
    </>
  )
}
