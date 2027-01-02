// Cards people make for replies: a folder with `card.json` (what it is and when to use it),
// `card.html` (how it is drawn), `sample.md` (one `ui` block to show it with) and pictures or fonts
// under `assets/`. What a card says about itself goes into agents' instructions, so its words are
// held to a few plain ones here, before anything is installed or uploaded.

import { isReadmeFile, LISTING_FILE } from './listing-manifest'
import {
  isBuiltInReplyCardKind,
  parseReplyCard,
  replyCardFences,
  type ReplyCardOffer,
} from './reply-cards'

export const CARD_FORMAT = 1
export const CARD_MANIFEST = 'card.json'
export const CARD_PAGE = 'card.html'
export const CARD_SAMPLE = 'sample.md'
/** The author of the cards kept on this computer only. */
export const OWN_CARDS = 'me'

export const CARD_LIMITS = {
  files: 60,
  bytes: 1536 * 1024,
  depth: 6,
  manifestBytes: 32 * 1024,
  pageBytes: 512 * 1024,
  sampleBytes: 16 * 1024,
  assetBytes: 512 * 1024,
  nameChars: 40,
  descriptionChars: 120,
  locales: 256,
  localeTagChars: 64,
  useChars: 100,
  columns: 10,
  columnChars: 40,
  options: 8,
  aboutChars: 100,
} as const

export interface CardOption {
  /** The word before the colon in the block, such as `unit`. */
  name: string
  about: string
}

export interface CardManifest {
  format: 1
  id: string
  version: string
  name: string
  description: string
  locales?: Record<string, { name?: string; description?: string }>
  /** Completes "when the reply ...", as in "plans tasks with dates". */
  use: string
  /** What each column holds, in order. */
  columns: string[]
  options?: CardOption[]
  license?: string
}

export type CardSource =
  | { kind: 'local'; path?: string }
  | { kind: 'marketplace'; listingId: string; handle: string; slug: string; version: string }
  | { kind: 'plugin'; pluginId: string; plugin: string }

/** What agents are told about how to write a card's block. */
export type CardContract = Pick<CardManifest, 'use' | 'columns' | 'options'>

export interface InstalledCard extends Omit<CardManifest, 'format'> {
  /** The name a block gives it: `<author>/<id>`. */
  ref: string
  author: string
  source: CardSource
  /** The text of the sample's block, to draw it with. */
  sample: string
  enabled: boolean
  installedAt: number
  /** Where one of the user's own is kept, to publish or change it. */
  folder?: string
  /** The session whose agent wrote it, until the user keeps it: only that session draws it. */
  waiting?: string
}

/** What a listing says of its card. */
export interface MarketCardSummary {
  use: string
  columns: string[]
}

export interface CardPreview {
  version: string
  page: string
  /** The text of the sample's block. */
  sample: string
}

export interface CardFileEntry {
  path: string
  bytes: Uint8Array
}

export interface CardProblem {
  path: string
  message: string
}

export type CardValidation =
  | { ok: true; manifest: CardManifest; page: string; sample: string }
  | { ok: false; problems: CardProblem[] }

const ID = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const REF = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[\w.-]{1,40})?$/
/** Words only: this line is read by agents as part of their instructions. */
const USE = /^[a-z][A-Za-z0-9 ,'()/&+-]*$/
const COLUMN = /^[\p{L}\p{N}][\p{L}\p{N} ,.'()/&%+:-]*$/u
const OPTION = /^[a-z]{2,20}$/
const ASSETS: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
}
/** What the page cannot load, since it runs offline: found here so that its author hears of it. */
const OUTSIDE =
  /<(?:script|img|source|video|audio|iframe|embed|link)\b[^>]*\s(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\/|@import\b/i
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export const isCardId = (value: unknown): value is string =>
  typeof value === 'string' && ID.test(value)

export const isCardRef = (value: unknown): value is string =>
  typeof value === 'string' && REF.test(value)

/** The type of a file under `assets/`, or null for one a card may not carry. */
export function cardAssetType(path: string): string | null {
  const name = /^assets\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.([a-z0-9]+)$/i.exec(path)
  return name ? (ASSETS[name[1]!.toLowerCase()] ?? null) : null
}

const line = (value: unknown, most: number): string | null => {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' || text.length > most || /[\r\n\0]/.test(text) ? null : text
}

const LOCALE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/
const FORBIDDEN_LOCALE_TAGS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
])

export const isCardLocaleTag = (tag: string): boolean =>
  tag.length <= CARD_LIMITS.localeTagChars &&
  LOCALE_TAG.test(tag) &&
  !FORBIDDEN_LOCALE_TAGS.has(tag.toLowerCase())

