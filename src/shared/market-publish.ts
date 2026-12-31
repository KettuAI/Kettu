// Publishing to the Kettu Marketplace: the shapes of the account service's Marketplace API, the
// calls the agent host makes through main or the daemon, which alone hold the access token, and
// the drafts a host keeps of what was not published.

import type { MarketAvatarPackSummary } from './avatar-packs'
import type { MarketBotTemplateSummary } from './bot-templates'
import type { MarketCardSummary } from './market-cards'
import type { MarketRoleSummary } from './role-templates'
import { LISTING_LINE_WIDTH, listingTextWidth } from './listing-locale'
import type {
  MarketAuthor,
  MarketKnownIssue,
  MarketPeopleCall,
  MarketPublisherCard,
  MarketTipSum,
} from './market-people'
import type { PluginReportEntry } from './plugin-activity'
import type { ListedNative } from './plugin-native'
import type { PluginReportBody, PluginReportCategory } from './plugin-recalls'

/** Listing kinds that can be published or installed in Kettu. */
export const PUBLISHABLE_KINDS = [
  'skill',
  'workflow',
  'mcp-server',
  'agent-plugin',
  'theme',
  'avatar-pack',
  'card',
  'bot-template',
  'role',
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
/**
 * Who sees a listing: everyone (`public`), anyone with its link but no list or search (`link`),
 * only its publisher (`private`), or nobody new once its publisher took it out (`unlisted`).
 */
export type ListingVisibility = 'public' | 'link' | 'private' | 'unlisted'
/** What a publish may choose; taking a listing out is not one. */
export type PublishVisibility = Exclude<ListingVisibility, 'unlisted'>
export const PUBLISH_VISIBILITIES: readonly PublishVisibility[] = ['public', 'link', 'private']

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
  /** The listing's category, a slug of Kettu's category list. */
  category?: string
  /** At most `LISTING_CATEGORIES_MAX` category slugs, the first being `category`. */
  categories?: string[]
  /** Name and one line in other languages, by BCP 47 code. */
  locales?: ListingLocales
  /** The language the name and one line are written in, a BCP 47 code. */
  language?: string
  /** Example requests in the original language, one per line. */
  examples?: string[]
  /** An https address. */
  homepage?: string
  /** An SPDX identifier, such as MIT. */
  license?: string
  /** Every screenshot to show, in order; hosts before 0.1.105 show the folder's own instead. */
  screenshots?: PublishScreenshot[]
}

/** A first publish's screenshot: one of the folder's files, or an image in base64. */
export type PublishScreenshot = { path: string } | { type: MarketIconType; data: string }

/** How many screenshots a listing may have, and how large each may be. */
export const LISTING_SCREENSHOTS = { max: 8, bytes: 2 * 1024 * 1024 } as const
/** How many example requests a listing may give in one language. */
export const LISTING_EXAMPLES_MAX = 6
/** An SPDX license identifier or expression, as the publish page takes one. */
export const LICENSE_ID =
  /^[A-Za-z0-9][A-Za-z0-9.+:-]{0,63}(?: (?:AND|OR|WITH) [A-Za-z0-9][A-Za-z0-9.+:-]{0,63}){0,3}$/

/** A screenshot the service keeps with a listing, fetched as its icon is. */
export type ListingScreenshot = MarketIcon

/** Where a listing's source is; a private repository gives only `private`. */
export interface ListingSource {
  url?: string
  repository?: string
  folder?: string
  private?: true
  /** What brings new versions, for a listing published through Kettu's GitHub App. */
  follow?: SourceFollow
  /** `revoked` once the App may no longer read the repository. */
  authorization?: 'revoked'
}

/** Whether new versions come with the repository's releases, or from a branch when asked for. */
export type SourceFollow = 'release' | 'branch'

/** Whether a listing follows `folder` of the GitHub repository `repository`, an `owner/repo`. */
export function isSourcedFrom(
  { source }: Pick<MineListing, 'source'>,
  repository: string,
  folder: string,
): boolean {
  return (
    source?.follow !== undefined &&
    source.repository?.toLowerCase() === `https://github.com/${repository}`.toLowerCase() &&
    (source.folder ?? '') === folder
  )
}

