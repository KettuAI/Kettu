// The agent, model and level a work request's session runs on now, for the places that show them.

import type { AgentId } from '@shared/agents'
import { workerOfSummary } from '@shared/bot-worker'
import { useModelLine } from '@renderer/features/agents/model-line'
import { useSessionLevelName } from '@renderer/features/session/composer/level-name'
import { useModelName } from '@renderer/features/sidebar/use-model-name'
import { formatBotModelDisplay } from '@renderer/lib/bot-ui-state'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

/** What a request, or its card in a chat, keeps of its worker. */
export interface RequestWorkerRef {
  agentId: AgentId
  model?: string | null
  sessionId: string | null
}

/** The agent a request's session is on now, or the one the request names when that is not known. */
export function useRequestAgent({ agentId, sessionId }: RequestWorkerRef): AgentId {
  return useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : undefined)) ?? agentId
}

/**
 * Agent, model and level all come from the session once it is known, so none of what the request
 * was handed out with is mixed in after a switch.
 */
export function useRequestWorker(
  request: RequestWorkerRef,
  hostId: string | null,
): { agentId: AgentId; model: string | null; effort: string | null } {
  const { sessionId } = request
  const { providers } = useHostModelProviders(hostId)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const config = useThreadsStore((s) =>
    sessionId ? s.replicas[sessionId]?.state?.session.config : undefined,
  )
  const effort = useSessionLevelName({ summaryEffort: summary?.effort, config })
  const agentId = summary?.agentId ?? request.agentId
  const named = useModelName(summary && !summary.provider ? summary : null)
  const line = useModelLine()
  const kept = agentId === request.agentId ? request.model : null
  const model = named ?? (summary && workerOfSummary(summary).model) ?? kept
  return { agentId, model: formatBotModelDisplay(model, providers, line), effort }
}
