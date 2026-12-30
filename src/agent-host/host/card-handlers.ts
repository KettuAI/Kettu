// The host's answers to the calls about cards for replies.

import type { HostMethod } from '@shared/agent-host'
import {
  CARD_LIMITS,
  validateCardFiles,
  type CardFileEntry,
  type InstalledCard,
} from '@shared/market-cards'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import { INSPECT_TAR_LIMITS } from '../marketplace/inspect'
import {
  downloadTarball,
  folderFiles,
  githubOriginUrl,
  githubSource,
  readTarball,
  tarballUrl,
} from '../marketplace/tarball'
import type { CardDrafts } from '../reply-cards/drafts'
import { pageOf, previewCardFolder, type ReplyCardStore } from '../reply-cards/store'
import type { CardExtensionDeps } from '../marketplace/extension-cards'
import type { Handlers } from '../rpc'

const GITHUB_JUNK = new Set(['.git', '.ds_store', 'thumbs.db', '.kettu-source.json'])

const entryOf = (file: { path: string; data: Buffer }): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

/** Downloads, validates, installs and counts a card listing from the Kettu Marketplace. */
export async function installMarketplaceCard(
  cards: ReplyCardStore,
  market: MarketCommunityService,
  id: string,
  options: { expectedRef?: string; noReplace?: boolean } = {},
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
    { version: listing.version, ...options },
  )
  if (!outcome.ok) {
    throw new HostError(
      outcome.conflict ? 'conflict' : 'invalid_params',
      outcome.problems[0]?.message ?? 'Not a card.',
    )
  }
  await market.count(listing.id, listing.version, 'install')
  return outcome.card
}

/** Downloads, validates and installs a card folder from a GitHub repository or subfolder URL. */
export async function installGithubCard(
  cards: ReplyCardStore,
  url: string,
  fetcher?: typeof fetch,
): Promise<InstalledCard> {
  const gh = githubSource(url)
  if (!gh) throw new HostError('invalid_params', 'Enter a valid GitHub repository URL.')
  const gz = await downloadTarball(tarballUrl(gh), INSPECT_TAR_LIMITS, fetcher)
  const tarball = await readTarball(gz, INSPECT_TAR_LIMITS)
  const rawFiles = folderFiles(tarball, gh.path, {
    files: CARD_LIMITS.files,
    bytes: CARD_LIMITS.bytes,
  })
  const files = rawFiles
    .filter((file) => !file.path.split('/').some((part) => GITHUB_JUNK.has(part.toLowerCase())))
    .map(entryOf)
  const outcome = await cards.install(
    files,
    { kind: 'github', url: githubOriginUrl(gh) },
    { noReplace: true },
  )
  if (!outcome.ok) {
    throw new HostError(
      outcome.conflict ? 'conflict' : 'invalid_params',
      outcome.problems.map((p) => `${p.path}: ${p.message}`).join('; ') || 'Not a card.',
    )
  }
  return outcome.card
}

/** Card hooks passed into `ExtensionTools`. */
export function cardExtensionDeps(
  cards: ReplyCardStore,
  market: () => MarketCommunityService,
): CardExtensionDeps {
  return {
    listCards: () => cards.list(),
    previewLocalCard: (folder) => previewCardFolder(folder),
    installMarketplaceCard: (listingId, expectedRef) =>
      installMarketplaceCard(cards, market(), listingId, { expectedRef, noReplace: true }),
    installLocalCard: async (folder, expectedRef) => {
      const outcome = await cards.installFolder(folder, { expectedRef, noReplace: true })
      if (!outcome.ok) {
        throw new Error(outcome.problems.map((p) => `${p.path}: ${p.message}`).join('; '))
      }
      return outcome.card
    },
    installGithubCard: (url) => installGithubCard(cards, url),
    removeCard: (ref, expected) => cards.remove(ref, expected),
    setCardEnabled: (ref, enabled, expected) => cards.setEnabled(ref, enabled, expected),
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
