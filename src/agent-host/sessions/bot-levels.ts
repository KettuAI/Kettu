// Lowers a Bot's session for good once it may not go as far as before: a group's chat whose channel
// is on hold, and a work session whose work goes on at a lower level. Raises a work session whose
// work the owner lets go further. What someone outside sends runs
// at its own level instead, turn by turn: see `outside-turns.ts`.

import { harnessOf, type AgentId } from '@shared/agents'
import { botModeAllowedByCeiling, type WorkflowPermissionMode } from '@shared/permission-modes'
import { grantLevelOfScope, grantLevelRank, minGrantLevel } from '@shared/bot-grants'
import { readHoldOf } from '@shared/bot-read-agents'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import { settledWithin } from '../agent-manager/timings'
import { HostError } from '../errors'
import { t } from '../i18n'
import { levelForMode } from '../bots/request-worker'
import { isRanked, safeUnrankedModeFrom } from '../started-mode'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps, SessionTimings } from './deps'
import type { Live } from './live'
import { isTakeoverCarry } from './fork'
import { storedModeOfRecord } from './native-caller'
import { isOutsideWork } from './read-hold'

/** What it needs of the session manager. */
export interface BotLevelsHost {
  readonly deps: SessionManagerDeps
  readonly timings: Pick<SessionTimings, 'raiseWaitMs'>
  readonly live: Map<string, Live>
  recordOf(sessionId: string): SessionRecord
  revive(sessionId: string): Promise<Live>
  botChatLevelPlan(
    agentId: AgentId,
    level: BotGrantLevel,
  ): { scope: PermissionScope | null; mode: string | null }
  workflowPermissionOfBotLevel(level: BotGrantLevel): WorkflowPermissionMode
  setBotChatLevel(sessionId: string, level: BotGrantLevel): Promise<void>
  setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string,
    opts: { remember: boolean; fromBotLevel?: boolean; beforePrompt?: true },
  ): Promise<void>
  save(live: Live): void
  persist(live: Live): void
  touch(sessionId: string): void
  pauseQueue(live: Live): void
  drainQueue(live: Live, chosen: boolean): void
  drainInterSessionSync(live: Live): boolean
}

function modeOptionOf(live: Live): ConfigOption | undefined {
  return live.thread.session.config.find(
    (candidate) => candidate.category === 'mode' && candidate.type === 'select',
  )
}

/**
 * Where a raise of a Bot's work stands: about to start, made, found to need no raise of its order,
 * or not made after all.
 */
export type WorkRaiseStep = 'start' | 'done' | 'covered' | 'undo'

/** The session's own mode, also while a turn at a lower level has another one set. */
function ownModeOf(live: Live): string | null {
  const option = modeOptionOf(live)
  const restore = live.record.botTurnRestore
  const mode = restore && restore.optionId === option?.id ? restore.value : option?.value
  return typeof mode === 'string' ? mode : null
}

/** The same, also where the agent the session was switched to has not told its modes yet. */
function knownModeOf(live: Live): string | null {
  return ownModeOf(live) ?? storedModeOfRecord(live.record, null) ?? null
}

/** Whether an unranked agent goes further in `mode` than `level`, as far as Kettu can tell. */
function isUnrankedModeAbove(mode: string | null, agentId: AgentId, level: BotGrantLevel): boolean {
  if (mode === null || isRanked(harnessOf(agentId))) return false
  const reached = levelForMode(agentId, mode)
  return reached !== null && grantLevelRank(reached) > grantLevelRank(level)
}

function ownScopeOf(live: Live): PermissionScope | null {
  return live.outsideTurn ? live.outsideTurn.before : live.routineScope
}

export class BotLevels {
  /** The last step of a raise under way, by session: the next one waits for it. */
  private readonly steps = new Map<string, Promise<unknown>>()
  /** The raises under way, by session, from before the switch to their end: turns wait for them. */
  private readonly holds = new Map<string, Promise<unknown>>()
  /** The sessions put back since they were last readied for a raise, which then may not go on. */
  private readonly putBack = new Set<string>()