/** A version waiting for its publisher: of a new release, or of a branch when they asked for it. */
export interface SourceDraft {
  id: string
  reason: 'release' | 'request'
  tag?: string
  commit?: string
  notes?: string
  createdAt: string
}

/** What a version is published from, for the service to read by itself at the commit in `ref`. */
export interface GithubSource {
  /** `owner/repo`, or the address of the release whose version it is. */
  repository: string
  folder?: string
  ref: string
  follow?: SourceFollow
  branch?: string
}

/** A listing's field that can follow its repository, such as `locales.zh-CN.description`. */
export const PIN_PATH =
  /^(?:name|description|readme|examples|category|tags|homepage|license|screenshots|locales\.[A-Za-z0-9-]{2,35}\.(?:name|description|examples|readme))$/

/** What a version was read from on GitHub; a private repository's name only its publisher gets. */
export interface VersionSource {
  repository?: string
  folder: string
  tag?: string
  commit: string
}

/** A listing's name and one line in one language, as the service takes them. */
export interface ListingLocaleText {
  name?: string
  description?: string
}

/** Name and one line by BCP 47 language code. */
export type ListingLocales = Record<string, ListingLocaleText>

/** The most languages a listing carries, the same as the service's. */
export const LISTING_LOCALES_MAX = 12
/** A language code the listing's locales take, such as `en`, `zh-CN` or `pt-BR`. */
export const LOCALE_CODE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
/** A category slug, the same as the service's. */
export const CATEGORY_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
/** How many categories a listing may have. */
export const LISTING_CATEGORIES_MAX = 2

/** Who a first publish shows a listing to unless the publisher picks otherwise; the service's too. */
export const DEFAULT_PUBLISH_VISIBILITY: PublishVisibility = 'public'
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
 * and `templates`, each with the names of what it holds, `native`, the systems it brings a program
 * of its own for, such as `darwin arm64`, and `script`, the permissions of a script it runs, present
 * only when it runs one.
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
  /** Ids of the listing's open feedback this version settles, told to everyone it concerns. */
  fixes?: string[]
  visibility?: PublishVisibility
  /** For an MCP server, its `server.json`. */
  server?: Record<string, unknown>
  adds?: PublishAdds[]
  /**
   * What a first publish lists the item with besides its name and one line, as its files give
   * them; a new version keeps the listing's own.
   */
  category?: string
  /** At most `LISTING_CATEGORIES_MAX`; `category` is the first, for an older service. */
  categories?: string[]
  tags?: string[]
  /** The language `name` and `description` are written in, a BCP 47 tag. */
  language?: string
  locales?: Record<string, { name?: string; description?: string; readme?: string }>
  examples?: Record<string, string[]>
  homepage?: string
  license?: string
  repository?: string
  /** Screenshot paths in the version's files, in the order shown. */
  screenshots?: string[]
  /** Minimum Kettu version needed to install and run this version (e.g. `0.1.109`). */
  minKettuVersion?: string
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
  refusal?: { reason: string; at: string; field?: string }
  /** The repository and commit it was published from, if any. */
  source?: VersionSource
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
  /** The listing's category and its text in other languages, when the service has them. */
  category?: string | null
  locales?: Record<string, MarketLocaleText>
  /**
   * The rest of the listing's text, from a service that stores it with the listing; absent from
   * an older one, which the publish page then leaves those blocks out for.
   */
  language?: string | null
  examples?: string[]
  categories?: string[]
  homepage?: string | null
  license?: string | null
  source?: ListingSource | null
  screenshots?: ListingScreenshot[]
  /**
   * Only for a listing published through Kettu's GitHub App: the fields (`PIN_PATH`) its publisher
   * changed, which no longer follow the repository, and the versions waiting for them.
   */
  pins?: string[]
  drafts?: SourceDraft[]
  /** Why the newest version was refused, and the block (a field path) it is about, if any. */
  refusal?: { version: string; reason: string; at: string; field?: string }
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
  /** When an agent uses a card, and what its columns hold. */
  card?: MarketCardSummary
  /** Summary for Bot template listings so cards show avatar, delivery rules, and recommended tools. */
  botTemplate?: MarketBotTemplateSummary
  /** Summary for Role template listings so cards show suggested model and required tools. */
  role?: MarketRoleSummary
  /** Its page on the web, which people it is shared with open; null or absent without one. */
  shareUrl?: string | null
  /** Minimum Kettu version required by the current version, when the listing declares one. */
  minKettuVersion?: string | null
  versions: MineVersion[]
  /** `days`: the last 30, oldest first. */
  installs: { total: number; week: number; days: number[] }
  takenDown: { reason: string; at: string } | null
  createdAt: string
  updatedAt: string
}

