import { decodeProviderModelChoice } from '@shared/agent-providers'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type {
  SideChatAgent,
  SideChatAskResult,
  SideChatImageInput,
  LightAgent,
} from '@shared/agent-host'
import { IMAGE_BYTES, PROMPT_BYTES, SIDE_IMAGE_LIMIT, sentBytes } from '@shared/attachments'
import {
  threadEntries,
  type AgentId,
  type SessionView,
  type SideChatEntry,
  type SideChatImage,
  type SideChatQueuedItem,
  type SideChatRoute,
  type SideChatSaw,
  type SideChatSteer,
  type SideChatView,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { modelImageType } from '../attachments'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import {
  SideQuestionUnsupported,
  type AgentConnection,
  type PromptImageBlock,
  type SessionOptions,
  type SideAnswer,
  type SideAnswerEvents,
  type SideQuestion,
  type SideQuestionOverrides,
  type SideTurnSteerHandle,
} from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { compactedTurns, sideContext } from '../carried-context'
import type { SessionRecord } from '../storage'
import {
  SIDE_STEPS,
  SIDE_TEXT_MS,
  type SideChatQueue,
  SideChatQueueFullError,
  activeConfigModel,
  answerForkWithUsage,
  answerHiddenWithUsage,
  copySaw,
  effortOf,
  fastOf,
  forkPrompt,
  hiddenPrompt,
  ownSaw,
  providerLaunchModel,
  questionText,
  sideHistory,
  sideOverridesDiffer,
  sideRoute,
  sideRouteWith,
} from '../side-chat'
import { SIDE_ENTRIES } from '../threads/side-chat'
import type { StoredBlob } from '../threads/model'
import { recordRows } from '../usage/record'
import type { Live, TurnSender } from './live'
import type { SessionManagerDeps } from './deps'
import { UNUSABLE_STATES } from './constants'
import { workDir } from './worktree-records'
import { busyError } from './notices'
import { modelOf } from './usage-values'
import { notQueued } from './prompt-queue'
import { cutAnswer } from './side-answer'

/** What it needs of the session manager. */
export interface SideQuestionsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly sideRuns: Map<
    string,
    {
      controller: AbortController
      entryId: string
      agentId: AgentId
      model: string | null
      effort: string | null
      fast: boolean | null
      steerHandle: SideTurnSteerHandle | null
      pendingSteers: Set<Promise<unknown>>
    }
  >
  readonly sideQueues: SideChatQueue
  readonly now: () => number
  recordOf(sessionId: string): SessionRecord
  update(live: Live, changes: Partial<SessionView>): void
  scheduleCheckpoint(live: Live): void
  ensureWhole(live: Live): Promise<void>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean
  refreshRelease(from: Live): void
  revive(sessionId: string): Promise<Live>
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
  isTeardownPending(sessionId: string): boolean
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  /** The user wrote to the session: it is active again if it was settled. */
  userWrote(record: SessionRecord): void
  firstAgentOf(record: SessionRecord): AgentId
  storedBlob(sessionId: string, hash: string): Promise<StoredBlob | null>
  abortProactiveCompact(live: Live): Promise<void>
  applyRewind(live: Live, options?: { deferDrain?: boolean }): Promise<void>
  lightAgents(): LightAgent[]
  markUnread(sessionId: string, unread: boolean, byUser?: boolean): void
}

/** Questions asked beside a session: their own runs, queue and answers, which never join its thread. */
export class SideQuestions {
  /** What the last clear of each session's side chat emptied, for its undo. */
  private readonly sideCleared = new Map<string, SideChatEntry[]>()

  constructor(private readonly host: SideQuestionsHost) {}

  // Side questions.

  /** How the agent answers side questions, by what it is known to do. */
  sideRouteOf(agentId: AgentId): SideChatRoute {
    if (!this.host.deps.agents.has(agentId)) return 'none'
    const capabilities = this.host.deps.agents.status(agentId).capabilities
    const route = sideRouteWith(agentId, capabilities)
    if (route === 'hidden' || route === 'fork') {
      const runtime = this.host.deps.agents.runtime(agentId)
      // 已初始化但当前版本不支持无痕清理隐藏会话（如旧版 agy < 1.5.19）时回退为 none。
      if (runtime && !runtime.connection.hiddenSessions) return 'none'
    }
    return route
  }

  /** The session's side chat; null for a subagent, which has none. */
  private sideOf(live: Live): SideChatView | null {
    if (live.record.origin === 'subagent') return null
    const queue = this.host.sideQueues.list(live.id)
    const canSteer = this.host.sideRuns.get(live.id)?.steerHandle != null
    const current = live.thread.session.sideChat
    return {
      route: current?.route ?? this.sideRouteOf(live.record.agentId),
      answerAgent: current?.answerAgent ?? null,
      entries: current?.entries ?? [],
      ...(queue.length > 0 ? { queue } : {}),
      ...(canSteer ? { canSteer: true } : {}),
    }
  }

  private setSide(live: Live, side: SideChatView): void {
    const queue = this.host.sideQueues.list(live.id)
    const canSteer = this.host.sideRuns.get(live.id)?.steerHandle != null
    this.host.update(live, {
      sideChat: {
        route: this.sideRouteOf(live.record.agentId),
        answerAgent: side.answerAgent,
        entries: side.entries,
        ...(queue.length > 0 ? { queue } : {}),
        ...(canSteer ? { canSteer: true } : {}),
      },
    })
  }

  private syncSide(live: Live): void {
    const side = this.sideOf(live)
    if (side) this.setSide(live, side)
  }

  private sideEntry(live: Live, entryId: string): SideChatEntry | null {
    return this.sideOf(live)?.entries.find((entry) => entry.id === entryId) ?? null
  }

