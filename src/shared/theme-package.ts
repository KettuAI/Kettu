// Whole-package validation for format 2 theme packages (theme.json, optional theme.css, optional
// assets/) and format 1 single-file themes. Every file is verified before anything is written.

import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import {
  lineAtOffset,
  safeThemePackagePath,
  validateThemeCss,
  type ThemeAssetKind,
} from './theme-css'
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
  files: ThemePackageFile[]
}

export type ThemePackageResult =
  { ok: true; pkg: CheckedThemePackage } | { ok: false; error: ThemeFileError }

export interface ValidateThemePackageOptions {
  valueTokens?: Readonly<Record<string, ThemeTokenSpec>>
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm'])
const FONT_EXTENSIONS = new Set(['.woff2', '.ttf', '.otf'])
const DISALLOWED_FONT_EXTENSIONS = new Set(['.woff', '.eot', '.ttc', '.dfont'])
const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.flac'])

const FORBIDDEN_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'frame',
  'frameset',
  'meta',
  'link',
  'base',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'audio',
  'video',
  'html',
  'body',
  'head',
  'handler',
  'listener',
])

const SVG_URL_ATTRS = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'from',
  'to',
  'values',
  'by',
])

const DANGEROUS_URI = /^(?:javascript|vbscript|data|http|https|file|blob|ftp):|^\/\//i
const SVG_SAFE_FRAGMENT = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/
const SVG_URL_CALL = /url\s*\(([^)]*)\)/gi
const SVG_ANIM_UNSAFE_ATTR = /^(?:href|xlink:href|src|style|on[a-z]+)$/i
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

function decodeXmlEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    }
    switch (named) {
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
        return full
    }
  })
}

function hasUnsafeSvgUrls(decodedValue: string): boolean {
  SVG_URL_CALL.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SVG_URL_CALL.exec(decodedValue)) !== null) {
    const inner = match[1]!
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim()
    if (!SVG_SAFE_FRAGMENT.test(inner)) return true
  }
  return false
}

function localXmlName(raw: string): string {
  const colon = raw.indexOf(':')
  return (colon >= 0 ? raw.slice(colon + 1) : raw).toLowerCase()
}

