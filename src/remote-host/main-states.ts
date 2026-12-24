// What the remote host tells main that a newer message of its kind replaces, while main takes none:
// on its control port, and on the ports for other hosts' sessions, as for a device that fell behind.

import type { RemoteHostToMain } from '@shared/host-control'
import type { LaneRules } from '@shared/paced-port'
import type { Resync } from '@shared/remote/protocol'
import { stateKey } from './outbox'

/** Kinds whose newest message says all their kind does. */
const STATES: ReadonlySet<string> = new Set<RemoteHostToMain['type']>([
  'remote-host:account-check',
  'remote-host:hosts',
  'remote-host:status',
  'remote-host:user-forwards-changed',
])

export const CONTROL_RULES: LaneRules = {
  key: (value) => {
    const message = value as RemoteHostToMain
    // A transfer reports its progress several times a second.
    if (message.type === 'remote-host:file-transfer-event') return `transfer:${message.item.id}`
    return STATES.has(message.type) ? message.type : null
  },
  last: (value) => (value as RemoteHostToMain).type === 'remote-host:stopped',
}

const RESYNC: Resync = { type: 'resync' }

export const HOST_PORT_RULES: LaneRules = {
  key: stateKey,
  droppable: isPatches,
  notice: RESYNC,
}

/** Session patches, which a resync makes up for. */
export function isPatches(message: unknown): boolean {
  const { type, event } = (message ?? {}) as { type?: unknown; event?: { type?: unknown } | null }
  return type === 'event' && event?.type === 'session.patches'
}
