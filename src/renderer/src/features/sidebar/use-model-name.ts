import type { SessionSummary } from '@shared/agent-host'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { hostOfSession } from '@renderer/stores/sessions'

/** The session's model by the name its agent gives it, or as the agent names it when not known. */
export function useModelName(summary: SessionSummary | null): string | null {
  return useAgentOptionsStore((s) => {
    if (!summary?.model) return null
    const options = optionsOn(s, hostOfSession(summary))[summary.agentId]
    const option = options?.config.find((o) => o.category === 'model')
    const choice = option?.choices?.find((c) => c.value === summary.model)
    return choice?.name ?? summary.model
  })
}
