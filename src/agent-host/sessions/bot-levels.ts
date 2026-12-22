// Holds what came from outside to the level it may run at now: a group's chat to its channel's, a
// work session to what its work may do, and a call into a session that goes further to its own.

import { botModeAllowedByCeiling, type WorkflowPermissionMode } from '@shared/permission-modes'
import { grantLevelOfScope, grantLevelRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { AgentId, ConfigOption, FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { turnOriginOf } from '../turn-origin'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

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
    opts: { remember: boolean; fromBotLevel?: boolean },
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

/** The session's own mode, also while a turn at a lower level has another one set. */
function ownModeOf(live: Live): string | null {
  const option = modeOptionOf(live)
  const restore = live.record.botTurnRestore
  const mode = restore && restore.optionId === option?.id ? restore.value : option?.value
  return typeof mode === 'string' ? mode : null
}

export class BotLevels {
  constructor(private readonly host: BotLevelsHost) {}

  /** Whether a group's chat goes further than its channel lets it now, in its mode or its scope. */
  isChatAboveCeiling(live: Live): boolean {
    const { record } = live
    if (record.origin !== 'bot_main' || record.bot?.sourceKind !== 'channel') return false
    const { botId } = record.bot
    const ceiling = this.host.deps.botChatCeiling?.(botId, live.id) ?? 'read'
    if (ceiling === 'full') return false
    const scope = live.routineScope && grantLevelOfScope(live.routineScope.level)
    if (scope && grantLevelRank(scope) > grantLevelRank(ceiling)) return true
    const option = modeOptionOf(live)
    const mode = option?.value
    if (typeof mode !== 'string' || botModeAllowedByCeiling(record.agentId, mode, ceiling)) {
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
    const held = live.routineScope
    const narrower =
      held !== null && grantLevelRank(grantLevelOfScope(held.level)) <= grantLevelRank(level)
    const chosen = within && record.botModeChosen === true
    if (!narrower) live.routineScope = chosen && held === null ? null : scope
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
    return true
  }

  /**
   * Whether the session's own mode goes further than `level` and has to be narrowed for it. An
   * agent without a mode for the level runs in its usual one, as it did when the work began, but
   * never with full access the user gave the session.
   */
  private isModeAbove(live: Live, level: BotGrantLevel): boolean {
    const { record } = live
    const mode = ownModeOf(live)
    if (mode === null || botModeAllowedByCeiling(record.agentId, mode, level)) return false
    if (record.botModeChosen && !botModeAllowedByCeiling(record.agentId, mode, 'commands')) {
      return true
    }
    const { mode: wanted } = this.host.botChatLevelPlan(record.agentId, level)
    return wanted !== mode && modeOptionOf(live)?.choices?.some((c) => c.value === wanted) === true
  }

  /**
   * The level a call from outside is held to in a work session that goes further than it may: a
   * webhook's own, once the owner has changed the session since it opened; what the channel the
   * work came from allows now, once that is lower; or the call's, once the session's mode is wider.
   * Kettu's word to go on after a restart is held as the call it carries on. Null when it may run
   * like any prompt.
   */
  callLevel(live: Live, from: FromSession | undefined): BotGrantLevel | null {
    const { record } = live
    if (!from || record.origin !== 'bot_work') return null
    if (from.event?.kind === 'resumed') {
      if (turnOriginOf(record) !== 'outside') return null
      const level = this.host.deps.botWorkCeiling?.(live.id, { webhooks: true }) ?? null
      return level !== null && this.isModeAbove(live, level) ? level : null
    }
    const level = from.bot?.level
    if (from.outside !== true || level === undefined) return null
    if (record.bot?.sourceKind === 'webhook' && record.botOutsideOnly !== true) return level
    const ceiling = this.host.deps.botWorkCeiling?.(live.id) ?? level
    if (grantLevelRank(ceiling) < grantLevelRank(level)) return ceiling
    return this.isModeAbove(live, level) ? level : null
  }

  /** Whether `from` is a call from outside that needs a turn of its own, at a lower level. */
  isCallHeldLower(live: Live, from: FromSession | undefined): boolean {
    return this.callLevel(live, from) !== null
  }
}
