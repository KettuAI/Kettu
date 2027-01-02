// Reply-card support for Kettu's built-in Marketplace extension tools.

import {
  findCard,
  OWN_CARDS,
  type CardFileEntry,
  type CardManifest,
  type CardProblem,
  type InstalledCard,
} from '@shared/market-cards'
import type { CommunityListing } from '@shared/market-community'
import { asksBeforeGetting } from '@shared/marketplace-get'
import { pluginOfCaller } from '@shared/plugin-caller'
import type {
  ExtensionChangeEntry,
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
  ExtensionSwitchItem,
} from '@shared/thread'
import { CardStateChangedError } from '../reply-cards/store'
import { LIST_EXTENSIONS, SEARCH_MARKETPLACE, SWITCH_EXTENSION } from './extension-tool-schemas'
import { DEFAULT_GITHUB_REF, githubSource } from './tarball'

export type LocalCardPreview =
  | { ok: true; manifest: CardManifest; files: readonly CardFileEntry[] }
  | { ok: false; problems: CardProblem[] }

/**
 * Checks whether `candidateUrl` points to the same GitHub card as an already-installed `installedUrl`
 * (case-insensitive host/owner/repo, case-sensitive ref/path). Requesting a repository root
 * (`b.path === ''`, valid only for single-card repos) matches an already-installed card from that
 * repo at the same ref, while an installed root card never blocks adding a new subfolder card.
 */
export function sameGithubCardUrl(installedUrl: string, candidateUrl: string): boolean {
  const a = githubSource(installedUrl)
  const b = githubSource(candidateUrl)
  if (!a || !b) return installedUrl.trim() === candidateUrl.trim()
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    (a.ref ?? DEFAULT_GITHUB_REF) === (b.ref ?? DEFAULT_GITHUB_REF) &&
    (a.path === b.path || b.path === '')
  )
}

export interface CardExtensionDeps {
  /** Lists installed cards for replies on this host. */
  listCards(): Promise<readonly InstalledCard[]>
  /** Reads and validates a local card folder once, returning the snapshot to install. */
  previewLocalCard(folder: string): Promise<LocalCardPreview>
  /** Installs a Marketplace card by listing id without overwriting an existing card. */
  installMarketplaceCard(listingId: string): Promise<InstalledCard>
  /** Installs a previously previewed local card snapshot without overwriting an existing card. */
  installLocalCard(folder: string, files: readonly CardFileEntry[]): Promise<InstalledCard>
  /** Installs a card from a GitHub repository or folder URL without overwriting an existing card. */
  installGithubCard(url: string): Promise<InstalledCard>
  /** Enables or disables an installed card; checks `expected` in the store queue when set. */
  setCardEnabled(
    ref: string,
    enabled: boolean,
    expected?: { installedAt: number; currentEnabled: boolean },
  ): Promise<void>
  /** Removes an installed card; checks `expected` in the store queue when set. */
  removeCard(ref: string, expected?: { installedAt: number }): Promise<void>
}

export interface CardPlanContext {
  deps: CardExtensionDeps & {
    getListing(id: string): Promise<CommunityListing>
    directAccess(sessionId: string): boolean
  }
  sessionId: string
  passes: boolean
  extractListingId(raw: string): string | null
  refuse(message: string): Error
}

export interface CardInstallPlan {
  ask: Pick<ExtensionChangeEntry, 'action' | 'install' | 'items' | 'bot'>
  what: string
  canDirect: boolean
  apply(asked: boolean): Promise<{
    text: string
    data: Record<string, unknown>
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
    install?: ExtensionInstallPreview
  }>
}

