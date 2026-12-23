// How a Bot's message runs in a session it did not start, and what is said when it cannot.

import { botTurnLevel, scopeLevelOf, scopeOfLevel } from '@shared/bot-grants'
import { readHoldOf } from '@shared/bot-read-agents'
import { BOT_GATED_HARNESSES, type BotGrantLevel } from '@shared/bots'
import { harnessOf } from '@shared/agents'
import type { ModeRank } from '@shared/permission-modes'
import { askingModeForScope, type PermissionScope } from '@shared/routines'
import type { AgentId, ConfigOption, FromSession } from '@shared/thread'
import { t } from '../i18n'
import type { Live } from './live'

/** As the session is, or in `mode` with Kettu answering inside `scope`. */
export type BotTurnPlan =
  { optionId: string; mode: string; scope: PermissionScope | null } | { mode: null }

/** The plan for a turn at `level`; null when the agent has no mode narrow enough. */
export function planBotTurn(
  live: Live,
  level: BotGrantLevel,
  outside: boolean,
  rankOf: (agentId: AgentId, config: readonly ConfigOption[]) => ModeRank | null,
): BotTurnPlan | null {
  const config = live.thread.session.config
  const restore = live.record.botTurnRestore
  // While a Bot's lowered mode is still set, the user's own mode is the one to compare with.
  const userConfig = restore
    ? config.map((option) =>
        option.id === restore.optionId ? { ...option, value: restore.value } : option,
      )
    : config
  const agentId = live.record.agentId
  if (outside && level === 'read' && readHoldOf(agentId) === 'none') return null
  const turn = botTurnLevel(level, rankOf(agentId, userConfig))
  if (!turn.lowers || turn.level === 'full') return { mode: null }
  const asking = askingModeForScope(agentId, scopeLevelOf(turn.level))
  const option = config.find(
    (candidate) => candidate.category === 'mode' && candidate.type === 'select',
  )
  if (asking === null || !option || !option.choices?.some((c) => c.value === asking)) {
    return null
  }
  return {
    optionId: option.id,
    mode: asking,
    scope: BOT_GATED_HARNESSES.has(harnessOf(agentId)) ? scopeOfLevel(turn.level) : null,
  }
}

/** What the owner is told of dropped messages; null when only webhook calls were, which say so. */
export function droppedNotice(batch: readonly { from?: FromSession }[], agent: string) {
  if (batch.every((item) => item.from?.webhookCall)) return null
  return {
    severity: 'warning' as const,
    title: t('session.messageDropped.title'),
    description: t('session.messageDropped.description', {
      from: batch[0]!.from?.title ?? '',
      agent,
    }),
  }
}
