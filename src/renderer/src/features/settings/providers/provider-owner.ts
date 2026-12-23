import type { AgentId } from '@shared/agents'
import { pluginProvider } from '@shared/plugin-additions'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'

/**
 * Opens the page of the plugin that added a provider, which is where its key and address are set;
 * false for one of the user's own.
 */
export function openProviderPlugin(providerId: string, hostId: string | null): boolean {
  const owner = pluginProvider(providerId)
  if (owner) openMarketplace({ item: `plugin:${owner.pluginId}`, tab: 'installed', hostId })
  return owner !== null
}

/**
 * Whether a provider came with a plugin and no agent uses it yet: the user turns such a one on for
 * an agent, and until then its models are in no menu, whatever its switch says.
 */
export function useUnusedOfPlugin(providerId: string): boolean {
  const { hostId, useAgentsStore } = useHostScope()
  const { configs, loaded } = useHostModelProviders(hostId)
  const used = useAgentsStore(({ byId, loaded: agentsLoaded }) => {
    if (!pluginProvider(providerId) || !loaded || !agentsLoaded) return true
    // The choices of an agent the user removed are kept, and it uses nothing.
    return Object.entries(configs).some(([agentId, config]) => {
      const agent = byId[agentId as AgentId]
      return (
        agent !== undefined &&
        agent.registered !== false &&
        config?.bindings.some((binding) => binding.providerId === providerId)
      )
    })
  })
  return !used
}
