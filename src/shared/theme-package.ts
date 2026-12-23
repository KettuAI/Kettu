// Whole-package validation for format 2 theme packages (theme.json, optional theme.css, optional
// assets/) and format 1 single-file themes. Every file is verified before anything is written.

import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { isReadmeFile, LISTING_FILE, LISTING_FILE_BYTES } from './listing-manifest'
import {
  checkComponent,
  componentNotes,
  componentFile,
  COMPONENTS_DIR,
  THEME_COMPONENT_MAX_BYTES,
  type ThemeComponentNote,
  type ThemeComponentProblem,
  type ThemeComponentSource,
} from './theme-components/files'
import { validateThemeCss } from './theme-css'
import {
  lineAtOffset,
  safeThemePackagePath,
  SVG_FILTER_FRAGMENT_ID,
  type ThemeAssetKind,
} from './theme-paths'
import { THEME_VALUE_TOKENS, type ThemeTokenSpec } from './theme-tokens'
import {
  parseColor,
  parseThemeFile,
  THEME_ASSET_MAX_BYTES,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  type Theme,
  type ThemeFileError,
} from './themes'

/** The most bytes a theme package's `README.md` or `README.<lang>.md` may have. */
export const THEME_README_MAX_BYTES = 128 * 1024

export interface ThemePackageFile {
  /** Package-relative POSIX path: `theme.json`, `theme.css`, or `assets/...`. */
  path: string
  data: Uint8Array
}

export interface CheckedThemePackage {
  theme: Theme
  ignored: string[]
  format: 1 | 2
  manifestText: string
  cssText: string | null
  assets: Map<string, ThemeAssetKind>
  components: ThemeComponentSource[]
  /** Components that do not read; Kettu draws those parts itself. */
  componentProblems: ThemeComponentProblem[]
  /** What to put right in components that are drawn all the same. */
  componentNotes: ThemeComponentNote[]
  files: ThemePackageFile[]
}

export type ThemePackageResult =
  { ok: true; pkg: CheckedThemePackage } | { ok: false; error: ThemeFileError }

export interface ValidateThemePackageOptions {
  valueTokens?: Readonly<Record<string, ThemeTokenSpec>>
  /** This Kettu's version: a theme that asks for a newer one is refused. */
  appVersion?: string
}

export interface SvgAssetInspection {
  /** Validated `<filter id="...">` identifiers declared inside this SVG asset. */
  filterIds: Set<string>
  /** Validated package-relative raster image assets referenced by `<feImage>`. */
  referencedAssets: Set<string>
}

export interface ValidateSvgAssetOptions {
  /** Validated package assets available for package-local `<feImage>` raster references. */
  availableAssets?: ReadonlyMap<string, ThemeAssetKind>
}

const UTF8 = /* @__PURE__ */ new TextDecoder('utf-8', { fatal: true })
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm'])
const FONT_EXTENSIONS = new Set(['.woff2', '.ttf', '.otf'])
const DISALLOWED_FONT_EXTENSIONS = new Set(['.woff', '.eot', '.ttc', '.dfont'])
const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.flac'])

// Strict static SVG allowlist: container, paint, geometry, text, and filter primitives only.
// Excludes <script>, <foreignObject>, <a>, <image>, SMIL animations, HTML embeds, and handlers.
const ALLOWED_SVG_FILTER_PRIMITIVES = new Set([
  'feimage',
  'fedisplacementmap',
  'fegaussianblur',
  'fecolormatrix',
  'feblend',
  'fecomposite',
  'femerge',
  'femergenode',
  'fespecularlighting',
  'fediffuselighting',
  'fedistantlight',
  'fepointlight',
  'fespotlight',
  'feflood',
  'feoffset',
  'fecomponenttransfer',
  'fefuncr',
  'fefuncg',
  'fefuncb',
  'fefunca',
  'femorphology',
  'feturbulence',
  'fetile',
  'feconvolvematrix',
  'fedropshadow',
])

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'defs',
  'filter',
  'g',
  'symbol',
  'use',
  'clippath',
  'mask',
  'pattern',
  'marker',
  'lineargradient',
  'radialgradient',
  'stop',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textpath',
  'title',
  'desc',
  'style',
  ...ALLOWED_SVG_FILTER_PRIMITIVES,
])

const SVG_FRAGMENT_ONLY_HREF_TAGS = new Set([
  'use',
  'lineargradient',
  'radialgradient',
  'pattern',
  'filter',
  'textpath',
])

const FORBIDDEN_SVG_ATTRS = new Set([
  'src',
  'action',
  'formaction',
  'poster',
  'ping',
  'codebase',
  'attributename',
  'base',
])

