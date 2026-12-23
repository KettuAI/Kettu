// Starting, following and retrying a harness's update where Settings shows the harness, through the
// queue that Settings > Updates and the sidebar's card share, so all of them show the same state.

import type { AgentStatus } from '@shared/agent-host'
import { updateAgents } from '@shared/agent-update-offer'
import {
  isTargetHarness,
  parseFleetHarnessKey,
  type FleetHarnessTarget,
} from '@shared/fleet-harness-updates'
import {
  closeFleetHarnessFailure,
  requestFleetHarnessUpdates,
  retryFleetHarnessUpdate,
} from '@renderer/features/updates/harness-updates'
import { usableAgents, type AgentsStoreHook } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useUpdatesStore } from '@renderer/stores/updates'

/** Where a harness's requested update is in the queue; null when none was asked for. */
export type HarnessUpdatePhase = 'installing' | 'waiting' | 'queued' | null

/** Follows the harness's update in the queue, whichever of its agents it was asked for through. */
export function useHarnessUpdatePhase(status: AgentStatus): HarnessUpdatePhase {
  const { hostId } = useHostScope()
  return useUpdatesStore((s) => {
    const isThis = (key: string): boolean => {
      const target = parseFleetHarnessKey(key)
      return target !== null && isTargetHarness(target, hostId, status.id)
    }
    if (s.fleetHarnessInstalling.some(isThis)) return 'installing'
    if (s.fleetHarnessWaiting.some(isThis)) return 'waiting'
    return s.fleetHarnessQueued.some(isThis) ? 'queued' : null
  })
}

/**
 * The agent the harness's update goes through: the one it was asked for already, else the one
 * Settings > Updates lists it by, so a request made on either page is the same one.
 */
export function updateTarget(
  agents: AgentsStoreHook,
  hostId: string | null,
  status: AgentStatus,
): FleetHarnessTarget {
  const { byId, order } = agents.getState()
  const asked = useUpdatesStore
    .getState()
    .fleetHarnessBatch.find((entry) => isTargetHarness(entry, hostId, status.id))
  if (asked && byId[asked.agentId]) return { hostId, agentId: asked.agentId }
  const own = usableAgents(order, byId).filter((s) => s.harnessId === status.harnessId)
  // With the host's checks off Updates lists none; an agent that is on then takes it.
  const listed = updateAgents(own)[0] ?? updateAgents(own, undefined, (s) => !s.disabled)[0]
  return { hostId, agentId: listed?.id ?? status.id }
}

/** Starts the update on offer; a program the user installed shows its command first. */
export function startHarnessUpdate(
  agents: AgentsStoreHook,
  hostId: string | null,
  status: AgentStatus,
): void {
  void requestFleetHarnessUpdates([updateTarget(agents, hostId, status)])
}

/** Runs a failed update again by the route it took. */
export function retryHarnessUpdate(
  agents: AgentsStoreHook,
  hostId: string | null,
  status: AgentStatus,
): void {
  const { task } = status
  const cli = task?.kind === 'update' ? task.method : status.cli?.update
  const { agentId } = updateTarget(agents, hostId, status)
  retryFleetHarnessUpdate(hostId, agentId, cli ? 'cli' : 'package')
}

/** Puts a failed update away, here and in the sidebar's card. */
export function dismissHarnessUpdate(
  agents: AgentsStoreHook,
  hostId: string | null,
  status: AgentStatus,
): void {
  closeFleetHarnessFailure(hostId, updateTarget(agents, hostId, status).agentId)
}