/** What a publish answers: the listing, and the version held for review when it is not listed yet. */
export type PublishResult = MineListing & {
  held?: string
  holdReason?: VersionHoldReason
  /** Why the text changed on the publish page is not on the listing, though the version is out. */
  textError?: string
  /** Why the listing does not show every screenshot the publish page did, though it is out. */
  screenshotsError?: string
}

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
  /** Whether the service keeps a listing's text with the listing, when it says so. */
  savesListingText?: boolean
}

/** Community directory sort order. */
export type MarketDirectorySort = 'popular' | 'recent' | 'official' | 'tips'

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
  /** When an agent uses a card, and what its columns hold. */
  card?: MarketCardSummary
  /** Summary for Bot template listings so cards show avatar, delivery rules, and recommended tools. */
  botTemplate?: MarketBotTemplateSummary
  /** Summary for Role template listings so cards show suggested model and required tools. */
  role?: MarketRoleSummary
  adds?: PublishAdds[]
  /** The programs of its own a plugin brings, with the build each came from. */
  native?: ListedNative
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
  /** Its page on the web; null or absent for a listing without one. */
  shareUrl?: string | null
  /** Minimum Kettu version required by the current version, when the listing declares one. */
  minKettuVersion?: string | null
  /** Who published it, with their name and picture; absent from an older service. */
  publisher?: MarketPublisherCard
  /** The points it was given; absent from an older service. */
  tips?: MarketTipSum
  /** Its open feedback and the issue worth knowing first; only on its own page. */
  issues?: { open: number; known: MarketKnownIssue | null }
}

/**
 * The listing a shared address names: its id, that it was taken down, or that nothing is there.
 * `newer` is a listing of a kind this Kettu does not know, with what its page can still say.
 */
export type MarketSharedListing =
  | { state: 'found'; id: string }
  | {
      state: 'newer'
      name: string
      handle: string
      official: boolean
      description: string
      version: string
      shareUrl: string | null
    }
  | { state: 'taken-down' }
  | { state: 'gone' }

export interface MarketDirectory {
  items: MarketListing[]
  next: string | null
  /** Total public listings matching the active directory query; absent on older servers. */
  total?: number | null
  /** Publishers whose name or handle starts with the words searched for, at most three. */
  authors?: MarketAuthor[]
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
  /** Null clears it. */
  category?: string | null
  locales?: ListingLocales | null
  /** At most `LISTING_CATEGORIES_MAX`; wins over `category`. */
  categories?: string[]
  language?: string
  examples?: string[]
  homepage?: string | null
  license?: string | null
  /** Screenshots already uploaded, by SHA-256, in the order shown; one left out is removed. */
  screenshots?: string[]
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
  /** Where the publisher lets Kettu's GitHub App read the repository. */
  installUrl?: string
  /** What the publisher's GitHub account may do in the repository. */
  role?: string
  /** The publisher's own listing of the same repository folder. */
  listing?: string
  /** Someone else's listing of it, which who manages the repository can claim. */
  claim?: { listing: string; handle: string; slug: string }
}

/**
 * What stands between the account and publishing a repository through Kettu's GitHub App.
 * `unsupported` is a service without the App, where a repository is published as any folder is.
 */
