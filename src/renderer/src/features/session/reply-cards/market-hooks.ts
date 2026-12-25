import { useEffect } from 'react'
import type { InstalledCard } from '@shared/market-cards'
import { itemKey } from '@renderer/features/marketplace/model'
import { sessionHost } from '@renderer/lib/host'
import { loadCards, useCards } from '@renderer/stores/market-cards'
import { openMarketplace } from '@renderer/stores/view'

/** How long a list of the host's cards is taken as it is when a reply names one it does not hold. */
const FRESH_MS = 10_000

/** The host's cards for a reply in `sessionId`; null while unknown, and where none can be drawn. */
export function useReplyCards(
  sessionId: string | null,
  wanted: boolean,
): readonly InstalledCard[] | null {
  const hostId = sessionId === null ? null : sessionHost(sessionId)
  const cards = useCards(hostId)
  const reads = wanted && sessionId !== null
  useEffect(() => {
    if (reads) void loadCards(hostId, FRESH_MS)
  }, [reads, hostId])
  return reads ? cards : null
}

/** The installed card `ref` names on the session's host: null without it, undefined until known. */
export function useInstalledCard(
  sessionId: string | null,
  ref: string,
): InstalledCard | null | undefined {
  const cards = useReplyCards(sessionId, ref.includes('/'))
  if (sessionId === null) return null
  return cards === null ? undefined : (cards.find((card) => card.ref === ref) ?? null)
}

/** Opens what the Marketplace has on an installed card: its page, or the list for one's own. */
export function openCard(card: InstalledCard, sessionId: string): void {
  const hostId = sessionHost(sessionId)
  if (card.source.kind === 'marketplace') {
    openMarketplace({
      item: itemKey({ kind: 'community', id: card.source.listingId }),
      tab: 'cards',
      hostId,
    })
  } else openMarketplace({ tab: 'installed', subtab: 'cards', hostId })
}
