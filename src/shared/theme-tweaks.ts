// Per-theme user tweak schema, validation, merging, overlay contrast fix, and format 2 export.

import {
  findNodeAtLocation,
  parse as parseJsonc,
  parseTree,
  type JSONPath,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser'
import { NOTIFICATION_SOUND_SCENARIOS, type NotificationSoundScenario } from './notification-sounds'
import { componentAssets } from './theme-components/files'
import { collectThemeCssAssetRefs, validateThemeCss } from './theme-css'
import {
  classifyThemeAsset,
  inspectSvgAsset,
  validateThemePackage,
  type ThemePackageFile,
  type ThemePackageResult,
} from './theme-package'
// Not through theme-css.ts, whose CSS parser the window loads only for a theme with its own CSS.
import { lineAtOffset, normalizePackageAssetPath, type ThemeAssetKind } from './theme-paths'
import { isThemeTweakAssetPath, THEME_TWEAK_ASSET_PREFIX } from './theme-protocol'
import { THEME_VALUE_TOKENS, type ThemeTokenSpec } from './theme-tokens'
import {
  BUILTIN_THEME_ID,
  compositeColor,
  contrastIssues,
  contrastRatio,
  gradientFallbackColor,
  isThemeBackgroundToken,
  isThemeFont,
  isThemeToken,
  MIN_CONTRAST,
  parseColor,
  parseGradient,
  parseThemeFile,
  parseThemeShadow,
  plainText,
  resolveThemeBackgrounds,
  serializeThemeManifest,
  THEME_BACKGROUND_FITS,
  THEME_BACKGROUND_REGIONS,
  THEME_FONTS,
  THEME_FORMAT,
  THEME_MAX_BYTES,
  THEME_MODES,
  THEME_OPTION_ID,
  THEME_OPTION_VALUE,
  THEME_WINDOW_MATERIALS,
  themeField,
  themeOptionRangeBounds,
  themePinnedMode,
  themeSlug,
  toHex,
  type Theme,
  type ThemeAssetRef,
  type ThemeBackground,
  type ThemeBackgroundFit,
  type ThemeBackgroundRegion,
  type ThemeBackgrounds,
  type ThemeColors,
  type ThemeFileError,
  type ThemeFontFace,
  type ThemeFontRole,
  type ThemeFonts,
  type ThemeIcons,
  type ThemeMode,
  type ThemeOptionPatch,
  type ThemeOptionValues,
  type ThemeSounds,
  type ThemesState,
  type ThemeValueTokens,
  type ThemeVariant,
  type ThemeWindowMaterial,
  type ThemeWindowStyle,
} from './themes'

export const THEME_TWEAK_VERSION = 1

export const INLINE_CODE_COLOR_TOKENS = ['code-inline', 'bg-code-inline'] as const
export type InlineCodeColorToken = (typeof INLINE_CODE_COLOR_TOKENS)[number]
const INLINE_CODE_COLOR_TOKEN_SET: ReadonlySet<string> = new Set(INLINE_CODE_COLOR_TOKENS)

export type InlineCodePresetId = 'neutral' | 'blue' | 'mint' | 'violet' | 'fox'

export interface InlineCodeColors {
  fg: string
  bg: string
}

export interface InlineCodePreset {
  id: InlineCodePresetId
  light: InlineCodeColors
  dark: InlineCodeColors
}

/**
 * Built-in high-contrast inline code color presets (WCAG AA >= 4.5:1 in both light and dark modes).
 */
export const INLINE_CODE_PRESETS: readonly InlineCodePreset[] = [
  {
    id: 'neutral',
    light: { fg: '#3f3f46', bg: 'rgb(0 0 0 / 6%)' },
    dark: { fg: '#d4d4d8', bg: 'rgb(255 255 255 / 10%)' },
  },
  {
    id: 'blue',
    light: { fg: '#1557b0', bg: 'rgb(21 87 176 / 10%)' },
    dark: { fg: '#8cb8ff', bg: 'rgb(140 184 255 / 14%)' },
  },
  {
    id: 'mint',
    light: { fg: '#116b5f', bg: 'rgb(17 107 95 / 10%)' },
    dark: { fg: '#6ee0cc', bg: 'rgb(110 224 204 / 14%)' },
  },
  {
    id: 'violet',
    light: { fg: '#623fb0', bg: 'rgb(98 63 176 / 10%)' },
    dark: { fg: '#c4a8ff', bg: 'rgb(196 168 255 / 14%)' },
  },
  {
    id: 'fox',
    light: { fg: '#a8431c', bg: 'rgb(242 88 27 / 10%)' },
    dark: { fg: '#f2a27c', bg: 'rgb(255 106 43 / 14%)' },
  },
]

function sameParsedColor(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const left = parseColor(a)
  const right = parseColor(b)
  if (!left || !right) return a.trim().toLowerCase() === b.trim().toLowerCase()
  const eps = 1 / 512
  return (
    Math.abs(left.r - right.r) <= eps &&
    Math.abs(left.g - right.g) <= eps &&
    Math.abs(left.b - right.b) <= eps &&
    Math.abs(left.a - right.a) <= 0.005
  )
}

/** Identifies whether `tweak` for `mode` follows the theme, matches a built-in preset, or uses custom colors. */
export function matchInlineCodePreset(
  tweak: ThemeTweak | null | undefined,
  mode: ThemeMode,
): 'theme' | InlineCodePresetId | 'custom' {
  const colors = tweak?.[mode]?.colors
  const fg = colors?.['code-inline']
  const bg = colors?.['bg-code-inline']
  if (fg === undefined && bg === undefined) return 'theme'
  for (const preset of INLINE_CODE_PRESETS) {
    const pair = preset[mode]
    if (sameParsedColor(fg, pair.fg) && sameParsedColor(bg, pair.bg)) {
      return preset.id
    }
  }
  return 'custom'
}

/** Updates or clears inline code color overrides for one mode inside a mutable `ThemeTweak` draft. */
export function setInlineCodeColors(
  tweak: ThemeTweak,
  mode: ThemeMode,
  colors: Partial<InlineCodeColors> | null,
): void {
  if (colors === null) {
    const variant = tweak[mode]
    if (!variant?.colors) return
    delete variant.colors['code-inline']
    delete variant.colors['bg-code-inline']
    if (Object.keys(variant.colors).length === 0) delete variant.colors
    return
  }
  const variant = tweak[mode] ?? (tweak[mode] = {})
  variant.colors ??= {}
  if (colors.fg !== undefined) {
    const trimmed = colors.fg.trim()
    if (trimmed === '') delete variant.colors['code-inline']
    else variant.colors['code-inline'] = trimmed
  }
  if (colors.bg !== undefined) {
    const trimmed = colors.bg.trim()
    if (trimmed === '') delete variant.colors['bg-code-inline']
    else variant.colors['bg-code-inline'] = trimmed
  }
  if (Object.keys(variant.colors).length === 0) delete variant.colors
}

/** Computes WCAG 2.x contrast ratio of inline code text over its pill background composited onto `surfaceBg`. */
export function inlineCodeContrastRatio(
  fg: string,
  bg: string,
  surfaceBg: string,
): { ratio: number; meetsAA: boolean } | null {
  const fgRgba = parseColor(fg)
  const bgRgba = parseColor(bg)
  const surfaceRgba = parseColor(surfaceBg) ?? gradientFallbackColor(surfaceBg)
  if (!fgRgba || !bgRgba || !surfaceRgba) return null
  const opaqueSurface = { ...surfaceRgba, a: 1 }
  const effectiveBg = compositeColor(bgRgba, opaqueSurface)
  const ratio = contrastRatio(fgRgba, effectiveBg)
  return { ratio, meetsAA: ratio >= MIN_CONTRAST }
}

/** Converts a CSS color string to `#rrggbb` for native `<input type="color">`, compositing alpha over `under`. */
export function colorToPickerHex(value: string, under = '#ffffff'): string {
  const parsed = parseColor(value)
  if (!parsed) return '#000000'
  const underParsed = parseColor(under) ??
    gradientFallbackColor(under) ?? { r: 1, g: 1, b: 1, a: 1 }
  return toHex(parsed, { ...underParsed, a: 1 })
}

export type ThemeTweakAssetCategory = 'background' | 'font' | 'icon' | 'sound' | 'code' | 'cssImage'

export interface ThemeBackgroundPatch {
  /** Package-relative image or video path under `assets/` (base or tweak). Omit to inherit base. */
  src?: string
  fit?: ThemeBackgroundFit
  position?: string
  overlay?: string | null
  overlayOpacity?: number
  blur?: number
  opacity?: number
}

export type ThemeBackgroundsTweak = Partial<
  Record<ThemeBackgroundRegion, ThemeBackgroundPatch | null>
>

export interface ThemeIconsTweak {
  app?: string | null
  tray?: string | null
  ui?: Record<string, string | null>
  files?: Record<string, string | null>
  folders?: Record<string, string | null>
}

export type ThemeSoundsTweak = Partial<Record<NotificationSoundScenario, string | null>>

export interface ThemeVariantTweak {
  colors?: ThemeColors
  tokens?: ThemeValueTokens
  /** Shiki preset id, package/tweak `.json` asset path, or `null` to reset to built-in code theme. */
  code?: string | null
  backgrounds?: ThemeBackgroundsTweak
  window?: ThemeWindowStyle | null
  icons?: ThemeIconsTweak
}

export interface ThemeTweak {
  version: 1
  /** Selected values for declarative `theme.json` options, keyed by option id. */
  options?: ThemeOptionValues
  fonts?: ThemeFonts
  tokens?: ThemeValueTokens
  backgrounds?: ThemeBackgroundsTweak
  window?: ThemeWindowStyle | null
  icons?: ThemeIconsTweak
  sounds?: ThemeSoundsTweak
  light?: ThemeVariantTweak
  dark?: ThemeVariantTweak
}

export interface ThemeTweakRecord {
  tweak: ThemeTweak
  hasCss?: boolean
  /** Validated tweak asset paths under `assets/tweaks/`. */
  assets?: string[]
}

export interface ThemeTweakSaveInput {
  tweak: ThemeTweak
  /** Omit to keep existing tweak `theme.css`; pass `''` or `null` to remove tweak CSS. */
  cssText?: string | null
}

export type ThemeTweakSaveResult =
  { ok: true; state: ThemesState } | { ok: false; error: ThemeFileError }

export type ThemeTweakAssetResult =
  | { status: 'cancelled' }
  | { status: 'added'; asset: string; state: ThemesState }
  | { status: 'failed'; file: string; error: ThemeFileError | { code: 'unreadable' } }

export interface ThemePackageExportMetadata {
  name: string
  author?: string
  version?: string
  license?: string
  description?: string
}

export interface ThemePackageExportOptions {
  id: string
  format: 'folder' | 'zip'
  metadata: ThemePackageExportMetadata
}

export type ThemePackageExportResult =
  | { status: 'cancelled' }
  | {
      status: 'exported'
      path: string | null
      fileName: string
      fileCount: number
      /** Total byte size of the exported package or archive. */
      bytes?: number
      /** Present on Web exports so the completion dialog can offer immediate Marketplace publishing. */
      zipBase64?: string
    }
  | { status: 'failed'; error: ThemeFileError | { code: 'unreadable' } }

const MAX_NAME = 64
const MAX_COLOR = 100
const MAX_LICENSE = 64
const MAX_DESCRIPTION = 280
const MAX_FONT_FACES = 16
const MAX_ICON_MAP = 256
const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()
const CODE_THEME = /^[a-z0-9-]{1,64}$/
const FONT_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/
const ICON_KEY = /^[A-Za-z0-9._-]{1,64}$/
const PX_LENGTH = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))px$/i
const FONT_STYLES: ReadonlySet<string> = new Set(['normal', 'italic', 'oblique'])
const SOUND_SCENARIOS: ReadonlySet<string> = new Set(NOTIFICATION_SOUND_SCENARIOS)
const BACKGROUND_REGIONS: ReadonlySet<string> = new Set(THEME_BACKGROUND_REGIONS)
const BACKGROUND_FITS: ReadonlySet<string> = new Set(THEME_BACKGROUND_FITS)
const WINDOW_MATERIALS: ReadonlySet<string> = new Set(THEME_WINDOW_MATERIALS)
const BUNDLED_HEADING_FONTS: readonly string[] = THEME_FONTS.ui
const POSITION_KEYWORDS = new Set([
  'center',
  'top',
  'bottom',
  'left',
  'right',
  'top left',
  'top right',
  'bottom left',
  'bottom right',
  'left top',
  'right top',
  'left bottom',
  'right bottom',
])
const POSITION_PERCENT = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))%\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+))%$/

