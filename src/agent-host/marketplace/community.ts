// The Kettu Marketplace as the host installs from it: its public listings and the account's own
// Only me ones, read through main or the daemon; a version's files, downloaded for install or preview and
// each checked against the SHA-256 the service gave before anything is written; and the workflows,
// written into the workflow library to wait for the user's approval. Plugin listings are left out:
// Kettu no longer installs the harnesses' plugins.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AvatarPackState,
  MarketAvatarPackAsset,
  MarketAvatarPackSummary,
} from '@shared/avatar-packs'
import {
  lacksAuthorText,
  mergeCommunityLocales,
  workflowLocalesToMarket,
  type BundleRef,
  type CommunityDirectory,
  type CommunityInstalled,
  type CommunityItem,
  type CommunityListing,
  type CommunityNeeds,
  type CommunityStanding,
  type CommunityWorkflow,
} from '@shared/market-community'
import {
  LISTING_ID,
  VERSION,
  isPublishableKind,
  type MarketAccount,
  type MarketCall,
  type MarketDirectorySort,
  type MarketIcon,
  type MarketListing,
  type MarketResults,
  type MarketRuntimeTier,
  type MarketSharedListing,
  type MineListing,
  type PublishableKind,
  type VersionFile,
} from '@shared/market-publish'
import type {
  MarketAuthor,
  MarketCountKind,
  MarketPeopleAnswer,
  MarketPeopleCall,
} from '@shared/market-people'
import type { CatalogServer } from '@shared/marketplace'
import {
  WORKFLOW_FILE_BYTES,
  type Workflow,
  type WorkflowEntry,
  type WorkflowStep,
} from '@shared/workflow'
import { HostError } from '../errors'
import { t } from '../i18n'
import { replaceFolder } from '../replace-folder'
import type { LogFn } from '../storage'
import { parseWorkflow, problemText, workflowHash } from '../workflow/format'
import type { CommunityOrigin } from '../workflow/library'
import { NEEDS_FILE_BYTES, neededKettu, neededVersion, needsFile } from './listing-needs'
import { WORKFLOW_FILE, publishLimitsFor, utf8 } from './publish-check'
import { MarketCallError } from './publish-tools'
import { catalogServer } from './registry'

const DIRECTORY_MS = 5 * 60_000
const STANDING_MS = 10 * 60_000
const DIRECTORIES = 30
// A search has someone waiting for it, and main gives a call minutes.
const SEARCH_MS = 20_000
const MAX_PATH = 512
const PARALLEL = 4
const TEXTS_PARALLEL = 8
/** How long a list with its pictures inside waits for the workflow files that only name its rows. */
const TEXTS_WAIT_MS = 8_000
const DOWNLOAD_PARALLEL = 16
const PROGRESS_MS = 100
const SHA256 = /^[0-9a-f]{64}$/
const PARTIAL = '.partial-'

type WorkflowSummary = Pick<Workflow, 'name' | 'description' | 'when' | 'locales'> & {
  steps: (Pick<WorkflowStep, 'id' | 'name' | 'by' | 'youReview'> &
    Partial<
      Pick<
        WorkflowStep,
        'mode' | 'output' | 'role' | 'permission' | 'allowedPaths' | 'host' | 'project'
      >
    >)[]
}

export type WorkflowCatalog = {
  status: 'available' | 'signed_out' | 'unavailable'
  items: (CommunityItem & { workflow: WorkflowSummary | null })[]
}

/** A file of a version, downloaded and checked. */
export interface DownloadedFile {
  path: string
  data: Buffer
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/**
 * Whether a path the service names stays inside the folder it is written to on every system: one
 * relative path with `/` between its parts, none of them empty, `.`, `..` or `.git`, and no
 * character or device name Windows would read as a drive, a stream or a device.
 */
export function safeFilePath(file: string): boolean {
  if (file.length === 0 || file.length > MAX_PATH) return false
  if (/[\\:*?"<>|#]/.test(file) || /\p{Cc}/u.test(file)) return false
  return file
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        part !== '.git' &&
        !/[. ]$/.test(part) &&
        !WINDOWS_RESERVED.test(part),
    )
}

/** Whether the host may show and install a listing: anyone's, unless it is another's Only me. */
export function offered(listing: Pick<MarketListing, 'visibility' | 'mine'>): boolean {
  return listing.visibility !== 'private' || listing.mine === true
}

function refuse(message: string): HostError {
  return new HostError('invalid_params', message)
}

/** The files of a version as the service lists them, or why none of them is written. */
export function checkFileList(
  files: readonly VersionFile[],
  kind: PublishableKind | null = null,
): void {
  const limits = publishLimitsFor(kind)
  if (files.length > limits.files) throw refuse(t('marketCommunity.tooLarge'))
  let bytes = 0
  const seen = new Set<string>()
  for (const file of files) {
    if (!safeFilePath(file.path)) {
      throw refuse(t('marketCommunity.badPath', { path: file.path.slice(0, MAX_PATH) }))
    }
    // Two paths that differ only in case are one file on macOS and Windows.
    const key = file.path.toLowerCase()
    if (seen.has(key)) throw refuse(t('marketCommunity.badPath', { path: file.path }))
    seen.add(key)
    if (!Number.isInteger(file.size) || file.size < 0) {
      throw refuse(t('marketCommunity.mismatch', { path: file.path }))
    }
    if (!SHA256.test(file.sha256.toLowerCase())) {
      throw refuse(t('marketCommunity.mismatch', { path: file.path }))
    }
    bytes += file.size
    if (bytes > limits.bytes) throw refuse(t('marketCommunity.tooLarge'))
  }
}

/** Whether downloaded bytes are the file the version lists, by size and SHA-256. */
export function matches(file: VersionFile, data: Buffer, sent: string | null): boolean {
  if (data.byteLength !== file.size) return false
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== file.sha256.toLowerCase()) return false
  return sent === null || sent.toLowerCase() === actual
}

/** The service keeps no modes, so a script, which starts with `#!`, gets its run bit back. */
export function modeOf(data: Buffer): number {
  return data[0] === 0x23 && data[1] === 0x21 ? 0o755 : 0o644
}

/**
 * Writes files as `dir`, in place of what was there: into a folder beside it first, which is
 * renamed into place only once every file is written, so a failure leaves the old one.
 */
export async function writeFolder(dir: string, files: readonly DownloadedFile[]): Promise<void> {
  const partial = path.join(path.dirname(dir), `${PARTIAL}${randomUUID()}`)
  const root = path.resolve(partial)
  try {
    for (const file of files) {
      const target = path.resolve(root, ...file.path.split('/'))
      // Checked again where it is written, whatever the list said.
      if (!target.startsWith(root + path.sep)) {
        throw refuse(t('marketCommunity.badPath', { path: file.path }))
      }
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, file.data, { mode: modeOf(file.data) })
    }
    await mkdir(root, { recursive: true })
    await replaceFolder(root, dir)
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
    throw error
  }
}

