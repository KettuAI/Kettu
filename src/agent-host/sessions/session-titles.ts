import { mkdir } from 'node:fs/promises'
import {
  isWorkflowStepSystemPromptTitle,
  workflowStepFallbackTitle,
} from '@shared/workflow-step-title'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  threadEntries,
  type AgentId,
  type SessionView,
  type SessionProviderView,
  type ThreadEntry,
  type UserContent,
} from '@shared/thread'
import { cutText } from '@shared/whole-text'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import type { HiddenRuntime } from '../reports'
import type { JsonFileSaveOptions, SessionRecord } from '../storage'
import {
  formatHiddenLightTargetError,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  SESSION_TITLE_ERROR_KEYS,
  type LightTarget,
  type PinnedLightFallback,
  type RunHiddenLightTaskResult,
} from '../light-model'
import {
  expectsNonLatinScript,
  listedTitle,
  localizeSessionTitle,
  regenerateSessionTitle,
  sanitizeSessionTitleConstraints,
  shouldLocalizeUpstreamTitle,
  titleConversationContext,
  writeSessionTitle,
  writeSessionTitleFromContext,
  writeStepTitle,
} from '../session-titles'
import { renamedByMessage, titleWithoutAhead } from '../session-updates'
import type { StoredThread } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { fallbackTitle } from './titles'
import { modelOf } from './usage-values'

/** What it needs of the session manager. */
export interface SessionTitlesHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly regeneratingTitles: Map<
    string,
    Promise<{ title: string; agent?: string; fallbackFrom?: string }>
  >
  readonly titleMutationSeq: Map<string, number>
  readonly now: () => number
  stopped(): boolean
  recordOf(sessionId: string): SessionRecord
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  title(sessionId: string): string | null | undefined
  touch(sessionId: string): void
  update(live: Live, changes: Partial<SessionView>): void
  flushPatches(live: Live): void
  flushed(live: Live): Promise<void>
  leftOut(live: Live): number
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  isCurrent(record: SessionRecord, head: StoredThread['head']): boolean
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  persist(live: Live): void
  canAutoTitleBotMain(
    record: SessionRecord,
    options?: {
      titleSource?: 'unset' | 'agent' | 'unset-or-agent'
      ignoreSetting?: boolean
    },
  ): boolean
  notifyBotChatTitle(sessionId: string, rawTitle: string, source: 'auto' | 'regenerate'): void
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
  }): Promise<RunHiddenLightTaskResult<T>>
  saveRecord(sessionId: string): void
  syncUpstreamTitle(sessionId: string, title: string, options?: { dedupe?: boolean }): void
}

/** Writing a session's title, by itself and when the user asks again. */
export class SessionTitles {
  constructor(private readonly host: SessionTitlesHost) {}