const MAX_TWEAK_OPTIONS = 32
const TOP_KEYS = new Set([
  'version',
  'options',
  'fonts',
  'tokens',
  'backgrounds',
  'window',
  'icons',
  'sounds',
  'light',
  'dark',
])
const VARIANT_KEYS = new Set(['colors', 'tokens', 'code', 'backgrounds', 'window', 'icons'])
const BG_KEYS = new Set(['src', 'fit', 'position', 'overlay', 'overlayOpacity', 'blur', 'opacity'])
const WINDOW_KEYS = new Set(['material', 'opacity'])
const ICON_KEYS = new Set(['app', 'tray', 'ui', 'files', 'folders'])
const FONT_FACE_KEYS = new Set(['family', 'src', 'weight', 'style'])
const IMAGE_KINDS: readonly ThemeAssetKind[] = ['image', 'svg']
const BG_ASSET_KINDS: readonly ThemeAssetKind[] = ['image', 'svg', 'video']
const FONT_KINDS: readonly ThemeAssetKind[] = ['font']
const AUDIO_KINDS: readonly ThemeAssetKind[] = ['audio']
const CODE_KINDS: readonly ThemeAssetKind[] = ['code']

export function allowedKindsForTweakAssetCategory(
  category: ThemeTweakAssetCategory,
): readonly ThemeAssetKind[] {
  switch (category) {
    case 'background':
      return BG_ASSET_KINDS
    case 'font':
      return FONT_KINDS
    case 'icon':
    case 'cssImage':
      return IMAGE_KINDS
    case 'sound':
      return AUDIO_KINDS
    case 'code':
      return CODE_KINDS
  }
}

export function extensionsForTweakAssetCategory(category: ThemeTweakAssetCategory): string[] {
  switch (category) {
    case 'background':
      return ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'mp4', 'webm']
    case 'font':
      return ['woff2', 'ttf', 'otf']
    case 'icon':
    case 'cssImage':
      return ['svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']
    case 'sound':
      return ['wav', 'mp3', 'ogg', 'm4a', 'flac']
    case 'code':
      return ['json']
  }
}

export function emptyThemeTweak(): ThemeTweak {
  return { version: THEME_TWEAK_VERSION }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function parseLengthPx(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '0') return 0
  const match = PX_LENGTH.exec(trimmed)
  if (!match) return null
  const num = Number(match[1])
  return Number.isFinite(num) ? num : null
}

function parseFontWeight(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return String(Math.round(clampRange(value, 1, 1000)))
  }
  if (typeof value !== 'string') return null
  const parts = value.trim().split(/\s+/)
  if (parts.length < 1 || parts.length > 2) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,4}$/.test(part)) return null
    nums.push(Math.round(clampRange(Number(part), 1, 1000)))
  }
  if (nums.length === 2 && nums[0]! > nums[1]!) return `${nums[1]} ${nums[0]}`
  return nums.join(' ')
}

function parsePosition(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ')
  if (POSITION_KEYWORDS.has(normalized)) return normalized
  const match = POSITION_PERCENT.exec(normalized)
  if (!match) return null
  const x = clampRange(Number(match[1]), 0, 100)
  const y = clampRange(Number(match[2]), 0, 100)
  return `${x}% ${y}%`
}

function jsonErrorLine(source: string): number {
  const errors: ParseError[] = []
  parseJsonc(source, errors, { disallowComments: true, allowTrailingComma: false })
  return errors.length > 0 ? lineAtOffset(source, errors[0]!.offset) : 1
}

function isFontRole(name: string): name is ThemeFontRole {
  return Object.hasOwn(THEME_FONTS, name)
}

function pruneIconsTweak(icons: ThemeIconsTweak | undefined): ThemeIconsTweak | undefined {
  if (!icons) return undefined
  const out: ThemeIconsTweak = {}
  if (icons.app !== undefined) out.app = icons.app
  if (icons.tray !== undefined) out.tray = icons.tray
  if (icons.ui && Object.keys(icons.ui).length > 0) out.ui = { ...icons.ui }
  if (icons.files && Object.keys(icons.files).length > 0) out.files = { ...icons.files }
  if (icons.folders && Object.keys(icons.folders).length > 0) out.folders = { ...icons.folders }
  return Object.keys(out).length > 0 ? out : undefined
}

