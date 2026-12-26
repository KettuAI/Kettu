import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'

/** The vendors Cursor leaves out, all of them together, where they do not offer their models. */
const BY_REGION = /claude|gpt|gemini/i

/** Whether the list has models, but none of the vendors that are left out by region. */
function lacksRegionalVendors(options: AgentOptions | undefined): boolean {
  // The models the list lacks are known by now and come with the next session.
  if (!options || options.newModels?.length) return false
  const model = options.config.find((o) => o.category === 'model' && o.type === 'select')
  const choices = model?.choices ?? []
  return choices.length > 1 && !choices.some((c) => BY_REGION.test(`${c.value} ${c.name}`))
}

/** Whether Cursor seems to have left models out for the place its requests come from. */
export function useModelsWithheld(hostId: string | null, status: AgentStatus | undefined): boolean {
  return useAgentOptionsStore(
    (s) =>
      status !== undefined &&
      harnessOf(status.id) === 'cursor' &&
      lacksRegionalVendors(optionsOn(s, hostId)[status.id]),
  )
}
