// The pack that a listing brought here.

import type { InstalledAvatarPack } from '@shared/avatar-packs'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'

/** The pack installed from a listing on the computer shown. */
export function useListingPack(listingId: string | null): InstalledAvatarPack | undefined {
  const { hostId } = useHostScope()
  const packs = useAvatarPacksStore(
    (s) => s.packsByHost[avatarPackHostKey(hostId)] ?? EMPTY_AVATAR_PACKS,
  )
  return packs.find(({ source }) => source.kind === 'marketplace' && source.listingId === listingId)
}
