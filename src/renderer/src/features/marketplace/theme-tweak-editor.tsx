// Per-theme Tweak Editor in Installed > Themes: edits all 10 theme layers per light/dark mode
// with live preview, inline CSS/asset validation, amber contrast warnings, "Darken overlay",
// "Clear tweaks", and "Save as theme".

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  CodeIcon,
  Copy01Icon,
  Delete02Icon,
  FileExportIcon,
  Folder01Icon,
  Image01Icon,
  InformationCircleIcon,
  Layers01Icon,
  LockIcon,
  PaintBoardIcon,
  PlayIcon,
  RefreshIcon,
  Settings02Icon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  TextFontIcon,
  Tick02Icon,
  Upload01Icon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { bundledThemesInfo } from 'shiki/themes'
import {
  NOTIFICATION_SOUND_SCENARIOS,
  type NotificationSoundScenario,
} from '@shared/notification-sounds'
import { validateThemeCss, type ThemeAssetKind } from '@shared/theme-css'
import { readThemeMix } from '@shared/theme-mix'
import { classifyThemeAsset } from '@shared/theme-package'
import { isThemeTweakAssetPath } from '@shared/theme-protocol'
import { THEME_VALUE_TOKENS, type ThemeTokenSpec } from '@shared/theme-tokens'
import {
  computeDarkenOverlayFixes,
  emptyThemeTweak,
  hasThemeTweaks,
  mergeThemeWithTweak,
  pruneEmptyThemeTweak,
  type ThemeBackgroundPatch,
  type ThemeTweak,
  type ThemeTweakAssetCategory,
  type ThemeVariantTweak,
} from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  gradientFallbackColor,
  isThemeBackgroundToken,
  parseColor,
  parseGradient,
  parseThemeShadow,
  resolveThemeBackgrounds,
  resolveThemeIcons,
  resolveThemeWindow,
  THEME_BACKGROUND_FITS,
  THEME_BACKGROUND_REGIONS,
  THEME_FONTS,
  THEME_WINDOW_MATERIALS,
  themePinnedMode,
  themeVariant,
  toHex,
  type InstalledTheme,
  type Theme,
  type ThemeBackgroundFit,
  type ThemeBackgroundRegion,
  type ThemeFontFace,
  type ThemeMode,
  type ThemeToken,
  type ThemeWindowMaterial,
} from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Input } from '@renderer/components/ui/input'
import { Switch } from '@renderer/components/ui/switch'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { SettingSelect } from '@renderer/features/settings/controls'
import { isCodeTheme } from '@renderer/features/session/markdown/code-themes'
import {
  BUILTIN_COLORS,
  themeColors,
  themeContrast,
} from '@renderer/features/settings/theme-colors'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import {
  readThemeAssetBytes,
  resolveThemeAssetUrl,
  useThemeAssetUrl,
} from '@renderer/lib/theme-assets'
import { isPackageCodeThemeAsset } from '@renderer/lib/theme-code-registry'
import { useSettingsStore } from '@renderer/stores/settings'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'
import { SaveThemeDialog } from './save-theme-dialog'
import { ThemeTweakPreview } from './theme-tweak-preview'

type TweakLayer =
  | 'colors'
  | 'shape'
  | 'type'
  | 'density'
  | 'components'
  | 'background'
  | 'icons'
  | 'sounds'
  | 'code'
  | 'css'

const LAYERS: { id: TweakLayer; icon: IconSvgElement }[] = [
  { id: 'colors', icon: PaintBoardIcon },
  { id: 'shape', icon: Layers01Icon },
  { id: 'type', icon: TextFontIcon },
  { id: 'density', icon: SlidersHorizontalIcon },
  { id: 'components', icon: Settings02Icon },
  { id: 'background', icon: Image01Icon },
  { id: 'icons', icon: Folder01Icon },
  { id: 'sounds', icon: VolumeHighIcon },
  { id: 'code', icon: CodeIcon },
  { id: 'css', icon: SourceCodeIcon },
]

type ColorGroupId = 'surfaces' | 'text' | 'borders' | 'accent' | 'status' | 'syntax' | 'terminal'

const COLOR_GROUPS: { id: ColorGroupId; tokens: ThemeToken[] }[] = [
  {
    id: 'surfaces',
    tokens: [
      'bg-app',
      'bg-sidebar',
      'bg-surface',
      'bg-subtle',
      'bg-raised',
      'bg-hover',
      'bg-selected',
      'bg-code-inline',
      'bg-code-block',
    ],
  },
  {
    id: 'text',
    tokens: [
      'text-primary',
      'text-secondary',
      'text-tertiary',
      'text-placeholder',
      'text-disabled',
      'icon-default',
    ],
  },
  {
    id: 'borders',
    tokens: ['border-default', 'border-subtle', 'border-strong'],
  },
  {
    id: 'accent',
    tokens: [
      'primary-from',
      'primary-to',
      'primary-hover-from',
      'primary-hover-to',
      'primary-foreground',
      'control-on',
      'switch-on',
      'switch-thumb',
      'track',
      'send',
      'focus',
      'selection',
      'link',
      'link-hover',
    ],
  },
  {
    id: 'status',
    tokens: ['success', 'warning', 'danger', 'info', 'merged', 'attention', 'attention-dot'],
  },
  {
    id: 'syntax',
    tokens: [
      'syntax-keyword',
      'syntax-string',
      'syntax-number',
      'syntax-function',
      'syntax-type',
      'syntax-comment',
      'diff-add',
      'diff-del',
      'code-inline',
    ],
  },
  {
    id: 'terminal',
    tokens: [
      'terminal-background',
      'terminal-foreground',
      'terminal-cursor',
      'terminal-selection',
      'ansi-black',
      'ansi-red',
      'ansi-green',
      'ansi-yellow',
      'ansi-blue',
      'ansi-magenta',
      'ansi-cyan',
      'ansi-white',
    ],
  },
]

const SHAPE_RADIUS_TOKENS = [
  'radius',
  'radius-xs',
  'radius-sm',
  'radius-md',
  'radius-lg',
  'radius-xl',
  'radius-2xl',
  'radius-card',
  'radius-modal',
  'radius-dialog',
  'radius-segments',
  'radius-segment',
] as const

const SHAPE_BORDER_TOKENS = [
  'hairline',
  'border-width',
  'border-width-strong',
  'border-width-focus',
] as const

const SHAPE_BLUR_TOKENS = [
  'blur-surface',
  'blur-sidebar',
  'blur-overlay',
  'blur-subtle',
  'blur-medium',
  'blur-strong',
] as const

const SHAPE_SHADOW_TOKENS = [
  'elevation-card',
  'elevation-control',
  'elevation-raised',
  'elevation-float',
  'elevation-popover',
  'elevation-dialog',
] as const

const TYPE_SCALE_TOKENS = [
  'type-scale-display',
  'type-scale-heading',
  'type-scale-small',
  'type-scale-caption',
  'type-ratio-h1',
  'type-ratio-h2',
  'type-ratio-h3',
] as const

const TYPE_RHYTHM_TOKENS = [
  'line-height-ui',
  'line-height-prose',
  'line-height-code',
  'line-height-heading',
  'line-height-title',
  'letter-spacing-ui',
  'letter-spacing-prose',
  'letter-spacing-heading',
  'letter-spacing-title',
  'letter-spacing-code',
  'weight-normal',
  'weight-medium',
  'weight-semibold',
  'weight-bold',
] as const

const DENSITY_TOKENS = [
  'spacing-scale',
  'row-height',
  'sidebar-row-height',
  'control-height',
  'control-height-sm',
  'control-height-lg',
  'button-height',
  'card-header',
  'top-bar',
  'sheet-gap',
  'composer-min',
] as const

type ComponentGroupId =
  | 'messages'
  | 'links'
  | 'codeBlock'
  | 'composer'
  | 'sidebar'
  | 'tabs'
  | 'buttons'
  | 'switches'
  | 'scrollbars'
  | 'subagents'
  | 'statusDots'

