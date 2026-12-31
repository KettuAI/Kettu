// Helpers for evaluating whether an owner-direct Bot with an existing `full` grant may elevate
// an in-flight read-only Bot work session's permission ceiling in place via `switch_session_agent`.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { BotGrantLevel } from '@shared/bots'
import { grantLevelRank } from '@shared/bot-grants'
import type { AgentId, FromBot } from '@shared/thread'
import {
  FULL_ACCESS_RANK,
  isSafeUnrankedMode,
  type ModeRank,
  type StartedScope,
} from '../started-mode'
import { LEVEL_NAMES } from './schema'
import { choicesText, infoOf, modeText, result, titleOf, worktreeText } from './text'
import type { SessionToolsDeps, ToolSession, ToolSwitchAgentResult } from './types'

export function resolveBotSwitchElevation(params: {
  deps: Pick<SessionToolsDeps, 'botCanElevateWork'>
  callerSessionId: string
  isOwnerDirect: boolean
  botId: string | null
  targetHostId: string | null
  session: { id: string; origin?: string; botId?: string | null }
  effectiveBotGrant: BotGrantLevel | null
  baseCeiling: ModeRank
  scope: StartedScope
}): {
  canElevate: boolean
  effectiveBotGrant: BotGrantLevel | null
  botGrantRank: ModeRank | null
  ceiling: ModeRank
  scope: StartedScope
  starterOverride?: ModeRank
} {
  const { deps, callerSessionId, isOwnerDirect, botId, targetHostId, session, baseCeiling, scope } =
    params
  const canElevate =
    Boolean(botId) &&
    isOwnerDirect &&
    session.origin === 'bot_work' &&
    session.botId === botId &&
    (deps.botCanElevateWork?.(callerSessionId, targetHostId, session.id) ??
      params.effectiveBotGrant === 'full')
  const effectiveBotGrant: BotGrantLevel | null = canElevate ? 'full' : params.effectiveBotGrant
  const botGrantRank: ModeRank | null =
    effectiveBotGrant !== null ? ((grantLevelRank(effectiveBotGrant) + 1) as ModeRank) : null
  if (canElevate) {
    return {
      canElevate: true,
      effectiveBotGrant,
      botGrantRank,
      ceiling: FULL_ACCESS_RANK,
      scope: 'same-scope',
      starterOverride: FULL_ACCESS_RANK,
    }
  }
  const ceiling: ModeRank =
    botGrantRank !== null ? (Math.min(baseCeiling, botGrantRank) as ModeRank) : baseCeiling
  return { canElevate: false, effectiveBotGrant, botGrantRank, ceiling, scope }
}

export async function maybeElevateBotWorkPermission(params: {
  deps: Pick<SessionToolsDeps, 'elevateBotWorkPermission'>
  canElevate: boolean
  rawWantedMode: string | undefined
  explicitMode: string | undefined
  targetRanked?: boolean
  callerSessionId: string
  targetHostId: string | null
  sessionId: string
  agentId: AgentId
}): Promise<void> {
  if (!params.canElevate || params.rawWantedMode === undefined || !params.explicitMode) return
  const mode =
    params.targetRanked === false && !isSafeUnrankedMode(params.explicitMode)
      ? 'full-access'
      : params.explicitMode
  await params.deps.elevateBotWorkPermission?.({
    callerSessionId: params.callerSessionId,
    targetHostId: params.targetHostId,
    sessionId: params.sessionId,
    agentId: params.agentId,
    mode,
  })
}

/**
 * Whether an unranked target agent was narrowed to an asking/read-only mode (such as `plan`) by
 * `effectiveCeiling < FULL_ACCESS_RANK` during `switch_session_agent`, when the caller did not
 * explicitly request a mode and the session was previously broader than rank 1 / asking.
 */
export function isUnrankedSwitchModeLowered(params: {
  targetRanked: boolean
  rawWantedMode: string | undefined
  effectiveCeiling: ModeRank
  targetCurrentRank: ModeRank | null
  currentModeId: string | null | undefined
  outcomeModeId: string | null | undefined
}): boolean {
  const {
    targetRanked,
    rawWantedMode,
    effectiveCeiling,
    targetCurrentRank,
    currentModeId,
    outcomeModeId,
  } = params
  if (targetRanked || rawWantedMode !== undefined) return false
  if (effectiveCeiling >= FULL_ACCESS_RANK) return false
  if (!outcomeModeId || !isSafeUnrankedMode(outcomeModeId)) return false
  if (targetCurrentRank !== null) return targetCurrentRank > 1
  if (currentModeId) return !isSafeUnrankedMode(currentModeId)
  return false
}

export function formatSwitchAgentToolResult(params: {
  updated: ToolSession
  ownerId: string
  external: boolean
  outcome: ToolSwitchAgentResult
  modeLowered: boolean
  bot?: FromBot
  remote?: { hostId: string | null; hostName: string }
  followUpSent: boolean
  reported: boolean
}): CallToolResult {
  const { updated, ownerId, external, outcome, modeLowered, bot, remote, followUpSent, reported } =
    params
  const where = remote ? ` on "${remote.hostName}"` : ''
  const agentChanged = outcome.previousAgentId !== updated.agentId
  const lead = agentChanged
    ? `Switched "${titleOf(updated)}" (id: ${updated.id}${where}) from ${outcome.previousAgentId} to ${updated.agentId}`
    : outcome.switched
      ? `Updated "${titleOf(updated)}" (id: ${updated.id}, agent: ${updated.agentId}${where})`
      : `"${titleOf(updated)}" (id: ${updated.id}, agent: ${updated.agentId}${where}) already matches the requested configuration`
  const details = `${modeText(outcome.mode)}${choicesText(outcome.choices)}${worktreeText(updated)}.`
  const loweredNote = modeLowered
    ? " Permission mode was narrowed to stay within your session's permission ceiling."
    : ''
  let followUpNote = ''
  if (followUpSent && outcome.delivery) {
    const botNote = bot
      ? ` Its turn runs at most ${LEVEL_NAMES[bot.level]}, and no wider than the session's own mode.`
      : ''
    const reportNote = external
      ? ' Use get_session or read_session_history to check progress and read the reply.'
      : reported
        ? ' Kettu will report back when its turn ends; do not poll in a loop.'
        : ''
    followUpNote =
      outcome.delivery.delivered === 'queued'
        ? ` Queued the follow-up prompt.${botNote}${reportNote}`
        : ` Sent the follow-up prompt.${botNote}${reportNote}`
  }
  return result(`${lead}${details}${loweredNote}${followUpNote}`, {
    ...infoOf(updated, ownerId, undefined, outcome.mode, outcome.choices, remote),
    previous_agent: outcome.previousAgentId,
    switched: outcome.switched,
    ...(modeLowered ? { mode_lowered: true } : {}),
    ...(outcome.delivery
      ? {
          delivered: outcome.delivery.delivered,
          ...(outcome.delivery.reason ? { reason: outcome.delivery.reason } : {}),
        }
      : {}),
    ...(bot ? { level: bot.level } : {}),
  })
}
