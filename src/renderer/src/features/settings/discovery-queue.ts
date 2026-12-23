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
  /** When its host ends it at the latest, on this window's `performance.now()`. */
  deadline: number
}

/** How long past its deadline a request waits for its end from the host. */
const DISCOVERY_GRACE_MS = 5_000

/** How long from now until a request with this deadline is given up on. */
export function graceLeft(deadline: number): number {
  return Math.max(0, deadline - performance.now()) + DISCOVERY_GRACE_MS
}

/**
 * The deadline of a request heard at `now`, a `performance.now()`: only from the time it has left,
 * since the host's clock may not be this computer's. One from an older host, which does not say,
 * may have all of its time.
 */
export function discoveryDeadline(request: AskingDiscovery, now: number): number {
  const whole = Math.max(0, request.expiresAt - request.startedAt)
  return now + Math.min(whole, request.remainingMs ?? whole)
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

/**
 * An approved question as it goes on: every request it was about, as last heard, until the last of
 * them ended. One computer's end neither changes what was approved nor asks about the others anew.
 */
export function keptDiscovery(
  approved: ShownDiscovery | null,
  entries: DiscoveryEntry[],
): ShownDiscovery | null {
  if (!approved) return null
  const now = approved.entries.map((kept) =>
    entries.find(
      (entry) => entry.key === kept.key && entry.request.startedAt === kept.request.startedAt,
    ),
  )
  if (now.every((entry) => entry === undefined)) return null
  return {
    group: approved.group,
    entries: approved.entries.map((kept, index) => now[index] ?? kept),
  }
}
