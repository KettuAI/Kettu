// Pure theme stylesheet generation shared between renderer and core tests.

import {
  BUILTIN_THEME_ID,
  compositeColor,
  contrastRatio,
  gradientFallbackColor,
  gradientHasAlpha,
  isThemeBackgroundToken,
  isThemeFont,
  isThemeToken,
  MIN_CONTRAST,
  parseColor,
  parseGradient,
  parseThemeShadow,
  PREVIEW_TOKENS,
  resolveThemeWindow,
  THEME_FONT_ROLES,
  THEME_MODES,
  themeFallbacks,
  themeVariant,
  toHex,
  type Rgba,
  type Theme,
  type ThemeBackgroundToken,
  type ThemeColors,
  type ThemeToken,
  type ThemeValueTokens,
} from './themes'
import { THEME_VALUE_TOKENS } from './theme-tokens'
import { INLINE_CODE_COLOR_TOKENS } from './theme-tweaks'

const UI_SCALED_TOKENS: ReadonlySet<string> = new Set([
  'row-height',
  'sidebar-row-height',
  'control-height',
  'control-height-sm',
  'control-height-lg',
  'button-height',
  'card-header',
  'code-block-header-height',
])

function formatValueToken(token: string, raw: number | string): string | null {
  const spec = THEME_VALUE_TOKENS[token]
  if (!spec) return null
  if (spec.kind === 'length' || spec.kind === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
    const clamped = Math.min(spec.max, Math.max(spec.min, raw))
    if (spec.kind === 'number') return `${clamped}`
    // A theme sets heights for 13 px interface text; they follow the size the user chose.
    return UI_SCALED_TOKENS.has(token) ? `calc(${clamped}px * var(--ui-scale, 1))` : `${clamped}px`
  }
  if (spec.kind === 'enum') {
    return typeof raw === 'string' && spec.values.includes(raw) ? raw : null
  }
  return parseThemeShadow(raw)
}

function valueTokenLines(
  shared: ThemeValueTokens | undefined,
  variant: ThemeValueTokens | undefined,
): string[] {
  if (!shared && !variant) return []
  const merged = { ...shared, ...variant }
  return Object.entries(merged).flatMap(([token, raw]) => {
    const formatted = formatValueToken(token, raw)
    if (formatted === null) return []
    const line = `  --${token}: ${formatted};`
    // The toasts above the last one of a stack leave the built-in shadow's wide part out; one the
    // theme sets is theirs too.
    return token === 'elevation-toast'
      ? [line, '  --elevation-toast-stacked: var(--elevation-toast);']
      : [line]
  })
}

function cssFallbackColor(color: Rgba): string {
  if (color.a >= 1) return toHex(color)
  const r = Math.round(Math.min(1, Math.max(0, color.r)) * 255)
  const g = Math.round(Math.min(1, Math.max(0, color.g)) * 255)
  const b = Math.round(Math.min(1, Math.max(0, color.b)) * 255)
  const a = Math.round(Math.min(1, Math.max(0, color.a)) * 1000) / 1000
  return `rgb(${r} ${g} ${b} / ${a})`
}

interface ConditionalSelector {
  selector: string
  /** Skip this selector when the theme explicitly defines a dedicated color for this slot token. */
  skipWhenSet?: keyof ThemeColors
}

const GRADIENT_TARGET_ENTRIES: Readonly<
  Record<ThemeBackgroundToken, readonly ConditionalSelector[]>
