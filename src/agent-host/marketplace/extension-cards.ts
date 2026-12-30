// Card support for Kettu's built-in Marketplace extension tools: listing, tiered install from
// the Marketplace, a GitHub URL or a local folder, switching on/off, and Undo verification.

import {
  findCard,
  OWN_CARDS,
  type CardManifest,
  type CardProblem,
  type InstalledCard,
} from '@shared/market-cards'
import type { CommunityListing } from '@shared/market-community'
import { LISTING_ID } from '@shared/market-publish'
import { listingIdOf } from '@shared/market-community'
import { asksBeforeGetting } from '@shared/marketplace-get'
import { pluginOfCaller } from '@shared/plugin-caller'
import type {
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
  ExtensionSwitchItem,
} from '@shared/thread'
import { CardStaleError, type ExpectedCardState } from '../reply-cards/store'
import { DEFAULT_GITHUB_REF, githubSource, type GithubSource } from './tarball'

function sameGithubSource(a: GithubSource, b: GithubSource): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    (a.ref ?? DEFAULT_GITHUB_REF) === (b.ref ?? DEFAULT_GITHUB_REF) &&
    a.path === b.path
  )
}

export interface CardExtensionDeps {
  /** Lists installed cards for replies. */
  listCards(): Promise<readonly InstalledCard[]>
  /** Previews a local card folder without writing anything to disk. */
  previewLocalCard(
    folder: string,
  ): Promise<{ ok: true; manifest: CardManifest } | { ok: false; problems: CardProblem[] }>
  /** Installs a Marketplace card listing by id, failing if it differs from `expectedRef` or already exists. */
  installMarketplaceCard(listingId: string, expectedRef?: string): Promise<InstalledCard>
  /** Installs a card from a local folder on this host, verifying its ref matches `expectedRef`. */
  installLocalCard(folder: string, expectedRef?: string): Promise<InstalledCard>
  /** Installs a card from a GitHub repository or subfolder URL. */
  installGithubCard(url: string): Promise<InstalledCard>
  /** Removes an installed card by ref (used only by Undo of a newly installed card). */
  removeCard(ref: string, expected?: ExpectedCardState): Promise<void>
  /** Enables or disables an installed card by ref. */
  setCardEnabled(ref: string, enabled: boolean, expected?: ExpectedCardState): Promise<void>
}

export interface CardInstallPlan {
  preview: ExtensionInstallPreview
  what: string
  canDirect: boolean
  apply(asked: boolean): Promise<{
    text: string
    data: Record<string, unknown>
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
    install: ExtensionInstallPreview
  }>
}

function extractListingId(raw: string): string | null {
  const fromKettu = listingIdOf(raw)
  if (fromKettu) return fromKettu
  return LISTING_ID.test(raw) ? raw : null
}

/** Formats installed cards for `list_extensions`. */
export function formatInstalledCards(rawCards: readonly InstalledCard[]): {
  cards: {
    id: string
    name: string
    description: string
    use: string
    columns: string[]
    enabled: boolean
    version: string
    source: string
    listingId?: string
  }[]
  section: string
} {
  const cards = rawCards.map((c) => ({
    id: c.ref,
    name: c.name,
    description: c.description,
    use: c.use,
    columns: c.columns,
    enabled: c.enabled,
    version: c.version,
    source:
      c.source.kind === 'marketplace'
        ? `kettu:${c.source.listingId}`
        : c.source.kind === 'github'
          ? c.source.url
          : (c.source.path ?? 'local'),
    ...(c.source.kind === 'marketplace' ? { listingId: c.source.listingId } : {}),
  }))
  const section =
    cards.length === 0
      ? 'Cards: none installed.'
      : `Cards (${cards.length}):\n` +
        cards
          .map(
            (c) =>
              `- ${c.id} "${c.name}": ${c.enabled ? 'on' : 'off'}; ${c.source}; when the reply ${c.use} (${c.columns.join(' | ')})`,
          )
          .join('\n')
  return { cards, section }
}

