// The Kettu account's Marketplace API, at `<account>/api/v1/marketplace`, with the signed-in
// account's access token. Main and the daemon make the calls the agent host asks for, so the token
// never leaves them.

import {
  AVATAR_PACK_IMAGE_MIMES,
  AVATAR_PACK_MAX_BYTES,
  AVATAR_PACK_MAX_IMAGE_BYTES,
  AVATAR_PACK_MODES,
  AVATAR_PACK_STATES,
  isAvatarPackImageMime,
  type AvatarPackMode,
  type AvatarPackState,
  type MarketAvatarPackAsset,
  type MarketAvatarPackSample,
  type MarketAvatarPackSummary,
} from '@shared/avatar-packs'
import { BOT_TEMPLATE_LIMITS } from '@shared/bot-templates'
import { CARD_LIMITS, readCardSummary } from '@shared/market-cards'
import { BOT_AVATAR_PALETTES, type BotAvatarPalette } from '@shared/bots'
import { ROLE_TEMPLATE_LIMITS } from '@shared/role-templates'
import {
  DIRECTORY_CURSOR,
  HANDLE,
  CATEGORY_SLUG,
  LICENSE_ID,
  LISTING_CATEGORIES_MAX,
  LISTING_ID,
  LISTING_NOTES_CHARS,
  LISTING_SCREENSHOTS,
  LOCALE_CODE,
  MARKET_ICON_LIMITS,
  MARKET_ICON_TYPES,
  MARKET_PREVIEW_LIMITS,
  MARKET_THEME_PARTS,
  PIN_PATH,
  PUBLISHABLE_KINDS,
  PUBLISH_LIMITS,
  VERSION,
  type GithubAccess,
  type GithubSource,
  type ListingChange,
  type ListingTextWrite,
  type ListingVisibility,
  type MarketCall,
  type MarketCallAnswer,
  type MarketDirectory,
  type MarketDirectorySort,
  type MarketFailure,
  type MarketIcon,
  type MarketIconType,
  type MarketListing,
  type MarketLocaleText,
  type MarketMine,
  type MarketProblem,
  type MarketPublisher,
  type MarketRecalls,
  type MarketRuntimeTier,
  type MarketSharedListing,
  type MarketStandingRecord,
  type MarketThemePart,
  type MarketThemeSummary,
  type MarketVersionFiles,
  type MineListing,
  type MineVersion,
  type PublishAdds,
  type PublishHarness,
  type PublishKind,
  type PublishManifest,
  type PublishResult,
  type PublishableKind,
  type SourceDraft,
  type VersionCheck,
  type VersionFile,
  type VersionFinding,
  type VersionHoldReason,
  type VersionStatus,
} from '@shared/market-publish'
import {
  askPeople,
  PUBLIC_PEOPLE_CALLS,
  readAuthors,
  readIssueSum,
  readPublisherCard,
  readTipSum,
} from './market-people-api'
import { marketplaceAddress, marketplaceShareUrl } from '@shared/marketplace-links'
import { reportEntriesOf, type PluginReportEntry } from '@shared/plugin-activity'
import { marketPeopleCallOf, type MarketPeopleCall } from '@shared/market-people'
import {
  FINGERPRINT,
  isPluginReportCategory,
  repositoryAddress,
  type PluginReportBody,
  type PluginReportCategory,
} from '@shared/plugin-recalls'
import {
  isThemeBackgroundToken,
  parseColor,
  parseGradient,
  LISTING_PREVIEW_TOKENS,
  PREVIEW_TOKENS,
  THEME_MODES,
  THEME_PACKAGE_MAX_BYTES,
  type ThemeMode,
} from '@shared/themes'
import { languageTag } from '@shared/listing-locale'
import { locale, t } from './i18n'
import { parseListedNative } from './market-native'
import { parseBotTemplateSummary, parseRoleSummary } from './market-template-summary'
import { readBody } from './read-body'

const TIMEOUT_MS = 120_000
/** The programs a plugin's new version names are read and checked before the answer comes. */
const PUBLISH_TIMEOUT_MS = 20 * 60_000
const ICON_TIMEOUT_MS = 20_000
const API = '/api/v1/marketplace'
const SHA256 = /^[0-9a-f]{64}$/
const MAX_MESSAGE = 500
const MAX_PROBLEMS = 100
const MAX_CHECKS = 50
const MAX_FINDINGS = 30
/** Largest byte cap for any listing file across all Marketplace kinds. */
export const MAX_MARKET_FILE_BYTES = Math.max(
  PUBLISH_LIMITS.bytes,
  THEME_PACKAGE_MAX_BYTES,
  AVATAR_PACK_MAX_BYTES,
  CARD_LIMITS.bytes,
  BOT_TEMPLATE_LIMITS.bytes,
  ROLE_TEMPLATE_LIMITS.bytes,
)

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** A failed call, as `MarketFailure` says it. */
export class MarketApiError extends Error {
  constructor(readonly failure: MarketFailure) {
    super(failure.message)
    this.name = 'MarketApiError'
  }
}

/** The service did not take the access token: refreshing it may help, once. */
export class MarketUnauthorized extends MarketApiError {
  constructor(message: string) {
    super({ code: 'unauthorized', status: 401, message })
    this.name = 'MarketUnauthorized'
  }
}

type Fields = Record<string, unknown>

function record(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null
}

/** What an answer the Marketplace gave was meant to hold, which the failure names. */
type Answered =
  'publisher' | 'listing' | 'version' | 'versionFiles' | 'mine' | 'directory' | 'request'

function unexpected(what: Answered): MarketApiError {
  return new MarketApiError({
    code: 'unexpected',
    status: null,
    message: t('market.unexpected', { what: t(`market.answered.${what}`) }),
  })
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const KINDS: readonly PublishKind[] = [...PUBLISHABLE_KINDS, 'plugin']
const THEME_PARTS: ReadonlySet<string> = new Set(MARKET_THEME_PARTS)
const MAX_PREVIEW_COLOR = 100
const MAX_PREVIEW_GRADIENT = 512
const VISIBILITIES: readonly ListingVisibility[] = ['public', 'link', 'private', 'unlisted']

function kindOf(value: unknown): PublishKind | null {
  return KINDS.includes(value as PublishKind) ? (value as PublishKind) : null
}

function harnessOf(value: unknown): { harness?: PublishHarness } {
  return value === 'claude-code' || value === 'codex' ? { harness: value } : {}
}

function optionalText(key: 'about', value: unknown): { about?: string } {
  return typeof value === 'string' ? { [key]: value } : {}
}

function parsePublisher(value: unknown): MarketPublisher {
  const fields = record(value)
  const handle = text(fields?.handle)
  const since = text(fields?.since)
  if (handle === null || !HANDLE.test(handle) || since === null) throw unexpected('publisher')
  return { handle, since }
}

function parseAdds(value: unknown): { adds?: PublishAdds[] } {
  if (!Array.isArray(value)) return {}
  const adds = value.flatMap((item: unknown) => {
    const fields = record(item)
    const label = text(fields?.label)
    const items = Array.isArray(fields?.items)
      ? fields.items.filter((i) => typeof i === 'string')
      : []
    return label === null ? [] : [{ label, items: items as string[] }]
  })
  return { adds }
}

function parseServer(value: unknown): { server?: Record<string, unknown> } {
  const server = record(value)
  return server ? { server } : {}
}

/**
 * The part of an icon's address after the Marketplace API's own path, which the account service's
 * base is put before; null for an address anywhere else, a full one included, so the access token
 * never goes to another site.
 */
export function iconPath(url: string): string | null {
  if (url.length > 1024 || !url.startsWith(`${API}/`)) return null
  const parts = url.slice(API.length + 1).split('/')
  const plain = parts.every(
    (part) => /^[A-Za-z0-9._~-]+$/.test(part) && part !== '.' && part !== '..',
  )
  return plain ? `/${parts.join('/')}` : null
}

/** A version's icon as the service names it; null without one, or for one Kettu would not fetch. */
function parseIcon(value: unknown): MarketIcon | null {
  const fields = record(value)
  const url = text(fields?.url)
  const sha256 = text(fields?.sha256)?.toLowerCase() ?? null
  const type = fields?.type as MarketIconType
  if (url === null || iconPath(url) === null || sha256 === null || !SHA256.test(sha256)) {
    return null
  }
  return MARKET_ICON_TYPES.includes(type) ? { url, sha256, type } : null
}

/** The fields every listing has, mine or another account's. */
function listingBase(value: unknown, what: Answered) {
  const fields = record(value)
  const id = text(fields?.id)
  const handle = text(fields?.handle)
  const slug = text(fields?.slug)
  const name = text(fields?.name)
  const kind = kindOf(fields?.kind)
  const visibility = fields?.visibility as ListingVisibility
  if (
    !fields ||
    id === null ||
    !LISTING_ID.test(id) ||
    handle === null ||
    slug === null ||
    name === null ||
    kind === null ||
    !VISIBILITIES.includes(visibility)
  ) {
    throw unexpected(what)
  }
  return {
    fields,
    base: {
      id,
      handle,
      slug,
      name,
      kind,
      ...harnessOf(fields.harness),
      ...(fields.installable === false ? { installable: false as const } : {}),
      description: text(fields.description) ?? '',
      ...optionalText('about', fields.about),
      visibility,
      official: fields.official === true,
    },
  }
}

function parseChecks(value: unknown): VersionCheck[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_CHECKS).flatMap((item: unknown) => {
    const fields = record(item)
    const check = text(fields?.check)
    if (check === null || (fields?.result !== 'passed' && fields?.result !== 'skipped')) return []
    const target = text(fields.target)
    const note = text(fields.note)
    return [
      {
        check: check.slice(0, MAX_MESSAGE),
        ...(target !== null ? { target: target.slice(0, MAX_MESSAGE) } : {}),
        result: fields.result,
        ...(note !== null ? { note: note.slice(0, MAX_MESSAGE) } : {}),
      },
    ]
  })
}

