import { useContext } from 'react'
import { resolveAgentDot } from '@shared/agent-color'
import type { AgentColor } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useSettingsStore } from '@renderer/stores/settings'
import { AgentMarkHost } from './agent-mark-host'

/** The dot its host gives an added agent; none for a harness's default agent, or for no agent. */
export function useAgentDot(
  agent: AgentId | null,
  hostId: string | null | undefined,
): AgentColor | null {
  const scoped = useContext(AgentMarkHost)
  const host = hostId === undefined ? scoped : hostId
  const listed = useAgentsStore((s) => {
    if (agent === null) return undefined
    const status = agentsOn(s, host).byId[agent]
    return status ? (status.color ?? null) : undefined
  })
  // This computer's added agents live in settings, which load before statuses and update immediately.
  const addedAgents = useSettingsStore((s) =>
    agent !== null && host === null ? s.settings.addedAgents : undefined,
  )
  return resolveAgentDot({
    agentId: agent,
    hostId: host,
    statusColor: listed ?? null,
    statusLoaded: listed !== undefined,
    addedAgents,
  })
}
