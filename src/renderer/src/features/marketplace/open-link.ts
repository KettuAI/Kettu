import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { dialogOpen } from '@renderer/lib/overlay-layers'
import { openMarketplace } from '@renderer/stores/view'
import { useLinkOpens } from './link-held'
import { sharedItem } from './published-keys'

const WAIT_MS = 300

let waiting: { address: string; timer: ReturnType<typeof setInterval> } | null = null

function open(address: string): void {
  useLinkOpens.setState((s) => ({ count: s.count + 1 }))
  // This computer's Marketplace, whichever one the page was left on.
  openMarketplace({ item: sharedItem(address), tab: 'all', hostId: null })
}

/**
 * Opens the page of the listing an app link names. A dialog that is open keeps what is in it: the
 * page opens once it closes, and a newer link takes an older one's place.
 */
export function openMarketplaceLink(address: string): void {
  if (waiting) {
    waiting.address = address
    return
  }
  if (!dialogOpen()) {
    open(address)
    return
  }
  toast(i18n.t('marketplace:share.waitsForDialog'))
  const timer = setInterval(() => {
    if (!waiting || dialogOpen()) return
    clearInterval(timer)
    const next = waiting.address
    waiting = null
    open(next)
  }, WAIT_MS)
  waiting = { address, timer }
}
