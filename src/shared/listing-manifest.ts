// `.kettu/listing.json`, the optional file in a listing's folder for what its own manifest has no
// place for, and the per-language READMEs every kind of listing may carry. Both are read the same
// way for plugins, skills, MCP servers, workflows, themes and avatar packs.

import {
  languageTag,
  listingTextWidth,
  type ListingLocaleText,
  type ListingTextIssue,
} from './listing-locale'

export const LISTING_FILE = '.kettu/listing.json'
/** Bounds for a listing's tags and `locales`, matching the Marketplace API. */
export const LISTING_METADATA_LIMITS = { tags: 12, tagChars: 32, locales: 12 } as const
/** The most bytes `.kettu/listing.json` may have. */
export const LISTING_FILE_BYTES = 64 * 1024

const CATEGORY = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_TEXT = 2_000
const MAX_LINE = 400
const MAX_SCREENSHOTS = 8
/** Example requests per language, each at most this wide, as the Marketplace takes them. */
const MAX_EXAMPLES = 6
const MAX_EXAMPLE_WIDTH = 120
const MAX_PATH = 256

/** Example requests by language: `{ "en": ["…"], "zh-CN": ["…"] }`. */
export type ListingExamples = Record<string, string[]>

/** What `.kettu/listing.json` may say; every field is optional. */
export interface ListingManifest {
  /** The BCP 47 tag of the language the original text is written in. */
  language?: string
  name?: string
  description?: string
  category?: string
  tags?: string[]
  /** The icon's path in the folder. */
  icon?: string
  /** Screenshot paths in the folder, in the order they are shown. */
  screenshots?: string[]
  examples?: ListingExamples
  /** Name and one line by language: `{ "zh-CN": { "name": "…", "description": "…" } }`. */
  locales?: Record<string, { name?: string; description?: string }>
  homepage?: string
  license?: string
}

/** Why a field of `.kettu/listing.json` does not read, for the interface to say in its language. */
export type ListingManifestCode =
  | 'json'
  | 'object'
  | 'unknown'
  | 'language'
  | 'line'
  | 'category'
  | 'tags'
  | 'path'
  | 'screenshots'
  | 'examples'
  | 'locales'
  | 'localeTag'
  | 'homepage'
  | 'license'

export interface ListingManifestProblem {
  /** The field, such as `locales.zh-CN.name`; empty for the file as a whole. */
  field: string
  code: ListingManifestCode
  /** In English, as agents and logs read it. */
  message: string
}

export interface ListingManifestRead {
  manifest: ListingManifest
  problems: ListingManifestProblem[]
}

const KNOWN = new Set([
  '$schema',
  'language',
  'name',
  'description',
  'category',
  'tags',
  'icon',
  'screenshots',
  'examples',
  'locales',
  'homepage',
  'license',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A single line of text, kept whole: a listing's text is never cut short here. */
function line(value: unknown, max = MAX_LINE): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text !== '' && Array.from(text).length <= max ? text : null
}

/** A path inside the listing's folder, with `/` between its parts and no way out of it. */
export function listingPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim().replace(/^\.\//, '')
  if (path === '' || path.length > MAX_PATH || path.startsWith('/') || path.includes('\\')) {
    return null
  }
  const parts = path.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return path
}

/**
 * A text written once or by language, the shape of examples, settings labels and release notes:
 * `"…"` or `{ "en": "…", "zh-CN": "…" }`. A single text is filed under `fallback`. Null when the
 * value has neither shape or names a language that is no BCP 47 tag.
 */
export function textsByLanguage(
  value: unknown,
  fallback: string,
  max = MAX_TEXT,
): Record<string, string> | null {
  if (typeof value === 'string') {
    const text = value.trim()
    return text !== '' && Array.from(text).length <= max ? { [fallback]: text } : null
  }
  if (!isRecord(value)) return null
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    const tag = languageTag(key)
    if (!tag || typeof raw !== 'string') return null
    const text = raw.trim()
    if (text === '' || Array.from(text).length > max) return null
    out[tag] = text
  }
  return out
}

