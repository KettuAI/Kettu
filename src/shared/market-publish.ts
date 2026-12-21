// Publishing to the Kettu Marketplace: the shapes of the account service's Marketplace API, the
// calls the agent host makes through main or the daemon, which alone hold the access token, and
// the drafts a host keeps of what was not published.

import type { MarketAvatarPackSummary } from './avatar-packs'
import { LISTING_LINE_WIDTH, listingTextWidth } from './listing-locale'

/** Listing kinds that can be published or installed in Kettu. */
export const PUBLISHABLE_KINDS = [
  'skill',
  'workflow',
  'mcp-server',
  'agent-plugin',
  'theme',
  'avatar-pack',
] as const
export type PublishableKind = (typeof PUBLISHABLE_KINDS)[number]

/**
 * Every listing kind the Marketplace API may return: `'plugin'` is a legacy harness plugin
 * (closed to new versions and not installable), kept read-only for historical records and
 * conversion; `'agent-plugin'` is a Kettu plugin in the Agent Plugins format.
 */
export type PublishKind = PublishableKind | 'plugin'

export function isPublishableKind(value: unknown): value is PublishableKind {
  return (PUBLISHABLE_KINDS as readonly unknown[]).includes(value)
}
export type PublishHarness = 'claude-code' | 'codex'
/** `unlisted`: taken out by its publisher; people who have it keep it and its updates. */
export type ListingVisibility = 'public' | 'private' | 'unlisted'
export type PublishVisibility = Exclude<ListingVisibility, 'unlisted'>

/** A version's limits, the same as the service's. */
export const PUBLISH_LIMITS = { files: 400, bytes: 10 * 1024 * 1024 } as const
/** The most characters a listing's name may have at all; it must also fit `LISTING_LINE_CHARS`. */
export const LISTING_NAME_CHARS = 80
/**
 * The widest a listing's name or one line may be when it is written or edited, as `lineLength`
 * counts: 60 Latin letters or 30 CJK characters.
 */
export const LISTING_LINE_CHARS = LISTING_LINE_WIDTH
/**
 * The longest one line the service stores, which a line written before `LISTING_LINE_CHARS`
 * existed may still reach; such a line stays as it is until its next edit.
 */
export const LISTING_DESCRIPTION_CHARS = 120
export const LISTING_ABOUT_CHARS = 4000
export const LISTING_NOTES_CHARS = 4000

/**
 * A one-line text's length as a list lays it out: by display width, a CJK character or emoji
 * counting two and any other character one, never by UTF-16 units.
 */
export function lineLength(text: string): number {
  return listingTextWidth(text)
}

/** Why a one-line text cannot be saved: nothing in it, a line break, or past the limit. */
export type LineProblem = 'empty' | 'multiline' | 'long'

/**
 * Whether a listing's one line may be saved, as it is typed. A line already listed that is longer
 * than the limit may be left as it is (`kept`); once it is edited, it has to fit.
 */
export function lineProblem(
  text: string,
  kept: string | null = null,
  max: number = LISTING_LINE_CHARS,
): LineProblem | null {
  if (text.trim() === '') return 'empty'
  if (/[\r\n]/.test(text)) return 'multiline'
  if (kept !== null && text === kept) return null
  return lineLength(text.trim()) > max ? 'long' : null
}

/**
 * The text a first publish lists the item with when the publisher changed what its files gave;
 * a part left out stays as the files gave it, and an `about` that is empty leaves it out.
 */
export interface PublishListingText {
  name?: string
  description?: string
  about?: string
}
/** How long a publish or unlisting card waits before what it asked is put off. */
export const MARKET_WAIT_MS = 10 * 60_000

/** A publisher's handle, and a listing's slug, which has the same shape. */
export const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
/** A listing's opaque id, 10 base32 characters as a share's. */
export const LISTING_ID = /^[a-z2-7]{10}$/
/** A directory page's cursor as the service gives it, base64; passed on only as it came. */
export const DIRECTORY_CURSOR = /^[A-Za-z0-9+/=_-]{1,256}$/
export const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/

export interface MarketPublisher {
  handle: string
  since: string
}