> = {
  'bg-app': [
    { selector: "[data-kettu-region='main'], [data-kettu-region='sheet'], .ks-thread, .bg-app" },
  ],
  'bg-sidebar': [{ selector: "[data-kettu-region='sidebar'], .ui-as-side" }],
  'bg-surface': [
    { selector: "[data-kettu-slot='popover'], [data-kettu-slot='dialog'], .bg-surface" },
  ],
  'bg-subtle': [
    {
      selector: "[data-kettu-slot='composer-tray'], .ks-tray[data-open] .ks-tray__stack",
      skipWhenSet: 'composer-tray-bg',
    },
    { selector: "[data-kettu-slot='tabs'][data-variant='default']", skipWhenSet: 'tab-track-bg' },
    {
      selector: "[data-kettu-slot='button'][data-variant='secondary']",
      skipWhenSet: 'button-secondary-bg',
    },
    { selector: '.bg-subtle, .bg-muted, .bg-secondary' },
  ],
  'bg-code-inline': [
    {
      selector:
        "[data-streamdown='inline-code'], .ks-run-chip__text code, .ui-ss-badge.k-beta-points-pill, .bg-code-inline",
    },
  ],
  'bg-code-block': [{ selector: "[data-kettu-slot='code-block'], .bg-code-block" }],
  'bg-hover': [
    {
      selector:
        "[data-kettu-slot='sidebar-item']:hover:not([aria-current='page']):not([data-multi-selected])",
      skipWhenSet: 'sidebar-item-hover-bg',
    },
    {
      selector:
        "[data-kettu-slot='tab']:hover:not([data-active]):not([data-selected]):not([aria-selected='true'])",
      skipWhenSet: 'tab-hover-bg',
    },
    {
      selector: "[data-kettu-slot='button'][data-variant='ghost']:hover:not(:disabled)",
      skipWhenSet: 'button-ghost-hover-bg',
    },
    {
      selector: "[data-kettu-slot='button'][data-variant='secondary']:hover:not(:disabled)",
      skipWhenSet: 'button-secondary-hover-bg',
    },
    {
      selector:
        '[data-highlighted], .bg-hover, .bg-accent, .hover\\:bg-hover:hover, .hover\\:bg-accent:hover',
    },
  ],
  'bg-selected': [
    {
      selector: "[data-kettu-slot='sidebar-item']:is([aria-current='page'], [data-multi-selected])",
      skipWhenSet: 'sidebar-item-active-bg',
    },
    {
      selector:
        "[data-slot='dropdown-menu-sub-trigger']:is([data-popup-open], [data-open]), [data-slot='context-menu-sub-trigger']:is([data-popup-open], [data-open]), .bg-selected",
    },
  ],
  'bg-raised': [
    {
      selector:
        ".bg-raised, .bg-segment-thumb, [data-kettu-slot='tabs'][data-variant='default'] [data-kettu-slot='tab']:is([data-active], [data-selected], [aria-selected='true'])",
    },
  ],
  'queue-back': [{ selector: '.kettu-queue__card[data-back]' }],
  'tooltip-bg': [
    {
      selector:
        "[data-kettu-slot='tooltip'], .kettu-agent-picker__rtip, .kmp-tip, .kp-sel-pills, .bg-tooltip-bg",
    },
  ],
  toast: [{ selector: '.bg-toast, .k-arts__bulk, .kfc-sel-pop, .ui-ts .ui-ts__card' }],
  scrim: [
    {
      selector:
        "[data-slot='dialog-overlay'], [data-slot='alert-dialog-overlay'], .kettu-settings-scrim, .kettu-search-scrim, .ui-as-app > .ui-as-scrim, .ks-dec-modal-backdrop, .bg-scrim",
    },
  ],
  'viewer-scrim': [{ selector: '.bg-viewer-scrim' }],
}

export const GRADIENT_TARGET_SELECTORS: Readonly<Record<ThemeBackgroundToken, string>> =
  Object.fromEntries(
    Object.entries(GRADIENT_TARGET_ENTRIES).map(([token, entries]) => [
      token,
      entries.map((entry) => entry.selector).join(', '),
    ]),
  ) as Record<ThemeBackgroundToken, string>

function gradientTargetsFor(token: ThemeBackgroundToken, colors: ThemeColors): string {
  return GRADIENT_TARGET_ENTRIES[token]
    .filter((entry) => !entry.skipWhenSet || colors[entry.skipWhenSet] === undefined)
    .map((entry) => entry.selector)
    .join(', ')
}

/**
 * A theme's tokens as one rule per variant. The first selector outranks tokens.css on <html>, its
 * prefers-color-scheme block included, and the second its [data-theme] blocks on any subtree with
 * a mode of its own, whatever the order of the style sheets. Only listed tokens with values that
 * pass the color, gradient, or token-spec check are written, so nothing can end the rule or add a
 * declaration; a token the theme leaves out that takes another of its own follows it.
 */
