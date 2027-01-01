// A Bot's chats: which there are, their level and their end.

import type { ProviderSwitchEffort } from './remembered-efforts'
import {
  type WorkflowPermissionMode,
  resolveWorkflowStepPermission,
} from '@shared/permission-modes'
import { type BotGrantLevel, BOT_GATED_HARNESSES, type BotSessionRef } from '@shared/bots'
import { workflowPermissionOfGrantLevel, scopeOfLevel, scopeLevelOf } from '@shared/bot-grants'
import type { PermissionScope } from '@shared/routines'
import { type AgentId, type ConfigOption, type SessionView, harnessOf } from '@shared/thread'
import { isValueOf } from '../agent-options'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isRanked } from '../started-mode'
import { askingModeForScope } from '../routines/scope'
import type { RenderedTurn } from '../carried-context'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { isConversationEntry } from './stored-entries'
import { modeOptionId } from './config-values'
import type { OutsideTurns } from './outside-turns'
import type { BotLevels } from './bot-levels'
import { type MovedBotChats, refuseMovedChat, type LeavingBotChats } from './moved-bot-chats'
import type { UpstreamTitles } from './upstream-titles'
import type { TakeoverConfig } from './takeover-config'

/** What it needs of the session manager. */
export interface BotChatsHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly upstreamTitles: UpstreamTitles
  readonly deps: SessionManagerDeps
  readonly outsideTurns: OutsideTurns
  readonly botLevels: BotLevels
  readonly takeoverConfig: TakeoverConfig
  readonly movedChats: MovedBotChats
  isUnreadable(sessionId: string): boolean
  recordOf(sessionId: string): SessionRecord
  syncRecordWaitingDecision(record: SessionRecord): void
  syncSessionBusy(sessionId: string, now?: number): void
  saveRecord(sessionId: string): void
  emitRestoredDescendants(rootId: string): void
  revive(sessionId: string): Promise<Live>
  setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: {
      remember: boolean
      fromBotLevel?: boolean
      fromPendingSwitch?: boolean
      providerSwitchEffort?: ProviderSwitchEffort
      /** A turn is open but its prompt has not gone out, so the agent itself is idle. */
      beforePrompt?: true
      /** The owner picked it, for what they write themselves. */
      byOwner?: true
    },
  ): Promise<void>
  allowsAgentFullAccess(agentId: AgentId): boolean
  modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string>
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
  settled(sessionId: string): Promise<void>
  closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean; keepQueueState?: boolean },
  ): Promise<void>
  isScratchRecord(
    record: Pick<SessionRecord, 'projectPath' | 'scratch'> &
      Partial<Pick<SessionRecord, 'origin' | 'parentId' | 'projectOwner'>>,
  ): boolean
  takeBackSubSessions(record: SessionRecord): void
  syncInboxArchived(record: SessionRecord, archived: boolean): void
  touch(sessionId: string): void
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  dropPreparedForBot(botId: string): Promise<void>
  delete(sessionId: string): Promise<void>
  historyTurns(sessionId: string, forFile?: boolean, tools?: boolean): Promise<RenderedTurn[]>
}

/** Keeps the main chats of the Bots. */
export class BotChats {
  constructor(private readonly host: BotChatsHost) {}

  /** Every local chat session of a Bot, archived ones included. */
  botMainSessions(botId: string): {
    id: string
    title: string
    archivedAt: number | null
    createdAt: number
    updatedAt: number
    nonEmpty: boolean
  }[] {
    return this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main')
      .map((record) => ({
        id: record.id,
        title: record.customTitle ?? record.title ?? '',
        archivedAt: record.archivedAt ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        nonEmpty: this.isNonEmptyBotMain(record),
      }))
  }