function pruneBackgroundsTweak(
  backgrounds: ThemeBackgroundsTweak | undefined,
): ThemeBackgroundsTweak | undefined {
  if (!backgrounds) return undefined
  const out: ThemeBackgroundsTweak = {}
  for (const [region, value] of Object.entries(backgrounds)) {
    if (value === undefined) continue
    if (value === null) {
      out[region as ThemeBackgroundRegion] = null
      continue
    }
    const clean: ThemeBackgroundPatch = {}
    if (value.src !== undefined) clean.src = value.src
    if (value.fit !== undefined) clean.fit = value.fit
    if (value.position !== undefined) clean.position = value.position
    if (value.overlay !== undefined) clean.overlay = value.overlay
    if (value.overlayOpacity !== undefined) clean.overlayOpacity = value.overlayOpacity
    if (value.blur !== undefined) clean.blur = value.blur
    if (value.opacity !== undefined) clean.opacity = value.opacity
    if (Object.keys(clean).length > 0) {
      out[region as ThemeBackgroundRegion] = clean
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function pruneWindowTweak(
  window: ThemeWindowStyle | null | undefined,
): ThemeWindowStyle | null | undefined {
  if (window === undefined) return undefined
  if (window === null) return null
  const out: ThemeWindowStyle = {}
  if (window.material !== undefined) out.material = window.material
  if (window.opacity !== undefined) out.opacity = window.opacity
  return Object.keys(out).length > 0 ? out : undefined
}

function pruneVariantTweak(variant: ThemeVariantTweak | undefined): ThemeVariantTweak | undefined {
  if (!variant) return undefined
  const out: ThemeVariantTweak = {}
  if (variant.colors && Object.keys(variant.colors).length > 0) {
    out.colors = { ...variant.colors }
  }
  if (variant.tokens && Object.keys(variant.tokens).length > 0) {
    out.tokens = { ...variant.tokens }
  }
  if (variant.code !== undefined) out.code = variant.code
  const backgrounds = pruneBackgroundsTweak(variant.backgrounds)
  if (backgrounds) out.backgrounds = backgrounds
  const win = pruneWindowTweak(variant.window)
  if (win !== undefined) out.window = win
  const icons = pruneIconsTweak(variant.icons)
  if (icons) out.icons = icons
  return Object.keys(out).length > 0 ? out : undefined
}

/** Strips empty sub-objects so an untweaked theme compares as cleanly empty. */
export function pruneEmptyThemeTweak(tweak: ThemeTweak): ThemeTweak {
  const out: ThemeTweak = { version: THEME_TWEAK_VERSION }
  if (tweak.options) {
    const cleanOptions: ThemeOptionValues = {}
    for (const [key, val] of Object.entries(tweak.options)) {
      if (
        typeof val === 'string' ||
        typeof val === 'boolean' ||
        (typeof val === 'number' && Number.isFinite(val))
      ) {
        cleanOptions[key] = val
      }
    }
    if (Object.keys(cleanOptions).length > 0) out.options = cleanOptions
  }
  if (tweak.fonts) {
    const fonts: ThemeFonts = {}
    if (tweak.fonts.ui) fonts.ui = tweak.fonts.ui
    if (tweak.fonts.prose) fonts.prose = tweak.fonts.prose
    if (tweak.fonts.code) fonts.code = tweak.fonts.code
    if (tweak.fonts.heading) fonts.heading = tweak.fonts.heading
    if (tweak.fonts.faces && tweak.fonts.faces.length > 0) {
      fonts.faces = tweak.fonts.faces.map((face) => ({ ...face }))
    }
    if (Object.keys(fonts).length > 0) out.fonts = fonts
  }
  if (tweak.tokens && Object.keys(tweak.tokens).length > 0) {
    out.tokens = { ...tweak.tokens }
  }
  const backgrounds = pruneBackgroundsTweak(tweak.backgrounds)
  if (backgrounds) out.backgrounds = backgrounds
  const win = pruneWindowTweak(tweak.window)
  if (win !== undefined) out.window = win
  const icons = pruneIconsTweak(tweak.icons)
  if (icons) out.icons = icons
  if (tweak.sounds && Object.keys(tweak.sounds).length > 0) {
    out.sounds = { ...tweak.sounds }
  }
  const light = pruneVariantTweak(tweak.light)
  if (light) out.light = light
  const dark = pruneVariantTweak(tweak.dark)
  if (dark) out.dark = dark
  return out
}

export function isEmptyThemeTweak(tweak: ThemeTweak | null | undefined): boolean {
  if (!tweak) return true
  const pruned = pruneEmptyThemeTweak(tweak)
  return Object.keys(pruned).length <= 1
}

export interface ValidateThemeTweakOptions {
  file?: string
  valueTokens?: Readonly<Record<string, ThemeTokenSpec>>
  /** Base theme manifest when known, so base custom font families are recognized. */
  baseTheme?: Theme | null
  /** Full map of validated assets available to this tweak (base theme assets + tweak assets). */
  availableAssets?: ReadonlyMap<string, ThemeAssetKind>
  /**
   * Tweak-only asset map used when validating standalone sync payloads without the base theme.
   * Any `assets/tweaks/...` reference must exist here; other `assets/...` paths are type-checked.
   */
  tweakAssets?: ReadonlyMap<string, ThemeAssetKind>
  /** Optional custom CSS tweak text to validate alongside `tweak.json`. */
  cssText?: string | null
  /** Optional map of validated `<filter id="...">` ids per package-relative SVG asset path. */
  svgFilterIds?: ReadonlyMap<string, ReadonlySet<string>>
}

export type ThemeTweakValidationResult =
  | { ok: true; tweak: ThemeTweak; assetRefs: ThemeAssetRef[]; cssAssets: string[] }
  | { ok: false; error: ThemeFileError }

/**
 * Validates a per-theme tweak manifest (and optional tweak CSS) using the exact same rules,
 * token ranges, CSS checks, and asset requirements as format 2 theme packages.
 */
export function validateThemeTweak(
  source: string | ThemeTweak,
  options: ValidateThemeTweakOptions = {},
): ThemeTweakValidationResult {
  const file = options.file ?? 'tweak.json'
  const valueTokens = options.valueTokens ?? THEME_VALUE_TOKENS
  const text = typeof source === 'string' ? source : `${JSON.stringify(source, null, 2)}\n`

  if (UTF8_ENCODER.encode(text).byteLength > THEME_MAX_BYTES) {
    return { ok: false, error: { code: 'too-large', file, line: 1 } }
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: { code: 'not-json', file, line: jsonErrorLine(text) } }
  }
  if (!isRecord(raw)) return { ok: false, error: { code: 'not-json', file, line: 1 } }

  const tree: JsonNode | undefined = parseTree(text)
  const lineOf = (path?: JSONPath): number => {
    if (!tree || !path || path.length === 0) return 1
    const node = findNodeAtLocation(tree, path)
    return node ? lineAtOffset(text, node.offset) : 1
  }
  const fail = (
    error: ThemeFileError,
    path?: JSONPath,
    explicitLine?: number,
  ): ThemeTweakValidationResult => ({
    ok: false,
    error: { ...error, file, line: explicitLine ?? lineOf(path) },
  })

  if (raw['version'] !== THEME_TWEAK_VERSION) {
    return fail({ code: 'invalid-field', path: 'version' }, ['version'])
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) {
      return fail({ code: 'invalid-field', path: key }, [key])
    }
  }

  const tweak: ThemeTweak = { version: THEME_TWEAK_VERSION }
  const assetRefs: ThemeAssetRef[] = []

  const trackAsset = (
    rawValue: unknown,
    kinds: readonly ThemeAssetKind[],
    fieldPath: string,
    jsonPath: JSONPath,
  ): string | null => {
    if (typeof rawValue !== 'string') return null
    const normalized = normalizePackageAssetPath(rawValue)
    if (!normalized) return null
    assetRefs.push({ asset: normalized, kinds, path: fieldPath, line: lineOf(jsonPath) })
    return normalized
  }

  const parseValueTokens = (
    rawSection: unknown,
    fieldPrefix: string,
    jsonPrefix: JSONPath,
  ): { ok: true; tokens: ThemeValueTokens } | { ok: false; error: ThemeFileError } => {
    if (!isRecord(rawSection)) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: fieldPrefix, file, line: lineOf(jsonPrefix) },
      }
    }
    const parsed: ThemeValueTokens = {}
    for (const [token, value] of Object.entries(rawSection)) {
      const fieldPath = `${fieldPrefix}.${token}`
      const jsonPath = [...jsonPrefix, token]
      const spec = valueTokens[token]
      if (!spec) {
        return {
          ok: false,
          error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
        }
      }
      if (spec.kind === 'length') {
        const px = parseLengthPx(value)
        if (px === null) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
          }
        }
        parsed[token] = clampRange(px, spec.min, spec.max)
      } else if (spec.kind === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
          }
        }
        parsed[token] = clampRange(value, spec.min, spec.max)
      } else if (spec.kind === 'enum') {
        if (typeof value !== 'string' || !spec.values.includes(value)) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
          }
        }
        parsed[token] = value
      } else {
        const shadow = parseThemeShadow(value)
        if (shadow === null) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
          }
        }
        parsed[token] = shadow
      }
    }
    return { ok: true, tokens: parsed }
  }

  const parseBackgrounds = (
    rawSection: unknown,
    fieldPrefix: string,
    jsonPrefix: JSONPath,
  ): ThemeBackgroundsTweak | ThemeTweakValidationResult => {
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    const parsed: ThemeBackgroundsTweak = {}
    for (const [region, value] of Object.entries(rawSection)) {
      const fieldPath = `${fieldPrefix}.${region}`
      const jsonPath = [...jsonPrefix, region]
      if (!BACKGROUND_REGIONS.has(region)) {
        return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
      }
      if (value === null) {
        parsed[region as ThemeBackgroundRegion] = null
        continue
      }
      if (!isRecord(value)) return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
      for (const key of Object.keys(value)) {
        if (!BG_KEYS.has(key)) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.${key}` }, [...jsonPath, key])
        }
      }
      const patch: ThemeBackgroundPatch = {}
      if (value['src'] !== undefined) {
        const src = trackAsset(value['src'], BG_ASSET_KINDS, `${fieldPath}.src`, [
          ...jsonPath,
          'src',
        ])
        if (src === null) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.src` }, [...jsonPath, 'src'])
        }
        patch.src = src
      }
      if (value['fit'] !== undefined) {
        if (typeof value['fit'] !== 'string' || !BACKGROUND_FITS.has(value['fit'])) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.fit` }, [...jsonPath, 'fit'])
        }
        patch.fit = value['fit'] as ThemeBackgroundFit
      }
      if (value['position'] !== undefined) {
        const position = parsePosition(value['position'])
        if (position === null) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.position` }, [
            ...jsonPath,
            'position',
          ])
        }
        patch.position = position
      }
      if (value['overlay'] !== undefined) {
        const overlay = value['overlay']
        if (overlay === null) {
          patch.overlay = null
        } else if (
          typeof overlay !== 'string' ||
          overlay.length > MAX_COLOR ||
          parseColor(overlay) === null
        ) {
          return fail({ code: 'invalid-color', path: `${fieldPath}.overlay` }, [
            ...jsonPath,
            'overlay',
          ])
        } else {
          patch.overlay = overlay.trim()
        }
      }
      if (value['overlayOpacity'] !== undefined) {
        const num = value['overlayOpacity']
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.overlayOpacity` }, [
            ...jsonPath,
            'overlayOpacity',
          ])
        }
        patch.overlayOpacity = clampRange(num, 0, 1)
      }
      if (value['blur'] !== undefined) {
        const blur = parseLengthPx(value['blur'])
        if (blur === null) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.blur` }, [...jsonPath, 'blur'])
        }
        patch.blur = clampRange(blur, 0, 64)
      }
      if (value['opacity'] !== undefined) {
        const num = value['opacity']
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.opacity` }, [
            ...jsonPath,
            'opacity',
          ])
        }
        patch.opacity = clampRange(num, 0, 1)
      }
      if (Object.keys(patch).length > 0) {
        parsed[region as ThemeBackgroundRegion] = patch
      }
    }
    return parsed
  }

  const parseWindow = (
    rawSection: unknown,
    fieldPrefix: string,
    jsonPrefix: JSONPath,
  ): ThemeWindowStyle | null | ThemeTweakValidationResult => {
    if (rawSection === null) return null
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    for (const key of Object.keys(rawSection)) {
      if (!WINDOW_KEYS.has(key)) {
        return fail({ code: 'invalid-field', path: `${fieldPrefix}.${key}` }, [...jsonPrefix, key])
      }
    }
    const win: ThemeWindowStyle = {}
    if (rawSection['material'] !== undefined) {
      const material = rawSection['material']
      if (typeof material !== 'string' || !WINDOW_MATERIALS.has(material)) {
        return fail({ code: 'invalid-field', path: `${fieldPrefix}.material` }, [
          ...jsonPrefix,
          'material',
        ])
      }
      win.material = material as ThemeWindowMaterial
    }
    if (rawSection['opacity'] !== undefined) {
      const opacity = rawSection['opacity']
      if (typeof opacity !== 'number' || !Number.isFinite(opacity)) {
        return fail({ code: 'invalid-field', path: `${fieldPrefix}.opacity` }, [
          ...jsonPrefix,
          'opacity',
        ])
      }
      win.opacity = clampRange(opacity, 0.2, 1)
    }
    return win
  }

  const parseIconMap = (
    rawMap: unknown,
    fieldPath: string,
    jsonPath: JSONPath,
  ): Record<string, string | null> | ThemeTweakValidationResult => {
    if (!isRecord(rawMap)) return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
    const entries = Object.entries(rawMap)
    if (entries.length > MAX_ICON_MAP) {
      return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
    }
    const out: Record<string, string | null> = {}
    for (const [key, value] of entries) {
      const itemField = `${fieldPath}.${key}`
      const itemJson = [...jsonPath, key]
      if (!ICON_KEY.test(key)) return fail({ code: 'invalid-field', path: itemField }, itemJson)
      if (value === null) {
        out[key] = null
        continue
      }
      const asset = trackAsset(value, IMAGE_KINDS, itemField, itemJson)
      if (asset === null) return fail({ code: 'invalid-field', path: itemField }, itemJson)
      out[key] = asset
    }
    return out
  }

  const parseIcons = (
    rawSection: unknown,
    fieldPrefix: string,
    jsonPrefix: JSONPath,
  ): ThemeIconsTweak | ThemeTweakValidationResult => {
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    for (const key of Object.keys(rawSection)) {
      if (!ICON_KEYS.has(key)) {
        return fail({ code: 'invalid-field', path: `${fieldPrefix}.${key}` }, [...jsonPrefix, key])
      }
    }
    const icons: ThemeIconsTweak = {}
    for (const slot of ['app', 'tray'] as const) {
      if (rawSection[slot] === undefined) continue
      if (rawSection[slot] === null) {
        icons[slot] = null
        continue
      }
      const asset = trackAsset(rawSection[slot], IMAGE_KINDS, `${fieldPrefix}.${slot}`, [
        ...jsonPrefix,
        slot,
      ])
      if (asset === null) {
        return fail({ code: 'invalid-field', path: `${fieldPrefix}.${slot}` }, [
          ...jsonPrefix,
          slot,
        ])
      }
      icons[slot] = asset
    }
    for (const group of ['ui', 'files', 'folders'] as const) {
      if (rawSection[group] === undefined) continue
      const map = parseIconMap(rawSection[group], `${fieldPrefix}.${group}`, [...jsonPrefix, group])
      if ('ok' in map) return map
      if (Object.keys(map).length > 0) icons[group] = map
    }
    return icons
  }

  // Fonts: allow bundled faces, base theme's custom faces, and tweak's own custom faces.
  if (raw['fonts'] !== undefined) {
    const fonts = raw['fonts']
    if (!isRecord(fonts)) return fail({ code: 'invalid-field', path: 'fonts' }, ['fonts'])
    const chosen: ThemeFonts = {}
    const customFamilies = new Set<string>(
      (options.baseTheme?.fonts?.faces ?? []).map((face) => face.family),
    )
    if (fonts['faces'] !== undefined) {
      const rawFaces = fonts['faces']
      if (!Array.isArray(rawFaces) || rawFaces.length > MAX_FONT_FACES) {
        return fail({ code: 'invalid-field', path: 'fonts.faces' }, ['fonts', 'faces'])
      }
      const faces: ThemeFontFace[] = []
      for (let i = 0; i < rawFaces.length; i++) {
        const entry = rawFaces[i]
        const facePath = `fonts.faces[${i}]`
        const faceJson: JSONPath = ['fonts', 'faces', i]
        if (!isRecord(entry)) return fail({ code: 'invalid-field', path: facePath }, faceJson)
        for (const key of Object.keys(entry)) {
          if (!FONT_FACE_KEYS.has(key)) {
            return fail({ code: 'invalid-field', path: `${facePath}.${key}` }, [...faceJson, key])
          }
        }
        const family = plainText(entry['family'], MAX_NAME)
        if (family === null || !FONT_FAMILY.test(family)) {
          return fail({ code: 'invalid-field', path: `${facePath}.family` }, [
            ...faceJson,
            'family',
          ])
        }
        const src = trackAsset(entry['src'], FONT_KINDS, `${facePath}.src`, [...faceJson, 'src'])
        if (src === null) {
          return fail({ code: 'invalid-field', path: `${facePath}.src` }, [...faceJson, 'src'])
        }
        const face: ThemeFontFace = { family, src }
        if (entry['weight'] !== undefined) {
          const weight = parseFontWeight(entry['weight'])
          if (weight === null) {
            return fail({ code: 'invalid-field', path: `${facePath}.weight` }, [
              ...faceJson,
              'weight',
            ])
          }
          face.weight = weight
        }
        if (entry['style'] !== undefined) {
          const style = entry['style']
          if (typeof style !== 'string' || !FONT_STYLES.has(style)) {
            return fail({ code: 'invalid-field', path: `${facePath}.style` }, [
              ...faceJson,
              'style',
            ])
          }
          face.style = style as ThemeFontFace['style']
        }
        customFamilies.add(family)
        faces.push(face)
      }
      if (faces.length > 0) chosen.faces = faces
    }

    for (const [role, face] of Object.entries(fonts)) {
      if (role === 'faces') continue
      if (role === 'heading') {
        if (
          typeof face !== 'string' ||
          (!BUNDLED_HEADING_FONTS.includes(face) && !customFamilies.has(face))
        ) {
          return fail({ code: 'invalid-field', path: 'fonts.heading' }, ['fonts', 'heading'])
        }
        chosen.heading = face
        continue
      }
      if (!isFontRole(role)) {
        return fail({ code: 'invalid-field', path: `fonts.${role}` }, ['fonts', role])
      }
      const allowed =
        isThemeFont(role, face) || (typeof face === 'string' && customFamilies.has(face))
      if (!allowed) {
        return fail({ code: 'invalid-field', path: `fonts.${role}` }, ['fonts', role])
      }
      chosen[role] = face as string
    }
    if (Object.keys(chosen).length > 0) tweak.fonts = chosen
  }

  if (raw['tokens'] !== undefined) {
    const parsedTokens = parseValueTokens(raw['tokens'], 'tokens', ['tokens'])
    if (!parsedTokens.ok) return parsedTokens
    if (Object.keys(parsedTokens.tokens).length > 0) tweak.tokens = parsedTokens.tokens
  }
  if (raw['backgrounds'] !== undefined) {
    const parsedBg = parseBackgrounds(raw['backgrounds'], 'backgrounds', ['backgrounds'])
    if ('ok' in parsedBg) return parsedBg
    if (Object.keys(parsedBg).length > 0) tweak.backgrounds = parsedBg
  }
  if (raw['window'] !== undefined) {
    const parsedWin = parseWindow(raw['window'], 'window', ['window'])
    if (parsedWin && 'ok' in parsedWin) return parsedWin
    if (parsedWin === null || Object.keys(parsedWin).length > 0) tweak.window = parsedWin
  }
  if (raw['icons'] !== undefined) {
    const parsedIcons = parseIcons(raw['icons'], 'icons', ['icons'])
    if ('ok' in parsedIcons) return parsedIcons
    if (Object.keys(parsedIcons).length > 0) tweak.icons = parsedIcons
  }
  if (raw['sounds'] !== undefined) {
    const rawSounds = raw['sounds']
    if (!isRecord(rawSounds)) return fail({ code: 'invalid-field', path: 'sounds' }, ['sounds'])
    const sounds: ThemeSoundsTweak = {}
    for (const [scenario, value] of Object.entries(rawSounds)) {
      if (!SOUND_SCENARIOS.has(scenario)) {
        return fail({ code: 'invalid-field', path: `sounds.${scenario}` }, ['sounds', scenario])
      }
      if (value === null) {
        sounds[scenario as NotificationSoundScenario] = null
        continue
      }
      const asset = trackAsset(value, AUDIO_KINDS, `sounds.${scenario}`, ['sounds', scenario])
      if (asset === null) {
        return fail({ code: 'invalid-field', path: `sounds.${scenario}` }, ['sounds', scenario])
      }
      sounds[scenario as NotificationSoundScenario] = asset
    }
    if (Object.keys(sounds).length > 0) tweak.sounds = sounds
  }
  if (raw['options'] !== undefined) {
    const rawOptions = raw['options']
    if (!isRecord(rawOptions)) {
      return fail({ code: 'invalid-field', path: 'options' }, ['options'])
    }
    const entries = Object.entries(rawOptions)
    if (entries.length > MAX_TWEAK_OPTIONS) {
      return fail({ code: 'invalid-field', path: 'options' }, ['options'])
    }
    const parsedOptions: ThemeOptionValues = {}
    for (const [optId, value] of entries) {
      const optPath = `options.${optId}`
      const optJson: JSONPath = ['options', optId]
      if (!THEME_OPTION_ID.test(optId)) {
        return fail({ code: 'invalid-field', path: optPath }, optJson)
      }
      if (typeof value === 'boolean') {
        parsedOptions[optId] = value
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        parsedOptions[optId] = value
      } else if (typeof value === 'string' && THEME_OPTION_VALUE.test(value)) {
        parsedOptions[optId] = value
      } else {
        return fail({ code: 'invalid-field', path: optPath }, optJson)
      }
    }
    if (Object.keys(parsedOptions).length > 0) tweak.options = parsedOptions
  }

  for (const mode of THEME_MODES) {
    const rawVariant = raw[mode]
    if (rawVariant === undefined) continue
    if (!isRecord(rawVariant)) return fail({ code: 'invalid-field', path: mode }, [mode])
    for (const key of Object.keys(rawVariant)) {
      if (!VARIANT_KEYS.has(key)) {
        return fail({ code: 'invalid-field', path: `${mode}.${key}` }, [mode, key])
      }
    }
    const variant: ThemeVariantTweak = {}
    if (rawVariant['colors'] !== undefined) {
      const rawColors = rawVariant['colors']
      if (!isRecord(rawColors)) {
        return fail({ code: 'invalid-field', path: `${mode}.colors` }, [mode, 'colors'])
      }
      const colors: ThemeColors = {}
      for (const [token, value] of Object.entries(rawColors)) {
        const path = `${mode}.colors.${token}`
        const jsonPath: JSONPath = [mode, 'colors', token]
        if (!isThemeToken(token)) return fail({ code: 'invalid-field', path }, jsonPath)
        if (typeof value !== 'string') return fail({ code: 'invalid-color', path }, jsonPath)
        const validColor = value.length <= MAX_COLOR && parseColor(value) !== null
        const validGradient = isThemeBackgroundToken(token) && parseGradient(value) !== null
        if (!validColor && !validGradient) return fail({ code: 'invalid-color', path }, jsonPath)
        colors[token] = value.trim()
      }
      if (Object.keys(colors).length > 0) variant.colors = colors
    }
    if (rawVariant['code'] !== undefined) {
      const code = rawVariant['code']
      if (code === null) {
        variant.code = null
      } else if (typeof code !== 'string') {
        return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
      } else if (CODE_THEME.test(code)) {
        variant.code = code
      } else if (code.startsWith('assets/') || code.startsWith('./assets/')) {
        const asset = trackAsset(code, CODE_KINDS, `${mode}.code`, [mode, 'code'])
        if (asset === null || !asset.toLowerCase().endsWith('.json')) {
          return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
        }
        variant.code = asset
      } else {
        return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
      }
    }
    if (rawVariant['tokens'] !== undefined) {
      const parsedTokens = parseValueTokens(rawVariant['tokens'], `${mode}.tokens`, [
        mode,
        'tokens',
      ])
      if (!parsedTokens.ok) return parsedTokens
      if (Object.keys(parsedTokens.tokens).length > 0) variant.tokens = parsedTokens.tokens
    }
    if (rawVariant['backgrounds'] !== undefined) {
      const parsedBg = parseBackgrounds(rawVariant['backgrounds'], `${mode}.backgrounds`, [
        mode,
        'backgrounds',
      ])
      if ('ok' in parsedBg) return parsedBg
      if (Object.keys(parsedBg).length > 0) variant.backgrounds = parsedBg
    }
    if (rawVariant['window'] !== undefined) {
      const parsedWin = parseWindow(rawVariant['window'], `${mode}.window`, [mode, 'window'])
      if (parsedWin && 'ok' in parsedWin) return parsedWin
      if (parsedWin === null || Object.keys(parsedWin).length > 0) variant.window = parsedWin
    }
    if (rawVariant['icons'] !== undefined) {
      const parsedIcons = parseIcons(rawVariant['icons'], `${mode}.icons`, [mode, 'icons'])
      if ('ok' in parsedIcons) return parsedIcons
      if (Object.keys(parsedIcons).length > 0) variant.icons = parsedIcons
    }
    if (Object.keys(variant).length > 0) tweak[mode] = variant
  }

  // Verify every asset referenced in tweak.json exists with a compatible asset kind.
  const verifyAssetRef = (ref: ThemeAssetRef): ThemeFileError | null => {
    if (options.availableAssets) {
      const foundKind = options.availableAssets.get(ref.asset)
      if (!foundKind) {
        return { code: 'missing-asset', asset: ref.asset, file, line: ref.line }
      }
      if (!ref.kinds.includes(foundKind)) {
        const code =
          ref.kinds.length === 1 && ref.kinds[0] === 'font' ? 'invalid-font' : 'invalid-asset'
        return { code, file, line: ref.line }
      }
      return null
    }
    if (options.tweakAssets) {
      if (isThemeTweakAssetPath(ref.asset)) {
        const foundKind = options.tweakAssets.get(ref.asset)
        if (!foundKind) {
          return { code: 'missing-asset', asset: ref.asset, file, line: ref.line }
        }
        if (!ref.kinds.includes(foundKind)) {
          const code =
            ref.kinds.length === 1 && ref.kinds[0] === 'font' ? 'invalid-font' : 'invalid-asset'
          return { code, file, line: ref.line }
        }
        return null
      }
      const classified = classifyThemeAsset(ref.asset)
      if (!classified.ok) return { code: classified.code, file, line: ref.line }
      if (!ref.kinds.includes(classified.kind)) {
        const code =
          ref.kinds.length === 1 && ref.kinds[0] === 'font' ? 'invalid-font' : 'invalid-asset'
        return { code, file, line: ref.line }
      }
    }
    return null
  }

  for (const ref of assetRefs) {
    const assetError = verifyAssetRef(ref)
    if (assetError) return { ok: false, error: assetError }
  }

  let cssAssets: string[] = []
  if (typeof options.cssText === 'string' && options.cssText.length > 0) {
    let cssAssetMap: ReadonlyMap<string, ThemeAssetKind>
    if (options.availableAssets) {
      cssAssetMap = options.availableAssets
    } else {
      // Standalone validation: strictly verify tweak assets and classify referenced base assets.
      const combined = new Map<string, ThemeAssetKind>(options.tweakAssets ?? [])
      try {
        for (const ref of collectThemeCssAssetRefs(options.cssText)) {
          if (isThemeTweakAssetPath(ref.asset) || combined.has(ref.asset)) continue
          const classified = classifyThemeAsset(ref.asset)
          if (classified.ok) combined.set(ref.asset, classified.kind)
        }
      } catch {
        // Syntax errors are reported by validateThemeCss below with exact line numbers.
      }
      cssAssetMap = combined
    }
    const checkedCss = validateThemeCss(options.cssText, cssAssetMap, {
      file: 'theme.css',
      ...(options.svgFilterIds !== undefined ? { svgFilterIds: options.svgFilterIds } : {}),
    })
    if (!checkedCss.ok) return { ok: false, error: checkedCss.error }
    cssAssets = checkedCss.assets
  }

  return { ok: true, tweak: pruneEmptyThemeTweak(tweak), assetRefs, cssAssets }
}

/** Collects all asset paths referenced anywhere inside a tweak manifest and optional tweak CSS. */
export function collectTweakAssetRefs(tweak: ThemeTweak, cssText?: string | null): Set<string> {
  const refs = new Set<string>()
  const add = (value: string | null | undefined): void => {
    if (typeof value !== 'string') return
    const normalized = normalizePackageAssetPath(value)
    if (normalized) refs.add(normalized)
  }
  const addBackgrounds = (backgrounds: ThemeBackgroundsTweak | undefined): void => {
    if (!backgrounds) return
    for (const patch of Object.values(backgrounds)) {
      if (patch && patch.src) add(patch.src)
    }
  }
  const addIcons = (icons: ThemeIconsTweak | undefined): void => {
    if (!icons) return
    add(icons.app)
    add(icons.tray)
    for (const group of [icons.ui, icons.files, icons.folders]) {
      if (!group) continue
      for (const value of Object.values(group)) add(value)
    }
  }

  for (const face of tweak.fonts?.faces ?? []) add(face.src)
  addBackgrounds(tweak.backgrounds)
  addIcons(tweak.icons)
  if (tweak.sounds) {
    for (const value of Object.values(tweak.sounds)) add(value)
  }
  for (const mode of THEME_MODES) {
    const variant = tweak[mode]
    if (!variant) continue
    if (typeof variant.code === 'string') add(variant.code)
    addBackgrounds(variant.backgrounds)
    addIcons(variant.icons)
  }
  if (typeof cssText === 'string' && cssText.trim().length > 0) {
    try {
      for (const ref of collectThemeCssAssetRefs(cssText)) refs.add(ref.asset)
    } catch {
      // Ignore unparseable CSS here; callers validate before saving.
    }
  }
  return refs
}

function mergeBackgroundEntry(
  base: ThemeBackground | undefined,
  patch: ThemeBackgroundPatch | null | undefined,
): ThemeBackground | undefined {
  if (patch === undefined) return base ? { ...base } : undefined
  if (patch === null) return undefined
  const src = patch.src ?? base?.src
  if (!src) return undefined
  const merged: ThemeBackground = { ...(base ?? { src }), src }
  if (patch.fit !== undefined) merged.fit = patch.fit
  if (patch.position !== undefined) merged.position = patch.position
  if (patch.overlay === null) delete merged.overlay
  else if (patch.overlay !== undefined) merged.overlay = patch.overlay
  if (patch.overlayOpacity !== undefined) merged.overlayOpacity = patch.overlayOpacity
  if (patch.blur !== undefined) merged.blur = patch.blur
  if (patch.opacity !== undefined) merged.opacity = patch.opacity
  return merged
}

function mergeBackgrounds(
  base: ThemeBackgrounds | undefined,
  patch: ThemeBackgroundsTweak | undefined,
): ThemeBackgrounds | undefined {
  if (!base && !patch) return undefined
  const out: ThemeBackgrounds = {}
  for (const region of THEME_BACKGROUND_REGIONS) {
    const merged = mergeBackgroundEntry(base?.[region], patch?.[region])
    if (merged) out[region] = merged
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeWindow(
  base: ThemeWindowStyle | undefined,
  patch: ThemeWindowStyle | null | undefined,
): ThemeWindowStyle | undefined {
  if (patch === undefined) return base ? { ...base } : undefined
  if (patch === null) return undefined
  const merged: ThemeWindowStyle = { ...base, ...patch }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mergeIconMap(
  base: Record<string, string> | undefined,
  patch: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
  if (!base && !patch) return undefined
  const out: Record<string, string> = { ...(base ?? {}) }
  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete out[key]
      else out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeIcons(
  base: ThemeIcons | undefined,
  patch: ThemeIconsTweak | undefined,
): ThemeIcons | undefined {
  if (!base && !patch) return undefined
  const out: ThemeIcons = {}
  const app = patch?.app === undefined ? base?.app : (patch.app ?? undefined)
  const tray = patch?.tray === undefined ? base?.tray : (patch.tray ?? undefined)
  if (app) out.app = app
  if (tray) out.tray = tray
  const ui = mergeIconMap(base?.ui, patch?.ui)
  if (ui) out.ui = ui
  const files = mergeIconMap(base?.files, patch?.files)
  if (files) out.files = files
  const folders = mergeIconMap(base?.folders, patch?.folders)
  if (folders) out.folders = folders
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeSounds(
  base: ThemeSounds | undefined,
  patch: ThemeSoundsTweak | undefined,
): ThemeSounds | undefined {
  if (!base && !patch) return undefined
  const out: ThemeSounds = { ...(base ?? {}) }
  if (patch) {
    for (const [scenario, value] of Object.entries(patch)) {
      if (value === null) delete out[scenario as NotificationSoundScenario]
      else if (typeof value === 'string') out[scenario as NotificationSoundScenario] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeFonts(
  base: ThemeFonts | undefined,
  patch: ThemeFonts | undefined,
): ThemeFonts | undefined {
  if (!base && !patch) return undefined
  const out: ThemeFonts = {}
  const ui = patch?.ui ?? base?.ui
  const prose = patch?.prose ?? base?.prose
  const code = patch?.code ?? base?.code
  const heading = patch?.heading ?? base?.heading
  if (ui) out.ui = ui
  if (prose) out.prose = prose
  if (code) out.code = code
  if (heading) out.heading = heading

  const faces: ThemeFontFace[] = []
  const seen = new Set<string>()
  for (const face of [...(base?.faces ?? []), ...(patch?.faces ?? [])]) {
    const key = `${face.family}\0${face.src}\0${face.weight ?? ''}\0${face.style ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    faces.push({ ...face })
    if (faces.length >= MAX_FONT_FACES) break
  }
  if (faces.length > 0) out.faces = faces
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeVariant(
  base: ThemeVariant | undefined,
  patch: ThemeVariantTweak | undefined,
  baseSharedBackgrounds?: ThemeBackgrounds,
  baseSharedWindow?: ThemeWindowStyle,
  baseSharedIcons?: ThemeIcons,
): ThemeVariant {
  const colors: ThemeColors = { ...(base?.colors ?? {}), ...(patch?.colors ?? {}) }
  const tokens =
    base?.tokens || patch?.tokens
      ? { ...(base?.tokens ?? {}), ...(patch?.tokens ?? {}) }
      : undefined
  const code = patch?.code === undefined ? base?.code : (patch.code ?? undefined)

  // When a mode patch tweaks a region defined on base.backgrounds (shared), inherit its src cleanly.
  let backgrounds: ThemeBackgrounds | undefined
  if (base?.backgrounds || patch?.backgrounds) {
    const combinedBase: ThemeBackgrounds = {
      ...(baseSharedBackgrounds ?? {}),
      ...(base?.backgrounds ?? {}),
    }
    const next: ThemeBackgrounds = {}
    for (const region of THEME_BACKGROUND_REGIONS) {
      const regionPatch = patch?.backgrounds?.[region]
      if (regionPatch === undefined) {
        if (base?.backgrounds?.[region]) next[region] = { ...base.backgrounds[region] }
      } else {
        const merged = mergeBackgroundEntry(combinedBase[region], regionPatch)
        if (merged) next[region] = merged
      }
    }
    if (Object.keys(next).length > 0) backgrounds = next
  }

  let win: ThemeWindowStyle | undefined
  if (patch?.window !== undefined) {
    win = mergeWindow(base?.window ?? baseSharedWindow, patch.window)
  } else if (base?.window) {
    win = { ...base.window }
  }

  let icons: ThemeIcons | undefined
  if (patch?.icons !== undefined) {
    const baseIcons: ThemeIcons | undefined =
      base?.icons || baseSharedIcons
        ? {
            ...(baseSharedIcons?.app || base?.icons?.app
              ? { app: base?.icons?.app ?? baseSharedIcons?.app }
              : {}),
            ...(baseSharedIcons?.tray || base?.icons?.tray
              ? { tray: base?.icons?.tray ?? baseSharedIcons?.tray }
              : {}),
            ...(baseSharedIcons?.ui || base?.icons?.ui
              ? { ui: { ...baseSharedIcons?.ui, ...base?.icons?.ui } }
              : {}),
            ...(baseSharedIcons?.files || base?.icons?.files
              ? { files: { ...baseSharedIcons?.files, ...base?.icons?.files } }
              : {}),
            ...(baseSharedIcons?.folders || base?.icons?.folders
              ? { folders: { ...baseSharedIcons?.folders, ...base?.icons?.folders } }
              : {}),
          }
        : undefined
    icons = mergeIcons(baseIcons, patch.icons)
  } else if (base?.icons) {
    icons = mergeIcons(base.icons, undefined)
  }

  return {
    colors,
    ...(tokens && Object.keys(tokens).length > 0 ? { tokens } : {}),
    ...(code ? { code } : {}),
    ...(backgrounds ? { backgrounds } : {}),
    ...(win ? { window: win } : {}),
    ...(icons ? { icons } : {}),
  }
}

/**
 * Resolves effective option values for every option declared on `theme`, falling back silently to
 * each option's `default` when a stored value is missing, mismatched, or removed in a newer version.
 */
export function resolveThemeOptionValues(
  theme: Theme | null,
  stored?: ThemeOptionValues | null,
): ThemeOptionValues {
  const out: ThemeOptionValues = {}
  if (!theme?.options || theme.options.length === 0) return out
  for (const option of theme.options) {
    const candidate = stored?.[option.id]
    if (option.type === 'choice') {
      if (
        typeof candidate === 'string' &&
        option.choices.some((choice) => choice.value === candidate)
      ) {
        out[option.id] = candidate
      } else {
        out[option.id] = option.default
      }
    } else if (option.type === 'toggle') {
      out[option.id] = typeof candidate === 'boolean' ? candidate : option.default
    } else {
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        out[option.id] = clampRange(candidate, option.min, option.max)
      } else {
        out[option.id] = option.default
      }
    }
  }
  return out
}