export interface CommunityDeps {
  userDataPath: string
  /** This Kettu's version, which a listing may be too new for. */
  appVersion?: string
  log: LogFn
  /** The host's Kettu account, while it is signed in with Kettu's services on. */
  account(): MarketAccount | null
  /** Whether the public Kettu Marketplace catalog may be queried (defaults to true). */
  catalogEnabled?(): boolean
  /** Makes an API call through main or the daemon; throws `MarketCallError`. */
  call<K extends MarketCall['kind']>(
    call: Extract<MarketCall, { kind: K }>,
  ): Promise<MarketResults[K]>
  /** The listings of the skills and MCP servers the settings keep from the Kettu Marketplace. */
  kept(): string[]
  /**
   * Writes a workflow listing's file into the workflow library, unapproved, or refuses it; `updated`
   * when it replaced the version the library had.
   */
  installWorkflow(
    text: string,
    origin: CommunityOrigin,
  ): Promise<{ entry: WorkflowEntry; updated: boolean }>
  /** Approves a newly installed workflow in one step (for detail-page Install & Approve). */
  approveWorkflow?(id: string, hash: string): Promise<WorkflowEntry>
  /** A plugin version's icon as a data URL, checked; without it plugins show no icon. */
  icon?(icon: MarketIcon | null | undefined): Promise<string | null>
  /** A theme listing's preview image as a data URL, checked; rectangular dimensions allowed. */
  themeImage?(image: MarketIcon | null | undefined): Promise<string | null>
  /** A Bot avatar pack sample asset (PNG, WebP, or sanitized SVG) as a checked data URL. */
  avatarAsset?(asset: MarketAvatarPackAsset | null | undefined): Promise<string | null>
  now?: () => number
}

async function readThemeMarketplaceIds(userDataPath: string): Promise<string[]> {
  try {
    const raw = JSON.parse(
      await readFile(path.join(userDataPath, 'theme-sources.json'), 'utf8'),
    ) as { marketplace?: unknown } | null
    if (
      !raw ||
      typeof raw !== 'object' ||
      !raw.marketplace ||
      typeof raw.marketplace !== 'object'
    ) {
      return []
    }
    const ids: string[] = []
    for (const entry of Object.values(raw.marketplace as Record<string, unknown>)) {
      if (entry && typeof entry === 'object') {
        const listingId = (entry as { listingId?: unknown }).listingId
        if (typeof listingId === 'string' && LISTING_ID.test(listingId)) ids.push(listingId)
      }
    }
    return ids
  } catch {
    return []
  }
}

/** A workflow listing's step names and those that wait for the user, when its version lists them. */
function flowOf(listing: MarketListing): Pick<CommunityItem, 'steps' | 'waits'> {
  const of = (label: string) => listing.adds?.find((group) => group.label === label)?.items
  const steps = of('steps')
  return steps && steps.length > 0 ? { steps, waits: of('waits') ?? [] } : {}
}

/** The row a listing shows as. */
function itemOf(listing: MarketListing): CommunityItem {
  return {
    id: listing.id,
    handle: listing.handle,
    slug: listing.slug,
    name: listing.name,
    kind: listing.kind,
    ...(listing.harness ? { harness: listing.harness } : {}),
    description: listing.description,
    ...(listing.category !== undefined ? { category: listing.category } : {}),
    ...(listing.tags ? { tags: listing.tags } : {}),
    ...(listing.locales ? { locales: listing.locales } : {}),
    ...(listing.language ? { language: listing.language } : {}),
    ...(listing.runtimeTier !== undefined ? { runtimeTier: listing.runtimeTier } : {}),
    visibility: listing.visibility,
    official: listing.official,
    version: listing.version,
    installs: listing.visibility === 'private' ? null : listing.installs,
    updatedAt: listing.updatedAt,
    ...(listing.publisher ? { publisher: listing.publisher } : {}),
    ...(listing.tips ? { tips: listing.tips } : {}),
    ...(listing.kind === 'workflow' ? flowOf(listing) : {}),
    ...(listing.kind === 'agent-plugin' && listing.adds ? { adds: listing.adds } : {}),
    ...(listing.kind === 'agent-plugin' && listing.native ? { native: listing.native } : {}),
    ...(listing.kind === 'agent-plugin' && listing.icon ? { iconImage: listing.icon } : {}),
    ...(listing.kind === 'theme' && listing.theme ? { theme: listing.theme } : {}),
    ...(listing.kind === 'avatar-pack' && listing.avatarPack
      ? { avatarPack: listing.avatarPack }
      : {}),
    ...(listing.kind === 'card' && listing.card ? { card: listing.card } : {}),
    ...(listing.kind === 'bot-template' && listing.botTemplate
      ? { botTemplate: listing.botTemplate }
      : {}),
    ...(listing.kind === 'role' && listing.role ? { role: listing.role } : {}),
  }
}

function mineItem(listing: MineListing): CommunityItem {
  return {
    id: listing.id,
    handle: listing.handle,
    slug: listing.slug,
    name: listing.name,
    kind: listing.kind,
    ...(listing.harness ? { harness: listing.harness } : {}),
    description: listing.description,
    visibility: listing.visibility,
    official: listing.official,
    version: listing.current,
    installs: null,
    updatedAt: listing.updatedAt,
    ...(listing.kind === 'agent-plugin' && listing.icon ? { iconImage: listing.icon } : {}),
    ...(listing.kind === 'theme' && listing.theme ? { theme: listing.theme } : {}),
    ...(listing.kind === 'avatar-pack' && listing.avatarPack
      ? { avatarPack: listing.avatarPack }
      : {}),
    ...(listing.kind === 'card' && listing.card ? { card: listing.card } : {}),
    ...(listing.kind === 'bot-template' && listing.botTemplate
      ? { botTemplate: listing.botTemplate }
      : {}),
    ...(listing.kind === 'role' && listing.role ? { role: listing.role } : {}),
  }
}

function matchesQuery(item: CommunityItem, q: string): boolean {
  const needle = q.trim().toLocaleLowerCase()
  if (!needle) return true
  return [item.name, item.description, item.handle, item.slug]
    .join(' ')
    .toLocaleLowerCase()
    .includes(needle)
}