/** Normalizes legacy underscore locale tags (`en_US` -> `en-US`) while rejecting unsafe or invalid tags. */
export function normalizeCardLocaleTag(tag: string): string | null {
  if (FORBIDDEN_LOCALE_TAGS.has(tag.toLowerCase())) return null
  const normalized = tag.replaceAll('_', '-')
  return isCardLocaleTag(normalized) ? normalized : null
}

function definePlainProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function readCardLocalizedField(
  value: unknown,
  most: number,
): { text: string | null; locales: Map<string, string>; invalidTag: boolean } {
  const locales = new Map<string, string>()
  if (typeof value === 'string') {
    return { text: line(value, most), locales, invalidTag: false }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { text: null, locales, invalidTag: false }
  }
  let primary: string | null = null
  let invalidTag = false
  for (const lang of Object.keys(value)) {
    const normalized = normalizeCardLocaleTag(lang)
    if (!normalized) {
      invalidTag = true
      continue
    }
    const raw = Object.getOwnPropertyDescriptor(value, lang)?.value
    const clean = line(raw, most)
    if (clean === null) continue
    if (!locales.has(normalized) || lang === normalized) {
      locales.set(normalized, clean)
    }
    if (normalized.toLowerCase() === 'en' && primary === null) primary = clean
  }
  if (primary === null) primary = locales.values().next().value ?? null
  return { text: primary, locales, invalidTag }
}

/** Normalizes a card's `locales` map against `CARD_LIMITS` so discovery and restore share one rule. */
export function sanitizeCardLocales(value: unknown): CardManifest['locales'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = new Map<string, { name?: string; description?: string }>()
  for (const lang of Object.keys(value)) {
    const normalized = normalizeCardLocaleTag(lang)
    if (!normalized) continue
    if (!entries.has(normalized) && entries.size >= CARD_LIMITS.locales) break
    const raw = Object.getOwnPropertyDescriptor(value, lang)?.value
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const name = line(Object.getOwnPropertyDescriptor(raw, 'name')?.value, CARD_LIMITS.nameChars)
    const description = line(
      Object.getOwnPropertyDescriptor(raw, 'description')?.value,
      CARD_LIMITS.descriptionChars,
    )
    if (name === null && description === null) continue
    if (!entries.has(normalized) || lang === normalized) {
      entries.set(normalized, {
        ...(name !== null ? { name } : {}),
        ...(description !== null ? { description } : {}),
      })
    }
  }
  if (entries.size === 0) return undefined
  const cleaned: NonNullable<CardManifest['locales']> = {}
  for (const [lang, entry] of entries) definePlainProperty(cleaned, lang, entry)
  return cleaned
}

/** The text of the one `ui` block a sample holds, or null. */
export function sampleBlock(markdown: string): string | null {
  const [fence, ...more] = replyCardFences(markdown.replace(/\r\n?/g, '\n').split('\n'))
  return fence?.closed && more.length === 0 ? fence.source : null
}

