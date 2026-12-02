import type { AgentOptions } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'

export type ModelChoice = NonNullable<ConfigOption['choices']>[number]

/** An agent's models as last read, each listed once, in the agent's groups. */
export function modelGroups(
  options: AgentOptions | undefined,
): { group: string | null; models: ModelChoice[] }[] {
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  const choices = (option?.choices ?? []).filter((choice) => choice.shownAs === undefined)
  const groups: { group: string | null; models: ModelChoice[] }[] = []
  for (const choice of choices) {
    const group = choice.group ?? null
    const last = groups.at(-1)
    if (last && last.group === group) last.models.push(choice)
    else groups.push({ group, models: [choice] })
  }
  return groups
}

/** The name the agent lists a model by, as last read. */
export function modelName(options: AgentOptions | undefined, model: string): string | null {
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  return option?.choices?.find((choice) => choice.value === model)?.name ?? null
}

/** A pinned choice as one radio value: the agent and the model, which no model id holds. */
export const pinnedValue = (agentId: AgentId, model: string): string => `${agentId}\0${model}`
