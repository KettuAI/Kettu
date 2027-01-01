import type { AgentId, ConfigOption } from '@shared/thread'

/** Qoder labels its reasoning selector as a model; keep its wire id and values. */
export function normalizeQoderConfig(config: ConfigOption[], agentId?: AgentId): ConfigOption[] {
  if (agentId !== 'qoder') return config
  return config.map((option) =>
    option.id === 'reasoning_effort' && option.type === 'select' && option.category === 'model'
      ? { ...option, category: 'thought_level' }
      : option,
  )
}
