// Themes: the file and package format, the tokens a theme may set, and the checks every file
// passes before anything of it reaches a page.

import type { ComponentId } from './theme-components/catalog'
import { parseThemeLayout, type ThemeLayout } from './theme-components/layout'
import type { ThemeComponentNote, ThemeComponentProblem } from './theme-components/files'
import {
  findNodeAtLocation,
  parse as parseJsonc,
  parseTree,
  type JSONPath,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser'
import contrastPairs from './contrast-pairs.json'
import { readLocales as readListingLocales, type ListingManifestProblem } from './listing-manifest'
import { NOTIFICATION_SOUND_SCENARIOS, type NotificationSoundScenario } from './notification-sounds'
import { lineAtOffset, normalizePackageAssetPath, type ThemeAssetKind } from './theme-paths'
import { THEME_VALUE_TOKENS, type ThemeTokenSpec } from './theme-tokens'
import type { ThemeTweakRecord } from './theme-tweaks'

/** The format this version reads; a file with a higher number needs a newer Kettu. */
export const THEME_FORMAT = 2
export const THEME_FORMAT_V1 = 1
export const BUILTIN_THEME_ID = 'kettu'
export const THEME_MAX_BYTES = 256 * 1024
export const THEME_PACKAGE_MAX_BYTES = 25 * 1024 * 1024
export const THEME_PACKAGE_MAX_FILES = 500
export const THEME_ASSET_MAX_BYTES = {
  manifest: THEME_MAX_BYTES,
  css: 512 * 1024,
  image: 5 * 1024 * 1024,
  svg: 512 * 1024,
  video: 15 * 1024 * 1024,
  font: 4 * 1024 * 1024,
  audio: 2 * 1024 * 1024,
  code: 512 * 1024,
} as const

export const THEME_MODES = ['light', 'dark'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

/** The color tokens of tokens.css a theme may set, without their `--`. */
export const THEME_TOKENS = [
  'bg-app',
  'bg-sidebar',
  'bg-surface',
  'bg-subtle',
  'bg-code-inline',
  'bg-code-block',
  'bg-hover',
  'bg-selected',
  'bg-raised',
  'queue-back',
  'border-default',
  'border-subtle',
  'border-strong',
  'text-primary',
  'text-secondary',
  'text-tertiary',
  'text-placeholder',
  'text-disabled',
  'icon-default',
  'attention',
  'attention-dot',
  'danger',
  'success',
  'merged',
  'info',
  'warning',
  'link',
  'link-hover',
  'danger-tint',
  'danger-border',
  'success-tint',
  'info-tint',
  'warning-tint',
  'info-tint-hover',
  'focus',
  'selection',
  'edit-ring',
  'edit-selection',
  'primary-from',
  'primary-to',
  'primary-hover-from',
  'primary-hover-to',
  'primary-ring',
  'primary-highlight',
  'primary-foreground',
  'switch-on',
  'switch-thumb',
  'track',
  'control-on',
  'send',
  'scrollbar-thumb',
  'scrim',
  'viewer-scrim',
  'toast',
  'toast-foreground',
  'toast-success',
  'toast-warning',
  'toast-info',
  'toast-muted',
  'tooltip-bg',
  'tooltip-fg',
  'tooltip-border',
  'mark',
  'checker',
  'agent-opencode',
  'agent-pi',
  'agent-other',
  'heat-hue',
  'heat-0',
  'context-1',
  'context-2',
  'context-3',
  'context-4',
  'context-5',
  'context-6',
  'context-7',
  'limit-ok',
  'limit-warn',
  'limit-bad',
  'usage-green',
  'usage-blue',
  'usage-orange',
  'usage-red',
  'syntax-keyword',
  'syntax-string',
  'syntax-number',
  'syntax-function',
  'syntax-type',
  'syntax-comment',
  'diff-add',
  'diff-add-word',
  'diff-del',
  'diff-del-word',
  'diff-mod',
  'diff-mod-word',
  'diff-mod-accent',
  'diff-gone',
  'diff-gone-word',
  'code-success',
  'code-danger',
  'code-inline',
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
  'ansi-bright-black',
  'ansi-bright-red',
  'ansi-bright-green',
  'ansi-bright-yellow',
  'ansi-bright-blue',
  'ansi-bright-magenta',
  'ansi-bright-cyan',
  'ansi-bright-white',
  // Component slot color tokens.
  'message-user-bg',
  'message-user-fg',
  'message-user-border',
  'message-agent-bg',
  'message-agent-fg',
  'message-agent-border',
  'link-underline-color',
  'link-underline-hover-color',
  'link-icon-bg',
  'code-block-header-bg',
  'code-block-header-fg',
  'code-block-border',
  'composer-bg',
  'composer-tray-bg',
  'composer-border',
  'composer-fg',
  'composer-send-bg',
  'composer-send-fg',
  'sidebar-item-fg',
  'sidebar-item-hover-bg',
  'sidebar-item-hover-fg',
  'sidebar-item-active-bg',
  'sidebar-item-active-fg',
  'sidebar-group-fg',
  'tab-track-bg',
  'tab-bg',
  'tab-fg',
  'tab-hover-bg',
  'tab-hover-fg',
  'tab-active-bg',
  'tab-active-fg',
  'tab-indicator',
  'button-secondary-bg',
  'button-secondary-fg',
  'button-secondary-hover-bg',
  'button-outline-bg',
  'button-outline-fg',
  'button-outline-border',
  'button-ghost-fg',
  'button-ghost-hover-bg',
  'button-destructive-bg',
  'button-destructive-fg',
  'switch-off',
  'scrollbar-thumb-hover',
  'scrollbar-thumb-active',
  'scrollbar-track',
  'scrollbar-track-hover',
  'scrollbar-track-active',
  'subagent-bg',
  'subagent-border',
  'subagent-done',
  'subagent-done-bg',
  'subagent-done-border',
  'subagent-stopped',
  'subagent-stopped-bg',
  'subagent-stopped-border',
  'subagent-failed',
  'subagent-failed-bg',
  'subagent-failed-border',
  'status-dot-running',
  'status-dot-active',
  'status-dot-waiting',
  'status-dot-done',
  'status-dot-error',
  'status-dot-warning',
  'status-dot-idle',
  'status-dot-live',
  'status-dot-unread',
  // Embedded renderers: terminal search & scrollbar, Mermaid diagrams, diff overrides, document canvas.
  'terminal-selection-inactive',
  'terminal-scrollbar',
  'terminal-scrollbar-hover',
  'terminal-scrollbar-active',
  'terminal-match',
  'terminal-match-fg',
  'terminal-match-active',
  'terminal-match-active-fg',
  'diagram-node-bg',
  'diagram-node-border',
  'diagram-primary-bg',
  'diagram-primary-border',
  'diagram-primary-ink',
  'diagram-cluster-bg',
  'diagram-edge',
  'diagram-label-bg',
  'diff-bg',
  'diff-modified',
  'diff-gutter-fg',
  'diff-separator-bg',
  'diff-selection-bg',
  'canvas',
  'canvas-ink',
  'comment-mark',
  // Menu bar tray panel.
  'tray-tile-bg',
  'tray-ink',
  'tray-accent',
  'tray-fox',
  'tray-pos',
  'tray-danger',
  'tray-warn-ink',
  // Artifact kinds.
  'kind-web',
  'kind-canvas',
  'kind-document',
  'kind-slides',
  'kind-sheet',
  'kind-diagram',
  // The colors of a diagram artifact's nodes, lanes and edges.
  'diagram-gray-fill',
  'diagram-gray-line',
  'diagram-blue-fill',
  'diagram-blue-line',
  'diagram-green-fill',
  'diagram-green-line',
  'diagram-amber-fill',
  'diagram-amber-line',
  'diagram-red-fill',
  'diagram-red-line',
  'diagram-violet-fill',
  'diagram-violet-line',
  // Bot avatar palettes.
  'bot-avatar-fox-paper',
  'bot-avatar-slate-paper',
  'bot-avatar-sage-paper',
  'bot-avatar-indigo-paper',
  'bot-avatar-amber-paper',
  'bot-avatar-rose-paper',
  'bot-avatar-cyan-paper',
  'bot-avatar-plum-paper',
  // Agent accent dots.
  'agent-teal',
  'agent-violet',
  'agent-amber',
  'agent-rose',
  'agent-green',
  'agent-slate',
  // Project icons and folder icon.
  'project-icon-red',
  'project-icon-orange',
  'project-icon-yellow',
  'project-icon-green',
  'project-icon-blue',
  'project-icon-purple',
  'project-icon-pink',
  'project-icon-slate',
  'project-folder-tab',
  'project-folder-body',
  // Panes, onboarding, composer effort and semantic fills.
  'pane-agent',
  'pane-asks',
  'pane-you',
  'onboarding-sky-top',
  'onboarding-sky-low',
  'composer-ultra-text',
  'destructive-foreground',
  'on-fill',
] as const
export type ThemeToken = (typeof THEME_TOKENS)[number]

const TOKENS: ReadonlySet<string> = new Set(THEME_TOKENS)

export const isThemeToken = (name: string): name is ThemeToken => TOKENS.has(name)

/** Background color tokens that also accept CSS gradients in format 2 themes. */
export const THEME_BACKGROUND_TOKENS = [
  'bg-app',
  'bg-sidebar',
  'bg-surface',
  'bg-subtle',
  'bg-code-inline',
  'bg-code-block',
  'bg-hover',
  'bg-selected',
  'bg-raised',
  'queue-back',
  'tooltip-bg',
  'toast',
  'scrim',
  'viewer-scrim',
] as const satisfies readonly ThemeToken[]

export type ThemeBackgroundToken = (typeof THEME_BACKGROUND_TOKENS)[number]

const BACKGROUND_TOKENS: ReadonlySet<string> = new Set(THEME_BACKGROUND_TOKENS)

export const isThemeBackgroundToken = (name: string): name is ThemeBackgroundToken =>
  BACKGROUND_TOKENS.has(name)

/**
 * Tokens added after themes were first made, or whose built-in value no longer follows another
 * token, each with the token a theme's own palette gives it when the theme leaves it out: an older
 * theme keeps its colors instead of the built-in theme's for these. In order, so one may take
 * another's.
 */
const THEME_FALLBACKS: readonly (readonly [ThemeToken, ThemeToken])[] = [
  ['primary-to', 'primary-from'],
  ['primary-hover-from', 'primary-from'],
  ['primary-hover-to', 'primary-to'],
  ['primary-foreground', 'bg-surface'],
  ['bg-raised', 'bg-surface'],
  ['track', 'border-default'],
  // The theme's orange for text, which reaches 4.5:1 on its pages.
  ['control-on', 'attention'],
  ['switch-on', 'control-on'],
  ['send', 'control-on'],
  ['code-success', 'success'],
  ['code-danger', 'danger'],
  ['code-inline', 'text-primary'],
  ['message-user-bg', 'bg-hover'],
  ['message-user-fg', 'text-primary'],
  ['message-agent-fg', 'text-primary'],
  ['link-underline-color', 'border-strong'],
  ['link-underline-hover-color', 'link-hover'],
  ['code-block-header-fg', 'text-secondary'],
  ['composer-bg', 'bg-surface'],
  ['composer-tray-bg', 'bg-subtle'],
  ['composer-border', 'border-subtle'],
  ['composer-fg', 'text-primary'],
  ['composer-send-bg', 'primary-from'],
  ['composer-send-fg', 'primary-foreground'],
  ['sidebar-item-fg', 'text-secondary'],
  ['sidebar-item-hover-bg', 'bg-hover'],
  ['sidebar-item-hover-fg', 'text-primary'],
  ['sidebar-item-active-bg', 'bg-selected'],
  ['sidebar-item-active-fg', 'text-primary'],
  ['sidebar-group-fg', 'text-disabled'],
  ['tab-track-bg', 'bg-hover'],
  ['tab-fg', 'text-secondary'],
  ['tab-hover-bg', 'bg-hover'],
  ['tab-hover-fg', 'text-primary'],
  ['tab-active-bg', 'bg-app'],
  ['tab-active-fg', 'text-primary'],
  ['tab-indicator', 'text-primary'],
  ['button-secondary-bg', 'bg-subtle'],
  ['button-secondary-fg', 'text-primary'],
  ['button-secondary-hover-bg', 'bg-hover'],
  ['button-outline-bg', 'bg-surface'],
  ['button-outline-fg', 'text-primary'],
  ['button-outline-border', 'border-default'],
  ['button-ghost-fg', 'text-secondary'],
  ['button-ghost-hover-bg', 'bg-hover'],
  ['button-destructive-bg', 'danger'],
  ['button-destructive-fg', 'bg-surface'],
  ['switch-off', 'track'],
  ['scrollbar-thumb-hover', 'scrollbar-thumb'],
  ['scrollbar-thumb-active', 'scrollbar-thumb-hover'],
  ['scrollbar-track-hover', 'bg-hover'],
  ['scrollbar-track-active', 'bg-selected'],
  ['subagent-bg', 'bg-surface'],
  ['subagent-border', 'border-subtle'],
  ['subagent-done', 'success'],
  ['subagent-done-border', 'border-subtle'],
  ['subagent-stopped', 'text-tertiary'],
  ['subagent-stopped-border', 'border-subtle'],
  ['subagent-failed', 'danger'],
  ['subagent-failed-border', 'border-subtle'],
  ['status-dot-running', 'control-on'],
  ['status-dot-active', 'send'],
  ['status-dot-waiting', 'attention-dot'],
  ['status-dot-done', 'success'],
  ['status-dot-error', 'danger'],
  ['status-dot-warning', 'warning'],
  ['status-dot-idle', 'border-strong'],
  ['status-dot-live', 'success'],
  ['status-dot-unread', 'control-on'],
  // Plan limits and usage meters follow semantic palette tokens when omitted.
  ['limit-ok', 'info'],
  ['limit-warn', 'warning'],
  ['limit-bad', 'danger'],
  ['usage-green', 'success'],
  ['usage-blue', 'info'],
  ['usage-orange', 'attention-dot'],
  ['usage-red', 'danger'],
  // Embedded renderers: terminal, diagrams, and diffs.
  ['terminal-background', 'bg-app'],
  ['terminal-foreground', 'text-primary'],
  ['terminal-match-fg', 'text-primary'],
  ['terminal-match-active', 'control-on'],
  ['terminal-match-active-fg', 'terminal-background'],
  ['diagram-node-bg', 'bg-surface'],
  ['diagram-node-border', 'border-default'],
  ['diagram-primary-ink', 'text-primary'],
  ['diagram-cluster-bg', 'bg-subtle'],
  ['diagram-edge', 'border-strong'],
  ['diagram-label-bg', 'bg-app'],
  ['syntax-comment', 'text-tertiary'],
  ['diff-bg', 'bg-code-block'],
  ['diff-modified', 'control-on'],
  ['diff-mod-accent', 'diff-modified'],
  ['diff-gutter-fg', 'syntax-comment'],
  ['diff-separator-bg', 'bg-subtle'],
  ['diff-selection-bg', 'selection'],
  // Menu bar tray panel.
  ['tray-ink', 'text-primary'],
  ['tray-accent', 'control-on'],
  ['tray-fox', 'send'],
  ['tray-pos', 'success'],
  ['tray-danger', 'danger'],
  ['tray-warn-ink', 'warning'],
  // Artifact kinds.
  ['kind-web', 'ansi-cyan'],
  ['kind-canvas', 'ansi-magenta'],
  ['kind-document', 'ansi-blue'],
  ['kind-slides', 'attention'],
  ['kind-sheet', 'success'],
  ['kind-diagram', 'ansi-red'],
  // Bot avatar palettes.
  ['bot-avatar-fox-paper', 'attention-dot'],
  ['bot-avatar-slate-paper', 'text-tertiary'],
  ['bot-avatar-sage-paper', 'ansi-green'],
  ['bot-avatar-indigo-paper', 'ansi-blue'],
  ['bot-avatar-amber-paper', 'ansi-yellow'],
  ['bot-avatar-rose-paper', 'ansi-red'],
  ['bot-avatar-cyan-paper', 'ansi-cyan'],
  ['bot-avatar-plum-paper', 'ansi-magenta'],
  // Agent accent dots.
  ['agent-teal', 'ansi-cyan'],
  ['agent-violet', 'ansi-magenta'],
  ['agent-amber', 'warning'],
  ['agent-rose', 'danger'],
  ['agent-green', 'success'],
  ['agent-slate', 'text-tertiary'],
  // Project icons and folder icon.
  ['project-icon-red', 'ansi-red'],
  ['project-icon-orange', 'attention-dot'],
  ['project-icon-yellow', 'ansi-yellow'],
  ['project-icon-green', 'ansi-green'],
  ['project-icon-blue', 'ansi-blue'],
  ['project-icon-purple', 'ansi-magenta'],
  ['project-icon-pink', 'ansi-bright-magenta'],
  ['project-icon-slate', 'text-tertiary'],
  ['project-folder-tab', 'ansi-blue'],
  // Panes, composer effort and semantic fills.
  ['pane-agent', 'send'],
  ['pane-asks', 'merged'],
  ['pane-you', 'info'],
  ['composer-ultra-text', 'ansi-magenta'],
  ['destructive-foreground', 'bg-surface'],
]

const TOAST_SURFACE_FALLBACKS: readonly (readonly [ThemeToken, ThemeToken])[] = [
  ['toast', 'bg-surface'],
  ['toast-foreground', 'text-primary'],
  ['toast-success', 'success'],
  ['toast-warning', 'warning'],
  ['toast-info', 'info'],
  ['toast-muted', 'text-tertiary'],
]

const hasColorValue = (colors: ThemeColors, token: ThemeToken): boolean => {
  const value = colors[token]
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * The tokens a theme's variant leaves out that take another from its palette, each with the
 * token it takes; only where the variant sets that one, or it takes one in turn.
 */
export function themeFallbacks(colors: ThemeColors): [ThemeToken, ThemeToken][] {
  const taken = new Set<ThemeToken>()
  const base = THEME_FALLBACKS.flatMap(([token, from]) => {
    if (hasColorValue(colors, token) || (!hasColorValue(colors, from) && !taken.has(from))) {
      return []
    }
    taken.add(token)
    return [[token, from] as [ThemeToken, ThemeToken]]
  })
  // Derive toast-* from the theme's surface palette only when the theme sets bg-surface and
  // leaves `toast` unset, so custom dark toasts and minimal themes never mix opposite polarities.
  if (!hasColorValue(colors, 'toast') && hasColorValue(colors, 'bg-surface')) {
    for (const [token, from] of TOAST_SURFACE_FALLBACKS) {
      if (hasColorValue(colors, token) || (!hasColorValue(colors, from) && !taken.has(from))) {
        continue
      }
      taken.add(token)
      base.push([token, from])
    }
  }
  return base
}

/** The tokens a theme's tile draws, which the catalog's index carries for each theme. */
export const PREVIEW_TOKENS = [
  'bg-app',
  'bg-sidebar',
  'bg-surface',
  'bg-subtle',
  'bg-selected',
  'border-default',
  'border-subtle',
  'border-strong',
  'primary-from',
  'primary-to',
  'primary-foreground',
] as const satisfies readonly ThemeToken[]

/** What a listing's summary gives besides, for its picture: the accent, the text and the code. */
export const LISTING_PREVIEW_TOKENS = [
  'send',
  'text-primary',
  'bg-code-block',
] as const satisfies readonly ThemeToken[]

/**
 * The text a theme may choose a face for, and the faces Kettu ships for each; `system` is the
 * platform's own. Code takes only fixed-width faces.
 */
export const THEME_FONTS = {
  ui: ['system', 'inter', 'source-serif-4', 'jetbrains-mono'],
  prose: ['system', 'inter', 'source-serif-4', 'jetbrains-mono'],
  code: ['system', 'jetbrains-mono'],
} as const
export type ThemeFontRole = keyof typeof THEME_FONTS
export const THEME_FONT_ROLES = Object.keys(THEME_FONTS) as ThemeFontRole[]
const BUNDLED_HEADING_FONTS: readonly string[] = THEME_FONTS.ui

export interface ThemeFontFace {
  family: string
  /** Package-relative font path under `assets/` (`.woff2`, `.ttf`, or `.otf`). */
  src: string
  weight?: string
  style?: 'normal' | 'italic' | 'oblique'
}

export type ThemeFonts = {
  [Role in ThemeFontRole]?: string
} & {
  heading?: string
  faces?: ThemeFontFace[]
}

const isFontRole = (name: string): name is ThemeFontRole => Object.hasOwn(THEME_FONTS, name)

/** Whether `face` is one of the bundled faces the role can take. */
export function isThemeFont(role: ThemeFontRole, face: unknown): boolean {
  return (THEME_FONTS[role] as readonly unknown[]).includes(face)
}

export const THEME_BACKGROUND_REGIONS = ['window', 'sidebar', 'thread', 'composer'] as const
export type ThemeBackgroundRegion = (typeof THEME_BACKGROUND_REGIONS)[number]
const BACKGROUND_REGIONS: ReadonlySet<string> = new Set(THEME_BACKGROUND_REGIONS)

export const THEME_BACKGROUND_FITS = ['cover', 'contain', 'fill', 'tile'] as const
export type ThemeBackgroundFit = (typeof THEME_BACKGROUND_FITS)[number]
const BACKGROUND_FITS: ReadonlySet<string> = new Set(THEME_BACKGROUND_FITS)

export const THEME_WINDOW_MATERIALS = [
  'none',
  'acrylic',
  'mica',
  'vibrancy',
  'sidebar',
  'under-window',
  'hud',
] as const
export type ThemeWindowMaterial = (typeof THEME_WINDOW_MATERIALS)[number]
const WINDOW_MATERIALS: ReadonlySet<string> = new Set(THEME_WINDOW_MATERIALS)

export interface ThemeBackground {
  /** Package-relative image or video path under `assets/`. */
  src: string
  fit?: ThemeBackgroundFit
  position?: string
  overlay?: string
  overlayOpacity?: number
  blur?: number
  opacity?: number
}

export type ThemeBackgrounds = Partial<Record<ThemeBackgroundRegion, ThemeBackground>>

export interface ThemeWindowStyle {
  material?: ThemeWindowMaterial
  opacity?: number
}

export interface ThemeIcons {
  app?: string
  tray?: string
  ui?: Record<string, string>
  files?: Record<string, string>
  folders?: Record<string, string>
}

export type ThemeSounds = Partial<Record<NotificationSoundScenario, string>>

export type ThemeColors = Partial<Record<ThemeToken, string>>
export type ThemeValueTokens = Record<string, number | string>

/** Single-language string or locale map (`{ en, 'zh-CN', ... }`) for theme option copy. */
export type ThemeLocalizedText = string | Readonly<Record<string, string>>

export interface ThemeOptionBackgroundPatch {
  src?: string
  fit?: ThemeBackgroundFit
  position?: string
  overlay?: string | null
  overlayOpacity?: number
  blur?: number
  opacity?: number
}

export type ThemeOptionBackgroundsPatch = Partial<
  Record<ThemeBackgroundRegion, ThemeOptionBackgroundPatch | null>
>

export interface ThemeOptionVariantPatch {
  colors?: ThemeColors
  tokens?: ThemeValueTokens
  code?: string | null
  backgrounds?: ThemeOptionBackgroundsPatch
  window?: ThemeWindowStyle | null
}

/** Declarative, script-free patch applied when a theme option choice or toggle branch is active. */
export interface ThemeOptionPatch {
  fonts?: ThemeFonts
  tokens?: ThemeValueTokens
  backgrounds?: ThemeOptionBackgroundsPatch
  window?: ThemeWindowStyle | null
  light?: ThemeOptionVariantPatch
  dark?: ThemeOptionVariantPatch
}

export type ThemeOptionSwatch = string | { light: string; dark: string }

export interface ThemeOptionChoice {
  value: string
  label: ThemeLocalizedText
  swatch?: ThemeOptionSwatch
  patch?: ThemeOptionPatch
}

export interface ThemeChoiceOption {
  id: string
  type: 'choice'
  label: ThemeLocalizedText
  description?: ThemeLocalizedText
  default: string
  choices: ThemeOptionChoice[]
}

export interface ThemeToggleOption {
  id: string
  type: 'toggle'
  label: ThemeLocalizedText
  description?: ThemeLocalizedText
  default: boolean
  whenTrue?: ThemeOptionPatch
  whenFalse?: ThemeOptionPatch
}

export type ThemeRangeTarget =
  | `tokens.${string}`
  | `backgrounds.${ThemeBackgroundRegion}.${'overlayOpacity' | 'opacity' | 'blur'}`
  | 'window.opacity'

export interface ThemeRangeOption {
  id: string
  type: 'range'
  label: ThemeLocalizedText
  description?: ThemeLocalizedText
  default: number
  min: number
  max: number
  step?: number
  unit?: string
  target: ThemeRangeTarget
}

export type ThemeOption = ThemeChoiceOption | ThemeToggleOption | ThemeRangeOption
export type ThemeOptionValue = string | boolean | number
export type ThemeOptionValues = Record<string, ThemeOptionValue>

export const THEME_MAX_OPTIONS = 8
export const THEME_MAX_OPTION_CHOICES = 12
export const THEME_OPTION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/
export const THEME_OPTION_VALUE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/

/** Resolves localized theme option text for the active UI locale. */
export function resolveThemeLocalizedText(
  text: ThemeLocalizedText | undefined,
  locale: string,
): string {
  if (!text) return ''
  if (typeof text === 'string') return text
  const exact = text[locale]
  if (exact) return exact
  const normalized = locale.replace(/_/g, '-')
  if (text[normalized]) return text[normalized]!
  const lang = normalized.split('-')[0]?.toLowerCase()
  if (lang) {
    if (text[lang]) return text[lang]!
    const prefix = `${lang}-`
    for (const [key, val] of Object.entries(text)) {
      if (key.replace(/_/g, '-').toLowerCase().startsWith(prefix) && val) return val
    }
  }
  return text['en'] ?? text['zh-CN'] ?? Object.values(text).find((v) => Boolean(v)) ?? ''
}

/** Safety bounds for a declarative `range` option target, or null when the target is unsupported. */
export function themeOptionRangeBounds(
  target: string,
  valueTokens: Readonly<Record<string, ThemeTokenSpec>> = THEME_VALUE_TOKENS,
): { min: number; max: number } | null {
  if (target === 'window.opacity') return { min: 0.2, max: 1 }
  if (target.startsWith('tokens.')) {
    const token = target.slice('tokens.'.length)
    const spec = valueTokens[token]
    if (!spec || (spec.kind !== 'length' && spec.kind !== 'number')) return null
    return { min: spec.min, max: spec.max }
  }
  if (target.startsWith('backgrounds.')) {
    const parts = target.split('.')
    if (parts.length !== 3) return null
    const [, region, prop] = parts
    if (!BACKGROUND_REGIONS.has(region!)) return null
    if (prop === 'overlayOpacity' || prop === 'opacity') return { min: 0, max: 1 }
    if (prop === 'blur') return { min: 0, max: 64 }
  }
  return null
}

function patchIsDesktopOnly(patch: ThemeOptionPatch | undefined): boolean {
  if (!patch) return false
  let hasAny = false
  const isDesktopToken = (token: string): boolean => token.startsWith('blur-')
  if (patch.fonts && Object.keys(patch.fonts).length > 0) return false
  if (patch.backgrounds && Object.keys(patch.backgrounds).length > 0) return false
  if (patch.tokens) {
    const keys = Object.keys(patch.tokens)
    if (keys.length > 0) {
      hasAny = true
      if (keys.some((k) => !isDesktopToken(k))) return false
    }
  }
  if (patch.window !== undefined) hasAny = true
  for (const mode of THEME_MODES) {
    const variant = patch[mode]
    if (!variant) continue
    if (variant.colors && Object.keys(variant.colors).length > 0) return false
    if (variant.code !== undefined) return false
    if (variant.backgrounds && Object.keys(variant.backgrounds).length > 0) return false
    if (variant.tokens) {
      const keys = Object.keys(variant.tokens)
      if (keys.length > 0) {
        hasAny = true
        if (keys.some((k) => !isDesktopToken(k))) return false
      }
    }
    if (variant.window !== undefined) hasAny = true
  }
  return hasAny
}

/** True when an option only affects desktop-only surfaces (such as window translucency or blur). */
export function themeOptionIsDesktopOnly(option: ThemeOption): boolean {
  if (option.type === 'range') {
    return option.target === 'window.opacity' || option.target.startsWith('tokens.blur-')
  }
  if (option.type === 'toggle') {
    const patches = [option.whenTrue, option.whenFalse].filter(Boolean) as ThemeOptionPatch[]
    return patches.length > 0 && patches.every(patchIsDesktopOnly)
  }
  const patches = option.choices.map((c) => c.patch).filter(Boolean) as ThemeOptionPatch[]
  return patches.length > 0 && patches.every(patchIsDesktopOnly)
}

export interface ThemeVariant {
  colors: ThemeColors
  tokens?: ThemeValueTokens
  /** A bundled Shiki theme name or, in format 2, a package code theme path under `assets/`. */
  code?: string
  backgrounds?: ThemeBackgrounds
  window?: ThemeWindowStyle
  icons?: ThemeIcons
}

export interface Theme {
  format?: 1 | 2
  name: string
  author?: string
  version?: string
  license?: string
  description?: string
  /** Package-relative preview image path under `assets/`; read as the image of the theme's own mode. */
  preview?: string
  /** Name and description by language: `{ "zh-CN": { "name": "…", "description": "…" } }`. */
  locales?: Record<string, { name?: string; description?: string }>
  /** Package-relative preview images under `assets/`, one per color mode. */
  previews?: Partial<Record<ThemeMode, string>>
  /** Shared by both variants; a role left out keeps the built-in theme's face. */
  fonts?: ThemeFonts
  tokens?: ThemeValueTokens
  backgrounds?: ThemeBackgrounds
  window?: ThemeWindowStyle
  icons?: ThemeIcons
  sounds?: ThemeSounds
  /** Declarative user-facing theme options (format 2). */
  options?: ThemeOption[]
  /** How groups of the interface are arranged; the user's own arrangement wins. */
  layout?: ThemeLayout
  /** The oldest Kettu this theme works with. */
  minKettuVersion?: string
  light?: ThemeVariant
  dark?: ThemeVariant
}

/** Mode a single-mode theme pins while chosen, or null when the theme supplies both modes. */
export function themePinnedMode(theme: Theme | null): ThemeMode | null {
  if (!theme) return null
  if (theme.light && !theme.dark) return 'light'
  if (theme.dark && !theme.light) return 'dark'
  return null
}

/**
 * The package preview image to show for `mode`: that mode's `previews` entry, a single-mode
 * theme's own image, then the older single `preview`; null when the theme ships none, so the
 * caller renders the real interface instead.
 */
export function themePreviewAsset(theme: Theme | null, mode: ThemeMode): string | null {
  if (!theme) return null
  const own = themePinnedMode(theme)
  return (
    theme.previews?.[mode] ?? (own ? theme.previews?.[own] : undefined) ?? theme.preview ?? null
  )
}

/** The variant for `mode`, falling back to the single variant a single-mode theme defines. */
export function themeVariant(theme: Theme | null, mode: ThemeMode): ThemeVariant | undefined {
  if (!theme) return undefined
  return theme[mode] ?? theme.light ?? theme.dark
}

/** Merges shared and variant-level backgrounds for `mode`, with variant winning per region. */
export function resolveThemeBackgrounds(
  theme: Theme | null,
  mode: ThemeMode,
): ThemeBackgrounds | undefined {
  if (!theme) return undefined
  const variant = themeVariant(theme, mode)
  const shared = theme.backgrounds
  const own = variant?.backgrounds
  if (!shared && !own) return undefined
  return { ...shared, ...own }
}

/** Merges shared and variant-level window material/opacity for `mode`. */
export function resolveThemeWindow(
  theme: Theme | null,
  mode: ThemeMode,
): ThemeWindowStyle | undefined {
  if (!theme) return undefined
  const variant = themeVariant(theme, mode)
  const shared = theme.window
  const own = variant?.window
  if (!shared && !own) return undefined
  return { ...shared, ...own }
}

/** Merges shared and variant-level icon overrides for `mode`. */
export function resolveThemeIcons(theme: Theme | null, mode: ThemeMode): ThemeIcons | undefined {
  if (!theme) return undefined
  const variant = themeVariant(theme, mode)
  const shared = theme.icons
  const own = variant?.icons
  if (!shared && !own) return undefined
  const ui = shared?.ui || own?.ui ? { ...shared?.ui, ...own?.ui } : undefined
  const files = shared?.files || own?.files ? { ...shared?.files, ...own?.files } : undefined
  const folders =
    shared?.folders || own?.folders ? { ...shared?.folders, ...own?.folders } : undefined
  return {
    ...(shared?.app || own?.app ? { app: own?.app ?? shared?.app } : {}),
    ...(shared?.tray || own?.tray ? { tray: own?.tray ?? shared?.tray } : {}),
    ...(ui ? { ui } : {}),
    ...(files ? { files } : {}),
    ...(folders ? { folders } : {}),
  }
}

/** Serializes a parsed Theme back to a valid JSON manifest file with `kettuTheme`. */
export function serializeThemeManifest(theme: Theme): string {
  const { format, ...rest } = theme
  return `${JSON.stringify({ kettuTheme: format ?? THEME_FORMAT, ...rest }, null, 2)}\n`
}

export interface ThemeErrorLocation {
  file?: string
  line?: number
}

export type ThemeFileError =
  | ({ code: 'too-large' } & ThemeErrorLocation)
  | ({ code: 'file-too-large' } & ThemeErrorLocation)
  | ({ code: 'not-json' } & ThemeErrorLocation)
  | ({ code: 'not-theme' } & ThemeErrorLocation)
  | ({ code: 'not-package' } & ThemeErrorLocation)
  | ({ code: 'newer-format' } & ThemeErrorLocation)
  // `version`: the Kettu the theme asks for.
  | ({ code: 'newer-kettu'; version: string } & ThemeErrorLocation)
  | ({ code: 'reserved-name' } & ThemeErrorLocation)
  | ({ code: 'missing-variant'; variant: ThemeMode } & ThemeErrorLocation)
  // `path` names the field, such as `version` or `dark.code`.
  | ({ code: 'invalid-field'; path: string } & ThemeErrorLocation)
  | ({ code: 'invalid-color'; path: string } & ThemeErrorLocation)
  | ({ code: 'unsafe-path' } & ThemeErrorLocation)
  | ({ code: 'disallowed-file' } & ThemeErrorLocation)
  | ({ code: 'invalid-asset' } & ThemeErrorLocation)
  | ({ code: 'invalid-font' } & ThemeErrorLocation)
  | ({ code: 'unsafe-svg' } & ThemeErrorLocation)
  | ({ code: 'missing-asset'; asset: string } & ThemeErrorLocation)
  | ({ code: 'css-syntax' } & ThemeErrorLocation)
  | ({ code: 'css-import' } & ThemeErrorLocation)
  | ({ code: 'css-at-rule'; rule: string } & ThemeErrorLocation)
  | ({ code: 'css-url' } & ThemeErrorLocation)
  /** Only from hosts before 0.1.98, which refused text in `content`. */
  | ({ code: 'css-content' } & ThemeErrorLocation)

export interface ThemeAssetRef {
  asset: string
  kinds: readonly ThemeAssetKind[]
  path: string
  line: number
}

export interface ParseThemeOptions {
  file?: string
  valueTokens?: Readonly<Record<string, ThemeTokenSpec>>
}

export type ThemeFileResult =
  | { ok: true; theme: Theme; ignored: string[]; assetRefs: ThemeAssetRef[] }
  | { ok: false; error: ThemeFileError }

/** Mix parts that can either follow the chosen theme or take that whole part from another. */
export const THEME_MIX_PARTS = ['backgrounds', 'fileIcons', 'sounds', 'code'] as const
export type ThemeMixPart = (typeof THEME_MIX_PARTS)[number]
export type ThemeMix = Partial<Record<ThemeMixPart, string>> & {
  appIcon?: boolean
  trayIcon?: boolean
}

/** Marketplace origin recorded for a theme installed from the Kettu Marketplace. */
export interface ThemeMarketplaceSource {
  listingId: string
  version: string
  handle?: string
  official?: boolean
}

/** GitHub repository origin recorded for a theme installed from a GitHub URL. */
export interface ThemeGithubSource {
  url: string
  repo: string
  ref?: string
  subpath?: string
  commit?: string
}

/** An installed theme, as main reads it from the themes folder. */
export interface InstalledTheme {
  id: string
  theme: Theme
  /** What the file holds that this version does not use, such as `dark.colors.bg-ap`. */
  ignored: string[]
  /** Legacy catalog version for themes installed before Marketplace themes. */
  catalog?: string
  /** Marketplace listing this theme came from; absent for file or plugin themes. */
  marketplace?: ThemeMarketplaceSource
  /** GitHub repository this theme came from; absent for file, Marketplace or plugin themes. */
  github?: ThemeGithubSource
  /** The plugin that brings it, which it leaves with; none for a theme installed from a file. */
  plugin?: { id: string; title: string }
  /** True when this theme package includes a validated `theme.css`. */
  hasCss?: boolean
  /** Parts of the interface this theme draws with its own templates. */
  components?: ComponentId[]
  /** Components that do not read, so Kettu draws them itself. */
  componentProblems?: ThemeComponentProblem[]
  /** What its author should put right in components that Kettu draws all the same. */
  componentNotes?: ThemeComponentNote[]
  /** Validated relative paths of assets in `assets/`. */
  assets?: string[]
  /** How often its files changed on disk since Kettu first read them; clients then read them anew. */
  edits?: number
}

export type ThemeLoadFailure =
  { code: 'missing' } | { code: 'unreadable' } | { code: 'invalid'; error: ThemeFileError }

/** A plugin-provided theme that failed validation, kept visible instead of only logged. */
export interface FailedPluginTheme {
  id: string
  plugin: { id: string; title: string }
  failure: ThemeLoadFailure
}

export interface ThemeSafeModeState {
  active: boolean
  reason: 'flag' | 'shortcut' | 'crash' | 'hang'
  themeId?: string
  themeName?: string
}

export interface ThemesState {
  /** By name. */
  installed: InstalledTheme[]
  /** The setting: an installed theme's id, or BUILTIN_THEME_ID. */
  chosen: string
  /** Set when the chosen theme could not load, so the built-in theme shows instead. */
  failed: {
    id: string
    failure: ThemeLoadFailure
    marketplace?: ThemeMarketplaceSource
  } | null
  /** Plugin themes that failed validation, shown so broken plugin themes are not silently hidden. */
  failedPlugins?: FailedPluginTheme[]
  /** Active when started in safe mode or after recovering from a crashing/hanging theme. */
  safeMode?: ThemeSafeModeState | null
  /** Per-theme user tweaks keyed by theme id (including `kettu` for the built-in theme). */
  tweaks?: Record<string, ThemeTweakRecord>
}

export type ThemeInstallResult =
  | { status: 'cancelled' }
  | { status: 'installed'; id: string; ignored: string[] }
  // `token` names the checked package for `themes:replace`, once the user agrees.
  | { status: 'conflict'; token: string; name: string; installedName: string }
  | { status: 'failed'; file: string; error: ThemeFileError | { code: 'unreadable' } }

/** Why installing or updating a theme from the Marketplace failed. */
export type ThemeMarketplaceInstallError =
  | ThemeFileError
  | { code: 'unreachable' }
  | { code: 'mismatch' }
  | { code: 'cloud-off' }
  | { code: 'not-found' }
  | { code: 'taken-down' }
  | { code: 'signed-out' }

export type ThemeMarketplaceInstallResult =
  | { status: 'installed'; id: string; ignored: string[] }
  | { status: 'conflict'; token: string; name: string; installedName: string }
  | { status: 'failed'; error: ThemeMarketplaceInstallError }

/** Whether a parsed theme supplies the given Mix part. */
export function themeHasMixPart(theme: Theme, part: ThemeMixPart): boolean {
  switch (part) {
    case 'backgrounds':
      return Boolean(
        (theme.backgrounds && Object.keys(theme.backgrounds).length > 0) ||
        (theme.light?.backgrounds && Object.keys(theme.light.backgrounds).length > 0) ||
        (theme.dark?.backgrounds && Object.keys(theme.dark.backgrounds).length > 0),
      )
    case 'fileIcons': {
      const hasFileIcons = (icons: ThemeIcons | undefined): boolean =>
        Boolean(
          (icons?.files && Object.keys(icons.files).length > 0) ||
          (icons?.folders && Object.keys(icons.folders).length > 0),
        )
      return (
        hasFileIcons(theme.icons) ||
        hasFileIcons(theme.light?.icons) ||
        hasFileIcons(theme.dark?.icons)
      )
    }
    case 'sounds':
      return Boolean(theme.sounds && Object.keys(theme.sounds).length > 0)
    case 'code': {
      const hasSyntax = (colors: ThemeColors | undefined): boolean =>
        Boolean(colors && Object.keys(colors).some((k) => k.startsWith('syntax-')))
      return Boolean(
        theme.light?.code ||
        theme.dark?.code ||
        hasSyntax(theme.light?.colors) ||
        hasSyntax(theme.dark?.colors),
      )
    }
  }
}

const MAX_NAME = 64
const MAX_AUTHOR = 100
const MAX_VERSION = 32
const MAX_LICENSE = 64
const MAX_DESCRIPTION = 280
const MAX_COLOR = 100
const MAX_GRADIENT = 512
const MAX_SHADOW = 512
const MAX_SLUG = 48
const MAX_IGNORED = 50
const UTF8_ENCODER = new TextEncoder()
const MAX_FONT_FACES = 16
const MAX_ICON_MAP = 256
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
export const THEME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const CODE_THEME = /^[a-z0-9-]{1,64}$/
const FONT_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/
const ICON_KEY = /^[A-Za-z0-9._-]{1,64}$/
const FONT_STYLES: ReadonlySet<string> = new Set(['normal', 'italic', 'oblique'])
const SOUND_SCENARIOS: ReadonlySet<string> = new Set(NOTIFICATION_SOUND_SCENARIOS)
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
const PX_LENGTH = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))px$/i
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

const TOP_KEYS_V1 = new Set([
  'kettuTheme',
  'name',
  'author',
  'version',
  'locales',
  'fonts',
  'light',
  'dark',
])
const TOP_KEYS_V2 = new Set([
  'kettuTheme',
  'name',
  'author',
  'version',
  'license',
  'description',
  'preview',
  'locales',
  'previews',
  'fonts',
  'tokens',
  'backgrounds',
  'window',
  'icons',
  'sounds',
  'options',
  'layout',
  'minKettuVersion',
  'light',
  'dark',
])
const KETTU_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const OPTION_BASE_KEYS = new Set([
  'id',
  'type',
  'label',
  'description',
  'default',
  'choices',
  'whenTrue',
  'whenFalse',
  'min',
  'max',
  'step',
  'unit',
  'target',
])
const OPTION_CHOICE_KEYS = new Set(['value', 'label', 'swatch', 'patch'])
const OPTION_PATCH_KEYS = new Set(['fonts', 'tokens', 'backgrounds', 'window', 'light', 'dark'])
const OPTION_VARIANT_PATCH_KEYS = new Set(['colors', 'tokens', 'code', 'backgrounds', 'window'])
const LOCALE_KEY = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/
const MAX_OPTION_LABEL = 64
const MAX_OPTION_DESCRIPTION = 160
const MAX_OPTION_UNIT = 8
const MAX_OPTION_LOCALES = 16
const VARIANT_KEYS_V1 = new Set(['colors', 'code'])
const VARIANT_KEYS_V2 = new Set(['colors', 'tokens', 'code', 'backgrounds', 'window', 'icons'])
const BG_KEYS = new Set(['src', 'fit', 'position', 'overlay', 'overlayOpacity', 'blur', 'opacity'])
const WINDOW_KEYS = new Set(['material', 'opacity'])
const ICON_KEYS = new Set(['app', 'tray', 'ui', 'files', 'folders'])
const FONT_FACE_KEYS = new Set(['family', 'src', 'weight', 'style'])
const IMAGE_KINDS: readonly ThemeAssetKind[] = ['image', 'svg']
const BG_ASSET_KINDS: readonly ThemeAssetKind[] = ['image', 'svg', 'video']
const FONT_KINDS: readonly ThemeAssetKind[] = ['font']
const AUDIO_KINDS: readonly ThemeAssetKind[] = ['audio']
const CODE_KINDS: readonly ThemeAssetKind[] = ['code']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Trimmed text of 1 to `max` characters without control characters, or null. */
export function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max && !CONTROL.test(trimmed) ? trimmed : null
}

