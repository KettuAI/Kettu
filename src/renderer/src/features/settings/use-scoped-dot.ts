import type { AgentStatus } from '@shared/agent-host'
import { agentColor, type AgentColor } from '@shared/settings'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * An added agent's dot as the scoped host's settings have it, so a choice shows at once. A host
 * from before colors reports none and has no dot to choose.
 */
export function useScopedDot(status: AgentStatus | null): AgentColor | null {
  const { useSettingsStore } = useHostScope()
  const id = status?.color ? status.id : null
  return useSettingsStore((s) => (id ? agentColor(s.settings.addedAgents, id) : null))
}
