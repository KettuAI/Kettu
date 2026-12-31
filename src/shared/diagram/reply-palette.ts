// Semantic 8-hue light and dark palette for inline diagrams in replies (Mermaid and SVG).
// Each hue has balanced lightness and chroma with >= 7:1 ink-on-fill contrast in both modes.

export const REPLY_HUES = [
  'blue',
  'violet',
  'teal',
  'coral',
  'green',
  'amber',
  'red',
  'gray',
] as const

export type ReplyHue = (typeof REPLY_HUES)[number]

/** Order assigned to top-level groups and sequence participants. */
export const GROUP_HUE_ORDER: readonly ReplyHue[] = [
  'blue',
  'violet',
  'teal',
  'coral',
  'green',
  'amber',
]

/** Common color class aliases agents and authors write in Mermaid `class` statements. */
export const REPLY_HUE_ALIASES: Readonly<Record<string, ReplyHue>> = {
  blue: 'blue',
  sky: 'blue',
  indigo: 'blue',
  violet: 'violet',
  purple: 'violet',
  lavender: 'violet',
  teal: 'teal',
  cyan: 'teal',
  aqua: 'teal',
  coral: 'coral',
  orange: 'coral',
  peach: 'coral',
  pink: 'coral',
  rose: 'coral',
  green: 'green',
  emerald: 'green',
  mint: 'green',
  amber: 'amber',
  yellow: 'amber',
  gold: 'amber',
  red: 'red',
  crimson: 'red',
  danger: 'red',
  error: 'red',
  gray: 'gray',
  grey: 'gray',
  slate: 'gray',
  neutral: 'gray',
  muted: 'gray',
}

export interface HueSwatch {
  readonly fill: string
  readonly line: string
  readonly ink: string
  readonly wash: string
}

export interface ReplyDiagramBase {
  readonly bg: string
  readonly text: string
  readonly text2: string
  readonly edge: string
  readonly rule: string
}

export interface ReplyDiagramTheme {
  readonly dark: boolean
  readonly hues: Readonly<Record<ReplyHue, HueSwatch>>
  readonly base: ReplyDiagramBase
}

export const REPLY_HUES_LIGHT: Readonly<Record<ReplyHue, HueSwatch>> = {
  blue: { fill: '#e2f2ff', line: '#80afee', ink: '#224d85', wash: '#f3f9ff' },
  violet: { fill: '#f1ecff', line: '#b09fe9', ink: '#513f80', wash: '#f9f7ff' },
  teal: { fill: '#dbf7f4', line: '#62bfb7', ink: '#005c56', wash: '#f1fbfa' },
  coral: { fill: '#ffe9df', line: '#e59677', ink: '#7b3618', wash: '#fff6f2' },
  green: { fill: '#e1f7e6', line: '#7bbf8d', ink: '#145c30', wash: '#f3fbf4' },
  amber: { fill: '#fdeed6', line: '#d1a456', ink: '#6c4400', wash: '#fdf8ee' },
  red: { fill: '#ffe8e8', line: '#e79193', ink: '#7c3137', wash: '#fff5f5' },
  gray: { fill: '#eff0f3', line: '#a8acb5', ink: '#4a4d54', wash: '#f8f8f9' },
}

export const REPLY_HUES_DARK: Readonly<Record<ReplyHue, HueSwatch>> = {
  blue: { fill: '#1e3048', line: '#4b73a8', ink: '#bcd8ff', wash: '#151c26' },
  violet: { fill: '#302a46', line: '#7566a4', ink: '#d7cffc', wash: '#1c1a25' },
  teal: { fill: '#103633', line: '#2b817a', ink: '#afe2dc', wash: '#111f1d' },
  coral: { fill: '#44261a', line: '#a05e44', ink: '#fbc9b6', wash: '#251814' },
  green: { fill: '#1b3623', line: '#458157', ink: '#bae2c3', wash: '#141f17' },
  amber: { fill: '#3d2c0c', line: '#906a21', ink: '#edd2a6', wash: '#211b0f' },
  red: { fill: '#452425', line: '#a2595c', ink: '#fcc6c6', wash: '#251818' },
  gray: { fill: '#2e2f32', line: '#6e7278', ink: '#d3d6db', wash: '#1b1c1d' },
}

export const REPLY_BASE_LIGHT: ReplyDiagramBase = {
  bg: '#ffffff',
  text: '#383838',
  text2: '#5c5c5c',
  edge: '#8a919e',
  rule: '#dfe2e8',
}

export const REPLY_BASE_DARK: ReplyDiagramBase = {
  bg: '#141416',
  text: '#d0d0d0',
  text2: '#ababad',
  edge: '#7f8693',
  rule: '#34363f',
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const digits = m[1]!
  return [
    parseInt(digits.slice(0, 2), 16),
    parseInt(digits.slice(2, 4), 16),
    parseInt(digits.slice(4, 6), 16),
  ]
}

function formatHexRgb(r: number, g: number, b: number): string {
  const ch = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
  return `#${ch(r)}${ch(g)}${ch(b)}`
}