function applyThemePatchLayer(base: Theme | null, patch: ThemeTweak): Theme {
  const pinned = themePinnedMode(base)
  const merged: Theme = {
    format: THEME_FORMAT,
    name: base?.name ?? 'Kettu',
    ...(base?.author ? { author: base.author } : {}),
    ...(base?.version ? { version: base.version } : {}),
    ...(base?.license ? { license: base.license } : {}),
    ...(base?.description ? { description: base.description } : {}),
    ...(base?.preview ? { preview: base.preview } : {}),
    ...(base?.previews ? { previews: base.previews } : {}),
    ...(base?.locales ? { locales: base.locales } : {}),
    ...(base?.minKettuVersion ? { minKettuVersion: base.minKettuVersion } : {}),
    ...(base?.layout ? { layout: base.layout } : {}),
    ...(base?.options && base.options.length > 0 ? { options: base.options } : {}),
  }

  const fonts = mergeFonts(base?.fonts, patch.fonts)
  if (fonts) merged.fonts = fonts
  const tokens =
    base?.tokens || patch.tokens ? { ...(base?.tokens ?? {}), ...(patch.tokens ?? {}) } : undefined
  if (tokens && Object.keys(tokens).length > 0) merged.tokens = tokens

  // When a mode explicitly removes a region background (`null`), avoid leaking base's shared region.
  const baseSharedBgs = base?.backgrounds
  const hasModeBgClear = (region: ThemeBackgroundRegion): boolean =>
    patch.light?.backgrounds?.[region] === null || patch.dark?.backgrounds?.[region] === null
  let sharedBgs = mergeBackgrounds(baseSharedBgs, patch.backgrounds)
  if (sharedBgs) {
    const kept: ThemeBackgrounds = {}
    for (const region of THEME_BACKGROUND_REGIONS) {
      if (!sharedBgs[region]) continue
      if (hasModeBgClear(region)) continue
      kept[region] = sharedBgs[region]
    }
    sharedBgs = Object.keys(kept).length > 0 ? kept : undefined
  }
  if (sharedBgs) merged.backgrounds = sharedBgs

  const hasModeWinClear = patch.light?.window === null || patch.dark?.window === null
  const sharedWin = hasModeWinClear ? undefined : mergeWindow(base?.window, patch.window)
  if (sharedWin) merged.window = sharedWin

  const hasModeIconOverride = Boolean(patch.light?.icons || patch.dark?.icons)
  const sharedIcons = hasModeIconOverride ? undefined : mergeIcons(base?.icons, patch.icons)
  if (sharedIcons) merged.icons = sharedIcons

  const sounds = mergeSounds(base?.sounds, patch.sounds)
  if (sounds) merged.sounds = sounds

  const modesToEmit: readonly ThemeMode[] = pinned ? [pinned] : THEME_MODES
  for (const mode of modesToEmit) {
    const modeBaseBgs: ThemeBackgrounds | undefined = baseSharedBgs
      ? Object.fromEntries(
          THEME_BACKGROUND_REGIONS.flatMap((region) => {
            if (!hasModeBgClear(region)) return []
            const entry = baseSharedBgs[region]
            return entry ? [[region, entry]] : []
          }),
        )
      : undefined
    const modeBaseWin = hasModeWinClear ? mergeWindow(base?.window, patch.window) : undefined
    const modeBaseIcons = hasModeIconOverride ? mergeIcons(base?.icons, patch.icons) : undefined

    const variantBase: ThemeVariant | undefined = base?.[mode]
      ? {
          ...base[mode],
          ...(modeBaseBgs && Object.keys(modeBaseBgs).length > 0
            ? { backgrounds: { ...modeBaseBgs, ...base[mode].backgrounds } }
            : {}),
        }
      : modeBaseBgs && Object.keys(modeBaseBgs).length > 0
        ? { colors: {}, backgrounds: modeBaseBgs }
        : undefined

    merged[mode] = mergeVariant(
      variantBase,
      patch[mode],
      baseSharedBgs,
      modeBaseWin ?? base?.window,
      modeBaseIcons ?? base?.icons,
    )
  }

  return merged
}

