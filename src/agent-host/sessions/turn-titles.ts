// Titles written for sessions, tasks and steps.

import {
  type UserContent,
  threadEntries,
  type AgentId,
  type SessionProviderView,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import type { HiddenRuntime } from '../reports'
import type { SessionRecord } from '../storage'
import { SUMMARY_RETRY_MS } from '../outline-titles'
import {
  inspectLightAgent,
  type LightTarget,
  type RunHiddenLightTaskResult,
  runHiddenLightTask,
} from '../light-model'
import { titleMessageText, postTurnTitleContext } from '../session-titles'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { sanitizedTitle } from './titles'
import type { SessionTitles } from './session-titles'

/** What it needs of the session manager. */
export interface TurnTitlesHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly titleMutationSeq: Map<string, number>
  readonly titles: SessionTitles
  isArchived(record: SessionRecord): boolean
  stopped(): boolean
}

/** Writes a title from what a session is about. */
export class TurnTitles {
  constructor(private readonly host: TurnTitlesHost) {}

  /**
   * 判断 `bot_main` 会话当前是否允许自动生成或同步标题：
   * 仅放行未归档、非外部渠道（`bot.sourceKind !== 'channel'`）、未手动重命名（`customTitle === undefined`）、
   * 开启全局「为新会话生成标题」且经 `BotManager` 确认仍为合格个人对话的会话。
   */
  canAutoTitleBotMain(
    record: SessionRecord,
    options?: {
      titleSource?: 'unset' | 'agent' | 'unset-or-agent'
      ignoreSetting?: boolean
    },
  ): boolean {
    if (record.origin !== 'bot_main') return false
    if (!options?.ignoreSetting && !this.host.deps.settings().sessionTitles) return false
    if (this.host.isArchived(record)) return false
    if (record.bot?.sourceKind === 'channel') return false
    if (record.customTitle !== undefined) return false
    const expectedSource = options?.titleSource ?? 'unset'
    if (expectedSource === 'unset' && record.titleSource !== undefined) return false
    if (expectedSource === 'agent' && record.titleSource !== 'agent') return false
    if (
      expectedSource === 'unset-or-agent' &&
      record.titleSource !== undefined &&
      record.titleSource !== 'agent'
    ) {
      return false
    }
    const live = this.host.live.get(record.id)
    if (
      live?.prepared?.bot?.autoTitle !== true &&
      this.host.deps.botChatAutoTitleEligible &&
      !this.host.deps.botChatAutoTitleEligible(record.id, record.bot?.botId)
    ) {
      return false
    }
    return true
  }

  /** 将 `bot_main` 会话自动生成或同步到的标题清理后通知 `BotManager` 回写 `chat.title`。 */
  notifyBotChatTitle(sessionId: string, rawTitle: string, source: 'auto' | 'regenerate'): void {
    const clean = sanitizedTitle(rawTitle)?.trim()
    if (!clean) return
    this.host.deps.onBotChatTitleChanged?.(sessionId, clean, source)
  }

  /**
   * Whether an own-titling adapter with per-session fallback (`ownTitlesFor`) should defer Kettu's
   * lightweight title writer until the turn settles, letting upstream hooks
   * (`system/session_title_changed`) claim the title first without spawning a redundant hidden
   * session or racing them.
   */
  defersFallbackTitleToTurnEnd(live: Live): boolean {
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    if (!runtime) return false
    return (
      runtime.init.capabilities.ownTitles !== null &&
      typeof runtime.connection.ownTitlesFor === 'function'
    )
  }

  /**
   * Whether this untitled session opened with a textless (image/media/attachment-only) prompt
   * that must wait until turn completion to summarize from the assistant reply context.
   */
  needsPostTurnTitle(live: Live): boolean {
    return (
      live.titlePrompt !== null &&
      titleMessageText(live.titlePrompt).trim() === '' &&
      live.record.titleSource === undefined &&
      live.record.customTitle === undefined
    )
  }