export interface GithubAccess {
  state: 'ok' | 'install' | 'connect' | 'only-you' | 'unsupported' | 'unknown'
  installUrl?: string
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
  | { kind: 'publish-github'; manifest: PublishManifest; source: GithubSource }
  | { kind: 'github-access'; repository: string }
  | { kind: 'claim'; id: string }
  | { kind: 'create-draft'; id: string }
  | { kind: 'publish-draft'; id: string; draft: string; manifest: PublishManifest }
  | { kind: 'dismiss-draft'; id: string; draft: string }
  | { kind: 'unpin'; id: string; path: string }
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
  | { kind: 'shared'; address: string }
  | { kind: 'featured' }
  | { kind: 'standings'; ids: string[] }
  | { kind: 'version'; id: string; version: string }
  | { kind: 'file'; id: string; version: string; path: string; maxBytes?: number }
  | { kind: 'icon'; url: string; preview?: boolean; avatar?: boolean }
  | { kind: 'install'; id: string; version: string; reason: 'install' | 'update' }
  | {
      kind: 'report'
      id: string
      message: string
      category?: PluginReportCategory
      activity?: PluginReportEntry[]
    }
  | { kind: 'plugin-report'; report: PluginReportBody }
  | { kind: 'recalls'; etag: string | null }
  | { kind: 'text'; id: string; locale: string; text: ListingTextWrite }
  | { kind: 'screenshot'; id: string; type: MarketIconType; data: string }
  | { kind: 'people'; call: MarketPeopleCall }

/** What each call answers; a file's bytes in base64. */
export interface MarketResults {
  publisher: MarketPublisher | null
  'set-publisher': MarketPublisher
  mine: MarketMine
  publish: PublishResult
  'publish-github': PublishResult
  'github-access': GithubAccess
  claim: MineListing
  'create-draft': SourceDraft[]
  'publish-draft': PublishResult
  'dismiss-draft': SourceDraft[]
  unpin: MineListing
  update: MineListing
  withdraw: MineListing
  delete: null
  directory: MarketDirectory
  listing: MarketListing
  shared: MarketSharedListing
  /** What a person at Kettu picked for Featured, in order; empty when nobody did. */
  featured: MarketListing[]
  standings: Record<string, MarketStandingRecord>
  version: MarketVersionFiles
  file: { data: string; sha256: string | null }
  icon: { data: string; sha256: string | null }
  install: null
  report: null
  'plugin-report': null
  recalls: MarketRecalls
  text: MineListing
  screenshot: MineListing
  /** One of `MarketPeopleResults`, by the call's `do`. */
  people: unknown
}

/** The list of recalls as the service gave it, unread, or that the one asked with is the latest. */
export type MarketRecalls =
  { changed: false } | { changed: true; list: unknown; etag: string | null }

/**
 * One language's text of a listing as its publisher writes it, which takes effect at once with
 * no new version: only the parts given change. In another language than the original it becomes
 * the author's own; `confirm` alone keeps a machine translation's text and makes it theirs.
 */
export interface ListingTextWrite {
  name?: string
  description?: string
  readme?: string | null
  examples?: string[] | null
  confirm?: true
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

/**
 * What the publisher changed on the publish page and has not published yet, kept with the
 * folder's draft so closing the page or the app loses none of it. Machine translations are the
 * Marketplace's and never kept here.
 */
export interface PublishDraftEdits {
  /** The language the name and one line are written in, a BCP 47 code. */
  language: string
  name: string
  description: string
  /** The publisher's own name and one line in other languages. */
  locales: Record<string, { name: string; description: string }>
  /** The README in the original language; null when untouched. */
  about: string | null
  /** At most `LISTING_CATEGORIES_MAX`; null when none was picked. */
  categories: string[] | null
  /** This version's notes; null when untouched. */
  notes: string | null
  /** The feedback this version settles, and its number where the publisher picks one. */
  fixes?: string[] | null
  version?: string | null
  visibility: PublishVisibility | null
  /** Example requests in the original language, the homepage and the license; null untouched. */
  examples?: string[] | null
  homepage?: string | null
  license?: string | null
  /**
   * On a new version of a listing, what was changed and is not on the listing yet: the page saves
   * a listing's text to it at once, and takes each change out here when that worked. Absent from
   * drafts of older versions, whose other fields may be on the listing already.
   */
  unsaved?: UnsavedListing
  updatedAt: number
}

/** Changes to an existing listing that it does not have yet; a field left out has none. */
export interface UnsavedListing {
  name?: string
  description?: string
  about?: string
  categories?: string[]
  examples?: string[]
  /** Null takes it off the listing. */
  homepage?: string | null
  license?: string | null
  /** The name and one line in languages other than the original. */
  locales?: Record<string, { name: string; description: string }>
  /** The README in languages other than the original. */
  readmes?: Record<string, string>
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
  /** What the publisher changed on the publish page, when they changed anything. */
  edits?: PublishDraftEdits
}

/** The most a draft keeps of a line still being written, which may run past the listing's limit. */
const DRAFT_LINE_CHARS = 1000
/** The most a draft keeps of a README, as long as the service takes one. */
export const DRAFT_ABOUT_CHARS = 20_000

/** `now` with `change` added: its fields in place of the same ones, language by language. */
export function addUnsaved(now: UnsavedListing, change: UnsavedListing): UnsavedListing {
  return {
    ...now,
    ...change,
    ...(change.locales ? { locales: { ...now.locales, ...change.locales } } : {}),
    ...(change.readmes ? { readmes: { ...now.readmes, ...change.readmes } } : {}),
  }
}

/** A field's value to compare, without the spaces around text, which a save takes off. */
function savedForm(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    typeof item === 'string' ? item.trim() : item,
  )
}

function withoutSaved<T extends object>(now: T, saved: object): T {
  const values = saved as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(now).filter(
      ([key, value]) => !(key in values) || savedForm(value) !== savedForm(values[key]),
    ),
  ) as T
}