  /** Changes one side question; nothing once a clear took it away. */
  private patchSideEntry(live: Live, entryId: string, changes: Partial<SideChatEntry>): void {
    const side = this.sideOf(live)
    if (!side?.entries.some((entry) => entry.id === entryId)) return
    const entries = side.entries.map((entry) =>
      entry.id === entryId ? { ...entry, ...changes } : entry,
    )
    this.setSide(live, { ...side, entries })
  }

  private assertSideSupportsImages(
    agentId: AgentId,
    prompt: { image: boolean } | null | undefined,
    images?: readonly unknown[],
  ): void {
    if (images && images.length > 0 && prompt?.image === false) {
      throw new HostError(
        'invalid_params',
        t('session.side.noImages', { agent: this.host.deps.agents.name(agentId) }),
      )
    }
  }

  private async resolveSideImages(
    live: Live,
    inputs: readonly SideChatImageInput[] | undefined,
    question: string,
    quote: string | null,
  ): Promise<SideChatImage[] | undefined> {
    if (!inputs || inputs.length === 0) return undefined
    if (inputs.length > SIDE_IMAGE_LIMIT) {
      throw invalidParams(`images can hold at most ${SIDE_IMAGE_LIMIT} items`)
    }
    let totalBytes =
      Buffer.byteLength(question, 'utf8') + (quote ? Buffer.byteLength(quote, 'utf8') : 0)
    const out: SideChatImage[] = []
    let addedBlob = false
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i]!
      const name = input.name?.trim() || `Image ${i + 1}`
      if ('data' in input) {
        const decoded = Buffer.from(input.data, 'base64')
        if (decoded.byteLength === 0 || decoded.byteLength > IMAGE_BYTES) {
          throw invalidParams(t('session.side.invalidImage'))
        }
        const detected = modelImageType(decoded)
        if (!detected) throw invalidParams(t('session.side.invalidImage'))
        totalBytes += sentBytes(decoded.byteLength)
        if (totalBytes > PROMPT_BYTES) throw invalidParams(t('session.promptTooLarge'))
        const hash = createHash('sha256').update(decoded).digest('hex')
        if (!live.blobs.has(hash)) {
          live.blobs.set(hash, { hash, mime: detected, data: new Uint8Array(decoded) })
          addedBlob = true
        }
        out.push({
          id: randomUUID(),
          name,
          mimeType: detected,
          size: decoded.byteLength,
          thumb: input.thumb ?? null,
          blob: hash,
        })
      } else {
        const stored = await this.host.storedBlob(live.id, input.blob)
        if (!stored) throw notFound(t('session.side.imageGone'))
        if (stored.data.byteLength === 0 || stored.data.byteLength > IMAGE_BYTES) {
          throw invalidParams(t('session.side.invalidImage'))
        }
        const detected = modelImageType(stored.data)
        if (!detected) throw invalidParams(t('session.side.invalidImage'))
        totalBytes += sentBytes(stored.data.byteLength)
        if (totalBytes > PROMPT_BYTES) throw invalidParams(t('session.promptTooLarge'))
        out.push({
          id: randomUUID(),
          name,
          mimeType: detected,
          size: stored.data.byteLength,
          thumb: input.thumb ?? null,
          blob: stored.hash,
        })
      }
    }
    if (addedBlob) this.host.scheduleCheckpoint(live)
    return out
  }

  private async loadSideImageBlocks(
    live: Live,
    images: readonly SideChatImage[] | undefined,
  ): Promise<PromptImageBlock[] | undefined> {
    if (!images || images.length === 0) return undefined
    const blocks: PromptImageBlock[] = []
    for (const img of images) {
      const stored = await this.host.storedBlob(live.id, img.blob)
      if (!stored) throw notFound(t('session.side.imageGone'))
      blocks.push({
        type: 'image',
        mimeType: stored.mime,
        data: Buffer.from(stored.data).toString('base64'),
      })
    }
    return blocks
  }

  private normalizeSideOverrides(overrides?: SideQuestionOverrides): {
    model?: string
    effort?: string
    fast?: boolean
  } {
    if (!overrides) return {}
    const model =
      typeof overrides.model === 'string' && overrides.model.trim() !== ''
        ? overrides.model
        : undefined
    const effort =
      typeof overrides.effort === 'string' && overrides.effort.trim() !== ''
        ? overrides.effort
        : undefined
    const fast = typeof overrides.fast === 'boolean' ? overrides.fast : undefined
    return {
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(fast !== undefined ? { fast } : {}),
    }
  }

  private enqueueSide(
    live: Live,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    images?: SideChatImage[],
    overrides?: SideQuestionOverrides,
  ): SideChatQueuedItem {
    const normalized = this.normalizeSideOverrides(overrides)
    const item: SideChatQueuedItem = {
      id: randomUUID(),
      question,
      quote,
      ...(images && images.length > 0 ? { images } : {}),
      ...(agentId !== null ? { agentId } : {}),
      ...(normalized.model !== undefined ? { model: normalized.model } : {}),
      ...(normalized.effort !== undefined ? { effort: normalized.effort } : {}),
      ...(normalized.fast !== undefined ? { fast: normalized.fast } : {}),
      queuedAt: this.host.now(),
    }
    try {
      this.host.sideQueues.enqueue(live.id, item)
    } catch (error) {
      if (error instanceof SideChatQueueFullError) {
        throw new HostError('busy', t('session.side.queueFull', { max: error.max }))
      }
      throw error
    }
    this.syncSide(live)
    return item
  }

  /**
   * Attempts to inject guidance directly into the active side-chat turn via its live steer handle.
   * Returns true only when injected; any error or ended turn returns false so the caller can
   * safely fall back to queuing.
   */
  private async trySteerActiveSide(
    live: Live,
    run: {
      controller: AbortController
      entryId: string
      agentId: AgentId
      model: string | null
      effort: string | null
      fast: boolean | null
      steerHandle: SideTurnSteerHandle | null
      pendingSteers: Set<Promise<unknown>>
    },
    question: string,
    quote: string | null,
    images?: SideChatImage[],
    onSteered?: () => void,
  ): Promise<boolean> {
    const handle = run.steerHandle
    if (!handle) return false
    const task = (async (): Promise<boolean> => {
      try {
        const imageBlocks = await this.loadSideImageBlocks(live, images)
        const outcome = await handle.steer(questionText(question, quote), imageBlocks)
        if (outcome !== 'injected') return false
        onSteered?.()
        const current = this.sideEntry(live, run.entryId)
        if (current) {
          const steer: SideChatSteer = {
            id: randomUUID(),
            question,
            quote,
            ...(images && images.length > 0 ? { images } : {}),
            at: this.host.now(),
          }
          this.patchSideEntry(live, run.entryId, {
            steers: [...(current.steers ?? []), steer],
          })
        } else {
          this.syncSide(live)
        }
        return true
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Steering the side question of ${live.id} failed, falling back to queue: ${logText(error)}`,
        )
        return false
      }
    })()
    run.pendingSteers.add(task)
    try {
      return await task
    } finally {
      run.pendingSteers.delete(task)
    }
  }

  /**
   * Asks a side question and answers it beside the session: the request returns once it is
   * asked, queued, or steered, and the answer arrives in `sideChat` patches. While an answer is
   * already running, `mode: 'steer'` tries live steering into the active turn (Codex) and falls
   * back to queuing when unavailable or failing; otherwise it queues in FIFO order.
   */
  async sideAsk(
    sessionId: string,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    mode: 'queue' | 'steer' = 'queue',
    images?: readonly SideChatImageInput[],
    overrides?: SideQuestionOverrides,
  ): Promise<SideChatAskResult> {
    const result = await this.askSide(sessionId, question, quote, agentId, mode, images, overrides)
    // Only a question that was asked, queued or steered is the user writing to the session.
    this.host.userWrote(this.host.recordOf(sessionId))
    return result
  }

  private async askSide(
    sessionId: string,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    mode: 'queue' | 'steer',
    images?: readonly SideChatImageInput[],
    overrides?: SideQuestionOverrides,
  ): Promise<SideChatAskResult> {
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') throw new HostError('restricted', t('session.side.subagent'))
    if (record.archivedAt !== undefined) {
      throw new HostError('restricted', t('session.side.archived'))
    }
    const own = this.sideRouteOf(record.agentId)
    const borrowed = agentId !== null && agentId !== record.agentId
    if (borrowed && !this.sideAgents(sessionId).some((agent) => agent.agentId === agentId)) {
      throw new HostError(
        'agent_unavailable',
        t('session.side.cannotAnswer', { agent: this.host.deps.agents.name(agentId) }),
      )
    }
    const live = await this.host.revive(sessionId)
    const side = this.sideOf(live)!
    const answerAgent = own === 'none' ? (borrowed ? agentId : side.answerAgent) : side.answerAgent
    const answering = borrowed ? agentId : own === 'none' ? answerAgent : record.agentId
    if (answering === null) {
      throw new HostError(
        'agent_unavailable',
        t('session.side.pickAgent', { agent: this.host.deps.agents.name(record.agentId) }),
      )
    }
    this.host.deps.agents.assertEnabled(answering)
    this.assertSideSupportsImages(
      answering,
      this.host.deps.agents.status(answering).capabilities.prompt,
      images,
    )
    const resolvedImages = await this.resolveSideImages(live, images, question, quote)
    const normalized = this.normalizeSideOverrides(overrides)

    const active = this.host.sideRuns.get(sessionId)
    if (active) {
      const sameTarget =
        answering === active.agentId &&
        (normalized.model ?? null) === active.model &&
        (normalized.effort ?? null) === active.effort &&
        (normalized.fast ?? null) === active.fast
      if (mode === 'steer' && active.steerHandle !== null && sameTarget) {
        const steered = await this.trySteerActiveSide(live, active, question, quote, resolvedImages)
        if (steered) return { outcome: 'steered' }
        if (
          live.closing ||
          live.removing ||
          this.host.records.get(sessionId)?.archivedAt !== undefined
        ) {
          return { outcome: 'queued' }
        }
        if (this.host.sideRuns.has(sessionId)) {
          const queued = this.enqueueSide(
            live,
            question,
            quote,
            agentId,
            resolvedImages,
            normalized,
          )
          return { outcome: 'queued', itemId: queued.id }
        }
        if (this.host.sideQueues.has(sessionId)) {
          const queued = this.enqueueSide(
            live,
            question,
            quote,
            agentId,
            resolvedImages,
            normalized,
          )
          void this.drainSideQueue(live)
          return { outcome: 'queued', itemId: queued.id }
        }
        return this.startSideQuestion(live, question, quote, agentId, resolvedImages, normalized)
      }
      const queued = this.enqueueSide(live, question, quote, agentId, resolvedImages, normalized)
      return { outcome: 'queued', itemId: queued.id }
    }

    return this.startSideQuestion(live, question, quote, agentId, resolvedImages, normalized)
  }

  private async startSideQuestion(
    live: Live,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
    images?: SideChatImage[],
    overrides?: SideQuestionOverrides,
  ): Promise<SideChatAskResult> {
    const sessionId = live.id
    const normalized = this.normalizeSideOverrides(overrides)
    // The side question sees the conversation as the thread shows it, cut where an edit went.
    if (live.record.rewound) {
      if (
        this.host.hasActiveTransition(live, { ignoreRewinding: true }) ||
        this.host.isTeardownPending(sessionId)
      ) {
        throw busyError(live.thread.session.status)
      }
      await this.host.applyRewind(live).catch((error: unknown) => {
        throw agentError(error)
      })
    }
    // Another request may have started one while rewind was applied.
    if (this.host.sideRuns.has(sessionId)) {
      const queued = this.enqueueSide(live, question, quote, agentId, images, normalized)
      return { outcome: 'queued', itemId: queued.id }
    }
    const own = this.sideRouteOf(live.record.agentId)
    const borrowed = agentId !== null && agentId !== live.record.agentId
    const side = this.sideOf(live)!
    const answerAgent = own === 'none' ? (borrowed ? agentId : side.answerAgent) : side.answerAgent
    const answering = borrowed ? agentId : own === 'none' ? answerAgent : live.record.agentId
    if (answering === null) {
      throw new HostError(
        'agent_unavailable',
        t('session.side.pickAgent', { agent: this.host.deps.agents.name(live.record.agentId) }),
      )
    }
    this.host.deps.agents.assertEnabled(answering)
    this.assertSideSupportsImages(
      answering,
      this.host.deps.agents.status(answering).capabilities.prompt,
      images,
    )
    const route = answering === live.record.agentId && own !== 'none' ? own : 'hidden'
    const entry: SideChatEntry = {
      id: randomUUID(),
      question,
      quote,
      ...(images && images.length > 0 ? { images } : {}),
      agentId: answering,
      ...(normalized.model !== undefined ? { model: normalized.model } : {}),
      ...(normalized.effort !== undefined ? { effort: normalized.effort } : {}),
      ...(normalized.fast !== undefined ? { fast: normalized.fast } : {}),
      route,
      status: 'answering',
      answer: '',
      steps: [],
      saw:
        route === 'hidden' ? null : ownSaw(route, null, compactedTurns(threadEntries(live.thread))),
      error: null,
      askedAt: this.host.now(),
      answeredAt: null,
    }
    this.sideCleared.delete(sessionId)
    const run = {
      controller: new AbortController(),
      entryId: entry.id,
      agentId: answering,
      model: normalized.model ?? null,
      effort: normalized.effort ?? null,
      fast: normalized.fast ?? null,
      steerHandle: null as SideTurnSteerHandle | null,
      pendingSteers: new Set<Promise<unknown>>(),
    }
    this.host.sideRuns.set(sessionId, run)
    const entries = [...side.entries, entry].slice(-SIDE_ENTRIES)
    this.setSide(live, { ...side, answerAgent, entries })
    void this.answerSide(live, entry, run).finally(async () => {
      if (run.pendingSteers.size > 0) {
        await Promise.allSettled([...run.pendingSteers])
      }
      run.steerHandle = null
      if (this.host.sideRuns.get(sessionId) !== run) return
      this.host.sideRuns.delete(sessionId)
      this.syncSide(live)
      const shouldDrain =
        !run.controller.signal.aborted &&
        !live.closing &&
        !live.removing &&
        this.host.records.get(sessionId)?.archivedAt === undefined
      if (shouldDrain) {
        await this.drainSideQueue(live)
      }
      this.host.refreshRelease(live)
    })
    return { outcome: 'started' }
  }

  private async drainSideQueue(live: Live): Promise<void> {
    const sessionId = live.id
    if (
      this.host.sideRuns.has(sessionId) ||
      live.closing ||
      live.removing ||
      this.host.records.get(sessionId)?.archivedAt !== undefined
    ) {
      return
    }
    const { next } = this.host.sideQueues.shift(sessionId)
    if (!next) return
    this.syncSide(live)
    try {
      await this.startSideQuestion(
        live,
        next.question,
        next.quote,
        next.agentId ?? null,
        next.images,
        {
          ...(next.model !== undefined ? { model: next.model } : {}),
          ...(next.effort !== undefined ? { effort: next.effort } : {}),
          ...(next.fast !== undefined ? { fast: next.fast } : {}),
        },
      )
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not start queued side question of ${sessionId}: ${logText(error)}`,
      )
      this.host.sideQueues.clear(sessionId)
      this.syncSide(live)
    }
  }

  private async answerSide(
    live: Live,
    entry: SideChatEntry,
    run: {
      controller: AbortController
      entryId: string
      agentId: AgentId
      model: string | null
      effort: string | null
      fast: boolean | null
      steerHandle: SideTurnSteerHandle | null
      pendingSteers: Set<Promise<unknown>>
    },
  ): Promise<void> {
    const signal = run.controller.signal
    const earlier = (this.sideOf(live)?.entries ?? []).filter((item) => item.id !== entry.id)
    let shown = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    const showText = (): void => {
      timer = null
      this.patchSideEntry(live, entry.id, { answer: cutAnswer(shown) })
    }
    const events: SideAnswerEvents = {
      text: (answer) => {
        shown = answer
        timer ??= setTimeout(showText, SIDE_TEXT_MS)
      },
      step: (step) => {
        const steps = this.sideEntry(live, entry.id)?.steps
        if (steps && steps.length < SIDE_STEPS) {
          this.patchSideEntry(live, entry.id, { steps: [...steps, step] })
        }
      },
      steerHandle: (handle) => {
        if (this.host.sideRuns.get(live.id) !== run) return
        run.steerHandle = signal.aborted ? null : handle
        this.syncSide(live)
      },
    }
    const ended = (changes: Partial<SideChatEntry>): void => {
      if (timer) clearTimeout(timer)
      this.patchSideEntry(live, entry.id, { ...changes, answeredAt: this.host.now() })
      // An answer that ends out of sight leaves the session unread; a stopped or cleared one
      // has nothing to show.
      if (
        changes.status !== 'stopped' &&
        this.sideEntry(live, entry.id) &&
        !this.host.inFrontForUnread(live.id, live.sender)
      ) {
        this.host.markUnread(live.id, true)
      }
    }
    try {
      const imageBlocks = await this.loadSideImageBlocks(live, entry.images)
      const ask: Pick<
        SideQuestion,
        'question' | 'history' | 'images' | 'model' | 'effort' | 'fast'
      > = {
        question: questionText(entry.question, entry.quote),
        history: sideHistory(earlier),
        ...(imageBlocks ? { images: imageBlocks } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.effort ? { effort: entry.effort } : {}),
        ...(typeof entry.fast === 'boolean' ? { fast: entry.fast } : {}),
      }
      const result = await this.sideAnswer(live, entry, ask, events, signal)
      if (signal.aborted) {
        ended({ status: 'stopped', answer: cutAnswer(shown) })
      } else if (result.synthetic || result.text.trim() === '') {
        const agent = this.host.deps.agents.name(entry.agentId)
        ended({ status: 'failed', answer: '', error: t('session.side.noAnswer', { agent }) })
      } else {
        const answeredModel = this.resolvedSideModel(result)
        ended({
          status: 'answered',
          answer: cutAnswer(result.text),
          error: null,
          ...(answeredModel !== null ? { answeredModel } : {}),
        })
        this.recordSideUsage(live, entry, result)
      }
    } catch (error) {
      if (signal.aborted) {
        ended({ status: 'stopped', answer: cutAnswer(shown) })
        return
      }
      ended({ status: 'failed', error: agentError(error).message })
      this.host.deps.diagnostics.log(
        'warn',
        `The side question of ${live.id} failed: ${logText(error)}`,
      )
    }
  }

  /**
   * Answers the agent's own way where it has one, then in a fork of the session, else in a hidden
   * session given a text copy; the first that cannot says why the question moved on.
   */
  private async sideAnswer(
    live: Live,
    entry: SideChatEntry,
    ask: Pick<SideQuestion, 'question' | 'history' | 'images' | 'model' | 'effort' | 'fast'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
  ): Promise<SideAnswer> {
    let fellBackFrom: SideChatSaw['fellBackFrom'] = null
    for (const way of await this.sideWays(live, entry, ask)) {
      try {
        if (way !== entry.route) {
          this.patchSideEntry(live, entry.id, {
            route: way,
            saw: ownSaw(way, fellBackFrom, compactedTurns(threadEntries(live.thread))),
          })
        }
        return way === 'fork'
          ? await this.sideFork(live, ask, events, signal)
          : await this.sideOwn(live, way, ask, events, signal)
      } catch (error) {
        if (!(error instanceof SideQuestionUnsupported)) throw error
        this.host.deps.diagnostics.log(
          'info',
          `The side question of ${live.id} cannot go ${way}: ${error.message}`,
        )
        fellBackFrom ??= way
      }
    }
    this.patchSideEntry(live, entry.id, { route: 'hidden', saw: null })
    return this.sideHidden(live, entry, ask, events, signal, fellBackFrom)
  }

  /** The agent's own ways to answer, best first; none for an agent given a text copy. */
  private async sideWays(
    live: Live,
    entry: SideChatEntry,
    overrides?: SideQuestionOverrides,
  ): Promise<('claude' | 'codex' | 'fork')[]> {
    if (entry.route === 'claude') {
      const officialDisabledWithoutSessionProvider =
        !live.record.provider &&
        this.host.deps.agentProviders?.isOfficialDisabled(live.record.agentId) === true
      return officialDisabledWithoutSessionProvider ||
        sideOverridesDiffer(live.thread.session.config, overrides, live.record.provider)
        ? ['fork']
        : ['claude', 'fork']
    }
    if (entry.route === 'codex') return ['codex']
    if (entry.route === 'fork') return ['fork']
    // An agent not known yet to fork may turn out to when it runs.
    if (entry.agentId !== live.record.agentId || sideRoute(entry.agentId) !== 'hidden') return []
    const runtime = await this.host.deps.agents.ensureReady(entry.agentId)
    return runtime.init.capabilities.forkSession ? ['fork'] : []
  }

  private async sideOwn(
    live: Live,
    route: 'claude' | 'codex',
    ask: Pick<
      SideQuestion,
      'question' | 'history' | 'images' | 'model' | 'effort' | 'fast' | 'lightweight'
    >,
    events: SideAnswerEvents,
    signal: AbortSignal,
    options?: { attach?: boolean; runtime?: AgentRuntime },
  ): Promise<SideAnswer> {
    let runtime: AgentRuntime
    if (options?.attach === false) {
      const active = options.runtime ?? this.host.deps.agents.runtime(live.record.agentId)
      if (!active || active.connection.isClosed) throw new SideQuestionUnsupported()
      runtime = active
    } else {
      // A closed session attaches first, as a message would make it.
      try {
        await this.host.attachClosed(live)
      } catch (error) {
        throw agentError(error)
      }
      runtime = await this.host.deps.agents.ensureReady(live.record.agentId)
    }
    this.assertSideSupportsImages(live.record.agentId, runtime.init.capabilities.prompt, ask.images)
    const { connection } = runtime
    if (!connection.sideQuestion) throw new SideQuestionUnsupported()
    const decoded = ask.model ? decodeProviderModelChoice(ask.model) : null
    // A fork of Codex's thread keeps the session's tools so that its prompt starts as the
    // session's and reads its cache.
    const attach =
      route === 'codex'
        ? await this.host.attachOptions(live.id, live.record, runtime, { aside: true })
        : undefined
    let resolvedModel = decoded ? decoded.modelId : ask.model
    try {
      if (route === 'codex' && attach && this.host.deps.agentProviders) {
        const officialDisabled = this.host.deps.agentProviders.isOfficialDisabled(
          live.record.agentId,
        )
        if (decoded) {
          attach.providerLaunch?.bridgeLease?.release()
          const prepared = await this.host.deps.agentProviders.prepareSessionLaunch({
            agentId: live.record.agentId,
            providerId: decoded.providerId,
            model: decoded.modelId,
          })
          attach.providerLaunch = prepared.launch
          resolvedModel = prepared.model || decoded.modelId
        } else if (ask.model !== undefined && !officialDisabled) {
          attach.providerLaunch?.bridgeLease?.release()
          delete attach.providerLaunch
        } else if (!attach.providerLaunch && officialDisabled) {
          const status = this.host.deps.agents.status?.(live.record.agentId)
          const missingOfficialSignIn =
            status?.signIn === 'required' || status?.account?.kind === 'none'
          const providerLaunch = await this.host.deps.agentProviders.prepareLightTaskLaunch({
            agentId: live.record.agentId,
            model: { pinned: Boolean(ask.model), model: ask.model ?? null, small: false },
            preferredProvider: live.record.provider ?? null,
            missingOfficialSignIn,
          })
          if (providerLaunch) {
            attach.providerLaunch = providerLaunch
            if (!ask.model) resolvedModel = undefined
          }
        }
      }
      const fallbackModel =
        resolvedModel ??
        providerLaunchModel(attach?.providerLaunch) ??
        (live.record.provider?.model?.trim() || null) ??
        activeConfigModel(live.thread.session.config)
      const nextAsk = {
        ...ask,
        ...(resolvedModel !== undefined ? { model: resolvedModel } : { model: undefined }),
        ...(attach ? { options: attach } : {}),
      }
      const answer = await connection.sideQuestion(
        live.record.acpSessionId,
        nextAsk,
        events,
        signal,
      )
      if (!answer.model && !answer.models?.length && fallbackModel) {
        return { ...answer, model: fallbackModel }
      }
      return answer
    } finally {
      // Release only the ephemeral side-question lease; never disturb the main session's token.
      attach?.providerLaunch?.bridgeLease?.release()
    }
  }

  /** Answers in a fork of the session that the agent makes and Kettu removes after. */
  async sideFork(
    live: Live,
    ask: Pick<SideQuestion, 'question' | 'history' | 'images' | 'model' | 'effort' | 'fast'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
    options?: {
      attach?: boolean
      runtime?: AgentRuntime
      timeoutMs?: number
      logLevel?: 'info' | 'warn'
      hidden?: 'side' | 'suggest'
      minimizeEffort?: boolean
    },
  ): Promise<SideAnswer> {
    let runtime: AgentRuntime
    if (options?.attach === false) {
      const active = options.runtime ?? this.host.deps.agents.runtime(live.record.agentId)
      if (!active || active.connection.isClosed) throw new SideQuestionUnsupported()
      runtime = active
    } else {
      // Not every agent forks a session it does not have open, so a closed one attaches first.
      try {
        await this.host.attachClosed(live)
      } catch (error) {
        throw agentError(error)
      }
      runtime = await this.host.deps.agents.ensureReady(live.record.agentId)
    }
    this.assertSideSupportsImages(live.record.agentId, runtime.init.capabilities.prompt, ask.images)
    if (!runtime.init.capabilities.forkSession) throw new SideQuestionUnsupported()
    const { connection } = runtime
    const decoded = ask.model ? decodeProviderModelChoice(ask.model) : null
    const officialDisabled =
      this.host.deps.agentProviders?.isOfficialDisabled(live.record.agentId) === true
    let providerLaunch: SessionProviderLaunchSpec | undefined
    let forkModel: string | null = ask.model ?? modelOf(live.thread.session.config)
    if (this.host.deps.agentProviders) {
      if (decoded) {
        const prepared = await this.host.deps.agentProviders.prepareSessionLaunch({
          agentId: live.record.agentId,
          providerId: decoded.providerId,
          model: decoded.modelId,
        })
        providerLaunch = prepared.launch
        forkModel = prepared.model || decoded.modelId
      } else if (ask.model === undefined && live.record.provider) {
        const prepared = await this.host.deps.agentProviders.prepareSessionLaunch({
          agentId: live.record.agentId,
          providerId: live.record.provider.providerId,
          model: live.record.provider.model,
        })
        providerLaunch = prepared.launch
        forkModel = prepared.model || live.record.provider.model || forkModel
      } else if (officialDisabled) {
        const status = this.host.deps.agents.status?.(live.record.agentId)
        const missingOfficialSignIn =
          status?.signIn === 'required' || status?.account?.kind === 'none'
        providerLaunch = await this.host.deps.agentProviders.prepareLightTaskLaunch({
          agentId: live.record.agentId,
          model: { pinned: Boolean(ask.model), model: ask.model ?? null, small: false },
          preferredProvider: live.record.provider ?? null,
          missingOfficialSignIn,
        })
        // Let the prepared provider launch spec select the provider's model rather than overriding
        // it with an official model id from the main session config.
        forkModel = null
      }
    }
    if (live.proactiveCompact) {
      await this.host.abortProactiveCompact(live)
    }
    try {
      const result = await answerForkWithUsage(runtime, {
        // The session's folder: an agent forks a session only where it was made.
        open: (openSignal) =>
          connection.forkSession(live.record.acpSessionId, workDir(live.record), {
            hidden: options?.hidden ?? 'side',
            ...(live.record.branchLeafId !== undefined
              ? { branchLeafId: live.record.branchLeafId }
              : {}),
            ...(providerLaunch ? { providerLaunch } : {}),
            ...(openSignal ? { signal: openSignal } : {}),
          }),
        model: forkModel,
        effort: options?.minimizeEffort
          ? null
          : (ask.effort ?? effortOf(live.thread.session.config)),
        fast: options?.minimizeEffort ? null : (ask.fast ?? fastOf(live.thread.session.config)),
        ...(options?.minimizeEffort ? { minimizeEffort: true } : {}),
        prompt: forkPrompt(ask),
        ...(ask.images ? { images: ask.images } : {}),
        signal,
        text: events.text,
        log: (message) => this.host.deps.diagnostics.log(options?.logLevel ?? 'warn', message),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
      return {
        sessionId: result.sessionId,
        text: result.text,
        synthetic: false,
        tokens: result.tokens,
        model: result.model ?? providerLaunchModel(providerLaunch),
        models: result.models,
        durationMs: result.durationMs,
        coldStartMs: result.coldStartMs,
        forkOpenMs: result.forkOpenMs,
        collectDurationMs: result.collectDurationMs,
      }
    } finally {
      providerLaunch?.bridgeLease?.release()
    }
  }

  private async sideHidden(
    live: Live,
    entry: SideChatEntry,
    ask: Pick<SideQuestion, 'question' | 'history' | 'images' | 'model' | 'effort' | 'fast'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
    fellBackFrom: SideChatSaw['fellBackFrom'],
  ): Promise<SideAnswer> {
    const decoded = ask.model ? decodeProviderModelChoice(ask.model) : null
    // The session's own window only counts when its own agent answers.
    const own = entry.agentId === live.record.agentId
    const preferredProvider = decoded
      ? { providerId: decoded.providerId, model: decoded.modelId }
      : own && !ask.model
        ? (live.record.provider ?? null)
        : null
    if (preferredProvider) {
      await this.host.deps.agentProviders?.ensureOpenCodeProviderCached?.(
        entry.agentId,
        preferredProvider,
      )
    }
    const runtime = await this.host.deps.agents.ensureReady(entry.agentId)
    this.assertSideSupportsImages(entry.agentId, runtime.init.capabilities.prompt, ask.images)
    await this.host.ensureWhole(live)
    const carried = sideContext(threadEntries(live.thread), {
      firstAgent: this.host.firstAgentOf(live.record),
      agentName: (agentId) => this.host.deps.agents.name(agentId),
      ...(own && live.thread.session.usage?.size ? { window: live.thread.session.usage.size } : {}),
    })
    this.patchSideEntry(live, entry.id, {
      saw: copySaw(carried, fellBackFrom, compactedTurns(threadEntries(live.thread))),
    })
    // Kettu's own folder, never the project's: an agent without permissions could change it.
    await mkdir(this.host.deps.reportsDir, { recursive: true })
    const runHidden = (
      providerLaunch?: SessionProviderLaunchSpec,
    ): Promise<{ text: string; model: string | null }> => {
      const model = decoded
        ? decoded.modelId
        : providerLaunch
          ? own && !ask.model && live.record.provider
            ? live.record.provider.model || null
            : null
          : (ask.model ?? (own ? modelOf(live.thread.session.config) : null))
      return answerHiddenWithUsage(runtime, {
        dir: this.host.deps.reportsDir,
        prompt: hiddenPrompt(carried?.text ?? null, ask),
        ...(ask.images ? { images: ask.images } : {}),
        model,
        effort: ask.effort ?? (own ? effortOf(live.thread.session.config) : null),
        fast: ask.fast ?? (own ? fastOf(live.thread.session.config) : null),
        ...(providerLaunch ? { providerLaunch } : {}),
        signal,
        text: events.text,
        log: (message) => this.host.deps.diagnostics.log('warn', message),
      })
    }
    const agentProviders = this.host.deps.agentProviders
    const status = this.host.deps.agents.status?.(entry.agentId)
    const missingOfficialSignIn = status?.signIn === 'required' || status?.account?.kind === 'none'
    const officialDisabled = agentProviders?.isOfficialDisabled(entry.agentId) === true
    const explicitOfficialChoice =
      Boolean(ask.model) && !decoded && !officialDisabled && !missingOfficialSignIn
    const answer =
      agentProviders && !explicitOfficialChoice
        ? await agentProviders.runLightTaskWithProvider(
            {
              agentId: entry.agentId,
              model: {
                pinned: Boolean(ask.model),
                model: ask.model ?? (own ? modelOf(live.thread.session.config) : null),
                small: false,
              },
              preferredProvider,
              missingOfficialSignIn,
            },
            (providerLaunch) => runHidden(providerLaunch),
          )
        : await runHidden()
    return { text: answer.text, synthetic: false, model: answer.model }
  }

  private resolvedSideModel(result: SideAnswer): string | null {
    const raw = result.model ?? result.models?.[0]?.model ?? null
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return trimmed !== '' ? trimmed : null
  }

  private recordSideUsage(live: Live, entry: SideChatEntry, result: SideAnswer): void {
    if (!result.tokens || !this.host.deps.usage) return
    const model = result.model ?? result.models?.[0]?.model ?? null
    const models =
      result.models && result.models.length > 0
        ? result.models
        : model
          ? [{ model, tokens: result.tokens }]
          : []
    this.host.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: result.sessionId ?? live.record.acpSessionId,
        agentId: entry.agentId,
        project: live.record.projectPath,
        turnEntryId: `side-${entry.id}`,
        at: this.host.now(),
        tokens: result.tokens,
        models,
        model,
      }),
    )
  }

  /** Removes one pending question from the session's side-chat queue. */
  async sideUnqueue(sessionId: string, itemId: string): Promise<{ removed: boolean }> {
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') throw new HostError('restricted', t('session.side.subagent'))
    const { removed } = this.host.sideQueues.remove(sessionId, itemId)
    if (!removed) return { removed: false }
    const live = this.host.live.get(sessionId)
    if (live) {
      this.syncSide(live)
      this.host.refreshRelease(live)
    }
    return { removed: true }
  }

  /**
   * Steers a queued side question directly into the running Codex side-chat turn.
   * When live steering is unavailable or fails, the item stays at the front of the queue.
   */
  async sideSteer(sessionId: string, itemId: string): Promise<{ outcome: 'steered' | 'queued' }> {
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') throw new HostError('restricted', t('session.side.subagent'))
    if (record.archivedAt !== undefined) {
      throw new HostError('restricted', t('session.side.archived'))
    }
    const item = this.host.sideQueues.find(sessionId, itemId)
    if (!item) throw notQueued()
    const live = await this.host.revive(sessionId)
    const run = this.host.sideRuns.get(sessionId)
    const itemAgent =
      item.agentId ??
      (this.sideRouteOf(record.agentId) === 'none'
        ? this.sideOf(live)?.answerAgent
        : record.agentId)
    const sameTarget =
      run !== undefined &&
      itemAgent === run.agentId &&
      (item.model ?? null) === run.model &&
      (item.effort ?? null) === run.effort &&
      (item.fast ?? null) === run.fast
    if (!run || !run.steerHandle || !sameTarget) {
      this.host.sideQueues.moveToFront(sessionId, itemId)
      this.syncSide(live)
      if (!this.host.sideRuns.has(sessionId) && !live.closing && !live.removing) {
        await this.drainSideQueue(live)
      }
      return { outcome: 'queued' }
    }
    const steered = await this.trySteerActiveSide(
      live,
      run,
      item.question,
      item.quote,
      item.images,
      () => {
        this.host.sideQueues.remove(sessionId, itemId)
      },
    )
    if (steered) return { outcome: 'steered' }
    this.host.sideQueues.moveToFront(sessionId, itemId)
    this.syncSide(live)
    if (
      !this.host.sideRuns.has(sessionId) &&
      !run.controller.signal.aborted &&
      !live.closing &&
      !live.removing
    ) {
      await this.drainSideQueue(live)
    }
    return { outcome: 'queued' }
  }

  /** Stops the side question being answered and clears any queued side questions. */
  sideStop(sessionId: string): void {
    this.host.recordOf(sessionId)
    const hadQueue = this.host.sideQueues.has(sessionId)
    this.host.sideQueues.clear(sessionId)
    const run = this.host.sideRuns.get(sessionId)
    if (run) {
      run.steerHandle = null
      run.controller.abort()
    }
    if (hadQueue || run) {
      const live = this.host.live.get(sessionId)
      if (live) {
        this.syncSide(live)
        this.host.refreshRelease(live)
      }
    }
  }

  /** Empties the side chat, or with `undo` puts back what the last clear emptied. */
  async sideClear(sessionId: string, undo: boolean): Promise<void> {
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') return
    if (!undo) {
      this.host.sideQueues.clear(sessionId)
      const run = this.host.sideRuns.get(sessionId)
      if (run) {
        run.steerHandle = null
        run.controller.abort()
      }
    }
    const live = await this.host.revive(sessionId)
    const side = this.sideOf(live)!
    if (undo) {
      const cleared = this.sideCleared.get(sessionId)
      if (!cleared) return
      this.sideCleared.delete(sessionId)
      this.setSide(live, { ...side, entries: [...cleared, ...side.entries].slice(-SIDE_ENTRIES) })
      return
    }
    if (side.entries.length === 0) {
      this.syncSide(live)
      return
    }
    this.sideCleared.set(
      sessionId,
      side.entries.map((entry) =>
        entry.status === 'answering' ? { ...entry, status: 'stopped' } : entry,
      ),
    )
    this.setSide(live, { ...side, entries: [] })
  }

  /** The agents of this host that can answer side questions for the session's agent. */
  sideAgents(sessionId: string): SideChatAgent[] {
    const record = this.host.recordOf(sessionId)
    return this.host.lightAgents().filter((agent) => agent.agentId !== record.agentId)
  }

  /** An agent the user has and can start: added, installed and shown, not a catalog entry. */
  sideUsable(agentId: AgentId): boolean {
    const status = this.host.deps.agents.status(agentId)
    if (
      this.host.deps.agentProviders?.isOfficialDisabled(agentId) &&
      !this.host.deps.agentProviders.hasUsableBoundProviderSync(agentId)
    ) {
      return false
    }
    return (
      status.registered !== false &&
      !status.uninstalled &&
      !status.hidden &&
      !UNUSABLE_STATES.has(status.state)
    )
  }

  /** Stops what the sessions' side questions run and drops queued/cleared state for them. */
  endSide(ids: readonly string[], forget: boolean): void {
    for (const id of ids) {
      const hadQueue = this.host.sideQueues.has(id)
      this.host.sideQueues.clear(id)
      const run = this.host.sideRuns.get(id)
      if (run) {
        run.steerHandle = null
        run.controller.abort()
      }
      if (forget) this.sideCleared.delete(id)
      if (hadQueue || run) {
        const live = this.host.live.get(id)
        if (live && !live.removing) this.syncSide(live)
      }
    }
  }
}
