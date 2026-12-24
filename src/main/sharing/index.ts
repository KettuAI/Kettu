// Publishing artifacts online: main holds the accounts, reads the version from the agent host, and
// talks to the target, so the renderer never names a URL and never sees a token. Pages go to
// Kettu's own sharing service with the host's Kettu account, or to the user's Cloudflare account.

import { readFile } from 'node:fs/promises'
import { ARTIFACT_ENTRY, isHtmlPath } from '@shared/artifact-files'
import { CANVAS_FILE } from '@shared/canvas-doc'
import {
  type ArtifactTypeInfo,
  type ArtifactTypeName,
  CONTENT_ENTRIES,
  VIEWER_PREFIX,
  viewerPage,
} from '@shared/artifact-types'
import { ARTIFACT_ID } from '@shared/artifacts'
import type { Locale } from '@shared/locale'
import { randomId } from '@shared/random-id'
import type {
  ArtifactBrief,
  ArtifactContentFile,
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
} from '@shared/host-control'
import {
  ACCESS_CODE_MAX,
  ACCESS_CODE_MIN,
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_TOKEN,
  parseAccessCode,
  SHARE_ACCESS,
  SHARING_TARGETS,
  shownAccess,
  widestAccess,
  type AutoBlock,
  type AutoPublish,
  type CloudflareAccountChoice,
  type ShareAccess,
  type SharingConnectResult,
  type SharingFailure,
  type SharingOpenResult,
  type SharingResult,
  type SharingStatus,
  type SharingTarget,
} from '@shared/sharing'
import { NotSignedIn } from '../account'
import { AccountNetworkError } from '../account/service'
import { canvasExportOf, type CanvasExportPlan } from '../artifacts/overview'
import { isInside } from '../artifacts/protocol'
import type { JsonFileFlushOptions } from '../json-file'
import { createLogger } from '../log'
import { planAuto, type AutoStep } from './auto'
import { bakePublishedDiagrams, type DiagramRasterizer } from './bake-diagrams'
import { accountSubdomain, Cloudflare, findAccounts, workerName, type Fetch } from './cloudflare'
import {
  KettuShare,
  SETTLE_TIMEOUT_MS,
  type KettuAccess as PageAccess,
  type KettuPage,
} from './kettu'
import { pageHeaders, withMeta } from './page'
import {
  PublishRollbackError,
  SharingError,
  type PageFile,
  type Published,
  type SharingProvider,
} from './provider'
import {
  KETTU_PAGE,
  pagesToForget,
  pagesToUnpublish,
  samePublishedPage,
  SharingStore,
  type AutoState,
  type PublishedPage,
  type TokenCipher,
} from './store'
import { findPublished, SETTLED_AFTER_MS, type UnansweredPublish } from './unanswered'

const log = createLogger('sharing')

/** What main needs from the agent host: the version's files and every artifact it has. */
export interface SharingHost {
  content(id: string, version: number | null): Promise<ArtifactContentResult>
  /** Every artifact, Recently deleted included; null when the host cannot say. */
  artifacts(): Promise<ArtifactBrief[] | null>
  /** Persists Kettu account ownership onto an unowned local artifact once published to Kettu. */
  claimOwner?(id: string, accountId: string): void
  /** Resolves embedded diagrams of a document or slide version for static baking on publish. */
  embeddedDiagrams?(id: string, version: number | null): Promise<ArtifactEmbeddedDiagramsResult>
}

export interface ViewerFile {
  path: string
  file: string
}

/** The Kettu account the host is signed in to, which publishes to Kettu. */
export interface KettuAccess {
  /** The sharing API's base, the account service's: `<base>/api/v1/shares`. */
  base: string
  /** The signed-in account; null when signed out. */
  account(): { id: string; email: string } | null
  /**
   * Runs `call` with the account's access token, refreshed and tried once more when the service
   * refuses it; throws `NotSignedIn` when signed out.
   */
  withToken<T>(call: (token: string) => Promise<T>): Promise<T>
}

export interface SharingDeps {
  userDataPath: string
  /** `artifacts/content/` in the data folder. */
  contentDir: string
  host: SharingHost
  kettu: KettuAccess
  cipher: TokenCipher
  /** Whether the system can encrypt the token; false on a machine without a secret store. */
  encryptionAvailable(): Promise<boolean>
  /** Whether the token would be stored without the system's encryption, as on Linux. */
  plainText(): boolean
  fetch: Fetch
  /** Sends what makes a new page, which must never be sent again by itself; else `fetch`. */
  create?: Fetch
  random?(size: number): Buffer
  now?(): number
  /** Told of every change, for the windows; no token is part of the status. */
  changed?(status: SharingStatus): void
  /**
   * The files of a type's viewer by their paths under the viewers' folder, with the grammars of
   * the code languages its content names, which a typed artifact's page publishes with its
   * content; none without them.
   */
  viewerFiles?(type: ArtifactTypeName, languages: readonly string[]): Promise<ViewerFile[]>
  /** The language a published type viewer speaks. */
  locale?(): Locale
  /** Pre-loaded store, if already opened; loaded from `userDataPath` when omitted. */
  store?: SharingStore
  /** Rasterizes an embedded diagram SVG to PNG bytes for static published copies. */
  rasterizeDiagram?: DiagramRasterizer
}

type Failed = Extract<SharingResult, { failed: SharingFailure }>

function failed(failure: SharingFailure, message: string | null = null): Failed {
  return { failed: failure, message }
}

/** An artifact id and a version number from the renderer, checked. */
function target(id: unknown, version: unknown): { id: string; version: number } | null {
  if (typeof id !== 'string' || !ARTIFACT_ID.test(id)) return null
  if (!Number.isSafeInteger(version) || (version as number) < 1 || (version as number) > 1e9) {
    return null
  }
  return { id, version: version as number }
}

function isTarget(value: unknown): value is SharingTarget {
  return SHARING_TARGETS.includes(value as SharingTarget)
}

function isAccess(value: unknown): value is ShareAccess {
  return SHARE_ACCESS.includes(value as ShareAccess)
}

function isArtifactId(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_ID.test(value)
}

function optionalCode(
  rawCode: unknown,
  target: SharingTarget,
  access: ShareAccess,
): { ok: true; code: string | undefined } | { ok: false; error: Failed } {
  if (rawCode === undefined || rawCode === null) return { ok: true, code: undefined }
  if (target !== 'kettu' || access !== 'code') {
    return {
      ok: false,
      error: failed('invalid_code', 'An access code can only be set for a code-protected page.'),
    }
  }
  const parsed = parseAccessCode(rawCode)
  if (parsed === null) {
    return {
      ok: false,
      error: failed(
        'invalid_code',
        `Access code must be ${ACCESS_CODE_MIN} to ${ACCESS_CODE_MAX} ASCII letters or numbers.`,
      ),
    }
  }
  return { ok: true, code: parsed }
}

/** The page without the note that a change to it is unanswered. */
function confirmed(page: PublishedPage): PublishedPage {
  const rest = { ...page }
  delete rest.unconfirmed
  return rest
}

/** Whether the page the service lists has the change made to it that got no answer. */
function isApplied(
  before: PublishedPage,
  now: PublishedPage,
  change: { access?: ShareAccess; code?: string; newCode?: true },
): boolean {
  if (change.access !== undefined && now.access !== change.access) return false
  if (change.code !== undefined && now.code !== change.code) return false
  return !change.newCode || (now.code !== null && now.code !== before.code)
}

/** How long changes are gathered before the artifacts are looked at again. */
const AUTO_SETTLE_MS = 1_000
/** When to try again after the service refused for too many publishes, or could not be reached. */
const AUTO_LIMITED_RETRY_MS = 5 * 60_000
const AUTO_OFFLINE_RETRY_MS = 60_000

/** An artifact version left out of automatic publishing, until it changes or there is room. */
interface Skipped {
  version: number
  /** Shown to the user; null for a reason that is not. */
  reason: AutoBlock | null
}

/** The Kettu account's storage as the service last said, for the account it answered for. */
interface Storage {
  accountId: string
  used: number
  limit: number
}

/**
 * The published artifacts, their accounts, and the calls the renderer's sharing channels make.
 * Publishing is the user's own action: no agent reaches these calls.
 */
