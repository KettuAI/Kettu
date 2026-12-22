// Holds what came from outside to the level it may run at now: a group's chat to its channel's, a
// work session to what its work may do, and a call into a session that goes further to its own.

import { botModeAllowedByCeiling, type WorkflowPermissionMode } from '@shared/permission-modes'
import { grantLevelOfScope, grantLevelRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { AgentId, FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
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
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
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
   * agent has no mode narrow enough. A narrower mode stays as it is.
   */
  async lowerWork(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    if (this.host.recordOf(sessionId).origin !== 'bot_work') return false
    const live = await this.host.revive(sessionId)
    const { record } = live
    const { scope, mode: wanted } = this.host.botChatLevelPlan(record.agentId, level)
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (typeof option?.value !== 'string') return false
    if (!botModeAllowedByCeiling(record.agentId, option.value, level)) {
      if (wanted === null || !option.choices?.some((choice) => choice.value === wanted)) {
        return false
      }
      await this.host.setConfigOptionInternal(sessionId, option.id, wanted, {
        remember: false,
        fromBotLevel: true,
      })
    }
    live.routineScope = scope
    live.routineMode = null
    live.startedMode = null
    live.sessionAlwaysAllow = false
    delete record.sessionAlwaysAllow
    delete record.botModeChosen
    delete record.botTurnRestore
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
   * The level a call from outside is held to in a work session that goes further than it may: a
   * webhook's own, once the owner has changed the session since it opened, or what the channel the
   * work came from allows now, once that is lower. Null when it may run like any prompt.
   */
  callLevel(live: Live, from: FromSession | undefined): BotGrantLevel | null {
    const { record } = live
    const level = from?.bot?.level
    if (from?.outside !== true || level === undefined || record.origin !== 'bot_work') return null
    if (record.bot?.sourceKind === 'webhook' && record.botOutsideOnly !== true) return level
    const ceiling = this.host.deps.botWorkCeiling?.(live.id) ?? level
    return grantLevelRank(ceiling) < grantLevelRank(level) ? ceiling : null
  }

  /** Whether `from` is a call from outside that needs a turn of its own, at a lower level. */
  isCallHeldLower(live: Live, from: FromSession | undefined): boolean {
    return this.callLevel(live, from) !== null
  }
}