function optionPatchToTweak(patch: ThemeOptionPatch): ThemeTweak {
  return {
    version: THEME_TWEAK_VERSION,
    ...(patch.fonts ? { fonts: patch.fonts } : {}),
    ...(patch.tokens ? { tokens: patch.tokens } : {}),
    ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
    ...(patch.window !== undefined ? { window: patch.window } : {}),
    ...(patch.light ? { light: patch.light } : {}),
    ...(patch.dark ? { dark: patch.dark } : {}),
  }
}

function applyRangeOptionValue(theme: Theme, target: string, value: number): Theme {
  const bounds = themeOptionRangeBounds(target)
  if (!bounds) return theme
  const clamped = clampRange(value, bounds.min, bounds.max)
  const next: Theme = {
    ...theme,
    ...(theme.tokens ? { tokens: { ...theme.tokens } } : {}),
    ...(theme.backgrounds ? { backgrounds: { ...theme.backgrounds } } : {}),
    ...(theme.window ? { window: { ...theme.window } } : {}),
    ...(theme.light ? { light: { ...theme.light } } : {}),
    ...(theme.dark ? { dark: { ...theme.dark } } : {}),
  }

  if (target.startsWith('tokens.')) {
    const token = target.slice('tokens.'.length)
    next.tokens = { ...(next.tokens ?? {}), [token]: clamped }
    for (const mode of THEME_MODES) {
      if (next[mode]?.tokens && next[mode]!.tokens![token] !== undefined) {
        next[mode] = {
          ...next[mode]!,
          tokens: { ...next[mode]!.tokens, [token]: clamped },
        }
      }
    }
    return next
  }

  if (target === 'window.opacity') {
    let updatedAny = false
    if (next.window) {
      next.window = { ...next.window, opacity: clamped }
      updatedAny = true
    }
    for (const mode of THEME_MODES) {
      if (next[mode]?.window) {
        next[mode] = {
          ...next[mode]!,
          window: { ...next[mode]!.window, opacity: clamped },
        }
        updatedAny = true
      }
    }
    if (!updatedAny) {
      next.window = { opacity: clamped }
    }
    return next
  }

  if (target.startsWith('backgrounds.')) {
    const [, region, prop] = target.split('.') as [
      string,
      ThemeBackgroundRegion,
      'overlayOpacity' | 'opacity' | 'blur',
    ]
    if (next.backgrounds?.[region]) {
      next.backgrounds = {
        ...next.backgrounds,
        [region]: { ...next.backgrounds[region]!, [prop]: clamped },
      }
    }
    for (const mode of THEME_MODES) {
      if (next[mode]?.backgrounds?.[region]) {
        next[mode] = {
          ...next[mode]!,
          backgrounds: {
            ...next[mode]!.backgrounds,
            [region]: { ...next[mode]!.backgrounds![region]!, [prop]: clamped },
          },
        }
      }
    }
  }
  return next
}