/** An MCP server's `server.json` as Kettu would install it, under the listing's own name. */
export function communityServer(
  listing: MarketListing,
  server: Record<string, unknown> | undefined,
): CatalogServer | null {
  const entry = server ? catalogServer({ server }) : null
  if (!entry) return null
  return {
    ...entry,
    id: `kettu:${listing.id}`,
    title: listing.name,
    publisher: listing.handle,
    official: false,
    description: listing.description,
    version: listing.version,
    updated: listing.updatedAt || null,
    brand: null,
  }
}

const BUNDLE = '.mcpb'

/** The version's one uploaded MCP bundle, when its files are that and nothing else. */
export function uploadedBundle(files: readonly VersionFile[]): BundleRef | null {
  if (files.length !== 1) return null
  const [file] = files as [VersionFile]
  if (!file.path.toLowerCase().endsWith(BUNDLE) || !safeFilePath(file.path)) return null
  if (!SHA256.test(file.sha256.toLowerCase())) return null
  return { from: 'upload', path: file.path, size: file.size, sha256: file.sha256.toLowerCase() }
}

/** The https `mcpb` package a `server.json` names with its file's SHA-256; null without one. */
export function urlBundle(server: Record<string, unknown> | undefined): BundleRef | null {
  const packages = Array.isArray(server?.packages) ? (server.packages as unknown[]) : []
  for (const item of packages) {
    if (typeof item !== 'object' || item === null) continue
    const { registryType, identifier, fileSha256 } = item as Record<string, unknown>
    if (registryType !== 'mcpb' || typeof identifier !== 'string') continue
    if (typeof fileSha256 !== 'string' || !SHA256.test(fileSha256.toLowerCase())) continue
    const url = identifier.length <= 2048 ? URL.parse(identifier) : null
    if (url?.protocol !== 'https:') continue
    return { from: 'url', url: url.toString(), sha256: fileSha256.toLowerCase() }
  }
  return null
}

/** The call's answer, or a failure once a search has waited long enough for it. */
function inSearchTime<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(t('marketCommunity.timeout', { seconds: SEARCH_MS / 1000 }))),
      SEARCH_MS,
    )
  })
  return Promise.race([call, late]).finally(() => clearTimeout(timer))
}

/** What a page of the directory is asked for. */
interface DirectoryQuery {
  q?: string
  kind?: PublishableKind
  category?: string
  publisher?: string
  sort?: MarketDirectorySort
  runtimeTier?: MarketRuntimeTier
  cursor?: string
}

export class MarketCommunityService {
  private readonly directories = new Map<string, { at: number; result: CommunityDirectory }>()
  private featuredPicks: { at: number; items: CommunityItem[] } | null = null
  private workflowCatalog: {
    email: string
    expires: number
    result: Promise<WorkflowCatalog>
  } | null = null
  private readonly workflowSummaries = new Map<
    string,
    { version: string; summary: Promise<WorkflowSummary | null> }
  >()
  /** The names and lines of the workflow files read so far, for rows shown before their file. */
  private readonly fileTexts = new Map<
    string,
    { version: string; locales: CommunityItem['locales'] }
  >()
  private readonly standings = new Map<string, { at: number; standing: CommunityStanding }>()
  private readonly now: () => number

  constructor(private readonly deps: CommunityDeps) {
    this.now = deps.now ?? Date.now
  }

  private isCatalogEnabled(): boolean {
    return this.deps.catalogEnabled ? this.deps.catalogEnabled() : true
  }

  /** Drops cached catalog pages, workflow summaries, and standings (e.g. when the catalog toggle changes). */
  clearCache(): void {
    this.directories.clear()
    this.featuredPicks = null
    this.workflowCatalog = null
    this.workflowSummaries.clear()
    this.fileTexts.clear()
    this.standings.clear()
  }

  /**
   * What a person at Kettu picked for Featured, in order, as rows of the directory; read again
   * after five minutes or on `refresh`. Empty when nobody picked anything, while the catalog is
   * off, and when the service cannot be reached, so Discover hides the section. `textOnly` as for
   * `directory`.
   */
  async featured(refresh = false, textOnly = false): Promise<CommunityItem[]> {
    return this.shown(await this.readFeatured(refresh), textOnly)
  }

  private async readFeatured(refresh: boolean): Promise<CommunityItem[]> {
    if (!this.isCatalogEnabled()) return []
    const hit = this.featuredPicks
    if (hit && !refresh && this.now() - hit.at < DIRECTORY_MS) return hit.items
    let picks: MarketListing[]
    try {
      picks = await this.deps.call({ kind: 'featured' })
    } catch {
      return hit?.items ?? []
    }
    const items = picks
      .filter((listing) => listing.visibility === 'public' && listing.kind !== 'plugin')
      .map(itemOf)
    this.featuredPicks = { at: this.now(), items }
    return items
  }

  /**
   * A page of the public listings, and on the first one the account's own Only me listings, each
   * matching `q` and of `kind` when given; read again after five minutes or on `refresh`.
   * With `textOnly` it is there as soon as the service answered: pictures are only named, and a
   * workflow has the text of its own file once `texts` read it.
   */
  async directory(
    query: DirectoryQuery,
    refresh = false,
    textOnly = false,
  ): Promise<CommunityDirectory> {
    const page = await this.readDirectory(query, refresh)
    const [items, yours] = await Promise.all([
      this.shown(page.items, textOnly),
      this.shown(page.yours, textOnly),
    ])
    return { ...page, items, yours }
  }

