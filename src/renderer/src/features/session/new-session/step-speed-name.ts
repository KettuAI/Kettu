import { knownSpeedOption } from '@shared/workflow-fast'
import type { StepPick } from '@shared/workflow'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'

/** The name of the speed tier a step is pinned to; null for one on Standard or Fast. */
export function useStepSpeedName(pick: StepPick | null, hostId: string | null): string | null {
  const entry = useAgentOptionsStore((s) => (pick ? optionsOn(s, hostId)[pick.agentId] : undefined))
  const tier = pick?.serviceTier
  if (!pick || !tier) return null
  const offered = knownSpeedOption(entry, pick.model)?.choices?.find((c) => c.value === tier)
  return offered?.name ?? tier.charAt(0).toUpperCase() + tier.slice(1)
}