const STATUSES: readonly VersionStatus[] = ['live', 'withdrawn', 'held', 'refused']
const HOLD_REASONS: readonly VersionHoldReason[] = [
  'native_review',
  'script_review',
  'permission_review',
  'scan_error',
  'scan_review',
]
const FINDING_SOURCES = ['rules', 'model', 'review'] as const

/** A status this app does not know is `unknown`, which counts as not live. */
function statusOf(value: unknown): VersionStatus {
  return STATUSES.includes(value as VersionStatus) ? (value as VersionStatus) : 'unknown'
}

function parseHoldReason(value: unknown): { holdReason?: VersionHoldReason } {
  return HOLD_REASONS.includes(value as VersionHoldReason)
    ? { holdReason: value as VersionHoldReason }
    : {}
}

function parseFindings(value: unknown): { findings?: VersionFinding[] } {
  if (!Array.isArray(value)) return {}
  const findings: VersionFinding[] = []
  for (const item of value.slice(0, MAX_FINDINGS)) {
    const fields = record(item)
    const source = fields?.source as VersionFinding['source']
    const reason = text(fields?.reason)
    if (!fields || !FINDING_SOURCES.includes(source) || reason === null || reason.trim() === '') {
      continue
    }
    const rule = text(fields.rule)
    const path = text(fields.path)
    const line =
      typeof fields.line === 'number' && Number.isSafeInteger(fields.line) && fields.line > 0
        ? fields.line
        : undefined
    const excerpt = text(fields.excerpt)
    findings.push({
      source,
      ...(rule !== null && rule !== '' ? { rule: rule.slice(0, 120) } : {}),
      ...(path !== null && path !== '' ? { path: path.slice(0, MAX_MESSAGE) } : {}),
      ...(line !== undefined ? { line } : {}),
      reason: reason.slice(0, MAX_MESSAGE),
      ...(excerpt !== null && excerpt !== '' ? { excerpt: excerpt.slice(0, MAX_MESSAGE) } : {}),
    })
  }
  return findings.length > 0 ? { findings } : {}
}

/** A field path a refusal or a check names, such as `locales.zh-CN.description`. */
const FIELD_PATH = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+){0,2}$/

function parseRefusal(value: unknown): {
  refusal?: { reason: string; at: string; field?: string }
} {
  const fields = record(value)
  const reason = text(fields?.reason)
  const at = text(fields?.at)
  const field = text(fields?.field)
  return reason === null || at === null
    ? {}
    : {
        refusal: {
          reason: reason.slice(0, MAX_MESSAGE),
          at,
          ...(field !== null && FIELD_PATH.test(field) ? { field } : {}),
        },
      }
}

/** A listing's refusal of its newest version, as its publisher sees it. */
function parseListingRefusal(value: unknown): Pick<MineListing, 'refusal'> {
  const version = text(record(value)?.version)
  const { refusal } = parseRefusal(value)
  return refusal && version !== null && VERSION.test(version)
    ? { refusal: { version, ...refusal } }
    : {}
}

/**
 * The listing text a service that stores it with the listing gives, field by field; an older
 * service gives none of them, and each stays absent.
 */
function parseMineListingText(fields: Record<string, unknown>): Partial<MineListing> {
  const out: Partial<MineListing> = {}
  if ('language' in fields) Object.assign(out, parseLanguage(fields.language))
  if (Array.isArray(fields.examples)) out.examples = parseExamples(fields.examples) ?? []
  if (Array.isArray(fields.categories)) {
    out.categories = fields.categories
      .filter((item): item is string => typeof item === 'string' && CATEGORY_SLUG.test(item))
      .slice(0, LISTING_CATEGORIES_MAX)
  }
  const https = (value: unknown) => {
    const url = text(value)
    return url !== null && /^https:\/\/[^\s]+$/.test(url) && url.length <= 2048 ? url : null
  }
  if ('homepage' in fields) out.homepage = https(fields.homepage)
  if ('license' in fields) {
    const license = text(fields.license)
    out.license = license !== null && LICENSE_ID.test(license) ? license : null
  }
  if ('source' in fields) {
    const source = record(fields.source)
    out.source = source
      ? {
          ...(https(source.url) ? { url: https(source.url)! } : {}),
          ...(typeof source.repository === 'string' ? { repository: source.repository } : {}),
          ...(typeof source.folder === 'string' ? { folder: source.folder } : {}),
          ...(source.private === true ? { private: true as const } : {}),
          ...(source.follow === 'release' || source.follow === 'branch'
            ? { follow: source.follow }
            : {}),
          ...(source.authorization === 'revoked' ? { authorization: 'revoked' as const } : {}),
        }
      : null
  }
  if (Array.isArray(fields.pins)) {
    out.pins = fields.pins.filter((pin): pin is string => typeof pin === 'string')
  }
  if (Array.isArray(fields.drafts)) out.drafts = parseDrafts(fields.drafts)
  if (Array.isArray(fields.screenshots)) {
    out.screenshots = fields.screenshots
      .map(parseIcon)
      .filter((shot): shot is MarketIcon => shot !== null)
      .slice(0, LISTING_SCREENSHOTS.max)
  }
  return out
}

const COMMIT = /^[0-9a-f]{40}$/
const DRAFT_ID = /^[A-Za-z0-9_-]{1,64}$/
const MAX_DRAFTS = 50

function parseDrafts(value: unknown): SourceDraft[] {
  if (!Array.isArray(value)) throw unexpected('listing')
  return value.slice(0, MAX_DRAFTS).flatMap((item: unknown) => {
    const fields = record(item)
    const id = text(fields?.id)
    if (!fields || id === null || !DRAFT_ID.test(id)) return []
    const commit = text(fields.commit)
    const tag = nonEmpty(fields.tag, 200)
    const notes = nonEmpty(fields.notes, 100_000)
    return [
      {
        id,
        reason: fields.reason === 'release' ? ('release' as const) : ('request' as const),
        ...(tag !== null ? { tag } : {}),
        ...(commit !== null && COMMIT.test(commit) ? { commit } : {}),
        ...(notes !== null ? { notes: notes.slice(0, LISTING_NOTES_CHARS) } : {}),
        createdAt: text(fields.createdAt) ?? '',
      },
    ]
  })
}

const GITHUB_REPOSITORY = /^[\w.-]{1,100}\/[\w.-]{1,100}$/

function parseVersionSource(value: unknown): Pick<MineVersion, 'source'> {
  const fields = record(value)
  const commit = text(fields?.commit)
  if (!fields || commit === null || !COMMIT.test(commit)) return {}
  const repository = text(fields.repository)
  const tag = text(fields.tag)
  return {
    source: {
      ...(repository !== null && GITHUB_REPOSITORY.test(repository) ? { repository } : {}),
      folder: (text(fields.folder) ?? '').slice(0, 300),
      ...(tag !== null && tag !== '' ? { tag: tag.slice(0, 200) } : {}),
      commit,
    },
  }
}

function parseVersion(value: unknown): MineVersion {
  const fields = record(value)
  const version = text(fields?.version)
  const publishedAt = text(fields?.publishedAt)
  if (!fields || version === null || publishedAt === null) throw unexpected('version')
  const status = statusOf(fields.status)
  return {
    version,
    notes: text(fields.notes) ?? '',
    status,
    bytes: isCount(fields.bytes) ? fields.bytes : 0,
    files: isCount(fields.files) ? fields.files : 0,
    checks: parseChecks(fields.checks),
    ...(typeof fields.agent === 'string' ? { agent: fields.agent } : {}),
    ...(typeof fields.session === 'string' ? { session: fields.session } : {}),
    ...(typeof fields.script === 'boolean' ? { script: fields.script } : {}),
    ...(Array.isArray(fields.permissions)
      ? { permissions: fields.permissions.filter((p): p is string => typeof p === 'string') }
      : {}),
    ...(status === 'held' ? parseHoldReason(fields.holdReason) : {}),
    ...parseFindings(fields.findings),
    ...(status === 'refused' ? parseRefusal(fields.refusal) : {}),
    ...parseVersionSource(fields.source),
    publishedAt,
  }
}

