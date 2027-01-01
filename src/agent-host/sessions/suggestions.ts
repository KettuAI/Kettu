// Suggesting the next message after a turn.

import { decideForkSuggestion } from '@shared/prompt-suggestions'
import { randomUUID } from 'node:crypto'
import { isExternalAgent } from '@shared/agents'
import { limitsHoldingModel, limitLevel } from '@shared/plan-limits'
import { type SessionView, type ConfigOption, harnessOf, type StopReason } from '@shared/thread'
import type { AgentRuntime } from '../agent-manager/deps'
import type { SideAnswerEvents, SideAnswer } from '../connection'
import { logText } from '../localized-error'
import type { SessionRecord } from '../storage'
import {
  type AgySuggestMode,
  resolvedAgySuggestMode,
  type CodexSuggestMode,
  resolvedCodexSuggestMode,
  type SuggestionRoute,
  suggestionRoute,
  echoesInternalPrompt,
  planModeOn,
  SUGGEST_QUESTION,
  SUGGEST_TIMEOUT_MS,
  suggestionText,
} from '../next-message'
import type { MarkerSuggestStatus } from '../next-message-marker'
import { recordRows } from '../usage/record'
import type { Live, Turn } from './live'
import type { SessionManagerDeps } from './deps'
import { suggestCacheHitRatio } from './usage-values'
import type { SideQuestions } from './side-questions'

/** What it needs of the session manager. */
export interface SuggestionsHost {
  readonly deps: SessionManagerDeps
  readonly shown: Map<string, Set<string>>
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly suggestRuns: Map<string, AbortController>
  readonly sideQuestions: SideQuestions
  isPersonalBotMain(record: SessionRecord): boolean
  inFront(sessionId: string): boolean
  stopped(): boolean
  update(live: Live, changes: Partial<SessionView>): void
  isBotWakeupTurn(
    live: Live,
    turn: Pick<Turn, 'entryId' | 'interSession' | 'byAgent' | 'autoCompact'>,
  ): boolean
  modelOptionOf(
    config: readonly ConfigOption[],
    fallbackModel: string | null | undefined,
  ): ConfigOption | undefined
}

/** Asks for the next message to suggest, and counts how that went. */
export class Suggestions {
  /** Content-free counters for hidden-marker next-message suggestions. */
  private readonly markerSuggestCounts: Record<MarkerSuggestStatus, number> = {
    hit: 0,
    miss: 0,
    malformed: 0,
  }

  constructor(private readonly host: SuggestionsHost) {}

  private resolvedAgySuggestMode(record: SessionRecord, freshPrefix = false): AgySuggestMode {
    return resolvedAgySuggestMode(record, freshPrefix)
  }

  private resolvedCodexSuggestMode(record: SessionRecord, freshPrefix = false): CodexSuggestMode {
    return resolvedCodexSuggestMode(record, freshPrefix)
  }

  /**
   * Whether `record` should run post-turn next-message suggestions:
   * - foreground interactive user sessions (`origin === 'user'`) and personal Bot chats
   *   (`origin === 'bot_main'` excluding external channels, webhooks, and routines), never
   *   delegated subsessions, workflow steps, routines, or `bot_work` sessions;
   * - skipped on third-party custom providers for Claude Code where full-context suggestion forks
   *   can re-bill uncached main-model tokens on every turn.
   */
  wantsPromptSuggestions(record: SessionRecord): boolean {
    if (!this.host.deps.settings().promptSuggestions || isExternalAgent(record.agentId))
      return false
    if (record.startedBy != null || record.remoteStartedBy != null) {
      return false
    }
    if (record.origin !== 'user' && !this.host.isPersonalBotMain(record)) {
      return false
    }
    if (record.provider && harnessOf(record.agentId) === 'claude-code') return false
    return true
  }

  /** Pauses agent-side post-turn prompt suggestions while a session is not shown in front. */
  syncPromptSuggestionsPaused(live: Live): void {
    const connection = live.connection
    if (!connection?.setPromptSuggestionsPaused || !live.record.acpSessionId) return
    if (!this.wantsPromptSuggestions(live.record)) return
    const paused = this.host.shown.size > 0 && !this.host.inFront(live.id)
    void connection.setPromptSuggestionsPaused(live.record.acpSessionId, paused)
  }

