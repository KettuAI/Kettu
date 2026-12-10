// Custom sidebar icons for projects, persisted on ProjectRecord and shared across clients.
// Clients that do not recognize a built-in icon name should fall back to a default folder icon
// while preserving the optional color token.

export const PROJECT_ICON_NAMES = [
  'folder',
  'code',
  'terminal',
  'git-branch',
  'bug',
  'wrench',
  'settings',
  'globe',
  'server',
  'database',
  'cloud',
  'cpu',
  'smartphone',
  'laptop',
  'sparkles',
  'brain',
  'robot',
  'flask',
  'rocket',
  'bolt',
  'palette',
  'layers',
  'cube',
  'package',
  'file',
  'book',
  'notebook',
  'briefcase',
  'chart',
  'shield',
  'lock',
  'compass',
  'home',
  'star',
  'heart',
  'flame',
  'bulb',
  'coffee',
  'gamepad',
  'music',
  'camera',
  'bookmark',
] as const

export type ProjectIconName = (typeof PROJECT_ICON_NAMES)[number]

export const PROJECT_ICON_COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'slate',
] as const

export type ProjectIconColor = (typeof PROJECT_ICON_COLORS)[number]

/** Maximum UTF-16 code-unit length for a single emoji grapheme cluster (ZWJ/skin-tone sequences). */
export const PROJECT_ICON_EMOJI_MAX = 32

/** Maximum pixel dimension (width or height) for a cached custom project icon image. */
export const PROJECT_ICON_IMAGE_MAX_PX = 64

/** Maximum raw byte size for a cached raster project icon image (PNG or WebP). */
export const PROJECT_ICON_IMAGE_MAX_BYTES = 32 * 1024

/** Maximum raw byte size for a cached sanitized SVG project icon image. */
export const PROJECT_ICON_SVG_MAX_BYTES = 16 * 1024

/** Maximum raw source file size accepted when scanning or picking an image file. */
export const PROJECT_ICON_SOURCE_MAX_BYTES = 2 * 1024 * 1024

/** Cached project icon MIME types persisted under `state/project-icons/`. */
export const PROJECT_ICON_IMAGE_MIME_TYPES = ['image/png', 'image/webp', 'image/svg+xml'] as const

export type ProjectIconImageMimeType = (typeof PROJECT_ICON_IMAGE_MIME_TYPES)[number]

/** Accepted input source MIME types (including ICO before rasterization). */
export const PROJECT_ICON_SOURCE_MIME_TYPES = [
  'image/png',
  'image/webp',
  'image/svg+xml',
  'image/x-icon',
] as const

export type ProjectIconSourceMimeType = (typeof PROJECT_ICON_SOURCE_MIME_TYPES)[number]

/** Maximum character length of a cached raster base64 `data:` URL. */
export const PROJECT_ICON_IMAGE_DATA_URL_MAX_CHARS =
  Math.ceil(PROJECT_ICON_IMAGE_MAX_BYTES / 3) * 4 + 64

/** Maximum character length of a cached sanitized SVG base64 `data:` URL. */
export const PROJECT_ICON_SVG_DATA_URL_MAX_CHARS =
  Math.ceil(PROJECT_ICON_SVG_MAX_BYTES / 3) * 4 + 64

/** One auto-detected repo logo or favicon candidate returned by `projects.detectIcons`. */
export interface DetectedProjectIcon {
  /** Project-relative POSIX path, e.g. `public/logo.png`. */
  relativePath: string
  /** Detected MIME type from magic bytes rather than file extension alone. */
  mimeType: ProjectIconSourceMimeType
  /** Safe preview data URL (SVG candidates are strictly sanitized before leaving the host). */
  dataUrl: string
  width?: number
  height?: number
}

export type ProjectIcon =
  | { kind: 'icon'; value: ProjectIconName; color?: ProjectIconColor }
  | { kind: 'emoji'; value: string }
  | {
      kind: 'image'
      /**
       * Safe content-addressed cache filename under `state/project-icons/` (e.g.
       * `a1b2c3d4e5f60718.png`). Only this filename is persisted in `projects.json`.
       */
      value: string
      /**
       * Hydrated lightweight `data:` URL (<= 64px) for Desktop/Web/remote rendering and config
       * sync. Stripped before persisting to `projects.json`.
       */
      dataUrl?: string
    }

