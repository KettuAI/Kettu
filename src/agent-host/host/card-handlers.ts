// The host's answers to the calls about cards for replies.

import type { HostMethod } from '@shared/agent-host'
import type { PublishableKind } from '@shared/market-publish'
import { validateCardFiles, type CardFileEntry, type InstalledCard } from '@shared/market-cards'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { CardDrafts } from '../reply-cards/drafts'
import { extractGithubCardFiles } from '../reply-cards/github'
import { pageOf, previewLocalCardFolder, type ReplyCardStore } from '../reply-cards/store'
import type { Handlers } from '../rpc'

const entryOf = (file: { path: string; data: Buffer }): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

const problemText = (problems: readonly { path: string; message: string }[]): string =>
  problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)).join('; ')

async function installMarketplaceCard(
  cards: ReplyCardStore,
  market: MarketCommunityService,
  id: string,
  options: { createOnly?: boolean } = {},
): Promise<InstalledCard> {
  const { listing, files } = await market.download(id, 'card')
  const outcome = await cards.install(
    files.map(entryOf),
    {
      kind: 'marketplace',
      listingId: listing.id,
      handle: listing.handle,
      slug: listing.slug,
      version: listing.version,
    },
    { version: listing.version, createOnly: options.createOnly },
  )
  if (!outcome.ok) {
    throw new HostError('invalid_params', outcome.problems[0]?.message ?? 'Not a card.')
  }
  await market.count(listing.id, listing.version, 'install').catch(() => {})
  return outcome.card
}

export function cardExtensionDeps(cards: ReplyCardStore, market: () => MarketCommunityService) {
  return {
    searchCommunity: (query: { q?: string; kind?: PublishableKind }) =>
      market().directory(query, false, true),
    getListing: (id: string) => market().listing(id, true),
    listCards: () => cards.list(),
    previewLocalCard: (folder: string) => previewLocalCardFolder(folder),
    installMarketplaceCard: (listingId: string) =>
      installMarketplaceCard(cards, market(), listingId, { createOnly: true }),
    installLocalCard: async (
      folder: string,
      files: readonly CardFileEntry[],
    ): Promise<InstalledCard> => {
      const outcome = await cards.install(
        files,
        { kind: 'local', path: folder },
        { createOnly: true },
      )
      if (!outcome.ok) {
        throw new Error(problemText(outcome.problems))
      }
      return outcome.card
    },
    installGithubCard: async (url: string): Promise<InstalledCard> => {
      const { files, url: originUrl } = await extractGithubCardFiles(url)
      const outcome = await cards.install(
        files,
        { kind: 'github', url: originUrl },
        { createOnly: true },
      )
      if (!outcome.ok) {
        throw new Error(problemText(outcome.problems))
      }
      return outcome.card
    },
    setCardEnabled: (
      ref: string,
      enabled: boolean,
      expected?: { installedAt: number; currentEnabled: boolean },
    ) => cards.setEnabled(ref, enabled, expected),
    removeCard: (ref: string, expected?: { installedAt: number }) => cards.remove(ref, expected),
  }
}

export function cardHandlers(
  cards: ReplyCardStore,
  drafts: CardDrafts,
  market: MarketCommunityService,
): Pick<Handlers, Extract<HostMethod, `cards.${string}`>> {
  return {
    'cards.list': async () => ({ cards: await cards.list(), waiting: await drafts.list() }),
    'cards.page': ({ ref, waiting }) => (waiting ? drafts.page(ref) : cards.page(ref)),
    'cards.keep': ({ ref, ...words }) => drafts.keep(ref, words),
    'cards.drop': ({ ref }) => drafts.drop(ref),
    'cards.preview': async ({ id }) => {
      const files = (await market.download(id, 'card')).files.map(entryOf)
      const checked = validateCardFiles(files)
      if (!checked.ok) {
        throw new HostError('invalid_params', checked.problems[0]?.message ?? 'Not a card.')
      }
      return {
        version: checked.manifest.version,
        page: pageOf(checked.page, files),
        sample: checked.sample,
      }
    },
    'cards.installFolder': ({ path }) => cards.installFolder(path),
    'cards.installMarketplace': async ({ id }) => ({
      card: await installMarketplaceCard(cards, market, id),
    }),
    'cards.setEnabled': ({ ref, enabled }) => cards.setEnabled(ref, enabled),
    'cards.remove': ({ ref }) => cards.remove(ref),
  }
}