/** A theme's name, author or version as the file format takes it, trimmed; null when it fails. */
export function themeField(field: 'name' | 'author' | 'version', value: unknown): string | null {
  const found = plainText(
    value,
    { name: MAX_NAME, author: MAX_AUTHOR, version: MAX_VERSION }[field],
  )
  return found !== null && (field !== 'version' || VERSION.test(found)) ? found : null
}

/**
 * The id a theme's name gives: ASCII letters and digits in lowercase, other runs a dash. Empty when
 * nothing is left, for main to replace with a hash of the name.
 */
export function themeSlug(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '')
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

function splitTopLevelCommas(input: string): string[] | null {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '(') {
      depth++
      if (depth > 1) return null
    } else if (ch === ')') {
      depth--
      if (depth < 0) return null
    } else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  if (depth !== 0) return null
  parts.push(input.slice(start).trim())
  return parts
}

function splitTopLevelSpaces(input: string): string[] | null {
  const tokens: string[] = []
  let depth = 0
  let start = -1
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (ch === '(') {
      if (start < 0) start = i
      depth++
      if (depth > 1) return null
    } else if (ch === ')') {
      depth--
      if (depth < 0) return null
    } else if (/\s/.test(ch) && depth === 0) {
      if (start >= 0) {
        tokens.push(input.slice(start, i))
        start = -1
      }
    } else if (start < 0) {
      start = i
    }
  }
  if (depth !== 0) return null
  if (start >= 0) tokens.push(input.slice(start))
  return tokens
}