const ICON_NAME_SET = new Set<string>(PROJECT_ICON_NAMES)
const ICON_COLOR_SET = new Set<string>(PROJECT_ICON_COLORS)
const IMAGE_FILE_RE = /^[0-9a-f]{16,64}\.(?:png|webp|svg)$/
const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|webp|svg\+xml));base64,([A-Za-z0-9+/]*={0,2})$/

export function isProjectIconName(value: unknown): value is ProjectIconName {
  return typeof value === 'string' && ICON_NAME_SET.has(value)
}

export function isProjectIconColor(value: unknown): value is ProjectIconColor {
  return typeof value === 'string' && ICON_COLOR_SET.has(value)
}

/** Whether `value` is a safe cached project icon filename (`<hex>.png|webp|svg`). */
export function isValidProjectIconImageFile(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_FILE_RE.test(value)
}

/** Parses a cached project icon `data:` URL envelope and checks its size bounds. */
export function parseProjectIconImageDataUrl(
  value: unknown,
): { mimeType: ProjectIconImageMimeType; base64: string } | null {
  if (typeof value !== 'string' || value.length === 0) return null
  if (value.length > PROJECT_ICON_IMAGE_DATA_URL_MAX_CHARS) return null
  const match = IMAGE_DATA_URL_RE.exec(value)
  if (!match) return null
  const mimeType = match[1] as ProjectIconImageMimeType
  const base64 = match[2]!
  if (base64.length === 0 || base64.length % 4 !== 0) return null
  const maxChars =
    mimeType === 'image/svg+xml'
      ? PROJECT_ICON_SVG_DATA_URL_MAX_CHARS
      : PROJECT_ICON_IMAGE_DATA_URL_MAX_CHARS
  if (value.length > maxChars) return null
  return { mimeType, base64 }
}

export function isValidProjectIconImageDataUrl(value: unknown): value is string {
  return parseProjectIconImageDataUrl(value) !== null
}

/** Returns a persistence-safe copy of `icon` with any hydrated `dataUrl` removed. */
export function stripProjectIconDataUrl(icon: ProjectIcon): ProjectIcon {
  if (icon.kind === 'image') {
    return { kind: 'image', value: icon.value }
  }
  return { ...icon }
}

const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u
const REGIONAL_FLAG = /^\p{Regional_Indicator}{2}$/u
const KEYCAP_EMOJI = /^[#*0-9]\uFE0F?\u20E3$/u

let graphemeSegmenter: Intl.Segmenter | null = null

function getGraphemeSegmenter(): Intl.Segmenter {
  if (!graphemeSegmenter) {
    graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
  }
  return graphemeSegmenter
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0)
    if (cp !== undefined && (cp <= 0x1f || cp === 0x7f)) return true
  }
  return false
}

function isEmojiGrapheme(cluster: string): boolean {
  return (
    EXTENDED_PICTOGRAPHIC.test(cluster) || REGIONAL_FLAG.test(cluster) || KEYCAP_EMOJI.test(cluster)
  )
}

/**
 * Returns the trimmed single emoji grapheme when `raw` is a valid custom project emoji, or null
 * when it is empty, too long, contains control characters, has multiple graphemes, or is not emoji.
 */
export function extractSingleProjectEmoji(raw: string): string | null {
  if (hasControlChar(raw)) return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > PROJECT_ICON_EMOJI_MAX) return null
  let count = 0
  let single = ''
  for (const part of getGraphemeSegmenter().segment(trimmed)) {
    count += 1
    if (count > 1) return null
    single = part.segment
  }
  if (count !== 1 || !isEmojiGrapheme(single)) return null
  return single
}

export function isValidProjectEmoji(value: unknown): value is string {
  return typeof value === 'string' && extractSingleProjectEmoji(value) !== null
}

export type ProjectIconValidation = { ok: true; icon: ProjectIcon } | { ok: false; reason: string }