  constructor(private readonly host: BotLevelsHost) {}

  /** Whether a group's chat itself goes further than its channel lets it now, in mode or scope. */
  isChatAboveCeiling(live: Live): boolean {
    const { record } = live
    if (record.origin !== 'bot_main' || record.bot?.sourceKind !== 'channel') return false
    const { botId } = record.bot
    const ceiling = this.host.deps.botChatCeiling?.(botId, live.id) ?? 'read'
    if (ceiling === 'full') return false
    const own = ownScopeOf(live)
    const scope = own && grantLevelOfScope(own.level)
    if (scope && grantLevelRank(scope) > grantLevelRank(ceiling)) return true
    const option = modeOptionOf(live)
    const mode = ownModeOf(live)
    if (mode === null || botModeAllowedByCeiling(record.agentId, mode, ceiling)) {
      return false
    }
    // An agent without a mode for the level runs in its usual one, but never with full access.
    if (!botModeAllowedByCeiling(record.agentId, mode, 'commands')) return true
    const level = this.host.deps.botChatLevel?.(botId, live.id) ?? 'read'
    const { mode: wanted } = this.host.botChatLevelPlan(record.agentId, level)
    return wanted !== mode && option?.choices?.some((choice) => choice.value === wanted) === true
  }

  /**
   * Puts a group's chat that goes further than its channel lets it now back at its level, such as
   * one that was busy or archived when the channel was lowered. Fails when it cannot be.
   */
  async capChat(sessionId: string): Promise<void> {
    const live = this.host.live.get(sessionId)
    if (!live?.record.bot || !this.isChatAboveCeiling(live)) return
    const level = this.host.deps.botChatLevel?.(live.record.bot.botId, sessionId) ?? 'read'
    await this.host.setBotChatLevel(sessionId, level)
    const now = this.host.live.get(sessionId)
    if (now && this.isChatAboveCeiling(now)) {
      throw new HostError('forbidden', t('bot.channel.levelAboveCeiling'))
    }
  }

  /** Lowers a group's chat, then runs what waits in it; its queue is paused when it cannot be. */
  async capChatThenDrain(live: Live, chosen: boolean): Promise<void> {
    try {
      await this.capChat(live.id)
    } catch (error) {
      this.logUncappedChat(live, error)
      if (this.host.live.get(live.id) !== live) return
      this.host.pauseQueue(live)
      this.host.persist(live)
      this.host.touch(live.id)
      return
    }
    if (this.host.live.get(live.id) === live) this.host.drainQueue(live, chosen)
  }

  /** The same for what other sessions sent it, which keeps waiting when it cannot be lowered. */
  async capChatThenDeliver(live: Live): Promise<void> {
    live.deliveringInterSession = true
    try {
      await this.capChat(live.id)
    } catch (error) {
      this.logUncappedChat(live, error)
      return
    } finally {
      live.deliveringInterSession = false
    }
    if (this.host.live.get(live.id) === live) this.host.drainInterSessionSync(live)
  }

  private logUncappedChat(live: Live, error: unknown): void {
    this.host.deps.diagnostics.log(
      'warn',
      `Could not lower the chat ${live.id} to its channel's level: ${(error as Error).message}`,
    )
  }

  /**
   * Takes a Bot's work session through a raise by `switch_session_agent`. `level` is what its work
   * has now, and with `done` or `covered` what the session may go up to. False when the step could
   * not be made.
   */
  stepRaise(sessionId: string, level: BotGrantLevel, step: WorkRaiseStep): Promise<boolean> {
    return this.oneByOne(sessionId, () => this.takeStep(sessionId, level, step))
  }

