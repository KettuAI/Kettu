// The host's answers to the calls about cards for replies.

import type { HostMethod } from '@shared/agent-host'
import { validateCardFiles, type CardFileEntry } from '@shared/market-cards'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { CardDrafts } from '../reply-cards/drafts'
import { pageOf, type ReplyCardStore } from '../reply-cards/store'
import type { Handlers } from '../rpc'

const entryOf = (file: { path: string; data: Buffer }): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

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
    'cards.installMarketplace': async ({ id }) => {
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
        { version: listing.version },
      )
      if (!outcome.ok) {
        throw new HostError('invalid_params', outcome.problems[0]?.message ?? 'Not a card.')
      }
      await market.count(listing.id, listing.version, 'install')
      return { card: outcome.card }
    },
    'cards.setEnabled': ({ ref, enabled }) => cards.setEnabled(ref, enabled),
    'cards.remove': ({ ref }) => cards.remove(ref),
  }
}