  /** Whether a Bot's chat session is open, archived, or no longer one of its chats. */
  botChatState(sessionId: string, botId: string): 'active' | 'archived' | 'missing' | 'unreadable' {
    if (this.host.isUnreadable(sessionId)) return 'unreadable'
    const live = this.host.live.get(sessionId)
    if (live?.prepared) return 'missing'
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record || record.origin !== 'bot_main' || record.bot?.botId !== botId) return 'missing'
    return record.archivedAt !== undefined ? 'archived' : 'active'
  }

  /** Takes a Bot's chat out of the archive and keeps it the Bot's, unlike `unarchive`. */
  async restoreBotChat(sessionId: string): Promise<void> {
    const record = this.host.recordOf(sessionId)
    if (record.origin !== 'bot_main') throw invalidParams(t('session.botWork.notBotWork'))
    refuseMovedChat(record)
    if (record.archivedAt === undefined) return
    await this.host.upstreamTitles.syncUpstreamArchive(
      this.host.upstreamTitles.activeArchiveTree(record),
      false,
    )
    delete record.archivedAt
    delete record.autoArchived
    this.host.syncRecordWaitingDecision(record)
    this.host.syncSessionBusy(record.id)
    this.host.saveRecord(record.id)
    this.host.deps.agentInbox?.setSessionArchived?.([record.id], false)
    this.host.emitRestoredDescendants(record.id)
  }

  /**
   * Puts one of a Bot's chats at another level while it lives: Kettu answers inside the new scope
   * from the next request on, and the agent's mode follows, so a closed chat never comes back in
   * a wider mode than its level.
   */
  async setBotChatLevel(sessionId: string, level: BotGrantLevel): Promise<void> {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record || record.origin !== 'bot_main') return
    const { agentId } = record
    const { scope, mode: wanted } = this.botChatLevelPlan(agentId, level)
    let live = this.host.live.get(sessionId)
    if (live && this.host.outsideTurns.keepOwn(live, scope, wanted)) {
      return this.host.outsideTurns.lower(live)
    }
    if (live) {
      live.routineScope = scope
      live.routineMode = null
      live.startedMode = null
    }
    if (wanted === null) return
    live ??= await this.host.revive(sessionId)
    live.routineScope = scope
    live.routineMode = null
    live.startedMode = null
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (!option || option.value === wanted) return
    if (!option.choices?.some((choice) => choice.value === wanted)) return
    await this.host.setConfigOptionInternal(sessionId, option.id, wanted, {
      remember: false,
      fromBotLevel: true,
    })
  }

  /** Lowers a group's chat that goes further than its channel lets it now; fails when it cannot be. */
  async capBotChat(sessionId: string): Promise<void> {
    await this.host.botLevels.capChat(sessionId)
    const live = this.host.live.get(sessionId)
    if (live) await this.host.outsideTurns.lower(live)
  }

  /** 将 Bot 权限级别映射为通用工作流权限档位，供具备原生模式分级的 Agent 使用。 */
  workflowPermissionOfBotLevel(level: BotGrantLevel): WorkflowPermissionMode {
    return workflowPermissionOfGrantLevel(level)
  }

  /** 计算 Bot 对话在指定权限级别下应使用的 Kettu 作用域把关与 Agent 原生权限模式。 */
  botChatLevelPlan(
    agentId: AgentId,
    level: BotGrantLevel,
  ): { scope: PermissionScope | null; mode: string | null } {
    const harness = harnessOf(agentId)
    const scope = level !== 'full' && BOT_GATED_HARNESSES.has(harness) ? scopeOfLevel(level) : null
    // 非 Kettu 细粒度把关但支持原生模式分级的 Agent（如 Antigravity、DeepSeek）直接映射到对应原生模式，
    // 避免在 write/commands 级别下被锁回 default 询问模式。
    const mode =
      level === 'full' || (!BOT_GATED_HARNESSES.has(harness) && isRanked(harness))
        ? (resolveWorkflowStepPermission({
            policy: { source: 'explicit', level: this.workflowPermissionOfBotLevel(level) },
            targetAgentId: agentId,
            allowFullAccess: this.host.allowsAgentFullAccess(agentId),
          }).mode?.value ?? null)
        : askingModeForScope(agentId, scopeLevelOf(level))
    return { scope, mode }
  }

  /**
   * A Bot chat taken over by another agent runs at the chat's level from the new agent's first
   * turn: its scope gate now, and its mode as the takeover's start value. When the user already
   * chose a native permission mode with no channel ceiling, switching agents keeps their chosen,
   * remembered, startMode, or same-harness mode and only falls back to the Bot chat's level when
   * none of those specify a mode.
   */
  applyBotChatLevelToTakeover(live: Live): void {
    const { record } = live
    const botId = record.origin === 'bot_main' ? record.bot?.botId : undefined
    if (!botId || !record.carry) return
    const ceiling =
      record.bot?.sourceKind === 'channel'
        ? (this.host.deps.botChatCeiling?.(botId, live.id) ?? 'read')
        : 'full'
    const freeNativeMode = Boolean(record.botModeChosen && ceiling === 'full')
    if (
      freeNativeMode &&
      this.host.takeoverConfig.takeoverTargetMode(record.agentId, record.carry) !== undefined
    ) {
      return
    }
    const level = this.host.deps.botChatLevel?.(botId, live.id) ?? null
    if (level === null) return
    const { scope, mode } = this.botChatLevelPlan(record.agentId, level)
    if (!freeNativeMode) {
      live.routineScope = scope
      live.startedMode = null
    }
    if (mode === null) return
    if (freeNativeMode) {
      const fallbackValues = { ...record.carry.fallbackValues }
      const canonicalModeId = modeOptionId(record.agentId) ?? 'mode'
      fallbackValues[canonicalModeId] = mode
      record.carry = { ...record.carry, fallbackValues }
    } else {
      const values = { ...record.carry.values }
      for (const id of this.host.modeOptionIdsOf(record.agentId)) values[id] = mode
      record.carry = { ...record.carry, values }
    }
    const config = live.thread.session.config.map((option) =>
      option.category === 'mode' && option.type === 'select' && isValueOf(option, mode)
        ? { ...option, value: mode }
        : option,
    )
    this.host.update(live, { config })
    if (live.saved) this.host.save(live)
  }

  /** Returns whether a live session already holds conversation content. */
  private liveHasContent(live: Live): boolean {
    if (live.thread.session.queue.length > 0 || live.pendingInterSession.length > 0) return true
    return live.thread.order.some((id) => isConversationEntry(live.thread.byId[id]))
  }

  /** Returns whether a `bot_main` record has real conversation content (live or persisted). */
  isNonEmptyBotMain(record: SessionRecord): boolean {
    if (record.origin !== 'bot_main') return false
    if (record.hasMessages) return true
    const live = this.host.live.get(record.id)
    if (live) {
      if (this.liveHasContent(live)) {
        record.hasMessages = true
        return true
      }
      return false
    }
    // Fallback for persisted records created before `hasMessages` was recorded.
    return (
      record.lastTurn !== undefined ||
      record.cache !== undefined ||
      (record.queue?.length ?? 0) > 0 ||
      (record.pendingInterSession?.length ?? 0) > 0 ||
      record.customTitle !== undefined ||
      record.titleSource === 'agent'
    )
  }

  /** Returns whether a local `bot_main` session (by ID) has real conversation content. */
  isBotMainNonEmpty(sessionId: string): boolean {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    return record ? this.isNonEmptyBotMain(record) : false
  }

  /** Returns all local `bot_work` and `bot_main` records owned by the given Bot. */
  botRecords(botId: string): SessionRecord[] {
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of [
      ...this.host.records.values(),
      ...[...this.host.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]) {
      if (seen.has(record.id)) continue
      if (
        record.bot?.botId === botId &&
        (record.origin === 'bot_work' || record.origin === 'bot_main')
      ) {
        seen.add(record.id)
        out.push(record)
      }
    }
    return out
  }

  /**
   * Detaches a `bot_main` session into a standalone project-less (`scratch`) user session so it
   * never references a deleted Bot's internal workspace or registers that folder as a project.
   */
  async detachBotMainRecordToScratch(
    record: SessionRecord,
    options: { unarchive?: boolean } = {},
  ): Promise<void> {
    await this.host.settled(record.id)
    if (this.host.live.has(record.id)) {
      await this.host.closeAll([record], true)
    }
    if (!this.host.isScratchRecord(record)) {
      // Detached Bot main sessions always stay in an isolated scratch-* subfolder.
      record.projectPath = await this.host.deps.scratch.create({ isolated: true })
    }
    record.scratch = true
    delete record.projectOwner
    delete record.pinScope
    record.origin = 'user'
    delete record.bot
    if (options.unarchive) {
      delete record.archivedAt
      delete record.autoArchived
      this.host.syncRecordWaitingDecision(record)
      this.host.syncSessionBusy(record.id)
      this.host.takeBackSubSessions(record)
    }
    this.host.saveRecord(record.id)
    if (options.unarchive) {
      this.host.syncInboxArchived(record, false)
      this.host.emitRestoredDescendants(record.id)
    }
  }

  /**
   * 同步本机 Bot 修改名称或 handle 后所有关联会话中持久化的 `botName` / `botHandle` 快照，
   * 并批量落盘与广播 `session.summary`，确保灵动岛、移动/远端客户端与历史列表立即展示最新名称；
   * 仅更新归属本机（`homeHostId == null`）的会话，避免误改远端主机 Bot 派发到本机的工作会话。
   */
  syncBotIdentity(botId: string, identity: { botName: string; botHandle: string }): number {
    const seen = new Set<string>()
    const dirtyIds: string[] = []
    let updated = 0
    for (const record of [
      ...this.host.records.values(),
      ...[...this.host.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      const bot = record.bot
      if (!bot || bot.botId !== botId || bot.homeHostId != null) continue
      if (bot.botName === identity.botName && bot.botHandle === identity.botHandle) continue
      const nextBot: BotSessionRef = {
        ...bot,
        botName: identity.botName,
        botHandle: identity.botHandle,
      }
      record.bot = nextBot
      const live = this.host.live.get(record.id)
      if (live) {
        live.record.bot = nextBot
        this.host.update(live, { bot: nextBot })
      }
      if (this.host.records.has(record.id)) dirtyIds.push(record.id)
      this.host.touch(record.id)
      updated++
    }
    if (dirtyIds.length > 0) this.host.saveIndex(dirtyIds)
    return updated
  }

  /**
   * After a Bot moved to another home computer: its chats stay here, archived and read-only, while
   * `bot_work` sessions remain owned by the Bot with their `homeHostId` pointed at the new home.
   */
  async rebindBotSessionsHome(
    botId: string,
    hostId: string,
    leaving: LeavingBotChats,
  ): Promise<string[]> {
    await this.host.dropPreparedForBot(botId)
    this.host.movedChats.sendWorkAway(botId, hostId)
    return this.host.movedChats.keep(botId, leaving)
  }

  /** Permanently deletes all local `bot_work` and `bot_main` sessions owned by a Bot. */
  async deleteBotSessions(botId: string): Promise<string[]> {
    await this.host.dropPreparedForBot(botId)
    const deleted: string[] = []
    for (const record of this.botRecords(botId)) {
      if (record.movedChat) continue
      try {
        await this.host.delete(record.id)
        deleted.push(record.id)
      } catch {
        // Ignore sessions already gone during concurrent cleanup.
      }
    }
    return deleted
  }

  /** A Bot's chats, oldest first, as turns, for an export of the Bot. */
  async botChatTurns(
    botId: string,
  ): Promise<{ title: string; createdAt: number; turns: RenderedTurn[] }[]> {
    const chats = this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main' && this.isNonEmptyBotMain(record))
      .sort((a, b) => a.createdAt - b.createdAt)
    const out: { title: string; createdAt: number; turns: RenderedTurn[] }[] = []
    for (const record of chats) {
      const turns = await this.host.historyTurns(record.id, true).catch(() => null)
      if (!turns || turns.length === 0) continue
      out.push({
        title: record.customTitle ?? record.title ?? '',
        createdAt: record.createdAt,
        turns,
      })
    }
    return out
  }
}