/**
 * One group of what an install adds, by a key the clients translate: `skills`, `commands`,
 * `agents`, `hooks` or `servers`; a workflow's are `steps`, `waits` and the `servers` and `skills`
 * its steps name; a plugin's are `skills`, `servers`, `commands`, `roles`, `workflows`, `themes`
 * and `templates`, each with the names of what it holds, and `script`, the permissions of a
 * script it runs, present only when it runs one.
 */
export interface PublishAdds {
  label: string
  items: string[]
}

/** The `manifest` part of a published version. */
export interface PublishManifest {
  slug: string
  name: string
  kind: PublishableKind
  harness?: PublishHarness
  description: string
  about?: string
  version: string
  notes?: string
  visibility?: PublishVisibility
  /** For an MCP server, its `server.json`. */
  server?: Record<string, unknown>
  adds?: PublishAdds[]
  /**
   * What a first publish lists the item with besides its name and one line, as its files give
   * them; a new version keeps the listing's own.
   */
  category?: string
  tags?: string[]
  /** The language `name` and `description` are written in, a BCP 47 tag. */
  language?: string
  locales?: Record<string, { name?: string; description?: string }>
  examples?: Record<string, string[]>
  homepage?: string
  license?: string
  repository?: string
  /** Screenshot paths in the version's files, in the order shown. */
  screenshots?: string[]
  /** The harness of the agent that asked to publish, and its session's title. */
  agent?: string
  session?: string
}

/** One check the service ran on a version, kept with it for its publisher. */
export interface VersionCheck {
  /** Such as `paths`, `skill`, `plugin`, `secrets`, `package` or `remote`. */
  check: string
  /** What it checked, such as `SKILL.md` or `npm name@1.0.0`. */
  target?: string
  result: 'passed' | 'skipped'
  /** Why it was skipped. */
  note?: string
}

/**
 * A version's state: `held` is stored but listed only after a review, `refused` was not approved,
 * and `unknown` is any state this app does not know, treated as not live.
 */
export type VersionStatus = 'live' | 'withdrawn' | 'held' | 'refused' | 'unknown'

/** Why a version is held for manual review. */
export type VersionHoldReason =
  'native_review' | 'script_review' | 'permission_review' | 'scan_error' | 'scan_review'

/** One rule, model or review-gate finding attached to a version for its publisher. */
export interface VersionFinding {
  source: 'rules' | 'model' | 'review'
  rule?: string
  path?: string
  line?: number
  reason: string
  excerpt?: string
}

export interface MineVersion {
  version: string
  notes: string
  status: VersionStatus
  bytes: number
  files: number
  checks: VersionCheck[]
  agent?: string
  session?: string
  /** For a Kettu plugin: whether the version runs a script, and the permissions it declares. */
  script?: boolean
  permissions?: string[]
  /** Why a `held` version waits for review. */
  holdReason?: VersionHoldReason
  /** Scan or review-gate findings shown to the publisher (matched rule and file). */
  findings?: VersionFinding[]
  /** Why a `refused` version was not approved, and when. */
  refusal?: { reason: string; at: string }
  publishedAt: string
}

/** The image types a Kettu plugin's icon may have; SVG is never one, since it can carry scripts. */
export type MarketIconType = 'image/png' | 'image/webp' | 'image/jpeg'
export const MARKET_ICON_TYPES: readonly MarketIconType[] = [
  'image/png',
  'image/webp',
  'image/jpeg',
]
/** The largest icon, and its least and greatest side in pixels; it is square. */
export const MARKET_ICON_LIMITS = { bytes: 512 * 1024, min: 256, max: 1024 } as const
/** The largest theme preview image and side length in pixels; rectangular images are allowed. */
export const MARKET_PREVIEW_LIMITS = { bytes: 5 * 1024 * 1024, max: 4096 } as const

/**
 * The icon the service stores with a Kettu plugin's version: a path on the account service, never
 * another site's address, and the SHA-256 and type its bytes must have.
 */
export interface MarketIcon {
  url: string
  sha256: string
  type: MarketIconType
}