  /**
   * Starts a written title for the opening message when a turn starts, or after turn completion
   * for personal `bot_main` chats, own-titling fallback sessions, and textless (image/media-only)
   * first messages: once, and again on a later turn only after the last try failed 5 minutes ago.
   */
  maybeWriteTitle(live: Live, options?: { afterTurn?: boolean }): void {
    const message = live.titlePrompt
    if (this.host.stopped() || !message || live.titleWriting) return
    if (!this.host.deps.settings().sessionTitles) return
    const eligible =
      live.record.origin === 'user'
        ? live.record.titleSource === undefined && live.record.customTitle === undefined
        : live.record.origin === 'bot_main' && this.canAutoTitleBotMain(live.record)
    if (!eligible) return
    let source: { kind: 'message'; message: UserContent[] } | { kind: 'context'; context: string }
    if (titleMessageText(message).trim() !== '') {
      source = { kind: 'message', message }
    } else {
      if (!options?.afterTurn) return
      const context = postTurnTitleContext(threadEntries(live.thread))
      if (context === '') return
      source = { kind: 'context', context }
    }
    if (live.titleFailedAt !== null && this.host.now() - live.titleFailedAt < SUMMARY_RETRY_MS) {
      return
    }
    live.titleWriting = true
    const startSeq = this.host.titleMutationSeq.get(live.id) ?? 0
    void this.host.titles.writeTitle(live, source, live.titleLanguage, startSeq)
  }

  /** Ordered fallback candidates when the preferred or pinned lightweight agent is unavailable. */
  private lightFallbackCandidates(): AgentId[] {
    const ordered: AgentId[] = []
    const defaultAgent = this.host.deps.settings().defaultAgent
    if (defaultAgent) ordered.push(defaultAgent)
    if (typeof this.host.deps.agents.ids === 'function') {
      ordered.push(...this.host.deps.agents.ids())
    }
    return ordered
  }

  /** Runs a hidden lightweight task with unified pinned-target validation and automatic fallback. */
  runLightTask<T>(options: {
    preferredAgentId: AgentId | null
    preferredModel?: string | null
    preferredProvider?: SessionProviderView | null
    ensureReady?: (agentId: AgentId) => Promise<HiddenRuntime>
    inspect?: (agentId: AgentId) => ReturnType<typeof inspectLightAgent>
    run(
      runtime: HiddenRuntime,
      target: LightTarget,
      providerLaunch?: SessionProviderLaunchSpec,
    ): Promise<T>
  }): Promise<RunHiddenLightTaskResult<T>> {
    return runHiddenLightTask({
      setting: this.host.deps.settings().lightModel,
      preferredAgentId: options.preferredAgentId,
      preferredModel: options.preferredModel ?? null,
      candidates: this.lightFallbackCandidates(),
      inspect: options.inspect ?? ((agentId) => inspectLightAgent(this.host.deps.agents, agentId)),
      ensureReady: options.ensureReady ?? ((agentId) => this.host.deps.agents.ensureReady(agentId)),
      agentName: (agentId) => this.host.deps.agents.name(agentId),
      log: (line) => this.host.deps.diagnostics.log('warn', line),
      run: (runtime, target) => {
        const agentProviders = this.host.deps.agentProviders
        if (!agentProviders) return options.run(runtime, target, undefined)
        const status = this.host.deps.agents.status?.(target.agentId)
        const missingOfficialSignIn =
          status?.signIn === 'required' || status?.account?.kind === 'none'
        const preferredProvider =
          target.agentId === options.preferredAgentId ? (options.preferredProvider ?? null) : null
        return agentProviders.runLightTaskWithProvider(
          {
            agentId: target.agentId,
            model: target.model,
            preferredProvider,
            missingOfficialSignIn,
          },
          (providerLaunch) => options.run(runtime, target, providerLaunch),
        )
      },
    })
  }

  /** Updates structured workflow step metadata on a step session without overwriting a user-locked title. */
  updateTaskMeta(
    sessionId: string,
    patch: Partial<
      Pick<
        NonNullable<SessionRecord['task']>,
        'taskTitle' | 'generatedTitle' | 'titleLocked' | 'round' | 'outside'
      >
    >,
  ): void {
    this.host.titles.updateTaskMeta(sessionId, patch)
  }

  /** Uses the same title writer for a requirement and falls back to its source session. */
  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    return this.host.titles.titleTask(sessionId, text, language, preferred)
  }

  /** Generates a concise dynamic step title suffix (6-14 CJK chars / 2-5 English words) without prefix. */
  titleStep(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null> {
    return this.host.titles.titleStep(params)
  }

  /**
   * Manually regenerates a session's title with the configured lightweight model from its latest
   * conversation context without inserting any messages into the main thread. Concurrent calls for
   * the same session share one in-flight run.
   */
  regenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    return this.host.titles.regenerateTitle(sessionId, language)
  }
}