function parseMinKettuVersion(value: unknown): { minKettuVersion?: string } {
  const wanted = text(value)
  return wanted !== null && VERSION.test(wanted) ? { minKettuVersion: wanted } : {}
}

export function parseMineListing(value: unknown): MineListing {
  const { fields, base } = listingBase(value, 'listing')
  const installs = record(fields.installs)
  const takenDown = record(fields.takenDown)
  const days = Array.isArray(installs?.days) ? installs.days.filter(isCount) : []
  return {
    ...base,
    current: text(fields.current),
    icon: parseIcon(fields.icon),
    ...parseCategory(fields.category),
    ...parseLocales(fields.locales),
    ...parseMineListingText(fields),
    ...parseListingRefusal(fields.refusal),
    ...parseMinKettuVersion(fields.minKettuVersion),
    ...parseKindSummary(base.kind, fields),
    versions: Array.isArray(fields.versions) ? fields.versions.map(parseVersion) : [],
    installs: {
      total: isCount(installs?.total) ? installs.total : 0,
      week: isCount(installs?.week) ? installs.week : 0,
      days,
    },
    takenDown: takenDown
      ? { reason: text(takenDown.reason) ?? '', at: text(takenDown.at) ?? '' }
      : null,
    createdAt: text(fields.createdAt) ?? '',
    updatedAt: text(fields.updatedAt) ?? '',
    shareUrl: marketplaceShareUrl(fields.shareUrl),
  }
}

function parseTags(value: unknown): { tags?: string[] } {
  if (!Array.isArray(value)) return {}
  const tags = value.filter(
    (item): item is string => typeof item === 'string' && item.trim() !== '',
  )
  return tags.length > 0 ? { tags } : {}
}

/** How far a text's origin is trusted: the author's first, an unreviewed translation last. */
function originRank(entry: MarketLocaleText): number {
  if (entry.origin === 'author') return 0
  if (entry.origin === undefined) return 1
  return entry.reviewed ? 2 : 3
}

interface ReadLocale {
  /** Whether the service wrote the key in its canonical case. */
  canonical: boolean
  entry: MarketLocaleText
}

/**
 * One entry from two spellings of the same language. `origin` speaks for a whole entry, so the
 * more trusted one is taken alone; only entries of the same origin fill each other's gaps, the
 * canonical spelling first.
 */
function mergeLocale(held: ReadLocale, next: ReadLocale): ReadLocale {
  const rank = originRank(next.entry) - originRank(held.entry)
  if (rank !== 0) return rank < 0 ? next : held
  const [first, second] = next.canonical && !held.canonical ? [next, held] : [held, next]
  return { canonical: first.canonical, entry: { ...second.entry, ...first.entry } }
}

/**
 * A listing's text by language, each under its canonical tag (`zh-CN`) once, so no reader has to
 * match spellings. A key that is no language tag, `__proto__` included, is left out.
 */
