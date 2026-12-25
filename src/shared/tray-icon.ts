import type { AppIcon } from './settings'

/** All selectable tray / menu bar icon styles, in picker order. */
export const TRAY_ICON_STYLES = ['auto', 'brand', 'app-icon', 'white', 'black', 'color'] as const
export type TrayIconStyle = (typeof TRAY_ICON_STYLES)[number]

/** Default custom tint color (Kettu fox orange). */
export const DEFAULT_TRAY_ICON_COLOR = '#FA5615'

/** Curated custom tint presets shown in Settings > Appearance. */
export const TRAY_ICON_SWATCHES = [
  { id: 'fox', hex: '#FA5615' },
  { id: 'blue', hex: '#3C85E9' },
  { id: 'mint', hex: '#10B981' },
  { id: 'violet', hex: '#7C3AED' },
  { id: 'amber', hex: '#F59E0B' },
  { id: 'rose', hex: '#E11D48' },
] as const

export type TrayIconSwatchId = (typeof TRAY_ICON_SWATCHES)[number]['id']

/** Flat-layered fox glyph paths on the 1024-unit icon geometry (100 / 85 / 55 / 62% opacity). */
export const TRAY_FOX_PATHS = {
  earLeft:
    'M 328 324.5 C 353 323.5 493.8 388.3 559.5 494.5 C 526 560.5 425 635.5 350.5 638.5 C 311.5 583.8 292.6 489.2 300 408 C 307.2 358.1 316.5 325.1 328 324.5 Z',
  innerLeft:
    'M 328 324.5 C 382 369.5 426 446.5 454.5 540.5 C 425 580 380 617 350.5 638.5 C 311.5 583.8 292.6 489.2 300 408 C 307.2 358.1 316.5 325.1 328 324.5 Z',
  earRight:
    'M 912 324.5 C 887 323.5 746.2 388.3 680.5 494.5 C 714 560.5 815 635.5 889.5 638.5 C 928.5 583.8 947.4 489.2 940 408 C 932.8 358.1 923.5 325.1 912 324.5 Z',
  innerRight:
    'M 912 324.5 C 858 369.5 814 446.5 785.5 540.5 C 815 580 860 617 889.5 638.5 C 928.5 583.8 947.4 489.2 940 408 C 932.8 358.1 923.5 325.1 912 324.5 Z',
  forehead:
    'M 362 633 C 417.3 543.8 521.9 488 620 488 C 718.1 488 822.7 543.8 878 633 C 882 651 861.6 709.9 847.6 719.9 C 786.5 754.8 730.1 804.6 687.6 847.9 C 657.2 879.4 630 928 620 928 C 610 928 582.8 879.4 552.4 847.9 C 509.9 804.6 453.5 754.8 392.4 719.9 C 378.4 709.9 358 651 362 633 Z',
  cheekLeft:
    'M 360.5 624.5 C 413.1 605.5 475.4 636.9 512.5 675.5 C 589.4 755.3 595 844.1 620 922 L 624 925 L 626.9 928.8 C 622.9 929.5 623 929.5 620 929.5 C 590.6 929.5 568.5 890.1 539.5 860.5 C 497.5 817.6 443.1 769.4 383.5 735.5 C 359.9 722.1 339.5 712.3 323.5 700.5 C 306.7 688.1 309.8 670 319.5 657.5 C 330.1 643.8 345.8 629.8 360.5 624.5 Z',
  cheekRight:
    'M 879.5 624.5 C 826.9 605.5 764.6 636.9 727.5 675.5 C 650.6 755.3 645 844.1 620 922 L 616 925 L 613.1 928.8 C 617.1 929.5 617 929.5 620 929.5 C 649.4 929.5 671.5 890.1 700.5 860.5 C 742.5 817.6 796.9 769.4 856.5 735.5 C 880.1 722.1 900.5 712.3 916.5 700.5 C 933.3 688.1 930.2 670 920.5 657.5 C 909.9 643.8 894.2 629.8 879.5 624.5 Z',
} as const

/** Luminance mask levels for the monochrome/tinted layered tray fox. */
export const TRAY_MONO_LAYERS: ReadonlyArray<readonly [string, string]> = [
  [TRAY_FOX_PATHS.earLeft, 'rgb(217,217,217)'],
  [TRAY_FOX_PATHS.innerLeft, 'rgb(140,140,140)'],
  [TRAY_FOX_PATHS.earRight, 'rgb(217,217,217)'],
  [TRAY_FOX_PATHS.innerRight, 'rgb(140,140,140)'],
  [TRAY_FOX_PATHS.forehead, 'rgb(255,255,255)'],
  [TRAY_FOX_PATHS.cheekLeft, 'rgb(158,158,158)'],
  [TRAY_FOX_PATHS.cheekRight, 'rgb(158,158,158)'],
]

/** High-contrast flat 3-tone brand orange fox layers tuned for 16–48 px tray/menu bar clarity. */
export const TRAY_BRAND_LAYERS: ReadonlyArray<readonly [string, string]> = [
  [TRAY_FOX_PATHS.earLeft, '#FF863E'],
  [TRAY_FOX_PATHS.innerLeft, '#FFD4B4'],
  [TRAY_FOX_PATHS.earRight, '#F5722C'],
  [TRAY_FOX_PATHS.innerRight, '#FFC49C'],
  [TRAY_FOX_PATHS.forehead, '#FA5615'],
  [TRAY_FOX_PATHS.cheekLeft, '#FFF0E2'],
  [TRAY_FOX_PATHS.cheekRight, '#FFE0C7'],
]