/**
 * Applies a theme's declarative `options` in declaration order using `stored` values (falling back
 * to each option's `default`). Returns `base` unchanged when the theme declares no options.
 */
export function applyThemeOptions(
  base: Theme | null,
  stored?: ThemeOptionValues | null,
): Theme | null {
  if (!base?.options || base.options.length === 0) return base
  const resolved = resolveThemeOptionValues(base, stored)
  let current: Theme = base
  for (const option of base.options) {
    const val = resolved[option.id]
    if (option.type === 'choice') {
      const match = option.choices.find((choice) => choice.value === val)
      if (match?.patch) {
        current = applyThemePatchLayer(current, optionPatchToTweak(match.patch))
      }
    } else if (option.type === 'toggle') {
      const patch = val === true ? option.whenTrue : option.whenFalse
      if (patch) {
        current = applyThemePatchLayer(current, optionPatchToTweak(patch))
      }
    } else if (typeof val === 'number') {
      current = applyRangeOptionValue(current, option.target, val)
    }
  }
  return current
}

function hasNonOptionTweaks(tweak: ThemeTweak): boolean {
  const withoutOptions: ThemeTweak = { ...tweak }
  delete withoutOptions.options
  return !isEmptyThemeTweak(withoutOptions)
}

/**
 * Merges a base theme (or `null` for built-in Kettu) with its declarative options and per-theme
 * personal overrides without mutating either input. Preserves single-mode themes and keeps
 * dual-mode themes dual-mode.
 */