const ANGLE_TOKEN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:deg|rad|grad|turn)$/i
const STOP_POS_LINEAR = /^(?:0|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:%|px))$/i
const STOP_POS_CONIC = /^(?:0|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:%|deg|rad|grad|turn))$/i
const HORIZONTAL_SIDE = new Set(['left', 'right'])
const VERTICAL_SIDE = new Set(['top', 'bottom'])
const RADIAL_SHAPE = new Set(['circle', 'ellipse'])
const RADIAL_EXTENT = new Set([
  'closest-side',
  'closest-corner',
  'farthest-side',
  'farthest-corner',
])
const RADIAL_POS_KEYWORD = new Set(['left', 'center', 'right', 'top', 'bottom'])

function isValidAtPosition(tokens: string[]): boolean {
  if (tokens.length < 1 || tokens.length > 2) return false
  return tokens.every((tok) => RADIAL_POS_KEYWORD.has(tok) || STOP_POS_LINEAR.test(tok))
}

function isValidGradientLead(kind: 'linear' | 'radial' | 'conic', raw: string): boolean {
  const tokens = splitTopLevelSpaces(raw.toLowerCase())
  if (!tokens || tokens.length === 0) return false
  if (kind === 'linear') {
    if (tokens.length === 1) return tokens[0] === '0' || ANGLE_TOKEN.test(tokens[0]!)
    if (tokens[0] !== 'to' || tokens.length > 3) return false
    if (tokens.length === 2) {
      return HORIZONTAL_SIDE.has(tokens[1]!) || VERTICAL_SIDE.has(tokens[1]!)
    }
    const [, a, b] = tokens
    return (
      (HORIZONTAL_SIDE.has(a!) && VERTICAL_SIDE.has(b!)) ||
      (VERTICAL_SIDE.has(a!) && HORIZONTAL_SIDE.has(b!))
    )
  }
  if (kind === 'radial') {
    const atIndex = tokens.indexOf('at')
    const head = atIndex >= 0 ? tokens.slice(0, atIndex) : tokens
    if (atIndex >= 0 && !isValidAtPosition(tokens.slice(atIndex + 1))) return false
    if (head.length === 0) return atIndex === 0
    if (head.length > 2) return false
    let sawShape = false
    let sawExtent = false
    for (const tok of head) {
      if (RADIAL_SHAPE.has(tok) && !sawShape) sawShape = true
      else if (RADIAL_EXTENT.has(tok) && !sawExtent) sawExtent = true
      else return false
    }
    return true
  }
  // conic
  let i = 0
  if (tokens[i] === 'from') {
    i++
    if (!tokens[i] || !(tokens[i] === '0' || ANGLE_TOKEN.test(tokens[i]!))) return false
    i++
  }
  if (tokens[i] === 'at') {
    if (!isValidAtPosition(tokens.slice(i + 1))) return false
    return true
  }
  return i > 0 && i === tokens.length
}

