import { isSubscriptionAccount, type TurnUsage } from '@shared/turn-usage'
import type { SubagentState } from '../session-updates'
import { buildTurnUsage, recordRows } from '../usage/record'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { usageModelOf } from './usage-values'

/** The usage of a subagent's run that ended now; null when its tokens or its model are unknown. */
export function subagentTurnUsage(
  agents: SessionManagerDeps['agents'],
  child: Live,
  state: Extract<SubagentState, { kind: 'idle' }>,
  now: number,
): TurnUsage | null {
  const { record } = child
  const model = state.model?.trim() || usageModelOf(child.thread.session.config) || record.model
  if (!state.tokens || !model) return null
  const status = agents.has(record.agentId) ? agents.status(record.agentId) : null
  const subscription = isSubscriptionAccount(
    record.agentId,
    status?.account ?? null,
    status?.limits ?? null,
  )
  const rows = recordRows({
    sessionId: child.id,
    acpSessionId: record.acpSessionId,
    agentId: record.agentId,
    project: record.projectPath,
    turnEntryId: '_',
    at: now,
    tokens: state.tokens,
    models: [{ model, tokens: state.tokens }],
    model,
  })
  return buildTurnUsage(rows, { subscription })
}