/** Plans installing a reply card from the Marketplace, a GitHub URL, or a local folder. */
export async function planCardInstall(args: {
  sessionId: string
  id: string | undefined
  source: string | undefined
  deps: CardExtensionDeps & { getListing(id: string): Promise<CommunityListing> }
  passes: boolean
  directAccess: boolean
  refuse(message: string): Error
}): Promise<CardInstallPlan> {
  const { sessionId, id, source, deps, passes, directAccess, refuse } = args
  const installedCards = await deps.listCards()
  let preview: ExtensionInstallPreview
  let alwaysAsk: boolean
  let expectedRef: string | null = null
  let installCard: () => Promise<InstalledCard>

  if (id !== undefined) {
    const listingId = extractListingId(id)
    if (!listingId) {
      throw refuse(
        `Not a Kettu Marketplace card listing id: ${id}. Use search_marketplace with kind "card", ` +
          'or pass a GitHub URL / local folder path in source.',
      )
    }
    const existing = installedCards.find(
      (c) => c.source.kind === 'marketplace' && c.source.listingId === listingId,
    )
    if (existing) {
      throw refuse(
        `Nothing was done: card "${existing.name}" is already installed (id ${existing.ref}). ` +
          'Use switch_extension to turn it on or off.',
      )
    }
    const found = await deps.getListing(listingId)
    if (found.state !== 'listed') {
      throw refuse(
        found.state === 'taken-down'
          ? `Card listing ${listingId} has been taken down.`
          : `Card listing ${listingId} was not found on the Kettu Marketplace.`,
      )
    }
    if (found.listing.kind !== 'card') {
      throw refuse(
        `Listing ${listingId} is a ${found.listing.kind}, not a card. Match kind to the listing.`,
      )
    }
    expectedRef = `${found.listing.handle}/${found.listing.slug}`
    const existingRef = installedCards.find((c) => c.ref === expectedRef)
    if (existingRef) {
      throw refuse(
        `Nothing was done: card "${existingRef.name}" is already installed (id ${existingRef.ref}). ` +
          'Use switch_extension to turn it on or off.',
      )
    }
    alwaysAsk = asksBeforeGetting({ kind: 'card' })
    preview = {
      kind: 'card',
      installedId: null,
      listingId,
      name: found.listing.slug,
      title: found.listing.name,
      publisher: `@${found.listing.handle}`,
      trust:
        found.listing.visibility === 'private'
          ? 'private'
          : found.listing.official
            ? 'official'
            : 'community',
      sourceKind: 'kettu',
      sourceLabel: `@${found.listing.handle}/${found.listing.slug}`,
      risk: 'low',
    }
    const targetRef = expectedRef
    installCard = () => deps.installMarketplaceCard(listingId, targetRef)
  } else {
    const gh = githubSource(source!)
    if (!gh && /^https?:\/\//i.test(source!.trim())) {
      throw refuse('Enter a valid GitHub repository URL or a local folder path.')
    }
    alwaysAsk = true
    if (pluginOfCaller(sessionId) !== null) {
      throw refuse(
        'Nothing was done: Kettu asks the user before it adds a card from outside the ' +
          'Marketplace, and a plugin has no session to ask them in. Only they add it, in the ' +
          'Marketplace.',
      )
    }
    if (gh) {
      const existing = installedCards.find((c) => {
        if (c.source.kind !== 'github') return false
        const installedGh = githubSource(c.source.url)
        return installedGh ? sameGithubSource(installedGh, gh) : c.source.url === source
      })
      if (existing) {
        throw refuse(
          `Nothing was done: card "${existing.name}" is already installed (id ${existing.ref}). ` +
            'Use switch_extension to turn it on or off.',
        )
      }
      const fallbackName = gh.path.split('/').filter(Boolean).pop() ?? gh.repo
      preview = {
        kind: 'card',
        installedId: null,
        listingId: null,
        name: fallbackName,
        title: fallbackName,
        publisher: gh.owner,
        trust: 'external',
        sourceKind: 'github',
        sourceLabel: source!,
        risk: 'caution',
      }
      installCard = () => deps.installGithubCard(source!)
    } else {
      const localPreview = await deps.previewLocalCard(source!)
      if (!localPreview.ok) {
        const detail = localPreview.problems.map((p) => `${p.path}: ${p.message}`).join('; ')
        throw refuse(`Nothing was done: ${detail}`)
      }
      expectedRef = `${OWN_CARDS}/${localPreview.manifest.id}`
      const existing = installedCards.find((c) => c.ref === expectedRef)
      if (existing) {
        throw refuse(
          `Nothing was done: card "${existing.name}" is already installed (id ${existing.ref}). ` +
            'Use switch_extension to turn it on or off.',
        )
      }
      preview = {
        kind: 'card',
        installedId: null,
        listingId: null,
        name: localPreview.manifest.id,
        title: localPreview.manifest.name,
        publisher: null,
        trust: 'external',
        sourceKind: 'local',
        sourceLabel: source!,
        risk: 'caution',
      }
      const targetRef = expectedRef
      installCard = () => deps.installLocalCard(source!, targetRef)
    }
  }

  const canDirect = passes || (!alwaysAsk && directAccess)
  return {
    preview,
    what: `install card "${preview.title}"`,
    canDirect,
    apply: async (asked) => {
      if (expectedRef !== null) {
        const existingNow = (await deps.listCards()).find((c) => c.ref === expectedRef)
        if (existingNow) {
          throw new Error(
            `Card "${existingNow.name}" is already installed (id ${existingNow.ref}).`,
          )
        }
      }
      const installed = await installCard()
      const settledPreview: ExtensionInstallPreview = {
        ...preview,
        installedId: installed.ref,
        name: installed.id,
        title: preview.sourceKind === 'kettu' ? preview.title : installed.name,
      }
      const text = asked
        ? `Installed card "${installed.name}" (${installed.ref}). Sessions started from now on know this card.`
        : `Installed card "${installed.name}" (${installed.ref}). Sessions started from now on know this card; the user can undo this from the thread.`
      return {
        text,
        data: {
          kind: 'card',
          id: installed.ref,
          name: installed.name,
          use: installed.use,
          columns: installed.columns,
        },
        outcome: { kind: 'done' },
        restore: [
          { kind: 'uninstall_card', ref: installed.ref, installedAt: installed.installedAt },
        ],
        install: settledPreview,
      }
    },
  }
}