  private async readDirectory(
    query: DirectoryQuery,
    refresh: boolean,
  ): Promise<CommunityDirectory> {
    if (!this.isCatalogEnabled()) {
      return { signedIn: false, items: [], next: null, yours: [], error: null }
    }
    const account = this.deps.account()
    const signedIn = account !== null
    // Legacy harness plugins (`plugin`) are never listed or installable.
    if (query.kind !== undefined && !isPublishableKind(query.kind)) {
      return { signedIn, items: [], next: null, yours: [], error: null }
    }
    const group = [
      account?.email ?? '',
      query.q ?? '',
      query.kind ?? '',
      query.category ?? '',
      query.publisher ?? '',
      query.sort ?? '',
      query.runtimeTier !== undefined ? String(query.runtimeTier) : '',
    ].join('\0')
    const key = `${group}\0${query.cursor ?? ''}`
    // A refreshed first page drops the group's later pages, so no page mixes old and new orders.
    if (refresh && !query.cursor) {
      for (const cached of [...this.directories.keys()]) {
        if (cached.startsWith(`${group}\0`) && cached !== key) this.directories.delete(cached)
      }
    }
    const hit = this.directories.get(key)
    if (hit && !refresh && this.now() - hit.at < DIRECTORY_MS) return hit.result
    // Public directory queries work while signed out; skip only personal `mine` requests.
    const answer = <T>(call: Promise<T>): Promise<T> => (query.q ? inSearchTime(call) : call)
    const [page, mine] = await Promise.allSettled([
      answer(
        this.deps.call({
          kind: 'directory',
          ...(query.q ? { q: query.q } : {}),
          ...(query.kind ? { listingKind: query.kind } : {}),
          ...(query.category ? { category: query.category } : {}),
          ...(query.publisher ? { publisher: query.publisher } : {}),
          ...(query.sort ? { sort: query.sort } : {}),
          ...(query.runtimeTier !== undefined ? { runtimeTier: query.runtimeTier } : {}),
          ...(query.cursor ? { cursor: query.cursor } : {}),
        }),
      ),
      signedIn && !query.cursor ? answer(this.deps.call({ kind: 'mine' })) : Promise.resolve(null),
    ])
    const pageFailure = page.status === 'rejected' ? (page.reason as unknown) : null
    const mineFailure = mine.status === 'rejected' ? (mine.reason as unknown) : null
    // Fall back to signed-out state if the service reports `signed_out`.
    if (
      (pageFailure instanceof MarketCallError && pageFailure.failure.code === 'signed_out') ||
      (signedIn &&
        mineFailure instanceof MarketCallError &&
        mineFailure.failure.code === 'signed_out')
    ) {
      return { signedIn: false, items: [], next: null, yours: [], error: null }
    }
    // Services that have not added one of these kinds yet answer 400; show the empty state.
    const unsupportedOptionalKind =
      (query.kind === 'theme' ||
        query.kind === 'avatar-pack' ||
        query.kind === 'card' ||
        query.kind === 'bot-template' ||
        query.kind === 'role') &&
      pageFailure instanceof MarketCallError &&
      (pageFailure.failure.status === 400 || pageFailure.failure.code === 'invalid')
    const reason = unsupportedOptionalKind ? mineFailure : (pageFailure ?? mineFailure)
    const items =
      page.status === 'fulfilled'
        ? page.value.items
            .filter((listing) => listing.visibility === 'public' && listing.kind !== 'plugin')
            .map(itemOf)
        : []
    const yours =
      mine.status === 'fulfilled' && mine.value
        ? mine.value.listings
            .filter(
              (listing) =>
                listing.visibility === 'private' &&
                listing.kind !== 'plugin' &&
                listing.current !== null &&
                listing.takenDown === null,
            )
            .map(mineItem)
            .filter((item) => (query.kind ? item.kind === query.kind : true))
            .filter((item) => matchesQuery(item, query.q ?? ''))
        : []
    const total =
      page.status === 'fulfilled' &&
      typeof page.value.total === 'number' &&
      Number.isInteger(page.value.total) &&
      page.value.total >= 0
        ? page.value.total
        : null
    const result: CommunityDirectory = {
      signedIn,
      items,
      next: page.status === 'fulfilled' ? page.value.next : null,
      ...(total !== null ? { total } : {}),
      yours,
      ...(page.status === 'fulfilled' && page.value.authors ? { authors: page.value.authors } : {}),
      error: reason ? (reason as Error).message : null,
    }
    if (!reason) {
      this.directories.delete(key)
      this.directories.set(key, { at: this.now(), result })
      if (this.directories.size > DIRECTORIES) {
        this.directories.delete(this.directories.keys().next().value!)
      }
    }
    return result
  }