/** Strictly validates an untrusted project icon payload from IPC or remote requests. */
export function validateProjectIcon(value: unknown): ProjectIconValidation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'icon must be an object or null' }
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'icon') {
    if (!isProjectIconName(record.value)) {
      return { ok: false, reason: 'icon.value must be a supported built-in icon' }
    }
    if (record.color !== undefined && record.color !== null) {
      if (!isProjectIconColor(record.color)) {
        return { ok: false, reason: 'icon.color must be a supported color token' }
      }
      return { ok: true, icon: { kind: 'icon', value: record.value, color: record.color } }
    }
    return { ok: true, icon: { kind: 'icon', value: record.value } }
  }
  if (record.kind === 'emoji') {
    if (record.color !== undefined && record.color !== null) {
      return { ok: false, reason: 'emoji icons do not accept a color' }
    }
    if (typeof record.value !== 'string') {
      return { ok: false, reason: 'icon.value must be an emoji string' }
    }
    const emoji = extractSingleProjectEmoji(record.value)
    if (!emoji) {
      return { ok: false, reason: 'icon.value must be a single valid emoji' }
    }
    return { ok: true, icon: { kind: 'emoji', value: emoji } }
  }
  if (record.kind === 'image') {
    if (record.color !== undefined && record.color !== null) {
      return { ok: false, reason: 'image icons do not accept a color' }
    }
    const hasDataUrl = record.dataUrl !== undefined && record.dataUrl !== null
    if (hasDataUrl) {
      if (!isValidProjectIconImageDataUrl(record.dataUrl)) {
        return { ok: false, reason: 'icon.dataUrl must be a valid lightweight image data URL' }
      }
      if (
        typeof record.value !== 'string' ||
        (record.value !== '' && !isValidProjectIconImageFile(record.value))
      ) {
        return { ok: false, reason: 'icon.value must be a valid cached icon filename' }
      }
      return {
        ok: true,
        icon: { kind: 'image', value: record.value, dataUrl: record.dataUrl },
      }
    }
    if (!isValidProjectIconImageFile(record.value)) {
      return { ok: false, reason: 'icon.value must be a valid cached icon filename' }
    }
    return { ok: true, icon: { kind: 'image', value: record.value } }
  }
  return { ok: false, reason: 'icon.kind must be "icon", "emoji", or "image"' }
}

/**
 * Lenient parser for persisted `projects.json` entries. Drops malformed icons rather than failing
 * the whole file load, normalizes optional color tokens, and never keeps inline image blobs in
 * `projects.json`.
 */
export function parseProjectIcon(value: unknown): ProjectIcon | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.kind === 'icon') {
    if (!isProjectIconName(record.value)) return null
    return isProjectIconColor(record.color)
      ? { kind: 'icon', value: record.value, color: record.color }
      : { kind: 'icon', value: record.value }
  }
  if (record.kind === 'emoji' && typeof record.value === 'string') {
    const emoji = extractSingleProjectEmoji(record.value)
    return emoji ? { kind: 'emoji', value: emoji } : null
  }
  if (record.kind === 'image' && isValidProjectIconImageFile(record.value)) {
    return { kind: 'image', value: record.value }
  }
  return null
}

/** Structural equality for comparing draft vs. persisted project icons. */
export function projectIconsEqual(
  a: ProjectIcon | null | undefined,
  b: ProjectIcon | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b || a.kind !== b.kind || a.value !== b.value) return false
  if (a.kind === 'icon' && b.kind === 'icon') {
    return (a.color ?? null) === (b.color ?? null)
  }
  if (a.kind === 'image' && b.kind === 'image') {
    return (a.dataUrl ?? null) === (b.dataUrl ?? null)
  }
  return true
}

// ---------------------------------------------------------------------------
// Strict allowlist SVG sanitizer (shared by agent-host and renderer; zero DOM/Node deps).
// Strips scripts, event handlers, foreignObject, external references, XXE/ENTITY declarations,
// animations and unsupported markup, while preserving safe vector paths, gradients and class styles.
// ---------------------------------------------------------------------------

const ALLOWED_SVG_TAGS: ReadonlyMap<string, string> = new Map([
  ['svg', 'svg'],
  ['g', 'g'],
  ['defs', 'defs'],
  ['symbol', 'symbol'],
  ['use', 'use'],
  ['title', 'title'],
  ['desc', 'desc'],
  ['style', 'style'],
  ['path', 'path'],
  ['circle', 'circle'],
  ['ellipse', 'ellipse'],
  ['rect', 'rect'],
  ['line', 'line'],
  ['polyline', 'polyline'],
  ['polygon', 'polygon'],
  ['lineargradient', 'linearGradient'],
  ['radialgradient', 'radialGradient'],
  ['stop', 'stop'],
  ['clippath', 'clipPath'],
  ['mask', 'mask'],
  ['pattern', 'pattern'],
  ['filter', 'filter'],
  ['fegaussianblur', 'feGaussianBlur'],
  ['feoffset', 'feOffset'],
  ['feblend', 'feBlend'],
  ['fecolormatrix', 'feColorMatrix'],
  ['fecomposite', 'feComposite'],
  ['feflood', 'feFlood'],
  ['femerge', 'feMerge'],
  ['femergenode', 'feMergeNode'],
  ['fedropshadow', 'feDropShadow'],
  ['text', 'text'],
  ['tspan', 'tspan'],
])

