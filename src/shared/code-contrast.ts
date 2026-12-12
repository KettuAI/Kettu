// Code syntax color sanitization (colors only) and WCAG 4.5:1 lightness lifting in OKLCH.

import { contrastRatio, MIN_CONTRAST, parseColor, toHex, type Rgba, type ThemeMode } from './themes'

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 }
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 }

// Built-in --bg-code-block fallback colors (matching src/renderer/src/styles/tokens.css).
export const DEFAULT_CODE_BLOCK_BG: Record<ThemeMode, Rgba> = {
  light: { r: 245 / 255, g: 245 / 255, b: 247 / 255, a: 1 },
  dark: { r: 27 / 255, g: 27 / 255, b: 31 / 255, a: 1 },
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  const clamped = clamp01(c)
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055
}

function rgbToOklch(color: Rgba): { l: number; c: number; h: number } {
  const r = srgbToLinear(color.r)
  const g = srgbToLinear(color.g)
  const b = srgbToLinear(color.b)
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
  const b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  const C = Math.hypot(a, b_)
  const H = C < 1e-7 ? 0 : Math.atan2(b_, a)
  return { l: L, c: C, h: H }
}

function oklchToRgb(l: number, c: number, h: number, alpha: number): Rgba {
  const a = c * Math.cos(h)
  const b = c * Math.sin(h)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return {
    r: linearToSrgb(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_),
    g: linearToSrgb(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_),
    b: linearToSrgb(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_),
    a: clamp01(alpha),
  }
}

/**
 * Adjusts `fg` lightness in OKLCH until it reaches `minRatio` over opaque `bg`, preserving hue.
 * Returns `fg` unchanged when it already passes.
 */
export function liftColorContrast(fg: Rgba, bg: Rgba, minRatio: number = MIN_CONTRAST): Rgba {
  const opaqueBg: Rgba = { ...bg, a: 1 }
  if (contrastRatio(fg, opaqueBg) >= minRatio) return fg

  const { l: startL, c: startC, h } = rgbToOklch(fg)
  const darken = contrastRatio(BLACK, opaqueBg) >= contrastRatio(WHITE, opaqueBg)
  const quantize8Bit = (color: Rgba): Rgba => ({
    r: Math.round(clamp01(color.r) * 255) / 255,
    g: Math.round(clamp01(color.g) * 255) / 255,
    b: Math.round(clamp01(color.b) * 255) / 255,
    a: 1,
  })
  const sampleAt = (t: number): Rgba => {
    const l = darken ? startL * (1 - t) : startL + (1 - startL) * t
    // Taper chroma smoothly near gamut endpoints so pure black/white remains reachable.
    const chromaScale = t > 0.7 ? Math.max(0, 1 - ((t - 0.7) / 0.3) ** 2) : 1
    return quantize8Bit(oklchToRgb(l, startC * chromaScale, h, 1))
  }

  let lo = 0
  let hi = 1
  if (contrastRatio(sampleAt(1), opaqueBg) < minRatio) {
    return darken ? BLACK : WHITE
  }
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2
    if (contrastRatio(sampleAt(mid), opaqueBg) >= minRatio) hi = mid
    else lo = mid
  }
  return sampleAt(hi)
}

/** Lifts a CSS color string to reach `minRatio` on `bg`, leaving non-color tokens (e.g. `var()`) intact. */
export function liftHexContrast(
  rawColor: string,
  bg: Rgba,
  minRatio: number = MIN_CONTRAST,
): string {
  const parsed = parseColor(rawColor)
  if (!parsed || parsed.a === 0) return rawColor
  const lifted = liftColorContrast(parsed, bg, minRatio)
  return toHex(lifted, bg)
}

export interface SanitizedCodeRule {
  scope?: string | string[]
  settings: {
    foreground?: string
    fontStyle?: string
  }
}

