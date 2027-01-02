// What runs a Bot's work now: the agent, model and level its session is on, which the user, a retry
// or a plan limit may have changed since the work was handed out.

import { encodeProviderModelChoice } from './agent-providers'
import { isAgentId, type AgentId } from './agents'
import type { SessionSummary } from './agent-host'

export interface BotWorker {
  limitWindow?: string
  /** The agent the session runs on now; absent from an older Kettu. */
  agentId?: AgentId
  /** Its model as a choice of that agent; null when not known yet, absent from an older Kettu. */
  model?: string | null
  /** Its confirmed effort level; null for none, absent from an older Kettu. */
  effort?: string | null
}

const MAX_VALUE_CHARS = 512

export function workerOfSummary(
  summary: Pick<SessionSummary, 'agentId' | 'model' | 'effort' | 'provider'>,
): BotWorker {
  const { agentId, provider, effort } = summary
  return {
    agentId,
    model: provider
      ? encodeProviderModelChoice(provider.providerId, provider.model)
      : (summary.model ?? null),
    ...(effort !== undefined ? { effort } : {}),
  }
}

/** A worker another computer told of, whose shape is checked; null when it names no agent. */
export function readBotWorker(value: BotWorker): (BotWorker & { agentId: AgentId }) | null {
  const { agentId, model, effort } = value
  if (!isAgentId(agentId)) return null
  const known = (text: unknown): text is string | null =>
    text === null || (typeof text === 'string' && text !== '' && text.length <= MAX_VALUE_CHARS)
  return {
    agentId,
    ...(known(model) ? { model } : {}),
    ...(known(effort) ? { effort } : {}),
  }
}
