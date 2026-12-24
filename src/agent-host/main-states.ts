// What the agent host tells main that a newer message of its kind replaces, while main takes none.

import type { HostToMain } from '@shared/host-control'

/** Kinds whose newest message says all their kind does. */
const STATES: ReadonlySet<string> = new Set<HostToMain['type']>([
  'host:agent-processes',
  'host:artifacts-changed',
  'host:badge',
  'host:busy-changed',
  'host:computer-hold',
  'host:live-activity',
  'host:projects',
  'host:sync-local-changed',
  'host:waiting',
])

export function mainStateKey(message: unknown): string | null {
  const { type } = message as HostToMain
  return STATES.has(type) ? type : null
}
