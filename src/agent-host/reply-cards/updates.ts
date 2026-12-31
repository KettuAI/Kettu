// Automatic background updates for Marketplace reply cards. When a newer version keeps the exact
// same columns, options, and `use` line (drawing-only change), the card updates by itself. Any
// change to what agents are told waits for the user in the Marketplace.

import {
  sameCardContract,
  validateCardFiles,
  type CardFileEntry,
  type CardSource,
  type InstalledCard,
} from '@shared/market-cards'
import type { CommunityStanding } from '@shared/market-community'
import { compareVersions, type MarketListing } from '@shared/market-publish'
import { communityUpdateVersion } from '@shared/marketplace-updates'
import type { DownloadedFile } from '../marketplace/community'
import type { LogFn } from '../storage'
import type { ReplyCardStore } from './store'

const FIRST_CHECK_MS = 60_000
export const CARD_UPDATE_CHECK_MS = 6 * 60 * 60_000
export const CARD_UPDATE_AHEAD_RETRY_MS = 10 * 60_000

const entryOf = (file: DownloadedFile): CardFileEntry => ({
  path: file.path,
  bytes: file.data,
})

type MarketplaceCard = InstalledCard & {
  source: Extract<CardSource, { kind: 'marketplace' }>
}

const isEnabledMarketplaceCard = (card: InstalledCard): card is MarketplaceCard =>
  card.enabled && card.source.kind === 'marketplace'

const waitingKeyOf = (card: MarketplaceCard): string => `${card.source.listingId}:${card.ref}`

export interface CardUpdatesDeps {
  cards: Pick<ReplyCardStore, 'list' | 'updateMarketplaceCard'>
  standings(): Promise<Record<string, CommunityStanding>>
  download(id: string): Promise<{ listing: MarketListing; files: DownloadedFile[] }>
  count?(id: string, version: string, reason: 'update'): Promise<void> | void
  autoUpdateSafeExtensions?(): boolean
  now?(): number
  log: LogFn
}

interface CachedCardCheck {
  installedVersion: string
  advertisedVersion: string
  downloadedVersion: string
  outcome: 'waiting' | 'deferred'
  /** Expires ahead-of-standings entries so transient CDN/standings skew never sticks forever. */
  expiresAt: number | null
}

export interface CardUpdateRunResult {
  updated: string[]
  waiting: string[]
}

export class CardUpdates {
  private timers: ReturnType<typeof setTimeout>[] = []
  private stopped = false
  private queue: Promise<unknown> = Promise.resolve()
  /**
   * Already-inspected contract changes (`waiting`) and throttled ahead-of-standings drawing-only
   * releases (`deferred`), keyed by `${listingId}:${card.ref}`.
   */
  private readonly waiting = new Map<string, CachedCardCheck>()
  private readonly now: () => number