/** `now` without what `saved` put on the listing; a field changed again since then stays. */
export function clearUnsaved(now: UnsavedListing, saved: UnsavedListing): UnsavedListing {
  const { locales, readmes, ...fields } = now
  const { locales: savedLocales = {}, readmes: savedReadmes = {}, ...savedFields } = saved
  const leftLocales = withoutSaved(locales ?? {}, savedLocales)
  const leftReadmes = withoutSaved(readmes ?? {}, savedReadmes)
  return {
    ...withoutSaved(fields, savedFields),
    ...(Object.keys(leftLocales).length > 0 ? { locales: leftLocales } : {}),
    ...(Object.keys(leftReadmes).length > 0 ? { readmes: leftReadmes } : {}),
  }
}

/**
 * Whether a service keeps a listing's text with the listing, so that an edit saves at once: it does
 * unless it says otherwise, and an edit it refuses says why.
 */
export function savesListingText(mine: MarketMine | null | undefined): boolean {
  return mine?.savesListingText ?? true
}

/**
 * Whether the publish page made a draft only to keep edits of an existing listing, and none of
 * them waits to be published: they are on the listing already. Such a draft needs no attention.
 */
export function isSpentDraft(draft: PublishDraft, mine: MarketMine | null): boolean {
  const { edits, listingId } = draft
  if (!edits || listingId === null) return false
  if (draft.sessionId !== null || draft.agentId !== null || draft.error !== null) return false
  if (edits.notes?.trim() || edits.fixes?.length) return false
  if (edits.unsaved) return Object.keys(edits.unsaved).length === 0
  // Older versions kept what was saved to the listing too. While the listings cannot be read,
  // it is taken for that; a service that says nothing must show that it kept some text.
  if (mine === null) return true
  const saved =
    mine.savesListingText ?? mine.listings.some((item) => Array.isArray(item.categories))
  return saved && mine.listings.some((item) => item.id === listingId)
}

/**
 * A publish page's edits as stored or sent, which are untrusted: null when they are not edits at
 * all, and otherwise only what fits, so one bad field never loses the rest.
 */