function parseLocales(value: unknown): { locales?: Record<string, MarketLocaleText> } {
  const fields = record(value)
  if (!fields) return {}
  const locales = new Map<string, ReadLocale>()
  for (const [lang, raw] of Object.entries(fields)) {
    const tag = languageTag(lang)
    const entry = record(raw)
    if (!tag || !entry) continue
    // The service sends `name` and the same as `title` for older clients; older services `title`.
    const name = filled(entry.title) ?? filled(entry.name)
    const description = filled(entry.description)
    const about = filled(entry.about)
    const readme = filled(entry.readme)
    const examples = parseExamples(entry.examples)
    const origin =
      entry.origin === 'author' || entry.origin === 'machine' ? entry.origin : undefined
    if (!name && !description && !about && !readme && !examples) continue
    const found: MarketLocaleText = {
      ...(name !== undefined ? { name, title: name } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(about !== undefined ? { about } : {}),
      ...(readme !== undefined ? { readme } : {}),
      ...(examples ? { examples } : {}),
      ...(origin ? { origin } : {}),
      ...(entry.reviewed === true ? { reviewed: true as const } : {}),
    }
    const next = { canonical: lang === tag, entry: found }
    const held = locales.get(tag)
    locales.set(tag, held ? mergeLocale(held, next) : next)
  }
  if (locales.size === 0) return {}
  return { locales: Object.fromEntries([...locales].map(([tag, { entry }]) => [tag, entry])) }
}

/** A string with something besides spaces in it; undefined for anything else. */
function filled(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function parseExamples(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const examples = value.filter(
    (item): item is string => typeof item === 'string' && item.trim() !== '',
  )
  return examples.length > 0 ? examples : undefined
}

function parseLanguage(value: unknown): { language?: string | null } {
  if (value === null) return { language: null }
  const tag = languageTag(typeof value === 'string' ? value : null)
  return tag ? { language: tag } : {}
}

function nonEmpty(value: unknown, max: number): string | null {
  const found = text(value)
  return found !== null && found.trim() !== '' && found.length <= max ? found : null
}

/** An https address the page may link to; null for anything else. */
function httpsUrl(value: unknown): string | null {
  const found = text(value)
  if (found === null || found.length > 2048) return null
  try {
    return new URL(found).protocol === 'https:' ? found : null
  } catch {
    return null
  }
}

/**
 * What a listing says of itself beyond its text: links, license, source, screenshots and
 * categories.
 */
function parseListingText(fields: Fields): Partial<MarketListing> {
  const homepage = httpsUrl(fields.homepage)
  const license = nonEmpty(fields.license, 128)
  const source = record(fields.source)
  const sourceUrl = source ? httpsUrl(source.url) : null
  const repository = source ? nonEmpty(source.repository, 200) : null
  const screenshots = Array.isArray(fields.screenshots)
    ? fields.screenshots
        .map(parseIcon)
        .filter((shot): shot is MarketIcon => shot !== null)
        .slice(0, 8)
    : []
  const categories = Array.isArray(fields.categories)
    ? [
        ...new Set(
          fields.categories
            .map((slug) => nonEmpty(slug, 64))
            .filter((slug): slug is string => slug !== null),
        ),
      ].slice(0, 2)
    : []
  return {
    ...(homepage !== null ? { homepage } : {}),
    ...(license !== null ? { license } : {}),
    ...(sourceUrl !== null || repository !== null
      ? {
          source: {
            ...(sourceUrl !== null ? { url: sourceUrl } : {}),
            ...(repository !== null ? { repository } : {}),
          },
        }
      : {}),
    ...(screenshots.length > 0 ? { screenshots } : {}),
    ...(categories.length > 0 ? { categories } : {}),
  }
}

function parseRuntimeTier(value: unknown): { runtimeTier?: MarketRuntimeTier } {
  return value === 1 || value === 2 || value === 3 ? { runtimeTier: value } : {}
}

function parseCategory(value: unknown): { category?: string | null } {
  if (value === null) return { category: null }
  return typeof value === 'string' && value.trim() !== '' ? { category: value.trim() } : {}
}

function parseThemeSummary(value: unknown): { theme?: MarketThemeSummary } {
  const fields = record(value)
  if (!fields) return {}
  const modes: ThemeMode[] = []
  if (Array.isArray(fields.modes)) {
    for (const raw of fields.modes) {
      if ((raw === 'light' || raw === 'dark') && !modes.includes(raw)) modes.push(raw)
    }
  }
  const preview: Partial<Record<ThemeMode, Record<string, string>>> = {}
  const rawPreview = record(fields.preview)
  if (rawPreview) {
    for (const mode of THEME_MODES) {
      const rawColors = record(rawPreview[mode])
      if (!rawColors) continue
      const colors: Record<string, string> = {}
      for (const token of [...PREVIEW_TOKENS, ...LISTING_PREVIEW_TOKENS]) {
        const rawColor = rawColors[token]
        if (typeof rawColor !== 'string') continue
        const validColor = rawColor.length <= MAX_PREVIEW_COLOR && parseColor(rawColor) !== null
        const validGradient =
          isThemeBackgroundToken(token) &&
          rawColor.length <= MAX_PREVIEW_GRADIENT &&
          parseGradient(rawColor) !== null
        if (validColor || validGradient) colors[token] = rawColor.trim()
      }
      if (Object.keys(colors).length > 0) preview[mode] = colors
    }
  }
  const parts: MarketThemePart[] = []
  if (Array.isArray(fields.parts)) {
    for (const raw of fields.parts) {
      if (
        typeof raw === 'string' &&
        THEME_PARTS.has(raw) &&
        !parts.includes(raw as MarketThemePart)
      ) {
        parts.push(raw as MarketThemePart)
      }
    }
  }
  const contrast: Partial<Record<ThemeMode, number>> = {}
  const rawContrast = record(fields.contrast)
  if (rawContrast) {
    for (const mode of THEME_MODES) {
      if (isCount(rawContrast[mode])) contrast[mode] = rawContrast[mode]
    }
  }
  const image = fields.image === null ? null : parseIcon(fields.image)
  return {
    theme: {
      modes,
      preview,
      ...(fields.image !== undefined ? { image } : {}),
      parts,
      contrast,
      css: fields.css === true,
    },
  }
}

function parseAvatarPackAsset(value: unknown): MarketAvatarPackAsset | null {
  const fields = record(value)
  const url = text(fields?.url)
  const sha256 = text(fields?.sha256)?.toLowerCase() ?? null
  const type = fields?.type
  if (
    url === null ||
    iconPath(url) === null ||
    sha256 === null ||
    !SHA256.test(sha256) ||
    !isAvatarPackImageMime(type)
  ) {
    return null
  }
  return { url, sha256, type }
}

function parseKindSummary(kind: PublishKind, fields: Fields) {
  if (kind === 'theme') return parseThemeSummary(fields.theme)
  if (kind === 'avatar-pack') return parseAvatarPackSummary(fields.avatarPack)
  if (kind === 'card') {
    const card = readCardSummary(fields.card)
    return card ? { card } : {}
  }
  if (kind === 'bot-template') {
    return parseBotTemplateSummary(fields.botTemplate, (url) => iconPath(url) !== null)
  }
  if (kind === 'role') return parseRoleSummary(fields.role)
  return {}
}

function parseAvatarPackSummary(value: unknown): { avatarPack?: MarketAvatarPackSummary } {
  const fields = record(value)
  if (!fields || !isCount(fields.count)) return {}
  const states: AvatarPackState[] = []
  if (Array.isArray(fields.states)) {
    for (const raw of fields.states) {
      if (
        typeof raw === 'string' &&
        (AVATAR_PACK_STATES as readonly string[]).includes(raw) &&
        !states.includes(raw as AvatarPackState)
      ) {
        states.push(raw as AvatarPackState)
      }
    }
  }
  const modes: AvatarPackMode[] = []
  if (Array.isArray(fields.modes)) {
    for (const raw of fields.modes) {
      if (
        typeof raw === 'string' &&
        (AVATAR_PACK_MODES as readonly string[]).includes(raw) &&
        !modes.includes(raw as AvatarPackMode)
      ) {
        modes.push(raw as AvatarPackMode)
      }
    }
  }
  const sample: MarketAvatarPackSample[] = []
  if (Array.isArray(fields.sample)) {
    for (const raw of fields.sample.slice(0, 4)) {
      const entry = record(raw)
      const id = text(entry?.id)
      const name = text(entry?.name)
      const mode = AVATAR_PACK_MODES.find((m) => m === entry?.mode)
      if (!entry || !id || !name || !mode) continue
      const palette = BOT_AVATAR_PALETTES.find((p) => p === entry.palette) as
        BotAvatarPalette | undefined
      const rawStates = record(entry.states)
      const sampleStates: Partial<Record<AvatarPackState, MarketAvatarPackAsset>> = {}
      if (rawStates) {
        for (const st of AVATAR_PACK_STATES) {
          const parsed = parseAvatarPackAsset(rawStates[st])
          if (parsed) sampleStates[st] = parsed
        }
      }
      sample.push({
        id,
        name,
        mode,
        ...(palette ? { palette } : {}),
        states: sampleStates,
      })
    }
  }
  return {
    avatarPack: {
      count: fields.count,
      states: states.length > 0 ? states : ['idle'],
      modes,
      sample,
    },
  }
}

/** The most Featured picks the Discover page shows. */
const MAX_FEATURED = 12

function parseListing(value: unknown): MarketListing {
  const { fields, base } = listingBase(value, 'listing')
  const version = text(fields.version)
  if (version === null) throw unexpected('listing')
  return {
    ...base,
    ...parseCategory(fields.category),
    ...parseTags(fields.tags),
    ...parseLocales(fields.locales),
    ...parseLanguage(fields.language),
    ...(parseExamples(fields.examples) ? { examples: parseExamples(fields.examples) } : {}),
    ...parseRuntimeTier(fields.runtimeTier),
    ...parseListingText(fields),
    version,
    versions: Array.isArray(fields.versions)
      ? fields.versions.filter((v): v is string => typeof v === 'string')
      : [version],
    icon: parseIcon(fields.icon),
    ...parseKindSummary(base.kind, fields),
    ...parseAdds(fields.adds),
    ...(base.kind === 'agent-plugin' ? parseListedNative(fields.native) : {}),
    ...parseServer(fields.server),
    installs: isCount(fields.installs) ? fields.installs : 0,
    updatedAt: text(fields.updatedAt) ?? '',
    mine: fields.mine === true,
    shareUrl: marketplaceShareUrl(fields.shareUrl),
    ...parseMinKettuVersion(fields.minKettuVersion),
    ...readPublisherCard(fields.publisher),
    ...readTipSum(fields.tips),
    ...readIssueSum(fields.issues),
  }
}

/** What a shared address names, as the service answers anyone who asks; gone when it reads as none. */
function parseShared(value: unknown): MarketSharedListing {
  const fields = record(value)
  const id = text(fields?.id)
  const kind = text(fields?.kind)
  const name = text(fields?.name)
  const handle = text(fields?.handle)
  const version = text(fields?.version)
  if (!fields || id === null || !LISTING_ID.test(id) || kind === null) return { state: 'gone' }
  if (kindOf(kind) !== null) return { state: 'found', id }
  if (name === null || handle === null || !HANDLE.test(handle)) return { state: 'gone' }
  return {
    state: 'newer',
    name: name.slice(0, MAX_MESSAGE),
    handle,
    official: fields.official === true,
    description: (text(fields.description) ?? '').slice(0, MAX_MESSAGE),
    version: version !== null && VERSION.test(version) ? version : '',
    shareUrl: marketplaceShareUrl(fields.shareUrl),
  }
}

function parseVersionFiles(body: Fields | null): MarketVersionFiles {
  if (!Array.isArray(body?.files)) throw unexpected('versionFiles')
  const files: VersionFile[] = body.files.map((item: unknown) => {
    const fields = record(item)
    const path = text(fields?.path)
    const sha256 = text(fields?.sha256)
    if (path === null || sha256 === null || !isCount(fields?.size)) {
      throw unexpected('versionFiles')
    }
    return { path, size: fields.size, sha256 }
  })
  return { files, ...parseServer(body.server) }
}

function parseProblems(value: unknown): MarketProblem[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, MAX_PROBLEMS).flatMap((item: unknown) => {
    const fields = record(item)
    const message = text(fields?.message)
    if (message === null) return []
    const path = text(fields?.path)
    return [{ ...(path !== null ? { path } : {}), message: message.slice(0, MAX_MESSAGE) }]
  })
}

/** What the call sent that an error names, which the service's answer does not repeat. */
interface Sent {
  version?: string
}

/** The most problems of a failed check the sentence lists; `problems` holds them all. */
const MAX_LISTED_PROBLEMS = 5

/** A size in the interface language, such as 8.4 MB. */
function sizeText(bytes: number): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return new Intl.NumberFormat(locale(), {
    style: 'unit',
    unit: units[unit],
    unitDisplay: 'short',
    maximumFractionDigits: 1,
  }).format(value)
}

/** What a failed check found, one problem a line, as the service wrote each. */
function problemLines(problems: readonly MarketProblem[]): string {
  const lines = problems
    .slice(0, MAX_LISTED_PROBLEMS)
    .map((problem) => `- ${problem.path ? `${problem.path}: ` : ''}${problem.message}`)
  if (problems.length > MAX_LISTED_PROBLEMS) {
    lines.push(t('market.failure.moreProblems', { count: problems.length - MAX_LISTED_PROBLEMS }))
  }
  return lines.join('\n')
}

/** The sentence for an error code the service gives, in the user's language; null for any other. */
function failureText(
  code: string,
  status: number,
  found: { problems?: MarketProblem[]; bytes?: number; limit?: number },
  sent: Sent,
): string | null {
  switch (code) {
    case 'not_found':
      return t('market.failure.notFound')
    case 'taken_down':
      // Taken down for good is answered 410; a publish to one is refused 403.
      return t(status === 403 ? 'market.failure.takenDownNoVersions' : 'market.failure.takenDown')
    case 'check_failed':
      return found.problems?.length
        ? t('market.failure.checkFailedWith', { problems: problemLines(found.problems) })
        : t('market.failure.checkFailed')
    case 'too_large':
      return t('market.failure.tooLarge')
    case 'storage_full':
      return found.bytes !== undefined && found.limit !== undefined
        ? t('market.failure.storageFullUsed', {
            used: sizeText(found.bytes),
            limit: sizeText(found.limit),
          })
        : t('market.failure.storageFull')
    case 'version_exists':
      return sent.version
        ? t('market.failure.versionExists', { version: sent.version })
        : t('market.failure.versionExistsAny')
    case 'withdrawn':
      return t('market.failure.withdrawn')
    case 'handle_taken':
      return t('market.failure.handleTaken')
    case 'no_publisher':
      return t('market.failure.noPublisher')
    case 'too_many_listings':
      return t('market.failure.tooManyListings')
    case 'conflict':
      return t('market.failure.conflict')
    case 'script_not_allowed':
      return t('market.failure.scriptNotAllowed')
    case 'kind_closed':
      return t('market.failure.kindClosed')
    case 'github_unavailable':
      return t('market.failure.githubUnavailable')
    case 'github_app_not_installed':
      return t('market.failure.githubApp')
    case 'github_not_linked':
      return t('market.failure.githubNotLinked')
    case 'github_permission':
      return t('market.failure.githubPermission')
    case 'github_revoked':
      return t('market.failure.githubRevoked')
    case 'github_ref':
      return t('market.failure.githubRef')
    case 'source_taken':
      return t('market.failure.sourceTaken')
    case 'source_changed':
      return t('market.failure.sourceChanged')
    case 'slug_taken':
      return t('market.failure.slugTaken')
    case 'already_yours':
      return t('market.failure.alreadyYours')
    default:
      return null
  }
}