/** Validates and resolves one card toggle item inside `switch_extension`. */
export function resolveCardSwitch(args: {
  id: string
  change: Record<string, unknown>
  cards: readonly InstalledCard[]
  seen: Set<string>
  refuse(message: string): Error
}): { card: InstalledCard; to: boolean; item: ExtensionSwitchItem } | null {
  const { id, change, cards, seen, refuse } = args
  if (change.use !== undefined) throw refuse('use is only valid when kind is theme.')
  if (change.agents !== undefined) {
    throw refuse('Card switches only accept { kind: "card", id, enabled }.')
  }
  if (typeof change.enabled !== 'boolean') {
    throw refuse('Card switches require enabled (true or false).')
  }
  const listingId = extractListingId(id)
  const card =
    cards.find((c) => c.ref === id) ??
    (listingId
      ? cards.find((c) => c.source.kind === 'marketplace' && c.source.listingId === listingId)
      : undefined) ??
    findCard(cards, id)
  if (!card) {
    throw refuse(`There is no installed card "${id}". Call list_extensions for installed ids.`)
  }
  const dedup = `card:${card.ref}:enabled`
  if (seen.has(dedup)) throw refuse(`Duplicate enabled change for card "${id}".`)
  seen.add(dedup)
  if (card.enabled === change.enabled) return null
  return {
    card,
    to: change.enabled,
    item: {
      kind: 'card',
      id: card.ref,
      title: card.name,
      field: 'enabled',
      from: card.enabled,
      to: change.enabled,
    },
  }
}

/** Verifies card Undo entries still stand; throws via `stale` when modified or removed. */
export function verifyCardUndo(
  item: Extract<ExtensionRestore, { kind: 'uninstall_card' | 'card_enabled' }>,
  cards: readonly InstalledCard[],
  stale: (message: string) => Error,
): void {
  const card = cards.find((c) => c.ref === item.ref)
  if (item.kind === 'uninstall_card') {
    if (!card) throw stale('The installed card is no longer present.')
    if (card.installedAt !== item.installedAt || !card.enabled) {
      throw stale(`${card.name} was changed since it was installed, so nothing was undone.`)
    }
    return
  }
  if (!card) throw stale('A card this change switched is no longer installed.')
  if (card.enabled !== item.to || card.installedAt !== item.installedAt) {
    throw stale(`${card.name} was changed again since, so nothing was undone.`)
  }
}

/**
 * Applies card Undo entries before any non-card restores run.
 * If a card became stale mid-batch, rolls back any card toggles already applied in this call:
 * - when rollback succeeds completely, nothing changed and `stale` is thrown cleanly;
 * - when rollback also fails, throws a plain Error so the receipt is not permanently retired.
 */
export async function applyCardUndos(
  restore: readonly ExtensionRestore[],
  deps: Pick<CardExtensionDeps, 'removeCard' | 'setCardEnabled'>,
  stale: (message: string) => Error,
): Promise<void> {
  const applied: Extract<ExtensionRestore, { kind: 'card_enabled' }>[] = []
  for (const item of restore) {
    if (item.kind !== 'uninstall_card' && item.kind !== 'card_enabled') continue
    try {
      if (item.kind === 'uninstall_card') {
        await deps.removeCard(item.ref, {
          installedAt: item.installedAt,
          enabled: true,
        })
      } else {
        await deps.setCardEnabled(item.ref, item.from, {
          installedAt: item.installedAt,
          enabled: item.to,
        })
        applied.push(item)
      }
    } catch (error) {
      const rollbackFailed: string[] = []
      for (let i = applied.length - 1; i >= 0; i--) {
        const prev = applied[i]!
        try {
          await deps.setCardEnabled(prev.ref, prev.to, {
            installedAt: prev.installedAt,
            enabled: prev.from,
          })
        } catch (rollbackError) {
          const detail =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          rollbackFailed.push(`${prev.ref} (${detail})`)
        }
      }
      if (rollbackFailed.length === 0) {
        if (error instanceof CardStaleError) throw stale(error.message)
        throw error
      }
      const cause = error instanceof Error ? error.message : String(error)
      throw new Error(
        `${cause} Partially restored earlier cards and rollback failed for: ${rollbackFailed.join('; ')}.`,
        { cause: error },
      )
    }
  }
}