export function themeCss(theme: Theme | null): string {
  if (!theme) return ''
  return THEME_MODES.flatMap((mode) => {
    const variant = themeVariant(theme, mode)
    const colors = variant?.colors
    const colorLines: string[] = []
    const gradientRules: string[] = []
    if (colors) {
      const validColors: ThemeColors = {}
      const pendingGradients: Array<{ token: ThemeBackgroundToken; gradient: string }> = []
      for (const [token, value] of Object.entries(colors)) {
        if (!isThemeToken(token) || typeof value !== 'string') continue
        if (parseColor(value)) {
          validColors[token] = value.trim()
          colorLines.push(`  --${token}: ${value.trim()};`)
          continue
        }
        if (isThemeBackgroundToken(token)) {
          const gradient = parseGradient(value)
          const fallback = gradient ? gradientFallbackColor(gradient) : null
          if (gradient && fallback) {
            // Keep `--<token>` a concrete CSS color (preserving alpha) so `color-mix()` and
            // `rgb(from ...)` stay valid, and expose `--<token>-gradient` alongside target rules.
            const fallbackCss = cssFallbackColor(fallback)
            validColors[token] = fallbackCss
            colorLines.push(`  --${token}: ${fallbackCss};`)
            colorLines.push(`  --${token}-gradient: ${gradient};`)
            pendingGradients.push({ token, gradient })
          }
        }
      }
      for (const { token, gradient } of pendingGradients) {
        const targets = gradientTargetsFor(token, validColors)
        if (targets) {
          const translucent = gradientHasAlpha(gradient)
          const body = translucent
            ? `  background-color: transparent;\n  background-image: ${gradient};`
            : `  background-image: ${gradient};`
          gradientRules.push(`html:root[data-theme='${mode}'] :is(${targets}) {\n${body}\n}\n`)
        }
      }
      for (const [token, from] of themeFallbacks(validColors)) {
        colorLines.push(`  --${token}: var(--${from});`)
      }
    }
    const win = resolveThemeWindow(theme, mode)
    const opacityLine =
      win && win.material && win.material !== 'none'
        ? [`  --theme-window-opacity: ${win.opacity ?? 0.78};`]
        : []
    const lines = [...colorLines, ...valueTokenLines(theme.tokens, variant?.tokens), ...opacityLine]
    if (lines.length === 0 && gradientRules.length === 0) return []
    const blocks: string[] = []
    if (lines.length > 0) {
      blocks.push(
        `html:root[data-theme='${mode}'],\n[data-theme='${mode}'][data-theme] {\n${lines.join('\n')}\n}\n`,
      )
    }
    blocks.push(...gradientRules)
    return blocks
  }).join('\n')
}

/**
 * Whether the areas the built-in theme draws in values of its own must follow the theme's tokens.
 * Without a color of its own, such as one that only draws components, a theme has no palette to
 * follow, so those areas keep their values. An installed theme with a `theme.css` may set the
 * tokens there, which they then follow; CSS on top of the built-in theme leaves them.
 */
export function themeReplacesPalette(
  themeId: string | null,
  theme: Theme | null,
  hasCss = false,
): boolean {
  if (!theme) return false
  if (themeId !== BUILTIN_THEME_ID && hasCss) return true
  const inlineCode: readonly string[] = INLINE_CODE_COLOR_TOKENS
  return THEME_MODES.some((mode) =>
    Object.keys(themeVariant(theme, mode)?.colors ?? {}).some(
      (token) => !inlineCode.includes(token),
    ),
  )
}

/**
 * The faces a theme chooses, as the attributes on <html> that globals.css maps to font stacks;
 * every role is listed, without a face where the theme keeps the built-in one.
 */
export function themeFontAttributes(theme: Theme | null): [string, string | null][] {
  return THEME_FONT_ROLES.map((role) => {
    const face = theme?.fonts?.[role]
    return [`data-font-${role}`, isThemeFont(role, face) ? (face as string) : null]
  })
}

export type PreviewToken = (typeof PREVIEW_TOKENS)[number]

/**
 * Tokens drawn by `ThemePreview` thumbnails: all catalog `PREVIEW_TOKENS` plus `control-on` for
 * the miniature button accent.
 */
export const THEME_PREVIEW_TOKENS = [
  ...PREVIEW_TOKENS,
  'control-on',
] as const satisfies readonly ThemeToken[]
export type ThemePreviewToken = (typeof THEME_PREVIEW_TOKENS)[number]

function normalizeThemeColors(colors: ThemeColors | undefined): ThemeColors {
  const own: ThemeColors = {}
  if (!colors) return own
  for (const [token, value] of Object.entries(colors)) {
    if (isThemeToken(token) && typeof value === 'string' && value.trim() !== '') {
      own[token] = value.trim()
    }
  }
  return own
}

/**
 * Resolves a theme variant's full color table against `builtin`, applying `THEME_FALLBACKS`
 * inheritance (`themeFallbacks`) so omitted tokens inherit from defined or chained tokens in the
 * same palette before falling back to `builtin`.
 */
