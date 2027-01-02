// What a Bot's main chat is told about its role and targets.

import {
  extractBotMentionHandles,
  type BotMentionTarget,
  type BotMentionGuidanceMode,
  buildBotMentionGuidance,
} from '@shared/bots'
import type { UserContent } from '@shared/thread'
import {
  nonWorktreeBotWorkContext,
  isBotWorkRulesContext,
  sanitizeLegacyBotWorkContext,
} from '../bots/delivery'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { hasActiveWorktree } from './worktree-records'
import { missingToolsNote } from './session-tool-sets'
import type { FrozenPrefixes } from './frozen-prefixes'

/** What it needs of the session manager. */
export interface BotMainConfigHost {
  readonly dirtyBotContextSessions: Set<string>
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly frozenPrefixes: FrozenPrefixes
  readonly deps: SessionManagerDeps
  isNonEmptyBotMain(record: SessionRecord): boolean
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
}

/** Builds the context of a Bot's main chat. */
export class BotMainConfig {
  constructor(private readonly host: BotMainConfigHost) {}

  /**
   * Marks a Bot main session so its next turn injects refreshed hidden Bot context on the wire.
   * When the session has not sent any turn yet, also clears its frozen prompt prefix so a
   * reconnect or reload before turn 1 rebuilds and re-freezes the latest Bot context.
   */
  markBotContextDirty(sessionId: string): void {
    this.host.dirtyBotContextSessions.add(sessionId)
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (
      record &&
      record.origin === 'bot_main' &&
      !this.host.isNonEmptyBotMain(record) &&
      this.host.frozenPrefixes.clearPromptPrefix(record) &&
      this.host.records.get(record.id) === record
    ) {
      this.host.saveIndex(record.id)
    }
  }

  /** Reads the hidden Bot block for a Bot's chat or work session, if any. */
  async botMainContextFor(sessionId: string, record: SessionRecord): Promise<string | null> {
    const missing = missingToolsNote(record.missingBotTools, record.bot ? 'bot' : 'step')
    const botId = record.bot?.botId
    if (!botId) return missing
    if (record.origin === 'bot_work' && !hasActiveWorktree(record.worktree)) {
      const remoteRules =
        record.bot?.homeHostId && record.botContext
          ? nonWorktreeBotWorkContext(record.botContext, {
              botName: record.bot.botName,
              botHandle: record.bot.botHandle,
            })
          : null
      const readRules = this.host.deps.botWorkRulesContext
      if (readRules) {
        try {
          const text = await readRules(botId, sessionId)
          if (text && isBotWorkRulesContext(text)) {
            return missing ? `${text}\n\n${missing}` : text
          }
        } catch (error) {
          this.host.deps.diagnostics.log(
            'warn',
            `Could not read Bot work rules context for ${sessionId}: ${(error as Error).message}`,
          )
        }
      }
      return missing && remoteRules ? `${remoteRules}\n\n${missing}` : (remoteRules ?? missing)
    }
    const remoteFallback = (): string | null => {
      if (record.origin !== 'bot_work' || !record.bot?.homeHostId || !record.botContext) {
        return missing
      }
      const context = sanitizeLegacyBotWorkContext(record.botContext, {
        botName: record.bot.botName,
        botHandle: record.bot.botHandle,
        branch: record.branch,
      })
      return missing && context ? `${context}\n\n${missing}` : (context ?? missing)
    }
    if (record.origin === 'bot_main') {
      const read = this.host.deps.botMainContext
      if (!read) return null
      const chatId = this.host.live.get(sessionId)?.botChatId
      try {
        const text = await read(botId, sessionId, chatId ? { chatId } : undefined)
        return text && text.trim() ? text : null
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not read Bot context for ${sessionId}: ${(error as Error).message}`,
        )
        return null
      }
    }
    if (record.origin !== 'bot_work') return null
    const read = this.host.deps.botWorkContext
    if (!read) {
      return remoteFallback()
    }
    try {
      const text = await read(botId, sessionId)
      if (text && text.trim()) return text
      // Work a Bot on another computer sent: its home told it how to deliver when it started.
      return remoteFallback()
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read Bot context for ${sessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * 同步提取需要解析的句中 Bot 候选 handle；非普通顶层用户会话、非用户消息或无 `@handle` 时
   * 直接返回 null，避免引入多余的 Promise/microtask 开销。
   */
  mentionedBotHandlesFor(
    live: Live,
    shown: readonly UserContent[],
    isUserMessage: boolean,
  ): string[] | null {
    if (!this.host.deps.botMentionTargets || !isUserMessage) return null
    const { origin, parentId, startedBy, remoteStartedBy } = live.record
    // 仅针对普通顶层用户会话；bot_main/bot_work/routine/task/subagent 及派生子会话不注入。
    if (origin !== 'user' || parentId || startedBy || remoteStartedBy) return null
    const text = shown.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    const handles = extractBotMentionHandles(text)
    return handles.length > 0 ? handles : null
  }

  /**
   * 为普通顶层用户会话中句中提及真实可见 Bot 的消息构造仅走线缆（wire-only）的
   * `<kettu-bot-mention>` 隐藏引导块；无命中时返回 null，避免额外 token 开销。
   */
  async botMentionGuidanceFor(live: Live, handles: readonly string[]): Promise<string | null> {
    const lookup = this.host.deps.botMentionTargets
    if (!lookup || handles.length === 0) return null
    let targets: BotMentionTarget[]
    try {
      targets = await lookup(live.id, handles)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not resolve mentioned Bots for ${live.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (targets.length === 0) return null
    const allowAgentHandoff = this.host.deps.settings().bots?.allowAgentHandoff !== false
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    const mcpAvailable = runtime
      ? runtime.init.capabilities.mcpHttp !== false && runtime.kettu !== false
      : true
    const mode: BotMentionGuidanceMode = !allowAgentHandoff
      ? 'disabled_by_setting'
      : mcpAvailable
        ? 'enabled'
        : 'mcp_unavailable'
    return buildBotMentionGuidance(targets, mode)
  }
}