const DRAWABLE_SVG_TAGS = new Set([
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'use',
  'text',
])

const TEXT_CONTENT_SVG_TAGS = new Set(['title', 'desc', 'text', 'tspan', 'style'])

const ALLOWED_SVG_ATTRS: ReadonlyMap<string, string> = new Map([
  ['xmlns', 'xmlns'],
  ['xmlns:xlink', 'xmlns:xlink'],
  ['viewbox', 'viewBox'],
  ['width', 'width'],
  ['height', 'height'],
  ['x', 'x'],
  ['y', 'y'],
  ['x1', 'x1'],
  ['y1', 'y1'],
  ['x2', 'x2'],
  ['y2', 'y2'],
  ['cx', 'cx'],
  ['cy', 'cy'],
  ['r', 'r'],
  ['rx', 'rx'],
  ['ry', 'ry'],
  ['fx', 'fx'],
  ['fy', 'fy'],
  ['fr', 'fr'],
  ['d', 'd'],
  ['points', 'points'],
  ['fill', 'fill'],
  ['fill-opacity', 'fill-opacity'],
  ['fill-rule', 'fill-rule'],
  ['stroke', 'stroke'],
  ['stroke-width', 'stroke-width'],
  ['stroke-linecap', 'stroke-linecap'],
  ['stroke-linejoin', 'stroke-linejoin'],
  ['stroke-miterlimit', 'stroke-miterlimit'],
  ['stroke-dasharray', 'stroke-dasharray'],
  ['stroke-dashoffset', 'stroke-dashoffset'],
  ['stroke-opacity', 'stroke-opacity'],
  ['opacity', 'opacity'],
  ['color', 'color'],
  ['transform', 'transform'],
  ['transform-origin', 'transform-origin'],
  ['id', 'id'],
  ['class', 'class'],
  ['clip-path', 'clip-path'],
  ['clip-rule', 'clip-rule'],
  ['mask', 'mask'],
  ['filter', 'filter'],
  ['gradientunits', 'gradientUnits'],
  ['gradienttransform', 'gradientTransform'],
  ['spreadmethod', 'spreadMethod'],
  ['offset', 'offset'],
  ['stop-color', 'stop-color'],
  ['stop-opacity', 'stop-opacity'],
  ['patternunits', 'patternUnits'],
  ['patterncontentunits', 'patternContentUnits'],
  ['patterntransform', 'patternTransform'],
  ['preserveaspectratio', 'preserveAspectRatio'],
  ['version', 'version'],
  ['display', 'display'],
  ['visibility', 'visibility'],
  ['overflow', 'overflow'],
  ['paint-order', 'paint-order'],
  ['vector-effect', 'vector-effect'],
  ['mix-blend-mode', 'mix-blend-mode'],
  ['isolation', 'isolation'],
  ['font-family', 'font-family'],
  ['font-size', 'font-size'],
  ['font-weight', 'font-weight'],
  ['font-style', 'font-style'],
  ['text-anchor', 'text-anchor'],
  ['dominant-baseline', 'dominant-baseline'],
  ['letter-spacing', 'letter-spacing'],
  ['dx', 'dx'],
  ['dy', 'dy'],
  ['stddeviation', 'stdDeviation'],
  ['in', 'in'],
  ['in2', 'in2'],
  ['result', 'result'],
  ['mode', 'mode'],
  ['type', 'type'],
  ['values', 'values'],
  ['operator', 'operator'],
  ['k1', 'k1'],
  ['k2', 'k2'],
  ['k3', 'k3'],
  ['k4', 'k4'],
  ['flood-color', 'flood-color'],
  ['flood-opacity', 'flood-opacity'],
  ['color-interpolation-filters', 'color-interpolation-filters'],
  ['filterunits', 'filterUnits'],
  ['primitiveunits', 'primitiveUnits'],
  ['href', 'href'],
  ['xlink:href', 'xlink:href'],
  ['style', 'style'],
])

const FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/
const CSS_URL_RE = /url\s*\(([^)]*)\)/gi
const UNSAFE_CSS_RE =
  /(?:@import|@charset|@namespace|expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|behavior\s*:|-moz-binding)/i
const UNSAFE_VALUE_RE = /(?:javascript\s*:|vbscript\s*:|data\s*:|expression\s*\()/i
const NUMERIC_LENGTH_RE = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(px)?\s*$/i
const MAX_SVG_DEPTH = 48
const MAX_SVG_NODES = 1500
const svgTextEncoder = new TextEncoder()

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (full, body: string) => {
    const lower = body.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    const code = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10)
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full
    try {
      return String.fromCodePoint(code)
    } catch {
      return full
    }
  })
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function hasOnlyLocalCssUrls(value: string): boolean {
  CSS_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CSS_URL_RE.exec(value)) !== null) {
    const inner = match[1]!
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim()
    if (!FRAGMENT_REF_RE.test(inner)) return false
  }
  return true
}

function sanitizeCssText(rawCss: string): string {
  const withoutComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const decoded = decodeXmlEntities(withoutComments)
  if (decoded.includes('<') || decoded.includes('>')) return ''
  // Normalize CSS backslash escapes before inspecting for forbidden directives or URLs.
  const normalized = decoded.replace(/\\[0-9a-f]{1,6}\s?/gi, (seq) => {
    const code = Number.parseInt(seq.slice(1).trim(), 16)
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ''
    try {
      return String.fromCodePoint(code)
    } catch {
      return ''
    }
  })
  if (UNSAFE_CSS_RE.test(normalized)) return ''
  if (!hasOnlyLocalCssUrls(normalized)) return ''
  return withoutComments.trim()
}

function stripXmlControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f)) continue
    out += value[i]
  }
  return out
}

function sanitizeSvgAttrValue(canonicalName: string, rawValue: string): string | null {
  const decoded = stripXmlControlChars(decodeXmlEntities(rawValue))
  const trimmed = decoded.trim()
  if (canonicalName === 'href' || canonicalName === 'xlink:href') {
    return FRAGMENT_REF_RE.test(trimmed) ? trimmed : null
  }
  if (canonicalName === 'xmlns') {
    return trimmed === 'http://www.w3.org/2000/svg' ? trimmed : null
  }
  if (canonicalName === 'xmlns:xlink') {
    return trimmed === 'http://www.w3.org/1999/xlink' ? trimmed : null
  }
  if (canonicalName === 'style') {
    const safeStyle = sanitizeCssText(trimmed)
    return safeStyle.length > 0 ? safeStyle : null
  }
  if (UNSAFE_VALUE_RE.test(trimmed)) return null
  if (trimmed.toLowerCase().includes('url(') && !hasOnlyLocalCssUrls(trimmed)) return null
  return trimmed
}

function parseSvgNumericLength(value: string | undefined): number | null {
  if (!value) return null
  const match = NUMERIC_LENGTH_RE.exec(value)
  if (!match) return null
  const num = Number.parseFloat(match[1]!)
  return Number.isFinite(num) && num > 0 && num <= 10_000 ? num : null
}

function parseSvgViewBox(value: string | undefined): { width: number; height: number } | null {
  if (!value) return null
  const parts = value
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number.parseFloat(part))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null
  const width = parts[2]!
  const height = parts[3]!
  if (width <= 0 || height <= 0 || width > 100_000 || height > 100_000) return null
  return { width, height }
}

function normalizeRootSvgDimensions(
  attrs: Map<string, string>,
  maxPx: number,
): { width: number; height: number } {
  const vb = parseSvgViewBox(attrs.get('viewBox'))
  const w = parseSvgNumericLength(attrs.get('width'))
  const h = parseSvgNumericLength(attrs.get('height'))
  if (!vb && w !== null && h !== null) {
    attrs.set('viewBox', `0 0 ${w} ${h}`)
  }
  const srcW = w ?? vb?.width ?? maxPx
  const srcH = h ?? vb?.height ?? maxPx
  const scale = Math.min(1, maxPx / Math.max(srcW, srcH))
  const outW = Math.max(1, Math.round(srcW * scale))
  const outH = Math.max(1, Math.round(srcH * scale))
  attrs.set('width', String(outW))
  attrs.set('height', String(outH))
  attrs.set('xmlns', 'http://www.w3.org/2000/svg')
  return { width: outW, height: outH }
}