  /** The Antigravity suggestion route to persist when `session/new` creates this session. */
  pinnedAgySuggestRoute(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    freshPrefix = false,
  ): AgySuggestMode | undefined {
    if (harnessOf(record.agentId) !== 'antigravity' || record.origin === 'subagent') {
      return undefined
    }
    if (
      record.suggestRoute === 'marker' ||
      record.suggestRoute === 'tool' ||
      record.suggestRoute === 'off'
    ) {
      return record.suggestRoute
    }
    if (this.wantsPromptSuggestions(record)) return this.resolvedAgySuggestMode(record, freshPrefix)
    return runtime?.connection.systemPromptAppend ? 'off' : undefined
  }

  /** The Codex suggestion route to persist when `session/new` creates this session. */
  pinnedCodexSuggestRoute(
    record: SessionRecord,
    freshPrefix = false,
  ): CodexSuggestMode | undefined {
    if (harnessOf(record.agentId) !== 'codex' || record.origin === 'subagent') {
      return undefined
    }
    if (
      record.suggestRoute === 'marker' ||
      record.suggestRoute === 'fork' ||
      record.suggestRoute === 'off'
    ) {
      return record.suggestRoute
    }
    if (this.wantsPromptSuggestions(record)) {
      return this.resolvedCodexSuggestMode(record, freshPrefix)
    }
    return 'off'
  }

  /** How the session's agent suggests the next message; null when it gives none. */
  suggestionRouteOf(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    freshPrefix = false,
  ): SuggestionRoute | null {
    if (!runtime || record.origin === 'subagent') return null
    const harness = harnessOf(record.agentId)
    if (harness === 'antigravity') {
      return suggestionRoute(
        record.agentId,
        runtime.init.capabilities,
        runtime.connection.allowsKettuTools === true,
        this.resolvedAgySuggestMode(record, freshPrefix),
      )
    }
    if (harness === 'codex') {
      return suggestionRoute(
        record.agentId,
        runtime.init.capabilities,
        runtime.connection.allowsKettuTools === true,
        undefined,
        this.resolvedCodexSuggestMode(record, freshPrefix),
      )
    }
    return suggestionRoute(
      record.agentId,
      runtime.init.capabilities,
      runtime.connection.allowsKettuTools === true,
    )
  }

  /** How the session's MCP server and guide should ask for next-message suggestions. */
  suggestModeFor(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    freshPrefix = false,
  ): 'none' | 'tool' | 'marker' {
    if (
      !freshPrefix &&
      harnessOf(record.agentId) === 'codex' &&
      record.acpSessionId !== '' &&
      record.suggestRoute === 'marker'
    ) {
      return 'marker'
    }
    if (!this.wantsPromptSuggestions(record)) return 'none'
    const route = this.suggestionRouteOf(record, runtime, freshPrefix)
    return route === 'tool' || route === 'marker' ? route : 'none'
  }

  // Next-message suggestions.

  /**
   * The next-message tool's call: kept for when the running turn ends normally; false when the
   * session gives no suggestion by the tool now.
   */
  noteSuggestion(sessionId: string, message: string): boolean {
    const live = this.host.live.get(sessionId)
    if (
      !live?.turn ||
      !this.host.deps.settings().promptSuggestions ||
      echoesInternalPrompt(message)
    ) {
      return false
    }
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    if (this.suggestionRouteOf(live.record, runtime) !== 'tool') return false
    live.turn.suggestion = message
    return true
  }

  /** Content-free counters for hidden-marker suggestion outcomes. */
  get markerSuggestionCounts(): Readonly<Record<MarkerSuggestStatus, number>> {
    return { ...this.markerSuggestCounts }
  }

  /** Records a content-free marker suggestion diagnostic outcome (`hit` / `miss` / `malformed`). */
  private recordMarkerSuggestMetric(live: Live, status: MarkerSuggestStatus): void {
    this.markerSuggestCounts[status]++
    const { hit, miss, malformed } = this.markerSuggestCounts
    this.host.deps.diagnostics.log(
      'info',
      `Next-message marker ${status} for ${live.id} (hit=${hit} miss=${miss} malformed=${malformed})`,
    )
  }