/**
 * The service's error body, `{ error: <code>, message, ... }`, as a failure. Its `message` is
 * English, so a code Kettu knows gets a sentence of its own, and the service's words stay for a
 * code it does not.
 */
function failureOf(status: number, body: Fields | null, sent: Sent = {}): MarketFailure {
  const code = text(body?.error) ?? (status === 404 ? 'not_found' : 'failed')
  const problems = parseProblems(body?.problems)
  const bytes = isCount(body?.bytes) ? body.bytes : undefined
  const limit = isCount(body?.limit) ? body.limit : undefined
  const message =
    failureText(code, status, { problems, bytes, limit }, sent) ??
    text(body?.message)?.slice(0, MAX_MESSAGE) ??
    t('market.answeredStatus', { status })
  return {
    code,
    status,
    message,
    ...(problems ? { problems } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...parseGithubFailure(body),
  }
}

/** Where the App is installed: GitHub's own pages alone, since the interface opens it. */
const INSTALL_URL = /^https:\/\/github\.com\/apps\/[A-Za-z0-9-]+\/installations\/[\w/?=&-]{1,200}$/

/** What a refused publish from GitHub says of the way on. */
function parseGithubFailure(body: Fields | null): Partial<MarketFailure> {
  const installUrl = text(body?.installUrl)
  const role = text(body?.role)
  const own = text(body?.listing)
  const other = record(body?.claim)
  const [listing, handle, slug] = [text(other?.listing), text(other?.handle), text(other?.slug)]
  return {
    ...(installUrl !== null && INSTALL_URL.test(installUrl) ? { installUrl } : {}),
    ...(role !== null && /^[a-z]{1,20}$/.test(role) ? { role } : {}),
    ...(own !== null && LISTING_ID.test(own) ? { listing: own } : {}),
    ...(listing !== null &&
    LISTING_ID.test(listing) &&
    handle !== null &&
    HANDLE.test(handle) &&
    slug !== null &&
    HANDLE.test(slug)
      ? { claim: { listing, handle, slug } }
      : {}),
  }
}

function segment(value: string, what: string): string {
  if (value === '' || value === '.' || value === '..' || value.includes('/')) {
    throw new MarketApiError({ code: 'invalid', status: null, message: `Not a ${what}.` })
  }
  return encodeURIComponent(value)
}

function listing(id: string): string {
  if (!LISTING_ID.test(id)) {
    throw new MarketApiError({ code: 'invalid', status: null, message: 'Not a listing id.' })
  }
  return id
}

function version(value: string): string {
  if (!VERSION.test(value)) {
    throw new MarketApiError({ code: 'invalid', status: null, message: 'Not a version.' })
  }
  return value
}

function draft(id: string): string {
  if (!DRAFT_ID.test(id)) {
    throw new MarketApiError({ code: 'invalid', status: null, message: 'Not a draft id.' })
  }
  return id
}

/** The listing a publish answers, and the version it holds for review when it does. */
function publishedOf(status: number, body: Fields | null): PublishResult {
  const listing = parseMineListing(body?.listing)
  if (status !== 202) return listing
  const held = text(body?.held)
  if (held === null || !VERSION.test(held)) throw unexpected('listing')
  return { ...listing, held, ...parseHoldReason(body?.holdReason) }
}

export interface MarketApiDeps {
  /** The account service's base, which serves `/api/v1/marketplace`. */
  base: string
  /** Access token, or null for anonymous read-only directory and listing requests. */
  token: string | null
  fetch: Fetch
}

export interface PublishFile {
  path: string
  bytes: Uint8Array
}

export class MarketApi {
  constructor(private readonly deps: MarketApiDeps) {}

  async publisher(): Promise<MarketPublisher | null> {
    const body = await this.json('/publisher', { method: 'GET' })
    return body?.publisher == null ? null : parsePublisher(body.publisher)
  }

  async setPublisher(handle: string): Promise<MarketPublisher> {
    const body = await this.json('/publisher', { method: 'PUT', json: { handle } })
    return parsePublisher(body?.publisher)
  }

  /**
   * A new listing, or a new version of one: one part per file, named by its path. A 202 answers
   * that the version is stored and held for review, which `held` names.
   */
  async publish(manifest: PublishManifest, files: readonly PublishFile[]): Promise<PublishResult> {
    const data = new FormData()
    data.append('manifest', JSON.stringify(manifest))
    for (const file of files) {
      data.append(file.path, new Blob([file.bytes as Uint8Array<ArrayBuffer>]), file.path)
    }
    // Pre-encode FormData into a fixed-length byte array with explicit boundary to avoid Electron HTTP/2 streaming errors.
    const encoded = new Response(data)
    const contentType = encoded.headers.get('content-type')
    const bodyBytes = new Uint8Array(await encoded.arrayBuffer())
    const { status, body } = await this.answer(
      '/versions',
      {
        method: 'POST',
        headers: contentType ? { 'content-type': contentType } : undefined,
        body: bodyBytes,
      },
      { version: manifest.version },
      PUBLISH_TIMEOUT_MS,
    )
    return publishedOf(status, body)
  }

  /** The same, of a repository folder the service reads by itself at the commit `source` names. */
  async publishGithub(manifest: PublishManifest, source: GithubSource): Promise<PublishResult> {
    const { status, body } = await this.answer(
      '/versions/github',
      { method: 'POST', json: { manifest, source } },
      { version: manifest.version },
      PUBLISH_TIMEOUT_MS,
    )
    return publishedOf(status, body)
  }

  /**
   * Whether the account may publish `repository`. The service has no call that only says so, so
   * this sends a version with no number, which it refuses after every check of the repository.
   */
  async githubAccess(repository: string): Promise<GithubAccess> {
    try {
      const source: GithubSource = { repository, ref: 'HEAD' }
      await this.answer('/versions/github', { method: 'POST', json: { manifest: {}, source } })
    } catch (error) {
      if (!(error instanceof MarketApiError) || error instanceof MarketUnauthorized) throw error
      const { code, status, installUrl } = error.failure
      if (status === 503 || status === 404) return { state: 'unsupported' }
      if (code === 'check_failed') return { state: 'ok' }
      if (code === 'github_app_not_installed') {
        return { state: 'install', ...(installUrl ? { installUrl } : {}) }
      }
      if (code === 'github_not_linked') return { state: 'connect' }
      if (code === 'github_permission') return { state: 'only-you' }
    }
    return { state: 'unknown' }
  }

  /** Takes over a listing of a repository the account manages, with its versions and installs. */
  async claim(id: string): Promise<MineListing> {
    const body = await this.json(`/listings/${listing(id)}/claim`, { method: 'POST' })
    return parseMineListing(body?.listing)
  }

  /** Makes a draft of the branch a listing follows as it is now; answers every one waiting. */
  async createDraft(id: string): Promise<SourceDraft[]> {
    const body = await this.json(`/listings/${listing(id)}/drafts`, { method: 'POST' })
    return parseDrafts(body?.drafts)
  }

  async publishDraft(id: string, of: string, manifest: PublishManifest): Promise<PublishResult> {
    const { status, body } = await this.answer(
      `/listings/${listing(id)}/drafts/${draft(of)}/publish`,
      { method: 'POST', json: { manifest } },
      { version: manifest.version },
      PUBLISH_TIMEOUT_MS,
    )
    return publishedOf(status, body)
  }

  async dismissDraft(id: string, of: string): Promise<SourceDraft[]> {
    const path = `/listings/${listing(id)}/drafts/${draft(of)}`
    return parseDrafts((await this.json(path, { method: 'DELETE' }))?.drafts)
  }

  /** Has a field its publisher changed follow the repository again, from its current version on. */
  async unpin(id: string, path: string): Promise<MineListing> {
    if (!PIN_PATH.test(path)) {
      throw new MarketApiError({ code: 'invalid', status: null, message: 'Not a field.' })
    }
    const at = `/listings/${listing(id)}/pins/${encodeURIComponent(path)}`
    return parseMineListing((await this.json(at, { method: 'DELETE' }))?.listing)
  }

  async update(id: string, change: ListingChange): Promise<MineListing> {
    const body = await this.json(`/listings/${listing(id)}`, { method: 'PATCH', json: change })
    return parseMineListing(body?.listing)
  }

  /** Adds a screenshot to a listing, after the ones it has. */
  async uploadScreenshot(id: string, type: string, bytes: Uint8Array): Promise<MineListing> {
    const data = new FormData()
    const name = `screenshot.${type === 'image/jpeg' ? 'jpg' : type.slice('image/'.length)}`
    data.append('file', new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), name)
    // Encoded up front with a fixed length, as a version's files are.
    const encoded = new Response(data)
    const contentType = encoded.headers.get('content-type')
    const { body } = await this.answer(`/listings/${listing(id)}/screenshots`, {
      method: 'POST',
      headers: contentType ? { 'content-type': contentType } : undefined,
      body: new Uint8Array(await encoded.arrayBuffer()),
    })
    return parseMineListing(body?.listing)
  }

  /** Writes one language's text of a listing, which takes effect at once with no new version. */
  async writeText(id: string, locale: string, text: ListingTextWrite): Promise<MineListing> {
    if (!LOCALE_CODE.test(locale)) {
      throw new MarketApiError({ code: 'invalid', status: null, message: 'Not a language code.' })
    }
    const body = await this.json(`/listings/${listing(id)}/text/${encodeURIComponent(locale)}`, {
      method: 'PUT',
      json: text,
    })
    return parseMineListing(body?.listing)
  }

  async withdraw(id: string, at: string): Promise<MineListing> {
    const body = await this.json(`/listings/${listing(id)}/versions/${version(at)}/withdraw`, {
      method: 'POST',
    })
    return parseMineListing(body?.listing)
  }

  async remove(id: string): Promise<void> {
    await this.json(`/listings/${listing(id)}`, { method: 'DELETE' })
  }

  async mine(): Promise<MarketMine> {
    const body = await this.json('/mine', { method: 'GET' })
    const storage = record(body?.storage)
    if (!Array.isArray(body?.listings) || !storage) throw unexpected('mine')
    const listingText = record(body.features)?.listingText
    return {
      publisher: body.publisher == null ? null : parsePublisher(body.publisher),
      listings: body.listings.map(parseMineListing),
      storage: {
        bytes: isCount(storage.bytes) ? storage.bytes : 0,
        limit: isCount(storage.limit) ? storage.limit : 0,
      },
      ...(typeof listingText === 'boolean' ? { savesListingText: listingText } : {}),
    }
  }

  async directory(query: {
    q?: string
    kind?: PublishableKind
    category?: string
    publisher?: string
    sort?: MarketDirectorySort
    runtimeTier?: MarketRuntimeTier
    cursor?: string
  }): Promise<MarketDirectory> {
    const params = new URLSearchParams()
    if (query.q) params.set('q', query.q)
    if (query.kind) params.set('kind', query.kind)
    if (query.category) params.set('category', query.category)
    if (query.publisher) params.set('publisher', query.publisher)
    if (query.sort) params.set('sort', query.sort)
    if (query.runtimeTier !== undefined) params.set('runtimeTier', String(query.runtimeTier))
    if (query.cursor) params.set('cursor', query.cursor)
    const search = params.toString()
    const body = await this.json(`/directory${search ? `?${search}` : ''}`, { method: 'GET' })
    if (!Array.isArray(body?.items)) throw unexpected('directory')
    const total = isCount(body.total) ? body.total : undefined
    const authors = readAuthors(body.authors)
    return {
      items: body.items.map(parseListing),
      next: text(body.next),
      ...(total !== undefined ? { total } : {}),
      ...(authors.length > 0 ? { authors } : {}),
    }
  }

  /** Publishers, feedback, counts and tips. */
  people(call: MarketPeopleCall): Promise<unknown> {
    return askPeople(
      {
        json: (path, init) => this.json(path, init),
        bytes: async (path, accept, maxBytes) => {
          const response = await this.send(path, { method: 'GET', headers: { accept } })
          if (!response.ok) await this.refused(response)
          const bytes = await readBody(response, maxBytes)
          if (bytes === null) throw unexpected('request')
          const type = response.headers.get('content-type')?.split(';')[0]?.trim() ?? ''
          return { bytes, type }
        },
        listing: (item) => {
          try {
            return parseListing(item)
          } catch {
            return null
          }
        },
        unexpected: () => unexpected('request'),
      },
      call,
    )
  }

  async listing(id: string): Promise<MarketListing> {
    const body = await this.json(`/listings/${listing(id)}`, { method: 'GET' })
    return parseListing(body?.listing)
  }

  /**
   * What a person at Kettu picked for Featured, in order. Empty when nobody did, and from a
   * service without the list; a pick that does not read as a listing is left out.
   */
  async featured(): Promise<MarketListing[]> {
    let body: Fields | null
    try {
      body = await this.json('/featured', { method: 'GET' })
    } catch (error) {
      if (error instanceof MarketApiError && error.failure.status === 404) return []
      throw error
    }
    if (!Array.isArray(body?.items)) return []
    return body.items
      .flatMap((item: unknown) => {
        const fields = record(item)
        if (fields?.type !== 'listing') return []
        try {
          return [parseListing(fields.listing)]
        } catch {
          return []
        }
      })
      .slice(0, MAX_FEATURED)
  }

  /** Batch-fetches listing standings and latest versions to avoid N+1 requests. */
  async standings(ids: readonly string[]): Promise<Record<string, MarketStandingRecord>> {
    const validIds = ids.map((id) => listing(id))
    if (validIds.length === 0) return {}
    const body = await this.json('/listings/standings', {
      method: 'POST',
      json: { ids: validIds },
    })
    const rawMap = record(body?.standings) ?? body
    if (!rawMap) throw unexpected('listing')
    const out: Record<string, MarketStandingRecord> = {}
    for (const [id, raw] of Object.entries(rawMap)) {
      if (!LISTING_ID.test(id)) continue
      const item = record(raw)
      const state = text(item?.state)
      if (state === 'taken-down' || state === 'gone') {
        out[id] = { state }
        continue
      }
      if (state === 'listed' || state === 'unlisted') {
        const current = text(item?.current) ?? text(item?.version)
        if (!current) continue
        const versions = Array.isArray(item?.versions)
          ? item.versions.filter((v): v is string => typeof v === 'string')
          : [current]
        out[id] = { state, current, versions }
      }
    }
    return out
  }

  async version(id: string, at: string): Promise<MarketVersionFiles> {
    return parseVersionFiles(
      await this.json(`/listings/${listing(id)}/versions/${version(at)}`, { method: 'GET' }),
    )
  }

  /**
   * A file's bytes, with the SHA-256 the service says it has; the caller checks it.
   * Streams up to `maxBytes` (clamped to `MAX_MARKET_FILE_BYTES`) and cancels oversize responses.
   */
  async file(
    id: string,
    at: string,
    path: string,
    maxBytes: number = MAX_MARKET_FILE_BYTES,
  ): Promise<{ bytes: Uint8Array; sha256: string | null }> {
    const parts = path.split('/').map((part) => segment(part, 'file path'))
    const limit =
      typeof maxBytes === 'number' && Number.isFinite(maxBytes)
        ? Math.max(0, Math.min(Math.trunc(maxBytes), MAX_MARKET_FILE_BYTES))
        : MAX_MARKET_FILE_BYTES
    const response = await this.send(
      `/listings/${listing(id)}/versions/${version(at)}/files/${parts.join('/')}`,
      { method: 'GET' },
    )
    if (!response.ok) await this.refused(response)
    const bytes = await readBody(response, limit)
    if (bytes === null) {
      throw new MarketApiError({
        code: 'too_large',
        status: null,
        message: 'The file is too large.',
      })
    }
    return { bytes: new Uint8Array(bytes), sha256: response.headers.get('x-content-sha256') }
  }

  /**
   * A version's icon or theme preview image at the path the listing named, with the SHA-256 the
   * service says it has; the caller checks it. No more than `maxBytes` is read.
   */
  async icon(
    url: string,
    maxBytes: number = MARKET_ICON_LIMITS.bytes,
    accept: string = MARKET_ICON_TYPES.join(', '),
  ): Promise<{ bytes: Uint8Array; sha256: string | null }> {
    const path = iconPath(url)
    if (path === null) {
      throw new MarketApiError({ code: 'invalid', status: null, message: 'Not an icon address.' })
    }
    const response = await this.send(path, { method: 'GET', headers: { accept } }, ICON_TIMEOUT_MS)
    if (!response.ok) await this.refused(response)
    const bytes = await readBody(response, maxBytes)
    if (bytes === null) {
      throw new MarketApiError({
        code: 'too_large',
        status: null,
        message: 'The icon is too large.',
      })
    }
    return { bytes, sha256: response.headers.get('x-content-sha256') }
  }

  async countInstall(id: string, at: string, reason: 'install' | 'update'): Promise<void> {
    await this.json(`/listings/${listing(id)}/installs`, {
      method: 'POST',
      json: { version: version(at), reason },
    })
  }

  /** A service older than the reasons and the activity reads only the message. */
  async report(
    id: string,
    report: { message: string; category?: PluginReportCategory; activity?: PluginReportEntry[] },
  ): Promise<void> {
    await this.json(`/listings/${listing(id)}/reports`, { method: 'POST', json: report })
  }

  /** A report of a plugin that no listing names. */
  async reportPlugin(report: PluginReportBody): Promise<void> {
    try {
      await this.json('/plugin-reports', { method: 'POST', json: report })
    } catch (error) {
      const status = error instanceof MarketApiError ? error.failure.status : null
      if (status !== 404 && status !== 405) throw error
      throw new MarketApiError({
        code: 'not_found',
        status,
        message: t('market.failure.noPluginReports'),
      })
    }
  }

  /** The recalls of malicious plugins, unless they are still the ones `etag` names. */
  /**
   * The listing a shared address names. A service without shared addresses refuses the path one way
   * or another, which reads as nothing being there; only being busy or down is a failure.
   */
  async shared(address: string): Promise<MarketSharedListing> {
    const valid = marketplaceAddress(address)
    if (valid === null) return { state: 'gone' }
    const response = await this.send(`/share/${valid}`, {
      method: 'GET',
      credentials: 'omit',
      headers: { accept: 'application/json' },
    })
    if (response.status === 410) return { state: 'taken-down' }
    if (response.status === 429 || response.status >= 500) return this.refused(response)
    if (!response.ok) return { state: 'gone' }
    const body: unknown = await response.json().catch(() => null)
    return parseShared(record(body)?.listing)
  }

  async recalls(etag: string | null): Promise<MarketRecalls> {
    const response = await this.send(
      '/plugin-recalls',
      {
        method: 'GET',
        credentials: 'omit',
        headers: { accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) },
      },
      RECALLS_TIMEOUT_MS,
    )
    if (response.status === 304) return { changed: false }
    if (!response.ok) await this.refused(response)
    const bytes = await readBody(response, RECALLS_MAX_BYTES)
    if (bytes === null) {
      throw new MarketApiError({
        code: 'too_large',
        status: null,
        message: 'The list of recalls is too large.',
      })
    }
    try {
      const list: unknown = JSON.parse(new TextDecoder().decode(bytes))
      return { changed: true, list, etag: response.headers.get('etag')?.slice(0, 256) ?? null }
    } catch {
      throw unexpected('request')
    }
  }

  private async send(path: string, init: RequestInit, timeout = TIMEOUT_MS): Promise<Response> {
    const headers: Record<string, string> = {
      ...Object.fromEntries(new Headers(init.headers)),
      ...(this.deps.token ? { authorization: `Bearer ${this.deps.token}` } : {}),
    }
    try {
      return await this.deps.fetch(`${this.deps.base}${API}${path}`, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      throw new MarketApiError({
        code: 'network',
        status: null,
        message: t('market.unreachable', { reason: (error as Error).message }),
      })
    }
  }

  /** Throws the failure an error answer says. */
  private async refused(response: Response, sent: Sent = {}): Promise<never> {
    const raw = await response.text().catch(() => '')
    let body: Fields | null
    try {
      body = raw ? record(JSON.parse(raw)) : null
    } catch {
      body = null
    }
    const failure = failureOf(response.status, body, sent)
    if (response.status === 401 || failure.code === 'unauthorized') {
      throw new MarketUnauthorized(failure.message)
    }
    throw new MarketApiError(failure)
  }

  /** The answer's JSON, null for an empty one. */
  private async json(
    path: string,
    init: RequestInit & { json?: unknown },
    sent: Sent = {},
  ): Promise<Fields | null> {
    return (await this.answer(path, init, sent)).body
  }

  /** The status of a successful answer with its JSON, null for an empty one. */
  private async answer(
    path: string,
    { json, ...init }: RequestInit & { json?: unknown },
    sent: Sent = {},
    timeout = TIMEOUT_MS,
  ): Promise<{ status: number; body: Fields | null }> {
    const headers: Record<string, string> = {
      ...Object.fromEntries(new Headers(init.headers)),
      accept: 'application/json',
    }
    if (json !== undefined) headers['content-type'] = 'application/json'
    const content = json !== undefined ? { body: JSON.stringify(json) } : {}
    const response = await this.send(path, { ...init, headers, ...content }, timeout)
    if (!response.ok) return this.refused(response, sent)
    const raw = await response.text().catch(() => '')
    if (!raw) return { status: response.status, body: null }
    try {
      const body = record(JSON.parse(raw))
      if (!body) throw new Error('not an object')
      return { status: response.status, body }
    } catch {
      throw unexpected('request')
    }
  }
}

