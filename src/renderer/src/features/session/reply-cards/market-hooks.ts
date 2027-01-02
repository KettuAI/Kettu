import { useEffect, useMemo } from 'react'
import type { InstalledCard } from '@shared/market-cards'
import { itemKey } from '@renderer/features/marketplace/model'
import { sessionHost } from '@renderer/lib/host'
import { loadCards, useHostCards, type HostCards } from '@renderer/stores/market-cards'
import { useThreadsStore } from '@renderer/stores/threads'
import { openMarketplace } from '@renderer/stores/view'

/** How long a list of the host's cards is taken as it is when a reply names one it does not hold. */
const FRESH_MS = 10_000

function useHostList(sessionId: string | null, wanted: boolean): HostCards | null {
  const hostId = sessionId === null ? null : sessionHost(sessionId)
  const list = useHostCards(hostId)
  const reads = wanted && sessionId !== null
  useEffect(() => {
    if (reads) void loadCards(hostId, FRESH_MS)
  }, [reads, hostId])
  return reads ? list : null
}

/**
 * The cards a reply in `sessionId` may name: the host's, and those its agent wrote there that wait
 * for the user. Null while unknown, and where none can be drawn.
 */
export function useReplyCards(
  sessionId: string | null,
  wanted: boolean,
): readonly InstalledCard[] | null {
  const list = useHostList(sessionId, wanted)
  return useMemo(() => {
    if (!list) return null
    const kept = new Set(list.cards.map((card) => card.ref))
    const waiting = list.waiting?.filter(
      (card) => card.waiting === sessionId && !kept.has(card.ref),
    )
    return waiting?.length ? [...list.cards, ...waiting] : list.cards
  }, [list, sessionId])
}

/** Whether the session's host can keep a card its agent writes. */
export const useKeepsCards = (sessionId: string | null, wanted: boolean): boolean =>
  (useHostList(sessionId, wanted)?.waiting ?? null) !== null

/** When the reply was written; null while it is being written, and where that is not known. */
const useWrittenAt = (sessionId: string | null, entryId: string | null): number | null =>
  useThreadsStore((s) => {
    const entry =
      sessionId === null || entryId === null
        ? undefined
        : s.replicas[sessionId]?.state?.byId[entryId]
    return (entry?.kind === 'agent' && entry.at) || null
  })

/**
 * The card `ref` that draws a block of the reply `entryId`: null without it, undefined until known.
 * One that waits for the user draws the replies after it, and earlier ones the user has none for.
 */
export function useInstalledCard(
  sessionId: string | null,
  entryId: string | null,
  ref: string,
): InstalledCard | null | undefined {
  const list = useHostList(sessionId, ref.includes('/'))
  const writtenAt = useWrittenAt(sessionId, entryId)
  if (sessionId === null) return null
  if (list === null) return undefined
  const kept = list.cards.find((card) => card.ref === ref) ?? null
  const waiting = list.waiting?.find((card) => card.ref === ref && card.waiting === sessionId)
  const after = waiting && (writtenAt === null || writtenAt >= waiting.installedAt)
  return waiting && (after || !kept) ? waiting : kept
}

/** Whether the reply came after the card was written, and so is the one to decide it under. */
export function useShowsWaiting(
  sessionId: string | null,
  entryId: string | null,
  card: InstalledCard,
): boolean {
  const writtenAt = useWrittenAt(sessionId, entryId)
  return card.waiting !== undefined && (writtenAt === null || writtenAt >= card.installedAt)
}

/** Opens what the Marketplace has on an installed card: its page, its plugin, or the list. */
export function openCard(card: InstalledCard, sessionId: string): void {
  const hostId = sessionHost(sessionId)
  if (card.source.kind === 'marketplace') {
    openMarketplace({
      item: itemKey({ kind: 'community', id: card.source.listingId }),
      tab: 'themes',
      hostId,
    })
  } else if (card.source.kind === 'plugin') {
    openMarketplace({
      item: itemKey({ kind: 'plugin', id: card.source.pluginId }),
      tab: 'installed',
      hostId,
    })
  } else openMarketplace({ tab: 'installed', subtab: 'themes', hostId })
}