const MAX_SVG_DEPTH = 64
const MAX_SVG_ELEMENTS = 5000
const DANGEROUS_URI = /^(?:javascript|vbscript|data|http|https|file|blob|ftp):|^\/\//i
const EMBEDDED_DANGEROUS_URI =
  /(?:^|[\s(,;'"`])(?:javascript|vbscript|data|http|https|file|blob|ftp):/i
const URL_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const SVG_SAFE_FRAGMENT = /^#[A-Za-z_][A-Za-z0-9_.-]{0,127}$/
const SVG_SAFE_LOCAL_URL_CALL =
  /url\(\s*(?:"(#[A-Za-z_][A-Za-z0-9_.-]{0,127})"|'(#[A-Za-z_][A-Za-z0-9_.-]{0,127})'|(#[A-Za-z_][A-Za-z0-9_.-]{0,127}))\s*\)/gi
const SAFE_RASTER_DATA_URI = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i
const CODE_FONT_STYLES = new Set(['', 'none', 'italic', 'bold', 'underline', 'strikethrough'])

function extOf(filePath: string): string {
  const slash = filePath.lastIndexOf('/')
  const name = slash >= 0 ? filePath.slice(slash + 1) : filePath
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

export function classifyThemeAsset(
  filePath: string,
):
  | { ok: true; kind: ThemeAssetKind; ext: string }
  | { ok: false; code: 'disallowed-file' | 'invalid-font' } {
  const ext = extOf(filePath)
  if (DISALLOWED_FONT_EXTENSIONS.has(ext)) return { ok: false, code: 'invalid-font' }
  if (IMAGE_EXTENSIONS.has(ext)) return { ok: true, kind: 'image', ext }
  if (ext === '.svg') return { ok: true, kind: 'svg', ext }
  if (VIDEO_EXTENSIONS.has(ext)) return { ok: true, kind: 'video', ext }
  if (FONT_EXTENSIONS.has(ext)) return { ok: true, kind: 'font', ext }
  if (AUDIO_EXTENSIONS.has(ext)) return { ok: true, kind: 'audio', ext }
  if (ext === '.json') return { ok: true, kind: 'code', ext }
  return { ok: false, code: 'disallowed-file' }
}

function asciiAt(data: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > data.byteLength) return false
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

function bytesEqual(data: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (offset + expected.length > data.byteLength) return false
  for (let i = 0; i < expected.length; i++) {
    if (data[offset + i] !== expected[i]) return false
  }
  return true
}

function hasAvifBrand(data: Uint8Array): boolean {
  if (data.byteLength < 12 || !asciiAt(data, 4, 'ftyp')) return false
  const boxSize = Math.min(
    data.byteLength,
    ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0,
  )
  if (boxSize < 12) return false
  if (asciiAt(data, 8, 'avif') || asciiAt(data, 8, 'avis')) return true
  for (let i = 16; i + 4 <= boxSize; i += 4) {
    if (asciiAt(data, i, 'avif') || asciiAt(data, i, 'avis')) return true
  }
  return false
}

function validRasterMagic(ext: string, data: Uint8Array): boolean {
  switch (ext) {
    case '.png':
      return (
        data.byteLength >= 24 &&
        bytesEqual(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    case '.jpg':
    case '.jpeg':
      return data.byteLength >= 4 && bytesEqual(data, 0, [0xff, 0xd8, 0xff])
    case '.webp':
      return data.byteLength >= 12 && asciiAt(data, 0, 'RIFF') && asciiAt(data, 8, 'WEBP')
    case '.gif':
      return data.byteLength >= 6 && (asciiAt(data, 0, 'GIF87a') || asciiAt(data, 0, 'GIF89a'))
    case '.avif':
      return hasAvifBrand(data)
    default:
      return false
  }
}

function validVideoMagic(ext: string, data: Uint8Array): boolean {
  if (ext === '.mp4') {
    if (data.byteLength < 12 || !asciiAt(data, 4, 'ftyp')) return false
    const boxSize = ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0
    return boxSize >= 12
  }
  if (ext === '.webm') {
    return data.byteLength >= 4 && bytesEqual(data, 0, [0x1a, 0x45, 0xdf, 0xa3])
  }
  return false
}

function validFontMagic(ext: string, data: Uint8Array): boolean {
  if (ext === '.woff2') return data.byteLength >= 48 && asciiAt(data, 0, 'wOF2')
  if (ext === '.otf') return data.byteLength >= 12 && asciiAt(data, 0, 'OTTO')
  if (ext === '.ttf') {
    return (
      data.byteLength >= 12 &&
      (bytesEqual(data, 0, [0x00, 0x01, 0x00, 0x00]) || asciiAt(data, 0, 'true'))
    )
  }
  return false
}

function validAudioMagic(ext: string, data: Uint8Array): boolean {
  switch (ext) {
    case '.wav':
      return data.byteLength >= 12 && asciiAt(data, 0, 'RIFF') && asciiAt(data, 8, 'WAVE')
    case '.mp3':
      return (
        data.byteLength >= 4 &&
        (asciiAt(data, 0, 'ID3') || (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0))
      )
    case '.ogg':
      return data.byteLength >= 4 && asciiAt(data, 0, 'OggS')
    case '.m4a':
      return data.byteLength >= 12 && asciiAt(data, 4, 'ftyp')
    case '.flac':
      return data.byteLength >= 4 && asciiAt(data, 0, 'fLaC')
    default:
      return false
  }
}

function isValidXmlCodePoint(code: number): boolean {
  if (!Number.isFinite(code)) return false
  if (code === 0x09 || code === 0x0a || code === 0x0d) return true
  if (code >= 0x20 && code <= 0xd7ff) return true
  if (code >= 0xe000 && code <= 0xfffd) return true
  return code >= 0x10000 && code <= 0x10ffff
}

function decodeXmlEntitiesStrict(input: string): string | null {
  let valid = true
  const decoded = input.replace(/&([^;]*);/g, (_full, body: string) => {
    if (!valid) return ''
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const hex = body.slice(2)
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        valid = false
        return ''
      }
      const code = Number.parseInt(hex, 16)
      if (!isValidXmlCodePoint(code)) {
        valid = false
        return ''
      }
      return String.fromCodePoint(code)
    }
    if (body.startsWith('#')) {
      const dec = body.slice(1)
      if (!/^[0-9]{1,7}$/.test(dec)) {
        valid = false
        return ''
      }
      const code = Number.parseInt(dec, 10)
      if (!isValidXmlCodePoint(code)) {
        valid = false
        return ''
      }
      return String.fromCodePoint(code)
    }
    switch (body) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        valid = false
        return ''
    }
  })
  if (!valid) return null
  if (input.replace(/&[^;]*;/g, '').includes('&')) return null
  return decoded
}

function hasUnsafeSvgUrls(decodedValue: string): boolean {
  const stripped = decodedValue.replace(SVG_SAFE_LOCAL_URL_CALL, ' ')
  return /url\s*\(/i.test(stripped)
}

function stripAsciiControlsAndSpace(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) continue
    out += value[i]!
  }
  return out
}

function findInvalidXmlControlOffset(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return i
    }
  }
  return -1
}

function decodeBase64Bytes(raw: string): Uint8Array | null {
  const cleaned = raw.replace(/[\r\n\t ]+/g, '')
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null
  try {
    const binary = atob(cleaned)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function isSafeRasterDataUri(uri: string): boolean {
  const match = SAFE_RASTER_DATA_URI.exec(uri)
  if (!match) return false
  const ext = `.${match[1]!.toLowerCase()}`
  const bytes = decodeBase64Bytes(match[2]!)
  return bytes !== null && validRasterMagic(ext, bytes)
}

function resolveSvgRelativeAssetPath(svgFile: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (trimmed.length === 0) return null
  if (URL_SCHEME_PREFIX.test(trimmed)) return null
  if (trimmed.startsWith('//') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return null
  const withoutDot = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
  if (withoutDot.length === 0) return null
  const slash = svgFile.lastIndexOf('/')
  const dir = slash >= 0 ? svgFile.slice(0, slash) : ''
  const candidate = dir ? `${dir}/${withoutDot}` : withoutDot
  if (!candidate.startsWith('assets/') || !safeThemePackagePath(candidate)) return null
  return candidate
}

function rawLocalXmlName(raw: string): string {
  const colon = raw.indexOf(':')
  return colon >= 0 ? raw.slice(colon + 1) : raw
}

function localXmlName(raw: string): string {
  return rawLocalXmlName(raw).toLowerCase()
}

/**
 * Validates an SVG asset against a strict static allowlist (no scripts, HTML embeds, animations,
 * XXE/DOCTYPE, event handlers, or external URLs) and extracts declared `<filter id="...">` ids.
 */
export function inspectSvgAsset(
  file: string,
  data: Uint8Array,
  options: ValidateSvgAssetOptions = {},
): { ok: true; info: SvgAssetInspection } | { ok: false; error: ThemeFileError } {
  let text: string
  try {
    text = UTF8.decode(data)
  } catch {
    return { ok: false, error: { code: 'unsafe-svg', file, line: 1 } }
  }
  const invalidControl = findInvalidXmlControlOffset(text)
  if (invalidControl >= 0) {
    return {
      ok: false,
      error: { code: 'unsafe-svg', file, line: lineAtOffset(text, invalidControl) },
    }
  }

  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let sawXmlDecl = false
  let sawRoot = false
  let rootClosed = false
  let elementCount = 0
  let filterDepth = 0
  const tagStack: string[] = []
  const filterIds = new Set<string>()
  const referencedAssets = new Set<string>()

  while (pos < text.length) {
    const lt = text.indexOf('<', pos)
    if (lt < 0) {
      const trailing = text.slice(pos)
      if (trailing.trim().length > 0) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: lineAtOffset(text, pos) } }
      }
      break
    }
    const between = text.slice(pos, lt)
    if (between.length > 0) {
      if ((!sawRoot || rootClosed) && between.trim().length > 0) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: lineAtOffset(text, pos) } }
      }
      if (sawRoot && !rootClosed && decodeXmlEntitiesStrict(between) === null) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: lineAtOffset(text, pos) } }
      }
    }
    pos = lt
    const line = lineAtOffset(text, pos)

    // XML comments
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4)
      if (end < 0) return { ok: false, error: { code: 'unsafe-svg', file, line } }
      pos = end + 3
      continue
    }
    // Processing instructions (allow a single <?xml ...?> before root)
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2)
      if (end < 0) return { ok: false, error: { code: 'unsafe-svg', file, line } }
      const header = text.slice(pos + 2, end).trim()
      if (sawRoot || sawXmlDecl || !/^xml(?:\s|$)/i.test(header)) {
        return { ok: false, error: { code: 'unsafe-svg', file, line } }
      }
      sawXmlDecl = true
      pos = end + 2
      continue
    }
    // Reject DOCTYPE, ENTITY, ELEMENT, ATTLIST, and CDATA outside <style>.
    if (text.startsWith('<!', pos)) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }
    // Closing tag
    if (text.startsWith('</', pos)) {
      const gt = text.indexOf('>', pos + 2)
      if (gt < 0) return { ok: false, error: { code: 'unsafe-svg', file, line } }
      const closeMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)\s*$/.exec(text.slice(pos + 2, gt))
      if (!closeMatch || tagStack.length === 0) {
        return { ok: false, error: { code: 'unsafe-svg', file, line } }
      }
      const closedTag = localXmlName(closeMatch[1]!)
      const expectedTag = tagStack.pop()!
      if (closedTag !== expectedTag) {
        return { ok: false, error: { code: 'unsafe-svg', file, line } }
      }
      if (closedTag === 'filter') filterDepth--
      if (tagStack.length === 0) rootClosed = true
      pos = gt + 1
      continue
    }

    if (rootClosed) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }

    // Opening or self-closing tag: scan until unquoted `>`.
    let cursor = pos + 1
    let quote: string | null = null
    while (cursor < text.length) {
      const ch = text[cursor]!
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      cursor++
    }
    if (cursor >= text.length || quote !== null) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }

    const tagInner = text.slice(pos + 1, cursor)
    const selfClosing = tagInner.trimEnd().endsWith('/')
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(tagInner)
    if (!nameMatch) return { ok: false, error: { code: 'unsafe-svg', file, line } }

    const rawTag = nameMatch[1]!
    const rawLocal = rawLocalXmlName(rawTag)
    const localTag = rawLocal.toLowerCase()
    if (!sawRoot) {
      if (localTag !== 'svg') return { ok: false, error: { code: 'unsafe-svg', file, line } }
      sawRoot = true
    }
    if (!ALLOWED_SVG_TAGS.has(localTag)) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }
    if (ALLOWED_SVG_FILTER_PRIMITIVES.has(localTag) && filterDepth === 0) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }
    if (localTag === 'filter' && filterDepth > 0) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }

    elementCount += 1
    if (elementCount > MAX_SVG_ELEMENTS || tagStack.length + 1 > MAX_SVG_DEPTH) {
      return { ok: false, error: { code: 'unsafe-svg', file, line } }
    }

    // Parse attributes inside this tag.
    let attrPos = nameMatch[0].length
    const attrEnd = selfClosing ? tagInner.lastIndexOf('/') : tagInner.length
    const seenAttrs = new Set<string>()
    while (attrPos < attrEnd) {
      while (attrPos < attrEnd && /\s/.test(tagInner[attrPos]!)) attrPos++
      if (attrPos >= attrEnd) break
      const attrOffset = pos + 1 + attrPos
      const attrLine = lineAtOffset(text, attrOffset)
      const attrMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(
        tagInner.slice(attrPos, attrEnd),
      )
      if (!attrMatch) return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      attrPos += attrMatch[0].length

      const attrName = attrMatch[1]!.toLowerCase()
      if (seenAttrs.has(attrName)) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      }
      seenAttrs.add(attrName)

      const localAttr = localXmlName(attrName)
      const rawVal = attrMatch[2] ?? attrMatch[3] ?? ''
      const decodedRaw = decodeXmlEntitiesStrict(rawVal)
      if (decodedRaw === null) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      }
      const decodedVal = decodedRaw.trim()

      if (localAttr.startsWith('on') || FORBIDDEN_SVG_ATTRS.has(localAttr)) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      }
      // Namespace declarations are allowed only for standard W3C SVG/XLink/XML namespaces.
      if (attrName === 'xmlns') {
        if (decodedVal !== 'http://www.w3.org/2000/svg') {
          return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
        }
        continue
      }
      if (attrName.startsWith('xmlns:')) {
        if (
          decodedVal !== 'http://www.w3.org/2000/svg' &&
          decodedVal !== 'http://www.w3.org/1999/xlink' &&
          decodedVal !== 'http://www.w3.org/XML/1998/namespace'
        ) {
          return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
        }
        continue
      }

      if (rawLocal === 'filter' && (attrName === 'id' || attrName === 'xml:id')) {
        if (SVG_FILTER_FRAGMENT_ID.test(decodedVal)) {
          filterIds.add(decodedVal)
        }
      }

      if (localAttr === 'href') {
        if (localTag === 'feimage') {
          if (SVG_SAFE_FRAGMENT.test(decodedVal)) {
            continue
          }
          if (isSafeRasterDataUri(decodedVal)) {
            continue
          }
          const relativeAsset = resolveSvgRelativeAssetPath(file, decodedVal)
          if (!relativeAsset || !options.availableAssets) {
            return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
          }
          const targetKind = options.availableAssets.get(relativeAsset)
          if (!targetKind) {
            return {
              ok: false,
              error: { code: 'missing-asset', asset: relativeAsset, file, line: attrLine },
            }
          }
          if (targetKind !== 'image') {
            return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
          }
          referencedAssets.add(relativeAsset)
          continue
        }
        if (SVG_FRAGMENT_ONLY_HREF_TAGS.has(localTag) && SVG_SAFE_FRAGMENT.test(decodedVal)) {
          continue
        }
        return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      }

      const compact = stripAsciiControlsAndSpace(decodedVal)
      if (
        DANGEROUS_URI.test(compact) ||
        EMBEDDED_DANGEROUS_URI.test(decodedVal) ||
        hasUnsafeSvgUrls(decodedVal)
      ) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: attrLine } }
      }

      if (localAttr === 'style') {
        const sanitizedForCss = decodedVal.replace(SVG_SAFE_LOCAL_URL_CALL, 'none')
        const checked = validateThemeCss(`svg { ${sanitizedForCss} }`, new Map(), {
          file,
          lineOffset: attrLine - 1,
          allowAssets: false,
        })
        if (!checked.ok) {
          return { ok: false, error: { code: 'unsafe-svg', file, line: checked.error.line } }
        }
      }
    }

    pos = cursor + 1

    // Validate inline <style> blocks with the CSS checker (disallowing external URLs and imports).
    if (localTag === 'style' && !selfClosing) {
      const closeRe = /<\/\s*(?:[A-Za-z_][A-Za-z0-9_.-]*:)?style\s*>/i
      const rest = text.slice(pos)
      const closeMatch = closeRe.exec(rest)
      if (!closeMatch) return { ok: false, error: { code: 'unsafe-svg', file, line } }
      const styleStartLine = lineAtOffset(text, pos)
      const rawStyle = rest.slice(0, closeMatch.index)
      // Decode XML entities outside CDATA so entity-encoded @import or url() cannot bypass CSS checks.
      let cssBody = ''
      for (const part of rawStyle.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)) {
        if (part.startsWith('<![CDATA[') && part.endsWith(']]>')) {
          cssBody += part.slice(9, -3)
        } else {
          const decodedPart = decodeXmlEntitiesStrict(part)
          if (decodedPart === null) {
            return { ok: false, error: { code: 'unsafe-svg', file, line: styleStartLine } }
          }
          cssBody += decodedPart
        }
      }
      // Preserve fragment-only SVG paint server references like url(#grad) while rejecting all other URLs.
      const withoutFragments = cssBody.replace(SVG_SAFE_LOCAL_URL_CALL, 'none')
      const checked = validateThemeCss(withoutFragments, new Map(), {
        file,
        lineOffset: styleStartLine - 1,
        allowAssets: false,
      })
      if (!checked.ok) {
        return { ok: false, error: { code: 'unsafe-svg', file, line: checked.error.line } }
      }
      pos += closeMatch.index + closeMatch[0].length
      continue
    }

    if (selfClosing) {
      if (tagStack.length === 0) rootClosed = true
    } else {
      tagStack.push(localTag)
      if (localTag === 'filter') filterDepth++
    }
  }

  if (!sawRoot || !rootClosed || tagStack.length > 0) {
    return { ok: false, error: { code: 'unsafe-svg', file, line: 1 } }
  }
  return { ok: true, info: { filterIds, referencedAssets } }
}