export function parseDraftEdits(value: unknown): PublishDraftEdits | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  const line = (item: unknown): string | null =>
    typeof item === 'string' && item.length <= DRAFT_LINE_CHARS ? item : null
  const language =
    typeof o.language === 'string' && LOCALE_CODE.test(o.language) ? o.language : null
  const name = line(o.name)
  const description = line(o.description)
  if (language === null || name === null || description === null) return null
  const localesIn = (item: unknown): PublishDraftEdits['locales'] => {
    const locales: PublishDraftEdits['locales'] = {}
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return locales
    for (const [code, text] of Object.entries(item).slice(0, LISTING_LOCALES_MAX)) {
      const t = text as Record<string, unknown> | null
      const n = line(t?.name)
      const d = line(t?.description)
      if (LOCALE_CODE.test(code) && n !== null && d !== null)
        locales[code] = { name: n, description: d }
    }
    return locales
  }
  const long = (item: unknown, max: number): string | null =>
    typeof item === 'string' && item.length <= max ? item : null
  const categoriesIn = (item: unknown): string[] | null =>
    Array.isArray(item)
      ? item
          .filter((each): each is string => typeof each === 'string' && CATEGORY_SLUG.test(each))
          .slice(0, LISTING_CATEGORIES_MAX)
      : null
  const examplesIn = (item: unknown): string[] | null =>
    Array.isArray(item)
      ? item
          .filter((each): each is string => typeof each === 'string' && each.length <= 240)
          .slice(0, LISTING_EXAMPLES_MAX)
      : null
  const homepageIn = (item: unknown): string | null =>
    typeof item === 'string' && /^https:\/\/\S+$/.test(item) && item.length <= 2048 ? item : null
  const licenseIn = (item: unknown): string | null =>
    typeof item === 'string' && LICENSE_ID.test(item) ? item : null
  const unsavedIn = (item: object): UnsavedListing => {
    const u = item as Record<string, unknown>
    const out: UnsavedListing = {}
    const ownName = line(u.name)
    const ownLine = line(u.description)
    const about = long(u.about, DRAFT_ABOUT_CHARS)
    const picked = categoriesIn(u.categories)
    const examples = examplesIn(u.examples)
    const homepage = homepageIn(u.homepage)
    const license = licenseIn(u.license)
    const locales = localesIn(u.locales)
    const readmes: Record<string, string> = {}
    if (typeof u.readmes === 'object' && u.readmes !== null && !Array.isArray(u.readmes)) {
      for (const [code, text] of Object.entries(u.readmes).slice(0, LISTING_LOCALES_MAX)) {
        const readme = long(text, DRAFT_ABOUT_CHARS)
        if (LOCALE_CODE.test(code) && readme !== null) readmes[code] = readme
      }
    }
    if (ownName !== null) out.name = ownName
    if (ownLine !== null) out.description = ownLine
    if (about !== null) out.about = about
    if (picked) out.categories = picked
    if (examples) out.examples = examples
    if (homepage !== null || u.homepage === null) out.homepage = homepage
    if (license !== null || u.license === null) out.license = license
    if (Object.keys(locales).length > 0) out.locales = locales
    if (Object.keys(readmes).length > 0) out.readmes = readmes
    return out
  }
  const visibility = PUBLISH_VISIBILITIES.includes(o.visibility as PublishVisibility)
    ? (o.visibility as PublishVisibility)
    : null
  return {
    language,
    name,
    description,
    locales: localesIn(o.locales),
    about: long(o.about, DRAFT_ABOUT_CHARS),
    categories: categoriesIn(o.categories),
    notes: long(o.notes, LISTING_NOTES_CHARS),
    ...(Array.isArray(o.fixes) ? { fixes: publishFixesOf(o.fixes) } : {}),
    ...(typeof o.version === 'string' && VERSION.test(o.version) ? { version: o.version } : {}),
    visibility,
    examples: examplesIn(o.examples),
    homepage: homepageIn(o.homepage),
    license: licenseIn(o.license),
    ...(typeof o.unsaved === 'object' && o.unsaved !== null && !Array.isArray(o.unsaved)
      ? { unsaved: unsavedIn(o.unsaved) }
      : {}),
    updatedAt: typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : 0,
  }
}

/** The most feedback one version settles. */
export const PUBLISH_FIXES_MAX = 50
/** The id of a piece of feedback, as the service gives it. */
const FEEDBACK_ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * The ids of the feedback a version settles, as stored or sent, which are untrusted: each once, in
 * order, and only what can be one. Null when they are not a list at all.
 */
export function publishFixesOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids = value.filter((id): id is string => typeof id === 'string' && FEEDBACK_ID.test(id))
  return [...new Set(ids)].slice(0, PUBLISH_FIXES_MAX)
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

/** The minor version after the highest of `versions`, for a version that adds something. */
export function nextMinor(versions: readonly string[]): string {
  const highest = [...versions].sort(compareVersions).at(-1)
  const parts = highest ? versionParts(highest) : null
  return parts ? `${parts[0]}.${parts[1] + 1}.0` : '1.0.0'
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