/** Validates an SVG asset so it stays a static image with no scripts, HTML, XXE, or external URLs. */
export function validateSvgAsset(file: string, data: Uint8Array): ThemeFileError | null {
  let text: string
  try {
    text = UTF8.decode(data)
  } catch {
    return { code: 'unsafe-svg', file, line: 1 }
  }
  const nul = text.indexOf('\0')
  if (nul >= 0) return { code: 'unsafe-svg', file, line: lineAtOffset(text, nul) }

  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let sawRoot = false

  while (pos < text.length) {
    const lt = text.indexOf('<', pos)
    if (lt < 0) break
    if (!sawRoot && text.slice(pos, lt).trim().length > 0) {
      return { code: 'unsafe-svg', file, line: lineAtOffset(text, pos) }
    }
    pos = lt
    const line = lineAtOffset(text, pos)

    // XML comments
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4)
      if (end < 0) return { code: 'unsafe-svg', file, line }
      pos = end + 3
      continue
    }
    // Processing instructions (allow only <?xml ...?> before root)
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2)
      if (end < 0) return { code: 'unsafe-svg', file, line }
      const header = text.slice(pos + 2, end).trim()
      if (sawRoot || !/^xml(?:\s|$)/i.test(header)) {
        return { code: 'unsafe-svg', file, line }
      }
      pos = end + 2
      continue
    }
    // CDATA sections
    if (text.startsWith('<![CDATA[', pos)) {
      const end = text.indexOf(']]>', pos + 9)
      if (end < 0) return { code: 'unsafe-svg', file, line }
      pos = end + 3
      continue
    }
    // Reject DOCTYPE, ENTITY, ELEMENT, ATTLIST, etc.
    if (text.startsWith('<!', pos)) {
      return { code: 'unsafe-svg', file, line }
    }
    // Closing tag
    if (text.startsWith('</', pos)) {
      const gt = text.indexOf('>', pos + 2)
      if (gt < 0) return { code: 'unsafe-svg', file, line }
      pos = gt + 1
      continue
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
      return { code: 'unsafe-svg', file, line }
    }

    const tagInner = text.slice(pos + 1, cursor)
    const selfClosing = tagInner.trimEnd().endsWith('/')
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(tagInner)
    if (!nameMatch) return { code: 'unsafe-svg', file, line }

    const rawTag = nameMatch[1]!
    const localTag = localXmlName(rawTag)
    if (!sawRoot) {
      if (localTag !== 'svg') return { code: 'unsafe-svg', file, line }
      sawRoot = true
    }
    if (FORBIDDEN_SVG_TAGS.has(localTag)) {
      return { code: 'unsafe-svg', file, line }
    }

    // Parse attributes inside this tag.
    let attrPos = nameMatch[0].length
    const attrEnd = selfClosing ? tagInner.lastIndexOf('/') : tagInner.length
    while (attrPos < attrEnd) {
      while (attrPos < attrEnd && /\s/.test(tagInner[attrPos]!)) attrPos++
      if (attrPos >= attrEnd) break
      const attrOffset = pos + 1 + attrPos
      const attrLine = lineAtOffset(text, attrOffset)
      const attrMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(
        tagInner.slice(attrPos, attrEnd),
      )
      if (!attrMatch) return { code: 'unsafe-svg', file, line: attrLine }
      attrPos += attrMatch[0].length

      const attrName = attrMatch[1]!.toLowerCase()
      const localAttr = localXmlName(attrName)
      const rawVal = attrMatch[2] ?? attrMatch[3] ?? ''
      const decodedVal = decodeXmlEntities(rawVal).trim()

      if (localAttr.startsWith('on')) {
        return { code: 'unsafe-svg', file, line: attrLine }
      }
      // Namespace declarations are allowed only for standard W3C SVG/XLink/XML namespaces.
      if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
        if (
          decodedVal !== 'http://www.w3.org/2000/svg' &&
          decodedVal !== 'http://www.w3.org/1999/xlink' &&
          decodedVal !== 'http://www.w3.org/XML/1998/namespace'
        ) {
          return { code: 'unsafe-svg', file, line: attrLine }
        }
        continue
      }
      if (localAttr === 'attributename' && SVG_ANIM_UNSAFE_ATTR.test(localXmlName(decodedVal))) {
        return { code: 'unsafe-svg', file, line: attrLine }
      }
      if (SVG_URL_ATTRS.has(attrName) || SVG_URL_ATTRS.has(localAttr)) {
        const compact = decodedVal.replace(/\s+/g, '')
        if (DANGEROUS_URI.test(compact)) {
          return { code: 'unsafe-svg', file, line: attrLine }
        }
        if ((localAttr === 'href' || localAttr === 'src') && !SVG_SAFE_FRAGMENT.test(decodedVal)) {
          return { code: 'unsafe-svg', file, line: attrLine }
        }
      }
      if (DANGEROUS_URI.test(decodedVal.replace(/\s+/g, '')) || hasUnsafeSvgUrls(decodedVal)) {
        return { code: 'unsafe-svg', file, line: attrLine }
      }
      if (localAttr === 'style') {
        const sanitizedForCss = decodedVal.replace(
          /url\(\s*['"]?(#[A-Za-z_][A-Za-z0-9_.:-]*)['"]?\s*\)/gi,
          'none',
        )
        const checked = validateThemeCss(`svg { ${sanitizedForCss} }`, new Map(), {
          file,
          lineOffset: attrLine - 1,
          allowAssets: false,
        })
        if (!checked.ok) return { code: 'unsafe-svg', file, line: checked.error.line }
      }
    }

    pos = cursor + 1

    // Validate inline <style> blocks with the CSS checker (disallowing external URLs and imports).
    if (localTag === 'style' && !selfClosing) {
      const closeRe = /<\/\s*(?:[A-Za-z_][A-Za-z0-9_.-]*:)?style\s*>/i
      const rest = text.slice(pos)
      const closeMatch = closeRe.exec(rest)
      if (!closeMatch) return { code: 'unsafe-svg', file, line }
      const styleStartLine = lineAtOffset(text, pos)
      const rawStyle = rest.slice(0, closeMatch.index)
      // Decode XML entities outside CDATA so entity-encoded @import or url() cannot bypass CSS checks.
      const cssBody = rawStyle
        .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
        .map((part) =>
          part.startsWith('<![CDATA[') && part.endsWith(']]>')
            ? part.slice(9, -3)
            : decodeXmlEntities(part),
        )
        .join('')
      // Preserve fragment-only SVG paint server references like url(#grad) while rejecting all other URLs.
      const withoutFragments = cssBody.replace(
        /url\(\s*['"]?(#[A-Za-z_][A-Za-z0-9_.:-]*)['"]?\s*\)/gi,
        'none',
      )
      const checked = validateThemeCss(withoutFragments, new Map(), {
        file,
        lineOffset: styleStartLine - 1,
        allowAssets: false,
      })
      if (!checked.ok) return { code: 'unsafe-svg', file, line: checked.error.line }
      pos += closeMatch.index + closeMatch[0].length
    }
  }

  return sawRoot ? null : { code: 'unsafe-svg', file, line: 1 }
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
    if (entry.path.startsWith('assets/')) {
      const classified = classifyThemeAsset(entry.path)
      if (!classified.ok) {
        return { ok: false, error: { code: classified.code, file: entry.path, line: 1 } }
      }
      assetEntries.push({ file: entry, kind: classified.kind, ext: classified.ext })
      continue
    }
    return { ok: false, error: { code: 'disallowed-file', file: entry.path, line: 1 } }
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
    const extra = cssFile?.path ?? assetEntries[0]?.file.path
    if (extra) {
      return { ok: false, error: { code: 'disallowed-file', file: extra, line: 1 } }
    }
  }

  // Validate every asset's per-type cap and magic bytes/content before resolving references.
  const assets = new Map<string, ThemeAssetKind>()
  for (const { file, kind, ext } of assetEntries) {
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
    const checkedCss = validateThemeCss(cssText, assets, { file: 'theme.css' })
    if (!checkedCss.ok) return { ok: false, error: checkedCss.error }
  }

  return {
    ok: true,
    pkg: {
      theme: parsed.theme,
      ignored: parsed.ignored,
      format,
      manifestText,
      cssText,
      assets,
      files: ordered,
    },
  }
}