/** Validates an SVG asset so it stays a static image with no scripts, HTML, XXE, or external URLs. */
export function validateSvgAsset(
  file: string,
  data: Uint8Array,
  options: ValidateSvgAssetOptions = {},
): ThemeFileError | null {
  const checked = inspectSvgAsset(file, data, options)
  return checked.ok ? null : checked.error
}

function validateCodeThemeAsset(file: string, data: Uint8Array): ThemeFileError | null {
  let text: string
  try {
    text = UTF8.decode(data)
  } catch {
    return { code: 'invalid-asset', file, line: 1 }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    const errors: ParseError[] = []
    parseJsonc(text, errors, { disallowComments: true, allowTrailingComma: false })
    const line = errors.length > 0 ? lineAtOffset(text, errors[0]!.offset) : 1
    return { code: 'not-json', file, line }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { code: 'invalid-asset', file, line: 1 }
  }
  const record = raw as Record<string, unknown>
  if (record['colors'] !== undefined) {
    const colors = record['colors']
    if (typeof colors !== 'object' || colors === null || Array.isArray(colors)) {
      return { code: 'invalid-asset', file, line: 1 }
    }
    for (const value of Object.values(colors as Record<string, unknown>)) {
      if (typeof value !== 'string' || parseColor(value) === null) {
        return { code: 'invalid-asset', file, line: 1 }
      }
    }
  }
  const rules = record['tokenColors'] ?? record['settings']
  if (rules !== undefined) {
    if (!Array.isArray(rules)) return { code: 'invalid-asset', file, line: 1 }
    for (const entry of rules) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return { code: 'invalid-asset', file, line: 1 }
      }
      const settings = (entry as Record<string, unknown>)['settings']
      if (settings !== undefined) {
        if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
          return { code: 'invalid-asset', file, line: 1 }
        }
        const s = settings as Record<string, unknown>
        for (const colorKey of ['foreground', 'background'] as const) {
          if (s[colorKey] !== undefined) {
            if (typeof s[colorKey] !== 'string' || parseColor(s[colorKey]) === null) {
              return { code: 'invalid-asset', file, line: 1 }
            }
          }
        }
        if (s['fontStyle'] !== undefined) {
          if (typeof s['fontStyle'] !== 'string') return { code: 'invalid-asset', file, line: 1 }
          const parts = s['fontStyle'].trim().split(/\s+/)
          if (parts.some((p) => !CODE_FONT_STYLES.has(p.toLowerCase()))) {
            return { code: 'invalid-asset', file, line: 1 }
          }
        }
      }
    }
  }
  return null
}

