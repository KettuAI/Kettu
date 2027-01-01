// Lowers a Bot's session for good once it may not go as far as before: a group's chat whose channel
// is on hold, and a work session whose work goes on at a lower level. What someone outside sends runs
// at its own level instead, turn by turn: see `outside-turns.ts`.

import { isFullAccessMode, type AgentId } from '@shared/agents'
import { botModeAllowedByCeiling, type WorkflowPermissionMode } from '@shared/permission-modes'
import { grantLevelOfScope, grantLevelRank } from '@shared/bot-grants'
import { readHoldOf } from '@shared/bot-read-agents'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { ConfigOption, SessionView } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { isOutsideWork } from './read-hold'
import { failRoutineRun } from './routine-target'

/** What it needs of the session manager. */
export interface BotLevelsHost {
  readonly deps: SessionManagerDeps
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
  attachClosed(live: Live): Promise<unknown>
  update(live: Live, changes: Partial<SessionView>): void
  dropInterSession(live: Live, itemId: string): boolean
}

function modeOptionOf(live: Live): ConfigOption | undefined {
  return live.thread.session.config.find(
    (candidate) => candidate.category === 'mode' && candidate.type === 'select',
  )
}

/** The session's own mode, also while a turn at a lower level has another one set. */
function ownModeOf(live: Live): string | null {
  const option = modeOptionOf(live)
  const restore = live.record.botTurnRestore
  const mode = restore && restore.optionId === option?.id ? restore.value : option?.value
  return typeof mode === 'string' ? mode : null
}

function ownScopeOf(live: Live): PermissionScope | null {
  return live.outsideTurn ? live.outsideTurn.before : live.routineScope
}

export class BotLevels {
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

  /**
   * Attaches a session whose agent was let go before a turn at a lower level is planned: its stored
   * values may hold no modes, or an old one, and only its agent says which it is in. False when
   * it is attached already.
   */
  attachForModes(live: Live): boolean {
    const cold = !live.connection || live.connection.isClosed
    if (!cold || this.attachingForModes.has(live)) return false
    this.attachingForModes.add(live)
    live.deliveringInterSession = true
    let reached = true
    void this.host
      .attachClosed(live)
      .catch((error: unknown) => {
        reached = false
        this.host.deps.diagnostics.log(
          'warn',
          `Could not attach ${live.id} to read its modes: ${(error as Error).message}`,
        )
      })
      .finally(() => {
        live.deliveringInterSession = false
        if (this.host.live.get(live.id) === live) {
          // Planned again with what the agent listed; an agent out of reach says nothing of them.
          if (reached) this.host.drainInterSessionSync(live)
          else this.failUnreached(live)
        }
        this.attachingForModes.delete(live)
      })
    return true
  }

  /** A Routine's prompt fails as its agent was out of reach; a Bot's waits for the next use. */
  private failUnreached(live: Live): void {
    const hooks = this.host.deps.routine?.current
    for (const item of [...live.pendingInterSession]) {
      if (failRoutineRun(hooks, item, 'notAttached')) this.host.dropInterSession(live, item.id)
    }
  }

  private readonly attachingForModes = new WeakSet<Live>()

  /**
   * Sets the session's mode for a Bot's or Routine's turn, and whether it took. The mode to put
   * back is written out first, so a stop between them still puts it back; the owner's own message
   * waits for this (`live.lowering`).
   */
  lower(live: Live, plan: { optionId: string; mode: string }): Promise<boolean> {
    const run = this.runLower(live, plan).finally(() => {
      if (live.lowering === run) delete live.lowering
    })
    live.lowering = run
    return run
  }

