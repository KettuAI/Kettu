// The screenshots a first publish shows, as the publish page left them: the folder's own, which go
// up with the version, and ones added on the page, which go to the listing once it exists.

import { createHash } from 'node:crypto'
import type {
  MarketCall,
  MarketFailure,
  MineListing,
  PublishScreenshot,
} from '@shared/market-publish'
import { checkPreviewImage } from '../plugins/icon'
import { MarketCallError } from './market-call-error'

type ScreenshotUpload = Omit<Extract<MarketCall, { kind: 'screenshot' }>, 'kind' | 'id'>

export interface PickedScreenshots {
  /** The folder's own that stay, by path. */
  paths: string[]
  /** Every one to show, by SHA-256, in order. */
  order: string[]
  /** The ones added on the page, by SHA-256. */
  added: Map<string, ScreenshotUpload>
  /** Why one of them is left out. */
  error: string | null
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')

/** Reads what the page sent against the folder's files; one that is no image is left out. */
export function pickScreenshots(
  given: readonly PublishScreenshot[],
  files: readonly { path: string; data: Uint8Array }[],
): PickedScreenshots {
  const picked: PickedScreenshots = { paths: [], order: [], added: new Map(), error: null }
  for (const shot of given) {
    let hash: string
    if ('path' in shot) {
      const file = files.find((each) => each.path === shot.path)
      if (!file) {
        picked.error ??= `The screenshot ${shot.path} is not in the folder.`
        continue
      }
      hash = sha256(file.data)
      picked.paths.push(shot.path)
    } else {
      const data = Buffer.from(shot.data, 'base64')
      const checked = checkPreviewImage(data, shot.type)
      if (!checked.ok) {
        picked.error ??= `The screenshot ${checked.reason}.`
        continue
      }
      hash = sha256(data)
      picked.added.set(hash, { type: shot.type, data: shot.data })
    }
    if (!picked.order.includes(hash)) picked.order.push(hash)
  }
  return picked
}

/**
 * Has a listing just published show the picked screenshots, in their order. The version is out by
 * now, so a refusal is returned with the listing as it is then.
 */
export async function showScreenshots(
  call: (
    call: Extract<MarketCall, { kind: 'screenshot' }> | Extract<MarketCall, { kind: 'update' }>,
  ) => Promise<MineListing>,
  published: MineListing,
  picked: PickedScreenshots,
): Promise<{ listing: MineListing; failure: MarketFailure | null }> {
  const { id } = published
  let listing = published
  const shown = (): string[] => (listing.screenshots ?? []).map((shot) => shot.sha256)
  const arrange = async (order: string[]): Promise<void> => {
    if (order.join() === shown().join()) return
    listing = await call({ kind: 'update', id, change: { screenshots: order } })
  }
  try {
    // The ones taken off go first, as a listing holds only so many.
    await arrange(shown().filter((hash) => picked.order.includes(hash)))
    for (const hash of picked.order) {
      const upload = picked.added.get(hash)
      if (upload && !shown().includes(hash)) {
        listing = await call({ kind: 'screenshot', id, ...upload })
      }
    }
    await arrange(picked.order.filter((hash) => shown().includes(hash)))
    return { listing, failure: null }
  } catch (error) {
    if (!(error instanceof MarketCallError)) throw error
    return { listing, failure: error.failure }
  }
}