/** A listing of the signed-in account's own. */
export interface MineListing {
  id: string
  handle: string
  slug: string
  name: string
  kind: PublishKind
  harness?: PublishHarness
  /** False for a Claude Code or Codex plugin, which takes no new versions and cannot be installed. */
  installable?: false
  description: string
  about?: string
  visibility: ListingVisibility
  /** Published by Kettu's own publisher. */
  official: boolean
  /** The version installs get. */
  current: string | null
  /** The current version's icon, or the latest held one's without a current version. */
  icon?: MarketIcon | null
  /** Summary for theme listings so private cards render their preview image and colors. */
  theme?: MarketThemeSummary
  /** Summary for Bot avatar pack listings so private cards render sample previews. */
  avatarPack?: MarketAvatarPackSummary
  versions: MineVersion[]
  /** `days`: the last 30, oldest first. */
  installs: { total: number; week: number; days: number[] }
  takenDown: { reason: string; at: string } | null
  createdAt: string
  updatedAt: string
}

/** What a publish answers: the listing, and the version held for review when it is not listed yet. */
export type PublishResult = MineListing & { held?: string; holdReason?: VersionHoldReason }

/**
 * The versions of a listing that wait for review or were not approved, which its publisher still
 * has to look at: a version not approved is left out once a later one is live or held.
 */
export function reviewVersions(listing: Pick<MineListing, 'versions'>): MineVersion[] {
  const { versions } = listing
  return versions.filter((version) => {
    if (version.status === 'held') return true
    if (version.status !== 'refused') return false
    return !versions.some(
      (other) =>
        (other.status === 'live' || other.status === 'held') &&
        compareVersions(other.version, version.version) > 0,
    )
  })
}

export interface MarketMine {
  publisher: MarketPublisher | null
  listings: MineListing[]
  storage: { bytes: number; limit: number }
}

/** Community directory sort order. */
export type MarketDirectorySort = 'popular' | 'recent' | 'official'

/** Plugin or listing runtime isolation tier (1 declarative, 2 sandbox script, 3 client native). */
export type MarketRuntimeTier = 1 | 2 | 3

/** A listing's text in one language other than its original. */
export interface MarketLocaleText {
  /** The name; older services call it `title` only. */
  name?: string
  title?: string
  description?: string
  about?: string
  /** The README in this language, on a listing's own page only. */
  readme?: string
  /** Example requests in this language. */
  examples?: string[]
  /** Who wrote it: the author (or the author confirmed it), or a machine translation. */
  origin?: 'author' | 'machine'
  /** A machine translation a person has reviewed. */
  reviewed?: true
}

/** Single record returned by the batch standings endpoint. */
export type MarketStandingRecord =
  | { state: 'listed' | 'unlisted'; current: string; versions: string[] }
  | { state: 'taken-down' | 'gone' }

export const MARKET_THEME_PARTS = [
  'colors',
  'fonts',
  'shape',
  'type',
  'density',
  'components',
  'background',
  'icons',
  'sounds',
  'code',
  'css',
] as const
export type MarketThemePart = (typeof MARKET_THEME_PARTS)[number]

export interface MarketThemeSummary {
  modes: ('light' | 'dark')[]
  /** Preview colors per mode, keyed by the existing PREVIEW_TOKENS. */
  preview: Partial<Record<'light' | 'dark', Record<string, string>>>
  image?: MarketIcon | null
  parts: MarketThemePart[]
  /** Number of failing contrast pairs per mode. */
  contrast: Partial<Record<'light' | 'dark', number>>
  css: boolean
}

/** A listing as anyone who may see it reads it. */
export interface MarketListing {
  id: string
  handle: string
  slug: string
  name: string
  kind: PublishKind
  harness?: PublishHarness
  installable?: false
  description: string
  about?: string
  /** Category identifier, if returned by the service. */
  category?: string | null
  /** Keyword tags, if returned by the service. */
  tags?: string[]
  /** Localized titles and descriptions, if returned by the service. */
  locales?: Record<string, MarketLocaleText>
  /** The BCP 47 tag of the language `name` and `description` are written in; unknown when absent. */
  language?: string | null
  /** Example requests in the original language. */
  examples?: string[]
  /** Runtime isolation tier, if returned by the service. */
  runtimeTier?: MarketRuntimeTier
  visibility: ListingVisibility
  /** Published by Kettu's own publisher. */
  official: boolean
  version: string
  versions: string[]
  /** The current version's icon; none from a service that stores none. */
  icon?: MarketIcon | null
  /** Summary for theme listings so cards render without downloading the package. */
  theme?: MarketThemeSummary
  /** Summary for Bot avatar pack listings so cards preview sample characters before install. */
  avatarPack?: MarketAvatarPackSummary
  adds?: PublishAdds[]
  server?: Record<string, unknown>
  installs: number
  updatedAt: string
  mine: boolean
  /** An https address; none from a service that stores none. */
  homepage?: string | null
  /** An SPDX identifier. */
  license?: string | null
  /** Where its source code is; absent for a private repository. */
  source?: { url?: string; repository?: string } | null
  /** Screenshots in order, fetched like icons. */
  screenshots?: MarketIcon[]
  /** Up to two category slugs, the first the same as `category`. */
  categories?: string[]
}

