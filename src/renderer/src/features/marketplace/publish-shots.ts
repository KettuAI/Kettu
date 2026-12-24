// The publish page's screenshots as they change: an existing listing's are saved to it at once, and
// a first publish's are kept by the flow and go up with its version.

import { useState } from 'react'
import type {
  ListingScreenshot,
  MarketIconType,
  MineListing,
  PublishScreenshot,
} from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { updatePublishFlowEdits } from './publish-flow'

/** One the page shows: the listing's own, a file of the folder, or an image added here. */
export type PageShot = ListingScreenshot | PublishScreenshot

/** What tells one from the others; an added image goes by a short hash of its bytes. */
export function shotKey(shot: PageShot): string {
  if ('sha256' in shot) return shot.sha256
  if ('path' in shot) return shot.path
  let hash = 0
  for (let i = 0; i < shot.data.length; i++) hash = (hash * 31 + shot.data.charCodeAt(i)) | 0
  return `image-${shot.data.length}-${hash >>> 0}`
}

const shotsKey = (shots: readonly PageShot[]): string => shots.map(shotKey).join('\n')

export interface PublishShots {
  shown: PageShot[]
  /** A change is being saved to the listing, and another has to wait. */
  busy: boolean
  /** Counts the refused changes, each of which draws them again as they were before the drag. */
  undone: number
  /** What a first publish sends; undefined while the folder's own stand as they are. */
  picked: PublishScreenshot[] | undefined
  add: (type: MarketIconType, data: string) => void
  arrange: (shots: PageShot[]) => void
}

export function usePublishShots({
  flowId,
  listing,
  own,
  folder,
  onSaved,
}: {
  flowId: string
  /** The listing changes are saved to; null for a first publish. */
  listing: MineListing | null
  own: PublishScreenshot[] | undefined
  /** The paths the folder names. */
  folder: string[]
  onSaved: () => void
}): PublishShots {
  const { request } = useHostScope()
  const [busy, setBusy] = useState(false)
  const [undone, setUndone] = useState(0)
  // What the listing shows after a change here, until the listings are read again.
  const [saved, setSaved] = useState<{ over: string; shots: ListingScreenshot[] } | null>(null)
  const listed = listing?.screenshots ?? []
  const over = shotsKey(listed)
  if (saved && saved.over !== over) setSaved(null)

  if (listing) {
    const shown = saved ? saved.shots : listed
    const save = (sent: Promise<MineListing>) => {
      setBusy(true)
      sent
        .then(
          (now) => {
            setSaved({ over, shots: now.screenshots ?? [] })
            onSaved()
          },
          (error: unknown) => {
            setSaved({ over, shots: shown })
            setUndone((n) => n + 1)
            toast(errorMessage(error), undefined, { tone: 'warning' })
          },
        )
        .finally(() => setBusy(false))
    }
    return {
      shown,
      busy,
      undone,
      picked: undefined,
      add: (type, data) => {
        if (!busy) save(request('market.uploadScreenshot', { id: listing.id, type, data }))
      },
      arrange: (next) => {
        if (busy) return
        const shots = next.filter((shot) => 'sha256' in shot)
        // Shown at once, and put back when the service refuses it.
        setSaved({ over, shots })
        const screenshots = shots.map((shot) => shot.sha256)
        save(request('market.updateListing', { id: listing.id, change: { screenshots } }))
      },
    }
  }

  // A file can leave the folder between two checks.
  const picked = own?.filter((shot) => !('path' in shot) || folder.includes(shot.path))
  const shown: PublishScreenshot[] = picked ?? folder.map((path) => ({ path }))
  const pick = (screenshots: PublishScreenshot[]) => updatePublishFlowEdits(flowId, { screenshots })
  return {
    shown,
    busy: false,
    undone,
    picked,
    add: (type, data) => {
      const next = { type, data }
      if (!shown.some((shot) => shotKey(shot) === shotKey(next))) pick([...shown, next])
    },
    arrange: (next) => pick(next.filter((shot): shot is PublishScreenshot => !('sha256' in shot))),
  }
}