  /**
   * The rows as a client gets them. A list is kept without its pictures, so one that did not come
   * in time is there the next time the list is asked for.
   */
  private async shown(
    items: readonly CommunityItem[],
    textOnly: boolean,
  ): Promise<CommunityItem[]> {
    if (textOnly) return items.map((item) => this.named(item))
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TEXTS_WAIT_MS)
    })
    const [pictured] = await Promise.all([
      Promise.all(items.map((item) => this.pictured(item))),
      Promise.race([this.texts(items), late]).finally(() => clearTimeout(timer)),
    ])
    return pictured.map((item) => this.named(item))
  }

  /** The row with its pictures as data URLs, without those that did not come in time. */
  private async pictured(item: CommunityItem): Promise<CommunityItem> {
    if (item.kind === 'agent-plugin') return { ...item, icon: await this.iconOf(item.iconImage) }
    if (item.kind === 'theme') {
      const themeImage = await this.themeImageOf(item.theme?.image)
      return themeImage !== null ? { ...item, themeImage } : item
    }
    if (item.kind === 'avatar-pack') {
      const avatarPackPreviews = await this.avatarPackPreviewsOf(item.avatarPack)
      return avatarPackPreviews ? { ...item, avatarPackPreviews } : item
    }
    if (item.kind === 'bot-template' && item.botTemplate?.avatar?.mode === 'static') {
      const av = item.botTemplate.avatar
      const botTemplateAvatar = await this.botTemplateAvatarOf({
        url: av.idleUrl,
        type: av.idleType,
        sha256: av.idleSha256,
      })
      return botTemplateAvatar ? { ...item, botTemplateAvatar } : item
    }
    return item
  }

  /** A workflow with the text of its own file where its author wrote no other, once it was read. */
  private named(item: CommunityItem): CommunityItem {
    const read = this.fileTexts.get(item.id)
    return read?.locales && read.version === item.version && lacksAuthorText(item.locales)
      ? mergeCommunityLocales(item, read.locales)
      : item
  }

  /**
   * The names and lines of the workflows among `items` as their own `workflow.yaml` has them, so
   * a card has the name its page has; by listing id, without those that have none or did not come.
   */
  async texts(
    items: readonly (Pick<CommunityItem, 'id' | 'version'> &
      Partial<Pick<CommunityItem, 'kind' | 'locales'>>)[],
  ): Promise<Record<string, NonNullable<CommunityItem['locales']>>> {
    const found: Record<string, NonNullable<CommunityItem['locales']>> = {}
    if (!this.isCatalogEnabled()) return found
    const wanted = items.filter(
      (item) =>
        (item.kind === undefined || (item.kind === 'workflow' && lacksAuthorText(item.locales))) &&
        item.version !== null &&
        VERSION.test(item.version),
    )
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < wanted.length) {
        const { id, version } = wanted[next++]!
        const locales = await this.workflowLocalesOf(id, version!)
        this.fileTexts.set(id, { version: version!, locales })
        if (locales) found[id] = locales
      }
    }
    await Promise.all(Array.from({ length: Math.min(TEXTS_PARALLEL, wanted.length) }, worker))
    return found
  }

  private async workflowLocalesOf(
    id: string,
    version: string,
  ): Promise<CommunityItem['locales'] | undefined> {
    try {
      const summary = await this.workflowSummary({ id, version })
      return workflowLocalesToMarket(summary?.locales)
    } catch {
      return undefined
    }
  }

  private async iconOf(icon: MarketIcon | null | undefined): Promise<string | null> {
    return icon && this.deps.icon ? this.deps.icon(icon) : null
  }

  private async themeImageOf(image: MarketIcon | null | undefined): Promise<string | null> {
    return image && this.deps.themeImage ? this.deps.themeImage(image) : null
  }

  private async botTemplateAvatarOf(
    asset: MarketAvatarPackAsset | null | undefined,
  ): Promise<string | null> {
    return asset && this.deps.avatarAsset ? this.deps.avatarAsset(asset) : null
  }

  private async avatarPackPreviewsOf(
    summary: MarketAvatarPackSummary | undefined,
  ): Promise<Record<string, Partial<Record<AvatarPackState, string>>> | undefined> {
    const loadAsset = this.deps.avatarAsset
    if (!summary || !loadAsset || summary.sample.length === 0) return undefined
    const entries = await Promise.all(
      summary.sample.slice(0, 4).map(async (sample) => {
        const idle = sample.states.idle
        if (!idle) return null
        const dataUrl = await loadAsset(idle)
        return dataUrl ? ([sample.id, { idle: dataUrl }] as const) : null
      }),
    )
    const out: Record<string, Partial<Record<AvatarPackState, string>>> = {}
    for (const entry of entries) {
      if (entry) out[entry[0]] = entry[1]
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  /** The whole public workflow catalog, with no search text or private listings. */
  async publicWorkflows(): Promise<WorkflowCatalog> {
    if (!this.isCatalogEnabled()) {
      return { status: 'signed_out', items: [] }
    }
    const email = this.deps.account()?.email ?? ''
    let cached = this.workflowCatalog
    if (!cached || cached.email !== email || cached.expires <= this.now()) {
      cached = {
        email,
        expires: this.now() + DIRECTORY_MS,
        result: this.readPublicWorkflows(),
      }
      this.workflowCatalog = cached
    }
    try {
      const catalog = await cached.result
      return (this.deps.account()?.email ?? '') === email
        ? catalog
        : { status: 'signed_out', items: [] }
    } catch (error) {
      if (this.workflowCatalog === cached) this.workflowCatalog = null
      if (error instanceof HostError && error.code === 'auth_required') {
        return { status: 'signed_out', items: [] }
      }
      return { status: 'unavailable', items: [] }
    }
  }

  private async readPublicWorkflows(): Promise<WorkflowCatalog> {
    const byId = new Map<string, MarketListing>()
    const cursors = new Set<string>()
    let cursor: string | null = null
    do {
      const page = await this.api(() =>
        this.deps.call({
          kind: 'directory',
          listingKind: 'workflow',
          ...(cursor ? { cursor } : {}),
        }),
      )
      for (const item of page.items) {
        if (
          item.visibility === 'public' &&
          item.kind === 'workflow' &&
          LISTING_ID.test(item.id) &&
          VERSION.test(item.version)
        ) {
          byId.set(item.id, item)
        }
      }
      cursor = page.next
      if (cursor === null) break
      if (cursors.has(cursor)) throw new Error('The Marketplace repeated a directory page.')
      cursors.add(cursor)
    } while (cursor)

    for (const id of this.workflowSummaries.keys()) {
      if (!byId.has(id)) this.workflowSummaries.delete(id)
    }
    const listings = [...byId.values()].sort(
      (a, b) => Number(b.official) - Number(a.official) || b.installs - a.installs,
    )
    const items: WorkflowCatalog['items'] = new Array(listings.length)
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < listings.length) {
        const index = next++
        const listing = listings[index]!
        items[index] = { ...itemOf(listing), workflow: await this.workflowSummary(listing) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, listings.length) }, worker))
    return { status: 'available', items }
  }

  private async workflowSummary(
    listing: Pick<MarketListing, 'id' | 'version'>,
  ): Promise<WorkflowSummary | null> {
    const { id, version } = listing
    const hit = this.workflowSummaries.get(id)
    if (hit?.version === version) return hit.summary
    const summary = this.readWorkflowVersion(id, version, false)
      .then(({ workflow }) => {
        if (!workflow) return null
        const { name, description, when, locales, steps } = workflow
        return {
          name,
          description,
          when,
          locales,
          steps: steps.map(
            ({
              id,
              name,
              by,
              youReview,
              mode,
              output,
              role,
              permission,
              allowedPaths,
              host,
              project,
            }) => ({
              id,
              name,
              by,
              youReview,
              ...(mode !== undefined ? { mode } : {}),
              ...(output !== undefined ? { output } : {}),
              ...(role !== undefined ? { role } : {}),
              ...(permission !== undefined ? { permission } : {}),
              ...(allowedPaths && allowedPaths.length > 0
                ? { allowedPaths: [...allowedPaths] }
                : {}),
              ...(host !== undefined ? { host } : {}),
              ...(project !== undefined ? { project } : {}),
            }),
          ),
        }
      })
      .catch((error: unknown) => {
        if (this.workflowSummaries.get(id)?.summary === summary) this.workflowSummaries.delete(id)
        if (error instanceof HostError && error.code === 'auth_required') throw error
        return null
      })
    this.workflowSummaries.set(id, { version, summary })
    return summary
  }

  /** A listing's page; nothing of its files is read. `textOnly` as for `directory`. */
  async listing(id: string, textOnly = false): Promise<CommunityListing> {
    const found = await this.read(id)
    if (found.state !== 'listed') return found
    let { listing } = found
    if (
      listing.kind === 'workflow' &&
      lacksAuthorText(listing.locales) &&
      VERSION.test(listing.version)
    ) {
      const cached = this.workflowSummaries.get(listing.id)
      if (cached?.version === listing.version) {
        const summary = await cached.summary.catch(() => null)
        const locales = workflowLocalesToMarket(summary?.locales)
        if (locales) listing = mergeCommunityLocales(listing, locales)
      }
    }
    const server = listing.kind === 'mcp-server' ? communityServer(listing, listing.server) : null
    let bundle: BundleRef | null = null
    if (listing.kind === 'mcp-server' && !server) {
      // Only the version's list of files is read: nothing is downloaded before Install.
      const version = await this.api(() =>
        this.deps.call({ kind: 'version', id: listing.id, version: listing.version }),
      )
      bundle = uploadedBundle(version.files) ?? urlBundle(listing.server)
    }
    if (textOnly) return { state: 'listed', listing, server, bundle }
    const icon = listing.kind === 'agent-plugin' ? await this.iconOf(listing.icon) : null
    const themeImage =
      listing.kind === 'theme' ? await this.themeImageOf(listing.theme?.image) : null
    const avatarPackPreviews =
      listing.kind === 'avatar-pack'
        ? await this.avatarPackPreviewsOf(listing.avatarPack)
        : undefined
    const botTemplateAvatar =
      listing.kind === 'bot-template' && listing.botTemplate?.avatar?.mode === 'static'
        ? await this.botTemplateAvatarOf({
            url: listing.botTemplate.avatar.idleUrl,
            type: listing.botTemplate.avatar.idleType,
            sha256: listing.botTemplate.avatar.idleSha256,
          })
        : null
    // Screenshots are fetched and checked like a theme's preview image; one that fails is left out.
    const screenshots = (
      await Promise.all((listing.screenshots ?? []).map((shot) => this.themeImageOf(shot)))
    ).filter((shot): shot is string => shot !== null)
    return {
      state: 'listed',
      listing,
      server,
      bundle,
      icon,
      ...(screenshots.length > 0 ? { screenshots } : {}),
      ...(themeImage !== null ? { themeImage } : {}),
      ...(avatarPackPreviews ? { avatarPackPreviews } : {}),
      ...(botTemplateAvatar ? { botTemplateAvatar } : {}),
    }
  }

  /** The listing a shared address names. Asked without the account; nothing is installed or counted. */
  async shared(address: string): Promise<MarketSharedListing> {
    if (!this.isCatalogEnabled()) {
      throw new HostError('auth_required', t('marketCommunity.signedOut'))
    }
    return this.api(() => this.deps.call({ kind: 'shared', address }))
  }

  /** Whether this Kettu is too old for a listing's current version, from its metadata or manifest. */
  async needs(id: string): Promise<CommunityNeeds> {
    const current = this.deps.appVersion ?? ''
    const listing = await this.listed(id)
    if (current === '') return { kettu: null, current }
    const fromListing = neededVersion(listing.minKettuVersion, current)
    if (fromListing !== null) return { kettu: fromListing, current }
    const name = needsFile(listing.kind)
    if (name === null) return { kettu: null, current }
    const { version } = listing
    const { files } = await this.api(() => this.deps.call({ kind: 'version', id, version }))
    const file = files.find((item) => item.path === name)
    if (!file || !Number.isInteger(file.size) || file.size < 0 || file.size > NEEDS_FILE_BYTES) {
      return { kettu: null, current }
    }
    let answer: MarketResults['file']
    try {
      answer = await this.api(() =>
        this.deps.call({
          kind: 'file',
          id,
          version,
          path: file.path,
          maxBytes: Math.min(file.size, NEEDS_FILE_BYTES),
        }),
      )
    } catch (error) {
      if (error instanceof HostError && error.code === 'invalid_params') {
        return { kettu: null, current }
      }
      throw error
    }
    const text = utf8(Buffer.from(answer.data, 'base64'))
    return { kettu: text === null ? null : neededKettu(listing.kind, text, current), current }
  }

  /**
   * A workflow listing's flow, for its page before it is added. Of its current version only
   * `workflow.yaml` is downloaded, checked against the size and SHA-256 the version lists and read
   * by the workflow format; nothing is written to the host and nothing counts as an install.
   */
  async workflow(id: string): Promise<CommunityWorkflow> {
    const listing = await this.listed(id)
    if (listing.kind !== 'workflow') throw refuse(t('marketCommunity.otherKind'))
    return this.readWorkflowVersion(listing.id, listing.version)
  }

  /**
   * The `workflow.yaml` of one version of a workflow listing, checked against the size and SHA-256
   * the version lists; null when the version has none that reads as text.
   */
  async workflowText(
    id: string,
    version: string,
    options?: { anonymousNotFoundAsAuth?: boolean },
  ): Promise<string | null> {
    if (!this.isCatalogEnabled()) {
      throw new HostError('auth_required', t('marketCommunity.signedOut'))
    }
    if (!LISTING_ID.test(id) || !VERSION.test(version)) {
      throw refuse(t('marketCommunity.notListing'))
    }
    const apiOptions = {
      anonymousNotFoundAsAuth: options?.anonymousNotFoundAsAuth ?? true,
    }
    const listed = await this.api(
      () => this.deps.call({ kind: 'version', id, version }),
      apiOptions,
    )
    checkFileList(listed.files)
    const file = listed.files.find((item) => item.path === WORKFLOW_FILE)
    if (!file) return null
    if (file.size > WORKFLOW_FILE_BYTES) throw refuse(t('marketCommunity.tooLarge'))
    const answer = await this.api(async () => {
      try {
        return await this.deps.call({
          kind: 'file',
          id,
          version,
          path: file.path,
          maxBytes: Math.min(file.size, WORKFLOW_FILE_BYTES),
        })
      } catch (error) {
        if (error instanceof MarketCallError && error.failure.code === 'too_large') {
          throw refuse(t('marketCommunity.mismatch', { path: file.path }))
        }
        throw error
      }
    }, apiOptions)
    const data = Buffer.from(answer.data, 'base64')
    if (!matches(file, data, answer.sha256)) {
      throw refuse(t('marketCommunity.mismatch', { path: file.path }))
    }
    return utf8(data)
  }

  /**
   * Adds one version of a workflow listing to the library, as `installWorkflow` adds the current
   * one, and counts it; the text is the one `workflowText` read and its caller checked.
   */
  async addWorkflowVersion(
    listing: { id: string; version: string; handle: string; slug: string; official: boolean },
    text: string,
  ): Promise<WorkflowEntry> {
    const { entry, updated } = await this.deps.installWorkflow(text, {
      kind: 'community',
      listingId: listing.id,
      version: listing.version,
      handle: listing.handle,
      slug: listing.slug,
      official: listing.official,
    })
    void this.count(listing.id, listing.version, updated ? 'update' : 'install')
    return entry
  }

  private async readWorkflowVersion(
    id: string,
    version: string,
    anonymousNotFoundAsAuth = true,
  ): Promise<CommunityWorkflow> {
    const text = await this.workflowText(id, version, { anonymousNotFoundAsAuth })
    if (text === null) return { version, workflow: null, problem: t('marketCommunity.noWorkflow') }
    const read = parseWorkflow(text, this.deps.log)
    return read.workflow
      ? { version, workflow: read.workflow, problem: null }
      : { version, workflow: null, problem: read.problems[0] ? problemText(read.problems[0]) : '' }
  }

  /**
   * A listing's current version, downloaded and checked: every path stays in its folder and
   * every file has the size and SHA-256 the version lists, or nothing comes back.
   */
  async download(
    id: string,
    kind: PublishableKind,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ listing: MarketListing; files: DownloadedFile[] }> {
    if (!isPublishableKind(kind)) throw refuse(t('marketCommunity.otherKind'))
    const listing = await this.listed(id)
    if (listing.kind !== kind) throw refuse(t('marketCommunity.otherKind'))
    const version = await this.api(
      () => this.deps.call({ kind: 'version', id: listing.id, version: listing.version }),
      { anonymousNotFoundAsAuth: true },
    )
    checkFileList(version.files, kind)
    const maxKindBytes = publishLimitsFor(kind).bytes
    const total = version.files.length
    const files: DownloadedFile[] = new Array<DownloadedFile>(total)
    let next = 0
    let done = 0
    let failed = false
    let reportedAt = 0
    let reportedDone = -1
    let progressTimer: ReturnType<typeof setTimeout> | null = null
    const clearProgressTimer = (): void => {
      if (progressTimer !== null) {
        clearTimeout(progressTimer)
        progressTimer = null
      }
    }
    const flushProgress = (): void => {
      clearProgressTimer()
      if (!onProgress || failed || total === 0 || done === reportedDone) return
      reportedAt = this.now()
      reportedDone = done
      onProgress(done, total)
    }
    const report = (force = false): void => {
      if (!onProgress || failed || total === 0) return
      const now = this.now()
      const elapsed = reportedAt > 0 ? now - reportedAt : PROGRESS_MS
      if (force || elapsed >= PROGRESS_MS) {
        flushProgress()
      } else if (progressTimer === null) {
        progressTimer = setTimeout(flushProgress, PROGRESS_MS - elapsed)
      }
    }
    report(true)
    const worker = async (): Promise<void> => {
      while (!failed && next < total) {
        const at = next++
        const file = version.files[at]!
        try {
          const answer = await this.api(
            async () => {
              try {
                return await this.deps.call({
                  kind: 'file',
                  id: listing.id,
                  version: listing.version,
                  path: file.path,
                  maxBytes: Math.min(file.size, maxKindBytes),
                })
              } catch (error) {
                if (error instanceof MarketCallError && error.failure.code === 'too_large') {
                  throw refuse(t('marketCommunity.mismatch', { path: file.path }))
                }
                throw error
              }
            },
            { anonymousNotFoundAsAuth: true },
          )
          if (failed) return
          const data = Buffer.from(answer.data, 'base64')
          if (!matches(file, data, answer.sha256)) {
            throw refuse(t('marketCommunity.mismatch', { path: file.path }))
          }
          files[at] = { path: file.path, data }
          done += 1
          report(done === total)
        } catch (error) {
          failed = true
          clearProgressTimer()
          throw error
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(DOWNLOAD_PARALLEL, total) }, worker))
    } finally {
      clearProgressTimer()
    }
    return { listing, files }
  }

  /** Downloads a plugin listing while reporting per-file progress events when a listener is attached. */
  downloadPlugin(
    id: string,
    emit?: (event: {
      type: 'market.pluginProgress'
      id: string
      done: number
      total: number
    }) => void,
  ): Promise<{ listing: MarketListing; files: DownloadedFile[] }> {
    return this.download(
      id,
      'agent-plugin',
      emit ? (done, total) => emit({ type: 'market.pluginProgress', id, done, total }) : undefined,
    )
  }

  /**
   * Adds a workflow listing's current version to the workflow library, or updates the one it has:
   * every file is checked before its `workflow.yaml` is read, and the library refuses one that does
   * not read. It waits there for the user's approval. `approve` approves one never approved, whose
   * flow chart the user saw on the listing's page; it never approves a new version of one approved
   * before, which waits beside it until the user approves it after comparing the two.
   */
  async installWorkflow(id: string, options?: { approve?: boolean }): Promise<WorkflowEntry> {
    const { listing, files } = await this.download(id, 'workflow')
    const file = files.find((item) => item.path === WORKFLOW_FILE)
    const text = file ? utf8(file.data) : null
    if (text === null) throw refuse(t('marketCommunity.noWorkflow'))
    const current = this.deps.appVersion ?? ''
    const needed =
      neededVersion(listing.minKettuVersion, current) ?? neededKettu('workflow', text, current)
    if (needed !== null) {
      throw refuse(t('marketCommunity.needsKettu', { needed, current }))
    }
    const entry = await this.addWorkflowVersion(listing, text)
    if (
      options?.approve &&
      entry.approval === 'pending' &&
      // The library may have kept a file of the user's own instead of the one just shown.
      entry.hash === workflowHash(text) &&
      this.deps.approveWorkflow &&
      entry.workflow &&
      entry.problems.length === 0
    ) {
      return this.deps.approveWorkflow(entry.id, entry.hash)
    }
    return entry
  }

  /** Where each item installed from the Kettu Marketplace stands with its listing. */
  async installed(refresh = false): Promise<CommunityInstalled> {
    const standings: Record<string, CommunityStanding> = {}
    if (!this.isCatalogEnabled()) return { plugins: [], standings }
    const themeIds = await readThemeMarketplaceIds(this.deps.userDataPath)
    const ids = [...new Set([...this.deps.kept(), ...themeIds])]
    if (ids.length === 0) return { plugins: [], standings }
    const pending: string[] = []
    for (const id of ids) {
      const hit = this.standings.get(id)
      if (hit && !refresh && this.now() - hit.at < STANDING_MS) {
        standings[id] = hit.standing
      } else {
        pending.push(id)
      }
    }
    if (pending.length === 0) return { plugins: [], standings }
    // Prefer the batch standings endpoint; fall back to per-listing queries on 404 or unsupported.
    let fallbackIds = pending
    try {
      const batch = await this.deps.call({ kind: 'standings', ids: pending })
      const now = this.now()
      const missing: string[] = []
      for (const id of pending) {
        const record = batch[id]
        if (record) {
          standings[id] = record
          this.standings.set(id, { at: now, standing: record })
        } else {
          missing.push(id)
        }
      }
      fallbackIds = missing
    } catch (error) {
      const unsupported =
        error instanceof MarketCallError &&
        (error.failure.status === 404 ||
          error.failure.status === 405 ||
          error.failure.code === 'not_found' ||
          error.failure.code === 'unexpected')
      if (!unsupported) {
        if (error instanceof MarketCallError && error.failure.code === 'signed_out') {
          return { plugins: [], standings }
        }
        // Fall back to individual queries on transient errors so per-item errors surface cleanly.
      }
    }
    if (fallbackIds.length > 0) {
      await Promise.all(
        fallbackIds.map(async (id) => {
          standings[id] = await this.standing(id, refresh)
        }),
      )
    }
    return { plugins: [], standings }
  }

  /** Counts an install or update of a version once; a failure is only logged. */
  async count(id: string, version: string | null, reason: 'install' | 'update'): Promise<void> {
    if (!version || !VERSION.test(version) || !this.deps.account()) return
    this.standings.delete(id)
    try {
      await this.deps.call({ kind: 'install', id, version, reason })
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not count an ${reason} of ${id} ${version}: ${(error as Error).message}`,
      )
    }
  }

  /**
   * Publishers, feedback, counts and tips. A failure is an answer: a client leaves out a part the
   * service has not, and says why another could not be read.
   */
  async people(call: MarketPeopleCall, textOnly = false): Promise<MarketPeopleAnswer> {
    if (!this.isCatalogEnabled()) {
      return {
        error: { code: 'catalog_off', status: null, message: t('marketCommunity.signedOut') },
      }
    }
    try {
      const result = await this.deps.call({ kind: 'people', call })
      if (call.do !== 'author') return { result } as MarketPeopleAnswer
      const { author, listings } = result as { author: MarketAuthor; listings: MarketListing[] }
      const shown = listings.filter(
        (listing) => listing.visibility === 'public' && listing.kind !== 'plugin',
      )
      return {
        result: {
          author,
          listings: await this.shown(shown.map(itemOf), textOnly),
        },
      }
    } catch (error) {
      if (error instanceof MarketCallError) return { error: error.failure }
      return { error: { code: 'failed', status: null, message: (error as Error).message } }
    }
  }

  /** Counts a connected server of the Registry or a skill of GitHub, once a day per account. */
  async countNamed(kind: MarketCountKind, name: string, how: 'connect' | 'install'): Promise<void> {
    if (!this.isCatalogEnabled() || !this.deps.account()) return
    // A service without counts answers 404, which is nothing to tell anyone.
    await this.people({ do: 'count', kind, name, how })
  }

  /** Sends a report of a listing, or of a plugin that has none, as the signed-in account. */
  async report(call: Extract<MarketCall, { kind: 'report' | 'plugin-report' }>): Promise<void> {
    const signedOut = () => new HostError('auth_required', t('marketCommunity.reportSignedOut'))
    if (!this.deps.account()) throw signedOut()
    try {
      await this.api(() => this.deps.call(call))
    } catch (error) {
      throw error instanceof HostError && error.code === 'auth_required' ? signedOut() : error
    }
  }

  private async standing(id: string, refresh: boolean): Promise<CommunityStanding> {
    const hit = this.standings.get(id)
    if (hit && !refresh && this.now() - hit.at < STANDING_MS) return hit.standing
    let standing: CommunityStanding
    try {
      const found = await this.read(id)
      standing =
        found.state === 'listed'
          ? {
              state: found.listing.visibility === 'unlisted' ? 'unlisted' : 'listed',
              current: found.listing.version,
              versions: found.listing.versions,
            }
          : found
    } catch (error) {
      return { state: 'unknown', error: (error as Error).message }
    }
    this.standings.set(id, { at: this.now(), standing })
    return standing
  }

  /** A listing the host may install, or why not. */
  private async listed(id: string): Promise<MarketListing> {
    const found = await this.read(id, !this.deps.account())
    if (found.state === 'listed') return found.listing
    throw new HostError(
      'not_found',
      found.state === 'taken-down' ? t('marketCommunity.takenDown') : t('marketCommunity.gone'),
    )
  }

  private async read(
    id: string,
    anonymousPrivateOrMissingAsAuth = false,
  ): Promise<{ state: 'listed'; listing: MarketListing } | { state: 'taken-down' | 'gone' }> {
    if (!this.isCatalogEnabled()) {
      throw new HostError('auth_required', t('marketCommunity.signedOut'))
    }
    if (!LISTING_ID.test(id)) throw refuse(t('marketCommunity.notListing'))
    let listing: MarketListing
    try {
      listing = await this.deps.call({ kind: 'listing', id })
    } catch (error) {
      if (error instanceof MarketCallError) {
        if (error.failure.code === 'taken_down') return { state: 'taken-down' }
        if (error.failure.code === 'not_found' || error.failure.status === 404) {
          if (anonymousPrivateOrMissingAsAuth) {
            throw new HostError('auth_required', t('marketCommunity.signedOut'))
          }
          return { state: 'gone' }
        }
      }
      throw this.failure(error)
    }
    if (listing.id !== id || listing.kind === 'plugin') {
      return { state: 'gone' }
    }
    // Another account's Only me listing never shows, whatever answered.
    if (!offered(listing)) {
      if (anonymousPrivateOrMissingAsAuth) {
        throw new HostError('auth_required', t('marketCommunity.signedOut'))
      }
      return { state: 'gone' }
    }
    return { state: 'listed', listing }
  }

  /** Runs an API call, its refusal given as the request's. */
  private async api<T>(
    run: () => Promise<T>,
    options?: { anonymousNotFoundAsAuth?: boolean },
  ): Promise<T> {
    try {
      return await run()
    } catch (error) {
      throw this.failure(error, options)
    }
  }

  private failure(error: unknown, options?: { anonymousNotFoundAsAuth?: boolean }): Error {
    if (error instanceof HostError) return error
    if (!(error instanceof MarketCallError)) return error as Error
    const { code, status, message } = error.failure
    if (
      code === 'signed_out' ||
      code === 'unauthorized' ||
      status === 401 ||
      (options?.anonymousNotFoundAsAuth &&
        !this.deps.account() &&
        (code === 'not_found' || status === 404))
    ) {
      return new HostError('auth_required', t('marketCommunity.signedOut'))
    }
    if (code === 'taken_down') return new HostError('not_found', t('marketCommunity.takenDown'))
    if (code === 'withdrawn') return new HostError('conflict', t('marketCommunity.withdrawn'))
    return new HostError('unavailable', t('marketCommunity.failed', { reason: message }))
  }
}