export interface MarketDirectory {
  items: MarketListing[]
  next: string | null
  /** Total public listings matching the active directory query; absent on older servers. */
  total?: number | null
}

export interface VersionFile {
  path: string
  size: number
  sha256: string
}

export interface MarketVersionFiles {
  files: VersionFile[]
  server?: Record<string, unknown>
}

export interface ListingChange {
  name?: string
  description?: string
  about?: string
  visibility?: ListingVisibility
}

/** The part of a version's check a problem belongs to, which the review page lists it under. */
export type MarketProblemCheck = 'manifest' | 'secrets' | 'paths' | 'limits'

/** A problem a check found, the service's or the host's, with the file it is in. */
export interface MarketProblem {
  path?: string
  /** In English, as agents read it. */
  message: string
  /** The same in the user's language when that is not English; the interface shows it first. */
  text?: string
  /** Which check found it, when the host knows; the service's problems have none. */
  check?: MarketProblemCheck
}

/**
 * Why a call failed: the service's error code, or `signed_out`, `network` or `unexpected`, with
 * what the service added to it.
 */
export interface MarketFailure {
  code: string
  status: number | null
  message: string
  problems?: MarketProblem[]
  bytes?: number
  limit?: number
}

/** A file of a version to publish, base64 since a forked host's messages are JSON. */
export interface PublishFileData {
  path: string
  data: string
}

/** A call of the Marketplace API that the agent host asks main or the daemon to make. */
export type MarketCall =
  | { kind: 'publisher' }
  | { kind: 'set-publisher'; handle: string }
  | { kind: 'mine' }
  | { kind: 'publish'; manifest: PublishManifest; files: PublishFileData[] }
  | { kind: 'update'; id: string; change: ListingChange }
  | { kind: 'withdraw'; id: string; version: string }
  | { kind: 'delete'; id: string }
  | {
      kind: 'directory'
      q?: string
      listingKind?: PublishableKind
      category?: string
      publisher?: string
      sort?: MarketDirectorySort
      runtimeTier?: MarketRuntimeTier
      cursor?: string
    }
  | { kind: 'listing'; id: string }
  | { kind: 'featured' }
  | { kind: 'standings'; ids: string[] }
  | { kind: 'version'; id: string; version: string }
  | { kind: 'file'; id: string; version: string; path: string }
  | { kind: 'icon'; url: string; preview?: boolean; avatar?: boolean }
  | { kind: 'install'; id: string; version: string; reason: 'install' | 'update' }
  | { kind: 'report'; id: string; message: string }

/** What each call answers; a file's bytes in base64. */
export interface MarketResults {
  publisher: MarketPublisher | null
  'set-publisher': MarketPublisher
  mine: MarketMine
  publish: PublishResult
  update: MineListing
  withdraw: MineListing
  delete: null
  directory: MarketDirectory
  listing: MarketListing
  /** What a person at Kettu picked for Featured, in order; empty when nobody did. */
  featured: MarketListing[]
  standings: Record<string, MarketStandingRecord>
  version: MarketVersionFiles
  file: { data: string; sha256: string | null }
  icon: { data: string; sha256: string | null }
  install: null
  report: null
}

export type MarketCallAnswer = { result: unknown } | { error: MarketFailure }

/** The host's Kettu account while it is signed in with Kettu's services on; else none. */
export interface MarketAccount {
  name: string | null
  email: string
}

/** Display identity derived from a Marketplace account; fields are null when unavailable. */
export interface MarketAccountIdentity {
  signedIn: boolean
  name: string | null
  email: string | null
  initial: string | null
  avatar: string | null
}