  /**
   * Gives the next-message suggestion once a turn ended normally, for an agent without prompt
   * suggestions of its own: the one its tool or hidden marker kept, or one asked of a fork.
   * When `localOnly` is set, only publishes already-captured local suggestions (`tool` / `marker`)
   * without issuing any extra agent request, returning `true` when no request route remains.
   */
  suggestNext(
    live: Live,
    turn: Turn,
    stopReason: StopReason,
    options: { localOnly?: boolean } = {},
  ): boolean {
    // A queued message that went on is the next one already.
    if (this.host.stopped() || stopReason !== 'end_turn' || live.turn || live.closing) return true
    if (!this.wantsPromptSuggestions(live.record) || planModeOn(live.thread.session.config)) {
      return true
    }
    const route = this.suggestionRouteOf(
      live.record,
      this.host.deps.agents.runtime(live.record.agentId),
    )
    if (route === 'tool') {
      if (turn.suggestion !== null) this.host.update(live, { suggestion: turn.suggestion })
      return true
    }
    if (route === 'marker') {
      const outcome = turn.markerSuggestion
      if (outcome) {
        this.recordMarkerSuggestMetric(live, outcome.status)
        if (outcome.text !== null) this.host.update(live, { suggestion: outcome.text })
      }
      return true
    }
    if (route === null || route === 'claude') return true
    if (options.localOnly) return false
    // Routes below issue an extra request on the session connection, so skip them while an
    // idle-boundary proactive `/compact` is in flight.
    if (live.proactiveCompact) return true
    const backgroundBotWakeup =
      live.record.origin === 'bot_main' &&
      (turn.byAgent || this.host.isBotWakeupTurn(live, turn)) &&
      !this.host.inFront(live.id)
    const hidden = (this.host.shown.size > 0 && !this.host.inFront(live.id)) || backgroundBotWakeup
    if (route === 'codex') {
      if (!live.connection?.sampleNextMessage || this.nearPlanLimit(live)) return true
      if (hidden) {
        // Defer native Codex `thread/sample` until a reader shows this session while idle.
        live.unreadSuggestTurnId = turn.providerTurnId ?? ''
        return true
      }
      live.unreadSuggestTurnId = null
      void this.suggestBySample(live, turn.providerTurnId)
      return true
    }
    // A fork is a request of its own, which a plan near its limit, a background session, or a
    // long-context session (>= 80k tokens) should skip to avoid disproportionate token spend.
    const contextUsed = live.thread.session.usage?.used ?? 0
    if (route === 'fork' && !hidden) {
      const decision = decideForkSuggestion({
        contextUsed,
        nearPlanLimit: this.nearPlanLimit(live),
      })
      if (decision === 'run') {
        if (live.thread.session.suggestionSkippedReason) {
          this.host.update(live, { suggestionSkippedReason: null })
        }
        void this.suggestByFork(live)
      } else if (decision === 'context_limit') {
        this.host.update(live, { suggestion: null, suggestionSkippedReason: 'context_limit' })
      }
    }
    return true
  }

  /** Whether a window that holds back the session's model is 90% used or more. */
  nearPlanLimit(live: Live): boolean {
    const { agentId } = live.record
    if (!this.host.deps.agents.has(agentId)) return false
    const now = this.host.now()
    const model = this.host.modelOptionOf(live.thread.session.config, live.record.model)
    return limitsHoldingModel(this.host.deps.agents.status(agentId).limits, model).some(
      (limit) =>
        !limit.extraUsage &&
        limitLevel(limit) === 'bad' &&
        (limit.resetsAt === null || limit.resetsAt > now),
    )
  }