export function mergeThemeWithTweak(base: Theme | null, tweak: ThemeTweak | null): Theme | null {
  const withOptions = applyThemeOptions(base, tweak?.options)
  if (!tweak || !hasNonOptionTweaks(tweak)) return withOptions
  return applyThemePatchLayer(withOptions, tweak)
}

/**
 * Counts legacy fine-grained tweak entries (raw color/value tokens, window, icons, sounds) that
 * remain active for backward compatibility but are no longer edited via the streamlined Theme Home.
 */
export function countLegacyThemeTweaks(tweak: ThemeTweak | null | undefined): number {
  if (!tweak) return 0
  let count = 0
  const countIcons = (icons: ThemeIconsTweak | undefined): number => {
    if (!icons) return 0
    return (
      (icons.app !== undefined ? 1 : 0) +
      (icons.tray !== undefined ? 1 : 0) +
      Object.keys(icons.ui ?? {}).length +
      Object.keys(icons.files ?? {}).length +
      Object.keys(icons.folders ?? {}).length
    )
  }
  count += Object.keys(tweak.tokens ?? {}).length
  if (tweak.window !== undefined) count += 1
  count += countIcons(tweak.icons)
  count += Object.keys(tweak.sounds ?? {}).length
  for (const mode of THEME_MODES) {
    const variant = tweak[mode]
    if (!variant) continue
    for (const token of Object.keys(variant.colors ?? {})) {
      if (!INLINE_CODE_COLOR_TOKEN_SET.has(token)) count += 1
    }
    count += Object.keys(variant.tokens ?? {}).length
    if (variant.window !== undefined) count += 1
    count += countIcons(variant.icons)
  }
  return count
}

/** Whether `tweak` holds any legacy fine-grained token/window/icon/sound overrides. */
export function hasLegacyThemeTweaks(tweak: ThemeTweak | null | undefined): boolean {
  return countLegacyThemeTweaks(tweak) > 0
}

/**
 * Returns a pruned copy of `tweak` with legacy fine-grained overrides removed while preserving
 * theme `options`, fonts, backgrounds, per-mode code themes, and inline code color overrides.
 */
export function stripLegacyThemeTweaks(tweak: ThemeTweak): ThemeTweak {
  const next: ThemeTweak = { version: THEME_TWEAK_VERSION }
  if (tweak.options) next.options = { ...tweak.options }
  if (tweak.fonts) next.fonts = { ...tweak.fonts }
  if (tweak.backgrounds) next.backgrounds = { ...tweak.backgrounds }
  for (const mode of THEME_MODES) {
    const variant = tweak[mode]
    if (!variant) continue
    const kept: ThemeVariantTweak = {}
    if (variant.colors) {
      const keptColors: ThemeColors = {}
      for (const token of INLINE_CODE_COLOR_TOKENS) {
        if (variant.colors[token] !== undefined) keptColors[token] = variant.colors[token]
      }
      if (Object.keys(keptColors).length > 0) kept.colors = keptColors
    }
    if (variant.code !== undefined) kept.code = variant.code
    if (variant.backgrounds) kept.backgrounds = { ...variant.backgrounds }
    if (Object.keys(kept).length > 0) next[mode] = kept
  }
  return pruneEmptyThemeTweak(next)
}

/**
 * Resolves the effective Theme for `id` (including built-in `kettu`) from `ThemesState`, merging
 * declarative theme options and any active per-theme tweak unless safe mode or
 * `includeTweaks: false` disables it.
 */
export function resolveEffectiveTheme(
  state: ThemesState,
  id: string,
  options: { includeTweaks?: boolean } = {},
): Theme | null {
  if (state.safeMode?.active) return null
  if (state.failed && state.failed.id === id) return null
  const includeTweaks = options.includeTweaks !== false
  const base =
    id === BUILTIN_THEME_ID
      ? null
      : (state.installed.find((entry) => entry.id === id)?.theme ?? null)
  if (id !== BUILTIN_THEME_ID && !base) return null
  const record = includeTweaks ? state.tweaks?.[id] : undefined
  if (!record) return applyThemeOptions(base, undefined)
  const hasTweakData = !isEmptyThemeTweak(record.tweak)
  if (hasTweakData) return mergeThemeWithTweak(base, record.tweak)
  if (id === BUILTIN_THEME_ID && record.hasCss) {
    return { format: THEME_FORMAT, name: 'Kettu', light: { colors: {} }, dark: { colors: {} } }
  }
  return applyThemeOptions(base, undefined)
}

/** Whether `state` has any active tweak (manifest override or custom CSS) stored for `id`. */
export function hasThemeTweaks(state: ThemesState, id: string): boolean {
  const record = state.tweaks?.[id]
  if (!record) return false
  return !isEmptyThemeTweak(record.tweak) || record.hasCss === true
}

export interface BuildMergedThemePackageInput {
  baseTheme: Theme | null
  baseCss?: string | null
  baseAssets?: ReadonlyMap<string, Uint8Array>
  /** The base theme's `components/` files, by path. */
  baseComponents?: ReadonlyMap<string, Uint8Array>
  tweak?: ThemeTweak | null
  tweakCss?: string | null
  tweakAssets?: ReadonlyMap<string, Uint8Array>
  metadata: ThemePackageExportMetadata
}

/**
 * Produces a complete, validated format 2 theme package merging a base theme (or built-in Kettu),
 * its user tweaks, base + tweak CSS, and every referenced asset. Ready to write or publish.
 */