/** Runs `call` with a fresh access token, refreshed once when the service refuses it. */
export type WithToken = <T>(call: (token: string) => Promise<T>) => Promise<T>

export interface MarketCallsDeps {
  base: string
  fetch: Fetch
  /** Dedicated anonymous fetch used for public read-only catalog calls when signed out or in Local mode. */
  anonymousFetch?: Fetch
  /** Throws when the account is signed out or Kettu's services are off. */
  withToken: WithToken
  /** Whether an error `withToken` threw means there is no sign-in to use. */
  signedOut: (error: unknown) => boolean
  /** Whether anonymous read-only directory requests are allowed while signed out. */
  allowAnonymous?: () => boolean
}

const RECALLS_TIMEOUT_MS = 15_000
const RECALLS_MAX_BYTES = 8 * 1024 * 1024

const PUBLIC_MARKET_CALLS = new Set<MarketCall['kind']>([
  'directory',
  'listing',
  'standings',
  'version',
  'file',
  'icon',
])

const SORTS: readonly MarketDirectorySort[] = ['popular', 'recent', 'official', 'tips']

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

/** A repository or a release of one, always at a full commit, so what was checked is published. */
function isGithubSource(value: unknown): boolean {
  const source = record(value)
  const optional = (item: unknown, max: number) => item === undefined || isText(item, max)
  return (
    source !== null &&
    isText(source.repository, 512) &&
    /^(?:https:\/\/github\.com\/)?[\w.-]{1,100}\/[\w.-]{1,100}(?:\/releases\/tag\/\S+)?$/.test(
      source.repository,
    ) &&
    typeof source.ref === 'string' &&
    COMMIT.test(source.ref) &&
    optional(source.folder, 512) &&
    optional(source.branch, 255) &&
    (source.follow === undefined || source.follow === 'release' || source.follow === 'branch')
  )
}

