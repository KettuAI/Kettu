// Helpers for evaluating whether an owner-direct Bot with an existing `full` grant may elevate
// a read-only Bot work session's permission ceiling in place via `switch_session_agent`.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { BotGrantLevel } from '@shared/bots'
import { harnessOf } from '@shared/agents'
import { grantLevelRank } from '@shared/bot-grants'
import type { AgentId, FromBot } from '@shared/thread'
import {
  FULL_ACCESS_RANK,
  isRanked,
  isSafeUnrankedMode,
  isUnrankedWidestMode,
  matchUnrankedMode,
  modeRank,
  STARTED_MAX,
  type ModeRank,
  type StartedScope,
} from '../started-mode'
import type { WorkRaise } from '../bots/work-lifecycle'
import { t } from '../i18n'
import { mapHostError, notAllowed, SessionToolError } from './errors'
import { LEVEL_NAMES } from './schema'
import { choicesText, infoOf, modeText, result, titleOf, worktreeText } from './text'
import type { SessionToolsDeps, ToolMode, ToolSession, ToolSwitchAgentResult } from './types'

/**
 * The rank of what a session runs with, given the one Kettu holds it to when known. An unranked
 * agent's read-only and asking modes count as asking and its widest mode as full access. The others
 * have no rank of their own, but less than full access where `modes`, those it offers, has that.
 */
export function sessionModeRank(
  agentId: AgentId,
  mode: ToolMode | null,
  held: ModeRank | null = null,
  modes: readonly { id: string; name: string }[] = [],
): ModeRank | null {
  if (mode === null) return held
  const harness = harnessOf(agentId)
  if (isRanked(harness)) return held ?? modeRank(harness, mode.id)
  if (isSafeUnrankedMode(mode.id)) return 1
  if (isUnrankedWidestMode(mode.id, agentId)) return held ?? FULL_ACCESS_RANK
  const narrower = held === FULL_ACCESS_RANK && matchUnrankedMode(agentId, modes, 'full-access')
  return narrower ? STARTED_MAX : held
}

/** What a session runs with before a switch; no rank when its mode has none. */
export interface SwitchedFrom {
  agentId: AgentId
  mode: ToolMode | null
  rank: ModeRank | null
}

/**
 * The mode a session with full access goes on in when it moves to an unranked agent and the call
 * names none, rather than the one the user last had that agent in. Undefined when it has none to
 * keep, or `ceiling` does not let it.
 */
export function keptWidestMode(
  ceiling: ModeRank,
  before: SwitchedFrom,
  to: AgentId,
  modes: readonly { id: string; name: string }[] | null | undefined,
): string | undefined {
  if (ceiling < FULL_ACCESS_RANK || before.rank !== FULL_ACCESS_RANK) return undefined
  return matchUnrankedMode(to, modes ?? [], 'full-access')?.id
}

/**
 * Whether switching to an unranked agent left the session in a read-only or asking mode where it
 * had more before.
 */
export function unrankedModeLowered(before: SwitchedFrom, after: ToolMode | null): boolean {
  if (after === null || !isSafeUnrankedMode(after.id)) return false
  if (before.rank !== null) return before.rank > 1
  return before.mode !== null && !isSafeUnrankedMode(before.mode.id)
}

export async function resolveBotSwitchElevation(params: {
  deps: Pick<SessionToolsDeps, 'botCanElevateWork'>
  callerSessionId: string
  isOwnerDirect: boolean
  botId: string | null
  targetHostId: string | null
  session: { id: string; origin?: string; botId?: string | null }
  effectiveBotGrant: BotGrantLevel | null
  baseCeiling: ModeRank
  scope: StartedScope
  /** Whether the call names a mode; without one, a Bot's work keeps no more than it has. */
  modeGiven: boolean
  currentRank: ModeRank | null
}): Promise<{
  canElevate: boolean
  effectiveBotGrant: BotGrantLevel | null
  botGrantRank: ModeRank | null
  ceiling: ModeRank
  scope: StartedScope
  starterOverride?: ModeRank
}> {
  const { deps, callerSessionId, isOwnerDirect, botId, targetHostId, session, baseCeiling, scope } =
    params
  const ownWork = Boolean(botId) && session.origin === 'bot_work' && session.botId === botId
  const canElevate =
    ownWork &&
    isOwnerDirect &&
    ((await deps.botCanElevateWork?.(callerSessionId, targetHostId, session.id)) ??
      params.effectiveBotGrant === 'full')
  const givenRank: ModeRank | null =
    params.effectiveBotGrant !== null
      ? ((grantLevelRank(params.effectiveBotGrant) + 1) as ModeRank)
      : null
  const plainCeiling: ModeRank =
    givenRank !== null ? (Math.min(baseCeiling, givenRank) as ModeRank) : baseCeiling
  const kept = (ceiling: ModeRank): ModeRank => {
    if (params.modeGiven || !ownWork) return ceiling
    if (params.currentRank === null) return plainCeiling
    // Only an order given full access keeps it past the chat's own limit.
    const limit = givenRank === FULL_ACCESS_RANK ? ceiling : plainCeiling
    return Math.min(limit, params.currentRank) as ModeRank
  }
  if (canElevate) {
    return {
      canElevate: true,
      effectiveBotGrant: 'full',
      botGrantRank: FULL_ACCESS_RANK,
      ceiling: kept(FULL_ACCESS_RANK),
      scope: 'same-scope',
      starterOverride: FULL_ACCESS_RANK,
    }
  }
  return {
    canElevate: false,
    effectiveBotGrant: params.effectiveBotGrant,
    botGrantRank: givenRank,
    ceiling: kept(plainCeiling),
    scope,
  }
}