/** Reads the name and one line of a `locales` map; the field of a bad entry is named. */
export function readLocales(
  value: unknown,
  problems: ListingManifestProblem[],
  where = 'locales',
): Record<string, { name?: string; description?: string }> {
  const out: Record<string, { name?: string; description?: string }> = {}
  if (value === undefined || value === null) return out
  if (!isRecord(value)) {
    problems.push({
      field: where,
      code: 'locales',
      message: `\`${where}\` must map language tags to objects.`,
    })
    return out
  }
  const entries = Object.entries(value)
  if (entries.length > LISTING_METADATA_LIMITS.locales) {
    problems.push({
      field: where,
      code: 'locales',
      message: `\`${where}\` may list at most ${LISTING_METADATA_LIMITS.locales} languages.`,
    })
  }
  for (const [key, raw] of entries.slice(0, LISTING_METADATA_LIMITS.locales)) {
    const tag = languageTag(key)
    const at = `${where}.${key.slice(0, 40)}`
    if (!tag) {
      problems.push({
        field: at,
        code: 'localeTag',
        message: `\`${key.slice(0, 40)}\` is no BCP 47 language tag.`,
      })
      continue
    }
    if (!isRecord(raw)) {
      problems.push({ field: at, code: 'locales', message: `\`${at}\` must be an object.` })
      continue
    }
    const entry: ListingLocaleText = {}
    const rawName = raw.name ?? raw.title
    if (rawName !== undefined) {
      const name = line(rawName)
      if (name === null) {
        problems.push({ field: `${at}.name`, code: 'line', message: 'Must be one line of text.' })
      } else entry.name = name
    }
    if (raw.description !== undefined) {
      const description = line(raw.description)
      if (description === null) {
        problems.push({
          field: `${at}.description`,
          code: 'line',
          message: 'Must be one line of text.',
        })
      } else entry.description = description
    }
    if (entry.name !== undefined || entry.description !== undefined) {
      out[tag] = {
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.description !== undefined ? { description: entry.description } : {}),
      }
    }
  }
  return out
}

function readExamples(
  value: unknown,
  fallback: string,
  problems: ListingManifestProblem[],
): ListingExamples | null {
  const bad = (message: string): null => {
    problems.push({ field: 'examples', code: 'examples', message })
    return null
  }
  const list = (raw: unknown): string[] | null => {
    const items = typeof raw === 'string' ? [raw] : raw
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_EXAMPLES) return null
    const out: string[] = []
    for (const item of items) {
      const text = line(item)
      if (text === null || listingTextWidth(text) > MAX_EXAMPLE_WIDTH) return null
      out.push(text)
    }
    return out
  }
  const message =
    `\`examples\` must map language tags to lists of at most ${MAX_EXAMPLES} one-line ` +
    `requests of at most ${MAX_EXAMPLE_WIDTH} characters (CJK counts as 2).`
  if (Array.isArray(value)) {
    const items = list(value)
    return items ? { [fallback]: items } : bad(message)
  }
  if (!isRecord(value)) return bad(message)
  const out: ListingExamples = {}
  for (const [key, raw] of Object.entries(value)) {
    const tag = languageTag(key)
    const items = list(raw)
    if (!tag || !items) return bad(message)
    out[tag] = items
  }
  return out
}

/**
 * Reads `.kettu/listing.json`. A field that does not read is named in `problems` and left out;
 * the rest is kept. Unknown fields are named too, so a misspelt one is not silently ignored.
 */
export function parseListingManifest(source: string): ListingManifestRead {
  const problems: ListingManifestProblem[] = []
  const manifest: ListingManifest = {}
  let raw: unknown
  try {
    raw = JSON.parse(source.replace(/^\uFEFF/, ''))
  } catch {
    return {
      manifest,
      problems: [{ field: '', code: 'json', message: `${LISTING_FILE} is not valid JSON.` }],
    }
  }
  if (!isRecord(raw)) {
    return {
      manifest,
      problems: [{ field: '', code: 'object', message: `${LISTING_FILE} must be an object.` }],
    }
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN.has(key)) {
      problems.push({
        field: key.slice(0, 40),
        code: 'unknown',
        message: `Unknown field \`${key.slice(0, 40)}\`.`,
      })
    }
  }
  if (raw.language !== undefined) {
    const tag = languageTag(typeof raw.language === 'string' ? raw.language : null)
    if (tag) manifest.language = tag
    else
      problems.push({
        field: 'language',
        code: 'language',
        message: '`language` must be a BCP 47 tag.',
      })
  }
  for (const field of ['name', 'description'] as const) {
    if (raw[field] === undefined) continue
    const text = line(raw[field])
    if (text === null)
      problems.push({ field, code: 'line', message: `\`${field}\` must be one line of text.` })
    else manifest[field] = text
  }
  if (raw.category !== undefined) {
    if (typeof raw.category === 'string' && CATEGORY.test(raw.category.trim())) {
      manifest.category = raw.category.trim()
    } else {
      problems.push({
        field: 'category',
        code: 'category',
        message: '`category` must be a category id such as `dev`.',
      })
    }
  }
  if (raw.tags !== undefined) {
    const tags = Array.isArray(raw.tags) ? raw.tags : null
    const clean = tags
      ?.map((tag) => (typeof tag === 'string' ? tag.trim() : ''))
      .filter((tag) => tag !== '' && tag.length <= LISTING_METADATA_LIMITS.tagChars)
    if (
      !tags ||
      !clean ||
      clean.length !== tags.length ||
      clean.length > LISTING_METADATA_LIMITS.tags
    ) {
      problems.push({
        field: 'tags',
        code: 'tags',
        message:
          `\`tags\` must be at most ${LISTING_METADATA_LIMITS.tags} words of at most ` +
          `${LISTING_METADATA_LIMITS.tagChars} characters.`,
      })
    } else if (clean.length > 0) manifest.tags = [...new Set(clean)]
  }
  if (raw.icon !== undefined) {
    const icon = listingPath(raw.icon)
    if (icon) manifest.icon = icon
    else
      problems.push({
        field: 'icon',
        code: 'path',
        message: '`icon` must be a path inside the folder.',
      })
  }
  if (raw.screenshots !== undefined) {
    const list = Array.isArray(raw.screenshots) ? raw.screenshots.map(listingPath) : null
    if (!list || list.length > MAX_SCREENSHOTS || list.some((item) => item === null)) {
      problems.push({
        field: 'screenshots',
        code: 'screenshots',
        message: `\`screenshots\` must list at most ${MAX_SCREENSHOTS} paths inside the folder.`,
      })
    } else if (list.length > 0) manifest.screenshots = list as string[]
  }
  if (raw.examples !== undefined) {
    const examples = readExamples(raw.examples, manifest.language ?? 'en', problems)
    if (examples && Object.keys(examples).length > 0) manifest.examples = examples
  }
  if (raw.locales !== undefined) {
    const locales = readLocales(raw.locales, problems)
    if (Object.keys(locales).length > 0) manifest.locales = locales
  }
  if (raw.homepage !== undefined) {
    const homepage = line(raw.homepage)
    if (homepage && /^https:\/\/[^\s]+$/i.test(homepage)) manifest.homepage = homepage
    else
      problems.push({
        field: 'homepage',
        code: 'homepage',
        message: '`homepage` must be an https address.',
      })
  }
  if (raw.license !== undefined) {
    const license = line(raw.license, 64)
    if (license) manifest.license = license
    else
      problems.push({
        field: 'license',
        code: 'license',
        message: '`license` must be an SPDX identifier.',
      })
  }
  return { manifest, problems }
}