function parseTagAttributes(rawAttrs: string): Map<string, string> | null {
  const attrs = new Map<string, string>()
  let i = 0
  const len = rawAttrs.length
  while (i < len) {
    while (i < len && /\s/.test(rawAttrs[i]!)) i++
    if (i >= len) break
    const nameStart = i
    while (i < len && /[A-Za-z0-9_.:-]/.test(rawAttrs[i]!)) i++
    if (i === nameStart) return null
    const rawName = rawAttrs.slice(nameStart, i)
    while (i < len && /\s/.test(rawAttrs[i]!)) i++
    if (i >= len || rawAttrs[i] !== '=') {
      // Skip boolean/valueless attributes safely.
      continue
    }
    i++ // skip '='
    while (i < len && /\s/.test(rawAttrs[i]!)) i++
    if (i >= len) return null
    let rawValue: string
    const quote = rawAttrs[i]!
    if (quote === '"' || quote === "'") {
      i++
      const valStart = i
      const endQuote = rawAttrs.indexOf(quote, i)
      if (endQuote === -1) return null
      rawValue = rawAttrs.slice(valStart, endQuote)
      i = endQuote + 1
    } else {
      const valStart = i
      while (i < len && !/[\s/>]/.test(rawAttrs[i]!)) i++
      rawValue = rawAttrs.slice(valStart, i)
    }
    const lowerName = rawName.toLowerCase()
    if (lowerName.startsWith('on')) continue
    const canonicalName = ALLOWED_SVG_ATTRS.get(lowerName)
    if (!canonicalName) continue
    const safeValue = sanitizeSvgAttrValue(canonicalName, rawValue)
    if (safeValue !== null) attrs.set(canonicalName, safeValue)
  }
  return attrs
}

/**
 * Strictly sanitizes untrusted SVG markup into a safe standalone SVG document capped at `maxPx`
 * dimensions and `maxBytes` UTF-8 bytes. Returns `null` for malformed, unsafe, empty, or oversized
 * input.
 */