  constructor(private readonly deps: CardUpdatesDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Checks for drawing-only card updates a minute after startup, then every six hours. */
  start(): void {
    this.stop()
    this.stopped = false
    const check = (): void => {
      void this.checkUpdates().catch((error: unknown) => {
        this.deps.log('warn', `Could not check reply cards for updates: ${String(error)}`)
      })
    }
    const first = setTimeout(check, FIRST_CHECK_MS)
    const every = setInterval(check, CARD_UPDATE_CHECK_MS)
    first.unref?.()
    every.unref?.()
    this.timers = [first, every]
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
  }

  /**
   * Checks installed enabled Marketplace cards against `standings` (or fetches standings when
   * omitted). Installs drawing-only updates automatically and leaves contract changes waiting.
   */
  checkUpdates(
    standings?: Readonly<Record<string, CommunityStanding>>,
  ): Promise<CardUpdateRunResult> {
    const run = this.queue.then(() => this.checkLocked(standings))
    this.queue = run.catch(() => undefined)
    return run
  }

  private canContinue(): boolean {
    return !this.stopped && this.deps.autoUpdateSafeExtensions?.() !== false
  }

  private async checkLocked(
    givenStandings?: Readonly<Record<string, CommunityStanding>>,
  ): Promise<CardUpdateRunResult> {
    const updated: string[] = []
    const waiting: string[] = []
    if (!this.canContinue()) return { updated, waiting }
    const installed = (await this.deps.cards.list()).filter(isEnabledMarketplaceCard)
    if (!this.canContinue()) return { updated, waiting }
    const activeKeys = new Set(installed.map(waitingKeyOf))
    for (const key of this.waiting.keys()) {
      if (!activeKeys.has(key)) this.waiting.delete(key)
    }
    if (installed.length === 0) return { updated, waiting }
    const standings = givenStandings ?? (await this.deps.standings())
    if (!this.canContinue()) return { updated, waiting }
    for (const card of installed) {
      if (!this.canContinue()) break
      const { listingId } = card.source
      const waitingKey = waitingKeyOf(card)
      const nextVersion = communityUpdateVersion(standings[listingId], card.version)
      if (!nextVersion) {
        this.waiting.delete(waitingKey)
        continue
      }
      const cached = this.waiting.get(waitingKey)
      const now = this.now()
      if (cached && cached.installedVersion === card.version) {
        if (cached.outcome === 'waiting' && cached.downloadedVersion === nextVersion) {
          cached.advertisedVersion = nextVersion
          cached.expiresAt = null
          waiting.push(card.ref)
          continue
        }
        if (
          cached.advertisedVersion === nextVersion &&
          (cached.expiresAt === null || now < cached.expiresAt)
        ) {
          if (cached.outcome === 'waiting') waiting.push(card.ref)
          continue
        }
      }
      try {
        const { listing, files } = await this.deps.download(listingId)
        if (!this.canContinue()) break
        if (listing.id !== listingId) {
          this.deps.log(
            'warn',
            `Skipped reply card update ${card.ref}: downloaded listing ${listing.id}, expected ${listingId}`,
          )
          continue
        }
        if (listing.version === card.version) {
          this.waiting.delete(waitingKey)
          continue
        }
        if (
          listing.version !== nextVersion &&
          (compareVersions(listing.version, nextVersion) < 0 ||
            compareVersions(listing.version, card.version) <= 0)
        ) {
          this.deps.log(
            'warn',
            `Skipped reply card update ${card.ref}: downloaded stale version ${listing.version} (installed ${card.version}, expected ${nextVersion})`,
          )
          continue
        }
        const entries = files.map(entryOf)
        const checked = validateCardFiles(entries, { expectedVersion: listing.version })
        if (!checked.ok) {
          this.deps.log(
            'warn',
            `Skipped reply card update ${card.ref} ${listing.version}: ${checked.problems[0]?.message ?? 'invalid card'}`,
          )
          continue
        }
        const renamed = listing.handle !== card.source.handle || listing.slug !== card.source.slug
        if (renamed || !sameCardContract(card, checked.manifest)) {
          this.waiting.set(waitingKey, {
            installedVersion: card.version,
            advertisedVersion: nextVersion,
            downloadedVersion: listing.version,
            outcome: 'waiting',
            expiresAt:
              listing.version === nextVersion ? null : this.now() + CARD_UPDATE_AHEAD_RETRY_MS,
          })
          waiting.push(card.ref)
          continue
        }
        if (listing.version !== nextVersion) {
          this.waiting.set(waitingKey, {
            installedVersion: card.version,
            advertisedVersion: nextVersion,
            downloadedVersion: listing.version,
            outcome: 'deferred',
            expiresAt: this.now() + CARD_UPDATE_AHEAD_RETRY_MS,
          })
          this.deps.log(
            'warn',
            `Deferred reply card update ${card.ref}: downloaded version ${listing.version} is ahead of advertised ${nextVersion}`,
          )
          continue
        }
        if (!this.canContinue()) break
        const outcome = await this.deps.cards.updateMarketplaceCard(
          entries,
          {
            kind: 'marketplace',
            listingId: listing.id,
            handle: listing.handle,
            slug: listing.slug,
            version: listing.version,
          },
          card.version,
          () => !this.canContinue(),
        )
        if (outcome.status === 'skipped') {
          if (this.stopped) break
          continue
        }
        if (outcome.status === 'invalid') {
          this.deps.log(
            'warn',
            `Could not auto-update reply card ${card.ref} to ${listing.version}: ${outcome.problems[0]?.message ?? 'invalid card'}`,
          )
          if (this.stopped) break
          continue
        }
        this.waiting.delete(waitingKey)
        updated.push(outcome.card.ref)
        if (this.stopped) break
        void Promise.resolve(this.deps.count?.(listing.id, listing.version, 'update')).catch(
          () => {},
        )
      } catch (error) {
        this.deps.log('warn', `Could not check update for reply card ${card.ref}: ${String(error)}`)
        if (this.stopped) break
      }
    }
    return { updated, waiting }
  }
}