export function resolveThemeColors(
  colors: ThemeColors | undefined,
  builtin: Readonly<Record<ThemeToken, string>>,
): Record<ThemeToken, string> {
  const own = normalizeThemeColors(colors)
  const resolved: Record<ThemeToken, string> = { ...builtin, ...own }
  for (const [token, from] of themeFallbacks(own)) {
    resolved[token] = resolved[from]
  }
  return resolved
}

/**
 * Resolves the token subset drawn by `ThemePreview` thumbnails using the shared `THEME_FALLBACKS`
 * inheritance rules so thumbnails stay consistent with `themeColors()` and runtime `themeCss()`.
 */
export function resolvePreviewColors(
  colors: ThemeColors | undefined,
  builtin: Readonly<Record<ThemeToken, string>>,
): Record<ThemePreviewToken, string> {
  const resolved = resolveThemeColors(colors, builtin)
  return Object.fromEntries(
    THEME_PREVIEW_TOKENS.map((token) => [token, resolved[token]]),
  ) as Record<ThemePreviewToken, string>
}

const PREVIEW_LIGHT_TEXT = '#ffffff'
const PREVIEW_DARK_TEXT = '#111111'

function parseSurfaceOrColor(value: string | undefined): Rgba | null {
  if (!value) return null
  return parseColor(value) ?? gradientFallbackColor(value)
}

/**
 * Resolves the scoped CSS variables for an uninstalled theme's Marketplace mock preview.
 * Applies `THEME_FALLBACKS` inheritance from the supplied colors and, when the listing summary
 * omits `primary-foreground` while customizing `primary-to` / `primary-from`, derives a WCAG AA
 * contrasting foreground so dark or vivid solid primary buttons do not inherit a low-contrast
 * built-in tint foreground (e.g. `#0a59cc` on `#14151b`).
 */
export function resolvePreviewStageColors(
  preview: ThemeColors | undefined,
  builtin: Readonly<Record<ThemeToken, string>>,
): Record<ThemeToken, string> {
  if (!preview) return { ...builtin }

  const own = normalizeThemeColors(preview)
  const resolved: Record<ThemeToken, string> = { ...builtin, ...own }
  for (const [token, from] of themeFallbacks(own)) {
    // Keep `primary-foreground` on the built-in value when omitted so the contrast check below can
    // preserve a readable built-in tint foreground (e.g. `#0a59cc` on `#dbeafe`) and only derive
    // a contrasting foreground when needed.
    if (token === 'primary-foreground') continue
    resolved[token] = resolved[from]
  }

  const hasCustomPrimary = own['primary-to'] !== undefined || own['primary-from'] !== undefined
  if (own['primary-foreground'] !== undefined || !hasCustomPrimary) {
    return resolved
  }

  const rawBg = parseSurfaceOrColor(resolved['primary-to'])
  if (!rawBg) return resolved
  const under =
    parseSurfaceOrColor(resolved['bg-surface']) ?? parseSurfaceOrColor(builtin['bg-surface'])
  const ctaBg =
    rawBg.a < 1 && under ? compositeColor(rawBg, { ...under, a: 1 }) : { ...rawBg, a: 1 }

  const builtinFg = parseColor(builtin['primary-foreground'])
  if (builtinFg && contrastRatio(builtinFg, ctaBg) >= MIN_CONTRAST) {
    return resolved
  }

  const paletteCandidates = [resolved['bg-surface'], resolved['text-primary']]
  for (const rawCandidate of paletteCandidates) {
    const parsed = parseSurfaceOrColor(rawCandidate)
    if (parsed && contrastRatio(parsed, ctaBg) >= MIN_CONTRAST) {
      resolved['primary-foreground'] = toHex(parsed)
      if (own['composer-send-fg'] === undefined) {
        resolved['composer-send-fg'] = resolved['primary-foreground']
      }
      return resolved
    }
  }

  let bestColor = PREVIEW_LIGHT_TEXT
  let bestRatio = -1
  for (const candidate of [...paletteCandidates, PREVIEW_LIGHT_TEXT, PREVIEW_DARK_TEXT]) {
    const parsed = parseSurfaceOrColor(candidate)
    if (!parsed) continue
    const ratio = contrastRatio(parsed, ctaBg)
    if (ratio > bestRatio) {
      bestRatio = ratio
      bestColor = toHex(parsed)
    }
  }
  resolved['primary-foreground'] = bestColor
  if (own['composer-send-fg'] === undefined) {
    resolved['composer-send-fg'] = bestColor
  }
  return resolved
}
