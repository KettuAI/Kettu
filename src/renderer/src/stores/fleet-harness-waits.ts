import { fleetHarnessHostKey, parseFleetHarnessKey } from '@shared/fleet-harness-updates'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import type { HostInfo } from '@shared/remote/host-admin'
import { readHostAgents, useAgentsStore } from './agents'
import { useUpdatesStore } from './updates'

export function isHostInstallingHarness(hostId: string): boolean {
  const prefix = `${hostId}\0`
  const updates = useUpdatesStore.getState()
  if (
    updates.fleetHarnessInstalling.some((key) => key.startsWith(prefix)) ||
    updates.fleetHarnessQueued.some((key) => key.startsWith(prefix))
  ) {
    return true
  }
  const hostAgents = useAgentsStore.getState().hosts[hostId]
  if (!hostAgents) return false
  return Object.values(hostAgents.byId).some(
    (status) => status?.task?.state === 'running' || status?.state === 'installing',
  )
}

export function remoteBlockingHarnessHostIds(
  installing: readonly string[],
  queued: readonly string[],
): string[] {
  const selfPrefix = `${fleetHarnessHostKey(null)}\0`
  const ids: string[] = []
  const seen = new Set<string>()
  for (const list of [installing, queued]) {
    for (const key of list) {
      if (key.startsWith(selfPrefix)) continue
      const parsed = parseFleetHarnessKey(key)
      if (!parsed?.hostId || seen.has(parsed.hostId)) continue
      seen.add(parsed.hostId)
      ids.push(parsed.hostId)
    }
  }
  return ids
}

export function harnessRestartHoldHosts(
  installing: readonly string[],
  fleet: { harnessWaits: HarnessWaits; pendingActions: Record<string, string> },
  hosts: readonly HostStatus[],
  infos: Record<string, HostInfo>,
): string[] {
  const ids = new Set([
    ...installing,
    ...Object.keys(fleet.harnessWaits),
    ...Object.keys(fleet.pendingActions).filter((id) => id !== '__self__'),
  ])
  const labels: string[] = []
  for (const host of hosts) if (ids.delete(host.id)) labels.push(hostDisplayName(host))
  for (const id of ids) labels.push(infos[id]?.name ?? id)
  return labels
}

export async function refreshHarnessWait(
  hostId: string,
  disconnected: Map<string, object>,
  sync: Promise<void>,
  resume: () => void,
  failed: () => void,
): Promise<void> {
  const token = disconnected.get(hostId)
  if (!token) return
  await sync
  const current = () => disconnected.get(hostId) === token
  if (!current()) return
  try {
    await readHostAgents(hostId, { shouldApply: current })
  } catch {
    if (current()) failed()
  }
  if (!current()) return
  disconnected.delete(hostId)
  resume()
}

export function fleetUpdateMembership(
  state: { batchSkipped: Record<string, true>; batchMembers: Record<string, true> },
  key: string,
  join: boolean,
) {
  if (!join && !state.batchSkipped[key]) return state
  const skipped = { ...state.batchSkipped }
  delete skipped[key]
  return join
    ? {
        batchActive: true,
        batchMembers: { ...state.batchMembers, [key]: true as const },
        batchSkipped: skipped,
      }
    : { batchSkipped: skipped }
}

type Owner = 'manual' | 'batch' | 'auto'
export type HarnessWait = Partial<Record<Owner, true>>
export type HarnessWaits = Record<string, HarnessWait>

export function changeHarnessWait(
  waits: HarnessWaits,
  hostId: string,
  owner?: Owner,
  active = false,
): HarnessWaits {
  const previous = waits[hostId]
  if (owner ? Boolean(previous?.[owner]) === active : !previous) return waits
  const next = { ...waits }
  const entry = { ...previous }
  if (owner && active) entry[owner] = true
  else if (owner) delete entry[owner]
  if (owner && Object.keys(entry).length) next[hostId] = entry
  else delete next[hostId]
  return next
}