function parseGradientStop(raw: string, conic: boolean): Rgba | null {
  const tokens = splitTopLevelSpaces(raw)
  if (!tokens || tokens.length < 1 || tokens.length > 3) return null
  const color = parseColor(tokens[0]!)
  if (!color) return null
  const posRe = conic ? STOP_POS_CONIC : STOP_POS_LINEAR
  for (let i = 1; i < tokens.length; i++) {
    if (!posRe.test(tokens[i]!)) return null
  }
  return color
}

/** Returns parsed gradient stop colors in order, or null when the gradient is invalid. */
function parseGradientStops(value: string): Rgba[] | null {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_GRADIENT) return null
  if (/[;{}\\]|\/\*|url\s*\(|var\s*\(/i.test(trimmed)) return null
  const match = /^((?:repeating-)?(linear|radial|conic)-gradient)\(([\s\S]+)\)$/i.exec(trimmed)
  if (!match) return null
  const kind = match[2]!.toLowerCase() as 'linear' | 'radial' | 'conic'
  const args = splitTopLevelCommas(match[3]!)
  if (!args || args.length < 2 || args.some((part) => part.length === 0)) return null
  const conic = kind === 'conic'
  let startIndex = 0
  const firstColor = parseGradientStop(args[0]!, conic)
  if (!firstColor) {
    if (!isValidGradientLead(kind, args[0]!)) return null
    startIndex = 1
  }
  const stops = args.slice(startIndex)
  if (stops.length < 2) return null
  const colors: Rgba[] = []
  for (const stop of stops) {
    const color = parseGradientStop(stop, conic)
    if (!color) return null
    colors.push(color)
  }
  return colors
}

/**
 * Checks a safe CSS gradient (`linear-gradient`, `radial-gradient`, `conic-gradient` and their
 * repeating forms) whose stops all pass `parseColor`. Returns the first stop color or null.
 */
export function gradientFallbackColor(value: string): Rgba | null {
  return parseGradientStops(value)?.[0] ?? null
}

/** Returns true when a valid CSS gradient contains any stop with alpha < 1. */
export function gradientHasAlpha(value: string): boolean {
  const stops = parseGradientStops(value)
  return stops !== null && stops.some((stop) => stop.a < 1)
}

/** Returns a trimmed safe gradient string, or null when the value is not an allowed gradient. */
export function parseGradient(value: string): string | null {
  return gradientFallbackColor(value) ? value.trim() : null
}

function formatShadowLayer(
  x: number,
  y: number,
  blur: number,
  spread: number | undefined,
  color: string,
  inset: boolean,
): string {
  const cx = clampRange(x, -64, 64)
  const cy = clampRange(y, -64, 64)
  const cb = clampRange(blur, 0, 128)
  const parts = [
    ...(inset ? ['inset'] : []),
    `${cx}px`,
    `${cy}px`,
    `${cb}px`,
    ...(spread !== undefined ? [`${clampRange(spread, -64, 64)}px`] : []),
    color.trim(),
  ]
  return parts.join(' ')
}

function parseShadowObject(raw: unknown): string | null {
  if (!isRecord(raw)) return null
  const x = parseLengthPx(raw['x'])
  const y = parseLengthPx(raw['y'])
  const blur = parseLengthPx(raw['blur'])
  if (x === null || y === null || blur === null) return null
  let spread: number | undefined
  if (raw['spread'] !== undefined) {
    const parsedSpread = parseLengthPx(raw['spread'])
    if (parsedSpread === null) return null
    spread = parsedSpread
  }
  const color = raw['color']
  if (typeof color !== 'string' || color.length > MAX_COLOR || parseColor(color) === null) {
    return null
  }
  let inset = false
  if (raw['inset'] !== undefined) {
    if (typeof raw['inset'] !== 'boolean') return null
    inset = raw['inset']
  }
  return formatShadowLayer(x, y, blur, spread, color, inset)
}

function parseShadowStringLayer(layer: string): string | null {
  const tokens = splitTopLevelSpaces(layer)
  if (!tokens || tokens.length < 3 || tokens.length > 6) return null
  let inset = false
  const lengths: number[] = []
  let color: string | null = null
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'inset') {
      if (inset) return null
      inset = true
      continue
    }
    const px = parseLengthPx(token)
    if (px !== null) {
      if (lengths.length >= 4) return null
      lengths.push(px)
      continue
    }
    if (color === null && token.length <= MAX_COLOR && parseColor(token) !== null) {
      color = token
      continue
    }
    return null
  }
  if (lengths.length < 2 || color === null) return null
  const [x, y, blur = 0, spread] = lengths
  return formatShadowLayer(x!, y!, blur, spread, color, inset)
}