/** Whether two Marketplace accounts identify the same user (or both are signed out). */
export function sameMarketAccount(
  a: MarketAccount | null | undefined,
  b: MarketAccount | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const emailA = a.email.trim().toLowerCase()
  const emailB = b.email.trim().toLowerCase()
  if (!emailA || !emailB)
    return emailA === emailB && (a.name?.trim() ?? '') === (b.name?.trim() ?? '')
  return emailA === emailB
}

/** Derives a safe display identity for a Marketplace account, tolerating a missing account. */
export function marketAccountIdentity(
  account: MarketAccount | null | undefined,
): MarketAccountIdentity {
  if (!account) {
    return { signedIn: false, name: null, email: null, initial: null, avatar: null }
  }
  const email = account.email.trim()
  const name = account.name?.trim() || email || null
  return {
    signedIn: true,
    name,
    email: account.email,
    initial: name ? name.charAt(0).toUpperCase() || null : null,
    avatar: null,
  }
}

/**
 * Where a listing was last published from on this host, and the session each version came from,
 * kept on the host since the service knows neither.
 */
export interface PublishOrigin {
  path: string
  /** Session ids by version. */
  sessions: Record<string, string>
}

/** What Marketplace › Published shows of a host. */
export interface MarketPublished {
  /** Null while the host is signed out or Kettu's services are off, which hides the tab. */
  account: MarketAccount | null
  /** Null while signed out, or when the service could not be read. */
  mine: MarketMine | null
  /** Why the service could not be read. */
  error: string | null
  drafts: PublishDraft[]
  /** By listing id. */
  origins: Record<string, PublishOrigin>
  /** The icons of the account's plugins as data URLs, by listing id; absent from older hosts. */
  icons?: Record<string, string>
}

/** A `MarketPublished` snapshot guaranteed to carry a signed-in account. */
export type ReadyMarketPublished = MarketPublished & { account: MarketAccount }

/**
 * Whether `published` belongs to a signed-in account that matches the store's current `account`,
 * preventing views from rendering stale signed-out or previous-account snapshots.
 */
export function isPublishedReadyForAccount(
  account: MarketAccount | null | undefined,
  published: MarketPublished | null,
): published is ReadyMarketPublished {
  return Boolean(account && published?.account && sameMarketAccount(published.account, account))
}

/** A version the user put off, or the service refused, kept on the host to publish later. */
export interface PublishDraft {
  id: string
  /** The folder, or the MCP bundle, on the host. */
  path: string
  manifest: PublishManifest
  /** The listing it is a new version of. */
  listingId: string | null
  sessionId: string | null
  sessionTitle: string | null
  agentId: string | null
  createdAt: number
  /** Why the service refused it, after Publish; null for one put off. */
  error: string | null
  problems: MarketProblem[]
}

/** A handle or slug from a name: lowercase letters, digits and hyphens; empty when none is left. */
export function toHandle(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '')
}

/** The publisher name a first publish suggests: the account's name, else its email's local part. */
export function suggestHandle(account: MarketAccount): string {
  for (const source of [account.name ?? '', account.email.split('@')[0] ?? '']) {
    const handle = toHandle(source)
    if (HANDLE.test(handle)) return handle
  }
  return ''
}

type Parts = [number, number, number, string | null]

function versionParts(version: string): Parts | null {
  const match = VERSION.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]?.slice(1) ?? null]
}

/** Orders versions by their numbers; a pre-release comes before its release. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a)
  const y = versionParts(b)
  if (!x || !y) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number)
  }
  if (x[3] === y[3]) return 0
  if (x[3] === null) return 1
  if (y[3] === null) return -1
  return x[3].localeCompare(y[3], 'en', { numeric: true })
}

/** The patch after the highest of `versions`, which a version without one of its own takes. */
export function nextPatch(versions: readonly string[]): string {
  const highest = [...versions].sort(compareVersions).at(-1)
  const parts = highest ? versionParts(highest) : null
  if (!parts) return '1.0.0'
  // A pre-release's release is the next version up from it.
  return parts[3] !== null
    ? `${parts[0]}.${parts[1]}.${parts[2]}`
    : `${parts[0]}.${parts[1]}.${parts[2] + 1}`
}
