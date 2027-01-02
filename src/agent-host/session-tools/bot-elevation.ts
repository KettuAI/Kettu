// Helpers for evaluating whether an owner-direct Bot with an existing `full` grant may elevate
// an in-flight read-only Bot work session's permission ceiling in place via `switch_session_agent`.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf, type HarnessId } from '@shared/agents'
import type { BotGrantLevel } from '@shared/bots'
import { grantLevelRank, requestedModeGrantLevel } from '@shared/bot-grants'
import type { AgentId, FromBot } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import {
  FULL_ACCESS_RANK,
  inheritedMode,
  isRanked,
  isSafeUnrankedMode,
  modeRank,
  type ModeRank,
  type StartedScope,
} from '../started-mode'
import { notAllowed } from './errors'
import { callingPlugin, pastCeiling } from './plugin-caller'
import { LEVEL_NAMES } from './schema'
import { choicesText, infoOf, modeText, result, titleOf, worktreeText } from './text'
import type {
  BotWorkElevationResult,
  SessionToolsDeps,
  ToolSession,
  ToolSwitchAgentResult,
} from './types'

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

/**
 * Resolves a target session's effective current mode rank before `switch_session_agent`, treating
 * safe unranked modes (such as OpenCode `plan` or Gemini `default`) as rank `1` so cross-harness
 * switches without an explicit `mode` never silently elevate.
 */
export function resolveTargetCurrentRank(params: {
  agentId: AgentId
  sourceRanked: boolean
  starterRank?: ModeRank | null
  modeId: string | null | undefined
  permissionLevel?: BotGrantLevel | null
}): ModeRank | null {
  const harness = harnessOf(params.agentId)
  const modeRankValue: ModeRank | null = params.modeId
    ? params.sourceRanked && isRanked(harness)
      ? modeRank(harness, params.modeId)
      : !params.sourceRanked && isSafeUnrankedMode(params.modeId)
        ? 1
        : null
    : null
  if (params.starterRank !== undefined) {
    if (!params.sourceRanked && modeRankValue === 1) return 1
    return params.starterRank ?? modeRankValue
  }
  const policyRank: ModeRank | null =
    params.permissionLevel != null
      ? ((grantLevelRank(params.permissionLevel) + 1) as ModeRank)
      : null
  if (modeRankValue !== null && policyRank !== null) {
    return Math.min(modeRankValue, policyRank) as ModeRank
  }
  return modeRankValue ?? policyRank
}

/**
 * Caps `maxRank` for unranked switches without an explicit `mode` to `min(targetCurrentRank,
 * effectiveCeiling)` so narrower sessions never silently elevate into unranked execution modes.
 */
export function resolveSwitchMaxRank(params: {
  targetRanked: boolean
  rawWantedMode: string | undefined
  effectiveCeiling: ModeRank
  targetCurrentRank: ModeRank | null
}): ModeRank {
  const { targetRanked, rawWantedMode, effectiveCeiling, targetCurrentRank } = params
  if (!targetRanked && rawWantedMode === undefined && targetCurrentRank !== null) {
    return Math.min(targetCurrentRank, effectiveCeiling) as ModeRank
  }
  return effectiveCeiling
}

/** Computes the effective switch mode, `maxRank`, and ranked `modeLowered` flag for local/remote switches. */
export function resolveSwitchPlan(params: {
  crossAgent: boolean
  targetHarness: HarnessId
  targetRanked: boolean
  allowFullAccess: boolean
  rawWantedMode: string | undefined
  resolvedMode: string | undefined
  effectiveCeiling: ModeRank
  targetCurrentRank: ModeRank | null
}): { mode: string | undefined; maxRank: ModeRank; modeLowered: boolean } {
  let mode = params.resolvedMode
  let modeLowered = false
  if (
    params.crossAgent &&
    mode === undefined &&
    params.targetRanked &&
    isRanked(params.targetHarness)
  ) {
    const desiredRank: ModeRank =
      params.targetCurrentRank !== null
        ? (Math.min(params.targetCurrentRank, params.effectiveCeiling) as ModeRank)
        : params.effectiveCeiling
    const clampedMode = inheritedMode(params.targetHarness, desiredRank, {
      allowFullAccess: desiredRank >= FULL_ACCESS_RANK && params.allowFullAccess,
    })
    mode = clampedMode
    const clampedRank = modeRank(params.targetHarness, clampedMode) ?? 1
    modeLowered = params.targetCurrentRank !== null && clampedRank < params.targetCurrentRank
  }
  const maxRank = resolveSwitchMaxRank({
    targetRanked: params.targetRanked,
    rawWantedMode: params.rawWantedMode,
    effectiveCeiling: params.effectiveCeiling,
    targetCurrentRank: params.targetCurrentRank,
  })
  return { mode, maxRank, modeLowered }
}

