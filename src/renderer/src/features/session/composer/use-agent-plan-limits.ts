import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { supportsModelProviders } from '@shared/agent-providers'
import { harnessOf, type AgentId } from '@shared/thread'
import { accountKey, readAtOf, type PlanReading } from '@renderer/lib/plan-readings'
import {
  isAgentOfficialDisabled,
  useAgentProvidersStore,
  type HostProviderState,
} from '@renderer/stores/agent-providers'
import { agentsOn, planReadingsOf, useAgentsStore, type AgentsStore } from '@renderer/stores/agents'

const EMPTY_PLAN_READINGS: ReadonlyMap<string, PlanReading> = new Map()

/**
 * Selects only the winning `PlanLimit[]` reference for `agentId`'s account across local and
 * remote hosts, matching `planReadingsOf` + `newestLimits` tie-breaking without subscribing
 * callers to unrelated agent or host updates.
 */
function selectAgentNewestLimits(
  state: Pick<AgentsStore, 'byId' | 'order' | 'hosts'>,
  providersByHost: Record<string, HostProviderState>,
  hostId: string | null,
  agentId: AgentId | null,
): PlanLimit[] | undefined {
  if (!agentId) return undefined
  const target = agentsOn(state, hostId).byId[agentId]
  if (!target || isAgentOfficialDisabled(providersByHost, hostId, target)) return undefined
  const key = accountKey(target)
  if (key === null) return target.limits

  let bestLimits: PlanLimit[] | undefined
  let bestReadAt = -Infinity

  const scan = (agents: Partial<Record<AgentId, AgentStatus>>, candidateHostId: string | null) => {
    for (const candidate of Object.values(agents)) {
      if (
        !candidate ||
        candidate.limits.length === 0 ||
        isAgentOfficialDisabled(providersByHost, candidateHostId, candidate)
      ) {
        continue
      }
      if (accountKey(candidate) !== key) continue
      const readAt = readAtOf(candidate.limits)
      if (readAt === null) continue
      // Strictly greater keeps the exact first-seen tie-breaking order of newestReadings.
      if (bestLimits !== undefined && bestReadAt >= readAt) continue
      bestLimits = candidate.limits
      bestReadAt = readAt
    }
  }

  scan(state.byId, null)
  for (const [remoteHostId, hostAgents] of Object.entries(state.hosts)) {
    scan(hostAgents.byId, remoteHostId)
  }

  return bestLimits ?? target.limits
}

/** Subscribes only to the active agent's newest account plan limits. */
export function useAgentNewestLimits(
  hostId: string | null,
  agentId: AgentId | null,
): PlanLimit[] | undefined {
  const providerOfficialDisabled = useAgentProvidersStore((s) =>
    agentId
      ? supportsModelProviders(harnessOf(agentId)) &&
        s.byHost[hostId ?? '__local__']?.configs[agentId]?.officialDisabled === true
      : false,
  )
  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  return useAgentsStore((s) =>
    providerOfficialDisabled
      ? undefined
      : selectAgentNewestLimits(s, providersByHost, hostId, agentId),
  )
}

/**
 * Reads all account plan readings only while `enabled` is true; while disabled, returns a stable
 * empty map without re-rendering on agent or host store changes.
 */
export function usePlanReadingsWhen(enabled: boolean): ReadonlyMap<string, PlanReading> {
  const { byId, hosts } = useAgentsStore(
    useShallow((s) => (enabled ? { byId: s.byId, hosts: s.hosts } : { byId: null, hosts: null })),
  )
  const providersByHost = useAgentProvidersStore((s) => (enabled ? s.byHost : null))
  return useMemo(
    () =>
      byId && hosts
        ? planReadingsOf({ byId, hosts }, providersByHost ?? undefined)
        : EMPTY_PLAN_READINGS,
    [byId, hosts, providersByHost],
  )
}
