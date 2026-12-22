import { startingAgent } from '@shared/agent-availability'
import type { AgentId } from '@shared/thread'
import { agentsOn, usableAgents, type AgentsStore } from '@renderer/stores/agents'
import { cachedHostSettingsStateOf } from '@renderer/stores/host-scope'
import { canStart, menuAgents } from './start-options'

export interface HostDefaultAgentSetting {
  /** The chosen default agent, or the last used one, as `startingAgent` gives it. */
  defaultAgent: AgentId | null
  loaded: boolean
  disabled: boolean
}

/**
 * Resolves the initial agent for a target host using that host's own default agent setting.
 *
 * - When `defaultAgent` is set and startable on `hostId`, picks it.
 * - When `defaultAgent` is set but unavailable on `hostId`, safely falls back to the host's first
 *   startable agent.
 * - When `defaultAgent` is null ("Ask each time", or nothing used yet), picks the host's only
 *   startable agent if there is exactly one, otherwise returns null so the user chooses.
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
  if (setting.defaultAgent !== null) {
    const candidate = byId[setting.defaultAgent]
    if (!setting.disabled && candidate && canStart(candidate) && !candidate.hidden) {
      return setting.defaultAgent
    }
    return startable[0]?.id ?? null
  }
  return startable.length === 1 ? startable[0]!.id : null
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
    loaded,
    disabled: defaultAgent !== null && settings.disabledAgents.includes(defaultAgent),
  })
}