const COMPONENT_GROUPS: {
  id: ComponentGroupId
  valueTokens: string[]
  colorTokens: ThemeToken[]
}[] = [
  {
    id: 'messages',
    valueTokens: [
      'message-user-radius',
      'message-user-padding-x',
      'message-user-padding-y',
      'message-user-border-width',
      'message-user-shadow',
      'message-agent-radius',
      'message-agent-padding-x',
      'message-agent-padding-y',
      'message-agent-border-width',
      'message-agent-shadow',
    ],
    colorTokens: [
      'message-user-bg',
      'message-user-fg',
      'message-user-border',
      'message-agent-bg',
      'message-agent-fg',
      'message-agent-border',
    ],
  },
  {
    id: 'links',
    valueTokens: [
      'link-weight',
      'link-underline',
      'link-underline-width',
      'link-underline-offset',
      'link-icon-radius',
    ],
    colorTokens: ['link-underline-color', 'link-underline-hover-color', 'link-icon-bg'],
  },
  {
    id: 'codeBlock',
    valueTokens: [
      'code-block-radius',
      'code-block-border-width',
      'code-block-header-height',
      'code-block-shadow',
    ],
    colorTokens: ['code-block-header-bg', 'code-block-header-fg', 'code-block-border'],
  },
  {
    id: 'composer',
    valueTokens: ['composer-radius', 'composer-border-width', 'composer-shadow'],
    colorTokens: [
      'composer-bg',
      'composer-tray-bg',
      'composer-border',
      'composer-fg',
      'composer-send-bg',
      'composer-send-fg',
    ],
  },
  {
    id: 'sidebar',
    valueTokens: ['sidebar-item-radius'],
    colorTokens: [
      'sidebar-item-fg',
      'sidebar-item-hover-bg',
      'sidebar-item-hover-fg',
      'sidebar-item-active-bg',
      'sidebar-item-active-fg',
      'sidebar-group-fg',
    ],
  },
  {
    id: 'tabs',
    valueTokens: ['tab-height', 'tab-radius', 'tab-active-shadow'],
    colorTokens: [
      'tab-track-bg',
      'tab-bg',
      'tab-fg',
      'tab-hover-bg',
      'tab-hover-fg',
      'tab-active-bg',
      'tab-active-fg',
      'tab-indicator',
    ],
  },
  {
    id: 'buttons',
    valueTokens: ['button-radius', 'button-radius-sm', 'button-font-weight', 'button-shadow'],
    colorTokens: [
      'button-secondary-bg',
      'button-secondary-fg',
      'button-outline-bg',
      'button-outline-fg',
      'button-outline-border',
      'button-ghost-fg',
      'button-destructive-bg',
      'button-destructive-fg',
    ],
  },
  {
    id: 'switches',
    valueTokens: [
      'switch-width',
      'switch-height',
      'switch-radius',
      'switch-thumb-radius',
      'switch-thumb-shadow',
    ],
    colorTokens: ['switch-on', 'switch-off', 'switch-thumb'],
  },
  {
    id: 'scrollbars',
    valueTokens: ['scrollbar-size', 'scrollbar-inset', 'scrollbar-radius', 'scrollbar-width'],
    colorTokens: ['scrollbar-thumb', 'scrollbar-thumb-hover', 'scrollbar-track'],
  },
  {
    id: 'subagents',
    valueTokens: ['subagent-radius', 'subagent-shadow'],
    colorTokens: [
      'subagent-bg',
      'subagent-border',
      'subagent-done',
      'subagent-done-bg',
      'subagent-stopped',
      'subagent-stopped-bg',
      'subagent-failed',
      'subagent-failed-bg',
    ],
  },
  {
    id: 'statusDots',
    valueTokens: ['status-dot-size', 'status-dot-radius', 'status-dot-halo'],
    colorTokens: [
      'status-dot-running',
      'status-dot-active',
      'status-dot-waiting',
      'status-dot-done',
      'status-dot-error',
      'status-dot-warning',
      'status-dot-idle',
      'status-dot-live',
      'status-dot-unread',
    ],
  },
]

type ShadowPresetId = 'none' | 'subtle' | 'medium' | 'deep'

function shadowDefault(token: string): string {
  const spec = THEME_VALUE_TOKENS[token]
  return spec && spec.kind === 'shadow' ? spec.default : 'none'
}

const SHADOW_PRESETS: { id: ShadowPresetId; value: string }[] = [
  { id: 'none', value: 'none' },
  { id: 'subtle', value: shadowDefault('elevation-card') },
  { id: 'medium', value: shadowDefault('elevation-float') },
  { id: 'deep', value: shadowDefault('elevation-dialog') },
]

const POSITION_OPTIONS = [
  'center',
  'top',
  'bottom',
  'left',
  'right',
  'top left',
  'top right',
  'bottom left',
  'bottom right',
] as const

const COMMON_FILE_ICON_KEYS = ['default', 'ts', 'tsx', 'js', 'json', 'md', 'css', 'py'] as const
const COMMON_FOLDER_ICON_KEYS = ['default', 'open', 'src', 'docs'] as const
const COMMON_UI_ICON_KEYS = [
  'send',
  'settings',
  'sidebar',
  'terminal',
  'search',
  'plus',
  'close',
  'copy',
] as const

function colorToPickerHex(raw: string, mode: ThemeMode): string {
  const parsed = parseColor(raw) ?? gradientFallbackColor(raw)
  const under = mode === 'dark' ? { r: 0, g: 0, b: 0, a: 1 } : { r: 1, g: 1, b: 1, a: 1 }
  return toHex(parsed ?? under, under)
}

function stepForToken(token: string, spec: ThemeTokenSpec): number {
  if (spec.kind === 'length') return spec.max <= 8 ? 0.5 : 1
  if (spec.kind === 'number') {
    if (token.startsWith('weight-') || token === 'link-weight' || token === 'button-font-weight') {
      return 50
    }
    if (token.startsWith('letter-spacing-')) return 0.002
    return 0.05
  }
  return 1
}

