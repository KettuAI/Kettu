// Which agents a model provider is on for, as set from the provider's side: on its own page, and
// while it is added.

import { useMemo } from 'react'
import {
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import type { AgentStatus } from '@shared/agent-host'
import type { ModelProvider, ProviderEndpoints } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { errorMessage, type HostRequest } from '@renderer/lib/host'
import {
  getHostProviderState,
  loadHostModelProviders,
  toggleAgentProvider,
} from '@renderer/stores/agent-providers'
import { isRunnableHarness, usableAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { ensureProtocolBridge } from '@renderer/stores/protocol-bridge'

/** The host's agents that can reach a provider with these addresses, in the user's order. */
export function useAgentsFor(endpoints: ProviderEndpoints): AgentStatus[] {
  const { useAgentsStore } = useHostScope()
  const order = useAgentsStore((state) => state.order)
  const byId = useAgentsStore((state) => state.byId)
  return useMemo(
    () =>
      usableAgents(order, byId).filter(
        (agent) =>
          isRunnableHarness(agent) &&
          supportsModelProviders(agent.harnessId) &&
          resolveProviderRoute(agent.harnessId, { endpoints }, null).kind !== 'unavailable',
      ),
    [order, byId, endpoints],
  )
}

/** Whether the agent's own page shows the provider as on. */
export function isOnFor(
  agent: AgentStatus,
  provider: ModelProvider,
  config: AgentProvidersConfig | undefined,
): boolean {
  const binding = config?.bindings.find((item) => item.providerId === provider.id)
  return (
    binding !== undefined &&
    resolveProviderRoute(agent.harnessId, provider, binding).kind !== 'unavailable'
  )
}

export interface ProviderAgentsFailure {
  agentIds: AgentId[]
  /** Why the first of them failed. */
  reason: string
}

/** Turns a provider on or off for several agents; null when it worked for all of them. */
export async function setProviderForAgents(
  hostId: string | null,
  provider: ModelProvider,
  agentIds: readonly AgentId[],
  on: boolean,
  request: HostRequest,
): Promise<ProviderAgentsFailure | null> {
  // A switch is saved with the agent's other providers, so these have to be known first.
  if (!getHostProviderState(hostId)?.loaded) await loadHostModelProviders(hostId)
  const state = getHostProviderState(hostId)
  if (!state?.loaded) return { agentIds: [...agentIds], reason: state?.error ?? '' }

  const results = await Promise.allSettled(
    agentIds.map((agentId) => toggleAgentProvider(hostId, agentId, provider.id, on, request)),
  )
  const failed: AgentId[] = []
  let reason = ''
  let converts = false
  results.forEach((result, index) => {
    const agentId = agentIds[index]!
    if (result.status === 'rejected') {
      reason ||= errorMessage(result.reason)
      failed.push(agentId)
      return
    }
    const binding = result.value.bindings.find((item) => item.providerId === provider.id)
    converts ||= !!binding && resolveProviderRoute(agentId, provider, binding).kind === 'convert'
  })
  // The converter is downloaded the first time a provider that needs it is turned on.
  if (converts) ensureProtocolBridge(hostId)
  return failed.length > 0 ? { agentIds: failed, reason } : null
}