/** Validates a single theme package or tweak asset's path, type, byte cap, and file contents. */
export function validateThemeAssetBytes(
  filePath: string,
  data: Uint8Array,
  allowedKinds?: readonly ThemeAssetKind[],
): { ok: true; kind: ThemeAssetKind } | { ok: false; error: ThemeFileError } {
  if (!safeThemePackagePath(filePath) || !filePath.startsWith('assets/')) {
    return { ok: false, error: { code: 'unsafe-path', file: filePath.slice(0, 200), line: 1 } }
  }
  const classified = classifyThemeAsset(filePath)
  if (!classified.ok) {
    return { ok: false, error: { code: classified.code, file: filePath, line: 1 } }
  }
  if (allowedKinds && !allowedKinds.includes(classified.kind)) {
    const code =
      allowedKinds.length === 1 && allowedKinds[0] === 'font' ? 'invalid-font' : 'invalid-asset'
    return { ok: false, error: { code, file: filePath, line: 1 } }
  }
  const assetError = validateAssetContent(filePath, classified.kind, classified.ext, data)
  if (assetError) return { ok: false, error: assetError }
  return { ok: true, kind: classified.kind }
}

function validateAssetContent(
  file: string,
  kind: ThemeAssetKind,
  ext: string,
  data: Uint8Array,
): ThemeFileError | null {
  const maxBytes = THEME_ASSET_MAX_BYTES[kind]
  if (data.byteLength > maxBytes) return { code: 'file-too-large', file, line: 1 }
  if (kind === 'image') {
    return validRasterMagic(ext, data) ? null : { code: 'invalid-asset', file, line: 1 }
  }
  if (kind === 'svg') return validateSvgAsset(file, data)
  if (kind === 'video') {
    return validVideoMagic(ext, data) ? null : { code: 'invalid-asset', file, line: 1 }
  }
  if (kind === 'font') {
    return validFontMagic(ext, data) ? null : { code: 'invalid-font', file, line: 1 }
  }
  if (kind === 'audio') {
    return validAudioMagic(ext, data) ? null : { code: 'invalid-asset', file, line: 1 }
  }
  return validateCodeThemeAsset(file, data)
}