/** App icon tile luminance hints used to add a subtle 0.5 px adaptive outline on matching bars. */
export const DARK_TILE_APP_ICONS: ReadonlySet<AppIcon> = new Set<AppIcon>([
  'ink',
  'ink-sheets',
  'origami-ink',
  'origami-night',
  'origami-indigo',
  'curled-night',
  'curled-snow',
])

export const LIGHT_TILE_APP_ICONS: ReadonlySet<AppIcon> = new Set<AppIcon>([
  'paper',
  'paper-sheets',
  'origami-warm',
  'origami-paper',
  'curled-warm',
  'curled-ink',
])

/** Preview bar background luminance samples (matching the CSS preview tokens in tokens.css). */
export const TRAY_PREVIEW_BAR_HEX = {
  'win-navy': '#0C3272',
  'win-light': '#EEF3F9',
  'win-dark': '#1E1F22',
  'win-mica': '#26465C',
  'mac-light': '#E9EDF2',
  'mac-dark': '#22242A',
  'mac-color': '#184B5C',
  'mac-notch': '#080809',
  'lin-gnome': '#141416',
  'lin-kde': '#EFF0F1',
} as const

export type TrayPreviewSceneId = keyof typeof TRAY_PREVIEW_BAR_HEX

export const TRAY_MONOCHROME_HEX = {
  white: '#FFFFFF',
  black: '#000000',
  brandPeakLight: '#FFF0E2',
} as const

export function isTrayIconStyle(value: unknown): value is TrayIconStyle {
  return (TRAY_ICON_STYLES as readonly unknown[]).includes(value)
}

/** Accepts any known tray icon style; returns null otherwise. */
export function normalizeTrayIconStyle(value: unknown): TrayIconStyle | null {
  return isTrayIconStyle(value) ? value : null
}

/** Platform default tray style: brand fox on Windows, monochrome auto on macOS and Linux. */
export function defaultTrayIconStyle(platform: string): TrayIconStyle {
  return platform === 'win32' ? 'brand' : 'auto'
}

/** Resolves a stored tray icon style (or null for platform default) to an effective style. */
export function resolveTrayIconStyle(
  value: TrayIconStyle | null | undefined,
  platform: string,
): TrayIconStyle {
  return value && isTrayIconStyle(value) ? value : defaultTrayIconStyle(platform)
}

/** Normalizes a `#RGB` or `#RRGGBB` string to uppercase `#RRGGBB`, or returns null if invalid. */
export function normalizeTrayIconColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = trimmed
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase()
  }
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return trimmed.toUpperCase()
  }
  return null
}

/**
 * Parses a complete 6-digit hex color (with or without `#`) for live preview while typing.
 * Never expands 3-digit shorthand so users can type a 6-digit color character by character.
 */
export function parseLiveHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const digits = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (/^[0-9a-f]{6}$/i.test(digits)) {
    return `#${digits.toUpperCase()}`
  }
  return null
}

/**
 * Normalizes a hex color on commit (Enter or blur): adds a missing `#`, expands 3-digit
 * shorthand, and uppercases to `#RRGGBB`, or returns null when invalid.
 */
export function commitHexColorInput(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const digits = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (/^[0-9a-f]{3}$/i.test(digits)) {
    const [r, g, b] = digits
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase()
  }
  if (/^[0-9a-f]{6}$/i.test(digits)) {
    return `#${digits.toUpperCase()}`
  }
  return null
}

export function isTrayIconColor(value: unknown): value is string {
  return normalizeTrayIconColor(value) !== null
}

/** Parses `#RRGGBB` into `[r, g, b]` bytes (0–255). */
export function hexToRgb(hex: string): [number, number, number] {
  const normalized = normalizeTrayIconColor(hex) ?? DEFAULT_TRAY_ICON_COLOR
  return [
    Number.parseInt(normalized.slice(1, 3), 16),
    Number.parseInt(normalized.slice(3, 5), 16),
    Number.parseInt(normalized.slice(5, 7), 16),
  ]
}

/** WCAG 2.1 relative luminance for 8-bit sRGB channels. */
export function relativeLuminance(r: number, g: number, b: number): number {
  const channel = (v: number): number => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG 2.1 contrast ratio between two `#RRGGBB` colors (1.0 – 21.0). */
export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(...hexToRgb(fgHex))
  const l2 = relativeLuminance(...hexToRgb(bgHex))
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

/**
 * Evaluates contrast of a tray icon style against a preview bar background. Non-text UI graphics
 * use WCAG 1.4.11's 3.0:1 threshold.
 */
export function evaluateTrayContrast(
  style: TrayIconStyle,
  color: string,
  bgHex: string,
  bgDark: boolean,
): { ratio: number; low: boolean } {
  if (style === 'brand') {
    const ratio = Math.max(
      contrastRatio(DEFAULT_TRAY_ICON_COLOR, bgHex),
      contrastRatio(TRAY_MONOCHROME_HEX.brandPeakLight, bgHex),
    )
    return { ratio, low: false }
  }
  if (style === 'app-icon') {
    return { ratio: 6.2, low: false }
  }
  const fg: string =
    style === 'auto'
      ? bgDark
        ? TRAY_MONOCHROME_HEX.white
        : TRAY_MONOCHROME_HEX.black
      : style === 'white'
        ? TRAY_MONOCHROME_HEX.white
        : style === 'black'
          ? TRAY_MONOCHROME_HEX.black
          : (normalizeTrayIconColor(color) ?? DEFAULT_TRAY_ICON_COLOR)
  const ratio = contrastRatio(fg, bgHex)
  return { ratio, low: ratio < 3.0 }
}
