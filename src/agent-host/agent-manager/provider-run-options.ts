// What the kept options of an agent learn from a session on one of Kettu's model providers. Its
// models, and the levels and model settings that come with them, are the provider's; the rest, such
// as the permission mode, is the agent's own.

import type { AgentOptions } from '@shared/agent-host'
import { isConfigValue, type AgentId, type ConfigOption } from '@shared/thread'

const PROVIDER_CATEGORIES: ReadonlySet<ConfigOption['category']> = new Set([
  'model',
  'model_config',
  'thought_level',
])

const isProviders = (option: ConfigOption): boolean => PROVIDER_CATEGORIES.has(option.category)

/** Whether both are the same option of the agent; it has one permission mode, whatever its id. */
const same = (a: ConfigOption, b: ConfigOption): boolean =>
  a.id === b.id || (a.category === 'mode' && b.category === 'mode')

/**
 * Whether an entry has options read from the agent. A provisional one with no model has only what a
 * session on a model provider left, so the agent's models are still to be read.
 */
export function hasAgentOptions(entry: AgentOptions): boolean {
  return entry.provisional ? entry.config.some(isProviders) : entry.config.length > 0
}

/**
 * The entry after a new session on a model provider listed `config`, or null when that adds
 * nothing. An agent with no options of its own yet stays provisional, so they are still read. One
 * that has them keeps its values, and an option whose value the session does not offer.
 */
export function afterProviderRun(
  agentId: AgentId,
  current: AgentOptions | undefined,
  config: readonly ConfigOption[],
): AgentOptions | null {
  const seen = config.filter((option) => !isProviders(option))
  if (seen.length === 0) return null
  const kept = current?.config ?? []
  const own = current !== undefined && !current.provisional
  const updated = kept.map((option) => {
    const fresh = seen.find((o) => same(o, option))
    if (!fresh) return option
    if (!own) return fresh
    return fresh.id === option.id && isConfigValue(fresh, option.value)
      ? { ...fresh, value: option.value }
      : option
  })
  const added = seen.filter((option) => !kept.some((o) => same(o, option)))
  return {
    ...(current ?? { agentId, levels: {}, remembered: {}, observedAt: 0, provisional: true }),
    config: [...added, ...updated],
  }
}