/** Formats installed reply cards for `list_extensions`. */
export function formatCardList(
  wantCards: boolean,
  rawCards: readonly InstalledCard[],
): { sections: string[]; cards: Record<string, unknown>[] } {
  if (!wantCards) return { sections: [], cards: [] }
  const cards = rawCards.map((c) => ({
    id: c.ref,
    name: c.name,
    description: c.description,
    use: c.use,
    columns: c.columns,
    enabled: c.enabled,
    version: c.version,
    source: c.source.kind,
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
  return { sections: [section], cards }
}

/** Validates and resolves one `{ kind: "card", id, enabled }` change for `switch_extension`. */
export function resolveCardSwitch(
  cards: readonly InstalledCard[],
  id: string,
  change: Record<string, unknown>,
  seen: Set<string>,
  extractListingId: (raw: string) => string | null,
  refuse: (message: string) => Error,
): {
  op: { kind: 'card_enabled'; card: InstalledCard; to: boolean }
  item: ExtensionSwitchItem
} | null {
  if (change.use !== undefined) throw refuse('use is only valid when kind is theme.')
  if (change.agents !== undefined) {
    throw refuse('agents is only valid when kind is plugin or skill.')
  }
  if (change.enabled === undefined) throw refuse(`Card change for "${id}" must specify enabled.`)
  if (typeof change.enabled !== 'boolean') throw refuse('enabled must be true or false.')

  const listingId = extractListingId(id)
  const card =
    findCard(cards, id) ??
    (listingId
      ? cards.find((c) => c.source.kind === 'marketplace' && c.source.listingId === listingId)
      : undefined)
  if (!card) {
    if (!id.includes('/')) {
      const sameBare = cards.filter((c) => c.id === id)
      if (sameBare.length > 1) {
        throw refuse(
          `Card id "${id}" is ambiguous (${sameBare.map((c) => c.ref).join(', ')}); ` +
            `pass the full author/id ref from ${LIST_EXTENSIONS}.`,
        )
      }
    }
    throw refuse(
      `There is no installed card "${id}". Call ${LIST_EXTENSIONS} with kind "card" for installed ids.`,
    )
  }
  const dedup = `card:${card.ref}:enabled`
  if (seen.has(dedup)) throw refuse(`Duplicate enabled change for card "${id}".`)
  seen.add(dedup)
  if (card.enabled === change.enabled) return null
  return {
    op: { kind: 'card_enabled', card, to: change.enabled },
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

/** Applies one `card_enabled` switch guarded by the card's live `installedAt` in the store queue. */
export async function applyCardSwitch(
  deps: CardExtensionDeps,
  live: InstalledCard,
  to: boolean,
): Promise<{
  entry: ExtensionRestore
  item: ExtensionSwitchItem
  step: { restores: ExtensionRestore[]; summary: string; undo(): Promise<void> }
} | null> {
  const prev = live.enabled
  if (prev === to) return null
  await deps.setCardEnabled(live.ref, to, {
    installedAt: live.installedAt,
    currentEnabled: prev,
  })
  const entry: ExtensionRestore = {
    kind: 'card_enabled',
    cardRef: live.ref,
    installedAt: live.installedAt,
    from: prev,
    to,
  }
  return {
    entry,
    item: {
      kind: 'card',
      id: live.ref,
      title: live.name,
      field: 'enabled',
      from: prev,
      to,
    },
    step: {
      restores: [entry],
      summary: `${to ? 'enabled' : 'disabled'} card "${live.name}"`,
      undo: async () => {
        await deps.setCardEnabled(live.ref, prev, {
          installedAt: live.installedAt,
          currentEnabled: to,
        })
      },
    },
  }
}

/** Plans installing one card from the Marketplace, a GitHub URL, or a local folder. */
export async function planInstallCard(
  ctx: CardPlanContext,
  id: string | undefined,
  source: string | undefined,
): Promise<CardInstallPlan> {
  const { deps, sessionId, passes, extractListingId, refuse } = ctx
  const cards = await deps.listCards()

  let preview: ExtensionInstallPreview
  let alwaysAsk: boolean
  let install: () => Promise<InstalledCard>

  if (id !== undefined) {
    const listingId = extractListingId(id)
    if (!listingId) {
      throw refuse(
        `Not a Kettu Marketplace card listing id: ${id}. Use ${SEARCH_MARKETPLACE} with kind "card", ` +
          'or pass a GitHub URL / local folder path in source.',
      )
    }
    const existing = cards.find(
      (card) => card.source.kind === 'marketplace' && card.source.listingId === listingId,
    )
    if (existing) {
      throw refuse(
        `Nothing was done: card "${existing.name}" is already installed (id ${existing.ref}). ` +
          `Use ${SWITCH_EXTENSION} to turn it on or off.`,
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
    const expectedRef = `${found.listing.handle}/${found.listing.slug}`
    const conflict = cards.find((card) => card.ref === expectedRef)
    if (conflict) {
      throw refuse(
        `Nothing was done: card "${conflict.name}" is already installed (id ${conflict.ref}). ` +
          `Use ${SWITCH_EXTENSION} to turn it on or off.`,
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
    install = async () => {
      const live = (await deps.listCards()).find(
        (card) =>
          card.ref === expectedRef ||
          (card.source.kind === 'marketplace' && card.source.listingId === listingId),
      )
      if (live) {
        throw new Error(
          `Card "${live.name}" is already installed (id ${live.ref}). Use ${SWITCH_EXTENSION} to turn it on or off.`,
        )
      }
      return deps.installMarketplaceCard(listingId)
    }
  } else {
    if (pluginOfCaller(sessionId) !== null) {
      throw refuse(
        'Nothing was done: Kettu asks the user before it adds this card, and a plugin has no ' +
          'session to ask them in. Only they add it, in the Marketplace.',
      )
    }
    const gh = githubSource(source!)
    if (!gh && /^https?:\/\//i.test(source!.trim())) {
      throw refuse('Enter a valid GitHub repository URL or a local folder path.')
    }
    alwaysAsk = true
    if (gh) {
      const existing = cards.find(
        (card) => card.source.kind === 'github' && sameGithubCardUrl(card.source.url, source!),
      )
      if (existing) {
        throw refuse(
          `Nothing was done: card "${existing.name}" is already installed (id ${existing.ref}). ` +
            `Use ${SWITCH_EXTENSION} to turn it on or off.`,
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
      install = async () => {
        const live = (await deps.listCards()).find(
          (card) => card.source.kind === 'github' && sameGithubCardUrl(card.source.url, source!),
        )
        if (live) {
          throw new Error(
            `Card "${live.name}" is already installed (id ${live.ref}). Use ${SWITCH_EXTENSION} to turn it on or off.`,
          )
        }
        return deps.installGithubCard(source!)
      }
    } else {
      const checked = await deps.previewLocalCard(source!)
      if (!checked.ok) {
        const detail = checked.problems.map((p) => `${p.path}: ${p.message}`).join('; ')
        throw refuse(`Nothing was done: not a valid card (${detail}).`)
      }
      const expectedRef = `${OWN_CARDS}/${checked.manifest.id}`
      const conflict = cards.find((card) => card.ref === expectedRef)
      if (conflict) {
        throw refuse(
          `Nothing was done: a card named "${checked.manifest.id}" is already installed ` +
            `(id ${conflict.ref}). Use ${SWITCH_EXTENSION} to turn it on or off.`,
        )
      }
      const snapshot = checked.files
      preview = {
        kind: 'card',
        installedId: null,
        listingId: null,
        name: checked.manifest.id,
        title: checked.manifest.name,
        publisher: null,
        trust: 'external',
        sourceKind: 'local',
        sourceLabel: source!,
        risk: 'caution',
      }
      install = () => deps.installLocalCard(source!, snapshot)
    }
  }

  if (alwaysAsk && pluginOfCaller(sessionId) !== null) {
    throw refuse(
      'Nothing was done: Kettu asks the user before it adds this card, and a plugin has no ' +
        'session to ask them in. Only they add it, in the Marketplace.',
    )
  }

  const canDirect = passes || (!alwaysAsk && deps.directAccess(sessionId))
  return {
    ask: { action: 'install', install: preview, items: [] },
    what: `install card "${preview.title}"`,
    canDirect,
    apply: async (asked) => {
      const installed = await install()
      const settledPreview: ExtensionInstallPreview = {
        ...preview,
        installedId: installed.ref,
        name: installed.id,
        title: preview.sourceKind === 'kettu' ? preview.title : installed.name,
      }
      const text = asked
        ? `Installed card "${installed.name}" (${installed.ref}). Sessions started from now on know this card.`
        : `Installed card "${installed.name}" (${installed.ref}); the user can undo this from the thread. Sessions started from now on know this card.`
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
          {
            kind: 'uninstall_card',
            cardRef: installed.ref,
            installedAt: installed.installedAt,
          },
        ],
        install: settledPreview,
      }
    },
  }
}

export type CardRestore = Extract<ExtensionRestore, { kind: 'uninstall_card' | 'card_enabled' }>

/** Pre-flight check before a multi-item Undo batch mutates anything. */
export function verifyCardRestore(
  cards: readonly InstalledCard[],
  item: CardRestore,
  stale: (message: string) => Error,
): void {
  const card = cards.find((c) => c.ref === item.cardRef)
  if (item.kind === 'uninstall_card') {
    if (!card) throw stale('The installed card is no longer present.')
    if (card.installedAt !== item.installedAt || !card.enabled) {
      throw stale(`${card.name} was changed since it was installed, so nothing was undone.`)
    }
    return
  }
  if (!card) throw stale('A card this change switched is no longer installed.')
  if (card.installedAt !== item.installedAt || card.enabled !== item.to) {
    throw stale(`${card.name} was changed again since, so nothing was undone.`)
  }
}

/** Applies a card Undo inside the store's serialized write queue, rethrowing stale races. */
export async function applyCardRestore(
  deps: CardExtensionDeps,
  item: CardRestore,
  stale: (message: string) => Error,
  alreadyMutated = false,
): Promise<void> {
  try {
    if (item.kind === 'uninstall_card') {
      await deps.removeCard(item.cardRef, { installedAt: item.installedAt })
    } else {
      await deps.setCardEnabled(item.cardRef, item.from, {
        installedAt: item.installedAt,
        currentEnabled: item.to,
      })
    }
  } catch (error) {
    if (error instanceof CardStateChangedError) {
      const base = error.message.endsWith('not installed.')
        ? 'A card this change switched is no longer installed.'
        : error.message.replace(/, so nothing was undone\.$/, '.')
      if (alreadyMutated) {
        throw new Error(
          `Undo partially applied before failing: ${base.replace(/\.$/, '')}, after earlier items were already reverted.`,
          { cause: error },
        )
      }
      const message =
        base.endsWith('no longer present.') || base.endsWith('no longer installed.')
          ? base
          : `${base.replace(/\.$/, '')}, so nothing was undone.`
      throw stale(message)
    }
    throw error
  }
}