type RaiseDeps = Pick<
  SessionToolsDeps,
  'botCanElevateWork' | 'startBotWorkRaise' | 'elevateBotWorkPermission' | 'holdBotWork'
>

/** Raises a Bot's own work along with a switch that names a wider mode, or leaves both as is. */
export class BotWorkElevation {
  private raised = false
  private readonly raise: WorkRaise | null

  /** `asked` has no mode when the switch names none, and then nothing is raised. */
  constructor(
    private readonly deps: RaiseDeps,
    canElevate: boolean,
    asked: Omit<WorkRaise, 'mode'> & { mode: string | undefined },
  ) {
    this.raise = canElevate && asked.mode ? { ...asked, mode: asked.mode } : null
  }

  /** Refuses the switch before it is made when the work cannot be raised for it now. */
  async check(): Promise<void> {
    if (!this.raise) return
    const { callerSessionId, targetHostId, sessionId, agentId, mode } = this.raise
    const raise = { agentId, mode }
    const asked = this.deps.botCanElevateWork?.(callerSessionId, targetHostId, sessionId, raise)
    const allowed = await Promise.resolve(asked).catch((error: unknown) => mapHostError(error))
    if (allowed === false) throw notAllowed(`This Bot may not raise its work to mode ${mode} here.`)
  }

  /** Readies the session for the switch, so it stays within its work until that is raised. */
  async start(): Promise<void> {
    if (!this.raise || (await this.deps.startBotWorkRaise?.(this.raise)) !== false) return
    throw notAllowed('The switch was not made: the session could not be readied for it.')
  }

  /** What a switch with a follow-up needs to raise the work before the message goes. */
  beforeSend(): { beforeSend?: () => Promise<void> } {
    return this.raise ? { beforeSend: () => this.apply() } : {}
  }

  /** Raises the order once the session has its new mode; fails when it may not go that far. */
  async apply(): Promise<void> {
    if (!this.raise || this.raised) return
    if ((await this.deps.elevateBotWorkPermission?.(this.raise)) === false) {
      throw notAllowed(
        `The work was not raised to mode ${this.raise.mode}: the Bot's grant no longer allows it.`,
      )
    }
    this.raised = true
  }

  /** After a failed switch, puts a session it changed without its work back at the work's level. */
  async undo(): Promise<void> {
    if (!this.raise || this.raised) return
    const held = await Promise.resolve(this.deps.holdBotWork?.(this.raise)).catch(() => false)
    if (held !== false) return
    throw notAllowed(
      'The session was switched, but its work could not be raised, nor the session put back at ' +
        'the level of its work. ' +
        (this.raise.targetHostId === null
          ? 'It runs no message until that worked; Kettu tries again with the next one.'
          : 'Stop it or set a narrower mode before it goes on.'),
    )
  }
}

/**
 * Sends ended work on for a message that a tool sends only once it has prepared it. Made as soon as
 * the session is known: work stopped since then stays so, and the message must not go.
 */
export class WorkRearm {
  private stops: number | undefined

  constructor(
    private readonly deps: Pick<SessionToolsDeps, 'rearmBotWork' | 'stopsOf'>,
    private readonly hostId: string | null,
    private sessionId: string,
  ) {
    this.stops = deps.stopsOf?.(hostId, sessionId)
  }

  /** The other computer told that the session goes by another id than the one that was asked for. */
  found(sessionId: string): void {
    if (sessionId === this.sessionId) return
    this.sessionId = sessionId
    this.stops = this.deps.stopsOf?.(this.hostId, sessionId)
  }

  /** Fails once the session was stopped. */
  check(): void {
    if (this.deps.stopsOf?.(this.hostId, this.sessionId) === this.stops) return
    throw new SessionToolError('busy', t('session.waiting.decision.stopped'))
  }

  /** Puts the work back to work, or says why it cannot go on now. */
  async rearm(): Promise<{ rollback(): Promise<void> } | null> {
    this.check()
    const asked = Promise.resolve(this.deps.rearmBotWork?.(this.hostId, this.sessionId))
    const rearmed = (await asked.catch((error: unknown) => mapHostError(error))) ?? null
    try {
      this.check()
    } catch (error) {
      await rearmed?.rollback().catch(() => {})
      throw error
    }
    return rearmed
  }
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
    ? " Permission mode was narrowed: this agent has no equal one within your session's permission ceiling."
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
