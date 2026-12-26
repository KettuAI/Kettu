// The page of a pack of Bot avatars that is here: its listing's, or for one added from a folder or
// GitHub a dialog over Installed, which this remembers.

import { create } from 'zustand'
import type { InstalledAvatarPack } from '@shared/avatar-packs'
import { openMarketplace } from '@renderer/stores/view'
import { itemKey } from './model'

export const useShownPack = create<{ id: string | null }>(() => ({ id: null }))

export function openPack({ id, source }: InstalledAvatarPack): void {
  if (source.kind === 'marketplace') {
    openMarketplace({
      item: itemKey({ kind: 'community', id: source.listingId }),
      tab: 'installed',
    })
    return
  }
  openMarketplace({ tab: 'installed', subtab: 'themes' })
  useShownPack.setState({ id })
}