export interface SanitizedCodeTheme {
  name: string
  type: ThemeMode
  fg: string
  bg: string
  colors: Record<string, string>
  settings: SanitizedCodeRule[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeScope(raw: unknown): string | string[] | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (Array.isArray(raw)) {
    const kept = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    return kept.length > 0 ? kept : undefined
  }
  return undefined
}

/**
 * Extracts a colors-only Shiki/TextMate theme from a validated package JSON payload.
 * Drops background overrides, font styles, and non-color properties.
 */
export function sanitizePackageCodeTheme(
  raw: unknown,
  name: string,
  mode: ThemeMode,
): SanitizedCodeTheme | null {
  if (!isRecord(raw)) return null
  const colorsMap = isRecord(raw['colors']) ? raw['colors'] : null
  const editorFgRaw = colorsMap?.['editor.foreground']
  let fg =
    typeof editorFgRaw === 'string' && parseColor(editorFgRaw) !== null
      ? editorFgRaw.trim()
      : 'var(--text-primary)'

  const lineNumberRaw = colorsMap?.['editorLineNumber.foreground']
  const lineNumberFg =
    typeof lineNumberRaw === 'string' && parseColor(lineNumberRaw) !== null
      ? lineNumberRaw.trim()
      : undefined

  const rawRules = raw['tokenColors'] ?? raw['settings']
  const settings: SanitizedCodeRule[] = []
  if (Array.isArray(rawRules)) {
    for (const entry of rawRules) {
      if (!isRecord(entry)) continue
      const entrySettings = isRecord(entry['settings']) ? entry['settings'] : null
      if (!entrySettings) continue
      const rawFg = entrySettings['foreground']
      if (typeof rawFg !== 'string' || parseColor(rawFg) === null) continue
      const color = rawFg.trim()
      const scope = sanitizeScope(entry['scope'])
      if (scope === undefined) {
        if (fg === 'var(--text-primary)') fg = color
        continue
      }
      settings.push({ scope, settings: { foreground: color } })
    }
  }

  return {
    name,
    type: mode,
    fg,
    bg: 'var(--bg-code-block)',
    colors: {
      'editor.foreground': fg,
      'editor.background': 'var(--bg-code-block)',
      ...(lineNumberFg ? { 'editorLineNumber.foreground': lineNumberFg } : {}),
    },
    settings,
  }
}

/** Lifts every concrete foreground color in a code theme to at least `minRatio` over `bg`. */
export function liftCodeThemeColors(
  theme: SanitizedCodeTheme,
  bg: Rgba,
  minRatio: number = MIN_CONTRAST,
): SanitizedCodeTheme {
  const fg = liftHexContrast(theme.fg, bg, minRatio)
  const colors: Record<string, string> = { ...theme.colors }
  if (colors['editor.foreground']) {
    colors['editor.foreground'] = liftHexContrast(colors['editor.foreground'], bg, minRatio)
  } else {
    colors['editor.foreground'] = fg
  }
  if (colors['editorLineNumber.foreground']) {
    colors['editorLineNumber.foreground'] = liftHexContrast(
      colors['editorLineNumber.foreground'],
      bg,
      minRatio,
    )
  }
  colors['editor.background'] = 'var(--bg-code-block)'

  const settings: SanitizedCodeRule[] = theme.settings.map((rule) => {
    const ruleFg = rule.settings.foreground
    if (!ruleFg) return rule
    return {
      ...rule,
      settings: {
        ...rule.settings,
        foreground: liftHexContrast(ruleFg, bg, minRatio),
      },
    }
  })

  return {
    ...theme,
    fg,
    bg: 'var(--bg-code-block)',
    colors,
    settings,
  }
}

/**
 * Lifts every concrete foreground color in a bundled Shiki theme registration to at least
 * `minRatio` over `bg`, keeping its font styles while letting Kettu own the code background.
 */
export function liftBundledShikiTheme(
  raw: unknown,
  name: string,
  mode: ThemeMode,
  bg: Rgba,
  minRatio: number = MIN_CONTRAST,
): SanitizedCodeTheme | null {
  if (!isRecord(raw)) return null
  const rawColors = isRecord(raw['colors']) ? raw['colors'] : {}
  const editorFgRaw =
    typeof raw['fg'] === 'string'
      ? raw['fg']
      : typeof rawColors['editor.foreground'] === 'string'
        ? rawColors['editor.foreground']
        : 'var(--text-primary)'
  const lineNumberRaw =
    typeof rawColors['editorLineNumber.foreground'] === 'string'
      ? rawColors['editorLineNumber.foreground']
      : undefined

  const rawRules = raw['tokenColors'] ?? raw['settings']
  const settings: SanitizedCodeRule[] = []
  if (Array.isArray(rawRules)) {
    for (const entry of rawRules) {
      if (!isRecord(entry)) continue
      const entrySettings = isRecord(entry['settings']) ? entry['settings'] : null
      if (!entrySettings) continue
      const fgVal =
        typeof entrySettings['foreground'] === 'string'
          ? entrySettings['foreground'].trim()
          : undefined
      const fontStyleVal =
        typeof entrySettings['fontStyle'] === 'string'
          ? entrySettings['fontStyle'].trim()
          : undefined
      if (!fgVal && !fontStyleVal) continue
      const scope = sanitizeScope(entry['scope'])
      if (scope === undefined) continue
      settings.push({
        scope,
        settings: {
          ...(fgVal ? { foreground: fgVal } : {}),
          ...(fontStyleVal ? { fontStyle: fontStyleVal } : {}),
        },
      })
    }
  }

  return liftCodeThemeColors(
    {
      name,
      type: mode,
      fg: editorFgRaw,
      bg: 'var(--bg-code-block)',
      colors: {
        'editor.foreground': editorFgRaw,
        'editor.background': 'var(--bg-code-block)',
        ...(lineNumberRaw ? { 'editorLineNumber.foreground': lineNumberRaw } : {}),
      },
      settings,
    },
    bg,
    minRatio,
  )
}