function readManifest(source: string, problems: CardProblem[]): CardManifest | null {
  const wrong = (message: string) => problems.push({ path: CARD_MANIFEST, message })
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    wrong('card.json must be valid JSON.')
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    wrong('card.json must be a JSON object.')
    return null
  }
  const read = raw as Record<string, unknown>
  if (read.format !== CARD_FORMAT) wrong('card.json must set `format: 1`.')
  const id = isCardId(read.id) ? read.id : null
  if (!id) wrong('`id` must be 1 to 48 lowercase letters, digits and hyphens.')
  else if (isBuiltInReplyCardKind(id))
    wrong(`\`${id}\` is the name of a built-in card. Pick another id.`)
  const version = line(read.version, 64) ?? ''
  if (!VERSION.test(version)) wrong('`version` must be a version such as 1.0.0.')
  const name = readCardLocalizedField(read.name, CARD_LIMITS.nameChars)
  if (!name.text)
    wrong(`card.json needs a \`name\` of at most ${CARD_LIMITS.nameChars} characters.`)
  const description = readCardLocalizedField(read.description, CARD_LIMITS.descriptionChars)
  if (!description.text) {
    wrong(
      `card.json needs a \`description\` of at most ${CARD_LIMITS.descriptionChars} characters.`,
    )
  }
  const use = line(read.use, CARD_LIMITS.useChars) ?? ''
  if (!USE.test(use)) {
    wrong(
      '`use` must be a few plain English words that complete "when the reply ...", such as ' +
        `"plans tasks with dates", at most ${CARD_LIMITS.useChars} characters.`,
    )
  }
  const columns = Array.isArray(read.columns)
    ? read.columns.map((column) => line(column, CARD_LIMITS.columnChars) ?? '')
    : []
  if (
    columns.length === 0 ||
    columns.length > CARD_LIMITS.columns ||
    !columns.every((column) => COLUMN.test(column))
  ) {
    wrong(
      `\`columns\` must name 1 to ${CARD_LIMITS.columns} columns, each in at most ` +
        `${CARD_LIMITS.columnChars} plain characters.`,
    )
  }
  const options: CardOption[] = []
  if (read.options !== undefined) {
    const listed = Array.isArray(read.options) ? (read.options as unknown[]) : [null]
    for (const entry of listed) {
      const option = (entry ?? {}) as Record<string, unknown>
      const about = line(option.about, CARD_LIMITS.aboutChars)
      if (typeof option.name === 'string' && OPTION.test(option.name) && about) {
        options.push({ name: option.name, about })
      } else {
        wrong('Each of `options` needs a `name` of lowercase letters and a line `about` it.')
        break
      }
    }
    if (options.length > CARD_LIMITS.options) {
      wrong(`A card has at most ${CARD_LIMITS.options} \`options\`.`)
    }
  }
  const license = line(read.license, 64)
  const mergedLocales = new Map<string, { name?: string; description?: string }>()
  for (const [language, text] of name.locales) {
    mergedLocales.set(language, { ...mergedLocales.get(language), name: text })
  }
  for (const [language, text] of description.locales) {
    mergedLocales.set(language, { ...mergedLocales.get(language), description: text })
  }
  if (name.invalidTag || description.invalidTag) {
    wrong(
      `Locale tags in \`name\` and \`description\` must be valid BCP-47 tags of at most ${CARD_LIMITS.localeTagChars} characters.`,
    )
  } else if (mergedLocales.size > CARD_LIMITS.locales) {
    wrong(`A card may declare at most ${CARD_LIMITS.locales} locales.`)
  }
  let locales: CardManifest['locales']
  if (mergedLocales.size > 0) {
    const built: NonNullable<CardManifest['locales']> = {}
    for (const [language, entry] of mergedLocales) definePlainProperty(built, language, entry)
    locales = sanitizeCardLocales(built)
  }
  if (problems.length > 0) return null
  return {
    format: CARD_FORMAT,
    id: id!,
    version,
    name: name.text!,
    description: description.text!,
    ...(locales ? { locales } : {}),
    use,
    columns,
    ...(options.length > 0 ? { options } : {}),
    ...(license ? { license } : {}),
  }
}

/** What a listing says of its card, checked as a folder is. */
export function readCardSummary(value: unknown): MarketCardSummary | null {
  const { use, columns } = (value ?? {}) as Record<string, unknown>
  if (typeof use !== 'string' || use.length > CARD_LIMITS.useChars || !USE.test(use)) return null
  if (!Array.isArray(columns) || columns.length > CARD_LIMITS.columns) return null
  const names = columns.filter(
    (column): column is string =>
      typeof column === 'string' && column.length <= CARD_LIMITS.columnChars && COLUMN.test(column),
  )
  return names.length === columns.length ? { use, columns: names } : null
}

/** Reads a card's folder and says everything that is wrong with it. */
export function validateCardFiles(
  files: readonly CardFileEntry[],
  options: { expectedVersion?: string } = {},
): CardValidation {
  const problems: CardProblem[] = []
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (files.length > CARD_LIMITS.files || total > CARD_LIMITS.bytes) {
    const most = `${CARD_LIMITS.bytes / 1024} KB in ${CARD_LIMITS.files} files`
    return { ok: false, problems: [{ path: CARD_MANIFEST, message: `A card is at most ${most}.` }] }
  }
  const byPath = new Map(files.map((file) => [file.path.replaceAll('\\', '/'), file.bytes]))
  const text = (path: string, most: number): string | null => {
    const bytes = byPath.get(path)
    if (!bytes) {
      problems.push({ path, message: `A card needs a ${path} at its top level.` })
      return null
    }
    if (bytes.byteLength > most) {
      problems.push({ path, message: `${path} is at most ${most / 1024} KB.` })
      return null
    }
    try {
      return UTF8.decode(bytes)
    } catch {
      problems.push({ path, message: `${path} must be UTF-8 text.` })
      return null
    }
  }
  const json = text(CARD_MANIFEST, CARD_LIMITS.manifestBytes)
  const page = text(CARD_PAGE, CARD_LIMITS.pageBytes)
  const sample = text(CARD_SAMPLE, CARD_LIMITS.sampleBytes)
  const manifest = json === null ? null : readManifest(json, problems)

  if (page !== null) {
    if (page.trim() === '') problems.push({ path: CARD_PAGE, message: 'card.html is empty.' })
    if (OUTSIDE.test(page)) {
      problems.push({
        path: CARD_PAGE,
        message:
          'card.html runs offline: put its scripts and styles in the page, and its pictures and ' +
          'fonts under assets/.',
      })
    }
  }
  const block = sample === null ? null : sampleBlock(sample)
  if (sample !== null) {
    if (block === null) {
      problems.push({ path: CARD_SAMPLE, message: 'sample.md must hold one finished `ui` block.' })
    } else if (parseReplyCard(`market/${manifest?.id ?? 'card'}`, block, true).rows.length === 0) {
      problems.push({ path: CARD_SAMPLE, message: 'The block of sample.md needs a table.' })
    }
  }
  if (manifest && options.expectedVersion && manifest.version !== options.expectedVersion) {
    problems.push({
      path: CARD_MANIFEST,
      message: `card.json says ${manifest.version}, not ${options.expectedVersion}.`,
    })
  }
  for (const [path, bytes] of byPath) {
    if (path.split('/').length - 1 > CARD_LIMITS.depth) {
      problems.push({ path, message: 'The folders of a card are nested too deep.' })
      continue
    }
    if ([CARD_MANIFEST, CARD_PAGE, CARD_SAMPLE, LISTING_FILE].includes(path)) continue
    if (isReadmeFile(path) || /^licen[sc]e(?:\.(?:txt|md))?$/i.test(path)) continue
    if (!cardAssetType(path)) {
      problems.push({
        path,
        message: 'Other files go under assets/, as png, jpg, webp, gif, svg or woff2.',
      })
    } else if (bytes.byteLength > CARD_LIMITS.assetBytes) {
      problems.push({ path, message: `A file is at most ${CARD_LIMITS.assetBytes / 1024} KB.` })
    }
  }
  if (problems.length > 0 || !manifest || page === null || block === null) {
    return { ok: false, problems }
  }
  return { ok: true, manifest, page, sample: block }
}

