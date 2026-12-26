// The calls about packs of avatars for Bots.

import type {
  AvatarPackProblem,
  InstalledAvatarPack,
  MarketAvatarPackAsset,
  PackAvatarBundle,
} from './avatar-packs'

export interface AvatarPackContract {
  'avatarPacks.list': {
    params: undefined
    result: { packs: InstalledAvatarPack[] }
  }
  'avatarPacks.installFolder': {
    params: { path: string }
    result: { ok: true; pack: InstalledAvatarPack } | { ok: false; problems: AvatarPackProblem[] }
  }
  'avatarPacks.installMarketplace': {
    params: { id: string }
    result: { pack: InstalledAvatarPack }
  }
  'avatarPacks.remove': {
    params: { id: string }
    result: void
  }
  'avatarPacks.asset': {
    params: { packId: string; path: string }
    result: { dataUrl: string } | null
  }
  'avatarPacks.readAvatar': {
    params: { packId: string; avatarId: string }
    result: { bundle: PackAvatarBundle } | null
  }
  'avatarPacks.previewAsset': {
    params: { asset: MarketAvatarPackAsset }
    result: { dataUrl: string } | null
  }
}

export const AVATAR_PACK_METHODS = [
  'avatarPacks.list',
  'avatarPacks.installFolder',
  'avatarPacks.installMarketplace',
  'avatarPacks.remove',
  'avatarPacks.asset',
  'avatarPacks.readAvatar',
  'avatarPacks.previewAsset',
] as const satisfies readonly (keyof AvatarPackContract)[]