export class Sharing {
  private reconciling: Promise<void> | null = null
  private storage: Storage | null = null
  /** The Kettu account the status was last made for, to notice another one signing in. */
  private kettuSeen: string | null = null
  /** Incremented whenever the signed-in Kettu account changes, invalidating in-flight listings. */
  private kettuEpoch = 0
  /** Monotonic sequence for Kettu listings so older snapshots never overwrite newer ones. */
  private kettuListSeq = 0
  private kettuListAppliedSeq = 0
  /** The last listing of the Kettu pages failed. */
  private kettuUnreached = false
  /** Kettu pages, by `${accountId}:${ref}`, that take no access code for now after too many wrong ones. */
  private readonly locked = new Set<string>()
  private autoTimer: NodeJS.Timeout | null = null
  private autoDue = 0
  private autoRunning = false
  private autoAgain = false
  /** Something waits for the one-time notice before it is uploaded. */
  private autoHeld = false
  private readonly skipped = new Map<string, Skipped>()
  /** Latest Kettu owner id reported by the host for each artifact, null for unowned local ones. */
  private readonly artifactOwners = new Map<string, string | null>()
  /** Why counting visitors last failed, so a poll that keeps failing logs it once. */
  private visitorsFailed: string | null = null
  /** Cloudflare Worker names currently being published or cleaned up, to avoid concurrent races. */
  private readonly activeWorkers = new Set<string>()
  /** Serializes mutating operations per artifact so concurrent calls never race or orphan pages. */
  private readonly artifactLocks = new Map<string, Promise<void>>()
  /** Monotonic counter bumped whenever a local per-artifact mutation commits to the store. */
  private mutationSeq = 0
  /** Latest committed mutation sequence per artifact so stale listings never revert newer state. */
  private readonly artifactMutatedSeq = new Map<string, number>()

  /** The Kettu account's pages as last listed, for the account they were listed for. */
  private listed: { accountId: string; pages: KettuPage[] } | null = null
  /** First publishes to Kettu whose request is under way, by their own id. */
  private readonly sending = new Set<string>()
  /** When a first publish's answer was lost, by its own id; one from before a restart, at launch. */
  private readonly lostAt = new Map<string, number>()

  private constructor(
    private readonly deps: SharingDeps,
    private readonly store: SharingStore,
  ) {
    this.kettuSeen = deps.kettu.account()?.id ?? null
    for (const sent of store.unanswered()) this.lostAt.set(sent.publishId, this.now())
    this.autoState()
  }

  static async load(deps: SharingDeps): Promise<Sharing> {
    return new Sharing(
      deps,
      deps.store ?? (await SharingStore.load(deps.userDataPath, deps.cipher)),
    )
  }

  /** The Kettu account owning the underlying artifact of `page`, or null when unowned local. */
  private pageOwner(page: PublishedPage): string | null {
    if (page.target === 'kettu') return page.accountId
    if (this.artifactOwners.has(page.id)) return this.artifactOwners.get(page.id) ?? null
    return page.ownerAccountId ?? null
  }

  /** Whether `page` is visible and manageable under the currently signed-in Kettu account. */
  private isPageVisible(page: PublishedPage): boolean {
    const owner = this.pageOwner(page)
    if (owner === null) return true
    const current = this.deps.kettu.account()?.id ?? null
    return current !== null && owner === current
  }

  /** Updates cached artifact ownership from the host; true when any published page's visibility changed. */
  private recordArtifactOwners(artifacts: readonly ArtifactBrief[]): boolean {
    const before = new Map(
      this.store.published().map((page) => [page.id, this.isPageVisible(page)]),
    )
    for (const artifact of artifacts) {
      if (artifact.ownerAccountId !== undefined) {
        this.artifactOwners.set(artifact.id, artifact.ownerAccountId)
      }
    }
    return this.store.published().some((page) => before.get(page.id) !== this.isPageVisible(page))
  }

  /** What the interface shows; the tokens stay in main. */
  status(): SharingStatus {
    const cloudflare = this.store.account()
    const kettu = this.deps.kettu.account()
    const storage = kettu && this.storage?.accountId === kettu.id ? this.storage : null
    const unanswered = this.store
      .unanswered()
      .filter((sent) => !this.sending.has(sent.publishId))
      .map((sent) => ({
        id: sent.id,
        access: sent.access,
        otherAccount: sent.accountId !== kettu?.id,
        ...(sent.unmatched ? { unmatched: true as const } : {}),
      }))
    const unlinked = this.unlinkedPages().map((page) => ({
      ref: page.id,
      url: page.url,
      access: page.access,
      createdAt: page.createdAt,
    }))
    return {
      kettu: {
        account: kettu ? { email: kettu.email } : null,
        storage: storage ? { used: storage.used, limit: storage.limit } : null,
        ...(kettu && this.kettuUnreached ? { unreached: true as const } : {}),
      },
      cloudflare: cloudflare
        ? {
            accountId: cloudflare.accountId,
            subdomain: cloudflare.subdomain,
            plainText: cloudflare.plainText,
          }
        : null,
      auto: this.autoStatus(),
      published: this.store
        .published()
        .filter((page) => this.isPageVisible(page))
        .map((page) => {
          const owner = page.target === 'kettu' ? kettu?.id : cloudflare?.accountId
          const otherAccount = page.accountId !== owner
          return {
            id: page.id,
            url: page.url,
            version: page.version,
            publishedAt: page.publishedAt,
            target: page.target,
            otherAccount,
            accountEmail: otherAccount ? page.accountEmail : null,
            access: page.access,
            code: page.code,
            codeLocked: this.isLocked(page),
            ...(page.unconfirmed ? { unconfirmed: page.unconfirmed } : {}),
          }
        }),
      ...(unanswered.length > 0 ? { unanswered } : {}),
      ...(unlinked.length > 0 ? { unlinked } : {}),
    }
  }

  /**
   * The Kettu account signed in, out or changed: the status follows, and a newly signed-in
   * account's pages and storage are read.
   */
  kettuChanged(): void {
    const id = this.deps.kettu.account()?.id ?? null
    if (id === this.kettuSeen) return
    this.kettuSeen = id
    this.kettuEpoch++
    this.kettuListAppliedSeq = ++this.kettuListSeq
    this.storage = null
    this.listed = null
    this.kettuUnreached = false
    this.skipped.clear()
    this.autoHeld = false
    this.followAccount(id)
    this.deps.changed?.(this.status())
    if (id !== null) void this.refresh().then(() => this.scheduleAuto())
  }

  /**
   * Reads the Kettu account's pages, as the share panel and Settings › Sharing do when they show:
   * the addresses the service gives now, the pages it no longer has, and the storage.
   */
  async refresh(): Promise<SharingStatus> {
    const unreached = this.kettuUnreached
    let changed = false
    try {
      if (await this.listKettu()) changed = true
      if (await this.listOnceSettled()) changed = true
    } catch (error) {
      log.warn(`Could not list the pages published to Kettu: ${(error as Error).message}`)
    }
    if (this.kettuUnreached !== unreached) changed = true
    const cloudflare = this.owner('cloudflare')
    if (cloudflare) {
      if (await this.drainPendingCleanups(cloudflare.id)) changed = true
    }
    if (changed) this.deps.changed?.(this.status())
    return this.status()
  }

