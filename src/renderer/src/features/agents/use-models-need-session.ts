import type { AgentStatus } from '@shared/agent-host'
import { canStart } from '@renderer/features/session/new-session/start-options'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'

/** Whether the agent named models that only a session it opens would list. */
export function useModelsNeedSession(
  hostId: string | null,
  status: AgentStatus | undefined,
): boolean {
  const named = useAgentOptionsStore((s) =>
    Boolean(status && optionsOn(s, hostId)[status.id]?.newModels?.length),
  )
  return named && status !== undefined && canStart(status)
}