  private async runLower(live: Live, plan: { optionId: string; mode: string }): Promise<boolean> {
    const option = live.thread.session.config.find((candidate) => candidate.id === plan.optionId)
    const own = live.record.botTurnRestore?.value ?? option?.value
    live.deliveringInterSession = true
    try {
      if (typeof own !== 'string') return false
      if (own !== plan.mode) {
        const before = live.record.botTurnRestore
        live.record.botTurnRestore = { optionId: plan.optionId, value: own, applied: plan.mode }
        this.host.persist(live)
        // Not written out: the mode stays, so nothing is left to put back after a stop.
        if (!(await this.host.deps.file.flushWritten())) {
          if (before) live.record.botTurnRestore = before
          else delete live.record.botTurnRestore
          return false
        }
      }
      // A put-back still on its way is serialized before this, so it is set again after it.
      if (option?.value !== plan.mode || live.record.botTurnRestore) {
        await this.host.setConfigOptionInternal(live.id, plan.optionId, plan.mode, {
          remember: false,
          fromBotLevel: true,
        })
      }
      const set = live.thread.session.config.find((candidate) => candidate.id === plan.optionId)
      return set?.value === plan.mode
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not lower ${live.id}: ${(error as Error).message}`,
      )
      return false
    } finally {
      live.deliveringInterSession = false
    }
  }

  /**
   * Holds the session to `scope` for a Bot's or Routine's turn, on the connection it runs on: an
   * agent that answers some calls itself, such as Pi from the owner's grants, asks of every one.
   */
  holdScope(live: Live, scope: PermissionScope | null): void {
    const { agentId, acpSessionId } = live.record
    const connection = live.connection ?? this.host.deps.agents.runtime(agentId)?.connection
    if (scope) connection?.holdTurnScope?.(acpSessionId, true)
    const release = () => {
      if (scope) connection?.holdTurnScope?.(acpSessionId, false)
    }
    live.heldScope = { before: live.routineScope, scope, release }
    live.routineScope = scope
  }

  /** Lets the turn's hold go, and gives back the scope it put aside unless the owner changed it. */
  releaseScope(live: Live): void {
    const held = live.heldScope
    delete live.heldScope
    if (!held) live.routineScope = null
    else {
      held.release()
      if (live.routineScope === held.scope) live.routineScope = held.before
    }
  }

  /** Shows which mode the session goes on in after its turn; null for none but the one it is in. */
  showNextMode(live: Live, optionId: string, mode: string | null): void {
    const { config } = live.thread.session
    const option = config.find((item) => item.id === optionId)
    if (!option || (option.pending?.value ?? null) === mode) return
    const next: ConfigOption = { ...option }
    delete next.pending
    if (mode !== null) next.pending = { value: mode, wait: 'turn' }
    this.host.update(live, { config: config.map((item) => (item === option ? next : item)) })
    this.host.touch(live.id)
  }

  /**
   * Puts back the user's mode a Bot's turn lowered, unless the user changed it since: at that
   * turn's end, or before the user's next prompt when a restart cut the turn off.
   */
  async restoreMode(live: Live): Promise<void> {
    const restore = live.record.botTurnRestore
    // Another Bot turn is being set up or runs: its own end puts the mode back.
    if (!restore || live.botTurn || live.outsideTurn || live.deliveringInterSession) return
    const forget = () => {
      this.showNextMode(live, restore.optionId, null)
      if (live.record.botTurnRestore !== restore) return
      delete live.record.botTurnRestore
      this.host.persist(live)
    }
    const option = live.thread.session.config.find((candidate) => candidate.id === restore.optionId)
    // Values stored without their modes say nothing of a change: kept until the agent lists them.
    if (!option) return
    if (option.value !== restore.applied) return forget()
    if (option.idleOnly && live.turn) return
    // Kettu's own change: no choice of the owner's, and no answer to what waits for them.
    await this.host
      .setConfigOptionInternal(live.id, restore.optionId, restore.value, {
        remember: false,
        fromBotLevel: true,
        beforePrompt: true,
      })
      .then(forget)
      .catch((error: unknown) => {
        // Kept for the next turn's end; until then the session stays in the narrower mode.
        this.host.deps.diagnostics.log(
          'warn',
          `Could not put back session ${live.id}'s mode after a Bot's turn: ${(error as Error).message}`,
        )
      })
  }

  private logUncappedChat(live: Live, error: unknown): void {
    this.host.deps.diagnostics.log(
      'warn',
      `Could not lower the chat ${live.id} to its channel's level: ${(error as Error).message}`,
    )
  }

  /**
   * Lowers a Bot's work session for good, before the work goes on in it at `level`. False when its
   * agent has no mode narrow enough. A narrower mode stays as it is, and one the user chose is not
   * given a scope to answer in: what it asks about still goes to the user. A narrower scope stays.
   */
  async lowerWork(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    const live = await this.host.revive(sessionId)
    const { record } = live
    const { scope, mode: wanted } = this.host.botChatLevelPlan(record.agentId, level)
    const option = modeOptionOf(live)
    const own = ownModeOf(live)
    if (typeof option?.value !== 'string' || own === null) return false
    // Explicit full-access elevation after `switch_session_agent` already switched the live mode
    // to full access: clear the stale read-only scope gate and persisted `requestedMode`.
    if (level === 'full' && isFullAccessMode(option.value)) {
      if (live.outsideTurn) live.outsideTurn.before = null
      else live.routineScope = null
      live.routineMode = null
      live.startedMode = null
      delete record.botTurnRestore
      record.permissionPolicy = { source: 'explicit', level: 'full-access' }
      record.botWorkPermission = { level: 'full' }
      if (live.saved) this.host.save(live)
      this.host.touch(sessionId)
      return true
    }
    const within = botModeAllowedByCeiling(record.agentId, own, level)
    if (!within && !botModeAllowedByCeiling(record.agentId, option.value, level)) {
      if (wanted === null || !option.choices?.some((choice) => choice.value === wanted)) {
        return false
      }
      await this.host.setConfigOptionInternal(sessionId, option.id, wanted, {
        remember: false,
        fromBotLevel: true,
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