/**
 * Merges `locales` maps, later sources winning per language and field. Used so
 * `.kettu/listing.json` wins over a manifest's own `locales`.
 */
export function mergeListingLocales(
  ...sources: (Readonly<Record<string, ListingLocaleText>> | null | undefined)[]
): Record<string, { name?: string; description?: string }> {
  const out: Record<string, { name?: string; description?: string }> = {}
  for (const source of sources) {
    for (const [key, entry] of Object.entries(source ?? {})) {
      const tag = languageTag(key)
      if (!tag || !entry || typeof entry !== 'object') continue
      const name = (entry.name ?? entry.title)?.trim()
      const description = entry.description?.trim()
      const next = { ...(out[tag] ?? {}) }
      if (name) next.name = name
      if (description) next.description = description
      if (next.name !== undefined || next.description !== undefined) out[tag] = next
    }
  }
  return out
}

const README = /^README(?:\.([A-Za-z0-9-]+))?\.md$/i

/**
 * Whether a path is one of a listing's READMEs: `README.md` at its root, the original, or
 * `README.<lang>.md` for a language tag.
 */
export function isReadmeFile(path: string): boolean {
  return readmeLanguage(path) !== undefined
}

/**
 * The language of a README at the listing's root: null for `README.md` (the original), the tag
 * for `README.<lang>.md`, and undefined for any other path.
 */
export function readmeLanguage(path: string): string | null | undefined {
  if (path.includes('/')) return undefined
  const match = README.exec(path)
  if (!match) return undefined
  if (match[1] === undefined) return null
  return languageTag(match[1]) ?? undefined
}

/** A listing's READMEs: the original's path and each translation's by language tag. */
export interface ListingReadmes {
  original: string | null
  byLanguage: Record<string, string>
}

/** Finds the READMEs among a listing's file paths. */
export function listingReadmes(paths: Iterable<string>): ListingReadmes {
  const readmes: ListingReadmes = { original: null, byLanguage: {} }
  for (const path of paths) {
    const language = readmeLanguage(path)
    if (language === undefined) continue
    if (language === null) {
      if (readmes.original === null || path === 'README.md') readmes.original = path
    } else if (!readmes.byLanguage[language]) readmes.byLanguage[language] = path
  }
  return readmes
}

/** A listing's text beyond its name and one line, as a folder to publish gives it. */
export interface ListingFacts {
  examples: ListingExamples | null
  screenshots: string[]
  /** The icon `.kettu/listing.json` names; null when it names none. */
  icon: string | null
  homepage: string | null
  license: string | null
  readmes: ListingReadmes
  /**
   * The interface languages the folder gives no name or one line in. The Marketplace fills them
   * with machine translations after a publish; the publish page lists them as such.
   */
  missingLanguages: string[]
  /**
   * What keeps the name or one line from a first publish: too long, or no English. A new version
   * keeps the listing's text, so these hold only a first publish back.
   */
  issues: ListingTextIssue[]
}

/** A folder's listing text as the publish page reads it from a check. */
export interface PublishListingFacts extends ListingFacts {
  /** The BCP 47 tag of the language the name and one line are written in. */
  language: string | null
  /** The name and one line by language, `.kettu/listing.json` winning over the manifest. */
  locales: Record<string, { name?: string; description?: string }> | null
  category: string | null
  tags: string[]
}