/**
 * Elevates an eligible Bot work order before switching or launching `followUpText`, failing closed
 * if the elevation check rejects and returning rollback/finalize hooks for the switch call.
 */
export async function prepareBotWorkElevation(params: {
  deps: Pick<SessionToolsDeps, 'elevateBotWorkPermission'>
  canElevate: boolean
  rawWantedMode: string | undefined
  explicitMode: string | undefined
  targetRanked?: boolean
  callerSessionId: string
  targetHostId: string | null
  sessionId: string
  agentId: AgentId
}): Promise<BotWorkElevationResult | null> {
  if (!params.canElevate || params.rawWantedMode === undefined || !params.explicitMode) return null
  const mode =
    params.targetRanked === false && !isSafeUnrankedMode(params.explicitMode)
      ? 'full-access'
      : params.explicitMode
  const askedLevel = requestedModeGrantLevel(params.agentId, mode)
  if (askedLevel === null || grantLevelRank(askedLevel) <= grantLevelRank('read')) return null
  const res = await params.deps.elevateBotWorkPermission?.({
    callerSessionId: params.callerSessionId,
    targetHostId: params.targetHostId,
    sessionId: params.sessionId,
    agentId: params.agentId,
    mode,
  })
  if (res === undefined) return null
  if (res === false || (typeof res === 'object' && !res.ok)) {
    throw notAllowed(
      'Cannot elevate this Bot work session right now; ensure it is idle, unarchived, and still covered by a full grant.',
    )
  }
  return typeof res === 'object' ? res : { ok: true, changed: true }
}

/** Explains why a ranked mode cannot be set during `switch_session_agent`. */
export function switchModeDeniedReason(
  caller: Caller,
  rank: ModeRank,
  elevation: {
    botGrantRank: ModeRank | null
    effectiveBotGrant: BotGrantLevel | null
    ceiling: ModeRank
    scope: StartedScope
  },
  allowFullAccess: boolean,
  noFullAccessText: string,
): string {
  const { botGrantRank, effectiveBotGrant, ceiling, scope } = elevation
  if (botGrantRank !== null && rank > botGrantRank) {
    return `exceeds this Bot's ${LEVEL_NAMES[effectiveBotGrant!]} grant ceiling`
  }
  if (callingPlugin(caller) !== null && rank > ceiling) {
    return pastCeiling(caller, ceiling)
  }
  if (scope !== 'same-scope' && rank === FULL_ACCESS_RANK) {
    return 'full access is not allowed across this scope'
  }
  if (!allowFullAccess && rank === FULL_ACCESS_RANK) {
    return noFullAccessText
  }
  return "exceeds your session's permission ceiling"
}

/** Runs a switch operation wrapped with pre-switch elevation, rollback on failure, and post-switch sync. */
export async function runWithBotWorkElevation<T>(
  elevationParams: Parameters<typeof prepareBotWorkElevation>[0],
  run: () => Promise<T>,
  onError: (error: unknown) => never,
): Promise<T> {
  const botElevation = await prepareBotWorkElevation(elevationParams)
  let outcome: T
  try {
    outcome = await run()
  } catch (error) {
    await botElevation?.rollback?.().catch(() => {})
    onError(error)
  }
  await botElevation?.finalize?.().catch(() => {})
  return outcome
}

/**
 * Whether an unranked target agent was narrowed to an asking/read-only mode (such as `plan`) by
 * `effectiveCeiling < FULL_ACCESS_RANK` during `switch_session_agent`, when the caller did not
 * explicitly request a mode and the session's prior effective mode was broader than rank 1 / safe.
 */
export function isUnrankedSwitchModeLowered(params: {
  sourceRanked: boolean
  targetRanked: boolean
  rawWantedMode: string | undefined
  effectiveCeiling: ModeRank
  targetCurrentRank: ModeRank | null
  currentModeId: string | null | undefined
  outcomeModeId: string | null | undefined
  outcomeSwitched?: boolean
}): boolean {
  const {
    sourceRanked,
    targetRanked,
    rawWantedMode,
    effectiveCeiling,
    targetCurrentRank,
    currentModeId,
    outcomeModeId,
    outcomeSwitched,
  } = params
  if (targetRanked || rawWantedMode !== undefined) return false
  if (outcomeSwitched === false) return false
  if (effectiveCeiling >= FULL_ACCESS_RANK) return false
  if (!outcomeModeId || !isSafeUnrankedMode(outcomeModeId)) return false
  if (sourceRanked) {
    return targetCurrentRank !== null && targetCurrentRank > 1
  }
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
