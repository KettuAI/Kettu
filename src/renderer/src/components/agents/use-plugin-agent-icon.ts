import { useContext } from 'react'
import { harnessOf, type AgentId } from '@shared/thread'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { AgentMarkHost } from './agent-mark-host'

/** The icon a plugin gave the agent it added; null for one without, and for every other agent. */
export function usePluginAgentIcon(
  agent: AgentId | null,
  hostId: string | null | undefined,
): string | null {
  const scoped = useContext(AgentMarkHost)
  const host = hostId === undefined ? scoped : hostId
  return useAgentsStore((s) => {
    if (agent === null || harnessOf(agent) !== 'plugin') return null
    return agentsOn(s, host).byId[agent]?.plugin?.icon ?? null
  })
}
