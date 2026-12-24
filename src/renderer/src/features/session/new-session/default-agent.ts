import { startingAgent } from '@shared/agent-availability'
import type { AgentId } from '@shared/thread'
import { agentsOn, usableAgents, type AgentsStore } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { cachedHostSettingsStateOf } from '@renderer/stores/host-scope'
import { canStart, menuAgents } from './start-options'

export interface HostDefaultAgentSetting {
  /** The chosen default agent, or the last used one, as `startingAgent` gives it. */
  defaultAgent: AgentId | null
  /** The user chose it in Settings, rather than it being the last used one. */
  chosen: boolean
  loaded: boolean
  disabled: boolean
}

/**
 * Whether the user has a session with the agent on `hostId`. The first start and an install record
 * a last used agent nobody has used yet. Until the sessions are read, it counts as used.
 */
function hasUsed(hostId: string | null, agentId: AgentId): boolean {
  const { byId, loaded } = useSessionsStore.getState()
  if (hostId === null && !loaded) return true
  return Object.values(byId).some((s) => s.agentId === agentId && hostOfSession(s) === hostId)
}

/**
 * Resolves the initial agent for a target host using that host's own default agent setting.
 *
 * - When `defaultAgent` is set and startable on `hostId`, picks it.
 * - When `defaultAgent` is set but unavailable on `hostId`, safely falls back to the host's first
 *   startable agent.
 * - When `defaultAgent` is null ("Ask each time", or nothing used yet), picks the host's only
 *   startable agent if there is exactly one, otherwise returns null so the user chooses.
 * - An agent that failed to start is picked only when it is the user's own choice: set as the
 *   default, or used before.
 */
export function resolveHostDefaultAgent(
  hostId: string | null,
  agentsState: Pick<AgentsStore, 'loaded' | 'order' | 'byId' | 'hosts'>,
  setting: HostDefaultAgentSetting,
): AgentId | null {
  if (hostId !== null && !setting.loaded) return null

  const agentsLoaded = hostId === null ? agentsState.loaded : hostId in agentsState.hosts
  if (!agentsLoaded) {
    // Before this computer finishes its initial agent scan, trust its non-disabled default.
    if (hostId === null && setting.defaultAgent && !setting.disabled) {
      return setting.defaultAgent
    }
    return null
  }

  const { order, byId } = agentsOn(agentsState, hostId)
  const startable = menuAgents(usableAgents(order, byId))
  const working = startable.filter((status) => status.state !== 'failed')
  if (setting.defaultAgent !== null) {
    const candidate = byId[setting.defaultAgent]
    if (!setting.disabled && candidate && canStart(candidate) && !candidate.hidden) {
      const own = setting.chosen || candidate.state !== 'failed'
      if (own || hasUsed(hostId, setting.defaultAgent)) return setting.defaultAgent
    }
    return working[0]?.id ?? null
  }
  return startable.length === 1 ? (working[0]?.id ?? null) : null
}

/**
 * Synchronously reads a target host's default agent for actions that open a new session or routine.
 * Returns null while a remote host's settings are still loading so local defaults never leak across hosts.
 */
export function readHostDefaultAgent(
  hostId: string | null,
  agentsState: Pick<AgentsStore, 'loaded' | 'order' | 'byId' | 'hosts'>,
): AgentId | null {
  const { settings, loaded } = cachedHostSettingsStateOf(hostId)
  const defaultAgent = startingAgent(settings.general)
  return resolveHostDefaultAgent(hostId, agentsState, {
    defaultAgent,
    chosen: settings.general.defaultAgent !== null,
    loaded,
    disabled: defaultAgent !== null && settings.disabledAgents.includes(defaultAgent),
  })
}