  /** Has the session's turns wait until the answer is called, once its raise was made or undone. */
  holdForRaise(sessionId: string): () => void {
    let end!: () => void
    const ended = new Promise<void>((resolve) => (end = resolve))
    const all = Promise.all([this.holds.get(sessionId), ended]).then(() => {
      if (this.holds.get(sessionId) === all) this.holds.delete(sessionId)
    })
    this.holds.set(sessionId, all)
    void all.then(() => {
      const live = this.host.live.get(sessionId)
      if (live && !this.isHeldForRaise(live)) this.host.drainInterSessionSync(live)
    })
    return end
  }

  /**
   * Whether the session is being raised. What other sessions sent it stays queued until then, as
   * the mode it goes on in decides whether it has to be lowered for their turn.
   */
  isHeldForRaise({ id }: Live): boolean {
    return this.holds.has(id)
  }

  /** Runs `step` once the session's earlier ones are done, as one may put back what another raises. */
  private oneByOne<T>(sessionId: string, step: () => Promise<T>): Promise<T> {
    const taken = (this.steps.get(sessionId) ?? Promise.resolve()).then(step)
    const settled = taken
      .catch(() => {})
      .then(() => {
        if (this.steps.get(sessionId) === settled) this.steps.delete(sessionId)
      })
    this.steps.set(sessionId, settled)
    return taken
  }

  private async takeStep(
    sessionId: string,
    level: BotGrantLevel,
    step: WorkRaiseStep,
  ): Promise<boolean> {
    if (step === 'start') return this.startRaise(sessionId, level)
    if (step === 'undo') return this.undoRaise(sessionId, level)
    if (step === 'done') return this.finishRaise(sessionId, level)
    // Such as after a stop that cut an earlier raise short once its order was saved.
    const { botWorkRaise, botWorkPermission: held } = this.host.recordOf(sessionId)
    const behind = held && grantLevelRank(held.level) < grantLevelRank(level)
    return botWorkRaise || behind ? this.raiseWork(sessionId, level) : true
  }

  /** Notes on disk, before the session changes, what it goes back to unless its work is raised. */
  private async startRaise(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    const live = await this.host.revive(sessionId)
    const { record } = live
    // One that an earlier raise left too wide is not taken for what it was before that.
    const before = record.botWorkRaise ?? { agentId: record.agentId, mode: knownModeOf(live) }
    record.botWorkRaise = { ...before, level }
    this.putBack.delete(sessionId)
    return this.keep(live)
  }

  /** Raises the session with its order, unless another switch that failed has put it back. */
  private finishRaise(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    if (this.putBack.has(sessionId)) return Promise.resolve(false)
    return this.raiseWork(sessionId, level)
  }

