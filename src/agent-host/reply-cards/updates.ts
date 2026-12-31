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

const entryOf = (file: DownloadedFile): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

type MarketplaceCard = InstalledCard & {
  source: Extract<CardSource, { kind: 'marketplace' }>
}

const isEnabledMarketplaceCard = (card: InstalledCard): card is MarketplaceCard =>
  card.enabled && card.source.kind === 'marketplace'

export interface CardUpdatesDeps {
  cards: Pick<ReplyCardStore, 'list' | 'updateMarketplaceCard'>
  standings(): Promise<Record<string, CommunityStanding>>
  download(id: string): Promise<{ listing: MarketListing; files: DownloadedFile[] }>
  count?(id: string, version: string, reason: 'update'): Promise<void> | void
  autoUpdateSafeExtensions?(): boolean
  log: LogFn
}

export interface CardUpdateRunResult {
  updated: string[]
  waiting: string[]
}

export class CardUpdates {
  private timers: ReturnType<typeof setTimeout>[] = []
  private stopped = false
  private queue: Promise<unknown> = Promise.resolve()
  /** Versions already checked and left waiting for the user because their contract changed. */
  private readonly waiting = new Map<string, string>()

  constructor(private readonly deps: CardUpdatesDeps) {}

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
    if (!this.canContinue() || installed.length === 0) return { updated, waiting }
    const standings = givenStandings ?? (await this.deps.standings())
    if (!this.canContinue()) return { updated, waiting }
    for (const card of installed) {
      if (!this.canContinue()) break
      const { listingId } = card.source
      const nextVersion = communityUpdateVersion(standings[listingId], card.version)
      if (!nextVersion) {
        this.waiting.delete(listingId)
        continue
      }
      if (this.waiting.get(listingId) === nextVersion) {
        waiting.push(card.ref)
        continue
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
          this.waiting.delete(listingId)
          continue
        }
        if (
          listing.version !== nextVersion &&
          compareVersions(listing.version, card.version) <= 0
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
        if (!sameCardContract(card, checked.manifest)) {
          this.waiting.set(listingId, listing.version)
          waiting.push(card.ref)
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
        this.waiting.delete(listingId)
        updated.push(outcome.card.ref)
        if (this.stopped) break
        await this.deps.count?.(listing.id, listing.version, 'update')
        if (this.stopped) break
      } catch (error) {
        this.deps.log('warn', `Could not check update for reply card ${card.ref}: ${String(error)}`)
        if (this.stopped) break
      }
    }
    return { updated, waiting }
  }
}