  /**
   * Checks the token with Cloudflare and keeps the account it reaches. With an account ID it reads
   * that account alone; without one it answers with the accounts when the token reaches several,
   * since choosing one is the user's.
   */
  async connect(rawToken: unknown, rawAccountId: unknown): Promise<SharingConnectResult> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : ''
    if (!CLOUDFLARE_TOKEN.test(token)) return failed('failed', 'The API token is not valid.')
    let accountId: string | null = null
    if (rawAccountId !== null) {
      accountId = typeof rawAccountId === 'string' ? rawAccountId.trim().toLowerCase() : ''
      if (!CLOUDFLARE_ACCOUNT_ID.test(accountId)) {
        return failed('failed', 'The account ID must be 32 hexadecimal characters.')
      }
    }
    try {
      if (!(await this.deps.encryptionAvailable())) {
        return failed('encryption', 'This system cannot encrypt the token.')
      }
      if (accountId !== null) {
        const subdomain = await accountSubdomain(this.deps.fetch, token, accountId)
        if (subdomain === null) {
          return failed('no_subdomain', 'The account has no workers.dev subdomain.')
        }
        return await this.keep(accountId, subdomain, token)
      }
      const accounts = await findAccounts(this.deps.fetch, token)
      if (accounts.length === 0) {
        return failed('invalid_token', 'The token reaches no account it can publish to.')
      }
      if (accounts.length > 1) return { accounts }
      const [only] = accounts as [CloudflareAccountChoice]
      if (only.subdomain === null) {
        return failed('no_subdomain', 'The account has no workers.dev subdomain.')
      }
      return await this.keep(only.id, only.subdomain, token)
    } catch (error) {
      return this.failure(error)
    }
  }

  private async keep(accountId: string, subdomain: string, token: string): Promise<SharingResult> {
    await this.store.connect(accountId, subdomain, token, this.deps.plainText())
    await this.drainPendingCleanups(accountId)
    return this.report()
  }

  /** Forgets the Cloudflare account and its token; published pages stay as they are. */
  remove(): SharingStatus {
    this.store.removeAccount()
    const status = this.status()
    this.deps.changed?.(status)
    return status
  }

  /** Returns the decrypted Cloudflare API token for E2EE secrets sync, or null when disconnected. */
  async cloudflareToken(): Promise<string | null> {
    return this.store.token()
  }

  /** Applies a Cloudflare API token received from E2EE secrets sync (or disconnects on null). */
  async applySyncedCloudflareToken(token: string | null): Promise<void> {
    const trimmed = typeof token === 'string' ? token.trim() : ''
    if (!trimmed) {
      if (this.store.account()) this.remove()
      return
    }
    const existing = this.store.account()
    const currentToken = existing ? await this.store.token().catch(() => null) : null
    if (currentToken === trimmed) return
    const result = await this.connect(trimmed, null)
    if ('accounts' in result) {
      const preferred =
        (existing
          ? result.accounts.find((acc) => acc.id === existing.accountId && acc.subdomain !== null)
          : undefined) ?? result.accounts.find((acc) => acc.subdomain !== null)
      if (preferred?.subdomain) {
        await this.keep(preferred.id, preferred.subdomain, trimmed)
        return
      }
      throw new Error('Synced Cloudflare token matched accounts with no workers.dev subdomain')
    }
    if ('failed' in result) {
      throw new Error(result.message ?? result.failed)
    }
  }

  /**
   * Publishes a version at a new URL of the target, Kettu unless another is named, at the level
   * asked for where the target has levels; publishing an already published artifact updates it
   * where it lives, applying the requested Kettu level when targeting Kettu.
   */
  async publish(
    rawId: unknown,
    rawVersion: unknown,
    rawTarget: unknown,
    rawAccess: unknown,
    rawCode?: unknown,
  ): Promise<SharingResult> {
    const wanted = target(rawId, rawVersion)
    if (!wanted) return failed('failed', 'Not an artifact id and version.')
    if (!isTarget(rawTarget)) return failed('failed', 'Not a place to publish to.')
    if (!isAccess(rawAccess)) return failed('failed', 'Not a level a page can have.')
    const parsedCode = optionalCode(rawCode, rawTarget, rawAccess)
    if (!parsedCode.ok) return parsedCode.error
    return this.withArtifactLock(wanted.id, () =>
      this.publishLocked(wanted.id, wanted.version, rawTarget, rawAccess, parsedCode.code),
    )
  }

  /** Replaces the page at its URL with a later version; the earlier one stays reachable nowhere. */
  async update(rawId: unknown, rawVersion: unknown): Promise<SharingResult> {
    const wanted = target(rawId, rawVersion)
    if (!wanted) return failed('failed', 'Not an artifact id and version.')
    return this.withArtifactLock(wanted.id, () => {
      const page = this.store.page(wanted.id)
      if (!page || !this.isPageVisible(page)) {
        return Promise.resolve(failed('not_found', 'This artifact is not published.'))
      }
      return this.deploy(page, wanted.version)
    })
  }

  /** Changes who can open a Kettu page, optionally setting a custom access code at the same time. */
  async setAccess(rawId: unknown, rawAccess: unknown, rawCode?: unknown): Promise<SharingResult> {
    if (!isAccess(rawAccess)) return failed('failed', 'Not a level a page can have.')
    const parsedCode = optionalCode(rawCode, 'kettu', rawAccess)
    if (!parsedCode.ok) return parsedCode.error
    return this.changeAccess(rawId, {
      access: rawAccess,
      ...(parsedCode.code !== undefined ? { code: parsedCode.code } : {}),
    })
  }

  /** Sets a custom 4–16 character alphanumeric access code on a code-protected Kettu page. */
  async setCode(rawId: unknown, rawCode: unknown): Promise<SharingResult> {
    const code = parseAccessCode(rawCode)
    if (code === null) {
      return failed(
        'invalid_code',
        `Access code must be ${ACCESS_CODE_MIN} to ${ACCESS_CODE_MAX} ASCII letters or numbers.`,
      )
    }
    return this.changeAccess(rawId, { code })
  }

  /** Draws a Kettu page a new access code; whoever used the old one must enter the new one. */
  async newCode(rawId: unknown): Promise<SharingResult> {
    return this.changeAccess(rawId, { newCode: true })
  }

  /**
   * An address that opens the page in a browser: for the publisher's own Kettu page that is not
   * public, a one-time one that needs neither its code nor a sign-in; else the page's own.
   */
  async openLink(rawId: unknown): Promise<SharingOpenResult> {
    if (!isArtifactId(rawId)) return failed('failed', 'Not an artifact id.')
    const page = this.store.page(rawId)
    if (!page || !this.isPageVisible(page)) {
      return failed('not_found', 'This artifact is not published.')
    }
    if (page.target !== 'kettu' || page.access === 'public') return { url: page.url }
    try {
      return {
        url: await this.atKettu(page.accountId, (share) => share.openLink(page.ref, page.url)),
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * How many people look at the artifact's page on Kettu now; null when it has none there or the
   * service cannot say, which the log notes once until it can again.
   */
  async visitors(rawId: unknown): Promise<number | null> {
    if (!isArtifactId(rawId)) return null
    const page = this.store.page(rawId)
    if (!page || page.target !== 'kettu' || !this.isPageVisible(page)) return null
    try {
      const counts = await this.atKettu(page.accountId, (share) => share.visitors([page.ref]))
      this.visitorsFailed = null
      return counts.get(page.ref) ?? null
    } catch (error) {
      const message = (error as Error).message
      if (this.visitorsFailed !== message) log.warn(`Could not count a page's visitors: ${message}`)
      this.visitorsFailed = message
      return null
    }
  }

  /** Takes the page down where it lives, so the URL stops working; one already gone is done. */
  async unpublish(rawId: unknown): Promise<SharingResult> {
    if (!isArtifactId(rawId)) return failed('failed', 'Not an artifact id.')
    return this.withArtifactLock(rawId, async () => {
      if (!this.store.page(rawId) && this.store.unanswered().some(({ id }) => id === rawId)) {
        const result = await this.findToStop(rawId)
        if (result) return result
      }
      const page = this.store.page(rawId)
      if (!page) {
        const cloudflare = this.owner('cloudflare')
        if (cloudflare) {
          try {
            if (
              await this.drainPendingCleanups(cloudflare.id, {
                artifactId: rawId,
                throwOnFailure: true,
              })
            ) {
              return this.report()
            }
          } catch (error) {
            return this.failure(error)
          }
        }
        return { status: this.status() }
      }
      if (!this.isPageVisible(page)) {
        return failed('not_found', 'This artifact is not published.')
      }
      try {
        await this.takeDown(page)
        // Already forgotten when a listing, after a lost answer, said the service has it no longer.
        if (this.store.page(page.id) && !this.store.forget(page)) return { status: this.status() }
        this.clearLocked(page)
        this.markMutated(page.id)
        this.decline(page.id)
        const result = await this.changedAt(page.target, page.id)
        // The room it freed may let an artifact that was too much before go up.
        this.scheduleAuto()
        return result
      } catch (error) {
        return this.changeFailure(page, error)
      }
    })
  }

  /** An address that opens a page no artifact here is known to have, as `openLink` does. */
  async openPage(rawRef: unknown): Promise<SharingOpenResult> {
    const page = this.unlinkedPage(rawRef)
    if (!page) return failed('not_found', 'No such page.')
    if (page.access === 'public') return { url: page.url }
    try {
      return {
        url: await this.atKettu(page.accountId, (share) => share.openLink(page.id, page.url)),
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** Takes down a page no artifact here is known to have, which only the user asks for. */
  async stopPage(rawRef: unknown): Promise<SharingResult> {
    const page = this.unlinkedPage(rawRef)
    if (!page) return failed('not_found', 'No such page.')
    try {
      await this.atKettu(page.accountId, (share) => share.unpublish(page.id))
    } catch (error) {
      // Its answer may be all that was lost, which the account's pages tell.
      const uncertain = error instanceof SharingError && error.uncertain
      const read = uncertain && (await this.tryListing())
      if (!read || this.unlinkedPage(rawRef)) {
        this.deps.changed?.(this.status())
        return this.failure(error)
      }
      return this.report()
    }
    this.unlist(page.accountId, page.id)
    return this.changedAt('kettu')
  }

  /**
   * The switch for publishing to Kettu on its own, and the answer to the one-time notice: on counts
   * as that answer only while the notice shows, so the switch alone never lets an upload through.
   */
  setAuto(raw: unknown): SharingResult {
    if (typeof raw !== 'boolean') return failed('failed', 'Not a switch position.')
    const auto = this.autoState()
    const owner = this.deps.kettu.account()
    // Switching on starts from now: what was made while it was off is not published.
    const restart = raw && !auto.enabled
    const answered = raw && this.autoStatus().notice
    this.store.setAuto({
      ...auto,
      enabled: raw,
      confirmed: auto.confirmed || answered,
      chosen: true,
      ...(restart ? { since: owner ? this.now() : null, accountId: owner?.id ?? null } : {}),
    })
    this.skipped.clear()
    this.autoHeld = false
    const status = this.status()
    this.deps.changed?.(status)
    if (raw) this.scheduleAuto(0)
    return { status }
  }

  /** The host made, changed, deleted or restored an artifact. */
  artifactsChanged(): void {
    this.scheduleAuto()
  }

  /**
   * At launch and after a host restart: takes down the pages whose artifact the host no longer has,
   * and forgets the ones their target no longer has. A failure leaves the entry for the next launch.
   */
  reconcile(): Promise<void> {
    this.reconciling ??= this.doReconcile()
      .catch((error: unknown) =>
        log.warn(`Could not reconcile published artifacts: ${(error as Error).message}`),
      )
      .finally(() => {
        this.reconciling = null
      })
    return this.reconciling
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    return this.store.flush(options)
  }

  /**
   * The state of automatic publishing, off until the user turns it on. One left on by the earlier
   * default and never answered uploaded nothing, and is off too.
   */
  private autoState(): AutoState {
    const existing = this.store.auto()
    if (existing && (!existing.enabled || existing.confirmed || existing.chosen)) return existing
    const owner = this.deps.kettu.account()
    const started: AutoState = existing
      ? { ...existing, enabled: false }
      : {
          enabled: false,
          confirmed: false,
          chosen: false,
          since: owner ? this.now() : null,
          accountId: owner?.id ?? null,
          declined: [],
        }
    this.store.setAuto(started)
    return started
  }

  private autoStatus(): AutoPublish {
    const auto = this.autoState()
    const blocked: AutoPublish['blocked'] = []
    for (const [id, entry] of this.skipped) {
      if (entry.reason !== null) blocked.push({ id, reason: entry.reason })
    }
    return {
      enabled: auto.enabled,
      notice: auto.enabled && !auto.confirmed && this.autoHeld,
      blocked,
    }
  }

  /**
   * A Kettu account signed in or out. Signing out stops what is published on its own, and signing in
   * starts from now, so what was made in between is not published; the account that was signed in
   * before keeps its cutoff, as when the app starts and restores it.
   */
  private followAccount(id: string | null): void {
    const auto = this.autoState()
    if (id === null) {
      if (auto.since !== null) this.store.setAuto({ ...auto, since: null })
      return
    }
    if (auto.since === null || auto.accountId !== id) {
      this.store.setAuto({ ...auto, since: this.now(), accountId: id })
    }
  }

  /** The user took the page down: it is not published on its own again. */
  private decline(id: string): void {
    const auto = this.autoState()
    if (auto.declined.includes(id)) return
    this.store.setAuto({ ...auto, declined: [...auto.declined, id] })
  }

  /** The user published it by hand, so it is no longer left out. */
  private undecline(id: string): void {
    const auto = this.autoState()
    if (!auto.declined.includes(id)) return
    this.store.setAuto({ ...auto, declined: auto.declined.filter((entry) => entry !== id) })
  }

  /** Looks at the artifacts once the changes have settled, or sooner than a pending look if asked. */
  private scheduleAuto(delay: number = AUTO_SETTLE_MS): void {
    const due = this.now() + delay
    if (this.autoTimer && this.autoDue <= due) return
    if (this.autoTimer) clearTimeout(this.autoTimer)
    this.autoDue = due
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null
      void this.runAuto()
    }, delay)
    this.autoTimer.unref()
  }

  private async runAuto(): Promise<void> {
    if (this.autoRunning) {
      this.autoAgain = true
      return
    }
    this.autoRunning = true
    try {
      do {
        this.autoAgain = false
        await this.autoRound()
      } while (this.autoAgain)
    } catch (error) {
      log.warn(`Could not publish artifacts on its own: ${(error as Error).message}`)
    } finally {
      this.autoRunning = false
    }
  }

  private isSkipped(step: AutoStep): boolean {
    const entry = this.skipped.get(step.id)
    return entry !== undefined && entry.version >= step.version
  }

  /** One look at the artifacts: publishes the new ones and brings every page on Kettu up to date. */
  private async autoRound(): Promise<void> {
    const auto = this.autoState()
    const owner = this.deps.kettu.account()
    if (!auto.enabled || !owner) return
    const artifacts = await this.deps.host.artifacts()
    if (!artifacts) return
    const plan = planAuto({
      artifacts,
      pages: this.store.published(),
      auto,
      accountId: owner.id,
      now: this.now(),
    })
    const steps = plan.steps.filter((step) => !this.isSkipped(step))
    const held = steps.length > 0 && !auto.confirmed
    const before = this.autoStatusKey()
    this.autoHeld = held
    let retry = plan.wait
    if (!held) {
      for (const step of steps) {
        const current = this.autoState()
        if (!current.enabled || this.deps.kettu.account()?.id !== owner.id) break
        const result = await this.runAutoStep(step, owner.id)
        if (result === null) {
          if (!this.autoState().enabled || this.deps.kettu.account()?.id !== owner.id) break
          continue
        }
        if (!('failed' in result)) {
          this.skipped.delete(step.id)
          continue
        }
        const again = this.autoFailed(step, result.failed)
        if (again !== null) {
          retry = retry === null ? again : Math.min(retry, again)
        }
        if (again !== null || result.failed === 'signed_out' || result.failed === 'other_account') {
          break
        }
      }
    }
    if (this.autoStatusKey() !== before) this.deps.changed?.(this.status())
    if (retry !== null) this.scheduleAuto(Math.max(retry, AUTO_SETTLE_MS))
  }

  /** Runs `work` exclusively for `id`, queuing concurrent calls for the same artifact in FIFO order. */
  private async withArtifactLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.artifactLocks.get(id) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.artifactLocks.set(id, tail)
    await prev
    try {
      return await work()
    } finally {
      release()
      if (this.artifactLocks.get(id) === tail) {
        this.artifactLocks.delete(id)
      }
    }
  }

  private markMutated(id: string): void {
    this.artifactMutatedSeq.set(id, ++this.mutationSeq)
  }

  private async publishLocked(
    id: string,
    version: number,
    rawTarget: SharingTarget,
    rawAccess: ShareAccess,
    code?: string,
  ): Promise<SharingResult> {
    const page = this.store.page(id)
    if (page) {
      if (!this.isPageVisible(page)) return failed('not_found', 'This artifact is not published.')
      return this.publishExistingLocked(page, version, rawTarget, rawAccess, code)
    }
    const sent = this.store.unanswered().find((entry) => entry.id === id)
    // Not again until it is known what became of the last one.
    if (sent && !sent.unmatched) {
      if (sent.accountId !== this.deps.kettu.account()?.id) return failed('other_account')
      return failed('failed', 'The last publish is not confirmed yet.')
    }
    return this.createPageLocked(id, version, rawTarget, rawAccess, true, code)
  }

  private async publishExistingLocked(
    page: PublishedPage,
    version: number,
    rawTarget: SharingTarget,
    rawAccess: ShareAccess,
    code?: string,
  ): Promise<SharingResult> {
    const needsDeploy = page.version !== version
    const needsAccess =
      rawTarget === 'kettu' &&
      page.target === 'kettu' &&
      (page.access !== rawAccess || (code !== undefined && page.code !== code))
    let result: SharingResult | null = null
    if (needsDeploy) {
      result = await this.deploy(page, version)
      if ('failed' in result) return result
    } else {
      try {
        this.checkOwner(page.target, page.accountId)
      } catch (error) {
        return this.failure(error)
      }
    }
    const current = this.store.page(page.id)
    if (!current || !samePublishedPage(current, page)) return result ?? { status: this.status() }
    this.undecline(current.id)
    const clearedBlocked = this.skipped.delete(current.id)
    if (
      needsAccess &&
      (current.access !== rawAccess || (code !== undefined && current.code !== code))
    ) {
      return this.applyAccessLocked(current, {
        access: rawAccess,
        ...(code !== undefined ? { code } : {}),
      })
    }
    if (clearedBlocked) return this.report()
    return result ?? { status: this.status() }
  }

  private createPageLocked(
    id: string,
    version: number,
    rawTarget: SharingTarget,
    rawAccess: ShareAccess,
    manual: true,
    code?: string,
  ): Promise<SharingResult>
  private createPageLocked(
    id: string,
    version: number,
    rawTarget: SharingTarget,
    rawAccess: ShareAccess,
    manual: false,
    code?: string,
  ): Promise<SharingResult | null>
  private async createPageLocked(
    id: string,
    version: number,
    rawTarget: SharingTarget,
    rawAccess: ShareAccess,
    manual: boolean,
    code?: string,
  ): Promise<SharingResult | null> {
    const owner = this.owner(rawTarget)
    if (!owner) return failed(rawTarget === 'kettu' ? 'signed_out' : 'no_account')
    try {
      const content = await this.readFiles(id, version)
      if (!manual) {
        const auto = this.autoState()
        if (!auto.enabled || !auto.confirmed || auto.declined.includes(id)) return null
        if (this.deps.kettu.account()?.id !== owner.id) return failed('signed_out')
      }
      const commit = (published: Published): void => {
        if (rawTarget === 'kettu') {
          this.artifactOwners.set(id, owner.id)
          this.deps.host.claimOwner?.(id, owner.id)
        } else if (content.ownerAccountId !== undefined) {
          this.artifactOwners.set(id, content.ownerAccountId)
        }
        this.store.put({
          id,
          target: rawTarget,
          ref: published.ref,
          url: published.url,
          version: content.version,
          publishedAt: this.now(),
          accountId: owner.id,
          accountEmail: owner.email,
          ...(rawTarget === 'cloudflare' && content.ownerAccountId
            ? { ownerAccountId: content.ownerAccountId }
            : {}),
          // What the target says, which a service from before levels gives as public.
          access: published.access,
          code: published.code,
        })
        this.markMutated(id)
        if (manual) this.undecline(id)
        this.skipped.delete(id)
      }
      if (rawTarget === 'cloudflare') {
        await this.publishCloudflare(id, owner.id, content.files, commit)
      } else {
        const sent: UnansweredPublish = {
          id,
          publishId: randomId(),
          accountId: owner.id,
          accountEmail: owner.email,
          version: content.version,
          sentAt: this.now(),
          access: rawAccess,
          bytes: content.files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
          before:
            this.listed?.accountId === owner.id ? this.listed.pages.map((page) => page.id) : null,
        }
        await this.sendFirst(sent, async () =>
          commit(
            await this.atKettu(owner.id, (share) =>
              share.publish(content.files, pageHeaders(), rawAccess, code, sent.publishId),
            ),
          ),
        )
      }
      return await this.changedAt(rawTarget, id)
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * Sends a first publish, kept on disk from before it is sent, so that a page whose answer is lost
   * is never forgotten, over a restart either. It returns once the artifact's page is known, also
   * when only the account's pages tell it.
   */
  private async sendFirst(sent: UnansweredPublish, send: () => Promise<void>): Promise<void> {
    const earlier = this.store.unanswered().find((entry) => entry.id === sent.id)
    this.sending.add(sent.publishId)
    try {
      this.store.setUnanswered(sent)
      await this.store.flush()
      await send()
    } catch (error) {
      if (!(error instanceof SharingError && error.uncertain)) {
        // Refused or never sent: only what an earlier one may have left is still open.
        if (earlier) this.store.setUnanswered(earlier)
        else this.store.dropUnanswered(sent.publishId)
        throw error
      }
      this.sending.delete(sent.publishId)
      this.lostAt.set(sent.publishId, this.now())
      this.markMutated(sent.id)
      await this.tryListing(sent.id)
      if (this.store.page(sent.id)) return
      this.deps.changed?.(this.status())
      throw error
    } finally {
      this.sending.delete(sent.publishId)
    }
  }

  /** Reads the account's pages where failing to changes nothing; whether they could be read. */
  private async tryListing(activeArtifactId?: string): Promise<boolean> {
    try {
      await this.listKettu(activeArtifactId, true)
      return true
    } catch (error) {
      log.warn(`Could not list the pages published to Kettu: ${(error as Error).message}`)
      return false
    }
  }

  /**
   * Lists the pages once more when an answer was lost so shortly ago that its page may still turn
   * up, so that one check is enough to say.
   */
  private async listOnceSettled(activeArtifactId?: string): Promise<boolean> {
    const accountId = this.deps.kettu.account()?.id
    const left = this.store
      .unanswered()
      .filter((sent) => sent.accountId === accountId && !sent.unmatched)
      .filter((sent) => !this.sending.has(sent.publishId))
      .map((sent) => (this.lostAt.get(sent.publishId) ?? 0) + SETTLED_AFTER_MS - this.now())
    if (left.length === 0) return false
    const wait = Math.min(SETTLED_AFTER_MS, Math.max(0, ...left))
    await new Promise((resolve) => setTimeout(resolve, wait))
    return this.listKettu(activeArtifactId, activeArtifactId !== undefined)
  }

  /**
   * Looks for the page of a first publish without an answer, to stop it: null when it is the
   * artifact's page now, else what to answer.
   */
  private async findToStop(id: string): Promise<SharingResult | null> {
    const find = () => this.store.unanswered().find((entry) => entry.id === id)
    if (find()?.accountId !== this.deps.kettu.account()?.id) return failed('other_account')
    try {
      await this.listKettu(id, true)
      await this.listOnceSettled(id)
    } catch (error) {
      this.deps.changed?.(this.status())
      return this.failure(error)
    }
    if (this.store.page(id)) return null
    if (find()) {
      this.deps.changed?.(this.status())
      return failed('failed', 'Which page it is cannot be told.')
    }
    this.decline(id)
    return this.report()
  }

  /** The signed-in Kettu account's pages that no artifact here is known to have. */
  private unlinkedPages(): (KettuPage & { accountId: string })[] {
    const accountId = this.deps.kettu.account()?.id
    if (accountId === undefined || this.listed?.accountId !== accountId) return []
    const linked = this.linkedRefs(accountId)
    // One that turned up while a first publish is under way is most likely its page.
    const underWay = this.store.unanswered().filter((sent) => this.sending.has(sent.publishId))
    return this.listed.pages
      .filter((page) => !linked.has(page.id))
      .filter((page) => underWay.every((sent) => sent.before?.includes(page.id) !== false))
      .map((page) => ({ ...page, accountId }))
  }

  private unlinkedPage(ref: unknown): (KettuPage & { accountId: string }) | null {
    if (typeof ref !== 'string' || !KETTU_PAGE.test(ref)) return null
    return this.unlinkedPages().find((page) => page.id === ref) ?? null
  }

  private linkedRefs(accountId: string): Set<string> {
    const mine = this.store.published().filter((page) => page.target === 'kettu')
    return new Set(mine.filter((page) => page.accountId === accountId).map((page) => page.ref))
  }

  /** A page that was taken down is no longer among the listed ones. */
  private unlist(accountId: string, ref: string): void {
    if (this.listed?.accountId !== accountId) return
    this.listed = { accountId, pages: this.listed.pages.filter((page) => page.id !== ref) }
  }

  /**
   * Settles the first publishes without an answer from the pages just listed; whether any did. The
   * listing was asked for at `started`.
   */
  private async settleUnanswered(
    accountId: string,
    pages: readonly KettuPage[],
    started: number,
    seq: number,
    activeArtifactId?: string,
  ): Promise<boolean> {
    const all = this.store.unanswered().filter((sent) => sent.accountId === accountId)
    const free = (sent: UnansweredPublish): boolean =>
      !this.sending.has(sent.publishId) &&
      (this.artifactMutatedSeq.get(sent.id) ?? 0) <= seq &&
      (sent.id === activeArtifactId || !this.artifactLocks.has(sent.id))
    if (!all.some(free)) return false
    // An artifact deleted for good takes its page down with it, which nobody agreed to for a page
    // that was never shown; it stays among the unlinked ones instead.
    const artifacts = await this.deps.host.artifacts()
    const existing = new Set(artifacts?.map((artifact) => artifact.id))
    let changed = false
    for (const sent of all) {
      const now = this.store.unanswered().find((entry) => entry.publishId === sent.publishId)
      if (!now || !free(sent)) continue
      const others = all.filter((other) => other.publishId !== sent.publishId)
      const found = findPublished(sent, pages, this.linkedRefs(accountId), others)
      const settled = started - (this.lostAt.get(sent.publishId) ?? 0) >= SETTLED_AFTER_MS
      if (found.kind === 'found') {
        if (!artifacts) continue
        if (existing.has(sent.id)) this.link(sent, found.page)
        else this.store.dropUnanswered(sent.publishId)
      } else if (!settled || (found.kind === 'unclear' && sent.unmatched)) {
        continue
      } else if (found.kind === 'unclear') {
        this.store.setUnanswered({ ...sent, unmatched: true })
      } else {
        this.store.dropUnanswered(sent.publishId)
        this.scheduleAuto()
      }
      this.markMutated(sent.id)
      changed = true
    }
    return changed
  }

  /** The page a first publish without an answer made becomes its artifact's. */
  private link(sent: UnansweredPublish, page: KettuPage): void {
    this.artifactOwners.set(sent.id, sent.accountId)
    this.deps.host.claimOwner?.(sent.id, sent.accountId)
    this.store.put({
      id: sent.id,
      target: 'kettu',
      ref: page.id,
      url: page.url,
      version: sent.version,
      publishedAt: sent.sentAt,
      accountId: sent.accountId,
      accountEmail: sent.accountEmail,
      access: page.access,
      code: page.code,
    })
    this.undecline(sent.id)
    this.skipped.delete(sent.id)
    this.takeLocked({ accountId: sent.accountId, ref: page.id }, page)
  }

  /** Runs one planned automatic step under the artifact's lock, re-checking state before acting. */
  private runAutoStep(step: AutoStep, accountId: string): Promise<SharingResult | null> {
    return this.withArtifactLock(step.id, async () => {
      const current = this.autoState()
      if (!current.enabled || !current.confirmed) return null
      const owner = this.owner('kettu')
      if (!owner || owner.id !== accountId) return failed('signed_out')
      const page = this.store.page(step.id)
      if (page) {
        if (!this.isPageVisible(page)) return null
        if (page.target !== 'kettu' || page.accountId !== owner.id) {
          this.skipped.delete(step.id)
          return null
        }
        if (page.version >= step.version) {
          this.skipped.delete(step.id)
          return null
        }
        return this.deploy(page, step.version)
      }
      if (step.kind === 'update') return null
      if (current.declined.includes(step.id)) return null
      const sent = this.store.unanswered().find((entry) => entry.id === step.id)
      if (sent) {
        // Whether to publish again after a check that could not tell is the user's to say.
        if (sent.unmatched || sent.accountId !== owner.id) return null
        await this.tryListing(step.id)
        if (this.store.page(step.id)) return this.report()
        if (this.store.unanswered().some((entry) => entry.id === step.id)) return failed('network')
      }
      return this.createPageLocked(step.id, step.version, 'kettu', 'private', false)
    })
  }

  private autoStatusKey(): string {
    return JSON.stringify([
      this.autoHeld,
      [...this.skipped].map(([id, entry]) => [id, entry.reason]),
    ])
  }

  /**
   * Notes why a step failed. Returns after how long to try again when trying again may work; null
   * when it will not until the artifact changes or the account has room.
   */
  private autoFailed(step: AutoStep, failure: SharingFailure): number | null {
    if (failure === 'rate_limited') return AUTO_LIMITED_RETRY_MS
    if (failure === 'network' || failure === 'unavailable') return AUTO_OFFLINE_RETRY_MS
    if (failure === 'signed_out' || failure === 'other_account') return null
    const reason: AutoBlock | null =
      failure === 'storage_full' || failure === 'page_too_large' ? failure : null
    this.skipped.set(step.id, { version: step.version, reason })
    return null
  }

  private async changeAccess(
    rawId: unknown,
    change: { access?: ShareAccess; code?: string; newCode?: true },
  ): Promise<SharingResult> {
    if (!isArtifactId(rawId)) return failed('failed', 'Not an artifact id.')
    return this.withArtifactLock(rawId, () => {
      const page = this.store.page(rawId)
      if (!page || !this.isPageVisible(page)) {
        return Promise.resolve(failed('not_found', 'This artifact is not published.'))
      }
      if (page.target !== 'kettu') {
        return Promise.resolve(failed('failed', 'Pages on Cloudflare are always public.'))
      }
      if (change.code !== undefined && change.access === undefined && page.access !== 'code') {
        return Promise.resolve(
          failed('invalid_code', 'An access code can only be set for a code-protected page.'),
        )
      }
      return this.applyAccessLocked(page, change)
    })
  }

  private async applyAccessLocked(
    page: PublishedPage,
    change: { access?: ShareAccess; code?: string; newCode?: true },
  ): Promise<SharingResult> {
    this.expect(page, widestAccess(shownAccess(page), change.access ?? 'private'))
    try {
      const given = await this.atKettu(page.accountId, (share) => share.setAccess(page.ref, change))
      // Unpublished or replaced while the change was on its way: never clobber a newer record.
      const updated = this.store.updatePage(page, (current) => ({
        ...confirmed(current),
        access: given.access,
        code: given.code,
      }))
      if (!updated) return { status: this.status() }
      this.markMutated(page.id)
      this.takeLocked(page, given)
      return this.report()
    } catch (error) {
      const standing = await this.settle(page, error)
      if (standing === 'gone') {
        this.deps.changed?.(this.status())
        return failed('not_found')
      }
      const now = this.store.page(page.id)
      if (standing === 'known' && now && isApplied(page, now, change)) return this.report()
      this.deps.changed?.(this.status())
      return this.changeFailure(page, error)
    }
  }

  /** Why changing or stopping a page failed, and whether the page is certainly as it was. */
  private changeFailure(page: PublishedPage, error: unknown): Failed {
    const now = this.store.page(page.id)
    const unchanged = page.target === 'kettu' && now !== undefined && !now.unconfirmed
    return { ...this.failure(error), ...(unchanged ? { unchanged } : {}) }
  }

  /** Takes the page down; one that turns out to be gone after a lost answer counts as done. */
  private async takeDown(page: PublishedPage): Promise<void> {
    const kettu = page.target === 'kettu'
    if (kettu) this.expect(page, shownAccess(page))
    try {
      await this.at(page.target, page.accountId, (provider) => provider.unpublish(page.ref))
    } catch (error) {
      if (!kettu) throw error
      if ((await this.settle(page, error)) === 'gone') return
      this.deps.changed?.(this.status())
      throw error
    }
  }

  /**
   * Notes on disk that a change to a Kettu page is on its way, so that one whose answer is lost, or
   * that the app closes during, never leaves the page looking more private than it may be.
   */
  private expect(page: PublishedPage, access: ShareAccess): void {
    this.store.updatePage(page, (current) => ({ ...current, unconfirmed: access }))
    this.markMutated(page.id)
  }

  /**
   * After a change to a Kettu page failed: `known` when how the page stands is certain, `gone` when
   * the service no longer has it, and `unknown` while nobody can say, which its entry keeps.
   */
  private async settle(page: PublishedPage, error: unknown): Promise<'known' | 'gone' | 'unknown'> {
    const uncertain = error instanceof SharingError && error.uncertain
    const missing = error instanceof SharingError && error.failure === 'not_found'
    if (!uncertain && !missing) {
      // Refused or never sent: as it was before, a still earlier change without an answer included.
      this.store.updatePage(page, (current) => ({
        ...confirmed(current),
        ...(page.unconfirmed ? { unconfirmed: page.unconfirmed } : {}),
      }))
      this.markMutated(page.id)
      return page.unconfirmed ? 'unknown' : 'known'
    }
    try {
      await this.listKettu(page.id, true)
    } catch (listing) {
      log.warn(`Could not list the pages published to Kettu: ${(listing as Error).message}`)
    }
    const now = this.store.page(page.id)
    if (!now || !samePublishedPage(now, page)) return 'gone'
    return now.unconfirmed ? 'unknown' : 'known'
  }

  private lockKey(page: Pick<PublishedPage, 'accountId' | 'ref'>): string {
    return `${page.accountId}:${page.ref}`
  }

  private isLocked(page: Pick<PublishedPage, 'target' | 'accountId' | 'ref'>): boolean {
    return page.target === 'kettu' && this.locked.has(this.lockKey(page))
  }

  /** Nothing is kept of a page that is gone. */
  private clearLocked(page: Pick<PublishedPage, 'target' | 'accountId' | 'ref'>): void {
    if (page.target !== 'kettu') return
    this.locked.delete(this.lockKey(page))
    this.unlist(page.accountId, page.ref)
  }

  /** Whether the page's lock changed. */
  private takeLocked(page: Pick<PublishedPage, 'accountId' | 'ref'>, given: PageAccess): boolean {
    const key = this.lockKey(page)
    const locked = given.access === 'code' && given.codeLocked
    if (locked === this.locked.has(key)) return false
    if (locked) this.locked.add(key)
    else this.locked.delete(key)
    return true
  }

  private async deploy(page: PublishedPage, version: number): Promise<SharingResult> {
    let content: { files: PageFile[]; version: number }
    try {
      content = await this.readFiles(page.id, version)
    } catch (error) {
      return this.failure(error)
    }
    try {
      await this.at(page.target, page.accountId, (provider) =>
        provider.update(page.ref, content.files, pageHeaders()),
      )
      // Unpublished or replaced while the files were on their way: never clobber a newer record.
      const updated = this.store.updatePage(page, (current) => ({
        ...current,
        version: content.version,
        publishedAt: this.now(),
      }))
      if (!updated) return { status: this.status() }
      this.markMutated(page.id)
      return await this.changedAt(page.target, page.id)
    } catch (error) {
      if (error instanceof SharingError && error.failure === 'not_found') {
        // Deleted at the target, as in Cloudflare's dashboard; forget only if still the same page.
        if (this.store.forget(page)) {
          this.clearLocked(page)
          this.markMutated(page.id)
          this.deps.changed?.(this.status())
        }
        return failed('not_found', error.detail ?? error.message)
      }
      return this.failure(error)
    }
  }

  private async doReconcile(): Promise<void> {
    let changed = false
    const initialCloudflare = this.owner('cloudflare')
    if (initialCloudflare) {
      if (await this.drainPendingCleanups(initialCloudflare.id)) changed = true
    }
    const artifactsSeq = this.mutationSeq
    const artifacts = await this.deps.host.artifacts()
    if (!artifacts) {
      if (changed) this.deps.changed?.(this.status())
      return
    }
    if (this.recordArtifactOwners(artifacts)) changed = true
    const ids = new Set(artifacts.map((artifact) => artifact.id))
    this.forgetDeclined(ids, artifactsSeq)
    for (const sent of this.store.unanswered()) {
      if (ids.has(sent.id) || this.artifactLocks.has(sent.id)) continue
      if ((this.artifactMutatedSeq.get(sent.id) ?? 0) > artifactsSeq) continue
      // Its page, if there is one, is listed as one without an artifact.
      this.store.dropUnanswered(sent.publishId)
      changed = true
    }
    for (const target of SHARING_TARGETS) {
      const owner = this.owner(target)
      if (!owner) continue
      for (const page of pagesToUnpublish(this.store.published(), ids, target, owner.id)) {
        if (!this.isPageVisible(page)) continue
        if (this.artifactLocks.has(page.id)) continue
        if ((this.artifactMutatedSeq.get(page.id) ?? 0) > artifactsSeq) continue
        await this.withArtifactLock(page.id, async () => {
          if ((this.artifactMutatedSeq.get(page.id) ?? 0) > artifactsSeq) return
          const current = this.store.page(page.id)
          if (!current || !samePublishedPage(current, page) || !this.isPageVisible(current)) {
            return
          }
          try {
            await this.at(target, owner.id, (provider) => provider.unpublish(current.ref))
            if (this.store.forget(current)) {
              this.clearLocked(current)
              this.markMutated(current.id)
              changed = true
            }
          } catch (error) {
            log.warn(`Could not unpublish ${current.id}: ${(error as Error).message}`)
          }
        })
      }
    }
    try {
      if (await this.listKettu()) changed = true
    } catch (error) {
      log.warn(`Could not list the pages published to Kettu: ${(error as Error).message}`)
    }
    const cloudflare = this.owner('cloudflare')
    const kept = cloudflare
      ? this.store
          .published()
          .filter(
            (page) =>
              page.target === 'cloudflare' &&
              page.accountId === cloudflare.id &&
              this.isPageVisible(page),
          )
      : []
    if (cloudflare && kept.length > 0) {
      const cfSeq = this.mutationSeq
      try {
        const workers = await this.at('cloudflare', cloudflare.id, (provider) =>
          provider.existing(kept.map((page) => page.ref)),
        )
        if (this.owner('cloudflare')?.id === cloudflare.id) {
          for (const page of pagesToForget(kept, workers, 'cloudflare', cloudflare.id)) {
            if (this.artifactLocks.has(page.id)) continue
            if ((this.artifactMutatedSeq.get(page.id) ?? 0) > cfSeq) continue
            if (!this.store.forget(page)) continue
            this.markMutated(page.id)
            changed = true
          }
        }
      } catch (error) {
        log.warn(`Could not list the published Workers: ${(error as Error).message}`)
      }
    }
    if (changed) this.deps.changed?.(this.status())
    this.scheduleAuto(0)
  }

  /** Drops the artifacts the host no longer has from the ones left out. */
  private forgetDeclined(ids: ReadonlySet<string>, artifactsSeq: number): void {
    const auto = this.autoState()
    const declined = auto.declined.filter(
      (id) =>
        ids.has(id) ||
        this.artifactLocks.has(id) ||
        (this.artifactMutatedSeq.get(id) ?? 0) > artifactsSeq,
    )
    if (declined.length !== auto.declined.length) this.store.setAuto({ ...auto, declined })
  }

  /**
   * Reads the signed-in Kettu account's pages: takes the address the service gives each one now,
   * forgets the ones it no longer has and keeps its storage. Whether anything changed. The active
   * artifact is the one the caller holds the lock of, whose page was just published or updated;
   * with `settling` a change to it failed instead, so its page may be gone.
   */
  private async listKettu(activeArtifactId?: string, settling = false): Promise<boolean> {
    const owner = this.owner('kettu')
    if (!owner) return false
    const epoch = this.kettuEpoch
    const started = this.now()
    const seq = this.mutationSeq
    const listSeq = ++this.kettuListSeq
    let listed: Awaited<ReturnType<KettuShare['list']>>
    try {
      listed = await this.deps.kettu.withToken((token) =>
        this.kettuShare(token).list(settling ? SETTLE_TIMEOUT_MS : undefined),
      )
      if (epoch === this.kettuEpoch) this.kettuUnreached = false
    } catch (error) {
      if (epoch === this.kettuEpoch) this.kettuUnreached = true
      throw error
    }
    if (epoch !== this.kettuEpoch || this.owner('kettu')?.id !== owner.id) return false
    const staleList = listSeq < this.kettuListAppliedSeq
    if (staleList && !activeArtifactId) return false
    let changed = false
    if (!staleList) {
      this.kettuListAppliedSeq = listSeq
      const before = this.storage
      this.storage = { accountId: owner.id, used: listed.used, limit: listed.limit }
      // More room than before lets what was refused for lack of it try again.
      if (
        before?.accountId === owner.id &&
        listed.limit - listed.used > before.limit - before.used
      ) {
        for (const [id, entry] of this.skipped) {
          if (entry.reason === 'storage_full') this.skipped.delete(id)
        }
        this.scheduleAuto()
      }
      changed =
        before?.accountId !== owner.id ||
        before.used !== listed.used ||
        before.limit !== listed.limit
      const unlinked = JSON.stringify(this.unlinkedPages())
      this.listed = { accountId: owner.id, pages: listed.pages }
      if (JSON.stringify(this.unlinkedPages()) !== unlinked) changed = true
    }
    const listedPages = new Map(listed.pages.map((page) => [page.id, page]))
    const mine = this.store
      .published()
      .filter((page) => page.target === 'kettu' && page.accountId === owner.id)
    for (const page of mine) {
      if (staleList && page.id !== activeArtifactId) continue
      // Skip pages currently being mutated or mutated after this list started so stale answers
      // never forget a fresh publish or revert a newer access change.
      if (page.id !== activeArtifactId && this.artifactLocks.has(page.id)) continue
      if ((this.artifactMutatedSeq.get(page.id) ?? 0) > seq) continue
      const entry = listedPages.get(page.ref)
      if (entry === undefined) {
        // A page published/updated just before or while the list was on its way may not be in it yet.
        const fresh = page.id === activeArtifactId ? !settling : page.publishedAt >= started
        if (fresh) continue
        if (this.store.forget(page)) {
          this.clearLocked(page)
          this.markMutated(page.id)
          changed = true
        }
        continue
      }
      if (
        entry.url !== page.url ||
        entry.access !== page.access ||
        entry.code !== page.code ||
        page.unconfirmed
      ) {
        if (
          this.store.updatePage(page, (current) => ({
            ...confirmed(current),
            url: entry.url,
            access: entry.access,
            code: entry.code,
          }))
        ) {
          this.markMutated(page.id)
          changed = true
        }
      }
      if (this.takeLocked(page, entry)) {
        this.markMutated(page.id)
        changed = true
      }
    }
    if (await this.settleUnanswered(owner.id, listed.pages, started, seq, activeArtifactId)) {
      changed = true
    }
    return changed
  }

  /** The account a target publishes with now, or null when it has none. */
  private owner(target: SharingTarget): { id: string; email: string | null } | null {
    if (target === 'kettu') return this.deps.kettu.account()
    const account = this.store.account()
    return account ? { id: account.accountId, email: null } : null
  }

  /**
   * Publishes an artifact to Cloudflare while tracking the Worker ref on disk before the script
   * write, so a rollback failure or crash never leaves an untracked Worker behind. Retrying the
   * same artifact reuses its pending Worker rather than allocating a second one.
   */
  private async publishCloudflare(
    artifactId: string,
    accountId: string,
    files: readonly PageFile[],
    commit: (published: Published) => void,
  ): Promise<void> {
    const existing = this.store.pendingCleanupFor(accountId, artifactId, this.activeWorkers)
    const worker = existing?.ref ?? workerName(this.deps.random)
    this.activeWorkers.add(worker)
    let recorded = Boolean(existing)
    try {
      await this.drainPendingCleanups(accountId, { skipRef: worker })
      const published = await this.atCloudflare(accountId, (cloudflare) =>
        cloudflare.publishWorker(files, pageHeaders(), {
          worker,
          reused: Boolean(existing),
          onBeforeScriptWrite: async (ref) => {
            if (!recorded) {
              this.store.addPendingCleanup({
                target: 'cloudflare',
                ref,
                accountId,
                artifactId,
                createdAt: this.now(),
              })
              recorded = true
            }
            await this.store.flush()
          },
          onConfirmedAbsent: (ref) => {
            this.store.removePendingCleanup(accountId, ref)
            recorded = false
          },
        }),
      )
      commit(published)
    } catch (error) {
      if (error instanceof PublishRollbackError) {
        if (!recorded) {
          this.store.addPendingCleanup({
            target: 'cloudflare',
            ref: error.ref,
            accountId,
            artifactId,
            createdAt: this.now(),
          })
          recorded = true
        }
        await this.store.flush().catch(() => {})
        log.warn(`Cloudflare publish rollback failed for Worker ${error.ref}: ${error.message}`)
      }
      throw error
    } finally {
      this.activeWorkers.delete(worker)
    }
  }

  /** Retries deleting recorded incomplete Cloudflare Workers for `accountId`. */
  private async drainPendingCleanups(
    accountId: string,
    options?: { skipRef?: string; artifactId?: string; throwOnFailure?: boolean },
  ): Promise<boolean> {
    const pending = this.store.pendingCleanups().filter((entry) => {
      if (entry.accountId !== accountId) return false
      if (options?.skipRef && entry.ref === options.skipRef) return false
      if (options?.artifactId && entry.artifactId !== options.artifactId) return false
      return !this.activeWorkers.has(entry.ref)
    })
    if (pending.length === 0) return false
    let changed = false
    let firstError: unknown = null
    for (const entry of pending) {
      if (this.activeWorkers.has(entry.ref)) continue
      this.activeWorkers.add(entry.ref)
      try {
        await this.atCloudflare(accountId, (cloudflare) => cloudflare.unpublish(entry.ref))
        this.store.removePendingCleanup(entry.accountId, entry.ref)
        changed = true
      } catch (error) {
        log.warn(
          `Could not clean up incomplete Cloudflare Worker ${entry.ref}: ${(error as Error).message}`,
        )
        firstError ??= error
      } finally {
        this.activeWorkers.delete(entry.ref)
      }
    }
    if (options?.throwOnFailure && firstError !== null) throw firstError
    return changed
  }

  /**
   * Runs `call` with the target's provider for the account a page belongs to, refused when that
   * is not the account the target publishes with now.
   */
  private async at<T>(
    target: SharingTarget,
    accountId: string,
    call: (provider: SharingProvider) => Promise<T>,
  ): Promise<T> {
    if (target === 'kettu') return this.atKettu(accountId, call)
    return this.atCloudflare(accountId, call)
  }

  /** Runs `call` with the Cloudflare provider for the connected account. */
  private async atCloudflare<T>(
    accountId: string,
    call: (cloudflare: Cloudflare) => Promise<T>,
  ): Promise<T> {
    this.checkOwner('cloudflare', accountId)
    const account = this.store.account()!
    return call(
      new Cloudflare({
        accountId: account.accountId,
        subdomain: account.subdomain,
        token: await this.tokenOf(),
        fetch: this.deps.fetch,
        ...(this.deps.random ? { random: this.deps.random } : {}),
      }),
    )
  }

  /** Runs `call` with Kettu's sharing service for the account a page belongs to. */
  private async atKettu<T>(accountId: string, call: (share: KettuShare) => Promise<T>): Promise<T> {
    this.checkOwner('kettu', accountId)
    return this.deps.kettu.withToken((token) => call(this.kettuShare(token)))
  }

  /** Refuses a page whose account is not the one the target publishes with now. */
  private checkOwner(target: SharingTarget, accountId: string): void {
    const owner = this.owner(target)
    if (!owner) {
      throw target === 'kettu'
        ? new SharingError('signed_out', 'Not signed in to a Kettu account.')
        : new SharingError('no_account', 'No Cloudflare account is connected.')
    }
    if (owner.id !== accountId) {
      throw new SharingError('other_account', 'The page was published with another account.')
    }
  }

  private kettuShare(token: string): KettuShare {
    const { fetch, create } = this.deps
    return new KettuShare({ base: this.deps.kettu.base, token, fetch, create })
  }

  /** The status after a change at `target`; Kettu's storage is read again, as the change moved it. */
  private async changedAt(
    target: SharingTarget,
    activeArtifactId?: string,
  ): Promise<SharingResult> {
    if (target === 'kettu') {
      try {
        await this.listKettu(activeArtifactId)
      } catch (error) {
        log.warn(`Could not list the pages published to Kettu: ${(error as Error).message}`)
      }
    }
    return this.report()
  }

  /** The version's files as they are published: each HTML file with the policy in it. */
  private async readFiles(
    id: string,
    version: number,
  ): Promise<{ files: PageFile[]; version: number; ownerAccountId?: string | null }> {
    const found = await this.deps.host.content(id, version)
    if (found.kind === 'not_found') {
      throw new SharingError('not_found', 'The agent host no longer has this version.')
    }
    if (found.kind === 'failed') {
      throw new SharingError('unavailable', 'The agent host did not answer.')
    }
    const files: PageFile[] = []
    if (found.type) files.push(...(await this.viewerOf(found.type, found.version, found.files)))
    for (const file of found.files) {
      if (!isInside(this.deps.contentDir, file.file)) {
        throw new SharingError('failed', 'The artifact file is not in the artifacts folder.')
      }
    }
    let canvasExport: CanvasExportPlan | null = null
    if (!found.type) {
      try {
        canvasExport = await canvasExportOf(found.files, found.title)
      } catch (error) {
        throw new SharingError('failed', `Could not read the canvas: ${(error as Error).message}`)
      }
    }
    let bakedEntryPath: string | null = null
    let bakedEntryBytes: Buffer | null = null
    let bakedExtras: PageFile[] = []
    if (
      (found.type?.name === 'document' || found.type?.name === 'slides') &&
      this.deps.host.embeddedDiagrams &&
      this.deps.rasterizeDiagram
    ) {
      const embedded = await this.deps.host.embeddedDiagrams(id, found.version)
      if (embedded.kind === 'failed') {
        throw new SharingError('unavailable', 'Could not prepare embedded diagrams for publishing.')
      }
      if (embedded.kind === 'resolved' && Object.keys(embedded.resolved.snapshots).length > 0) {
        const entryPath = CONTENT_ENTRIES[found.type.name]
        const entryFile = found.files.find((f) => f.path === entryPath)
        if (entryFile) {
          const entryText = await readFile(entryFile.file, 'utf8')
          const baked = await bakePublishedDiagrams({
            type: found.type.name,
            entryText,
            existingPaths: new Set(found.files.map((f) => f.path)),
            embedded: embedded.resolved,
            rasterize: this.deps.rasterizeDiagram,
          })
          if (baked) {
            bakedEntryPath = entryPath
            bakedEntryBytes = Buffer.from(baked.entryText, 'utf8')
            bakedExtras = baked.extraFiles
          }
        }
      }
    }
    for (const file of found.files) {
      const outPath =
        canvasExport?.remappedIndexPath && file.path === ARTIFACT_ENTRY
          ? canvasExport.remappedIndexPath
          : file.path
      try {
        const bytes =
          bakedEntryPath !== null && bakedEntryBytes !== null && file.path === bakedEntryPath
            ? bakedEntryBytes
            : canvasExport?.canvasJson !== null &&
                canvasExport?.canvasJson !== undefined &&
                file.path === CANVAS_FILE
              ? Buffer.from(canvasExport.canvasJson, 'utf8')
              : isHtmlPath(outPath)
                ? Buffer.from(withMeta(await readFile(file.file, 'utf8')), 'utf8')
                : await readFile(file.file)
        files.push({ path: outPath, bytes })
      } catch (error) {
        throw new SharingError('failed', `Could not read the artifact: ${(error as Error).message}`)
      }
    }
    if (bakedExtras.length > 0) files.push(...bakedExtras)
    if (canvasExport) {
      files.push({
        path: ARTIFACT_ENTRY,
        bytes: Buffer.from(withMeta(canvasExport.overview), 'utf8'),
      })
    }
    return {
      files,
      version: found.version,
      ...(found.ownerAccountId !== undefined ? { ownerAccountId: found.ownerAccountId } : {}),
    }
  }

  /**
   * A typed version's page: its type's viewer, which reads the content files beside it as they
   * are published, without the runtime, so it shows them and offers no editing.
   */
  private async viewerOf(
    type: ArtifactTypeInfo,
    version: number,
    content: ArtifactContentFile[],
  ): Promise<PageFile[]> {
    const page = viewerPage(type, version, this.deps.locale?.() ?? 'en', '')
    const viewers =
      (await this.deps.viewerFiles?.(type.name, await this.codeLanguages(type, content))) ?? []
    if (!page || viewers.length === 0) {
      throw new SharingError('failed', 'This build has no viewer for the artifact’s type.')
    }
    const files: PageFile[] = [{ path: ARTIFACT_ENTRY, bytes: Buffer.from(withMeta(page), 'utf8') }]
    for (const viewer of viewers) {
      try {
        files.push({ path: `${VIEWER_PREFIX}${viewer.path}`, bytes: await readFile(viewer.file) })
      } catch (error) {
        throw new SharingError('failed', `Could not read the viewer: ${(error as Error).message}`)
      }
    }
    return files
  }

  /** The code languages a document's fences name, whose grammars its viewer loads. */
  private async codeLanguages(
    type: ArtifactTypeInfo,
    content: ArtifactContentFile[],
  ): Promise<string[]> {
    const entry = content.find((file) => file.path === CONTENT_ENTRIES[type.name])
    if (type.name !== 'document' || !entry || !isInside(this.deps.contentDir, entry.file)) return []
    try {
      const { fenceLanguages } = await import('@shared/artifact-document')
      return fenceLanguages(await readFile(entry.file, 'utf8'))
    } catch (error) {
      throw new SharingError('failed', `Could not read the artifact: ${(error as Error).message}`)
    }
  }

  private async tokenOf(): Promise<string> {
    let token: string | null
    try {
      token = await this.store.token()
    } catch (error) {
      throw new SharingError(
        'encryption',
        `The saved token could not be read: ${(error as Error).message}`,
      )
    }
    if (!token) throw new SharingError('no_account', 'No Cloudflare account is connected.')
    return token
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private report(): SharingResult {
    const status = this.status()
    this.deps.changed?.(status)
    return { status }
  }

  private failure(error: unknown): Failed {
    if (error instanceof SharingError) {
      return failed(error.failure, error.detail ?? error.message)
    }
    if (error instanceof NotSignedIn) return failed('signed_out', error.message)
    if (error instanceof AccountNetworkError) return failed('network', error.message)
    return failed('failed', error instanceof Error ? error.message : String(error))
  }
}
