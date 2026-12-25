// What the pages of publishing share: the store of what the account published, whether it can
// publish now, picking a folder, and what is done to a listing in one click.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MineListing } from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { publishedStore, type PublishedStoreHook } from '@renderer/stores/market-published'
import { openMarketplace } from '@renderer/stores/view'
import { previewFirst } from './publish-flow'
import { previewItem, publishedItem } from './published-keys'
import { isClosed } from './published-model'

/** The Published store of the page's host. */
export function usePublishedStore(): PublishedStoreHook {
  const { hostId, request } = useHostScope()
  return publishedStore(hostId, request)
}

/** A plugin listing's icon as the host's data URL; null without one. */
export function usePublishedIcon(id: string | null | undefined): string | null {
  const store = usePublishedStore()
  return store((s) => (id ? (s.published?.icons?.[id] ?? null) : null))
}

/** Whether this host can open the publish wizard right away (signed in with cloud services on). */
export function useCanPublishNow(): boolean {
  const { hostId } = useHostScope()
  const accountStatus = useAccountStore((s) => s.status)
  const cloudOff = useCloudOffHere()
  const store = usePublishedStore()
  const hostAccount = store((s) => s.account)
  const isLocalHost = hostId === null
  const localSignedIn = isLocalHost && accountStatus?.state === 'signed-in' && !cloudOff
  return localSignedIn || Boolean(hostAccount)
}

/** The folder to check in the folder dialog, and the draft it publishes, if any. */
export interface FolderChoice {
  path: string
  draftId: string | null
}

/** Picks a folder of the page's host for the folder dialog; null when the user picked none. */
export function usePickFolder(): () => Promise<string | null> {
  const scope = useHostScope()
  return () => scope.api.dialogs.openProject()
}

/**
 * Turns a closed listing's files into a Kettu plugin written to a folder of its own, which is handed
 * on to be checked and published; `converting` while the files are fetched and converted.
 */
export function useConvertListing(onConverted: (choice: FolderChoice) => void): {
  convert: (listing: MineListing) => void
  converting: boolean
} {
  const scope = useHostScope()
  const [converting, setConverting] = useState(false)
  const convert = (listing: MineListing) => {
    setConverting(true)
    scope
      .request('market.convertListing', { id: listing.id })
      .then(
        (converted) => onConverted({ path: converted.path, draftId: null }),
        (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
      )
      .finally(() => setConverting(false))
  }
  return { convert, converting }
}

/** Opens a listing of the user's own, as its publisher or as others see it. */
export function openMine(listing: MineListing, asOthers = false): void {
  // Others can open neither what only its publisher sees nor what has no version yet.
  const seen = listing.visibility !== 'private' && listing.current !== null && !isClosed(listing)
  if (asOthers && seen && !listing.takenDown) {
    openMarketplace({ item: previewItem(listing.id), tab: 'published' })
    return
  }
  const item = publishedItem(listing.id)
  if (asOthers) previewFirst(item)
  openMarketplace({ item, tab: 'published' })
}

/** List again: back into the directory, as before it was unlisted. */
export function useRelist(): (listing: MineListing) => void {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = usePublishedStore()
  return (listing) => {
    void scope
      .request('market.updateListing', { id: listing.id, change: { visibility: 'public' } })
      .then(
        () => {
          toast(t('published.toast.listed', { name: listing.name }), undefined, {
            tone: 'success',
          })
          return store.getState().load()
        },
        (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
      )
  }
}

/** Unlists at once and offers an Undo toast to list the entry publicly again. */
export function useUnlist(): (listing: MineListing) => void {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const store = usePublishedStore()
  return (listing) => {
    void scope
      .request('market.updateListing', { id: listing.id, change: { visibility: 'unlisted' } })
      .then(
        () => {
          toast(t('published.toast.unlisted', { name: listing.name }), {
            label: t('common:actions.undo'),
            onClick: () => {
              void scope
                .request('market.updateListing', {
                  id: listing.id,
                  change: { visibility: 'public' },
                })
                .then(
                  () => store.getState().load(),
                  (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
                )
            },
          })
          return store.getState().load()
        },
        (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
      )
  }
}