/**
 * Parses a shadow token value: `none`, a safe CSS box-shadow string, or a structured shadow object
 * (or array of up to 4 layers) with `{ x, y, blur, spread?, color, inset? }`.
 */
export function parseThemeShadow(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_SHADOW) return null
    if (trimmed.toLowerCase() === 'none') return 'none'
    if (/[;{}\\]|\/\*|url\s*\(|var\s*\(/i.test(trimmed)) return null
    const layers = splitTopLevelCommas(trimmed)
    if (!layers || layers.length === 0 || layers.length > 4) return null
    const formatted: string[] = []
    for (const layer of layers) {
      const parsed = parseShadowStringLayer(layer)
      if (!parsed) return null
      formatted.push(parsed)
    }
    return formatted.join(', ')
  }
  if (Array.isArray(value)) {
    if (value.length === 0 || value.length > 4) return null
    const formatted: string[] = []
    for (const item of value) {
      const parsed = parseShadowObject(item)
      if (!parsed) return null
      formatted.push(parsed)
    }
    return formatted.join(', ')
  }
  return parseShadowObject(value)
}

function jsonErrorLine(source: string): number {
  const errors: ParseError[] = []
  parseJsonc(source, errors, { disallowComments: true, allowTrailingComma: false })
  return errors.length > 0 ? lineAtOffset(source, errors[0]!.offset) : 1
}