/** Whether `version`, such as `0.1.97` or `0.2.0-beta.1`, comes before `wanted`. */
function isOlder(version: string, wanted: string): boolean {
  const has = version.split(/[.-]/).slice(0, 3).map(Number)
  const needs = wanted.split('.').map(Number)
  const at = needs.findIndex((part, index) => part !== has[index])
  return at >= 0 && has[at]! < needs[at]!
}

/**
 * Checks a complete theme package before anything is written to disk. Reports the first failure
 * with its file and 1-based line number.
 */
export function validateThemePackage(
  files: readonly ThemePackageFile[],
  options: ValidateThemePackageOptions = {},
): ThemePackageResult {
  const valueTokens = options.valueTokens ?? THEME_VALUE_TOKENS
  if (files.length === 0) {
    return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
  }
  if (files.length > THEME_PACKAGE_MAX_FILES) {
    return { ok: false, error: { code: 'too-large', file: 'theme.json', line: 1 } }
  }

  // Deterministic order across locales: codepoint sort before checking collisions and caps.
  const ordered = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const seen = new Set<string>()
  let totalBytes = 0
  let manifestFile: ThemePackageFile | null = null
  let cssFile: ThemePackageFile | null = null
  const componentFiles: {
    id: ThemeComponentSource['id']
    kind: 'html' | 'css'
    file: ThemePackageFile
  }[] = []
  const unknownFiles: string[] = []
  const assetEntries: { file: ThemePackageFile; kind: ThemeAssetKind; ext: string }[] = []

  for (const entry of ordered) {
    if (!safeThemePackagePath(entry.path)) {
      return {
        ok: false,
        error: { code: 'unsafe-path', file: entry.path.slice(0, 200), line: 1 },
      }
    }
    const key = entry.path.normalize('NFC').toLowerCase()
    if (seen.has(key)) {
      return { ok: false, error: { code: 'unsafe-path', file: entry.path, line: 1 } }
    }
    seen.add(key)

    totalBytes += entry.data.byteLength
    if (totalBytes > THEME_PACKAGE_MAX_BYTES) {
      return { ok: false, error: { code: 'too-large', file: entry.path, line: 1 } }
    }

    if (entry.path === 'theme.json') {
      if (entry.data.byteLength > THEME_ASSET_MAX_BYTES.manifest) {
        return { ok: false, error: { code: 'file-too-large', file: 'theme.json', line: 1 } }
      }
      manifestFile = entry
      continue
    }
    if (entry.path === 'theme.css') {
      if (entry.data.byteLength > THEME_ASSET_MAX_BYTES.css) {
        return { ok: false, error: { code: 'file-too-large', file: 'theme.css', line: 1 } }
      }
      cssFile = entry
      continue
    }
    if (isReadmeFile(entry.path) || entry.path === LISTING_FILE) {
      // The listing's text, never loaded by the theme itself.
      const max = entry.path === LISTING_FILE ? LISTING_FILE_BYTES : THEME_README_MAX_BYTES
      if (entry.data.byteLength > max) {
        return { ok: false, error: { code: 'file-too-large', file: entry.path, line: 1 } }
      }
      continue
    }
    if (entry.path.startsWith('assets/')) {
      const classified = classifyThemeAsset(entry.path)
      if (!classified.ok) {
        return { ok: false, error: { code: classified.code, file: entry.path, line: 1 } }
      }
      assetEntries.push({ file: entry, kind: classified.kind, ext: classified.ext })
      continue
    }
    if (entry.path.startsWith(COMPONENTS_DIR)) {
      const component = componentFile(entry.path)
      if (component) {
        if (entry.data.byteLength > THEME_COMPONENT_MAX_BYTES) {
          return { ok: false, error: { code: 'file-too-large', file: entry.path, line: 1 } }
        }
        componentFiles.push({ ...component, file: entry })
        continue
      }
    }
    // A newer Kettu may know what this file is, so the theme works without it here.
    unknownFiles.push(entry.path)
  }

  if (!manifestFile) {
    return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
  }

  let manifestText: string
  try {
    manifestText = UTF8.decode(manifestFile.data)
  } catch {
    return { ok: false, error: { code: 'not-json', file: 'theme.json', line: 1 } }
  }
  const parsed = parseThemeFile(manifestText, { file: 'theme.json', valueTokens })
  if (!parsed.ok) return parsed

  const format: 1 | 2 = parsed.theme.format ?? 1
  if (format === 1) {
    const extra =
      cssFile?.path ?? assetEntries[0]?.file.path ?? componentFiles[0]?.file.path ?? unknownFiles[0]
    if (extra) {
      return { ok: false, error: { code: 'disallowed-file', file: extra, line: 1 } }
    }
  }

  const wanted = parsed.theme.minKettuVersion
  if (wanted && options.appVersion && isOlder(options.appVersion, wanted)) {
    return {
      ok: false,
      error: { code: 'newer-kettu', version: wanted, file: 'theme.json', line: 1 },
    }
  }

  // Validate every asset's per-type cap and magic bytes/content before resolving references.
  const declaredAssets = new Map<string, ThemeAssetKind>()
  for (const { file, kind } of assetEntries) {
    declaredAssets.set(file.path, kind)
  }
  const assets = new Map<string, ThemeAssetKind>()
  const svgFilterIds = new Map<string, Set<string>>()
  for (const { file, kind, ext } of assetEntries) {
    if (kind === 'svg') {
      if (file.data.byteLength > THEME_ASSET_MAX_BYTES.svg) {
        return { ok: false, error: { code: 'file-too-large', file: file.path, line: 1 } }
      }
      const inspected = inspectSvgAsset(file.path, file.data, { availableAssets: declaredAssets })
      if (!inspected.ok) return { ok: false, error: inspected.error }
      if (inspected.info.filterIds.size > 0) {
        svgFilterIds.set(file.path, inspected.info.filterIds)
      }
      assets.set(file.path, kind)
      continue
    }
    const assetError = validateAssetContent(file.path, kind, ext, file.data)
    if (assetError) return { ok: false, error: assetError }
    assets.set(file.path, kind)
  }

  // Verify every asset path referenced by theme.json exists and has a matching kind.
  for (const ref of parsed.assetRefs) {
    const foundKind = assets.get(ref.asset)
    if (!foundKind) {
      return {
        ok: false,
        error: { code: 'missing-asset', asset: ref.asset, file: 'theme.json', line: ref.line },
      }
    }
    if (!ref.kinds.includes(foundKind)) {
      const code =
        ref.kinds.length === 1 && ref.kinds[0] === 'font' ? 'invalid-font' : 'invalid-asset'
      return { ok: false, error: { code, file: 'theme.json', line: ref.line } }
    }
  }

  let cssText: string | null = null
  if (cssFile) {
    try {
      cssText = UTF8.decode(cssFile.data)
    } catch {
      return { ok: false, error: { code: 'css-syntax', file: 'theme.css', line: 1 } }
    }
    const checkedCss = validateThemeCss(cssText, assets, { file: 'theme.css', svgFilterIds })
    if (!checkedCss.ok) return { ok: false, error: checkedCss.error }
  }

  const components: ThemeComponentSource[] = []
  const componentProblems: ThemeComponentProblem[] = []
  const notes: ThemeComponentNote[] = []
  for (const { id, kind, file } of componentFiles) {
    let text: string
    try {
      text = UTF8.decode(file.data)
    } catch {
      componentProblems.push({ file: file.path, line: 1, code: 'syntax', detail: 'UTF-8' })
      continue
    }
    let component = components.find((entry) => entry.id === id)
    if (!component) components.push((component = { id, html: '', css: '' }))
    component[kind] = text
  }
  for (const component of components) {
    componentProblems.push(...checkComponent(component, assets))
    notes.push(...componentNotes(component, assets, svgFilterIds))
  }
  const leftOut = new Set(unknownFiles)

  return {
    ok: true,
    pkg: {
      theme: parsed.theme,
      ignored: [...parsed.ignored, ...unknownFiles],
      format,
      manifestText,
      cssText,
      assets,
      components,
      componentProblems,
      componentNotes: notes,
      files: ordered.filter((file) => !leftOut.has(file.path)),
    },
  }
}
