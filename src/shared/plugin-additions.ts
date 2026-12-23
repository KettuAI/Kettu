// What a plugin's script adds beside what the user has: model providers and agents. Their ids name
// the plugin, so whose they are never has to be looked up, and none can have the id of one of the
// user's.

import { pluginAgent, type AgentId } from './agents'

const PROVIDER = /^(p[0-9a-f]{12})-([a-z0-9][a-z0-9_-]{0,47})$/

/** What a plugin may call a provider and an agent of its own. */
export const PLUGIN_PROVIDER_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/
export const PLUGIN_AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/

export { pluginAgent }

export function pluginProviderId(pluginId: string, name: string): string {
  return `${pluginId}-${name}`
}

/** The plugin a model provider came with, and what it calls it; null for one of the user's. */
export function pluginProvider(providerId: string): { pluginId: string; name: string } | null {
  const match = PROVIDER.exec(providerId)
  return match ? { pluginId: match[1]!, name: match[2]! } : null
}

export function pluginAgentId(pluginId: string, name: string): AgentId {
  return `plugin~${pluginId}-${name}`
}