  /** Samples a next-message suggestion natively (e.g. Codex `thread/sample`) without forking. */
  async suggestBySample(live: Live, expectedTurnId: string | null): Promise<void> {
    this.stopSuggesting(live.id)
    if (
      this.host.stopped() ||
      live.closing ||
      live.turn ||
      live.proactiveCompact ||
      !live.connection?.sampleNextMessage ||
      this.host.live.get(live.id) !== live
    ) {
      return
    }
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.connection !== live.connection || runtime.connection.isClosed) return
    const controller = new AbortController()
    this.host.suggestRuns.set(live.id, controller)
    const contextUsed = live.thread.session.usage?.used ?? 0
    const startedAt = performance.now()
    try {
      const result = await live.connection.sampleNextMessage(
        live.record.acpSessionId,
        SUGGEST_QUESTION,
        AbortSignal.any([controller.signal, AbortSignal.timeout(SUGGEST_TIMEOUT_MS)]),
        expectedTurnId,
      )
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
      const text = result?.text ? suggestionText(result.text) : null
      if (result) {
        this.recordSuggestUsage(
          live,
          {
            text: result.text ?? '',
            synthetic: false,
            tokens: result.tokens ?? null,
            model: result.model ?? null,
            durationMs,
            coldStartMs: 0,
          },
          { route: 'codex', contextUsed, produced: text !== null },
        )
      }
      if (controller.signal.aborted || live.turn || this.host.live.get(live.id) !== live) return
      if (text && this.host.deps.settings().promptSuggestions)
        this.host.update(live, { suggestion: text })
    } catch (error) {
      if (!controller.signal.aborted) {
        this.host.deps.diagnostics.log(
          'info',
          `No next-message suggestion from a sample of ${live.id}: ${logText(error)}`,
        )
      }
    } finally {
      if (this.host.suggestRuns.get(live.id) === controller) this.host.suggestRuns.delete(live.id)
    }
  }

  /** Asks a fork of the session, the way its side questions go, what the user sends next. */
  private async suggestByFork(live: Live): Promise<void> {
    this.stopSuggesting(live.id)
    // A background suggestion never attaches a closed session or wakes a stopped agent.
    if (
      this.host.stopped() ||
      live.closing ||
      live.turn ||
      live.proactiveCompact ||
      !live.connection ||
      this.host.live.get(live.id) !== live
    ) {
      return
    }
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.connection !== live.connection || runtime.connection.isClosed) return
    const controller = new AbortController()
    this.host.suggestRuns.set(live.id, controller)
    const contextUsed = live.thread.session.usage?.used ?? 0
    const ask = { question: SUGGEST_QUESTION, history: [] }
    const events: SideAnswerEvents = { text: () => {}, step: () => {} }
    try {
      const result = await this.host.sideQuestions.sideFork(live, ask, events, controller.signal, {
        attach: false,
        runtime,
        timeoutMs: SUGGEST_TIMEOUT_MS,
        logLevel: 'info',
        hidden: 'suggest',
        minimizeEffort: true,
      })
      const text = result.synthetic ? null : suggestionText(result.text)
      this.recordSuggestUsage(live, result, {
        route: 'fork',
        contextUsed,
        produced: text !== null,
      })
      if (controller.signal.aborted || live.turn || this.host.live.get(live.id) !== live) return
      if (text && this.host.deps.settings().promptSuggestions)
        this.host.update(live, { suggestion: text })
    } catch (error) {
      if (!controller.signal.aborted) {
        this.host.deps.diagnostics.log(
          'info',
          `No next-message suggestion from a fork of ${live.id}: ${logText(error)}`,
        )
      }
    } finally {
      if (this.host.suggestRuns.get(live.id) === controller) this.host.suggestRuns.delete(live.id)
    }
  }

  private recordSuggestUsage(
    live: Live,
    result: SideAnswer,
    meta?: { route: 'fork' | 'codex'; contextUsed?: number; produced?: boolean },
  ): void {
    const tokens = result.tokens ?? null
    const model = result.model ?? result.models?.[0]?.model ?? null
    if (meta) {
      const contextUsed = meta.contextUsed ?? live.thread.session.usage?.used ?? 0
      const cacheHitRatio = suggestCacheHitRatio(tokens)
      this.host.deps.diagnostics.log('info', 'Next-message suggestion usage', {
        sessionId: live.id,
        agentId: live.record.agentId,
        route: meta.route,
        model,
        contextUsed,
        produced: meta.produced ?? (!result.synthetic && suggestionText(result.text) !== null),
        durationMs: result.durationMs ?? null,
        coldStartMs: result.coldStartMs ?? null,
        forkOpenMs: result.forkOpenMs ?? null,
        collectDurationMs: result.collectDurationMs ?? null,
        inputTokens: tokens?.input ?? null,
        outputTokens: tokens?.output ?? null,
        thoughtTokens: tokens?.thought ?? null,
        cacheReadTokens: tokens?.cacheRead ?? null,
        cacheWriteTokens: tokens?.cacheWrite ?? null,
        totalTokens: tokens?.total ?? null,
        cacheHitRatio,
      })
    }
    if (!tokens || !this.host.deps.usage) return
    const models =
      result.models && result.models.length > 0 ? result.models : model ? [{ model, tokens }] : []
    this.host.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: result.sessionId ?? live.record.acpSessionId,
        agentId: live.record.agentId,
        project: live.record.projectPath,
        turnEntryId: `suggest-${randomUUID()}`,
        at: this.host.now(),
        tokens,
        models,
        model,
      }),
    )
  }

  /** Stops the fork asked for the session's suggestion; true when one was running. */
  stopSuggesting(sessionId: string): boolean {
    const live = this.host.live.get(sessionId)
    if (live) live.unreadSuggestTurnId = null
    const run = this.host.suggestRuns.get(sessionId)
    if (!run) return false
    this.host.suggestRuns.delete(sessionId)
    run.abort()
    return true
  }
}
