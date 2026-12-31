// The tile of a listing known by its looks: a theme by its two grounds and what it colors, a pack
// of Bot avatars by its first face. Everything else has its own icon, or its kind's.

import { useMemo, type CSSProperties } from 'react'
import type { InstalledAvatarPack } from '@shared/avatar-packs'
import type { BotTemplateAvatarSpec, MarketBotTemplateAvatar } from '@shared/bot-templates'
import type { CommunityItem } from '@shared/market-community'
import { templateAnimal } from '@shared/template-view'
import type { ThemeColors } from '@shared/themes'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { previewColors } from '@renderer/features/settings/theme-colors'
import { useMarketFace } from '@renderer/stores/market-pictures'
import { packStage, themeAccent } from './look-colors'
import { CommunitySampleThumb, PackAvatarThumb } from './pack-faces'
import { useListingPack } from './use-listing-pack'
import { communitySubject, type TileSize } from './tile-art'
import { ItemTile } from './tiles'

const sized = (size: TileSize) => (size === 'row' ? undefined : size)

/** A theme's tile: light and dark across the corner, each with its accent. */
export function SwatchTile({
  light,
  dark,
  size = 'row',
}: {
  light?: ThemeColors
  dark?: ThemeColors
  size?: TileSize
}) {
  // A theme for one mode is that mode on both halves.
  const dayMode = light || !dark ? 'light' : 'dark'
  const nightMode = dark || !light ? 'dark' : 'light'
  const day = previewColors(light ?? dark, dayMode)['bg-app']
  const night = previewColors(dark ?? light, nightMode)['bg-app']
  return (
    <span
      aria-hidden
      className="k-mkt-tile mkt-swatch"
      data-size={sized(size)}
      data-filled=""
      style={
        {
          background: `linear-gradient(135deg, ${day} 50%, ${night} 50%)`,
        } as CSSProperties
      }
    >
      <i style={{ background: themeAccent(light ?? dark, dayMode) }} />
      <i style={{ background: themeAccent(dark ?? light, nightMode) }} />
    </span>
  )
}

/** A pack's tile: its first face on the ground of the pack. */
export function PackTile({
  item,
  pack,
  size = 'row',
}: {
  item: Pick<CommunityItem, 'id' | 'avatarPack' | 'avatarPackPreviews'> | null
  pack?: InstalledAvatarPack
  size?: TileSize
}) {
  const [avatar] = pack?.avatars ?? []
  const [sample] = item?.avatarPack?.sample ?? []
  const face = size === 'big' ? 52 : 34
  return (
    <span
      aria-hidden
      className="k-mkt-tile mkt-face-tile"
      data-size={sized(size)}
      data-filled=""
      style={packStage(item?.id ?? pack?.id ?? '')}
    >
      {pack && avatar ? (
        <PackAvatarThumb pack={pack} avatar={avatar} state="idle" size={face} />
      ) : (
        sample && (
          <CommunitySampleThumb
            sample={sample}
            previews={item?.avatarPackPreviews?.[sample.id]}
            state="idle"
            size={face}
          />
        )
      )}
    </span>
  )
}

/** A Bot template's tile: its own picture or built-in animal, filling the tile. */
export function BotTemplateTile({
  name,
  avatar,
  staticDataUrl,
  size = 'row',
}: {
  name: string
  avatar?: MarketBotTemplateAvatar | BotTemplateAvatarSpec | null
  staticDataUrl?: string | null
  size?: TileSize
}) {
  const px = size === 'big' ? 56 : size === 'small' ? 28 : size === 'compact' ? 32 : 40
  const listed = avatar?.mode === 'static' && 'idleUrl' in avatar && !staticDataUrl ? avatar : null
  const asset = useMemo(
    () => listed && { url: listed.idleUrl, type: listed.idleType, sha256: listed.idleSha256 },
    [listed],
  )
  const read = useMarketFace(asset)
  const picture = staticDataUrl ?? read
  const face = picture ? ({ kind: 'image', file: 'avatar.png' } as const) : templateAnimal(avatar)
  if (!face) return <ItemTile subject={{ kind: 'bot-template', name }} size={size} />
  return (
    <span className="k-mkt-tile mkt-bot-tile" data-size={sized(size)} data-filled="" aria-hidden>
      <BotAvatar avatar={face} name={name} imageDataUrl={picture} size={px} />
    </span>
  )
}

/** What of a listing its tile is drawn from. */
export type ListingLooks = Parameters<typeof communitySubject>[0] &
  Pick<
    CommunityItem,
    'theme' | 'avatarPack' | 'avatarPackPreviews' | 'botTemplate' | 'botTemplateAvatar'
  > & { name?: string }

export function ListingTile({ item, size = 'row' }: { item: ListingLooks; size?: TileSize }) {
  const pack = useListingPack(item.kind === 'avatar-pack' ? item.id : null)
  if (item.kind === 'theme' && item.theme) {
    return (
      <SwatchTile light={item.theme.preview.light} dark={item.theme.preview.dark} size={size} />
    )
  }
  if (item.kind === 'avatar-pack' && (pack || item.avatarPack?.sample.length)) {
    return <PackTile item={item} pack={pack} size={size} />
  }
  if (item.kind === 'bot-template' && (item.botTemplateAvatar || item.botTemplate?.avatar)) {
    return (
      <BotTemplateTile
        name={item.name ?? item.slug}
        avatar={item.botTemplate?.avatar ?? null}
        staticDataUrl={item.botTemplateAvatar ?? null}
        size={size}
      />
    )
  }
  return <ItemTile subject={communitySubject(item)} size={size} />
}