export function sanitizeSvgMarkup(
  raw: string,
  options?: { maxBytes?: number; maxPx?: number },
): string | null {
  const maxBytes = options?.maxBytes ?? PROJECT_ICON_SVG_MAX_BYTES
  const maxPx = options?.maxPx ?? PROJECT_ICON_IMAGE_MAX_PX
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PROJECT_ICON_SOURCE_MAX_BYTES) {
    return null
  }
  if (raw.includes('\0')) return null

  let source = raw.replace(/^\uFEFF/, '').trim()
  // Reject any DTD internal subset or entity declaration outright (XXE / billion laughs).
  if (/<!\s*entity\b/i.test(source)) return null
  // Strip safe leading XML declarations, comments and subset-free SVG DOCTYPE prologs.
  while (source.length > 0) {
    if (source.startsWith('<!--')) {
      const end = source.indexOf('-->', 4)
      if (end === -1) return null
      source = source.slice(end + 3).trimStart()
      continue
    }
    if (/^<\?xml(?:\s|\?>)/i.test(source)) {
      const end = source.indexOf('?>', 5)
      if (end === -1) return null
      source = source.slice(end + 2).trimStart()
      continue
    }
    if (/^<!doctype\s+svg\b/i.test(source)) {
      const end = source.indexOf('>', 9)
      if (end === -1) return null
      const decl = source.slice(0, end + 1)
      if (decl.includes('[')) return null
      source = source.slice(end + 1).trimStart()
      continue
    }
    break
  }

  if (!/^<svg(?:\s|>|\/)/i.test(source)) return null
  // Reject any remaining processing instructions or DTD directives anywhere in the body.
  if (/<\?|<!(?!--)/i.test(source)) return null

  interface StackFrame {
    rawTag: string
    canonicalTag: string | null
    skipping: boolean
  }

  const stack: StackFrame[] = []
  const output: string[] = []
  let rootOpened = false
  let rootClosed = false
  let hasDrawable = false
  let usedXlink = false
  let nodeCount = 0
  let rootTagIndex = -1
  let rootAttrs: Map<string, string> | null = null

  let pos = 0
  const len = source.length
  while (pos < len) {
    if (source[pos] === '<') {
      if (source.startsWith('<!--', pos)) {
        const end = source.indexOf('-->', pos + 4)
        if (end === -1) return null
        pos = end + 3
        continue
      }

      // Scan tag end respecting quoted attribute values so `>` inside quotes does not split tags.
      let end = pos + 1
      let activeQuote: '"' | "'" | null = null
      while (end < len) {
        const ch = source[end]!
        if (activeQuote) {
          if (ch === activeQuote) activeQuote = null
        } else if (ch === '"' || ch === "'") {
          activeQuote = ch
        } else if (ch === '>') {
          break
        }
        end++
      }
      if (end >= len) return null
      const token = source.slice(pos + 1, end).trim()
      pos = end + 1
      if (token.length === 0) return null

      if (token.startsWith('/')) {
        const closeName = token.slice(1).trim().toLowerCase()
        if (stack.length === 0) return null
        const frame = stack.pop()!
        if (frame.rawTag !== closeName) return null
        if (!frame.skipping && frame.canonicalTag) {
          output.push(`</${frame.canonicalTag}>`)
          if (stack.length === 0 && frame.canonicalTag === 'svg') {
            rootClosed = true
            break
          }
        }
        continue
      }

      if (rootClosed) return null

      const selfClosing = token.endsWith('/')
      const body = selfClosing ? token.slice(0, -1).trimEnd() : token
      const nameMatch = /^([A-Za-z][A-Za-z0-9:_-]*)/.exec(body)
      if (!nameMatch) return null
      const rawTag = nameMatch[1]!.toLowerCase()
      const rawAttrSlice = body.slice(nameMatch[1]!.length)

      nodeCount += 1
      if (nodeCount > MAX_SVG_NODES) return null

      const parentSkipping = stack.some((f) => f.skipping)
      if (!rootOpened) {
        if (rawTag !== 'svg') return null
        rootOpened = true
      }

      const canonicalTag = ALLOWED_SVG_TAGS.get(rawTag) ?? null
      const skipping = parentSkipping || canonicalTag === null

      if (!selfClosing) {
        if (stack.length >= MAX_SVG_DEPTH) return null
        stack.push({ rawTag, canonicalTag: skipping ? null : canonicalTag, skipping })
      }

      if (skipping || !canonicalTag) {
        if (selfClosing && stack.length === 0) return null
        continue
      }

      const attrs = parseTagAttributes(rawAttrSlice)
      if (!attrs) return null

      if (attrs.has('xlink:href')) usedXlink = true
      if (DRAWABLE_SVG_TAGS.has(rawTag)) hasDrawable = true

      if (rootTagIndex === -1 && canonicalTag === 'svg') {
        normalizeRootSvgDimensions(attrs, maxPx)
        rootAttrs = attrs
        rootTagIndex = output.length
        output.push('') // placeholder filled once xlink usage is known
        if (selfClosing) {
          return null
        }
      } else {
        const serializedAttrs = serializeAttrs(attrs)
        output.push(
          selfClosing
            ? `<${canonicalTag}${serializedAttrs}/>`
            : `<${canonicalTag}${serializedAttrs}>`,
        )
      }
    } else {
      const nextTag = source.indexOf('<', pos)
      const chunk = nextTag === -1 ? source.slice(pos) : source.slice(pos, nextTag)
      pos = nextTag === -1 ? len : nextTag
      if (!rootOpened || rootClosed) continue
      const current = stack[stack.length - 1]
      if (!current || current.skipping || !current.canonicalTag) continue
      if (!TEXT_CONTENT_SVG_TAGS.has(current.rawTag)) continue
      if (current.rawTag === 'style') {
        const safeCss = sanitizeCssText(chunk)
        if (safeCss) output.push(safeCss)
      } else {
        const trimmed = chunk.trim()
        if (trimmed) output.push(escapeXmlText(decodeXmlEntities(trimmed)))
      }
    }
  }

  if (!rootOpened || !rootClosed || stack.length !== 0 || !hasDrawable || !rootAttrs) {
    return null
  }
  if (usedXlink) {
    rootAttrs.set('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  } else {
    rootAttrs.delete('xmlns:xlink')
  }
  output[rootTagIndex] = `<svg${serializeAttrs(rootAttrs)}>`
  const result = output.join('')
  if (svgTextEncoder.encode(result).byteLength > maxBytes) return null
  return result
}

function serializeAttrs(attrs: Map<string, string>): string {
  let out = ''
  for (const [name, value] of attrs) {
    out += ` ${name}="${escapeXmlAttr(value)}"`
  }
  return out
}
