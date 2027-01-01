// How a Bot's message runs in a session it did not start, and what is said when it cannot.

import { botTurnLevel, scopeLevelOf, scopeOfLevel } from '@shared/bot-grants'
import { readHoldOf } from '@shared/bot-read-agents'
import { BOT_GATED_HARNESSES, type BotGrantLevel } from '@shared/bots'
import { harnessOf } from '@shared/agents'
import { isRankedHarness, permissionModeRank, type ModeRank } from '@shared/permission-modes'
import { askingModeForScope, type PermissionScope } from '@shared/routines'
import type { AgentId, ConfigOption, FromSession } from '@shared/thread'
import { t } from '../i18n'
import type { Live } from './live'

/** As the session is, or in `mode` with Kettu answering inside `scope`. */
export type BotTurnPlan =
  { optionId: string; mode: string; scope: PermissionScope | null } | { mode: null }

/**
 * The plan for a turn at `level`; null when the agent has no mode narrow enough. A Routine's turn
 * (`proven`) below full access goes only by the modes its agent lists: one it is in that Kettu does
 * not know is never taken for a narrow one, and in an agent Kettu answers for it keeps its scope
 * even in the mode the session is in, so no grant of the owner's answers for it.
 */
export function planBotTurn(
  live: Live,
  level: BotGrantLevel,
  outside: boolean,
  rankOf: (agentId: AgentId, config: readonly ConfigOption[]) => ModeRank | null,
  proven = false,
): BotTurnPlan | null {
  const config = live.thread.session.config
  const option = modeOptionIn(config)
  if (proven && level !== 'full' && !option?.choices?.length) return null
  const restore = live.record.botTurnRestore
  // While a Bot's lowered mode is still set, the user's own mode is the one to compare with.
  const userConfig = restore
    ? config.map((item) =>
        item.id === restore.optionId ? { ...item, value: restore.value } : item,
      )
    : config
  const agentId = live.record.agentId
  if (outside && level === 'read' && readHoldOf(agentId) === 'none') return null
  const known = !proven || knownMode(agentId, userConfig)
  const turn = botTurnLevel(level, known ? rankOf(agentId, userConfig) : null)
  if (turn.level === 'full') return { mode: null }
  const gated = BOT_GATED_HARNESSES.has(harnessOf(agentId))
  if (!turn.lowers) {
    const mode = option?.value
    if (!proven || !gated || !option || typeof mode !== 'string') return { mode: null }
    return { optionId: option.id, mode, scope: scopeOfLevel(turn.level) }
  }
  const asking = askingModeForScope(agentId, scopeLevelOf(turn.level))
  if (asking === null || !option || !option.choices?.some((c) => c.value === asking)) {
    return null
  }
  return { optionId: option.id, mode: asking, scope: gated ? scopeOfLevel(turn.level) : null }
}

function modeOptionIn(config: readonly ConfigOption[]): ConfigOption | undefined {
  return config.find((candidate) => candidate.category === 'mode' && candidate.type === 'select')
}

/** Whether the session is in a mode its agent lists, and Kettu ranks it where it ranks modes. */
function knownMode(agentId: AgentId, config: readonly ConfigOption[]): boolean {
  const option = modeOptionIn(config)
  const value = option?.value
  if (typeof value !== 'string' || !option?.choices?.some((c) => c.value === value)) return false
  const harness = harnessOf(agentId)
  return !isRankedHarness(harness) || permissionModeRank(harness, value) !== null
}

/** What the owner is told of dropped messages; null when only webhook calls were, which say so. */
export function droppedNotice(batch: readonly { from?: FromSession }[], agent: string) {
  if (batch.every((item) => item.from?.webhookCall)) return null
  // A Routine's prompt says why in the Routine's own words, with what to change.
  const routine = batch[0]!.from?.routine
  if (routine) {
    return {
      severity: 'warning' as const,
      title: t('routines.target.notRunTitle', { name: routine.name }),
      description: t('routines.target.notRun', { agent }),
    }
  }
  return {
    severity: 'warning' as const,
    title: t('session.messageDropped.title'),
    description: t('session.messageDropped.description', {
      from: batch[0]!.from?.title ?? '',
      agent,
    }),
  }
}
