// Lowers a Bot's session for good once it may not go as far as before: a group's chat whose channel
// is on hold, and a work session whose work goes on at a lower level. What someone outside sends runs
// at its own level instead, turn by turn: see `outside-turns.ts`.

import { harnessOf, isFullAccessMode, type AgentId } from '@shared/agents'
import { botModeAllowedByCeiling, type WorkflowPermissionMode } from '@shared/permission-modes'
import { grantLevelOfScope, grantLevelRank } from '@shared/bot-grants'
import { readHoldOf } from '@shared/bot-read-agents'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import { isRanked, isSafeUnrankedMode } from '../started-mode'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { isOutsideWork } from './read-hold'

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
    const carriedMode = record.carry?.values?.[option.id] ?? record.carry?.values?.mode
    const activeMode = typeof carriedMode === 'string' ? carriedMode : option.value
    const harness = harnessOf(record.agentId)
    const clearsForFull =
      isFullAccessMode(activeMode, record.agentId) ||
      (!isRanked(harness) && !isSafeUnrankedMode(activeMode))
    // Explicit full-access elevation after `switch_session_agent` already switched the live mode
    // to full access (or a non-safe mode of an unranked harness such as OpenCode `build` or
    // Cline `act`): clear the stale read-only scope gate and persisted `requestedMode`.
    if (level === 'full' && clearsForFull) {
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