  /**
   * Puts a session whose work was not raised back at `level`. False when that is not certain: the
   * note stays then, and with it the session runs no message (see `refusesTurn`).
   */
  private async undoRaise(
    sessionId: string,
    level: BotGrantLevel,
    beforePrompt?: true,
  ): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    try {
      const live = await this.host.revive(sessionId)
      const { agentId, botWorkRaise: before, botTurnRestore: restore } = live.record
      // The switch has set another mode than the turn that was to put one back.
      const option = modeOptionOf(live)
      if (restore && option && option.value !== restore.applied) delete live.record.botTurnRestore
      const mode = knownModeOf(live)
      // Nothing changed, also where the agent has no modes; one just switched to may still tell them.
      const known = mode !== null || beforePrompt || !isTakeoverCarry(live.record.carry)
      const same = known && before?.agentId === agentId && before.mode === mode
      const note = { ...(before ?? { agentId, mode: null }), level }
      if (!same) {
        this.putBack.add(sessionId)
        live.record.botWorkRaise = note
        if (!(await this.narrowTo(live, level, beforePrompt))) {
          await this.keep(live)
          return false
        }
      }
      delete live.record.botWorkRaise
      if ((await this.keep(live)) || same) return true
      // The disk may still have it wider, so this is done again before anything runs.
      live.record.botWorkRaise = note
      return false
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not put work session ${sessionId} back at its level: ${(error as Error).message}`,
      )
      return false
    }
  }

  private async narrowTo(live: Live, level: BotGrantLevel, beforePrompt?: true): Promise<boolean> {
    const { agentId } = live.record
    // Kettu cannot name such an agent a mode for the level, so it asks, within the level.
    const asks = isUnrankedModeAbove(ownModeOf(live), agentId, level)
    const option = modeOptionOf(live)
    // For one Kettu knows no asking mode of, such as Kimi, what it offers tells.
    if (asks && option && this.host.botChatLevelPlan(agentId, 'read').mode === null) {
      const asking = safeUnrankedModeFrom((option.choices ?? []).map(({ value }) => value))
      if (asking === null) return false
      await this.host.setConfigOptionInternal(live.id, option.id, asking, {
        remember: false,
        fromBotLevel: true,
        ...(beforePrompt ? { beforePrompt } : {}),
      })
    }
    if (!(await this.lowerWork(live.id, asks ? 'read' : level, beforePrompt))) return false
    // The agent may have kept its mode all the same.
    const mode = ownModeOf(live)
    if (mode === null || isUnrankedModeAbove(mode, agentId, level)) return false
    if (!botModeAllowedByCeiling(agentId, mode, level)) return false
    return !asks || level === 'read' || this.raiseWork(live.id, level)
  }

  /** Whether a raise may still refuse the session a turn, so that any other starts without a wait. */
  checksTurn({ id, record }: Live): boolean {
    return record.botWorkRaise !== undefined || this.holds.has(id) || this.steps.has(id)
  }

  /**
   * Why a turn must not run in a Bot's work session: it went further than its work for a raise that
   * was not made, as when the host stopped meanwhile, and cannot be put back now that its agent is
   * there. Also when its agent takes too long over the mode, such as one that hangs.
   */
  async refusesTurn(live: Live): Promise<HostError | null> {
    let over = false
    const refusal = await this.inTime(this.putBackForTurn(live, () => over))
    over = true
    return refusal
  }

  /** Why a turn must not wait any longer for the raise under way; null once that is through. */
  outwaitsRaise(live: Live): Promise<HostError | null> {
    return this.inTime(Promise.resolve(this.holds.get(live.id)).then(() => null))
  }

  /** The answer of `work`, or that it took too long. */
  private async inTime(work: Promise<HostError | null>): Promise<HostError | null> {
    let answer: HostError | null = new HostError('busy', t('session.workLevelPending'))
    const answered = work.then((given) => void (answer = given))
    await settledWithin(answered, this.host.timings.raiseWaitMs)
    return answer
  }

  /** Waits out a raise and undoes one that was not made, unless the turn is `over` by then. */
  private async putBackForTurn(live: Live, over: () => boolean): Promise<HostError | null> {
    await this.holds.get(live.id)
    return this.oneByOne(live.id, async () => {
      const { botWorkRaise: raise, botWorkPermission: held } = live.record
      if (!raise || over()) return null
      // Its work may have been lowered further since.
      const level = minGrantLevel(raise.level, held?.level)
      if (await this.undoRaise(live.id, level, true)) return null
      return new HostError('restricted', t('session.workLevelNotHeld'))
    })
  }

  /** The owner picked a mode themselves, which stands whatever a raise left behind. */
  noteOwnerChose(sessionId: string, optionId: string): void {
    const live = this.host.live.get(sessionId)
    if (!live?.record.botWorkRaise || modeOptionOf(live)?.id !== optionId) return
    delete live.record.botWorkRaise
    this.host.persist(live)
  }

  /** Saves the session's record and waits until it is on disk; false when it could not be. */
  private async keep(live: Live): Promise<boolean> {
    if (live.saved) this.host.save(live)
    this.host.touch(live.id)
    return this.host.deps.file.flushWritten()
  }

  /**
   * Lets a Bot's work session go as far as `level` after `switch_session_agent` gave it a mode for
   * it: what held it to its old level, also once it is read back from disk, goes. False when the
   * session is no Bot's work, or could not be saved, and then it is as it was.
   */
  private async raiseWork(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    const live = await this.host.revive(sessionId)
    const { record } = live
    const { routineMode, startedMode, taskPermission } = live
    const { botTurnRestore, permissionPolicy, botWorkPermission, botWorkRaise } = record
    const heldTo = ownScopeOf(live)
    // A ranked agent's own mode holds it to the level, as in work begun at it.
    const scope = isRanked(harnessOf(record.agentId))
      ? null
      : this.host.botChatLevelPlan(record.agentId, level).scope
    if (live.outsideTurn) live.outsideTurn.before = scope
    else live.routineScope = scope
    live.routineMode = null
    live.startedMode = null
    delete record.botTurnRestore
    record.permissionPolicy = {
      source: 'explicit',
      level: this.host.workflowPermissionOfBotLevel(level),
    }
    if (live.taskPermission) live.taskPermission = { ...record.permissionPolicy }
    // As in its order, whose full access names no mode.
    const mode = level === 'full' ? null : knownModeOf(live)
    record.botWorkPermission = { level, ...(mode === null ? {} : { requestedMode: mode }) }
    delete record.botWorkRaise
    // Not raised on disk yet, it would go back to its old level after a stop.
    if (await this.keep(live).catch(() => false)) return true
    if (live.outsideTurn) live.outsideTurn.before = heldTo
    else live.routineScope = heldTo
    Object.assign(live, { routineMode, startedMode, taskPermission })
    Object.assign(record, { botTurnRestore, permissionPolicy, botWorkPermission, botWorkRaise })
    this.host.persist(live)
    return false
  }

  /**
   * Lowers a Bot's work session for good, before the work goes on in it at `level`. False when its
   * agent has no mode narrow enough. A narrower mode stays as it is, and one the user chose is not
   * given a scope to answer in: what it asks about still goes to the user. A narrower scope stays.
   */
  async lowerWork(sessionId: string, level: BotGrantLevel, beforePrompt?: true): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    const live = await this.host.revive(sessionId)
    const { record } = live
    const { scope, mode: wanted } = this.host.botChatLevelPlan(record.agentId, level)
    const option = modeOptionOf(live)
    const own = ownModeOf(live)
    if (typeof option?.value !== 'string' || own === null) return false
    const within = botModeAllowedByCeiling(record.agentId, own, level)
    if (!within && !botModeAllowedByCeiling(record.agentId, option.value, level)) {
      if (wanted === null || !option.choices?.some((choice) => choice.value === wanted)) {
        return false
      }
      await this.host.setConfigOptionInternal(sessionId, option.id, wanted, {
        remember: false,
        fromBotLevel: true,
        ...(beforePrompt ? { beforePrompt } : {}),
      })
    }
    const held = ownScopeOf(live)
    const narrower =
      held !== null && grantLevelRank(grantLevelOfScope(held.level)) <= grantLevelRank(level)
    const chosen = within && record.botModeChosen === true
    const kept = narrower ? held : chosen && held === null ? null : scope
    if (live.outsideTurn) live.outsideTurn.before = kept
    else live.routineScope = kept
    live.routineMode = null
    live.startedMode = null
    live.sessionAlwaysAllow = false
    delete record.sessionAlwaysAllow
    if (!chosen) delete record.botModeChosen
    if (!within) delete record.botTurnRestore
    record.permissionPolicy = {
      source: 'explicit',
      level: this.host.workflowPermissionOfBotLevel(level),
    }
    record.botWorkPermission = { ...record.botWorkPermission, level }
    if (live.saved) this.host.save(live)
    this.host.touch(sessionId)
    // As narrow as it goes, yet not held to it for someone outside.
    return level !== 'read' || !isOutsideWork(record.bot) || readHoldOf(record.agentId) !== 'none'
  }
}
