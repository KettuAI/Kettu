// Normalizes CSS color values (including modern CSS Color 4/5 expressions such as `color-mix()`,
// `oklch()`, `oklab()`, `color(srgb ...)`, and `light-dark()`) into legacy sRGB strings (`#rrggbb`
// for opaque colors, `rgba(r, g, b, a)` for translucent colors) accepted by libraries like
// Mermaid/khroma, xterm.js, and standalone SVG viewers.

import { parseColor, type Rgba } from '@shared/themes'

const MAX_RECURSION_DEPTH = 16
const MAX_VAR_DEPTH = 8
const POWERLESS_CHROMA_EPSILON = 1e-6
const OPAQUE_ALPHA_THRESHOLD = 0.99995
const RGBA_FN = 'rgba'

const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const PERCENT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%$/i

const BASIC_KEYWORDS: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 1, g: 1, b: 1, a: 1 },
}

export interface CssColorParseOptions {
  /** Resolves a CSS custom property name (including leading `--`) to its raw value. */
  resolveVar?: (name: string) => string
}

export interface CssColorResolverOptions extends CssColorParseOptions {
  /** Element under which a temporary probe node is attached to inherit color-scheme and vars. */
  root?: Element | null
}

export interface CssColorResolver {
  /** Resolves a CSS color string into `#rrggbb` or `rgba(r, g, b, a)`, or `null` if invalid. */
  resolve(value: string): string | null
  /** Cleans up any temporary DOM nodes created during resolution. */
  dispose(): void
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function decodeSrgbChannel(channel: number): number {
  const c = clamp01(channel)
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function encodeSrgbChannel(linear: number): number {
  const c = clamp01(linear)
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
}

function srgbToOklab(color: Rgba): { L: number; a: number; b: number } {
  const r = decodeSrgbChannel(color.r)
  const g = decodeSrgbChannel(color.g)
  const b = decodeSrgbChannel(color.b)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  }
}

function oklabToSrgb(L: number, a: number, b: number, alpha: number): Rgba {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return {
    r: encodeSrgbChannel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: encodeSrgbChannel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: encodeSrgbChannel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: clamp01(alpha),
  }
}

function srgbToOklch(color: Rgba): { L: number; C: number; H: number | null } {
  const { L, a, b } = srgbToOklab(color)
  const C = Math.hypot(a, b)
  if (C < POWERLESS_CHROMA_EPSILON) {
    return { L, C: 0, H: null }
  }
  const H = ((((Math.atan2(b, a) * 180) / Math.PI) % 360) + 360) % 360
  return { L, C, H }
}

type HueMethod = 'shorter' | 'longer' | 'increasing' | 'decreasing'

function interpolateHue(
  h1: number | null,
  h2: number | null,
  w1: number,
  w2: number,
  method: HueMethod,
): number {
  if (h1 === null && h2 === null) return 0
  if (h1 === null) return h2!
  if (h2 === null) return h1
  let a = ((h1 % 360) + 360) % 360
  let b = ((h2 % 360) + 360) % 360
  const diff = b - a
  if (method === 'shorter') {
    if (diff > 180) a += 360
    else if (diff < -180) b += 360
  } else if (method === 'longer') {
    if (diff > 0 && diff < 180) a += 360
    else if (diff > -180 && diff <= 0) b += 360
  } else if (method === 'increasing') {
    if (b < a) b += 360
  } else if (method === 'decreasing') {
    if (a < b) a += 360
  }
  return (((a * w1 + b * w2) % 360) + 360) % 360
}

/** Splits a string on top-level commas while respecting nested parentheses. */
function splitTopLevelCommas(input: string): string[] | null {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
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

/** Splits a string on top-level whitespace while keeping parenthesized calls intact. */
function splitTopLevelTokens(input: string): string[] | null {
  const tokens: string[] = []
  let depth = 0
  let start = -1
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    const isSpace = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
    if (ch === '(') {
      if (start < 0) start = i
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth < 0) return null
    } else if (isSpace && depth === 0) {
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

/** Expands CSS `var(--name[, fallback])` calls when a custom property resolver is supplied. */
function expandCssVars(
  input: string,
  resolveVar: (name: string) => string,
  depth = 0,
  seen = new Set<string>(),
): string | null {
  if (!input.includes('var(') && !input.includes('VAR(')) return input
  if (depth > MAX_VAR_DEPTH) return null
  let out = ''
  let i = 0
  while (i < input.length) {
    const slice = input.slice(i)
    const match = /^var\(/i.exec(slice)
    if (!match) {
      out += input[i]
      i += 1
      continue
    }
    // Find matching closing parenthesis.
    let parenDepth = 1
    let j = i + match[0].length
    while (j < input.length && parenDepth > 0) {
      if (input[j] === '(') parenDepth += 1
      else if (input[j] === ')') parenDepth -= 1
      j += 1
    }
    if (parenDepth !== 0) return null
    const inner = input.slice(i + match[0].length, j - 1)
    const parts = splitTopLevelCommas(inner)
    if (!parts || parts.length === 0) return null
    const varName = parts[0]!.trim()
    if (!varName.startsWith('--') || seen.has(varName)) return null
    const rawValue = resolveVar(varName).trim()
    const fallback = parts.length > 1 ? parts.slice(1).join(',').trim() : ''
    const chosen = rawValue || fallback
    if (!chosen) return null
    const nextSeen = new Set(seen)
    nextSeen.add(varName)
    const expanded = expandCssVars(chosen, resolveVar, depth + 1, nextSeen)
    if (expanded === null) return null
    out += expanded
    i = j
  }
  return out
}

function parseUnitInterval(token: string): number | null {
  const lower = token.toLowerCase()
  if (lower === 'none') return 0
  if (PERCENT_RE.test(lower)) {
    const n = Number(lower.slice(0, -1))
    return Number.isFinite(n) ? n / 100 : null
  }
  if (NUMBER_RE.test(lower)) {
    const n = Number(lower)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Parses `color(srgb r g b [/ a])` and `color(srgb-linear r g b [/ a])`. */
function parseColorSpaceFunction(source: string): Rgba | null {
  const match = /^color\(\s*(srgb|srgb-linear)\s+(.+?)\s*\)$/i.exec(source)
  if (!match) return null
  const space = match[1]!.toLowerCase()
  const body = match[2]!
  const slashParts = body.split('/')
  if (slashParts.length > 2) return null
  const channels = slashParts[0]!.trim().split(/\s+/)
  if (channels.length !== 3) return null
  const rRaw = parseUnitInterval(channels[0]!)
  const gRaw = parseUnitInterval(channels[1]!)
  const bRaw = parseUnitInterval(channels[2]!)
  if (rRaw === null || gRaw === null || bRaw === null) return null
  const alphaRaw = slashParts[1] !== undefined ? parseUnitInterval(slashParts[1].trim()) : 1
  if (alphaRaw === null) return null
  if (space === 'srgb-linear') {
    return {
      r: encodeSrgbChannel(rRaw),
      g: encodeSrgbChannel(gRaw),
      b: encodeSrgbChannel(bRaw),
      a: clamp01(alphaRaw),
    }
  }
  return {
    r: clamp01(rRaw),
    g: clamp01(gRaw),
    b: clamp01(bRaw),
    a: clamp01(alphaRaw),
  }
}

interface ParsedMixStop {
  color: string
  percent: number | null
}

function parseMixStop(raw: string): ParsedMixStop | null {
  const tokens = splitTopLevelTokens(raw.trim())
  if (!tokens || tokens.length === 0 || tokens.length > 2) return null
  if (tokens.length === 1) {
    return { color: tokens[0]!, percent: null }
  }
  const [first, second] = tokens as [string, string]
  const firstIsPct = PERCENT_RE.test(first)
  const secondIsPct = PERCENT_RE.test(second)
  if (firstIsPct === secondIsPct) return null
  const pctText = firstIsPct ? first : second
  const color = firstIsPct ? second : first
  const percent = Number(pctText.slice(0, -1))
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  return { color, percent }
}

type MixSpace =
  | { space: 'srgb' }
  | { space: 'srgb-linear' }
  | { space: 'oklab' }
  | { space: 'oklch'; hueMethod: HueMethod }

function parseMixMethod(raw: string): MixSpace | null {
  const tokens = raw.trim().toLowerCase().split(/\s+/)
  if (tokens[0] !== 'in') return null
  const space = tokens[1]
  if (space === 'srgb' || space === 'srgb-linear' || space === 'oklab') {
    return tokens.length === 2 ? { space } : null
  }
  if (space === 'oklch') {
    if (tokens.length === 2) return { space: 'oklch', hueMethod: 'shorter' }
    if (
      tokens.length === 4 &&
      tokens[3] === 'hue' &&
      (tokens[2] === 'shorter' ||
        tokens[2] === 'longer' ||
        tokens[2] === 'increasing' ||
        tokens[2] === 'decreasing')
    ) {
      return { space: 'oklch', hueMethod: tokens[2] }
    }
  }
  return null
}

function premulMix(
  c1: number,
  a1: number,
  w1: number,
  c2: number,
  a2: number,
  w2: number,
  alpha: number,
): number {
  return (c1 * a1 * w1 + c2 * a2 * w2) / alpha
}

function parseColorMix(
  source: string,
  options: CssColorParseOptions | undefined,
  depth: number,
): Rgba | null {
  if (depth > MAX_RECURSION_DEPTH) return null
  const match = /^color-mix\(([\s\S]+)\)$/i.exec(source)
  if (!match) return null
  const args = splitTopLevelCommas(match[1]!)
  if (!args || args.length !== 3) return null
  const method = parseMixMethod(args[0]!)
  if (!method) return null
  const stop1 = parseMixStop(args[1]!)
  const stop2 = parseMixStop(args[2]!)
  if (!stop1 || !stop2) return null

  // CSS Color 5 percent normalization.
  const p1 = stop1.percent ?? (stop2.percent === null ? 50 : 100 - stop2.percent)
  const p2 = stop2.percent ?? (stop1.percent === null ? 50 : 100 - stop1.percent)
  const sum = p1 + p2
  if (sum <= 0) return null
  const alphaMultiplier = sum < 100 ? sum / 100 : 1
  const w1 = p1 / sum
  const w2 = p2 / sum

  const c1 = parseCssColorInternal(stop1.color, options, depth + 1)
  const c2 = parseCssColorInternal(stop2.color, options, depth + 1)
  if (!c1 || !c2) return null

  const mixedAlpha = c1.a * w1 + c2.a * w2
  if (mixedAlpha <= 0) {
    return { r: 0, g: 0, b: 0, a: 0 }
  }
  const finalAlpha = clamp01(mixedAlpha * alphaMultiplier)

  if (method.space === 'srgb') {
    return {
      r: clamp01(premulMix(c1.r, c1.a, w1, c2.r, c2.a, w2, mixedAlpha)),
      g: clamp01(premulMix(c1.g, c1.a, w1, c2.g, c2.a, w2, mixedAlpha)),
      b: clamp01(premulMix(c1.b, c1.a, w1, c2.b, c2.a, w2, mixedAlpha)),
      a: finalAlpha,
    }
  }

  if (method.space === 'srgb-linear') {
    const r = premulMix(
      decodeSrgbChannel(c1.r),
      c1.a,
      w1,
      decodeSrgbChannel(c2.r),
      c2.a,
      w2,
      mixedAlpha,
    )
    const g = premulMix(
      decodeSrgbChannel(c1.g),
      c1.a,
      w1,
      decodeSrgbChannel(c2.g),
      c2.a,
      w2,
      mixedAlpha,
    )
    const b = premulMix(
      decodeSrgbChannel(c1.b),
      c1.a,
      w1,
      decodeSrgbChannel(c2.b),
      c2.a,
      w2,
      mixedAlpha,
    )
    return {
      r: encodeSrgbChannel(r),
      g: encodeSrgbChannel(g),
      b: encodeSrgbChannel(b),
      a: finalAlpha,
    }
  }

  if (method.space === 'oklab') {
    const lab1 = srgbToOklab(c1)
    const lab2 = srgbToOklab(c2)
    const L = premulMix(lab1.L, c1.a, w1, lab2.L, c2.a, w2, mixedAlpha)
    const a = premulMix(lab1.a, c1.a, w1, lab2.a, c2.a, w2, mixedAlpha)
    const b = premulMix(lab1.b, c1.a, w1, lab2.b, c2.a, w2, mixedAlpha)
    return oklabToSrgb(L, a, b, finalAlpha)
  }

  const lch1 = srgbToOklch(c1)
  const lch2 = srgbToOklch(c2)
  const L = premulMix(lch1.L, c1.a, w1, lch2.L, c2.a, w2, mixedAlpha)
  const C = premulMix(lch1.C, c1.a, w1, lch2.C, c2.a, w2, mixedAlpha)
  const H = interpolateHue(lch1.H, lch2.H, w1, w2, method.hueMethod)
  const rad = (H * Math.PI) / 180
  return oklabToSrgb(L, C * Math.cos(rad), C * Math.sin(rad), finalAlpha)
}

function parseCssColorInternal(
  value: string,
  options: CssColorParseOptions | undefined,
  depth: number,
): Rgba | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const expanded = options?.resolveVar ? expandCssVars(trimmed, options.resolveVar) : trimmed
  if (!expanded) return null

  const keyword = BASIC_KEYWORDS[expanded.toLowerCase()]
  if (keyword) return { ...keyword }

  const basic = parseColor(expanded)
  if (basic) return basic

  const colorSpace = parseColorSpaceFunction(expanded)
  if (colorSpace) return colorSpace

  return parseColorMix(expanded, options, depth)
}

/**
 * Pure-JS parser for CSS colors into sRGB `Rgba` (`0..1` channels).
 * Supports hex, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `oklab()`, `oklch()`,
 * `color(srgb ...)`, `color(srgb-linear ...)`, `transparent`/`black`/`white`,
 * and nested `color-mix()` in `srgb`, `srgb-linear`, `oklab`, and `oklch`.
 */
export function parseCssColor(value: string, options?: CssColorParseOptions): Rgba | null {
  return parseCssColorInternal(value, options, 0)
}

function formatHexByte(channel: number): string {
  return Math.round(clamp01(channel) * 255)
    .toString(16)
    .padStart(2, '0')
}

function formatAlpha(alpha: number): string {
  const rounded = Math.round(clamp01(alpha) * 10000) / 10000
  if (rounded <= 0) return '0'
  if (rounded >= 1) return '1'
  return rounded.toFixed(4).replace(/\.?0+$/, '')
}

/**
 * Formats an sRGB `Rgba` color into `#rrggbb` (when opaque) or comma-separated
 * `rgba(r, g, b, a)` (when translucent), avoiding scientific notation for alpha.
 */
export function formatCssColor(color: Rgba): string {
  const alpha = clamp01(color.a)
  if (alpha >= OPAQUE_ALPHA_THRESHOLD) {
    return `#${formatHexByte(color.r)}${formatHexByte(color.g)}${formatHexByte(color.b)}`
  }
  const r = Math.round(clamp01(color.r) * 255)
  const g = Math.round(clamp01(color.g) * 255)
  const b = Math.round(clamp01(color.b) * 255)
  return `${RGBA_FN}(${r}, ${g}, ${b}, ${formatAlpha(alpha)})`
}

interface CanvasSampler {
  ctx: CanvasRenderingContext2D
  sentinel: CanvasGradient
}

let cachedCanvasSampler: CanvasSampler | null | undefined

function getCanvasSampler(): CanvasSampler | null {
  if (cachedCanvasSampler !== undefined) return cachedCanvasSampler
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    cachedCanvasSampler = null
    return null
  }
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx =
      canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' }) ??
      canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      cachedCanvasSampler = null
      return null
    }
    const sentinel = ctx.createLinearGradient(0, 0, 1, 1)
    cachedCanvasSampler = { ctx, sentinel }
    return cachedCanvasSampler
  } catch {
    cachedCanvasSampler = null
    return null
  }
}

function resolveWithCanvas(candidate: string): string | null {
  const sampler = getCanvasSampler()
  if (!sampler) return null
  const { ctx, sentinel } = sampler
  try {
    ctx.fillStyle = sentinel
    ctx.fillStyle = candidate
    // Canvas silently ignores invalid color strings, leaving the gradient sentinel in place.
    if (typeof ctx.fillStyle !== 'string') return null
    const serialized = ctx.fillStyle.trim()
    const parsed = parseCssColor(serialized)
    if (parsed) return formatCssColor(parsed)

    // Wide-gamut or other spaces not handled in pure JS (e.g. display-p3, lab, lch): rasterize
    // onto a 1x1 sRGB canvas to obtain sRGB channel bytes.
    ctx.globalCompositeOperation = 'copy'
    ctx.fillRect(0, 0, 1, 1)
    const pixel = ctx.getImageData(0, 0, 1, 1).data
    return formatCssColor({
      r: (pixel[0] ?? 0) / 255,
      g: (pixel[1] ?? 0) / 255,
      b: (pixel[2] ?? 0) / 255,
      a: (pixel[3] ?? 0) / 255,
    })
  } catch {
    return null
  }
}

/**
 * Creates a batched CSS color resolver that lazily attaches a single hidden probe element to
 * `root` only when browser evaluation is needed (e.g. `light-dark()`, `color(display-p3 ...)`,
 * relative color syntax, or named/system colors). Call `dispose()` in a `finally` block.
 */
export function createCssColorResolver(options?: CssColorResolverOptions): CssColorResolver {
  let probe: HTMLSpanElement | null = null

  function ensureProbe(): HTMLSpanElement | null {
    if (probe) return probe
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null
    }
    const host = options?.root ?? document.documentElement
    if (!host || typeof host.appendChild !== 'function') return null
    try {
      const el = document.createElement('span')
      el.style.display = 'none'
      host.appendChild(el)
      probe = el
      return probe
    } catch {
      return null
    }
  }

  function resolve(value: string): string | null {
    const trimmed = value.trim()
    if (!trimmed) return null

    // Fast path: pure-JS evaluation needs no DOM reflow and works identically in Node/jsdom.
    const direct = parseCssColor(trimmed, options)
    if (direct) return formatCssColor(direct)

    // Browser DOM evaluation handles `light-dark()`, `var()`, relative colors, named/system
    // colors, and color spaces not implemented in pure JS.
    let canvasCandidate = trimmed
    if (typeof getComputedStyle === 'function') {
      const el = ensureProbe()
      if (el) {
        try {
          el.style.color = ''
          el.style.color = trimmed
          if (el.style.color) {
            const computed = getComputedStyle(el).color.trim()
            if (computed) {
              const parsed = parseCssColor(computed)
              if (parsed) return formatCssColor(parsed)
              canvasCandidate = computed
            }
          }
        } catch {
          // Fall through to canvas resolution if DOM style probing fails.
        }
      }
    }

    return resolveWithCanvas(canvasCandidate)
  }

  function dispose(): void {
    if (!probe) return
    try {
      probe.remove()
    } catch {
      // Ignore cleanup errors in synthetic DOM environments.
    }
    probe = null
  }

  return { resolve, dispose }
}

/**
 * Normalizes a single CSS color expression to `#rrggbb` (opaque) or `rgba(r, g, b, a)`
 * (translucent), returning `null` if the value is not a recognized color.
 */
export function normalizeCssColor(value: string, options?: CssColorResolverOptions): string | null {
  const resolver = createCssColorResolver(options)
  try {
    return resolver.resolve(value)
  } finally {
    resolver.dispose()
  }
}

/** Test-only helper to clear the cached Canvas 2D sampler across mocked environments. */
export function _resetCssColorSamplerForTests(): void {
  cachedCanvasSampler = undefined
}