function formatTokenLabel(token: string): string {
  return token
    .split('-')
    .map((part) => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ')
}

function assetShortName(assetPath: string): string {
  const slash = assetPath.lastIndexOf('/')
  return slash >= 0 ? assetPath.slice(slash + 1) : assetPath
}

function cloneTweak(tweak: ThemeTweak): ThemeTweak {
  return JSON.parse(JSON.stringify(tweak)) as ThemeTweak
}

function ensureVariant(tweak: ThemeTweak, mode: ThemeMode): ThemeVariantTweak {
  const existing = tweak[mode]
  if (existing) return existing
  const created: ThemeVariantTweak = {}
  tweak[mode] = created
  return created
}

export function ThemeTweakEditor() {
  const appDark = useDark()
  const themesState = useThemesStore((s) => s.state)
  const revision = useThemesStore((s) => s.revision)

  const { chosen, installed, failed, safeMode } = themesState
  const baseInstalled: InstalledTheme | null = useMemo(
    () =>
      chosen === BUILTIN_THEME_ID ? null : (installed.find((item) => item.id === chosen) ?? null),
    [chosen, installed],
  )
  const storedRecord = themesState.tweaks?.[chosen] ?? null
  const isTweaked = hasThemeTweaks(themesState, chosen)

  if (failed || (chosen !== BUILTIN_THEME_ID && !baseInstalled)) return null

  return (
    <ThemeTweakEditorInner
      key={chosen}
      chosen={chosen}
      baseInstalled={baseInstalled}
      storedRecord={storedRecord}
      isTweaked={isTweaked}
      safeModeActive={safeMode?.active === true}
      revision={revision}
      appDark={appDark}
    />
  )
}

function ThemeTweakEditorInner({
  chosen,
  baseInstalled,
  storedRecord,
  isTweaked,
  safeModeActive,
  revision,
  appDark,
}: {
  chosen: string
  baseInstalled: InstalledTheme | null
  storedRecord:
    NonNullable<ReturnType<typeof useThemesStore.getState>['state']['tweaks']>[string] | null
  isTweaked: boolean
  safeModeActive: boolean
  revision: number
  appDark: boolean
}) {
  const { t } = useTranslation(['marketplace', 'settings', 'common'])
  const reason = useReason()
  const appearance = useSettingsStore((s) => s.settings.appearance)

  const baseTheme: Theme | null = baseInstalled?.theme ?? null
  const themeName = baseTheme?.name ?? 'Kettu'
  const pinnedMode = useMemo(() => themePinnedMode(baseTheme), [baseTheme])

  const storedTweak = useMemo(() => storedRecord?.tweak ?? emptyThemeTweak(), [storedRecord])
  const storedTweakKey = useMemo(() => JSON.stringify(storedTweak), [storedTweak])

  const [layer, setLayer] = useState<TweakLayer>('colors')
  const [selectedMode, setSelectedMode] = useState<ThemeMode>(
    () => pinnedMode ?? (appDark ? 'dark' : 'light'),
  )
  const editMode: ThemeMode = pinnedMode ?? selectedMode
  const otherMode: ThemeMode | null = pinnedMode ? null : editMode === 'light' ? 'dark' : 'light'

  const [localDraft, setLocalDraft] = useState<{ baseKey: string; tweak: ThemeTweak } | null>(null)
  const draftTweak =
    localDraft && localDraft.baseKey === storedTweakKey ? localDraft.tweak : storedTweak
  const [draftCss, setDraftCss] = useState('')
  const [cssLoaded, setCssLoaded] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)

  // Sub-section selections inside layers.
  const [colorFilter, setColorFilter] = useState('')
  const [componentGroup, setComponentGroup] = useState<ComponentGroupId>(COMPONENT_GROUPS[0]!.id)
  const [bgRegion, setBgRegion] = useState<ThemeBackgroundRegion>('window')
  const [customFontFamily, setCustomFontFamily] = useState('')
  const [customFileKey, setCustomFileKey] = useState('')
  const [customFolderKey, setCustomFolderKey] = useState('')
  const [customUiIconKey, setCustomUiIconKey] = useState('')

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPayloadRef = useRef<{
    id: string
    tweak: ThemeTweak
    cssText?: string | null
  } | null>(null)

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const pending = pendingPayloadRef.current
    if (!pending) return true
    pendingPayloadRef.current = null
    setSaving(true)
    try {
      const result = await window.kettu.themes.setTweak(pending.id, {
        tweak: pruneEmptyThemeTweak(pending.tweak),
        ...(pending.cssText !== undefined ? { cssText: pending.cssText } : {}),
      })
      if (!result.ok) {
        setSaveError(reason(result.error))
        return false
      }
      setSaveError(null)
      const nextTweak = result.state.tweaks?.[pending.id]?.tweak ?? emptyThemeTweak()
      const nextKey = JSON.stringify(nextTweak)
      if (pendingPayloadRef.current === null) {
        setLocalDraft(null)
      } else {
        setLocalDraft((prev) => (prev ? { baseKey: nextKey, tweak: prev.tweak } : null))
      }
      receiveThemes(result.state, { forceCssResync: pending.cssText !== undefined })
      return true
    } catch (error) {
      setSaveError(errorMessage(error))
      return false
    } finally {
      setSaving(false)
    }
  }, [reason])

  // Load user's tweak theme.css when mounted or when external sync changes hasCss.
  useEffect(() => {
    let cancelled = false
    void window.kettu.themes
      .readTweakCss(chosen)
      .then((css) => {
        if (!cancelled) {
          setDraftCss(css)
          setCssLoaded(true)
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
  }, [chosen, storedRecord?.hasCss])

  useEffect(() => {
    return () => {
      void flushSave()
    }
  }, [flushSave])

  const commitTweak = useCallback(
    (updater: (next: ThemeTweak) => void, immediate = false) => {
      const base =
        pendingPayloadRef.current?.id === chosen ? pendingPayloadRef.current.tweak : draftTweak
      const next = cloneTweak(base)
      updater(next)
      const pruned = pruneEmptyThemeTweak(next)
      setLocalDraft({ baseKey: storedTweakKey, tweak: pruned })
      pendingPayloadRef.current = {
        id: chosen,
        tweak: pruned,
        ...(pendingPayloadRef.current?.id === chosen &&
        pendingPayloadRef.current.cssText !== undefined
          ? { cssText: pendingPayloadRef.current.cssText }
          : {}),
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      if (immediate) {
        void flushSave()
      } else {
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null
          void flushSave()
        }, 180)
      }
    },
    [chosen, draftTweak, flushSave, storedTweakKey],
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
      pendingPayloadRef.current = {
        id: chosen,
        tweak:
          pendingPayloadRef.current?.id === chosen ? pendingPayloadRef.current.tweak : draftTweak,
        cssText: nextCss,
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      if (immediate) {
        void flushSave()
      } else {
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null
          void flushSave()
        }, 350)
      }
    },
    [availableAssetsMap, chosen, draftTweak, flushSave],
  )

  const effectiveTheme = useMemo(
    () => mergeThemeWithTweak(baseTheme, draftTweak),
    [baseTheme, draftTweak],
  )

  const allContrastIssues = useMemo(() => themeContrast(effectiveTheme), [effectiveTheme])
  const modeContrastIssues = useMemo(
    () => allContrastIssues.filter((issue) => issue.mode === editMode),
    [allContrastIssues, editMode],
  )
  const otherModeContrastCount = useMemo(
    () => (otherMode ? allContrastIssues.filter((issue) => issue.mode === otherMode).length : 0),
    [allContrastIssues, otherMode],
  )

  const effectiveResolvedColors = useMemo(
    () => ({
      light: themeColors(effectiveTheme, 'light'),
      dark: themeColors(effectiveTheme, 'dark'),
    }),
    [effectiveTheme],
  )

  const effectiveModeBackgrounds = useMemo(
    () => resolveThemeBackgrounds(effectiveTheme, editMode),
    [effectiveTheme, editMode],
  )
  const effectiveModeWindow = useMemo(
    () => resolveThemeWindow(effectiveTheme, editMode),
    [effectiveTheme, editMode],
  )

  const effectiveCode = effectiveTheme ? themeVariant(effectiveTheme, editMode)?.code : undefined
  const ignoreSyntaxContrast = Boolean(
    effectiveCode && (isCodeTheme(effectiveCode) || isPackageCodeThemeAsset(effectiveCode)),
  )

  const darkenFixes = useMemo(
    () =>
      computeDarkenOverlayFixes(
        effectiveResolvedColors,
        editMode,
        effectiveModeBackgrounds,
        effectiveModeWindow,
        undefined,
        { ignoreSyntax: ignoreSyntaxContrast },
      ),
    [
      effectiveResolvedColors,
      editMode,
      effectiveModeBackgrounds,
      effectiveModeWindow,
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

  const handleClearTweaks = async () => {
    if (clearing) return
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    pendingPayloadRef.current = null
    setClearing(true)
    setSaveError(null)
    try {
      const nextState = await window.kettu.themes.clearTweak(chosen)
      setLocalDraft(null)
      setDraftCss('')
      receiveThemes(nextState, { forceCssResync: true })
      toast(t('marketplace:themes.tweaks.clearedToast', { name: themeName }), undefined, {
        tone: 'success',
      })
    } catch (error) {
      setSaveError(errorMessage(error))
    } finally {
      setClearing(false)
    }
  }

  const pickAsset = async (category: ThemeTweakAssetCategory): Promise<string | null> => {
    setSaveError(null)
    try {
      const res = await window.kettu.themes.pickTweakAsset(chosen, category)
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

  const playSoundAsset = async (asset: string) => {
    try {
      if (isWeb) {
        const loaded = await readThemeAssetBytes(chosen, asset, revision)
        if (!loaded) return
        const ctx = new AudioContext()
        const decoded = await ctx.decodeAudioData(loaded.bytes.slice().buffer)
        const source = ctx.createBufferSource()
        source.buffer = decoded
        source.connect(ctx.destination)
        source.onended = () => {
          void ctx.close()
        }
        source.start(0)
        return
      }
      const url = await resolveThemeAssetUrl(chosen, asset, revision)
      if (!url) return
      const audio = new Audio(url)
      await audio.play()
    } catch {
      toast(t('marketplace:themes.tweaks.sounds.playFailed'), undefined, { tone: 'warning' })
    }
  }

  const effectiveModeColors = effectiveResolvedColors[editMode]
  const modeColorTweaks = draftTweak[editMode]?.colors ?? {}
  const modeTokenTweaks = draftTweak[editMode]?.tokens ?? {}
  const baseModeTokens = {
    ...(baseTheme?.tokens ?? {}),
    ...(baseTheme ? (themeVariant(baseTheme, editMode)?.tokens ?? {}) : {}),
  }

  const readValueToken = (token: string): number | string => {
    if (modeTokenTweaks[token] !== undefined) return modeTokenTweaks[token]!
    if (draftTweak.tokens?.[token] !== undefined) return draftTweak.tokens[token]!
    if (baseModeTokens[token] !== undefined) return baseModeTokens[token]!
    return THEME_VALUE_TOKENS[token]!.default
  }

  const setColorToken = (token: ThemeToken, raw: string) => {
    const trimmed = raw.trim()
    const validColor = parseColor(trimmed) !== null
    const validGradient = isThemeBackgroundToken(token) && parseGradient(trimmed) !== null
    if (!validColor && !validGradient) return
    commitTweak((next) => {
      const variant = ensureVariant(next, editMode)
      variant.colors ??= {}
      variant.colors[token] = trimmed
    })
  }

  const resetColorToken = (token: ThemeToken) => {
    commitTweak((next) => {
      if (next[editMode]?.colors) {
        delete next[editMode]!.colors![token]
      }
    }, true)
  }

  const setValueToken = (token: string, value: number | string, immediate = false) => {
    commitTweak((next) => {
      const variant = ensureVariant(next, editMode)
      variant.tokens ??= {}
      variant.tokens[token] = value
    }, immediate)
  }

  const resetValueToken = (token: string) => {
    commitTweak((next) => {
      if (next[editMode]?.tokens) delete next[editMode]!.tokens![token]
      if (next.tokens) delete next.tokens[token]
    }, true)
  }

  const isValueTokenTweaked = (token: string): boolean =>
    modeTokenTweaks[token] !== undefined || draftTweak.tokens?.[token] !== undefined

  const effectiveIcons = resolveThemeIcons(effectiveTheme, editMode)
  const effectiveSounds = effectiveTheme?.sounds ?? {}
  const activeBgSpec = effectiveModeBackgrounds?.[bgRegion]
  const bgTweaked =
    draftTweak[editMode]?.backgrounds?.[bgRegion] !== undefined ||
    draftTweak.backgrounds?.[bgRegion] !== undefined

  const updateRegionBg = (patch: Partial<ThemeBackgroundPatch>, immediate = false) => {
    commitTweak((next) => {
      const variant = ensureVariant(next, editMode)
      variant.backgrounds ??= {}
      const prev = variant.backgrounds[bgRegion]
      const currentObj: ThemeBackgroundPatch = prev && prev !== null ? { ...prev } : {}
      const baseSrc = activeBgSpec?.src
      if (!currentObj.src && !patch.src && baseSrc) {
        currentObj.src = baseSrc
      }
      variant.backgrounds[bgRegion] = { ...currentObj, ...patch }
    }, immediate)
  }

  const allFontFaces: ThemeFontFace[] = [
    ...(baseTheme?.fonts?.faces ?? []),
    ...(draftTweak.fonts?.faces ?? []),
  ]
  const customFontFamilies = [...new Set(allFontFaces.map((face) => face.family))]

  const shikiOptions = useMemo(() => {
    const sorted = [...bundledThemesInfo].sort((a, b) => a.displayName.localeCompare(b.displayName))
    return [
      { value: '__default__', label: t('marketplace:themes.tweaks.code.defaultTheme') },
      ...sorted.map((item) => ({
        value: item.id,
        label: `${item.displayName} (${item.type})`,
      })),
    ]
  }, [t])

  const mix = readThemeMix(appearance)
  const updateMixIconOptIn = (key: 'appIcon' | 'trayIcon', checked: boolean) => {
    const nextMix = { ...appearance.themeMix, [key]: checked }
    void useSettingsStore
      .getState()
      .update({ appearance: { themeMix: nextMix } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const tweakAssetsList = storedRecord?.assets ?? []
  const allAssetsList = [...availableAssetsMap.keys()].sort()

  return (
    <section className="mx-group mx-tweak-editor" aria-label={t('marketplace:themes.tweaks.title')}>
      <div className="mx-tweak-head">
        <div className="mx-tweak-head__info">
          <div className="mx-tweak-head__title-row">
            <h3>{t('marketplace:themes.tweaks.heading', { name: themeName })}</h3>
            {isTweaked && (
              <span className="mx-tweak-badge">{t('marketplace:themes.tweaks.tweakedBadge')}</span>
            )}
            {saving && (
              <span className="mx-tweak-saving">{t('marketplace:themes.tweaks.saving')}</span>
            )}
          </div>
          <p>{t('marketplace:themes.tweaks.subtitle')}</p>
        </div>

        <div className="mx-tweak-head__acts">
          {pinnedMode ? (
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
            <div
              className="mx-tweak-seg"
              role="radiogroup"
              aria-label={t('marketplace:themes.tweaks.editModeLabel')}
            >
              {(['light', 'dark'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={editMode === mode}
                  className="mx-tweak-seg__btn"
                  data-active={editMode === mode || undefined}
                  onClick={() => setSelectedMode(mode)}
                >
                  {t(`settings:appearance.colorMode.${mode}`)}
                </button>
              ))}
            </div>
          )}

          <Button
            size="sm"
            variant="ghost"
            disabled={!isTweaked || clearing || safeModeActive}
            loading={clearing}
            onClick={() => void handleClearTweaks()}
          >
            {t('marketplace:themes.tweaks.clearTweaks')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon icon={FileExportIcon} size={14} />}
            onClick={() => setSaveDialogOpen(true)}
          >
            {t('marketplace:themes.tweaks.saveAsTheme')}
          </Button>
        </div>
      </div>

      {safeModeActive && (
        <div className="mx-note" role="status">
          <Icon icon={InformationCircleIcon} size={15} />
          <span className="mx-note__text">{t('marketplace:themes.tweaks.safeModePaused')}</span>
        </div>
      )}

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

      <div className="mx-tweak-grid">
        <div className="mx-tweak-controls">
          <div
            className="mx-tweak-tabs"
            role="tablist"
            aria-label={t('marketplace:themes.tweaks.layersLabel')}
          >
            {LAYERS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={layer === item.id}
                className="mx-tweak-tab"
                data-active={layer === item.id || undefined}
                onClick={() => setLayer(item.id)}
              >
                <Icon icon={item.icon} size={14} />
                <span>{t(`marketplace:themes.tweaks.layers.${item.id}`)}</span>
              </button>
            ))}
          </div>

          <div className="mx-tweak-panel" role="tabpanel">
            {layer === 'colors' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-filter">
                  <Input
                    value={colorFilter}
                    placeholder={t('marketplace:themes.tweaks.colors.searchPlaceholder')}
                    onChange={(event) => setColorFilter(event.target.value)}
                  />
                </div>
                {COLOR_GROUPS.map((group) => {
                  const q = colorFilter.trim().toLowerCase()
                  const tokens = q
                    ? group.tokens.filter(
                        (tok) =>
                          tok.toLowerCase().includes(q) ||
                          formatTokenLabel(tok).toLowerCase().includes(q),
                      )
                    : group.tokens
                  if (tokens.length === 0) return null
                  return (
                    <div key={group.id} className="mx-tweak-subgroup">
                      <h4 className="mx-tweak-subgroup__title">
                        {t(`marketplace:themes.tweaks.colors.groups.${group.id}`)}
                      </h4>
                      <div className="mx-tweak-token-list">
                        {tokens.map((token) => (
                          <ColorTokenRow
                            key={`${chosen}-${editMode}-${token}`}
                            token={token}
                            mode={editMode}
                            value={effectiveModeColors[token] ?? ''}
                            tweaked={modeColorTweaks[token] !== undefined}
                            allowGradient={isThemeBackgroundToken(token)}
                            onChange={(val) => setColorToken(token, val)}
                            onReset={() => resetColorToken(token)}
                          />
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {layer === 'shape' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.shape.radius')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {SHAPE_RADIUS_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.shape.borders')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {SHAPE_BORDER_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.shape.blur')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {SHAPE_BLUR_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.shape.shadows')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {SHAPE_SHADOW_TOKENS.map((token) => (
                      <ShadowTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        value={String(readValueToken(token))}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val) => setValueToken(token, val, true)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {layer === 'type' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-hint">
                  <Icon icon={InformationCircleIcon} size={14} />
                  <span>{t('marketplace:themes.tweaks.type.baseSizeNote')}</span>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.type.families')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {(['ui', 'prose', 'heading', 'code'] as const).map((role) => {
                      const bundled = role === 'heading' ? THEME_FONTS.ui : THEME_FONTS[role]
                      const current =
                        draftTweak.fonts?.[role] ?? baseTheme?.fonts?.[role] ?? '__inherit__'
                      const tweaked = draftTweak.fonts?.[role] !== undefined
                      const options = [
                        {
                          value: '__inherit__',
                          label: t('marketplace:themes.tweaks.type.followTheme'),
                        },
                        ...bundled.map((face) => ({
                          value: face,
                          label: t(`marketplace:themes.tweaks.type.fontNames.${face}`, {
                            defaultValue: face,
                          }),
                        })),
                        ...customFontFamilies.map((family) => ({ value: family, label: family })),
                      ]
                      return (
                        <div key={role} className="mx-tweak-row">
                          <span className="mx-tweak-row__label">
                            {t(`marketplace:themes.tweaks.type.roles.${role}`)}
                          </span>
                          <div className="mx-tweak-row__ctrl">
                            <SettingSelect
                              label={t(`marketplace:themes.tweaks.type.roles.${role}`)}
                              value={current}
                              options={options}
                              onChange={(val) => {
                                commitTweak((next) => {
                                  if (val === '__inherit__') {
                                    if (next.fonts) delete next.fonts[role]
                                  } else {
                                    next.fonts ??= {}
                                    next.fonts[role] = val
                                  }
                                }, true)
                              }}
                            />
                            {tweaked && (
                              <ResetMiniButton
                                label={t('marketplace:themes.tweaks.resetControl')}
                                onClick={() =>
                                  commitTweak((next) => {
                                    if (next.fonts) delete next.fonts[role]
                                  }, true)
                                }
                              />
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.type.customFonts')}
                  </h4>
                  <div className="mx-tweak-inline-add">
                    <Input
                      value={customFontFamily}
                      maxLength={64}
                      placeholder={t('marketplace:themes.tweaks.type.familyPlaceholder')}
                      onChange={(event) => setCustomFontFamily(event.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<Icon icon={Upload01Icon} size={14} />}
                      onClick={() =>
                        void pickAsset('font').then((asset) => {
                          if (!asset) return
                          const rawName =
                            customFontFamily.trim() ||
                            assetShortName(asset)
                              .replace(/\.[^.]+$/, '')
                              .replace(/[^A-Za-z0-9 _-]+/g, ' ')
                              .trim() ||
                            'Custom Font'
                          const family = rawName.slice(0, 64)
                          commitTweak((next) => {
                            next.fonts ??= {}
                            next.fonts.faces ??= []
                            next.fonts.faces.push({ family, src: asset })
                          }, true)
                          setCustomFontFamily('')
                        })
                      }
                    >
                      {t('marketplace:themes.tweaks.type.addFontFile')}
                    </Button>
                  </div>
                  {(draftTweak.fonts?.faces ?? []).length > 0 && (
                    <div className="mx-tweak-asset-list">
                      {(draftTweak.fonts?.faces ?? []).map((face, idx) => (
                        <div
                          key={`${face.family}-${face.src}-${idx}`}
                          className="mx-tweak-asset-chip"
                        >
                          <span>
                            <b>{face.family}</b> - {assetShortName(face.src)}
                          </span>
                          <button
                            type="button"
                            className="mx-tweak-icon-btn"
                            aria-label={t('marketplace:themes.tweaks.remove')}
                            onClick={() =>
                              commitTweak((next) => {
                                if (!next.fonts?.faces) return
                                const removed = next.fonts.faces.splice(idx, 1)[0]
                                if (removed) {
                                  for (const r of ['ui', 'prose', 'code', 'heading'] as const) {
                                    if (next.fonts[r] === removed.family) delete next.fonts[r]
                                  }
                                }
                              }, true)
                            }
                          >
                            <Icon icon={Delete02Icon} size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.type.scale')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {TYPE_SCALE_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.type.rhythm')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {TYPE_RHYTHM_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {layer === 'density' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.density.spacing')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    {DENSITY_TOKENS.map((token) => (
                      <ValueTokenRow
                        key={`${chosen}-${editMode}-${token}`}
                        token={token}
                        spec={THEME_VALUE_TOKENS[token]!}
                        value={readValueToken(token)}
                        tweaked={isValueTokenTweaked(token)}
                        onChange={(val, imm) => setValueToken(token, val, imm)}
                        onReset={() => resetValueToken(token)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.density.motion')}
                  </h4>
                  <div className="mx-tweak-hint">
                    <Icon icon={InformationCircleIcon} size={14} />
                    <span>{t('marketplace:themes.tweaks.density.motionNote')}</span>
                  </div>
                  <div className="mx-tweak-token-list">
                    <ValueTokenRow
                      token="motion-scale"
                      spec={THEME_VALUE_TOKENS['motion-scale']!}
                      value={readValueToken('motion-scale')}
                      tweaked={isValueTokenTweaked('motion-scale')}
                      onChange={(val, imm) => setValueToken('motion-scale', val, imm)}
                      onReset={() => resetValueToken('motion-scale')}
                    />
                    <ValueTokenRow
                      token="motion-easing"
                      spec={THEME_VALUE_TOKENS['motion-easing']!}
                      value={readValueToken('motion-easing')}
                      tweaked={isValueTokenTweaked('motion-easing')}
                      onChange={(val, imm) => setValueToken('motion-easing', val, imm)}
                      onReset={() => resetValueToken('motion-easing')}
                    />
                    <div className="mx-tweak-row">
                      <span className="mx-tweak-row__label">
                        {t('marketplace:themes.tweaks.density.reduceMotion')}
                      </span>
                      <div className="mx-tweak-row__ctrl">
                        <Switch
                          checked={readValueToken('motion-none') === 'on'}
                          onCheckedChange={(checked) =>
                            setValueToken('motion-none', checked ? 'on' : 'off', true)
                          }
                        />
                        {isValueTokenTweaked('motion-none') && (
                          <ResetMiniButton
                            label={t('marketplace:themes.tweaks.resetControl')}
                            onClick={() => resetValueToken('motion-none')}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {layer === 'components' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-subtabs">
                  {COMPONENT_GROUPS.map((group) => (
                    <button
                      key={group.id}
                      type="button"
                      className="mx-tweak-pill-btn"
                      data-active={componentGroup === group.id || undefined}
                      onClick={() => setComponentGroup(group.id)}
                    >
                      {t(`marketplace:themes.tweaks.components.groups.${group.id}`)}
                    </button>
                  ))}
                </div>
                {(() => {
                  const activeGroup =
                    COMPONENT_GROUPS.find((g) => g.id === componentGroup) ?? COMPONENT_GROUPS[0]!
                  return (
                    <div className="mx-tweak-token-list">
                      {activeGroup.colorTokens.map((token) => (
                        <ColorTokenRow
                          key={`${chosen}-${editMode}-${token}`}
                          token={token}
                          mode={editMode}
                          value={effectiveModeColors[token] ?? ''}
                          tweaked={modeColorTweaks[token] !== undefined}
                          allowGradient={isThemeBackgroundToken(token)}
                          onChange={(val) => setColorToken(token, val)}
                          onReset={() => resetColorToken(token)}
                        />
                      ))}
                      {activeGroup.valueTokens.map((token) => {
                        const spec = THEME_VALUE_TOKENS[token]!
                        if (spec.kind === 'shadow') {
                          return (
                            <ShadowTokenRow
                              key={`${chosen}-${editMode}-${token}`}
                              token={token}
                              value={String(readValueToken(token))}
                              tweaked={isValueTokenTweaked(token)}
                              onChange={(val) => setValueToken(token, val, true)}
                              onReset={() => resetValueToken(token)}
                            />
                          )
                        }
                        return (
                          <ValueTokenRow
                            key={`${chosen}-${editMode}-${token}`}
                            token={token}
                            spec={spec}
                            value={readValueToken(token)}
                            tweaked={isValueTokenTweaked(token)}
                            onChange={(val, imm) => setValueToken(token, val, imm)}
                            onReset={() => resetValueToken(token)}
                          />
                        )
                      })}
                    </div>
                  )
                })()}
              </div>
            )}

            {layer === 'background' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.background.regionsTitle')}
                  </h4>
                  <div className="mx-tweak-subtabs">
                    {THEME_BACKGROUND_REGIONS.map((region) => {
                      const hasBg = Boolean(effectiveModeBackgrounds?.[region])
                      return (
                        <button
                          key={region}
                          type="button"
                          className="mx-tweak-pill-btn"
                          data-active={bgRegion === region || undefined}
                          onClick={() => setBgRegion(region)}
                        >
                          <span>{t(`marketplace:themes.tweaks.background.regions.${region}`)}</span>
                          {hasBg && <span className="mx-tweak-dot" aria-hidden />}
                        </button>
                      )
                    })}
                  </div>

                  <div className="mx-tweak-bg-card">
                    <div className="mx-tweak-row">
                      <div className="mx-tweak-row__stack">
                        <span className="mx-tweak-row__label">
                          {t('marketplace:themes.tweaks.background.mediaLabel')}
                        </span>
                        <span className="mx-tweak-row__sub">
                          {activeBgSpec
                            ? assetShortName(activeBgSpec.src)
                            : t('marketplace:themes.tweaks.background.none')}
                        </span>
                      </div>
                      <div className="mx-tweak-row__ctrl">
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<Icon icon={Upload01Icon} size={14} />}
                          onClick={() =>
                            void pickAsset('background').then((asset) => {
                              if (!asset) return
                              updateRegionBg(
                                {
                                  src: asset,
                                  fit: activeBgSpec?.fit ?? 'cover',
                                  position: activeBgSpec?.position ?? 'center',
                                  overlay:
                                    activeBgSpec?.overlay ??
                                    effectiveModeColors['bg-app'] ??
                                    BUILTIN_COLORS[editMode]['bg-app'],
                                  overlayOpacity: activeBgSpec?.overlayOpacity ?? 0.65,
                                },
                                true,
                              )
                            })
                          }
                        >
                          {t('marketplace:themes.tweaks.background.chooseMedia')}
                        </Button>
                        {activeBgSpec && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              commitTweak((next) => {
                                const variant = ensureVariant(next, editMode)
                                variant.backgrounds ??= {}
                                const hasBaseBg = Boolean(
                                  resolveThemeBackgrounds(baseTheme, editMode)?.[bgRegion],
                                )
                                if (hasBaseBg) {
                                  variant.backgrounds[bgRegion] = null
                                } else {
                                  delete variant.backgrounds[bgRegion]
                                }
                              }, true)
                            }
                          >
                            {t('marketplace:themes.tweaks.remove')}
                          </Button>
                        )}
                        {bgTweaked && (
                          <ResetMiniButton
                            label={t('marketplace:themes.tweaks.resetControl')}
                            onClick={() =>
                              commitTweak((next) => {
                                if (next[editMode]?.backgrounds) {
                                  delete next[editMode]!.backgrounds![bgRegion]
                                }
                                if (next.backgrounds) delete next.backgrounds[bgRegion]
                              }, true)
                            }
                          />
                        )}
                      </div>
                    </div>

                    {activeBgSpec && (
                      <>
                        <div className="mx-tweak-row">
                          <span className="mx-tweak-row__label">
                            {t('marketplace:themes.tweaks.background.fit')}
                          </span>
                          <SettingSelect
                            label={t('marketplace:themes.tweaks.background.fit')}
                            value={activeBgSpec.fit ?? 'cover'}
                            options={THEME_BACKGROUND_FITS.map((fit) => ({
                              value: fit,
                              label: t(`marketplace:themes.tweaks.background.fits.${fit}`),
                            }))}
                            onChange={(val) =>
                              updateRegionBg({ fit: val as ThemeBackgroundFit }, true)
                            }
                          />
                        </div>

                        <div className="mx-tweak-row">
                          <span className="mx-tweak-row__label">
                            {t('marketplace:themes.tweaks.background.position')}
                          </span>
                          <SettingSelect
                            label={t('marketplace:themes.tweaks.background.position')}
                            value={
                              POSITION_OPTIONS.includes(
                                (activeBgSpec.position ??
                                  'center') as (typeof POSITION_OPTIONS)[number],
                              )
                                ? (activeBgSpec.position ?? 'center')
                                : 'center'
                            }
                            options={POSITION_OPTIONS.map((pos) => ({ value: pos, label: pos }))}
                            onChange={(val) => updateRegionBg({ position: val }, true)}
                          />
                        </div>

                        <SliderRow
                          label={t('marketplace:themes.tweaks.background.mediaOpacity')}
                          min={0}
                          max={1}
                          step={0.02}
                          value={activeBgSpec.opacity ?? 1}
                          display={`${Math.round((activeBgSpec.opacity ?? 1) * 100)}%`}
                          onChange={(val) => updateRegionBg({ opacity: val })}
                        />

                        <SliderRow
                          label={t('marketplace:themes.tweaks.background.blur')}
                          min={0}
                          max={64}
                          step={1}
                          value={activeBgSpec.blur ?? 0}
                          display={`${Math.round(activeBgSpec.blur ?? 0)}px`}
                          onChange={(val) => updateRegionBg({ blur: val })}
                        />

                        <ColorTokenRow
                          token="overlay"
                          label={t('marketplace:themes.tweaks.background.overlayColor')}
                          showCode={false}
                          mode={editMode}
                          value={activeBgSpec.overlay ?? ''}
                          tweaked={Boolean(activeBgSpec.overlay)}
                          allowGradient={false}
                          onChange={(val) => updateRegionBg({ overlay: val })}
                          onReset={() => updateRegionBg({ overlay: null, overlayOpacity: 0 }, true)}
                        />

                        <SliderRow
                          label={t('marketplace:themes.tweaks.background.overlayOpacity')}
                          min={0}
                          max={1}
                          step={0.02}
                          value={activeBgSpec.overlay ? (activeBgSpec.overlayOpacity ?? 0.5) : 0}
                          display={`${Math.round((activeBgSpec.overlay ? (activeBgSpec.overlayOpacity ?? 0.5) : 0) * 100)}%`}
                          onChange={(val) =>
                            updateRegionBg({
                              overlay:
                                activeBgSpec.overlay ??
                                effectiveModeColors['bg-app'] ??
                                BUILTIN_COLORS[editMode]['bg-app'],
                              overlayOpacity: val,
                            })
                          }
                        />

                        {regionDarkenFixes.length > 0 && (
                          <div className="mx-tweak-inline-warn" role="status">
                            <span className="mx-tweak-inline-warn__text">
                              <Icon icon={Alert02Icon} size={14} />
                              <span>
                                {t('marketplace:themes.tweaks.background.contrastShortfall')}
                              </span>
                            </span>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => applyDarkenOverlay(bgRegion)}
                            >
                              {t('marketplace:themes.tweaks.darkenOverlay')}
                            </Button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.background.windowTitle')}
                  </h4>
                  <div className="mx-tweak-hint">
                    <Icon icon={InformationCircleIcon} size={14} />
                    <span>{t('marketplace:themes.tweaks.background.windowNote')}</span>
                  </div>
                  <div className="mx-tweak-token-list">
                    <div className="mx-tweak-row">
                      <span className="mx-tweak-row__label">
                        {t('marketplace:themes.tweaks.background.windowMaterial')}
                      </span>
                      <div className="mx-tweak-row__ctrl">
                        <SettingSelect
                          label={t('marketplace:themes.tweaks.background.windowMaterial')}
                          value={effectiveModeWindow?.material ?? 'none'}
                          options={THEME_WINDOW_MATERIALS.map((mat) => ({
                            value: mat,
                            label: t(`marketplace:themes.tweaks.background.materials.${mat}`),
                          }))}
                          onChange={(val) =>
                            commitTweak((next) => {
                              const variant = ensureVariant(next, editMode)
                              variant.window = {
                                ...(effectiveModeWindow ?? {}),
                                material: val as ThemeWindowMaterial,
                              }
                            }, true)
                          }
                        />
                        {draftTweak[editMode]?.window !== undefined && (
                          <ResetMiniButton
                            label={t('marketplace:themes.tweaks.resetControl')}
                            onClick={() =>
                              commitTweak((next) => {
                                if (next[editMode]) delete next[editMode]!.window
                              }, true)
                            }
                          />
                        )}
                      </div>
                    </div>

                    {effectiveModeWindow?.material && effectiveModeWindow.material !== 'none' && (
                      <SliderRow
                        label={t('marketplace:themes.tweaks.background.windowOpacity')}
                        min={0.2}
                        max={1}
                        step={0.02}
                        value={effectiveModeWindow.opacity ?? 0.78}
                        display={`${Math.round((effectiveModeWindow.opacity ?? 0.78) * 100)}%`}
                        onChange={(val) =>
                          commitTweak((next) => {
                            const variant = ensureVariant(next, editMode)
                            variant.window = {
                              ...(effectiveModeWindow ?? {}),
                              opacity: val,
                            }
                          })
                        }
                      />
                    )}
                  </div>
                </div>
              </div>
            )}

            {layer === 'icons' && (
              <div className="mx-tweak-section">
                <IconOverrideGroup
                  title={t('marketplace:themes.tweaks.icons.files')}
                  themeId={chosen}
                  revision={revision}
                  entries={effectiveIcons?.files ?? {}}
                  tweakedKeys={new Set(Object.keys(draftTweak[editMode]?.icons?.files ?? {}))}
                  quickKeys={COMMON_FILE_ICON_KEYS}
                  customKey={customFileKey}
                  customPlaceholder={t('marketplace:themes.tweaks.icons.fileKeyPlaceholder')}
                  onCustomKeyChange={setCustomFileKey}
                  onPick={(key) =>
                    void pickAsset('icon').then((asset) => {
                      if (!asset) return
                      commitTweak((next) => {
                        const variant = ensureVariant(next, editMode)
                        variant.icons ??= {}
                        variant.icons.files ??= {}
                        variant.icons.files[key] = asset
                      }, true)
                    })
                  }
                  onClear={(key) =>
                    commitTweak((next) => {
                      const variant = ensureVariant(next, editMode)
                      variant.icons ??= {}
                      variant.icons.files ??= {}
                      const hasBase = Boolean(resolveThemeIcons(baseTheme, editMode)?.files?.[key])
                      if (hasBase) variant.icons.files[key] = null
                      else delete variant.icons.files[key]
                    }, true)
                  }
                />

                <IconOverrideGroup
                  title={t('marketplace:themes.tweaks.icons.folders')}
                  themeId={chosen}
                  revision={revision}
                  entries={effectiveIcons?.folders ?? {}}
                  tweakedKeys={new Set(Object.keys(draftTweak[editMode]?.icons?.folders ?? {}))}
                  quickKeys={COMMON_FOLDER_ICON_KEYS}
                  customKey={customFolderKey}
                  customPlaceholder={t('marketplace:themes.tweaks.icons.folderKeyPlaceholder')}
                  onCustomKeyChange={setCustomFolderKey}
                  onPick={(key) =>
                    void pickAsset('icon').then((asset) => {
                      if (!asset) return
                      commitTweak((next) => {
                        const variant = ensureVariant(next, editMode)
                        variant.icons ??= {}
                        variant.icons.folders ??= {}
                        variant.icons.folders[key] = asset
                      }, true)
                    })
                  }
                  onClear={(key) =>
                    commitTweak((next) => {
                      const variant = ensureVariant(next, editMode)
                      variant.icons ??= {}
                      variant.icons.folders ??= {}
                      const hasBase = Boolean(
                        resolveThemeIcons(baseTheme, editMode)?.folders?.[key],
                      )
                      if (hasBase) variant.icons.folders[key] = null
                      else delete variant.icons.folders[key]
                    }, true)
                  }
                />

                <IconOverrideGroup
                  title={t('marketplace:themes.tweaks.icons.ui')}
                  themeId={chosen}
                  revision={revision}
                  entries={effectiveIcons?.ui ?? {}}
                  tweakedKeys={new Set(Object.keys(draftTweak[editMode]?.icons?.ui ?? {}))}
                  quickKeys={COMMON_UI_ICON_KEYS}
                  customKey={customUiIconKey}
                  customPlaceholder={t('marketplace:themes.tweaks.icons.uiKeyPlaceholder')}
                  onCustomKeyChange={setCustomUiIconKey}
                  onPick={(key) =>
                    void pickAsset('icon').then((asset) => {
                      if (!asset) return
                      commitTweak((next) => {
                        const variant = ensureVariant(next, editMode)
                        variant.icons ??= {}
                        variant.icons.ui ??= {}
                        variant.icons.ui[key] = asset
                      }, true)
                    })
                  }
                  onClear={(key) =>
                    commitTweak((next) => {
                      const variant = ensureVariant(next, editMode)
                      variant.icons ??= {}
                      variant.icons.ui ??= {}
                      const hasBase = Boolean(resolveThemeIcons(baseTheme, editMode)?.ui?.[key])
                      if (hasBase) variant.icons.ui[key] = null
                      else delete variant.icons.ui[key]
                    }, true)
                  }
                />

                {!isWeb && (
                  <div className="mx-tweak-subgroup">
                    <h4 className="mx-tweak-subgroup__title">
                      {t('marketplace:themes.tweaks.icons.desktopTitle')}
                    </h4>
                    <div className="mx-tweak-token-list">
                      {(['app', 'tray'] as const).map((slot) => {
                        const asset = effectiveIcons?.[slot]
                        const mixKey = slot === 'app' ? 'appIcon' : 'trayIcon'
                        return (
                          <div key={slot} className="mx-tweak-row">
                            <div className="mx-tweak-row__stack">
                              <span className="mx-tweak-row__label">
                                {t(`marketplace:themes.tweaks.icons.${slot}`)}
                              </span>
                              <span className="mx-tweak-row__sub">
                                {asset
                                  ? assetShortName(asset)
                                  : t('marketplace:themes.tweaks.icons.defaultIcon')}
                              </span>
                            </div>
                            <div className="mx-tweak-row__ctrl">
                              <Switch
                                checked={mix[mixKey]}
                                onCheckedChange={(checked) => updateMixIconOptIn(mixKey, checked)}
                              />
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() =>
                                  void pickAsset('icon').then((picked) => {
                                    if (!picked) return
                                    commitTweak((next) => {
                                      const variant = ensureVariant(next, editMode)
                                      variant.icons ??= {}
                                      variant.icons[slot] = picked
                                    }, true)
                                  })
                                }
                              >
                                {t('marketplace:themes.tweaks.chooseFile')}
                              </Button>
                              {asset && (
                                <ResetMiniButton
                                  label={t('marketplace:themes.tweaks.remove')}
                                  onClick={() =>
                                    commitTweak((next) => {
                                      const variant = ensureVariant(next, editMode)
                                      variant.icons ??= {}
                                      const hasBase = Boolean(
                                        resolveThemeIcons(baseTheme, editMode)?.[slot],
                                      )
                                      if (hasBase) variant.icons[slot] = null
                                      else delete variant.icons[slot]
                                    }, true)
                                  }
                                />
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {layer === 'sounds' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-hint">
                  <Icon icon={InformationCircleIcon} size={14} />
                  <span>{t('marketplace:themes.tweaks.sounds.note')}</span>
                </div>
                <div className="mx-tweak-token-list">
                  {NOTIFICATION_SOUND_SCENARIOS.map((scenario: NotificationSoundScenario) => {
                    const activeSound = effectiveSounds[scenario]
                    const tweaked = draftTweak.sounds?.[scenario] !== undefined
                    return (
                      <div key={scenario} className="mx-tweak-row">
                        <div className="mx-tweak-row__stack">
                          <span className="mx-tweak-row__label">
                            {t(`marketplace:themes.tweaks.sounds.scenarios.${scenario}`)}
                          </span>
                          <span className="mx-tweak-row__sub">
                            {activeSound
                              ? assetShortName(activeSound)
                              : t('marketplace:themes.tweaks.sounds.defaultSound')}
                          </span>
                        </div>
                        <div className="mx-tweak-row__ctrl">
                          {activeSound && (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<Icon icon={PlayIcon} size={13} />}
                              aria-label={t('marketplace:themes.tweaks.sounds.preview')}
                              onClick={() => void playSoundAsset(activeSound)}
                            />
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<Icon icon={Upload01Icon} size={14} />}
                            onClick={() =>
                              void pickAsset('sound').then((asset) => {
                                if (!asset) return
                                commitTweak((next) => {
                                  next.sounds ??= {}
                                  next.sounds[scenario] = asset
                                }, true)
                              })
                            }
                          >
                            {t('marketplace:themes.tweaks.sounds.chooseAudio')}
                          </Button>
                          {activeSound && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                commitTweak((next) => {
                                  next.sounds ??= {}
                                  if (baseTheme?.sounds?.[scenario]) next.sounds[scenario] = null
                                  else delete next.sounds[scenario]
                                }, true)
                              }
                            >
                              {t('marketplace:themes.tweaks.remove')}
                            </Button>
                          )}
                          {tweaked && (
                            <ResetMiniButton
                              label={t('marketplace:themes.tweaks.resetControl')}
                              onClick={() =>
                                commitTweak((next) => {
                                  if (next.sounds) delete next.sounds[scenario]
                                }, true)
                              }
                            />
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {layer === 'code' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.code.syntaxTitle')}
                  </h4>
                  <div className="mx-tweak-hint">
                    <Icon icon={InformationCircleIcon} size={14} />
                    <span>{t('marketplace:themes.tweaks.code.contrastLiftNote')}</span>
                  </div>
                  <div className="mx-tweak-token-list">
                    <div className="mx-tweak-row">
                      <span className="mx-tweak-row__label">
                        {t('marketplace:themes.tweaks.code.shikiPreset')}
                      </span>
                      <div className="mx-tweak-row__ctrl">
                        <SettingSelect
                          label={t('marketplace:themes.tweaks.code.shikiPreset')}
                          value={
                            effectiveCode && !effectiveCode.startsWith('assets/')
                              ? effectiveCode
                              : '__default__'
                          }
                          options={shikiOptions}
                          onChange={(val) =>
                            commitTweak((next) => {
                              const variant = ensureVariant(next, editMode)
                              if (val === '__default__') {
                                const hasBase = Boolean(
                                  baseTheme ? themeVariant(baseTheme, editMode)?.code : undefined,
                                )
                                if (hasBase) variant.code = null
                                else delete variant.code
                              } else {
                                variant.code = val
                              }
                            }, true)
                          }
                        />
                        {draftTweak[editMode]?.code !== undefined && (
                          <ResetMiniButton
                            label={t('marketplace:themes.tweaks.resetControl')}
                            onClick={() =>
                              commitTweak((next) => {
                                if (next[editMode]) delete next[editMode]!.code
                              }, true)
                            }
                          />
                        )}
                      </div>
                    </div>

                    <div className="mx-tweak-row">
                      <div className="mx-tweak-row__stack">
                        <span className="mx-tweak-row__label">
                          {t('marketplace:themes.tweaks.code.textmateLabel')}
                        </span>
                        <span className="mx-tweak-row__sub">
                          {effectiveCode?.startsWith('assets/')
                            ? assetShortName(effectiveCode)
                            : t('marketplace:themes.tweaks.code.noTextmate')}
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Icon icon={Upload01Icon} size={14} />}
                        onClick={() =>
                          void pickAsset('code').then((asset) => {
                            if (!asset) return
                            commitTweak((next) => {
                              const variant = ensureVariant(next, editMode)
                              variant.code = asset
                            }, true)
                          })
                        }
                      >
                        {t('marketplace:themes.tweaks.code.importJson')}
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <h4 className="mx-tweak-subgroup__title">
                    {t('marketplace:themes.tweaks.code.terminalTitle')}
                  </h4>
                  <div className="mx-tweak-token-list">
                    <div className="mx-tweak-row">
                      <span className="mx-tweak-row__label">
                        {t('marketplace:themes.tweaks.code.cursorStyle')}
                      </span>
                      <div className="mx-tweak-row__ctrl">
                        <div
                          className="mx-tweak-seg"
                          role="radiogroup"
                          aria-label={t('marketplace:themes.tweaks.code.cursorStyle')}
                        >
                          {(['bar', 'block', 'underline'] as const).map((style) => (
                            <button
                              key={style}
                              type="button"
                              role="radio"
                              aria-checked={readValueToken('terminal-cursor-style') === style}
                              className="mx-tweak-seg__btn"
                              data-active={
                                readValueToken('terminal-cursor-style') === style || undefined
                              }
                              onClick={() => setValueToken('terminal-cursor-style', style, true)}
                            >
                              {t(`marketplace:themes.tweaks.code.cursors.${style}`)}
                            </button>
                          ))}
                        </div>
                        {isValueTokenTweaked('terminal-cursor-style') && (
                          <ResetMiniButton
                            label={t('marketplace:themes.tweaks.resetControl')}
                            onClick={() => resetValueToken('terminal-cursor-style')}
                          />
                        )}
                      </div>
                    </div>

                    <ColorTokenRow
                      token="terminal-cursor"
                      mode={editMode}
                      value={effectiveModeColors['terminal-cursor'] ?? ''}
                      tweaked={modeColorTweaks['terminal-cursor'] !== undefined}
                      allowGradient={false}
                      onChange={(val) => setColorToken('terminal-cursor', val)}
                      onReset={() => resetColorToken('terminal-cursor')}
                    />
                  </div>
                </div>
              </div>
            )}

            {layer === 'css' && (
              <div className="mx-tweak-section">
                <div className="mx-tweak-hint">
                  <Icon icon={InformationCircleIcon} size={14} />
                  <span>
                    {baseInstalled?.hasCss
                      ? t('marketplace:themes.tweaks.css.additiveNote')
                      : t('marketplace:themes.tweaks.css.note')}
                  </span>
                </div>

                <div className="mx-tweak-css-box">
                  <Textarea
                    className="mx-tweak-css-editor"
                    rows={10}
                    spellCheck={false}
                    placeholder={t('marketplace:themes.tweaks.css.placeholder')}
                    value={cssLoaded ? draftCss : ''}
                    aria-invalid={!cssValidation.ok || undefined}
                    onChange={(event) => commitCss(event.target.value)}
                  />
                  <div className="mx-tweak-css-status">
                    {cssValidation.ok ? (
                      <span className="mx-tweak-css-ok">
                        <Icon icon={Tick02Icon} size={14} />
                        <span>
                          {draftCss.trim().length > 0
                            ? t('marketplace:themes.tweaks.css.valid')
                            : t('marketplace:themes.tweaks.css.empty')}
                        </span>
                      </span>
                    ) : (
                      <span className="mx-tweak-css-err" role="alert">
                        <Icon icon={Alert02Icon} size={14} />
                        <span>{reason(cssValidation.error)}</span>
                      </span>
                    )}
                    <div className="mx-tweak-css-acts">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!cssValidation.ok}
                        onClick={() => commitCss(draftCss, true)}
                      >
                        {t('marketplace:themes.tweaks.css.apply')}
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="mx-tweak-subgroup">
                  <div className="mx-tweak-subgroup__head">
                    <h4 className="mx-tweak-subgroup__title">
                      {t('marketplace:themes.tweaks.css.assetsTitle')}
                    </h4>
                    <div className="mx-tweak-row__ctrl">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Icon icon={Upload01Icon} size={13} />}
                        onClick={() => void pickAsset('cssImage')}
                      >
                        {t('marketplace:themes.tweaks.css.addImage')}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Icon icon={Upload01Icon} size={13} />}
                        onClick={() => void pickAsset('font')}
                      >
                        {t('marketplace:themes.tweaks.css.addFont')}
                      </Button>
                    </div>
                  </div>
                  {allAssetsList.length === 0 ? (
                    <p className="mx-tweak-empty">{t('marketplace:themes.tweaks.css.noAssets')}</p>
                  ) : (
                    <div className="mx-tweak-asset-list">
                      {allAssetsList.map((asset) => {
                        const isTweakAsset =
                          isThemeTweakAssetPath(asset) && tweakAssetsList.includes(asset)
                        return (
                          <div key={asset} className="mx-tweak-asset-chip">
                            <code className="mx-tweak-asset-chip__path">{asset}</code>
                            <button
                              type="button"
                              className="mx-tweak-icon-btn"
                              title={t('marketplace:themes.tweaks.css.copyUrl')}
                              aria-label={t('marketplace:themes.tweaks.css.copyUrl')}
                              onClick={() => {
                                void navigator.clipboard
                                  ?.writeText(`url("${asset}")`)
                                  .then(() =>
                                    toast(t('marketplace:themes.tweaks.css.copiedUrl', { asset })),
                                  )
                              }}
                            >
                              <Icon icon={Copy01Icon} size={13} />
                            </button>
                            {isTweakAsset && (
                              <button
                                type="button"
                                className="mx-tweak-icon-btn"
                                title={t('marketplace:themes.tweaks.remove')}
                                aria-label={t('marketplace:themes.tweaks.remove')}
                                onClick={() =>
                                  void window.kettu.themes
                                    .removeTweakAsset(chosen, asset)
                                    .then((nextState) => receiveThemes(nextState))
                                    .catch((err: unknown) => setSaveError(errorMessage(err)))
                                }
                              >
                                <Icon icon={Delete02Icon} size={13} />
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        <ThemeTweakPreview
          themeId={chosen}
          effectiveTheme={effectiveTheme}
          editMode={editMode}
          revision={revision}
          contrastIssues={modeContrastIssues}
          otherMode={otherMode}
          otherModeIssueCount={otherModeContrastCount}
          darkenFixes={darkenFixes}
          onDarkenOverlay={() => applyDarkenOverlay()}
        />
      </div>

      <SaveThemeDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        themeId={chosen}
        baseTheme={baseTheme}
        onBeforeExport={flushSave}
      />
    </section>
  )
}

function ResetMiniButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="mx-tweak-icon-btn"
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <Icon icon={RefreshIcon} size={13} />
    </button>
  )
}

function ColorTokenRow({
  token,
  label,
  showCode = true,
  mode,
  value,
  tweaked,
  allowGradient,
  onChange,
  onReset,
}: {
  token: string
  label?: string
  showCode?: boolean
  mode: ThemeMode
  value: string
  tweaked: boolean
  allowGradient: boolean
  onChange: (value: string) => void
  onReset: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [editingText, setEditingText] = useState<string | null>(null)
  const text = editingText ?? value

  const trimmed = text.trim()
  const isValid =
    trimmed === '' ||
    parseColor(trimmed) !== null ||
    (allowGradient && parseGradient(trimmed) !== null)
  const swatchHex = colorToPickerHex(value || BUILTIN_COLORS[mode]['border-strong'], mode)

  return (
    <div className="mx-tweak-row" data-tweaked={tweaked || undefined}>
      <div className="mx-tweak-row__stack">
        <span className="mx-tweak-row__label">{label ?? formatTokenLabel(token)}</span>
        {showCode && <code className="mx-tweak-row__code">--{token}</code>}
      </div>
      <div className="mx-tweak-row__ctrl">
        <label className="mx-tweak-swatch" title={label ?? token}>
          <input
            type="color"
            value={swatchHex}
            aria-label={label ?? token}
            onChange={(event) => {
              setEditingText(null)
              onChange(event.target.value)
            }}
          />
        </label>
        <Input
          className="mx-tweak-color-input"
          value={text}
          aria-invalid={!isValid || undefined}
          placeholder={allowGradient ? '#hex or gradient' : '#hex'}
          onFocus={() => setEditingText(value)}
          onBlur={() => setEditingText(null)}
          onChange={(event) => {
            const next = event.target.value
            setEditingText(next)
            const clean = next.trim()
            if (parseColor(clean) !== null || (allowGradient && parseGradient(clean) !== null)) {
              onChange(clean)
            }
          }}
        />
        {tweaked && <ResetMiniButton label={t('themes.tweaks.resetControl')} onClick={onReset} />}
      </div>
    </div>
  )
}

function SliderRow({
  label,
  code,
  min,
  max,
  step,
  value,
  display,
  tweaked = false,
  onChange,
  onReset,
}: {
  label: string
  code?: string
  min: number
  max: number
  step: number
  value: number
  display: string
  tweaked?: boolean
  onChange: (value: number) => void
  onReset?: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-tweak-row" data-tweaked={tweaked || undefined}>
      <div className="mx-tweak-row__stack">
        <span className="mx-tweak-row__label">{label}</span>
        {code && <code className="mx-tweak-row__code">--{code}</code>}
      </div>
      <div className="mx-tweak-row__ctrl mx-tweak-slider-wrap">
        <input
          type="range"
          className="mx-tweak-slider"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span className="mx-tweak-readout">{display}</span>
        {tweaked && onReset && (
          <ResetMiniButton label={t('themes.tweaks.resetControl')} onClick={onReset} />
        )}
      </div>
    </div>
  )
}

function ValueTokenRow({
  token,
  spec,
  value,
  tweaked,
  onChange,
  onReset,
}: {
  token: string
  spec: ThemeTokenSpec
  value: number | string
  tweaked: boolean
  onChange: (value: number | string, immediate: boolean) => void
  onReset: () => void
}) {
  const { t } = useTranslation('marketplace')
  if (spec.kind === 'enum') {
    return (
      <div className="mx-tweak-row" data-tweaked={tweaked || undefined}>
        <div className="mx-tweak-row__stack">
          <span className="mx-tweak-row__label">{formatTokenLabel(token)}</span>
          <code className="mx-tweak-row__code">--{token}</code>
        </div>
        <div className="mx-tweak-row__ctrl">
          <SettingSelect
            label={formatTokenLabel(token)}
            value={String(value)}
            options={spec.values.map((v) => ({ value: v, label: v }))}
            onChange={(next) => onChange(next, true)}
          />
          {tweaked && <ResetMiniButton label={t('themes.tweaks.resetControl')} onClick={onReset} />}
        </div>
      </div>
    )
  }

  if (spec.kind === 'length' || spec.kind === 'number') {
    const num = typeof value === 'number' ? value : spec.default
    const display =
      spec.kind === 'length' ? `${Number(num.toFixed(1))}px` : Number(num.toFixed(3)).toString()
    return (
      <SliderRow
        label={formatTokenLabel(token)}
        code={token}
        min={spec.min}
        max={spec.max}
        step={stepForToken(token, spec)}
        value={num}
        display={display}
        tweaked={tweaked}
        onChange={(next) => onChange(next, false)}
        onReset={onReset}
      />
    )
  }

  return null
}

function ShadowTokenRow({
  token,
  value,
  tweaked,
  onChange,
  onReset,
}: {
  token: string
  value: string
  tweaked: boolean
  onChange: (value: string) => void
  onReset: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [editingText, setEditingText] = useState<string | null>(null)
  const text = editingText ?? value

  const parsed = parseThemeShadow(text)
  const isValid = parsed !== null

  return (
    <div className="mx-tweak-shadow-row" data-tweaked={tweaked || undefined}>
      <div className="mx-tweak-row">
        <div className="mx-tweak-row__stack">
          <span className="mx-tweak-row__label">{formatTokenLabel(token)}</span>
          <code className="mx-tweak-row__code">--{token}</code>
        </div>
        <div className="mx-tweak-row__ctrl">
          {SHADOW_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="mx-tweak-preset-btn"
              data-active={value === preset.value || undefined}
              onClick={() => {
                setEditingText(null)
                onChange(preset.value)
              }}
            >
              {t(`themes.tweaks.shape.shadowPresets.${preset.id}`)}
            </button>
          ))}
          {tweaked && <ResetMiniButton label={t('themes.tweaks.resetControl')} onClick={onReset} />}
        </div>
      </div>
      <Input
        className="mx-tweak-shadow-input"
        value={text}
        aria-invalid={!isValid || undefined}
        onFocus={() => setEditingText(value)}
        onBlur={() => {
          if (parsed && editingText !== null) onChange(parsed)
          setEditingText(null)
        }}
        onChange={(event) => setEditingText(event.target.value)}
      />
    </div>
  )
}

function IconThumb({
  themeId,
  asset,
  revision,
}: {
  themeId: string
  asset: string
  revision: number
}) {
  const url = useThemeAssetUrl(themeId, asset, revision)
  if (!url) return null
  return <img src={url} alt="" className="mx-tweak-icon-thumb" />
}

function IconOverrideGroup({
  title,
  themeId,
  revision,
  entries,
  tweakedKeys,
  quickKeys,
  customKey,
  customPlaceholder,
  onCustomKeyChange,
  onPick,
  onClear,
}: {
  title: string
  themeId: string
  revision: number
  entries: Record<string, string>
  tweakedKeys: ReadonlySet<string>
  quickKeys: readonly string[]
  customKey: string
  customPlaceholder: string
  onCustomKeyChange: (val: string) => void
  onPick: (key: string) => void
  onClear: (key: string) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const allKeys = [...new Set([...Object.keys(entries), ...quickKeys])]
  const cleanCustom = customKey.trim()
  const validCustom = /^[A-Za-z0-9._-]{1,64}$/.test(cleanCustom)

  return (
    <div className="mx-tweak-subgroup">
      <h4 className="mx-tweak-subgroup__title">{title}</h4>
      <div className="mx-tweak-inline-add">
        <Input
          value={customKey}
          maxLength={64}
          placeholder={customPlaceholder}
          onChange={(event) => onCustomKeyChange(event.target.value)}
        />
        <Button
          size="sm"
          variant="secondary"
          disabled={!validCustom}
          icon={<Icon icon={Upload01Icon} size={14} />}
          onClick={() => {
            if (!validCustom) return
            onPick(cleanCustom)
            onCustomKeyChange('')
          }}
        >
          {t('marketplace:themes.tweaks.chooseFile')}
        </Button>
      </div>
      <div className="mx-tweak-token-list">
        {allKeys.map((key) => {
          const asset = entries[key]
          return (
            <div
              key={key}
              className="mx-tweak-row"
              data-tweaked={tweakedKeys.has(key) || undefined}
            >
              <div className="mx-tweak-row__ctrl">
                {asset && <IconThumb themeId={themeId} asset={asset} revision={revision} />}
                <div className="mx-tweak-row__stack">
                  <code className="mx-tweak-row__label">{key}</code>
                  <span className="mx-tweak-row__sub">
                    {asset
                      ? assetShortName(asset)
                      : t('marketplace:themes.tweaks.icons.defaultIcon')}
                  </span>
                </div>
              </div>
              <div className="mx-tweak-row__ctrl">
                <Button size="sm" variant="secondary" onClick={() => onPick(key)}>
                  {t('marketplace:themes.tweaks.chooseFile')}
                </Button>
                {asset && (
                  <Button size="sm" variant="ghost" onClick={() => onClear(key)}>
                    {t('marketplace:themes.tweaks.remove')}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
