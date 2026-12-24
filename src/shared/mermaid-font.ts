// Font-family resolution for Mermaid diagrams serialized into standalone SVG images (`<img>` data
// URLs, canvas viewer, and saved `.svg` files). Standalone SVG documents cannot access the host
// page's `@font-face` rules (such as bundled variable fonts or synthetic aliases like `Platform
// Chinese`), so measuring Mermaid labels with page-only fonts causes text to render in wider OS
// fallback fonts inside `<img>` and clip at the measured `<foreignObject>` right edge.

const KNOWN_PAGE_ONLY_FONTS = new Set([
  'inter variable',
  'manrope variable',
  'source serif 4 variable',
  'jetbrains mono variable',
  'platform chinese',
])

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
])

const LATIN_FALLBACK_BY_KIND = {
  // SF Pro goes only by the first two names: it cannot be asked for as 'SF Pro Text'.
  sans: ['-apple-system', 'BlinkMacSystemFont', "'Segoe UI'", "'Liberation Sans'", "'DejaVu Sans'"],
  serif: ['Georgia', "'Times New Roman'", "'Liberation Serif'", "'DejaVu Serif'"],
  mono: [
    "'SF Mono'",
    "'Cascadia Code'",
    'Menlo',
    'Consolas',
    "'Liberation Mono'",
    "'DejaVu Sans Mono'",
  ],
} as const

type FontKind = keyof typeof LATIN_FALLBACK_BY_KIND

const SAFE_UNQUOTED_IDENT_RE = /^[a-z0-9-]+$/i
const UNSAFE_CSS_CHARS_RE = /[;{}\r\n]/

export const DEFAULT_STANDALONE_MERMAID_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif"

function splitCssFontFamilies(input: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        current += input[i + 1]!
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',') {
      const trimmed = current.trim()
      if (trimmed) parts.push(trimmed)
      current = ''
      continue
    }
    current += ch
  }
  const trailing = current.trim()
  if (trailing) parts.push(trailing)
  return parts
}

function normalizeFontKey(family: string): string {
  let trimmed = family.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  return trimmed.replace(/\s+/g, ' ').toLowerCase()
}

function formatCssFontFamily(family: string): string {
  const cleaned = family.replace(/['"]/g, '').replace(/\s+/g, ' ').trim()
  const lower = cleaned.toLowerCase()
  if (GENERIC_FAMILIES.has(lower) || SAFE_UNQUOTED_IDENT_RE.test(cleaned)) {
    return GENERIC_FAMILIES.has(lower) ? lower : cleaned
  }
  return `'${cleaned.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function inferFontKind(families: readonly string[]): FontKind {
  for (let i = families.length - 1; i >= 0; i--) {
    const key = normalizeFontKey(families[i]!)
    if (key === 'monospace' || key === 'ui-monospace') return 'mono'
    if (key === 'serif' || key === 'ui-serif') return 'serif'
    if (key === 'sans-serif' || key === 'ui-sans-serif' || key === 'system-ui') return 'sans'
  }
  return 'sans'
}

function defaultStackForKind(kind: FontKind): string {
  const latin = LATIN_FALLBACK_BY_KIND[kind]
  if (kind === 'mono') return [...latin, 'ui-monospace', 'monospace'].join(', ')
  if (kind === 'serif') return [...latin, 'serif'].join(', ')
  return [...latin, 'system-ui', 'sans-serif'].join(', ')
}

/**
 * Resolves a computed CSS `font-family` stack into one composed strictly of OS-installed local
 * fonts and generic families so Mermaid measures text with the exact faces available inside
 * standalone `<img src="data:image/svg+xml,...">` pictures.
 */
export function resolveStandaloneMermaidFontFamily(
  fontFamily: string,
  pageFontFamilies?: Iterable<string>,
): string {
  const rawEntries = splitCssFontFamilies(fontFamily).filter(
    (entry) => !UNSAFE_CSS_CHARS_RE.test(entry),
  )
  if (rawEntries.length === 0) {
    return DEFAULT_STANDALONE_MERMAID_FONT_FAMILY
  }

  const pageOnly = new Set(KNOWN_PAGE_ONLY_FONTS)
  if (pageFontFamilies) {
    for (const family of pageFontFamilies) {
      const key = normalizeFontKey(family)
      if (key) pageOnly.add(key)
    }
  }

  const kind = inferFontKind(rawEntries)
  const leadingKey = normalizeFontKey(rawEntries[0]!)
  const leadingStripped = pageOnly.has(leadingKey)

  const kept: string[] = []
  const seen = new Set<string>()
  for (const entry of rawEntries) {
    const key = normalizeFontKey(entry)
    if (!key || pageOnly.has(key) || seen.has(key)) continue
    seen.add(key)
    kept.push(formatCssFontFamily(entry))
  }

  if (kept.length === 0) {
    return defaultStackForKind(kind)
  }

  // When a page-only Latin webfont (such as Inter Variable) sat at the front of the stack and the
  // next surviving entry is a non-system-ui fallback (typically a CJK font like PingFang SC or
  // Microsoft YaHei), prepend native Latin system faces so ASCII/digits do not fall into wide CJK
  // Latin glyphs while still matching identically between DOM measurement and standalone SVG.
  const latinPrefix = LATIN_FALLBACK_BY_KIND[kind]
  const firstKeptKey = normalizeFontKey(kept[0]!)
  const alreadyHasLatinHead = latinPrefix.some(
    (candidate) => normalizeFontKey(candidate) === firstKeptKey,
  )
  const shouldPrependLatin = leadingStripped && firstKeptKey !== 'system-ui' && !alreadyHasLatinHead
  if (!shouldPrependLatin) {
    return kept.join(', ')
  }

  const prefix: string[] = []
  const prefixSeen = new Set<string>()
  for (const candidate of latinPrefix) {
    const key = normalizeFontKey(candidate)
    if (seen.has(key) || prefixSeen.has(key)) continue
    prefixSeen.add(key)
    prefix.push(candidate)
  }

  return [...prefix, ...kept].join(', ')
}
