// The tile of something the user publishes: a theme by its colors, a pack by its first face, a Bot
// template by its avatar, and everything else by its own icon or its kind's, as the Marketplace
// shows it to everyone.

import type { MineListing, PublishKind } from '@shared/market-publish'
import type { MarketPublishAsk } from '@shared/thread'
import { BotTemplateTile, PackTile, SwatchTile } from './market-tiles'
import { usePublishedIcon } from './published-hooks'
import { listingSubject } from './published-model'
import type { TileSize } from './tile-art'
import { ItemTile } from './tiles'

export function MineTile({ listing, size = 'row' }: { listing: MineListing; size?: TileSize }) {
  const icon = usePublishedIcon(listing.id)
  if (listing.kind === 'theme' && listing.theme) {
    const { light, dark } = listing.theme.preview
    return <SwatchTile light={light} dark={dark} size={size} />
  }
  if (listing.kind === 'avatar-pack' && listing.avatarPack?.sample.length) {
    return <PackTile item={{ id: listing.id, avatarPack: listing.avatarPack }} size={size} />
  }
  if (listing.kind === 'bot-template' && listing.botTemplate?.avatar && !icon) {
    return <BotTemplateTile name={listing.name} avatar={listing.botTemplate.avatar} size={size} />
  }
  return <ItemTile subject={listingSubject(listing, icon)} size={size} />
}

/** The tile of something with no listing yet, by what its files say it is. */
export function NewTile({
  kind,
  slug,
  size = 'row',
}: {
  kind: PublishKind
  slug: string
  size?: TileSize
}) {
  return <ItemTile subject={listingSubject({ kind, slug })} size={size} />
}

/** The tile of what a checked folder publishes: its listing's, or its own on a first publish. */
export function DraftTile({
  ask,
  listing,
  size = 'row',
}: {
  ask: MarketPublishAsk
  listing: MineListing | null
  size?: TileSize
}) {
  if (listing) return <MineTile listing={listing} size={size} />
  const swatch = ask.theme?.swatch
  if (swatch?.bg) {
    const colors = { 'bg-app': swatch.bg, ...(swatch.fg ? { send: swatch.fg } : {}) }
    return <SwatchTile light={colors} size={size} />
  }
  return (
    <ItemTile
      subject={listingSubject({
        kind: ask.item.kind,
        harness: ask.item.harness,
        slug: ask.item.slug,
      })}
      size={size}
    />
  )
}