function blendHex(baseHex: string, tintHex: string, weight: number): string {
  const a = parseHexRgb(baseHex)
  const b = parseHexRgb(tintHex)
  if (!a || !b) return tintHex
  return formatHexRgb(
    a[0] * (1 - weight) + b[0] * weight,
    a[1] * (1 - weight) + b[1] * weight,
    a[2] * (1 - weight) + b[2] * weight,
  )
}

/**
 * Resolves the active reply diagram theme. On Kettu's built-in light and dark backgrounds the
 * handcrafted washes are used verbatim; on installed themes with a distinct page background each
 * group wash gently blends toward that background so surfaces stay harmonious.
 */
export function resolveReplyDiagramTheme(
  dark: boolean,
  overrides?: Partial<ReplyDiagramBase>,
): ReplyDiagramTheme {
  const defaultBase = dark ? REPLY_BASE_DARK : REPLY_BASE_LIGHT
  const defaultHues = dark ? REPLY_HUES_DARK : REPLY_HUES_LIGHT
  const base: ReplyDiagramBase = {
    bg: overrides?.bg || defaultBase.bg,
    text: overrides?.text || defaultBase.text,
    text2: overrides?.text2 || defaultBase.text2,
    edge: overrides?.edge || defaultBase.edge,
    rule: overrides?.rule || defaultBase.rule,
  }
  if (base.bg.toLowerCase() === defaultBase.bg.toLowerCase() || !parseHexRgb(base.bg)) {
    return { dark, hues: defaultHues, base }
  }
  const washWeight = dark ? 0.3 : 0.36
  const hues = Object.fromEntries(
    REPLY_HUES.map((hue) => {
      const swatch = defaultHues[hue]
      return [hue, { ...swatch, wash: blendHex(base.bg, swatch.fill, washWeight) }]
    }),
  ) as Record<ReplyHue, HueSwatch>
  return { dark, hues, base }
}

/** Maps an author-specified sRGB color (`#rrggbb` or 0..1 RGB) to its nearest semantic hue. */
export function nearestReplyHue(color: string | { r: number; g: number; b: number }): ReplyHue {
  let r: number
  let g: number
  let b: number
  if (typeof color === 'string') {
    const rgb = parseHexRgb(color)
    if (!rgb) return 'gray'
    r = rgb[0] / 255
    g = rgb[1] / 255
    b = rgb[2] / 255
  } else {
    r = color.r
    g = color.g
    b = color.b
  }
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  const d = mx - mn
  if (d < 0.03) return 'gray'
  const h = 60 * (mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4)
  if (h < 14 || h >= 335) return 'red'
  if (h < 36) return 'coral'
  if (h < 65) return 'amber'
  if (h < 160) return 'green'
  if (h < 192) return 'teal'
  if (h < 243) return 'blue'
  return 'violet'
}

/**
 * Resolves a class name or alias (e.g. `red`, `purple`, `orange`) to a ReplyHue, or undefined.
 */
export function resolveReplyHueName(name: string): ReplyHue | undefined {
  const key = name.trim().toLowerCase()
  return Object.hasOwn(REPLY_HUE_ALIASES, key) ? REPLY_HUE_ALIASES[key] : undefined
}

/**
 * CSS custom property map injected into agent-authored SVGs that reference Kettu's theme-aware
 * `--kettu-*` (or `--diagram-*`) palette variables.
 */
export function replySvgPaletteVars(theme: ReplyDiagramTheme): Record<string, string> {
  const vars: Record<string, string> = {
    '--kettu-bg': theme.base.bg,
    '--kettu-text': theme.base.text,
    '--kettu-muted': theme.base.text2,
    '--kettu-edge': theme.base.edge,
    '--kettu-line': theme.base.edge,
    '--kettu-rule': theme.base.rule,
    '--diagram-label-bg': theme.base.bg,
    '--diagram-edge': theme.base.edge,
    '--diagram-node-bg': theme.base.bg,
    '--diagram-node-border': theme.base.rule,
  }
  for (const hue of REPLY_HUES) {
    const s = theme.hues[hue]
    vars[`--kettu-${hue}-fill`] = s.fill
    vars[`--kettu-${hue}-stroke`] = s.line
    vars[`--kettu-${hue}-line`] = s.line
    vars[`--kettu-${hue}-text`] = s.ink
    vars[`--kettu-${hue}-ink`] = s.ink
    vars[`--kettu-${hue}-wash`] = s.wash
    vars[`--kettu-${hue}-bg`] = s.wash
    vars[`--diagram-${hue}-fill`] = s.fill
    vars[`--diagram-${hue}-line`] = s.line
    vars[`--diagram-${hue}-ink`] = s.ink
    vars[`--diagram-${hue}-wash`] = s.wash
  }
  return vars
}

/** Serializes `replySvgPaletteVars` as a compact `:root{...}` block for standalone SVG styles. */
export function replySvgThemeCss(theme: ReplyDiagramTheme): string {
  const decls = Object.entries(replySvgPaletteVars(theme))
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  return `:root{${decls}}`
}
