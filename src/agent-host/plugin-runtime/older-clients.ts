// What a client from before plugins could add agents is sent (`PLUGIN_AGENTS_FEATURE`). It looks up
// what an agent can do by the program it runs, has nothing for a plugin's, and fails: all of it on
// the agent's page in Settings, and the session's view where the header lists several folders. So
// the agent is left out of its lists, which makes its sessions those of an agent that was removed:
// they open to be read and go on with another agent, and name their first folder alone.

import type { HostEvent, HostMethod } from '@shared/agent-host'
import { pluginAgent } from '@shared/agents'

const AGENT_LISTS: ReadonlySet<string> = new Set<HostMethod>([
  'agents.list',
  'agents.check',
  'agents.checkUpdates',
  'agents.reloadEnvironment',
])

/** Where an answer holds sessions' summaries, when it is not one or a list of them itself. */
const HOLDERS = ['summary', 'session', 'sessions', 'changed', 'related', 'items', 'hits'] as const

const isPluginAgent = (id: unknown): boolean => typeof id === 'string' && pluginAgent(id) !== null

/** The value without the folders of sessions on a plugin's agent; the same one when it has none. */
function withoutFolders<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    value.forEach((item: unknown, index) => {
      const next = withoutFolders(item)
      if (next !== item) (out ??= [...value])[index] = next
    })
    return (out ?? value) as T
  }
  const record = value as Record<string, unknown>
  if (record.folders !== undefined && isPluginAgent(record.agentId)) {
    const rest = { ...record }
    delete rest.folders
    return rest as T
  }
  let out: Record<string, unknown> | null = null
  for (const key of HOLDERS) {
    const next = withoutFolders(record[key])
    if (next !== record[key]) (out ??= { ...record })[key] = next
  }
  return (out ?? value) as T
}

export function resultWithoutPluginAgents(method: string, result: unknown): unknown {
  if (AGENT_LISTS.has(method) && Array.isArray(result)) {
    return result.filter((status: { id?: unknown }) => !isPluginAgent(status.id))
  }
  return withoutFolders(result)
}

/** The event as such a client gets it; null when it gets none. */
export function eventWithoutPluginAgents(event: HostEvent): HostEvent | null {
  if (event.type === 'agent.status') return isPluginAgent(event.status.id) ? null : event
  return event.type === 'session.summary' ? withoutFolders(event) : event
}