function isPluginReport(value: unknown): boolean {
  const report = record(value)
  return (
    report !== null &&
    (report.source === 'github' || report.source === 'local') &&
    (report.repository === undefined ||
      (typeof report.repository === 'string' &&
        repositoryAddress(report.repository) === report.repository)) &&
    typeof report.fingerprint === 'string' &&
    FINGERPRINT.test(report.fingerprint) &&
    isText(report.name, 200) &&
    (report.version === null || isText(report.version, 200)) &&
    isPluginReportCategory(report.category) &&
    isText(report.reason, 4000) &&
    (report.activity === undefined || reportEntriesOf(report.activity) !== null)
  )
}

/**
 * A call as the agent host sent it, with each argument of the type its kind takes; null for any
 * other. Ids, versions and paths are checked again where they go into a URL.
 */
export function marketCallOf(value: unknown): MarketCall | null {
  const call = record(value)
  if (!call) return null
  const id = (): boolean => isText(call.id, 64)
  const at = (): boolean => isText(call.version, 64)
  switch (call.kind) {
    case 'publisher':
    case 'mine':
      return call as MarketCall
    case 'set-publisher':
      return isText(call.handle, 64) ? (call as MarketCall) : null
    case 'publish':
      return record(call.manifest) &&
        Array.isArray(call.files) &&
        call.files.every(
          (file) => isText(record(file)?.path, 1024) && typeof record(file)?.data === 'string',
        )
        ? (call as MarketCall)
        : null
    case 'publish-github':
      return record(call.manifest) && isGithubSource(call.source) ? (call as MarketCall) : null
    case 'github-access':
      return typeof call.repository === 'string' && GITHUB_REPOSITORY.test(call.repository)
        ? (call as MarketCall)
        : null
    case 'claim':
    case 'create-draft':
      return id() ? (call as MarketCall) : null
    case 'publish-draft':
      return id() && isText(call.draft, 64) && record(call.manifest) ? (call as MarketCall) : null
    case 'dismiss-draft':
      return id() && isText(call.draft, 64) ? (call as MarketCall) : null
    case 'unpin':
      return id() && isText(call.path, 64) ? (call as MarketCall) : null
    case 'update':
      return id() && record(call.change) ? (call as MarketCall) : null
    case 'text':
      return id() && isText(call.locale, 35) && record(call.text) ? (call as MarketCall) : null
    case 'screenshot':
      return id() &&
        MARKET_ICON_TYPES.includes(call.type as MarketIconType) &&
        typeof call.data === 'string' &&
        call.data.length <= Math.ceil((LISTING_SCREENSHOTS.bytes * 4) / 3) + 4
        ? (call as MarketCall)
        : null
    case 'withdraw':
    case 'version':
      return id() && at() ? (call as MarketCall) : null
    case 'delete':
    case 'listing':
      return id() ? (call as MarketCall) : null
    case 'shared':
      return marketplaceAddress(call.address) !== null ? (call as MarketCall) : null
    case 'featured':
      return call as MarketCall
    case 'standings':
      return Array.isArray(call.ids) &&
        call.ids.length <= 100 &&
        call.ids.every((item) => isText(item, 64))
        ? (call as MarketCall)
        : null
    case 'directory':
      return (call.q === undefined || typeof call.q === 'string') &&
        (call.cursor === undefined ||
          (typeof call.cursor === 'string' && DIRECTORY_CURSOR.test(call.cursor))) &&
        (call.listingKind === undefined || kindOf(call.listingKind) !== null) &&
        (call.category === undefined || isText(call.category, 64)) &&
        (call.publisher === undefined || isText(call.publisher, 64)) &&
        (call.sort === undefined || SORTS.includes(call.sort as MarketDirectorySort)) &&
        (call.runtimeTier === undefined ||
          call.runtimeTier === 1 ||
          call.runtimeTier === 2 ||
          call.runtimeTier === 3)
        ? (call as MarketCall)
        : null
    case 'file':
      return id() &&
        at() &&
        isText(call.path, 1024) &&
        (call.maxBytes === undefined ||
          (typeof call.maxBytes === 'number' &&
            Number.isInteger(call.maxBytes) &&
            call.maxBytes >= 0 &&
            call.maxBytes <= MAX_MARKET_FILE_BYTES))
        ? (call as MarketCall)
        : null
    case 'icon':
      return isText(call.url, 1024) &&
        (call.preview === undefined || typeof call.preview === 'boolean') &&
        (call.avatar === undefined || typeof call.avatar === 'boolean')
        ? (call as MarketCall)
        : null
    case 'install':
      return id() && at() && (call.reason === 'install' || call.reason === 'update')
        ? (call as MarketCall)
        : null
    case 'report':
      return id() &&
        isText(call.message, 4000) &&
        (call.category === undefined || isPluginReportCategory(call.category)) &&
        (call.activity === undefined || reportEntriesOf(call.activity) !== null)
        ? (call as MarketCall)
        : null
    case 'plugin-report':
      return isPluginReport(call.report) ? (call as MarketCall) : null
    case 'recalls':
      return call.etag === null || isText(call.etag, 256) ? (call as MarketCall) : null
    case 'people':
      return marketPeopleCallOf(call.call) ? (call as MarketCall) : null
    default:
      return null
  }
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function bytesOf(data: string): Uint8Array {
  if (!BASE64.test(data))
    throw new MarketApiError({ code: 'invalid', status: null, message: 'A file is not base64.' })
  return new Uint8Array(Buffer.from(data, 'base64'))
}

/** Makes one call the agent host asked for; every failure comes back as an answer. */
export async function runMarketCall(
  call: MarketCall,
  deps: MarketCallsDeps,
): Promise<MarketCallAnswer> {
  if (call.kind === 'recalls') return readPublic((api) => api.recalls(call.etag), deps)
  if (call.kind === 'shared') return readPublic((api) => api.shared(call.address), deps)
  try {
    const result = await deps.withToken((token) =>
      perform(new MarketApi({ base: deps.base, token, fetch: deps.fetch }), call),
    )
    return { result }
  } catch (error) {
    if (error instanceof MarketApiError) return { error: error.failure }
    if (deps.signedOut(error)) {
      // Fall back to anonymous access for public read-only endpoints when signed out.
      if (isPublicCall(call) && (deps.allowAnonymous?.() ?? true)) {
        try {
          const result = await perform(
            new MarketApi({
              base: deps.base,
              token: null,
              fetch: deps.anonymousFetch ?? deps.fetch,
            }),
            call,
          )
          return { result }
        } catch (anonError) {
          if (anonError instanceof MarketUnauthorized) {
            return {
              error: {
                code: 'signed_out',
                status: 401,
                message: t('market.signedOut'),
              },
            }
          }
          if (anonError instanceof MarketApiError) return { error: anonError.failure }
          return {
            error: { code: 'failed', status: null, message: (anonError as Error).message },
          }
        }
      }
      return {
        error: {
          code: 'signed_out',
          status: null,
          message: t('market.signedOut'),
        },
      }
    }
    return { error: { code: 'failed', status: null, message: (error as Error).message } }
  }
}

const isPublicCall = (call: MarketCall): boolean =>
  call.kind === 'people'
    ? PUBLIC_PEOPLE_CALLS.has(call.call.do)
    : PUBLIC_MARKET_CALLS.has(call.kind)

/** What is the same for everyone is asked for without the account, always. */
async function readPublic(
  read: (api: MarketApi) => Promise<unknown>,
  deps: MarketCallsDeps,
): Promise<MarketCallAnswer> {
  try {
    if (!(deps.allowAnonymous?.() ?? true)) throw new Error('The Marketplace catalog is off')
    const fetch = deps.anonymousFetch ?? deps.fetch
    return { result: await read(new MarketApi({ base: deps.base, token: null, fetch })) }
  } catch (error) {
    if (error instanceof MarketApiError) return { error: error.failure }
    return { error: { code: 'failed', status: null, message: (error as Error).message } }
  }
}

async function perform(api: MarketApi, call: MarketCall): Promise<unknown> {
  switch (call.kind) {
    case 'publisher':
      return api.publisher()
    case 'set-publisher':
      return api.setPublisher(call.handle)
    case 'mine':
      return api.mine()
    case 'publish':
      return api.publish(
        call.manifest,
        call.files.map((file) => ({ path: file.path, bytes: bytesOf(file.data) })),
      )
    case 'publish-github':
      return api.publishGithub(call.manifest, call.source)
    case 'github-access':
      return api.githubAccess(call.repository)
    case 'claim':
      return api.claim(call.id)
    case 'create-draft':
      return api.createDraft(call.id)
    case 'publish-draft':
      return api.publishDraft(call.id, call.draft, call.manifest)
    case 'dismiss-draft':
      return api.dismissDraft(call.id, call.draft)
    case 'unpin':
      return api.unpin(call.id, call.path)
    case 'update':
      return api.update(call.id, call.change)
    case 'text':
      return api.writeText(call.id, call.locale, call.text)
    case 'screenshot':
      return api.uploadScreenshot(call.id, call.type, bytesOf(call.data))
    case 'withdraw':
      return api.withdraw(call.id, call.version)
    case 'delete':
      await api.remove(call.id)
      return null
    case 'directory':
      return api.directory({
        ...(call.q ? { q: call.q } : {}),
        ...(call.listingKind ? { kind: call.listingKind } : {}),
        ...(call.category ? { category: call.category } : {}),
        ...(call.publisher ? { publisher: call.publisher } : {}),
        ...(call.sort ? { sort: call.sort } : {}),
        ...(call.runtimeTier !== undefined ? { runtimeTier: call.runtimeTier } : {}),
        ...(call.cursor ? { cursor: call.cursor } : {}),
      })
    case 'listing':
      return api.listing(call.id)
    case 'featured':
      return api.featured()
    case 'standings':
      return api.standings(call.ids)
    case 'version':
      return api.version(call.id, call.version)
    case 'file': {
      const { bytes, sha256 } = await api.file(call.id, call.version, call.path, call.maxBytes)
      return { data: Buffer.from(bytes).toString('base64'), sha256 }
    }
    case 'icon': {
      const { bytes, sha256 } = await api.icon(
        call.url,
        call.avatar
          ? AVATAR_PACK_MAX_IMAGE_BYTES
          : call.preview
            ? MARKET_PREVIEW_LIMITS.bytes
            : MARKET_ICON_LIMITS.bytes,
        call.avatar ? AVATAR_PACK_IMAGE_MIMES.join(', ') : MARKET_ICON_TYPES.join(', '),
      )
      return { data: Buffer.from(bytes).toString('base64'), sha256 }
    }
    case 'install':
      await api.countInstall(call.id, call.version, call.reason)
      return null
    case 'report':
      await api.report(call.id, {
        message: call.message,
        ...(call.category ? { category: call.category } : {}),
        ...(call.activity ? { activity: call.activity } : {}),
      })
      return null
    case 'plugin-report':
      await api.reportPlugin(call.report)
      return null
    case 'people':
      return api.people(call.call)
    default:
      throw new MarketApiError({ code: 'invalid', status: null, message: 'Unknown call.' })
  }
}
