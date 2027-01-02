import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'

export function isQoderAgent(agentId?: AgentId): boolean {
  return (
    agentId !== undefined && (harnessOf(agentId) === 'qoder' || harnessOf(agentId) === 'qoder-cn')
  )
}

/** Qoder labels its reasoning selector as a model; keep its wire id and values. */
export function normalizeQoderConfig(config: ConfigOption[], agentId?: AgentId): ConfigOption[] {
  if (!isQoderAgent(agentId)) return config
  return config.map((option) =>
    option.id === 'reasoning_effort' && option.type === 'select' && option.category === 'model'
      ? { ...option, category: 'thought_level' }
      : option,
  )
}