  /** Asks the lightweight model's hidden session for a title and applies it, unless another came meanwhile. */
  async writeTitle(
    live: Live,
    source: { kind: 'message'; message: UserContent[] } | { kind: 'context'; context: string },
    language: string | null,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const runtime = await this.host.deps.agents.ensureReady(agentId)
      if (this.host.stopped()) return
      // Only an agent (or session) that titles none has Kettu pay for one; keep titleLanguage so
      // an incoming upstream English title can still be localized into the sending client's UI
      // language, and keep titlePrompt when the adapter supports per-session own-title fallback.
      const ownTitlesFor =
        typeof runtime.connection.ownTitlesFor === 'function'
          ? runtime.connection.ownTitlesFor.bind(runtime.connection)
          : null
      const ownTitles = ownTitlesFor
        ? live.record.acpSessionId
          ? ownTitlesFor(live.record.acpSessionId)
          : undefined
        : runtime.init.capabilities.ownTitles
      if (ownTitles !== null) {
        if (!ownTitlesFor) live.titlePrompt = null
        return
      }
      const { value: title } = await this.host.runLightTask({
        preferredAgentId: agentId,
        preferredModel: modelOf(live.thread.session.config),
        preferredProvider: live.record.provider ?? null,
        inspect: (id) => {
          const info = inspectLightAgent(this.host.deps.agents, id)
          if (info !== null && id === agentId) {
            return { ...info, runtimeHiddenSessions: runtime.connection.hiddenSessions }
          }
          return info
        },
        ensureReady: (id) =>
          id === agentId ? Promise.resolve(runtime) : this.host.deps.agents.ensureReady(id),
        run: async (writer, chosen, providerLaunch) => {
          if (this.host.stopped()) return null
          return source.kind === 'message'
            ? this.askTitle(writer, chosen.model, source.message, language, providerLaunch)
            : this.askTitleFromContext(
                writer,
                chosen.model,
                source.context,
                language,
                providerLaunch,
              )
        },
      })
      if (this.host.stopped() || title === null) return
      this.applyWrittenTitle(live, title, startSeq)
    } catch (error) {
      live.titleFailedAt = this.host.now()
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : agentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.host.deps.diagnostics.log(
        'warn',
        `${this.host.deps.agents.name(failedId)}: could not title session ${live.id}: ${logText(cause)}`,
      )
    } finally {
      live.titleWriting = false
    }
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
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record || !record.task) return
    const prevFallback = workflowStepFallbackTitle(record.task)
    const nextTask = { ...record.task }
    if (patch.taskTitle !== undefined) nextTask.taskTitle = patch.taskTitle
    if (patch.round !== undefined) nextTask.round = patch.round
    if (patch.outside) nextTask.outside = true
    if (patch.titleLocked !== undefined) {
      if (patch.titleLocked) nextTask.titleLocked = true
      else delete nextTask.titleLocked
    }
    if (patch.generatedTitle !== undefined) {
      nextTask.generatedTitle = patch.generatedTitle
    }
    record.origin = 'task'
    record.task = nextTask
    const currentTitle = live ? live.thread.session.title : record.title
    const hasStalePromptTitle = isWorkflowStepSystemPromptTitle(currentTitle)
    const hasFallbackOrEmptyTitle =
      currentTitle === null || currentTitle === prevFallback || hasStalePromptTitle
    const canUpdateTitle =
      !nextTask.titleLocked &&
      record.customTitle === undefined &&
      (patch.generatedTitle !== undefined ||
        (patch.taskTitle !== undefined && hasFallbackOrEmptyTitle) ||
        hasStalePromptTitle)
    const nextTitle = nextTask.generatedTitle?.trim() || workflowStepFallbackTitle(nextTask)
    if (canUpdateTitle) {
      record.title = nextTitle
      if (live && live.thread.session.title !== nextTitle) {
        this.host.update(live, { title: nextTitle })
      }
    }
    const stored = this.host.records.get(sessionId)
    if (stored && stored !== record) {
      stored.origin = 'task'
      stored.task = { ...nextTask }
      if (canUpdateTitle) stored.title = nextTitle
    }
    if (this.host.records.has(sessionId)) this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    if (canUpdateTitle && nextTitle && nextTitle !== currentTitle) {
      this.host.syncUpstreamTitle(sessionId, nextTitle)
    }
  }

  /** Uses the same title writer for a requirement and falls back to its source session. */
  async titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    const live = sessionId ? this.host.live.get(sessionId) : undefined
    const source = sessionId ? (live?.record ?? this.host.records.get(sessionId)) : undefined
    const message: UserContent[] = [{ type: 'text', text }]
    const firstLine = fallbackTitle(message)
    function usableTitle(title: string | null): string | null {
      return listedTitle(listedTitle(title, text), firstLine)
    }
    const preferredAgentId =
      source?.agentId ?? preferred?.agentId ?? this.host.deps.settings().defaultAgent
    const preferredModel = source
      ? live
        ? (modelOf(live.thread.session.config) ?? source.model ?? null)
        : (source.model ?? null)
      : (preferred?.model ?? null)
    const preferredProvider = source?.provider ?? null
    if (this.host.deps.settings().sessionTitles && firstLine && (source || preferredAgentId)) {
      try {
        const { value: title } = await this.host.runLightTask({
          preferredAgentId,
          preferredModel,
          preferredProvider,
          run: async (writer, chosen, providerLaunch) =>
            usableTitle(
              await this.askTitle(writer, chosen.model, message, language ?? null, providerLaunch),
            ),
        })
        if (title) return title
      } catch (error) {
        const cause = error instanceof HiddenLightExecutionError ? error.cause : error
        this.host.deps.diagnostics.log('warn', `Could not title a task: ${logText(cause)}`)
      }
    }
    return sessionId ? usableTitle(this.host.title(sessionId) ?? null) : null
  }

  /** Generates a concise dynamic step title suffix (6-14 CJK chars / 2-5 English words) without prefix. */
  async titleStep(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null> {
    if (!this.host.deps.settings().sessionTitles) return null
    const summary = params.summary.trim()
    if (!summary) return null
    const live = params.sessionId ? this.host.live.get(params.sessionId) : undefined
    const source = params.sessionId
      ? (live?.record ?? this.host.records.get(params.sessionId))
      : undefined
    const preferredAgentId = source?.agentId ?? params.agentId
    const preferredModel = source
      ? live
        ? (modelOf(live.thread.session.config) ?? source.model ?? null)
        : (source.model ?? null)
      : (params.model ?? null)
    const preferredProvider = source?.provider ?? null
    try {
      const { value } = await this.host.runLightTask({
        preferredAgentId,
        preferredModel,
        preferredProvider,
        run: async (writer, chosen, providerLaunch) => {
          await mkdir(this.host.deps.reportsDir, { recursive: true })
          return writeStepTitle(writer, {
            dir: this.host.deps.reportsDir,
            model: chosen.model,
            stepName: params.stepName,
            summary,
            language: params.language ?? this.hostTitleLanguage(),
            log: (line) => this.host.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      const rawCleaned = cutText(value?.replace(/^\[[^\]]{1,40}\]\s*/, '').trim() ?? '', 60) || null
      const cleaned = rawCleaned && !isWorkflowStepSystemPromptTitle(rawCleaned) ? rawCleaned : null
      if (cleaned) return cleaned
      this.ensureWorkflowStepFallbackTitle(params.sessionId, params.stepName)
      return null
    } catch (error) {
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.host.deps.diagnostics.log('warn', `Could not title a workflow step: ${logText(cause)}`)
      this.ensureWorkflowStepFallbackTitle(params.sessionId, params.stepName)
      return null
    }
  }

  /**
   * Ensures a workflow step session keeps a human-readable task/workflow + step fallback title
   * when automatic step titling fails or returns invalid output, never leaving raw system prompt
   * text or null on the session record.
   */
  private ensureWorkflowStepFallbackTitle(
    sessionId: string | null | undefined,
    stepName?: string,
  ): void {
    if (!sessionId) return
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'task' ||
      !record.task ||
      record.customTitle !== undefined ||
      record.task.titleLocked
    ) {
      return
    }
    const currentTitle = live ? live.thread.session.title : record.title
    if (currentTitle !== null && !isWorkflowStepSystemPromptTitle(currentTitle)) return
    const fallback =
      record.task.generatedTitle?.trim() ||
      workflowStepFallbackTitle({
        ...record.task,
        stepName: record.task.stepName ?? stepName ?? null,
      })
    if (fallback === currentTitle) return
    record.title = fallback
    const stored = this.host.records.get(sessionId)
    if (stored && stored !== record) stored.title = fallback
    if (live && live.thread.session.title !== fallback) {
      this.host.update(live, { title: fallback })
    }
    if (this.host.records.has(sessionId)) this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    if (fallback) this.host.syncUpstreamTitle(sessionId, fallback)
  }

  private hostTitleLanguage(): string {
    return this.host.deps.settings().locale ?? 'en'
  }

  sessionTitleConstraints(): string {
    return sanitizeSessionTitleConstraints(this.host.deps.settings().sessionTitleConstraints)
  }

  private async askTitle(
    writer: Parameters<typeof writeSessionTitle>[0],
    model: LightTarget['model'],
    message: UserContent[],
    language?: string | null,
    providerLaunch?: SessionProviderLaunchSpec,
  ): Promise<string> {
    await mkdir(this.host.deps.reportsDir, { recursive: true })
    const constraints = this.sessionTitleConstraints()
    return writeSessionTitle(writer, {
      dir: this.host.deps.reportsDir,
      model,
      message,
      language: language ?? this.hostTitleLanguage(),
      ...(constraints ? { constraints } : {}),
      log: (line) => this.host.deps.diagnostics.log('warn', line),
      ...(providerLaunch ? { providerLaunch } : {}),
    })
  }

  private async askTitleFromContext(
    writer: Parameters<typeof writeSessionTitleFromContext>[0],
    model: LightTarget['model'],
    context: string,
    language?: string | null,
    providerLaunch?: SessionProviderLaunchSpec,
  ): Promise<string> {
    await mkdir(this.host.deps.reportsDir, { recursive: true })
    const constraints = this.sessionTitleConstraints()
    return writeSessionTitleFromContext(writer, {
      dir: this.host.deps.reportsDir,
      model,
      context,
      language: language ?? this.hostTitleLanguage(),
      ...(constraints ? { constraints } : {}),
      log: (line) => this.host.deps.diagnostics.log('warn', line),
      ...(providerLaunch ? { providerLaunch } : {}),
    })
  }

  /** A title a hidden session wrote, under the user's and over the cut first line. */
  private applyWrittenTitle(live: Live, title: string, startSeq: number): void {
    const cleaned = titleWithoutAhead(title).trim()
    if (!cleaned) return
    if ((this.host.titleMutationSeq.get(live.id) ?? 0) !== startSeq) return
    const current = this.host.live.get(live.id)
    const record = current?.record ?? this.host.records.get(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== undefined) return
    if (record.origin === 'bot_main' && !this.host.canAutoTitleBotMain(record)) return
    this.commitWrittenTitle(live, current, record, cleaned)
  }

  /**
   * On-demand asynchronous rewrite of a title pushed or listed by an own-titling agent: any title
   * when naming constraints are set, else an English one when the target UI language is
   * non-English. Runs at most once per live session, with constraints once per session also across
   * restarts, and never overrides user or explicit given titles.
   */
  maybeLocalizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    clientLanguage: string | null,
  ): void {
    if (this.host.stopped() || live.replaying) return
    if (live.titleLocalizationAttempted || live.record.titleConstrained) return
    const settings = this.host.deps.settings()
    if (!settings.sessionTitles) return
    const constraints = this.sessionTitleConstraints()
    const uiLanguage = clientLanguage ?? this.hostTitleLanguage()
    const localize =
      (settings.localizeUpstreamTitles ?? DEFAULT_SETTINGS.general.localizeUpstreamTitles) &&
      shouldLocalizeUpstreamTitle(upstreamTitle, uiLanguage)
    if (!localize && constraints === '') return
    const eligible =
      live.record.origin === 'user'
        ? live.record.customTitle === undefined && live.record.titleSource === 'agent'
        : live.record.origin === 'bot_main' &&
          this.host.canAutoTitleBotMain(live.record, { titleSource: 'agent' })
    if (!eligible) return
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles === null) return
    live.titleLocalizationAttempted = true
    if (constraints !== '') {
      // Saved before the model is asked, so a failed try is not repeated after a restart.
      live.record.titleConstrained = true
      live.record.titleOriginKnown = true
      this.host.persist(live)
    }
    const startSeq = this.host.titleMutationSeq.get(live.id) ?? 0
    void this.localizeUpstreamTitle(
      live,
      upstreamTitle,
      localize ? uiLanguage : null,
      constraints,
      startSeq,
    )
  }

  /**
   * Asks the configured lightweight model to rewrite an upstream title, keeping it on failure. A
   * null `language` keeps the title's own, unless the constraints ask for another.
   */
  private async localizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    language: string | null,
    constraints: string,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const { value: localized } = await this.host.runLightTask({
        preferredAgentId: agentId,
        preferredModel: modelOf(live.thread.session.config),
        preferredProvider: live.record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.host.stopped()) return null
          await mkdir(this.host.deps.reportsDir, { recursive: true })
          return localizeSessionTitle(writer, {
            dir: this.host.deps.reportsDir,
            model: chosen.model,
            title: upstreamTitle,
            ...(language !== null ? { language } : {}),
            ...(constraints ? { constraints } : {}),
            log: (line) => this.host.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      if (this.host.stopped() || localized === null) return
      const cleaned = titleWithoutAhead(localized).trim()
      if (!cleaned) return
      // Constraints choose the language, and an unchanged title is one that already follows them.
      if (constraints === '' && language !== null) {
        if (cleaned.toLowerCase() === upstreamTitle.trim().toLowerCase()) return
        if (expectsNonLatinScript(language) && shouldLocalizeUpstreamTitle(cleaned, language))
          return
      }
      this.applyLocalizedTitle(live, cleaned, startSeq)
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not localize title of session ${live.id}: ${error.kind}`,
        )
        return
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : agentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.host.deps.diagnostics.log(
        'warn',
        `${this.host.deps.agents.name(failedId)}: could not localize title of session ${live.id}: ${logText(cause)}`,
      )
    }
  }

  /** Applies a localized display title over an upstream agent title, under user and given titles. */
  private applyLocalizedTitle(live: Live, title: string, startSeq: number): void {
    if ((this.host.titleMutationSeq.get(live.id) ?? 0) !== startSeq) return
    const current = this.host.live.get(live.id)
    const record = current?.record ?? this.host.records.get(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== 'agent') return
    if (
      record.origin === 'bot_main' &&
      !this.host.canAutoTitleBotMain(record, { titleSource: 'agent' })
    ) {
      return
    }
    this.commitWrittenTitle(live, current, record, title)
  }

  /** Keeps the title the user gave in the agent itself, also from a rewrite under way. */
  keepUserTitle(live: Live): void {
    this.bumpTitleMutation(live.id)
    live.record.titleConstrained = true
    live.record.titleOriginKnown = true
  }

  /**
   * Earlier versions took any title an agent had stored for the user's, which left the naming
   * constraints out for good. Asks once, when such a session is opened, whether the user gave it:
   * one the user did not goes through the constraints now.
   */
  async recheckTitleOrigin(live: Live): Promise<void> {
    const { record, connection } = live
    const title = live.thread.session.title
    const unsure = (): boolean =>
      record.titleConstrained === true &&
      record.titleOriginKnown === undefined &&
      record.titleSource === 'agent' &&
      record.customTitle === undefined
    if (!connection?.titleRenamed || title === null || !unsure()) return
    if (this.sessionTitleConstraints() === '') return
    const renamed =
      renamedByMessage(title, live.thread) ||
      (await connection.titleRenamed(record.acpSessionId, title).catch(() => null))
    if (renamed === null || this.host.stopped() || this.host.live.get(live.id) !== live) return
    if (!unsure() || live.thread.session.title !== title) return
    if (renamed) record.titleOriginKnown = true
    else delete record.titleConstrained
    this.host.persist(live)
    if (!renamed) this.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
  }

  bumpTitleMutation(sessionId: string): number {
    const next = (this.host.titleMutationSeq.get(sessionId) ?? 0) + 1
    this.host.titleMutationSeq.set(sessionId, next)
    return next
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
    const existing = this.host.regeneratingTitles.get(sessionId)
    if (existing) return existing
    const run = this.runRegenerateTitle(sessionId, language).finally(() => {
      if (this.host.regeneratingTitles.get(sessionId) === run) {
        this.host.regeneratingTitles.delete(sessionId)
      }
    })
    this.host.regeneratingTitles.set(sessionId, run)
    return run
  }

  private async runRegenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.recordOf(sessionId)
    let entries: ThreadEntry[] = []
    if (live && this.host.leftOut(live) === 0) {
      this.host.flushPatches(live)
      entries = threadEntries(live.thread)
    } else if (this.host.deps.threads && record.acpSessionId) {
      // The first turns of a window are read from the store, with what it holds written first.
      if (live) await this.host.flushed(live)
      if (typeof this.host.deps.threads.titleEntries === 'function') {
        const stored = await this.host.deps.threads.titleEntries(record.id).catch(() => null)
        if (stored && this.host.isCurrent(record, stored.head)) entries = stored.entries
      } else {
        const stored = await this.host.readThread(record)
        if (stored) entries = stored.entries.map((item) => item.entry)
      }
    }
    const fallbackTitle =
      record.customTitle ??
      this.host.effectiveRecordTitle(record, live ? live.thread.session.title : record.title)
    const context = titleConversationContext(entries, {
      title: fallbackTitle,
      description: record.description,
    })
    if (context === '') {
      throw new HostError('conflict', t('session.title.noContent'))
    }
    const sessionModel = live
      ? (modelOf(live.thread.session.config) ?? record.model ?? null)
      : (record.model ?? null)
    const startSeq = this.host.titleMutationSeq.get(sessionId) ?? 0
    let rawTitle: string
    let usedAgentId: AgentId
    let fallback: PinnedLightFallback | null
    try {
      const result = await this.host.runLightTask({
        preferredAgentId: record.agentId,
        preferredModel: sessionModel,
        preferredProvider: record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.host.stopped()) throw new HostError('agent_error', t('session.title.noAgent'))
          await mkdir(this.host.deps.reportsDir, { recursive: true })
          const constraints = this.sessionTitleConstraints()
          return regenerateSessionTitle(writer, {
            dir: this.host.deps.reportsDir,
            model: chosen.model,
            context,
            language: language ?? this.hostTitleLanguage(),
            ...(constraints ? { constraints } : {}),
            log: (line) => this.host.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      rawTitle = result.value
      usedAgentId = result.target.agentId
      fallback = result.fallback
    } catch (error) {
      if (error instanceof HostError) throw error
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, SESSION_TITLE_ERROR_KEYS, (id) =>
            this.host.deps.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.host.deps.agents.name(failedId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.host.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: ${logText(cause)}`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const agent = this.host.deps.agents.name(usedAgentId)
    const cleaned = titleWithoutAhead(rawTitle).trim()
    if (!cleaned) {
      const reason = t('light.noTitle')
      this.host.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: its reply held no title`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const currentLive = this.host.live.get(sessionId)
    const currentRecord = currentLive?.record ?? this.host.records.get(sessionId)
    if (!currentRecord) throw notFound(t('session.notFound'))
    // Preserve an explicit rename that happened after regeneration started instead of overwriting it.
    if ((this.host.titleMutationSeq.get(sessionId) ?? 0) !== startSeq) {
      return { title: this.host.title(sessionId) ?? cleaned }
    }
    this.bumpTitleMutation(sessionId)
    delete currentRecord.customTitle
    currentRecord.titleSource = 'written'
    if (currentLive) {
      currentLive.titlePrompt = null
      currentLive.titleLanguage = null
      currentLive.titleLocalizationAttempted = true
      this.host.update(currentLive, { title: cleaned })
      this.host.persist(currentLive)
      this.host.touch(sessionId)
    } else {
      currentRecord.title = cleaned
      this.host.saveRecord(sessionId)
    }
    this.host.syncUpstreamTitle(sessionId, cleaned)
    return {
      title: cleaned,
      ...(fallback
        ? {
            agent,
            fallbackFrom: formatLightFallbackFrom(fallback, usedAgentId, (id) =>
              this.host.deps.agents.name(id),
            ),
          }
        : {}),
    }
  }

  private commitWrittenTitle(
    live: Live,
    current: Live | undefined,
    record: SessionRecord,
    title: string,
  ): void {
    record.titleSource = 'written'
    if (current) {
      current.titlePrompt = null
      current.titleLanguage = null
      this.host.update(current, { title })
      this.host.persist(current)
      this.host.touch(current.id)
    } else {
      record.title = title
      this.host.saveRecord(live.id)
    }
    if (record.origin === 'bot_main') {
      this.host.notifyBotChatTitle(live.id, title, 'auto')
    }
    this.host.syncUpstreamTitle(live.id, title)
  }
}