export function buildMergedThemePackage(input: BuildMergedThemePackageInput): ThemePackageResult {
  const name = themeField('name', input.metadata.name)
  if (name === null) {
    return {
      ok: false,
      error: { code: 'invalid-field', path: 'name', file: 'theme.json', line: 1 },
    }
  }
  if (themeSlug(name) === BUILTIN_THEME_ID) {
    return { ok: false, error: { code: 'reserved-name', file: 'theme.json', line: 1 } }
  }

  let author: string | undefined
  if (input.metadata.author !== undefined && input.metadata.author.trim().length > 0) {
    const checked = themeField('author', input.metadata.author)
    if (checked === null) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'author', file: 'theme.json', line: 1 },
      }
    }
    author = checked
  }

  let version: string | undefined
  if (input.metadata.version !== undefined && input.metadata.version.trim().length > 0) {
    const checked = themeField('version', input.metadata.version)
    if (checked === null) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'version', file: 'theme.json', line: 1 },
      }
    }
    version = checked
  }

  let license: string | undefined
  if (input.metadata.license !== undefined && input.metadata.license.trim().length > 0) {
    const checked = plainText(input.metadata.license, MAX_LICENSE)
    if (checked === null) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'license', file: 'theme.json', line: 1 },
      }
    }
    license = checked
  }

  let description: string | undefined
  if (input.metadata.description !== undefined && input.metadata.description.trim().length > 0) {
    const checked = plainText(input.metadata.description, MAX_DESCRIPTION)
    if (checked === null) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'description', file: 'theme.json', line: 1 },
      }
    }
    description = checked
  }

  const mergedBase = mergeThemeWithTweak(input.baseTheme, input.tweak ?? null)
  const exportedTheme: Theme = {
    ...(mergedBase ?? { light: { colors: {} }, dark: { colors: {} } }),
    format: THEME_FORMAT,
    name,
  }
  // Active option patches are baked into the exported manifest, so strip `options` to avoid
  // double-applying them on re-import.
  delete exportedTheme.options
  // The copy has a name of its own, which the base theme's translated names would hide.
  delete exportedTheme.locales
  if (author) exportedTheme.author = author
  else delete exportedTheme.author
  if (version) exportedTheme.version = version
  else delete exportedTheme.version
  if (license) exportedTheme.license = license
  else delete exportedTheme.license
  if (description) exportedTheme.description = description
  else delete exportedTheme.description

  const manifestText = serializeThemeManifest(exportedTheme)
  const parsedManifest = parseThemeFile(manifestText, { file: 'theme.json' })
  if (!parsedManifest.ok) return parsedManifest

  const mergedCssParts = [input.baseCss?.trim(), input.tweakCss?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0),
  )
  const mergedCss = mergedCssParts.length > 0 ? `${mergedCssParts.join('\n\n')}\n` : null

  const referencedAssets = new Set<string>(parsedManifest.assetRefs.map((ref) => ref.asset))
  if (mergedCss) {
    try {
      for (const ref of collectThemeCssAssetRefs(mergedCss)) {
        referencedAssets.add(ref.asset)
      }
    } catch {
      // Syntax issues will be reported precisely by validateThemePackage below.
    }
  }
  for (const [path, data] of input.baseComponents ?? []) {
    for (const asset of componentAssets(path, UTF8_DECODER.decode(data))) {
      referencedAssets.add(asset)
    }
  }

  const availableAssetKinds = new Map<string, ThemeAssetKind>()
  for (const map of [input.baseAssets, input.tweakAssets]) {
    if (!map) continue
    for (const assetPath of map.keys()) {
      const classified = classifyThemeAsset(assetPath)
      if (classified.ok) availableAssetKinds.set(assetPath, classified.kind)
    }
  }
  for (const assetPath of [...referencedAssets]) {
    if (!assetPath.toLowerCase().endsWith('.svg')) continue
    const bytes = input.tweakAssets?.get(assetPath) ?? input.baseAssets?.get(assetPath)
    if (!bytes) continue
    const inspected = inspectSvgAsset(assetPath, bytes, { availableAssets: availableAssetKinds })
    if (!inspected.ok) continue
    for (const dep of inspected.info.referencedAssets) {
      referencedAssets.add(dep)
    }
  }

  const files: ThemePackageFile[] = [
    { path: 'theme.json', data: UTF8_ENCODER.encode(manifestText) },
  ]
  if (mergedCss !== null) {
    files.push({ path: 'theme.css', data: UTF8_ENCODER.encode(mergedCss) })
  }

  for (const [path, data] of input.baseComponents ?? []) files.push({ path, data })

  for (const assetPath of [...referencedAssets].sort()) {
    const bytes = input.tweakAssets?.get(assetPath) ?? input.baseAssets?.get(assetPath)
    if (bytes) {
      files.push({ path: assetPath, data: bytes })
    }
  }

  return validateThemePackage(files)
}

export interface DarkenOverlayFix {
  region: ThemeBackgroundRegion
  overlay: string
  overlayOpacity: number
}

const FALLBACK_SURFACE_FOR_REGION: Record<ThemeBackgroundRegion, string> = {
  window: 'bg-sidebar',
  sidebar: 'bg-sidebar',
  thread: 'bg-app',
  composer: 'bg-surface',
}

function solidSurfaceColor(
  colors: Record<string, string>,
  region: ThemeBackgroundRegion,
  mode: ThemeMode,
): string {
  const token = FALLBACK_SURFACE_FOR_REGION[region]
  const raw = colors[token] ?? colors['bg-app']
  const parsed = raw ? (parseColor(raw) ?? gradientFallbackColor(raw)) : null
  const fallback = mode === 'dark' ? { r: 0, g: 0, b: 0, a: 1 } : { r: 1, g: 1, b: 1, a: 1 }
  return toHex(parsed ?? fallback, fallback)
}

/**
 * Detects background regions in `mode` whose overlay opacity causes contrast shortfalls, and
 * computes the minimum overlay opacity (with an opaque fallback overlay color if absent or
 * insufficient) needed to restore passing contrast.
 */
export function computeDarkenOverlayFixes(
  colors: Record<ThemeMode, Record<string, string>>,
  mode: ThemeMode,
  backgrounds: ThemeBackgrounds | undefined,
  windowStyle?: ThemeWindowStyle,
  targetRegion?: ThemeBackgroundRegion,
  options?: { ignoreSyntax?: boolean },
): DarkenOverlayFix[] {
  if (!backgrounds) return []
  const regions: ThemeBackgroundRegion[] = targetRegion
    ? backgrounds[targetRegion]
      ? [targetRegion]
      : []
    : THEME_BACKGROUND_REGIONS.filter((r) => Boolean(backgrounds[r]))
  if (regions.length === 0) return []

  const ignoreSyntax = options?.ignoreSyntax === true
  const checkCount = (bgs: ThemeBackgrounds | undefined): number =>
    contrastIssues(colors, {
      modes: [mode],
      backgrounds: { [mode]: bgs },
      window: { [mode]: windowStyle },
    }).filter((issue) => !(ignoreSyntax && issue.fg.startsWith('syntax-'))).length

  const fixes: DarkenOverlayFix[] = []
  let working: ThemeBackgrounds = { ...backgrounds }

  for (const region of regions) {
    const current = working[region]
    if (!current) continue
    const baselineWithRegion = checkCount(working)
    if (baselineWithRegion === 0) break

    const withoutRegion: ThemeBackgrounds = { ...working }
    delete withoutRegion[region]
    const withoutCount = checkCount(withoutRegion)
    if (baselineWithRegion <= withoutCount) continue

    const preferredOverlay = solidSurfaceColor(colors[mode], region, mode)
    const existingParsed = current.overlay ? parseColor(current.overlay) : null
    const existingOverlay = existingParsed && existingParsed.a > 0 ? current.overlay!.trim() : null

    const findPassingOpacity = (overlayColor: string, minStart: number): number | null => {
      const startPct = Math.ceil(minStart * 100)
      const passesAt = (pct: number): boolean => {
        const candidateOpacity = Number((pct / 100).toFixed(2))
        const candidate: ThemeBackgrounds = {
          ...working,
          [region]: { ...current, overlay: overlayColor, overlayOpacity: candidateOpacity },
        }
        return checkCount(candidate) <= withoutCount
      }
      // Fast bailout when even full opacity cannot restore passing contrast.
      if (!passesAt(100)) return null
      for (let pct = startPct; pct < 100; pct++) {
        if (passesAt(pct)) return Number((pct / 100).toFixed(2))
      }
      return 1
    }

    const startOpacity = Math.min(1, Math.max(0.05, (current.overlayOpacity ?? 0) + 0.05))
    let chosenOverlay = existingOverlay ?? preferredOverlay
    let chosenOpacity = findPassingOpacity(chosenOverlay, existingOverlay ? startOpacity : 0.1)

    if (chosenOpacity === null && chosenOverlay !== preferredOverlay) {
      chosenOverlay = preferredOverlay
      chosenOpacity = findPassingOpacity(preferredOverlay, 0.1)
    }

    if (chosenOpacity !== null) {
      fixes.push({ region, overlay: chosenOverlay, overlayOpacity: chosenOpacity })
      working = {
        ...working,
        [region]: { ...current, overlay: chosenOverlay, overlayOpacity: chosenOpacity },
      }
    }
  }

  return fixes
}

/** Convenience wrapper when evaluating fixes directly from a resolved Theme. */
export function computeThemeDarkenOverlayFixes(
  colors: Record<ThemeMode, Record<string, string>>,
  theme: Theme | null,
  mode: ThemeMode,
  targetRegion?: ThemeBackgroundRegion,
): DarkenOverlayFix[] {
  if (!theme) return []
  return computeDarkenOverlayFixes(
    colors,
    mode,
    resolveThemeBackgrounds(theme, mode),
    theme[mode]?.window ?? theme.window,
    targetRegion,
  )
}

export { THEME_TWEAK_ASSET_PREFIX }
