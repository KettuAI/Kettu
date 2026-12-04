// Queue selection for same-account discovery approval dialogs on desktop: batches requests of a
// single PairGroup when every computer in that batch is paired here and currently asking.

import type { DiscoveryRequestState, PairGroup } from '@shared/remote/discovery'

export type AskingDiscovery = Extract<DiscoveryRequestState, { state: 'confirm' }>

/** A discovery request waiting on this computer (`hostId` null) or on a connected remote host. */
export interface DiscoveryEntry {
  key: string
  hostId: string | null
  requestId: number
  request: AskingDiscovery
}

/** What the dialog asks about: one request, or every request of one multi-host batch. */
export type ShownDiscovery = { entries: DiscoveryEntry[]; group: PairGroup | null }

/**
 * The requests to ask about first: a batch whose every host this desktop app connects to and holds
 * a request of, or else the oldest request alone.
 */
export function nextShownDiscovery(
  entries: DiscoveryEntry[],
  relayIds: ReadonlyMap<string, string>,
): ShownDiscovery | null {
  const first = entries[0]
  if (!first) return null
  for (const entry of entries) {
    const group = entry.request.group
    if (!group || entry.hostId === null) continue
    const batch = group.hosts.map((relayId) =>
      entries.find(
        (other) =>
          other.hostId !== null &&
          other.request.group?.id === group.id &&
          relayIds.get(other.hostId) === relayId,
      ),
    )
    if (batch.every((found) => found !== undefined)) {
      return { entries: batch as DiscoveryEntry[], group }
    }
  }
  return { entries: [first], group: null }
}