/** The installed card a block means by `name`: its own, or the only one that goes by a bare name. */
export function findCard<T extends Pick<InstalledCard, 'ref' | 'id'>>(
  cards: readonly T[],
  name: string,
): T | null {
  if (name.includes('/')) return cards.find((card) => card.ref === name) ?? null
  const called = cards.filter((card) => card.id === name)
  return called.length === 1 ? called[0]! : null
}

/** The card's name in `language`, or as its author wrote it. */
export function cardName(card: Pick<InstalledCard, 'name' | 'locales'>, language: string): string {
  return localeText(card.locales, language)?.name ?? card.name
}

/** What it says of itself in `language`, or as its author wrote it. */
export function cardDescription(
  card: Pick<InstalledCard, 'description' | 'locales'>,
  language: string,
): string {
  return localeText(card.locales, language)?.description ?? card.description
}

function localeText<T>(locales: Record<string, T> | undefined, language: string): T | undefined {
  if (!locales) return undefined
  const same = (tag: string) => tag.toLowerCase() === language.toLowerCase()
  const base = language.split('-')[0]!.toLowerCase()
  const key =
    Object.keys(locales).find(same) ??
    Object.keys(locales).find((tag) => tag.split('-')[0]!.toLowerCase() === base)
  return key === undefined ? undefined : locales[key]
}

/** What a session's agent is told of a card, beside the built-in ones. */
export const cardOffer = (
  card: Pick<InstalledCard, 'ref' | 'use' | 'columns'>,
): ReplyCardOffer => ({
  name: card.ref,
  when: card.use,
  columns: card.columns,
})

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const sortOptions = (options: readonly CardOption[] | undefined): CardOption[] =>
  [...(options ?? [])].sort(
    (a, b) => compareCodeUnits(a.name, b.name) || compareCodeUnits(a.about, b.about),
  )

/**
 * Whether two versions of a card keep the same `use` line, `columns` in order and `options`.
 * When true, only the drawing (or metadata) changed, so agents write the card the same way and
 * an update can apply by itself.
 */
export function sameCardContract(a: CardContract, b: CardContract): boolean {
  if (a.use !== b.use || a.columns.length !== b.columns.length) return false
  for (let i = 0; i < a.columns.length; i++) {
    if (a.columns[i] !== b.columns[i]) return false
  }
  const optsA = sortOptions(a.options)
  const optsB = sortOptions(b.options)
  if (optsA.length !== optsB.length) return false
  for (let i = 0; i < optsA.length; i++) {
    if (optsA[i]!.name !== optsB[i]!.name || optsA[i]!.about !== optsB[i]!.about) return false
  }
  return true
}

const PLUGIN_CARD_AUTHOR = /^plugin-p[0-9a-f]{12}$/

/** The deterministic author segment for cards bundled by plugin `pluginId`. */
export function pluginCardAuthor(pluginId: string): string {
  return `plugin-${pluginId.toLowerCase()}`
}

export const isPluginCardAuthor = (author: string): boolean => PLUGIN_CARD_AUTHOR.test(author)