/** Reads and checks a theme manifest's text; the first problem refuses all of it with file & line. */
export function parseThemeFile(source: string, options: ParseThemeOptions = {}): ThemeFileResult {
  const file = options.file ?? 'theme.json'
  const valueTokens = options.valueTokens ?? THEME_VALUE_TOKENS

  if (UTF8_ENCODER.encode(source).byteLength > THEME_MAX_BYTES) {
    return { ok: false, error: { code: 'too-large', file, line: 1 } }
  }
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    return { ok: false, error: { code: 'not-json', file, line: jsonErrorLine(source) } }
  }
  if (!isRecord(raw)) return { ok: false, error: { code: 'not-json', file, line: 1 } }
  const tree: JsonNode | undefined = parseTree(source)

  const lineOf = (path?: JSONPath): number => {
    if (!tree || !path || path.length === 0) return 1
    const node = findNodeAtLocation(tree, path)
    return node ? lineAtOffset(source, node.offset) : 1
  }
  const fail = (
    error: ThemeFileError,
    path?: JSONPath,
    explicitLine?: number,
  ): ThemeFileResult => ({
    ok: false,
    error: { ...error, file, line: explicitLine ?? lineOf(path) },
  })

  const format = raw['kettuTheme']
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) {
    return fail({ code: 'not-theme' }, ['kettuTheme'])
  }
  if (format > THEME_FORMAT) return fail({ code: 'newer-format' }, ['kettuTheme'])
  const isV2 = format >= 2

  const name = themeField('name', raw['name'])
  if (name === null) return fail({ code: 'invalid-field', path: 'name' }, ['name'])
  if (themeSlug(name) === BUILTIN_THEME_ID) return fail({ code: 'reserved-name' }, ['name'])

  const theme: Theme = { format: format as 1 | 2, name }
  const ignored: string[] = []
  const assetRefs: ThemeAssetRef[] = []
  const ignore = (path: string): void => {
    if (ignored.length < MAX_IGNORED) ignored.push(path.slice(0, 120))
  }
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

  const allowedTop = isV2 ? TOP_KEYS_V2 : TOP_KEYS_V1
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) ignore(key)
  }

  for (const field of ['author', 'version'] as const) {
    if (raw[field] === undefined) continue
    const value = themeField(field, raw[field])
    if (value === null) return fail({ code: 'invalid-field', path: field }, [field])
    theme[field] = value
  }

  if (isV2) {
    if (raw['license'] !== undefined) {
      const license = plainText(raw['license'], MAX_LICENSE)
      if (license === null) return fail({ code: 'invalid-field', path: 'license' }, ['license'])
      theme.license = license
    }
    if (raw['description'] !== undefined) {
      const description = plainText(raw['description'], MAX_DESCRIPTION)
      if (description === null) {
        return fail({ code: 'invalid-field', path: 'description' }, ['description'])
      }
      theme.description = description
    }
    if (raw['preview'] !== undefined) {
      const preview = trackAsset(raw['preview'], IMAGE_KINDS, 'preview', ['preview'])
      if (preview === null) return fail({ code: 'invalid-field', path: 'preview' }, ['preview'])
      theme.preview = preview
    }
    if (raw['previews'] !== undefined) {
      const rawPreviews = raw['previews']
      if (!isRecord(rawPreviews)) {
        return fail({ code: 'invalid-field', path: 'previews' }, ['previews'])
      }
      const previews: Partial<Record<ThemeMode, string>> = {}
      for (const key of Object.keys(rawPreviews)) {
        if (!(THEME_MODES as readonly string[]).includes(key)) {
          ignore(`previews.${key}`)
          continue
        }
        const mode = key as ThemeMode
        const asset = trackAsset(rawPreviews[mode], IMAGE_KINDS, `previews.${mode}`, [
          'previews',
          mode,
        ])
        if (asset === null) {
          return fail({ code: 'invalid-field', path: `previews.${mode}` }, ['previews', mode])
        }
        previews[mode] = asset
      }
      if (previews.light || previews.dark) theme.previews = previews
    }
  }
  if (raw['locales'] !== undefined) {
    // A locale that does not read is ignored like an unknown key: it only names the theme.
    const read: ListingManifestProblem[] = []
    const locales = readListingLocales(raw['locales'], read)
    if (read.length > 0) ignore('locales')
    if (Object.keys(locales).length > 0) theme.locales = locales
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
        ignore(fieldPath)
        continue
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
  ): ThemeBackgrounds | ThemeFileResult => {
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    const parsed: ThemeBackgrounds = {}
    for (const [region, value] of Object.entries(rawSection)) {
      const fieldPath = `${fieldPrefix}.${region}`
      const jsonPath = [...jsonPrefix, region]
      if (!BACKGROUND_REGIONS.has(region)) {
        ignore(fieldPath)
        continue
      }
      if (!isRecord(value)) return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
      for (const key of Object.keys(value)) {
        if (!BG_KEYS.has(key)) ignore(`${fieldPath}.${key}`)
      }
      const src = trackAsset(value['src'], BG_ASSET_KINDS, `${fieldPath}.src`, [...jsonPath, 'src'])
      if (src === null) {
        return fail({ code: 'invalid-field', path: `${fieldPath}.src` }, [...jsonPath, 'src'])
      }
      const bg: ThemeBackground = { src }
      if (value['fit'] !== undefined) {
        if (typeof value['fit'] !== 'string' || !BACKGROUND_FITS.has(value['fit'])) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.fit` }, [...jsonPath, 'fit'])
        }
        bg.fit = value['fit'] as ThemeBackgroundFit
      }
      if (value['position'] !== undefined) {
        const position = parsePosition(value['position'])
        if (position === null) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.position` }, [
            ...jsonPath,
            'position',
          ])
        }
        bg.position = position
      }
      if (value['overlay'] !== undefined) {
        const overlay = value['overlay']
        if (
          typeof overlay !== 'string' ||
          overlay.length > MAX_COLOR ||
          parseColor(overlay) === null
        ) {
          return fail({ code: 'invalid-color', path: `${fieldPath}.overlay` }, [
            ...jsonPath,
            'overlay',
          ])
        }
        bg.overlay = overlay.trim()
      }
      if (value['overlayOpacity'] !== undefined) {
        const num = value['overlayOpacity']
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.overlayOpacity` }, [
            ...jsonPath,
            'overlayOpacity',
          ])
        }
        bg.overlayOpacity = clampRange(num, 0, 1)
      }
      if (value['blur'] !== undefined) {
        const blur = parseLengthPx(value['blur'])
        if (blur === null) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.blur` }, [...jsonPath, 'blur'])
        }
        bg.blur = clampRange(blur, 0, 64)
      }
      if (value['opacity'] !== undefined) {
        const num = value['opacity']
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          return fail({ code: 'invalid-field', path: `${fieldPath}.opacity` }, [
            ...jsonPath,
            'opacity',
          ])
        }
        bg.opacity = clampRange(num, 0, 1)
      }
      parsed[region as ThemeBackgroundRegion] = bg
    }
    return parsed
  }

  const parseWindow = (
    rawSection: unknown,
    fieldPrefix: string,
    jsonPrefix: JSONPath,
  ): ThemeWindowStyle | ThemeFileResult => {
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    for (const key of Object.keys(rawSection)) {
      if (!WINDOW_KEYS.has(key)) ignore(`${fieldPrefix}.${key}`)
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
  ): Record<string, string> | ThemeFileResult => {
    if (!isRecord(rawMap)) return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
    const entries = Object.entries(rawMap)
    if (entries.length > MAX_ICON_MAP) {
      return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
    }
    const out: Record<string, string> = {}
    for (const [key, value] of entries) {
      const itemField = `${fieldPath}.${key}`
      const itemJson = [...jsonPath, key]
      if (!ICON_KEY.test(key)) return fail({ code: 'invalid-field', path: itemField }, itemJson)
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
  ): ThemeIcons | ThemeFileResult => {
    if (!isRecord(rawSection)) {
      return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
    }
    for (const key of Object.keys(rawSection)) {
      if (!ICON_KEYS.has(key)) ignore(`${fieldPrefix}.${key}`)
    }
    const icons: ThemeIcons = {}
    for (const slot of ['app', 'tray'] as const) {
      if (rawSection[slot] === undefined) continue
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

  // Variants: format 1 requires both light and dark; format 2 allows either or both to be omitted.
  const allowedVariantKeys = isV2 ? VARIANT_KEYS_V2 : VARIANT_KEYS_V1
  for (const mode of THEME_MODES) {
    const rawVariant = raw[mode]
    if (rawVariant === undefined) {
      if (!isV2) return fail({ code: 'missing-variant', variant: mode }, undefined, 1)
      continue
    }
    if (!isRecord(rawVariant)) return fail({ code: 'invalid-field', path: mode }, [mode])
    for (const key of Object.keys(rawVariant)) {
      if (!allowedVariantKeys.has(key)) ignore(`${mode}.${key}`)
    }
    const variant: ThemeVariant = { colors: {} }
    const colors = rawVariant['colors'] ?? {}
    if (!isRecord(colors)) {
      return fail({ code: 'invalid-field', path: `${mode}.colors` }, [mode, 'colors'])
    }
    for (const [token, value] of Object.entries(colors)) {
      const path = `${mode}.colors.${token}`
      const jsonPath: JSONPath = [mode, 'colors', token]
      if (!isThemeToken(token)) {
        ignore(path)
        continue
      }
      if (typeof value !== 'string') return fail({ code: 'invalid-color', path }, jsonPath)
      const validColor = value.length <= MAX_COLOR && parseColor(value) !== null
      const validGradient = isV2 && isThemeBackgroundToken(token) && parseGradient(value) !== null
      if (!validColor && !validGradient) {
        return fail({ code: 'invalid-color', path }, jsonPath)
      }
      variant.colors[token] = value.trim()
    }
    if (rawVariant['code'] !== undefined) {
      const code = rawVariant['code']
      if (typeof code !== 'string') {
        return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
      }
      if (CODE_THEME.test(code)) {
        variant.code = code
      } else if (isV2 && (code.startsWith('assets/') || code.startsWith('./assets/'))) {
        const asset = trackAsset(code, CODE_KINDS, `${mode}.code`, [mode, 'code'])
        if (asset === null || !asset.toLowerCase().endsWith('.json')) {
          return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
        }
        variant.code = asset
      } else {
        return fail({ code: 'invalid-field', path: `${mode}.code` }, [mode, 'code'])
      }
    }
    if (isV2 && rawVariant['tokens'] !== undefined) {
      const parsedTokens = parseValueTokens(rawVariant['tokens'], `${mode}.tokens`, [
        mode,
        'tokens',
      ])
      if (!parsedTokens.ok) return parsedTokens
      if (Object.keys(parsedTokens.tokens).length > 0) variant.tokens = parsedTokens.tokens
    }
    if (isV2 && rawVariant['backgrounds'] !== undefined) {
      const parsedBg = parseBackgrounds(rawVariant['backgrounds'], `${mode}.backgrounds`, [
        mode,
        'backgrounds',
      ])
      if ('ok' in parsedBg) return parsedBg
      if (Object.keys(parsedBg).length > 0) variant.backgrounds = parsedBg
    }
    if (isV2 && rawVariant['window'] !== undefined) {
      const parsedWin = parseWindow(rawVariant['window'], `${mode}.window`, [mode, 'window'])
      if ('ok' in parsedWin) return parsedWin
      if (Object.keys(parsedWin).length > 0) variant.window = parsedWin
    }
    if (isV2 && rawVariant['icons'] !== undefined) {
      const parsedIcons = parseIcons(rawVariant['icons'], `${mode}.icons`, [mode, 'icons'])
      if ('ok' in parsedIcons) return parsedIcons
      if (Object.keys(parsedIcons).length > 0) variant.icons = parsedIcons
    }
    theme[mode] = variant
  }

  // Fonts: format 1 accepts bundled faces only; format 2 also allows package font faces and heading.
  const customFamilies = new Set<string>()
  if (raw['fonts'] !== undefined) {
    const fonts = raw['fonts']
    if (!isRecord(fonts)) return fail({ code: 'invalid-field', path: 'fonts' }, ['fonts'])
    const chosen: ThemeFonts = {}
    if (isV2 && fonts['faces'] !== undefined) {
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
          if (!FONT_FACE_KEYS.has(key)) ignore(`${facePath}.${key}`)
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
      if (isV2 && role === 'faces') continue
      if (isV2 && role === 'heading') {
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
        ignore(`fonts.${role}`)
        continue
      }
      const allowed =
        isThemeFont(role, face) || (isV2 && typeof face === 'string' && customFamilies.has(face))
      if (!allowed) {
        return fail({ code: 'invalid-field', path: `fonts.${role}` }, ['fonts', role])
      }
      chosen[role] = face as string
    }
    if (Object.keys(chosen).length > 0) theme.fonts = chosen
  }

  if (isV2 && raw['tokens'] !== undefined) {
    const parsedTokens = parseValueTokens(raw['tokens'], 'tokens', ['tokens'])
    if (!parsedTokens.ok) return parsedTokens
    if (Object.keys(parsedTokens.tokens).length > 0) theme.tokens = parsedTokens.tokens
  }
  if (isV2 && raw['backgrounds'] !== undefined) {
    const parsedBg = parseBackgrounds(raw['backgrounds'], 'backgrounds', ['backgrounds'])
    if ('ok' in parsedBg) return parsedBg
    if (Object.keys(parsedBg).length > 0) theme.backgrounds = parsedBg
  }
  if (isV2 && raw['window'] !== undefined) {
    const parsedWin = parseWindow(raw['window'], 'window', ['window'])
    if ('ok' in parsedWin) return parsedWin
    if (Object.keys(parsedWin).length > 0) theme.window = parsedWin
  }
  if (isV2 && raw['icons'] !== undefined) {
    const parsedIcons = parseIcons(raw['icons'], 'icons', ['icons'])
    if ('ok' in parsedIcons) return parsedIcons
    if (Object.keys(parsedIcons).length > 0) theme.icons = parsedIcons
  }
  if (isV2 && raw['sounds'] !== undefined) {
    const rawSounds = raw['sounds']
    if (!isRecord(rawSounds)) return fail({ code: 'invalid-field', path: 'sounds' }, ['sounds'])
    const sounds: ThemeSounds = {}
    for (const [scenario, value] of Object.entries(rawSounds)) {
      if (!SOUND_SCENARIOS.has(scenario)) {
        ignore(`sounds.${scenario}`)
        continue
      }
      const asset = trackAsset(value, AUDIO_KINDS, `sounds.${scenario}`, ['sounds', scenario])
      if (asset === null) {
        return fail({ code: 'invalid-field', path: `sounds.${scenario}` }, ['sounds', scenario])
      }
      sounds[scenario as NotificationSoundScenario] = asset
    }
    if (Object.keys(sounds).length > 0) theme.sounds = sounds
  }

  if (isV2 && raw['options'] !== undefined) {
    const rawOptions = raw['options']
    if (!Array.isArray(rawOptions) || rawOptions.length > THEME_MAX_OPTIONS) {
      return fail({ code: 'invalid-field', path: 'options' }, ['options'])
    }

    const parseLocalizedText = (
      rawText: unknown,
      maxLen: number,
      fieldPath: string,
      jsonPath: JSONPath,
    ): { ok: true; value: ThemeLocalizedText } | { ok: false; error: ThemeFileError } => {
      if (typeof rawText === 'string') {
        const text = plainText(rawText, maxLen)
        if (text === null) {
          return {
            ok: false,
            error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
          }
        }
        return { ok: true, value: text }
      }
      if (!isRecord(rawText)) {
        return {
          ok: false,
          error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
        }
      }
      const entries = Object.entries(rawText)
      if (entries.length === 0 || entries.length > MAX_OPTION_LOCALES) {
        return {
          ok: false,
          error: { code: 'invalid-field', path: fieldPath, file, line: lineOf(jsonPath) },
        }
      }
      const out: Record<string, string> = {}
      for (const [locale, value] of entries) {
        if (!LOCALE_KEY.test(locale)) {
          return {
            ok: false,
            error: {
              code: 'invalid-field',
              path: `${fieldPath}.${locale}`,
              file,
              line: lineOf([...jsonPath, locale]),
            },
          }
        }
        const text = plainText(value, maxLen)
        if (text === null) {
          return {
            ok: false,
            error: {
              code: 'invalid-field',
              path: `${fieldPath}.${locale}`,
              file,
              line: lineOf([...jsonPath, locale]),
            },
          }
        }
        out[locale] = text
      }
      return { ok: true, value: out }
    }

    const parseSwatch = (
      rawSwatch: unknown,
      fieldPath: string,
      jsonPath: JSONPath,
    ): ThemeOptionSwatch | ThemeFileResult => {
      if (typeof rawSwatch === 'string') {
        if (rawSwatch.length > MAX_COLOR || parseColor(rawSwatch) === null) {
          return fail({ code: 'invalid-color', path: fieldPath }, jsonPath)
        }
        return rawSwatch.trim()
      }
      if (!isRecord(rawSwatch)) return fail({ code: 'invalid-color', path: fieldPath }, jsonPath)
      const light = rawSwatch['light']
      const dark = rawSwatch['dark']
      if (typeof light !== 'string' || light.length > MAX_COLOR || parseColor(light) === null) {
        return fail({ code: 'invalid-color', path: `${fieldPath}.light` }, [...jsonPath, 'light'])
      }
      if (typeof dark !== 'string' || dark.length > MAX_COLOR || parseColor(dark) === null) {
        return fail({ code: 'invalid-color', path: `${fieldPath}.dark` }, [...jsonPath, 'dark'])
      }
      return { light: light.trim(), dark: dark.trim() }
    }

    const parseOptionBackgrounds = (
      rawSection: unknown,
      fieldPrefix: string,
      jsonPrefix: JSONPath,
    ): ThemeOptionBackgroundsPatch | ThemeFileResult => {
      if (!isRecord(rawSection)) {
        return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
      }
      const parsed: ThemeOptionBackgroundsPatch = {}
      for (const [region, value] of Object.entries(rawSection)) {
        const fieldPath = `${fieldPrefix}.${region}`
        const jsonPath = [...jsonPrefix, region]
        if (!BACKGROUND_REGIONS.has(region)) {
          ignore(fieldPath)
          continue
        }
        if (value === null) {
          parsed[region as ThemeBackgroundRegion] = null
          continue
        }
        if (!isRecord(value)) return fail({ code: 'invalid-field', path: fieldPath }, jsonPath)
        for (const key of Object.keys(value)) {
          if (!BG_KEYS.has(key)) ignore(`${fieldPath}.${key}`)
        }
        const patch: ThemeOptionBackgroundPatch = {}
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

    const parseOptionWindow = (
      rawSection: unknown,
      fieldPrefix: string,
      jsonPrefix: JSONPath,
    ): ThemeWindowStyle | null | ThemeFileResult => {
      if (rawSection === null) return null
      return parseWindow(rawSection, fieldPrefix, jsonPrefix)
    }

    const parseOptionPatch = (
      rawPatch: unknown,
      fieldPrefix: string,
      jsonPrefix: JSONPath,
    ): ThemeOptionPatch | ThemeFileResult => {
      if (!isRecord(rawPatch)) return fail({ code: 'invalid-field', path: fieldPrefix }, jsonPrefix)
      for (const key of Object.keys(rawPatch)) {
        if (!OPTION_PATCH_KEYS.has(key)) ignore(`${fieldPrefix}.${key}`)
      }
      const patch: ThemeOptionPatch = {}
      if (rawPatch['fonts'] !== undefined) {
        const rawFonts = rawPatch['fonts']
        if (!isRecord(rawFonts)) {
          return fail({ code: 'invalid-field', path: `${fieldPrefix}.fonts` }, [
            ...jsonPrefix,
            'fonts',
          ])
        }
        const chosen: ThemeFonts = {}
        for (const [role, face] of Object.entries(rawFonts)) {
          if (role === 'heading') {
            if (
              typeof face !== 'string' ||
              (!BUNDLED_HEADING_FONTS.includes(face) && !customFamilies.has(face))
            ) {
              return fail({ code: 'invalid-field', path: `${fieldPrefix}.fonts.heading` }, [
                ...jsonPrefix,
                'fonts',
                'heading',
              ])
            }
            chosen.heading = face
            continue
          }
          if (!isFontRole(role)) {
            ignore(`${fieldPrefix}.fonts.${role}`)
            continue
          }
          const allowed =
            isThemeFont(role, face) || (typeof face === 'string' && customFamilies.has(face))
          if (!allowed) {
            return fail({ code: 'invalid-field', path: `${fieldPrefix}.fonts.${role}` }, [
              ...jsonPrefix,
              'fonts',
              role,
            ])
          }
          chosen[role] = face as string
        }
        if (Object.keys(chosen).length > 0) patch.fonts = chosen
      }
      if (rawPatch['tokens'] !== undefined) {
        const parsedTokens = parseValueTokens(rawPatch['tokens'], `${fieldPrefix}.tokens`, [
          ...jsonPrefix,
          'tokens',
        ])
        if (!parsedTokens.ok) return parsedTokens
        if (Object.keys(parsedTokens.tokens).length > 0) patch.tokens = parsedTokens.tokens
      }
      if (rawPatch['backgrounds'] !== undefined) {
        const parsedBg = parseOptionBackgrounds(
          rawPatch['backgrounds'],
          `${fieldPrefix}.backgrounds`,
          [...jsonPrefix, 'backgrounds'],
        )
        if ('ok' in parsedBg) return parsedBg
        if (Object.keys(parsedBg).length > 0) patch.backgrounds = parsedBg
      }
      if (rawPatch['window'] !== undefined) {
        const parsedWin = parseOptionWindow(rawPatch['window'], `${fieldPrefix}.window`, [
          ...jsonPrefix,
          'window',
        ])
        if (parsedWin && 'ok' in parsedWin) return parsedWin
        if (parsedWin === null || Object.keys(parsedWin).length > 0) patch.window = parsedWin
      }
      for (const mode of THEME_MODES) {
        const rawVariant = rawPatch[mode]
        if (rawVariant === undefined) continue
        const variantPath = `${fieldPrefix}.${mode}`
        const variantJson: JSONPath = [...jsonPrefix, mode]
        if (!isRecord(rawVariant)) {
          return fail({ code: 'invalid-field', path: variantPath }, variantJson)
        }
        for (const key of Object.keys(rawVariant)) {
          if (!OPTION_VARIANT_PATCH_KEYS.has(key)) ignore(`${variantPath}.${key}`)
        }
        const variant: ThemeOptionVariantPatch = {}
        if (rawVariant['colors'] !== undefined) {
          const rawColors = rawVariant['colors']
          if (!isRecord(rawColors)) {
            return fail({ code: 'invalid-field', path: `${variantPath}.colors` }, [
              ...variantJson,
              'colors',
            ])
          }
          const colors: ThemeColors = {}
          for (const [token, value] of Object.entries(rawColors)) {
            const cPath = `${variantPath}.colors.${token}`
            const cJson: JSONPath = [...variantJson, 'colors', token]
            if (!isThemeToken(token)) {
              ignore(cPath)
              continue
            }
            if (typeof value !== 'string')
              return fail({ code: 'invalid-color', path: cPath }, cJson)
            const validColor = value.length <= MAX_COLOR && parseColor(value) !== null
            const validGradient = isThemeBackgroundToken(token) && parseGradient(value) !== null
            if (!validColor && !validGradient) {
              return fail({ code: 'invalid-color', path: cPath }, cJson)
            }
            colors[token] = value.trim()
          }
          if (Object.keys(colors).length > 0) variant.colors = colors
        }
        if (rawVariant['code'] !== undefined) {
          const code = rawVariant['code']
          if (code === null) {
            variant.code = null
          } else if (typeof code !== 'string') {
            return fail({ code: 'invalid-field', path: `${variantPath}.code` }, [
              ...variantJson,
              'code',
            ])
          } else if (CODE_THEME.test(code)) {
            variant.code = code
          } else if (code.startsWith('assets/') || code.startsWith('./assets/')) {
            const asset = trackAsset(code, CODE_KINDS, `${variantPath}.code`, [
              ...variantJson,
              'code',
            ])
            if (asset === null || !asset.toLowerCase().endsWith('.json')) {
              return fail({ code: 'invalid-field', path: `${variantPath}.code` }, [
                ...variantJson,
                'code',
              ])
            }
            variant.code = asset
          } else {
            return fail({ code: 'invalid-field', path: `${variantPath}.code` }, [
              ...variantJson,
              'code',
            ])
          }
        }
        if (rawVariant['tokens'] !== undefined) {
          const parsedTokens = parseValueTokens(rawVariant['tokens'], `${variantPath}.tokens`, [
            ...variantJson,
            'tokens',
          ])
          if (!parsedTokens.ok) return parsedTokens
          if (Object.keys(parsedTokens.tokens).length > 0) variant.tokens = parsedTokens.tokens
        }
        if (rawVariant['backgrounds'] !== undefined) {
          const parsedBg = parseOptionBackgrounds(
            rawVariant['backgrounds'],
            `${variantPath}.backgrounds`,
            [...variantJson, 'backgrounds'],
          )
          if ('ok' in parsedBg) return parsedBg
          if (Object.keys(parsedBg).length > 0) variant.backgrounds = parsedBg
        }
        if (rawVariant['window'] !== undefined) {
          const parsedWin = parseOptionWindow(rawVariant['window'], `${variantPath}.window`, [
            ...variantJson,
            'window',
          ])
          if (parsedWin && 'ok' in parsedWin) return parsedWin
          if (parsedWin === null || Object.keys(parsedWin).length > 0) variant.window = parsedWin
        }
        if (Object.keys(variant).length > 0) patch[mode] = variant
      }
      return patch
    }

    const parsedOptions: ThemeOption[] = []
    const seenOptionIds = new Set<string>()

    for (let i = 0; i < rawOptions.length; i++) {
      const entry = rawOptions[i]
      const optPath = `options[${i}]`
      const optJson: JSONPath = ['options', i]
      if (!isRecord(entry)) return fail({ code: 'invalid-field', path: optPath }, optJson)
      for (const key of Object.keys(entry)) {
        if (!OPTION_BASE_KEYS.has(key)) ignore(`${optPath}.${key}`)
      }
      const id = entry['id']
      if (typeof id !== 'string' || !THEME_OPTION_ID.test(id) || seenOptionIds.has(id)) {
        return fail({ code: 'invalid-field', path: `${optPath}.id` }, [...optJson, 'id'])
      }
      seenOptionIds.add(id)

      const parsedLabel = parseLocalizedText(entry['label'], MAX_OPTION_LABEL, `${optPath}.label`, [
        ...optJson,
        'label',
      ])
      if (!parsedLabel.ok) return parsedLabel
      const label = parsedLabel.value

      let description: ThemeLocalizedText | undefined
      if (entry['description'] !== undefined) {
        const parsedDesc = parseLocalizedText(
          entry['description'],
          MAX_OPTION_DESCRIPTION,
          `${optPath}.description`,
          [...optJson, 'description'],
        )
        if (!parsedDesc.ok) return parsedDesc
        description = parsedDesc.value
      }

      const type = entry['type']
      if (type === 'choice') {
        const rawChoices = entry['choices']
        if (
          !Array.isArray(rawChoices) ||
          rawChoices.length === 0 ||
          rawChoices.length > THEME_MAX_OPTION_CHOICES
        ) {
          return fail({ code: 'invalid-field', path: `${optPath}.choices` }, [
            ...optJson,
            'choices',
          ])
        }
        const choices: ThemeOptionChoice[] = []
        const seenValues = new Set<string>()
        for (let j = 0; j < rawChoices.length; j++) {
          const rawChoice = rawChoices[j]
          const cPath = `${optPath}.choices[${j}]`
          const cJson: JSONPath = [...optJson, 'choices', j]
          if (!isRecord(rawChoice)) return fail({ code: 'invalid-field', path: cPath }, cJson)
          for (const key of Object.keys(rawChoice)) {
            if (!OPTION_CHOICE_KEYS.has(key)) ignore(`${cPath}.${key}`)
          }
          const value = rawChoice['value']
          if (
            typeof value !== 'string' ||
            !THEME_OPTION_VALUE.test(value) ||
            seenValues.has(value)
          ) {
            return fail({ code: 'invalid-field', path: `${cPath}.value` }, [...cJson, 'value'])
          }
          seenValues.add(value)
          const parsedChoiceLabel = parseLocalizedText(
            rawChoice['label'],
            MAX_OPTION_LABEL,
            `${cPath}.label`,
            [...cJson, 'label'],
          )
          if (!parsedChoiceLabel.ok) return parsedChoiceLabel
          const cLabel = parsedChoiceLabel.value
          let swatch: ThemeOptionSwatch | undefined
          if (rawChoice['swatch'] !== undefined) {
            const parsedSwatch = parseSwatch(rawChoice['swatch'], `${cPath}.swatch`, [
              ...cJson,
              'swatch',
            ])
            if (typeof parsedSwatch === 'object' && 'ok' in parsedSwatch) return parsedSwatch
            swatch = parsedSwatch
          }
          let patch: ThemeOptionPatch | undefined
          if (rawChoice['patch'] !== undefined) {
            const parsedPatch = parseOptionPatch(rawChoice['patch'], `${cPath}.patch`, [
              ...cJson,
              'patch',
            ])
            if ('ok' in parsedPatch) return parsedPatch
            if (Object.keys(parsedPatch).length > 0) patch = parsedPatch
          }
          choices.push({
            value,
            label: cLabel,
            ...(swatch !== undefined ? { swatch } : {}),
            ...(patch !== undefined ? { patch } : {}),
          })
        }
        const defaultVal = entry['default']
        if (typeof defaultVal !== 'string' || !seenValues.has(defaultVal)) {
          return fail({ code: 'invalid-field', path: `${optPath}.default` }, [
            ...optJson,
            'default',
          ])
        }
        parsedOptions.push({
          id,
          type: 'choice',
          label,
          ...(description !== undefined ? { description } : {}),
          default: defaultVal,
          choices,
        })
      } else if (type === 'toggle') {
        const defaultVal = entry['default']
        if (typeof defaultVal !== 'boolean') {
          return fail({ code: 'invalid-field', path: `${optPath}.default` }, [
            ...optJson,
            'default',
          ])
        }
        let whenTrue: ThemeOptionPatch | undefined
        if (entry['whenTrue'] !== undefined) {
          const parsed = parseOptionPatch(entry['whenTrue'], `${optPath}.whenTrue`, [
            ...optJson,
            'whenTrue',
          ])
          if ('ok' in parsed) return parsed
          if (Object.keys(parsed).length > 0) whenTrue = parsed
        }
        let whenFalse: ThemeOptionPatch | undefined
        if (entry['whenFalse'] !== undefined) {
          const parsed = parseOptionPatch(entry['whenFalse'], `${optPath}.whenFalse`, [
            ...optJson,
            'whenFalse',
          ])
          if ('ok' in parsed) return parsed
          if (Object.keys(parsed).length > 0) whenFalse = parsed
        }
        parsedOptions.push({
          id,
          type: 'toggle',
          label,
          ...(description !== undefined ? { description } : {}),
          default: defaultVal,
          ...(whenTrue !== undefined ? { whenTrue } : {}),
          ...(whenFalse !== undefined ? { whenFalse } : {}),
        })
      } else if (type === 'range') {
        const target = entry['target']
        if (typeof target !== 'string') {
          return fail({ code: 'invalid-field', path: `${optPath}.target` }, [...optJson, 'target'])
        }
        const bounds = themeOptionRangeBounds(target, valueTokens)
        if (!bounds) {
          return fail({ code: 'invalid-field', path: `${optPath}.target` }, [...optJson, 'target'])
        }
        const rawMin = entry['min']
        const rawMax = entry['max']
        const rawDefault = entry['default']
        if (typeof rawMin !== 'number' || !Number.isFinite(rawMin)) {
          return fail({ code: 'invalid-field', path: `${optPath}.min` }, [...optJson, 'min'])
        }
        if (typeof rawMax !== 'number' || !Number.isFinite(rawMax)) {
          return fail({ code: 'invalid-field', path: `${optPath}.max` }, [...optJson, 'max'])
        }
        if (typeof rawDefault !== 'number' || !Number.isFinite(rawDefault)) {
          return fail({ code: 'invalid-field', path: `${optPath}.default` }, [
            ...optJson,
            'default',
          ])
        }
        const min = clampRange(rawMin, bounds.min, bounds.max)
        const max = clampRange(rawMax, bounds.min, bounds.max)
        if (min >= max) {
          return fail({ code: 'invalid-field', path: `${optPath}.max` }, [...optJson, 'max'])
        }
        let step: number | undefined
        if (entry['step'] !== undefined) {
          if (
            typeof entry['step'] !== 'number' ||
            !Number.isFinite(entry['step']) ||
            entry['step'] <= 0
          ) {
            return fail({ code: 'invalid-field', path: `${optPath}.step` }, [...optJson, 'step'])
          }
          step = entry['step']
        }
        let unit: string | undefined
        if (entry['unit'] !== undefined) {
          const parsedUnit = plainText(entry['unit'], MAX_OPTION_UNIT)
          if (parsedUnit === null) {
            return fail({ code: 'invalid-field', path: `${optPath}.unit` }, [...optJson, 'unit'])
          }
          unit = parsedUnit
        }
        parsedOptions.push({
          id,
          type: 'range',
          label,
          ...(description !== undefined ? { description } : {}),
          default: clampRange(rawDefault, min, max),
          min,
          max,
          ...(step !== undefined ? { step } : {}),
          ...(unit !== undefined ? { unit } : {}),
          target: target as ThemeRangeTarget,
        })
      } else {
        return fail({ code: 'invalid-field', path: `${optPath}.type` }, [...optJson, 'type'])
      }
    }

    if (parsedOptions.length > 0) theme.options = parsedOptions
  }
  if (isV2 && raw['layout'] !== undefined) {
    const layout = parseThemeLayout(raw['layout'], ignore)
    if (Object.keys(layout).length > 0) theme.layout = layout
  }
  if (isV2 && raw['minKettuVersion'] !== undefined) {
    const wanted = raw['minKettuVersion']
    if (typeof wanted === 'string' && KETTU_VERSION.test(wanted)) theme.minKettuVersion = wanted
    else ignore('minKettuVersion')
  }

  return { ok: true, theme, ignored, assetRefs }
}

/**
 * Reads and checks a standalone single-file theme JSON manifest, rejecting manifests that
 * reference external package assets under `assets/`.
 */
export function parseStandaloneThemeFile(
  source: string,
  options: ParseThemeOptions = {},
): ThemeFileResult {
  const result = parseThemeFile(source, options)
  if (!result.ok) return result
  if (result.assetRefs.length > 0) {
    const first = result.assetRefs[0]!
    return {
      ok: false,
      error: {
        code: 'missing-asset',
        asset: first.asset,
        file: options.file ?? 'theme.json',
        line: first.line,
      },
    }
  }
  return result
}

/** Whether a parsed theme manifest references any external package assets under `assets/`. */
export function themeHasAssetRefs(theme: Theme): boolean {
  const parsed = parseThemeFile(serializeThemeManifest({ ...theme, format: THEME_FORMAT }))
  return parsed.ok && parsed.assetRefs.length > 0
}

/**
 * Whether an installed theme requires full package export (folder or `.zip`) instead of a
 * standalone single-file `.json`, because it ships `theme.css`, package assets, or asset refs.
 */
export function themeNeedsPackageExport(
  installed: Pick<InstalledTheme, 'theme' | 'hasCss' | 'assets'>,
): boolean {
  if (installed.hasCss) return true
  if (installed.assets && installed.assets.length > 0) return true
  return themeHasAssetRefs(installed.theme)
}

/** A color in sRGB, each channel from 0 to 1. */
export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/
const clamp = (value: number) => Math.min(1, Math.max(0, value))

type Unit = '' | '%' | 'deg' | 'rad' | 'grad' | 'turn'

/** One component: a number with an optional unit, or `none`. */
function component(part: string): { value: number; unit: Unit } | null {
  if (part === 'none') return { value: 0, unit: '' }
  const number = NUMBER.exec(part)?.[0]
  if (number === undefined) return null
  const unit = part.slice(number.length)
  if (!['', '%', 'deg', 'rad', 'grad', 'turn'].includes(unit)) return null
  const value = Number(number)
  return Number.isFinite(value) ? { value, unit: unit as Unit } : null
}

/** A channel, alpha or lightness: a number in `range` or a percentage of it. */
function amount(part: { value: number; unit: Unit } | undefined, range: number): number | null {
  if (!part) return null
  if (part.unit === '%') return (part.value / 100) * range
  return part.unit === '' ? part.value : null
}

function hue(part: { value: number; unit: Unit } | undefined): number | null {
  if (!part || part.unit === '%') return null
  const factor = { '': 1, deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 }[part.unit]
  return (((part.value * factor) % 360) + 360) % 360
}

// Colors outside sRGB, which oklch() can name, are clipped to it.
function encode(linear: number): number {
  const c = clamp(linear)
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
}

function fromOklab(l: number, a: number, b: number, alpha: number): Rgba {
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return {
    r: clamp(encode(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_)),
    g: clamp(encode(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_)),
    b: clamp(encode(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_)),
    a: clamp(alpha),
  }
}

function fromHsl(h: number, s: number, l: number, alpha: number): Rgba {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return { r: clamp(channel(0)), g: clamp(channel(8)), b: clamp(channel(4)), a: clamp(alpha) }
}

/**
 * Reads a color a theme may use: hex, `rgb()`, `hsl()`, `oklch()`, `oklab()` or `transparent`;
 * null for anything else, including every other CSS a value could carry.
 */
export function parseColor(value: string): Rgba | null {
  const source = value.trim().toLowerCase()
  if (source === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(source)?.[1]
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex
    const byte = (i: number) => parseInt(full.slice(i, i + 2), 16) / 255
    return { r: byte(0), g: byte(2), b: byte(4), a: full.length === 8 ? byte(6) : 1 }
  }
  const call = /^(rgba?|hsla?|oklch|oklab)\(([\d\sa-z.%+,/-]*)\)$/.exec(source)
  if (!call) return null
  const [, name, args = ''] = call
  let parts: string[]
  let alphaPart: string | undefined
  if (args.includes(',')) {
    if (args.includes('/')) return null
    parts = args.split(',').map((part) => part.trim())
    if (parts.length === 4) alphaPart = parts.pop()
  } else {
    const [main = '', alpha, extra] = args.split('/')
    if (extra !== undefined) return null
    parts = main.trim().split(/\s+/)
    alphaPart = alpha?.trim()
  }
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null
  const values = parts.map(component)
  if (values.some((part) => part === null)) return null
  const [x, y, z] = values as { value: number; unit: Unit }[]
  const alphaValue = alphaPart === undefined ? { value: 1, unit: '' as Unit } : component(alphaPart)
  const alpha = amount(alphaValue ?? undefined, 1)
  if (alpha === null) return null

  if (name === 'rgb' || name === 'rgba') {
    const channels = [x, y, z].map((part) => amount(part, 255))
    if (channels.some((channel) => channel === null)) return null
    const [r, g, b] = channels as number[]
    return { r: clamp(r / 255), g: clamp(g / 255), b: clamp(b / 255), a: clamp(alpha) }
  }
  if (name === 'hsl' || name === 'hsla') {
    const h = hue(x)
    // Saturation and lightness are percentages; the space syntax also takes bare numbers.
    const s = y && y.unit === '' ? y.value / 100 : amount(y, 1)
    const l = z && z.unit === '' ? z.value / 100 : amount(z, 1)
    if (h === null || s === null || l === null) return null
    return fromHsl(h, clamp(s), clamp(l), alpha)
  }
  const lightness = amount(x, 1)
  if (lightness === null) return null
  if (name === 'oklch') {
    const chroma = amount(y, 0.4)
    const angle = hue(z)
    if (chroma === null || angle === null) return null
    const radians = (angle * Math.PI) / 180
    return fromOklab(lightness, chroma * Math.cos(radians), chroma * Math.sin(radians), alpha)
  }
  const a = amount(y, 0.4)
  const b = amount(z, 0.4)
  if (a === null || b === null) return null
  return fromOklab(lightness, a, b, alpha)
}

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 }
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 }

/** `color` laid over `under`, which is taken as opaque. */
export function compositeColor(color: Rgba, under: Rgba): Rgba {
  const mix = (top: number, bottom: number) => top * color.a + bottom * (1 - color.a)
  return { r: mix(color.r, under.r), g: mix(color.g, under.g), b: mix(color.b, under.b), a: 1 }
}

/** `#rrggbb` for a color laid over an opaque `under`, for APIs that take hex, such as Electron's. */
export function toHex(color: Rgba, under: Rgba = WHITE): string {
  const { r, g, b } = compositeColor(color, under)
  const byte = (channel: number) =>
    Math.round(clamp(channel) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

/** WCAG 2.x relative luminance. */
export function luminance({ r, g, b }: Rgba): number {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/** WCAG 2.x contrast of a foreground laid over an opaque background. */
export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const under = { ...bg, a: 1 }
  const [la, lb] = [luminance(compositeColor(fg, under)), luminance(under)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

export const MIN_CONTRAST: number = contrastPairs.minRatio

// A group's own minRatio, such as 3:1 for a control's fill, replaces MIN_CONTRAST for its pairs.
const PAIR_GROUPS: readonly { fg: string; on: readonly string[]; minRatio?: number }[] =
  contrastPairs.groups

export interface ContrastIssue {
  mode: ThemeMode
  fg: string
  bg: string
  ratio: number
}

export interface ContrastCheckOptions {
  modes?: readonly ThemeMode[]
  backgrounds?: Partial<Record<ThemeMode, ThemeBackgrounds | undefined>>
  window?: Partial<Record<ThemeMode, ThemeWindowStyle | undefined>>
}

// The opaque surfaces a translucent fill, such as a hovered row, is laid on.
const BASES = ['bg-app', 'bg-sidebar', 'bg-surface']

const REGION_FOR_BG: Readonly<Partial<Record<string, ThemeBackgroundRegion>>> = {
  'bg-sidebar': 'sidebar',
  'bg-app': 'thread',
  'bg-surface': 'composer',
}

/** Effective worst-case backgrounds produced when a region background sits under its overlay. */
function backgroundUnderOverlay(
  bg: ThemeBackground,
  surfaceFallback: Rgba | null,
  windowBases: readonly Rgba[],
): Rgba[] {
  const imgOpacity = bg.opacity ?? 1
  const overlayParsed = bg.overlay ? parseColor(bg.overlay) : null
  const overlayAlpha = overlayParsed ? clamp(overlayParsed.a * (bg.overlayOpacity ?? 1)) : 0
  const overlayLayer: Rgba = overlayParsed
    ? { r: overlayParsed.r, g: overlayParsed.g, b: overlayParsed.b, a: overlayAlpha }
    : { r: 0, g: 0, b: 0, a: 0 }

  // Unknown image/video pixels can range from black to white under the overlay.
  const underImageBases: Rgba[] =
    surfaceFallback && surfaceFallback.a === 1
      ? [surfaceFallback]
      : windowBases.length > 0
        ? [...windowBases]
        : [BLACK, WHITE]

  const out: Rgba[] = []
  for (const underBase of underImageBases) {
    for (const extreme of [BLACK, WHITE]) {
      const mediaPixel =
        imgOpacity < 1
          ? compositeColor({ r: extreme.r, g: extreme.g, b: extreme.b, a: imgOpacity }, underBase)
          : extreme
      out.push(compositeColor(overlayLayer, mediaPixel))
    }
  }
  return out
}

/**
 * The pairs `tools/lint/contrast.mjs` checks in tokens.css that fall under their ratio, for colors
 * that hold every token of both modes. A translucent surface is laid over each opaque base (and
 * any active region background under its overlay), and its weakest ratio counts.
 */
export function contrastIssues(
  colors: Record<ThemeMode, Record<string, string>>,
  options: ContrastCheckOptions = {},
): ContrastIssue[] {
  const issues: ContrastIssue[] = []
  for (const mode of options.modes ?? THEME_MODES) {
    const parsed = new Map<string, Rgba | null>()
    const read = (token: string): Rgba | null => {
      if (parsed.has(token)) return parsed.get(token)!
      const value = colors[mode][token]
      const out = value === undefined ? null : (parseColor(value) ?? gradientFallbackColor(value))
      parsed.set(token, out)
      return out
    }
    const modeBgs = options.backgrounds?.[mode]
    const modeWin = options.window?.[mode]
    const windowTranslucent = Boolean(modeWin?.material && modeWin.material !== 'none')
    const windowOpacity = modeWin?.opacity ?? 1

    const rawWindowBases: Rgba[] = modeBgs?.window
      ? backgroundUnderOverlay(modeBgs.window, read('bg-sidebar') ?? read('bg-app'), [BLACK, WHITE])
      : windowTranslucent
        ? [BLACK, WHITE].map((extreme) => {
            const desk = read('bg-sidebar') ?? read('bg-app')
            if (!desk) return extreme
            const a = clamp(desk.a * windowOpacity)
            return compositeColor({ r: desk.r, g: desk.g, b: desk.b, a }, extreme)
          })
        : []

    const resolvedBase = (token: string): Rgba[] => {
      const color = read(token)
      const region = REGION_FOR_BG[token]
      const regionBg = region ? modeBgs?.[region] : undefined
      if (regionBg) {
        const samples = backgroundUnderOverlay(regionBg, color, rawWindowBases)
        if (color && color.a < 1) {
          return samples.map((sample) => compositeColor(color, sample))
        }
        return samples
      }
      if (!color || color.a === 0) return []
      if (color.a < 1 && rawWindowBases.length > 0) {
        return rawWindowBases.map((base) => compositeColor(color, base))
      }
      return color.a === 1 ? [color] : []
    }

    const bases: Rgba[] = []
    for (const token of BASES) bases.push(...resolvedBase(token))
    if (bases.length === 0) {
      bases.push(...BASES.map(read).filter((base): base is Rgba => base !== null && base.a === 1))
    }
    if (rawWindowBases.length > 0 && bases.length === 0) bases.push(...rawWindowBases)

    for (const { fg: fgToken, on, minRatio = MIN_CONTRAST } of PAIR_GROUPS) {
      const fg = fgToken.slice(2)
      const fgColor = read(fg)
      if (!fgColor) continue
      for (const bgToken of on) {
        const bg = bgToken.slice(2)
        const bgColor = read(bg)
        const region = REGION_FOR_BG[bg]
        const regionBg = region ? modeBgs?.[region] : undefined
        let unders: Rgba[]
        if (regionBg) {
          const samples = backgroundUnderOverlay(regionBg, bgColor, rawWindowBases)
          unders =
            bgColor && bgColor.a < 1
              ? samples.map((sample) => compositeColor(bgColor, sample))
              : samples
        } else {
          if (!bgColor || bgColor.a === 0) continue
          if (bgColor.a < 1) {
            const backdrop = rawWindowBases.length > 0 ? [...bases, ...rawWindowBases] : bases
            unders = backdrop.map((base) => compositeColor(bgColor, base))
          } else {
            unders = [bgColor]
          }
        }
        if (unders.length === 0) continue
        const ratio = Math.min(...unders.map((under) => contrastRatio(fgColor, under)))
        if (ratio < minRatio) issues.push({ mode, fg, bg, ratio })
      }
    }
  }
  return issues
}
