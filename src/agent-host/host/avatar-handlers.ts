// The host's answers to the calls about Bots' avatars and the avatar packs.

import type { HostMethod } from '@shared/agent-host'
import type { BotManager } from '../bots/manager'
import { HostError } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { MarketIcons } from '../marketplace/icons'
import type { Handlers } from '../rpc'

type AvatarMethod =
  | Extract<HostMethod, `avatarPacks.${string}`>
  | 'bots.uploadAvatar'
  | 'bots.applyPackAvatar'
  | 'bots.readAvatar'

export function avatarHandlers(
  bots: BotManager,
  market: MarketCommunityService,
  icons: MarketIcons,
): Pick<Handlers, AvatarMethod> {
  return {
    'bots.uploadAvatar': ({ botId, mimeType, dataBase64, crop }) =>
      bots.avatars.upload(botId, mimeType, dataBase64, crop),
    'bots.applyPackAvatar': ({ botId, packId, avatarId, palette, bundle }) =>
      bots.avatars.applyPack(botId, packId, avatarId, palette, bundle),
    'bots.readAvatar': ({ botId, file }) => bots.avatars.read(botId, file),
    'avatarPacks.list': async () => ({ packs: await bots.avatarPacks.list() }),
    'avatarPacks.installFolder': ({ path: folderPath }) =>
      bots.avatarPacks.installFromFolder(folderPath),
    'avatarPacks.installMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'avatar-pack')
      const outcome = await bots.avatarPacks.installFromFiles(
        files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.data) })),
        {
          kind: 'marketplace',
          listingId: listing.id,
          handle: listing.handle,
          slug: listing.slug,
          version: listing.version,
        },
        { expectedVersion: listing.version },
      )
      if (!outcome.ok) {
        throw new HostError(
          'invalid_params',
          outcome.problems[0]?.message ?? 'Invalid avatar pack package.',
        )
      }
      await market.count(listing.id, listing.version, 'install')
      return { pack: outcome.pack }
    },
    'avatarPacks.remove': ({ id }) => bots.avatarPacks.remove(id),
    'avatarPacks.asset': async ({ packId, path: assetPath }) => {
      const dataUrl = await bots.avatarPacks.readAssetDataUrl(packId, assetPath)
      return dataUrl ? { dataUrl } : null
    },
    'avatarPacks.readAvatar': async ({ packId, avatarId }) => {
      const bundle = await bots.avatarPacks.readAvatarBundle(packId, avatarId)
      return bundle ? { bundle } : null
    },
    'avatarPacks.previewAsset': async ({ asset }) => {
      const dataUrl = await icons.avatarAssetDataUrl(asset)
      return dataUrl ? { dataUrl } : null
    },
  }
}
