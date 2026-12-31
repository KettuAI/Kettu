import { sameAgentInboxSender, type AgentInboxSender } from '@shared/agent-inbox'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import {
  buildDecisionFallbackMarkdown,
  DECISION_FORMAT,
  DECISION_LIMITS,
  DECISION_WAIT_MS,
  decisionOptionHeading,
  formatDecisionResumePrompt,
  formatDecisionUndoPrompt,
  type DecisionAnswer,
  type DecisionAnswerKind,
  type DecisionSnapshot,
} from '@shared/decision'
import type {
  DecisionCreateRequest,
  DecisionCreateResult,
  DecisionUpdateRequest,
  DecisionUpdateResult,
  DecisionWaitOutcome,
} from '../decision/tools'
import {
  harnessOf,
  type FromDevice,
  type Patch,
  type QueuedComments,
  type SessionView,
  type StopReason,
  type DecisionEntry,
  type FromKettuEvent,
  type QueuedPrompt,
  type ThreadEntry,
  type UserContent,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import {
  autoInboxPolicy,
  buildAutoTurnFailure,
  senderOfSessionRecord,
  type InboxSessionMeta,
} from '../inbox/auto-report'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { JsonFileSaveOptions, SessionRecord } from '../storage'
import type { StoredBlob, StoredThread } from '../threads/model'
import type { Live, Turn } from './live'
import { SessionEntryMap } from './entry-map'
import type { SessionTimings, SessionManagerDeps } from './deps'
import type { QueueOptions } from './prompt-sender'

/** What it needs of the session manager. */
export interface DecisionCardsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly decisionWaits: SessionEntryMap<(outcome: DecisionWaitOutcome) => void>
  readonly decisionDispatches: SessionEntryMap<{
    timer: ReturnType<typeof setTimeout>
    answer: DecisionAnswer
    portId?: string
    device?: FromDevice
  }>
  readonly timings: SessionTimings
  readonly now: () => number
  recordOf(sessionId: string): SessionRecord
  isArchived(record: SessionRecord): boolean
  sendWithOptionalUnarchive<T>(
    sessionId: string,
    unarchive: boolean | undefined,
    deliver: () => Promise<T>,
    options?: { skipAgentEnabledCheck?: boolean },
  ): Promise<T>
  title(sessionId: string): string | null | undefined
  syncRecordWaitingDecision(record: SessionRecord): void
  syncSessionBusy(sessionId: string, now?: number): void
  touch(sessionId: string): void
  updateBadge(): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  nextId(live: Live, prefix?: string): string
  scheduleCheckpoint(live: Live): void
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  persist(live: Live): void
  showing(sessionId: string): string[]
  revive(sessionId: string): Promise<Live>
  titleOf(live: Live): string
  queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: QueueOptions,
  ): Promise<{ itemId: string | null }>
  cancelPreparingSteer(live: Live, itemId?: string, includeSending?: boolean): void
  stopWaiting(live: Live): void
  sendOnWork(sessionId: string, card: string, send: () => Promise<unknown>): Promise<unknown>
}

/** What the user did with a card, on its way to the session from their click on. */
interface Delivery {
  sessionId: string
  /** The session was stopped meanwhile, so it must not get this any more. */
  stopped: boolean
}

/** The card a message answers, if it answers one. */
function answeredCard({ from }: Pick<QueuedPrompt, 'from'>): string[] {
  return from?.event?.kind === 'decision_answer' ? [from.event.decisionId] : []
}

/** Cards that ask the user to pick one of a few options, from asking to the agent hearing the answer. */
export class DecisionCards {
  /** Answers and answers taken back that are being taken in, or that the session does not have yet. */
  private readonly sending = new Set<Delivery>()

  constructor(private readonly host: DecisionCardsHost) {}

  /** Whether the user's answer to a card is still on its way to the session. */
  isAnswerOnItsWay(sessionId: string): boolean {
    if (this.host.decisionDispatches.hasAny(sessionId)) return true
    return [...this.sending].some((delivery) => delivery.sessionId === sessionId)
  }

  /**
   * Keeps answers a Bot's work session does not have yet from it once it is stopped, or they would
   * set it to work again. Their cards wait for an answer as before, which starts the work anew;
   * one that holds up the turn ends with it. With `queued` that goes for answers in the queue too,
   * which is about to be emptied.
   */
  stopAnswers(sessionId: string, queued = false): void {
    const live = this.host.live.get(sessionId)
    if ((live?.record ?? this.host.records.get(sessionId))?.origin !== 'bot_work') return
    for (const delivery of this.sending) {
      if (delivery.sessionId === sessionId) delivery.stopped = true
    }
    const cards: string[] = []
    for (const [entryId, { timer }] of this.host.decisionDispatches.takeSession(sessionId)) {
      clearTimeout(timer)
      cards.push(entryId)
    }
    if (!live) return
    if (queued) cards.push(...live.thread.session.queue.flatMap(answeredCard))
    this.reopenAll(live, cards)
  }

  /**
   * Has the card wait again whose answer opened the turn being cancelled, if the agent did not get
   * it yet: that turn never comes back, also when the session goes on with something else.
   */
  stopTurnAnswer(live: Live): void {
    const { turn, thread, record } = live
    if (record.origin !== 'bot_work' || !turn?.entryId) return
    if (turn.ended || turn.promptDispatched !== false) return
    const first = thread.byId[turn.entryId]
    if (first?.kind === 'user') this.reopenAll(live, answeredCard(first))
  }

  /**
   * Takes the answers to cards from the queue of a Bot's work session that is not live, and has
   * their cards wait again; returns how many there were.
   */
  async dropStoredAnswers(sessionId: string): Promise<number> {
    const record = this.host.records.get(sessionId)
    const cards = record?.queue?.flatMap(answeredCard) ?? []
    if (!record?.queue || record.origin !== 'bot_work' || cards.length === 0) return 0
    // At once, as the session may be on its way to being opened. The other messages wait there.
    const rest = record.queue.filter((item) => answeredCard(item).length === 0)
    if (rest.length > 0) record.queue = rest
    else delete record.queue
    this.host.saveIndex(sessionId)
    const live = await this.host.revive(sessionId).catch(() => null)
    if (live) this.reopenAll(live, cards)
    return cards.length
  }

  private reopenAll(live: Live, cards: readonly string[]): void {
    for (const id of cards) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'decision' && entry.status === 'answered') this.reopen(live, entry)
    }
  }

  /** Has an answered card wait for an answer again, and its turn too if that still does. */
  private reopen(live: Live, entry: DecisionEntry): void {
    const { id } = entry
    const blocking = entry.blocking && this.host.decisionWaits.has(live.id, id)
    const fallbackMarkdown = buildDecisionFallbackMarkdown(
      entry.title,
      entry.context,
      entry.options,
      null,
    )
    this.host.emit(live, [
      {
        op: 'entry.update',
        id,
        changes: { status: 'waiting', answer: null, blocking, fallbackMarkdown },
      },
    ])
    live.origins.set(`decision:${id}`, id)
    if (blocking) {
      live.lateCards.delete(id)
      const { status } = live.thread.session
      if (status === 'running' || status === 'ready') {
        this.host.update(live, { status: 'awaiting_permission' })
      }
    } else {
      live.lateCards.add(id)
    }
    this.syncWaitingDecisionsRecord(live)
    this.host.persist(live)
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /** Runs `deliver` with what it brings the session counted as on its way until it is done. */
  private async onItsWay<T>(
    sessionId: string,
    deliver: (delivery: Delivery) => Promise<T>,
  ): Promise<T> {
    const delivery: Delivery = { sessionId, stopped: false }
    this.sending.add(delivery)
    try {
      return await deliver(delivery)
    } finally {
      this.sending.delete(delivery)
      this.host.touch(sessionId)
    }
  }

  /** Creates a visual decision card in the session thread; non-blocking by default. */
  decisionCreated(
    sessionId: string,
    req: DecisionCreateRequest,
    waitMs = DECISION_WAIT_MS,
  ): DecisionCreateResult | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    for (const blob of req.blobs) live.blobs.set(blob.hash, blob)
    const entry: DecisionEntry = {
      kind: 'decision',
      id: this.host.nextId(live),
      format: DECISION_FORMAT,
      version: 1,
      title: req.title,
      context: req.context,
      options: req.options,
      compare: req.compare,
      blocking: req.blocking,
      status: 'waiting',
      answer: null,
      fallbackMarkdown: req.fallbackMarkdown,
      ...(req.fallbackImages.length > 0 ? { fallbackImages: req.fallbackImages } : {}),
      after: agentEntryBefore(live.thread),
      at: this.host.now(),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    let answer: Promise<DecisionWaitOutcome> | undefined
    if (req.blocking) {
      answer = this.armDecisionWait(live, entry.id, entry.title, waitMs)
    } else {
      live.origins.set(`decision:${entry.id}`, entry.id)
      live.lateCards.add(entry.id)
      this.syncWaitingDecisionsRecord(live)
      this.host.touch(live.id)
      this.host.updateBadge()
      this.host.deps.events.attention(
        live.id,
        'permission',
        this.host.titleOf(live),
        t('attention.decision', { title: entry.title }),
        { id: entry.id },
      )
    }
    this.host.persist(live)
    return {
      entryId: entry.id,
      version: entry.version,
      status: entry.status,
      ...(answer ? { answer } : {}),
    }
  }

  /** Posts version +1 of an existing decision card, archiving the previous snapshot into `history`. */
  decisionUpdated(
    sessionId: string,
    entryId: string,
    req: DecisionUpdateRequest,
    waitMs = DECISION_WAIT_MS,
  ): DecisionUpdateResult | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const current = live.thread.byId[entryId]
    if (current?.kind !== 'decision') return null
    this.cancelDecisionDispatch(sessionId, entryId)
    this.dropQueuedDecisionEvents(live, new Set([entryId]))
    for (const blob of req.blobs) live.blobs.set(blob.hash, blob)

    const snapshot: DecisionSnapshot = {
      version: current.version,
      title: current.title,
      context: current.context,
      options: current.options,
      compare: current.compare,
      status: current.status,
      answer: current.answer,
      fallbackMarkdown: current.fallbackMarkdown,
      at: current.at,
    }
    const history = [...(current.history ?? []), snapshot].slice(-DECISION_LIMITS.maxHistory)
    const nextVersion = current.version + 1
    const nextTitle = req.title ?? current.title
    const nextContext = req.context ?? current.context

    // Settle any prior blocking waiter before re-arming or switching to non-blocking.
    const priorWait = this.host.decisionWaits.take(sessionId, entryId)
    if (priorWait) {
      priorWait({ kind: 'withdrawn' })
    }

    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          version: nextVersion,
          title: nextTitle,
          context: nextContext,
          options: req.options,
          compare: req.compare,
          blocking: req.blocking,
          status: 'waiting',
          answer: null,
          history,
          fallbackMarkdown: req.fallbackMarkdown,
          fallbackImages: req.fallbackImages.length > 0 ? req.fallbackImages : undefined,
          at: this.host.now(),
        },
      },
    ])

    let answer: Promise<DecisionWaitOutcome> | undefined
    if (req.blocking) {
      live.lateCards.delete(entryId)
      answer = this.armDecisionWait(live, entryId, nextTitle, waitMs)
      this.syncWaitingDecisionsRecord(live)
    } else {
      live.origins.set(`decision:${entryId}`, entryId)
      live.lateCards.add(entryId)
      this.syncWaitingDecisionsRecord(live)
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
      this.host.deps.events.attention(
        live.id,
        'permission',
        this.host.titleOf(live),
        t('attention.decision', { title: nextTitle }),
        { id: entryId },
      )
    }
    this.host.persist(live)
    return {
      entryId,
      version: nextVersion,
      status: 'waiting',
      ...(answer ? { answer } : {}),
    }
  }

  /** Snapshot of session metadata for posting a non-blocking inbox item (`post_inbox` or auto-report). */
  inboxSessionMeta(sessionId: string): InboxSessionMeta | null {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record) return null
    const taskTitle = live
      ? this.host.titleOf(live)
      : (this.host.title(record.id) ?? t('session.untitled'))
    const turnId = live?.turn && !live.turn.ended ? live.turn.turnId : undefined
    return {
      sessionId: record.id,
      ...(record.task?.taskId ? { taskId: record.task.taskId } : {}),
      ...(record.projectPath ? { projectPath: record.projectPath } : {}),
      agentId: record.agentId,
      agentName: this.host.deps.agents.name(record.agentId),
      harness: harnessOf(record.agentId),
      ...(record.bot?.botId ? { botId: record.bot.botId } : {}),
      ...(record.routine?.routineId ? { routineId: record.routine.routineId } : {}),
      sender: senderOfSessionRecord(record),
      taskTitle,
      ...(turnId !== undefined ? { turnId } : {}),
    }
  }

  /** Records that the active turn explicitly posted a `failed` Inbox message via `post_inbox`. */
  noteTurnPostedFailedInbox(sessionId: string): void {
    const live = this.host.live.get(sessionId)
    if (live?.turn && !live.turn.ended) {
      live.turn.postedFailedInbox = true
    }
  }

  /** Resolves the canonical Inbox sender for `sessionId`, or null when the session does not exist. */
  senderOf(sessionId: string): AgentInboxSender | null {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    return record ? senderOfSessionRecord(record) : null
  }

  /** Broadcasts updated summaries for every session belonging to `sender` (e.g. on mute toggle). */
  touchSenderSessions(sender: AgentInboxSender): void {
    for (const record of this.host.records.values()) {
      if (sameAgentInboxSender(senderOfSessionRecord(record), sender)) {
        this.host.touch(record.id)
      }
    }
  }

  /** Stores preview image/HTML blobs on the session so `sessions.blob` serves them across restarts. */
  storeSessionBlobs(sessionId: string, blobs: readonly StoredBlob[]): boolean {
    if (blobs.length === 0) return true
    const live = this.host.live.get(sessionId)
    if (!live) return false
    for (const blob of blobs) live.blobs.set(blob.hash, blob)
    this.host.scheduleCheckpoint(live)
    return true
  }

  /**
   * Injects a Kettu follow-up turn into `sessionId` for an answered inbox item (queued if a turn
   * is currently running). When `options.unarchive` is true and the session is archived, atomically
   * restores the session first and rolls back on failure.
   */
  async deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
    options?: { unarchive?: boolean },
  ): Promise<boolean> {
    const record = this.host.records.get(sessionId)
    if (!record || record.origin === 'subagent') return false
    const isArchived = record.archivedAt !== undefined || this.host.isArchived(record)
    if (isArchived && options?.unarchive !== true) return false
    const send = () =>
      this.host.queue(sessionId, [{ type: 'text', text: prompt }], portId, device, undefined, {
        kettu: true,
        from: { sessionId: '', title: '', report: false, event },
      })
    if (isArchived && options?.unarchive === true) {
      await this.host.sendWithOptionalUnarchive(sessionId, true, send)
      return true
    }
    // A reply is the user's own, so it calls off an archive due at the end of the running turn.
    const turn = this.host.live.get(sessionId)?.turn
    if (turn && !turn.ended) turn.userInterrupted = true
    try {
      await send()
      return true
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not deliver inbox answer to ${sessionId}: ${(error as Error).message}`,
      )
      return false
    }
  }

  maybeEmitAutoTurnEndInbox(live: Live, turn: Turn, stopReason: StopReason): void {
    const inbox = this.host.deps.agentInbox
    if (!inbox) return
    if (stopReason !== 'end_turn' || turn.cancelRequested) return
    if (turn.autoCompact !== undefined) return
    if (
      live.closing ||
      live.removing ||
      live.prepared !== null ||
      live.record.archivedAt !== undefined
    ) {
      return
    }
    if (
      live.record.origin === 'subagent' ||
      live.record.startedBy !== undefined ||
      live.record.remoteStartedBy !== undefined ||
      live.record.side != null
    ) {
      return
    }
    // A turn that posted a `failed` item itself did not succeed; never auto-close that failure.
    if (turn.postedFailedInbox === true || inbox.hasTurnItem(live.id, turn.turnId, ['failed'])) {
      return
    }
    if (turn.byAgent && !turn.hadOutput) return

    const policy = autoInboxPolicy({
      origin: live.record.origin,
      startedBy: live.record.startedBy ?? null,
      remoteStartedBy: live.record.remoteStartedBy,
      side: live.record.side,
      prepared: live.prepared !== null,
      routine: live.record.routine ?? null,
      task: live.record.task ?? null,
      bot: live.record.bot ?? null,
    })
    const routineId = live.record.routine?.routineId
    const botId =
      routineId === undefined && live.record.origin === 'bot_main'
        ? live.record.bot?.botId
        : undefined
    if (policy === 'failed-only' && (routineId || botId)) {
      inbox.resolveOpenFailuresForScope?.(
        {
          ...(routineId ? { routineId } : { botId }),
          ...(live.record.projectPath ? { projectPath: live.record.projectPath } : {}),
        },
        {
          excludeSessionTurn: { sessionId: live.id, turnId: turn.turnId },
          label: 'Resolved',
          outcome: 'Resolved by a later run',
        },
      )
      return
    }

    // Clear any lingering auto-generated `failed` item on this session once it recovers cleanly.
    inbox.resolveOpenForSessions?.([live.id], {
      kinds: ['failed'],
      autoGeneratedOnly: true,
      excludeTurnId: turn.turnId,
      label: 'Superseded',
      outcome: 'Superseded by a newer turn',
    })
  }

  maybeEmitAutoTurnFailedInbox(
    live: Live,
    turn: Turn,
    info: { title: string; description?: string; error: string; retryable: boolean },
  ): void {
    const inbox = this.host.deps.agentInbox
    if (!inbox) return
    if (turn.cancelRequested) return
    if (
      live.closing ||
      live.removing ||
      live.prepared !== null ||
      live.record.archivedAt !== undefined
    ) {
      return
    }
    const policy = autoInboxPolicy({
      origin: live.record.origin,
      startedBy: live.record.startedBy ?? null,
      remoteStartedBy: live.record.remoteStartedBy,
      side: live.record.side,
      prepared: live.prepared !== null,
      routine: live.record.routine ?? null,
      task: live.record.task ?? null,
      bot: live.record.bot ?? null,
    })
    if (policy === 'never') return
    if (inbox.hasTurnItem(live.id, turn.turnId, ['failed'])) return
    const meta = this.inboxSessionMeta(live.id)
    if (!meta) return
    const mergesByScope =
      live.record.origin === 'routine' ||
      Boolean(live.record.routine?.routineId) ||
      live.record.origin === 'bot_main'
    if (!mergesByScope) {
      inbox.resolveOpenForSessions?.([live.id], {
        kinds: ['failed'],
        autoGeneratedOnly: true,
        excludeTurnId: turn.turnId,
        label: 'Superseded',
        outcome: 'Superseded by a newer turn',
      })
    }
    const shown = this.host.showing(live.id).length > 0
    inbox.add(
      buildAutoTurnFailure({
        meta: { ...meta, turnId: turn.turnId },
        title: info.title,
        ...(info.description !== undefined ? { description: info.description } : {}),
        error: info.error,
        retryable: info.retryable,
        branch: live.record.branch,
        unread: !shown,
      }),
    )
  }

  /**
   * Resolves prior `failed` items (explicit and automatic), explicit `report` items, and any
   * residual bot_work auto cards when the user continues or rewinds a session, leaving automatic
   * completion `report` messages untouched. Routine runs and Bot chats keep open `failed` items
   * across turn starts when `keepOpenFailures` is set so consecutive routine/automatic-Bot
   * failures merge cleanly and explicit Bot `post_inbox` failures stay open until the user
   * handles them.
   */
  resolveInboxOnContinuation(
    sessionId: string,
    options: {
      excludeTurnId?: string
      outcome: string
      includeBotWork?: boolean
      keepOpenFailures?: boolean
    },
  ): void {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    const isRoutineOrBot =
      record?.origin === 'routine' ||
      Boolean(record?.routine?.routineId) ||
      record?.origin === 'bot_main'
    const kinds: readonly ('report' | 'failed')[] =
      isRoutineOrBot && options.keepOpenFailures === true ? ['report'] : ['report', 'failed']
    this.host.deps.agentInbox?.resolveOpenForSessions?.([sessionId], {
      kinds,
      excludeAutoReports: true,
      excludeUnansweredItems: true,
      ...(options.excludeTurnId !== undefined ? { excludeTurnId: options.excludeTurnId } : {}),
      label: 'Handled in session',
      outcome: options.outcome,
    })
    if (options.includeBotWork !== false) {
      this.resolveBotWorkAutoInboxForContinuation(sessionId, {
        label: 'Handled in session',
        outcome: options.outcome,
      })
    }
  }

  /**
   * Resolves any residual open auto-generated `report`/`failed` inbox cards owned by settled
   * `bot_work` sessions linked to `sessionId` when the user continues or archives `sessionId`.
   */
  resolveBotWorkAutoInboxForContinuation(
    sessionId: string,
    options: { label: string; outcome: string },
  ): void {
    const inbox = this.host.deps.agentInbox
    if (!inbox?.resolveOpenForSessions) return
    const workIds = this.host.deps.botMainReportedWorkSessions?.(sessionId) ?? []
    if (workIds.length === 0) return
    inbox.resolveOpenForSessions(workIds, {
      kinds: ['report', 'failed'],
      autoGeneratedOnly: true,
      label: options.label,
      outcome: options.outcome,
    })
  }

  /** Marks a decision card withdrawn on behalf of the agent. */
  decisionWithdrawn(
    sessionId: string,
    entryId: string,
  ): { entryId: string; status: 'withdrawn' } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision') return null
    this.cancelDecisionDispatch(sessionId, entryId)
    this.dropQueuedDecisionEvents(live, new Set([entryId]))
    if (this.host.decisionWaits.has(sessionId, entryId)) {
      this.settleDecisionWait(sessionId, entryId, { kind: 'withdrawn' })
    } else {
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      if (entry.status !== 'withdrawn') {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { status: 'withdrawn', blocking: false } },
        ])
      }
      this.syncWaitingDecisionsRecord(live)
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    this.host.persist(live)
    return { entryId, status: 'withdrawn' }
  }

  /**
   * Records the user's answer to a decision card (first answer wins) and schedules dispatch after
   * the undo grace window (`decisionUndoGraceMs`).
   */
  async answerDecision(
    params: {
      sessionId: string
      entryId: string
      kind: DecisionAnswerKind
      optionId?: string
      note?: string
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ answeredAt: number; undoUntil: number }> {
    const live = await this.liveFor(params.sessionId, () => true)
    const entry = live.thread.byId[params.entryId]
    if (entry?.kind !== 'decision') throw notFound(t('session.waiting.decision.gone'))

    if (entry.status !== 'waiting') {
      throw new HostError('not_found', t('session.waiting.decision.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.answer?.device ?? null,
      })
    }

    const note = params.note?.trim() || undefined
    let optionId: string | undefined
    let optionLabel: string | undefined
    if (params.kind === 'pick') {
      const picked = entry.options.find((opt) => opt.id === params.optionId)
      if (!picked) throw invalidParams(t('session.waiting.decision.invalidOption'))
      optionId = picked.id
      optionLabel = decisionOptionHeading(picked, entry.options)
    } else if (params.kind === 'revise') {
      if (!note) throw invalidParams(t('session.waiting.decision.noteRequired'))
    }

    const answeredAt = this.host.now()
    const graceMs = Math.max(0, this.host.timings.decisionUndoGraceMs)
    const undoUntil = answeredAt + graceMs
    const answer: DecisionAnswer = {
      kind: params.kind,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(optionLabel !== undefined ? { optionLabel } : {}),
      ...(note !== undefined ? { note } : {}),
      answeredAt,
      ...(device ? { device } : {}),
      pendingDispatch: true,
    }
    const fallbackMarkdown = buildDecisionFallbackMarkdown(
      entry.title,
      entry.context,
      entry.options,
      answer,
    )

    // Before the card stops waiting, or a Bot's work would count as done and give up its folder.
    this.cancelDecisionDispatch(params.sessionId, params.entryId)
    const pending: {
      timer: ReturnType<typeof setTimeout>
      answer: DecisionAnswer
      portId?: string
      device?: FromDevice
    } = {
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      answer,
      portId,
      device,
    }
    pending.timer = setTimeout(() => {
      if (this.host.decisionDispatches.get(params.sessionId, params.entryId) === pending) {
        this.host.decisionDispatches.delete(params.sessionId, params.entryId)
      }
      void this.onItsWay(params.sessionId, (delivery) =>
        this.commitDecisionAnswer(delivery, params.entryId, answer, portId, device),
      )
    }, graceMs)
    this.host.decisionDispatches.set(params.sessionId, params.entryId, pending)

    live.origins.delete(`decision:${entry.id}`)
    live.lateCards.delete(entry.id)
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entry.id,
        changes: {
          status: 'answered',
          answer,
          fallbackMarkdown,
        },
      },
    ])
    this.syncWaitingDecisionsRecord(live)
    this.host.stopWaiting(live)
    this.host.persist(live)
    this.host.touch(live.id)
    this.host.updateBadge()
    return { answeredAt, undoUntil }
  }

  /**
   * Undoes the last decision answer: within the 1.2 s grace window nothing is sent and the card
   * returns to waiting; after dispatch, sends a hold-on undo notice to the session and reopens it.
   */
  async undoDecision(
    sessionId: string,
    entryId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ dispatched: boolean }> {
    // Within the grace window nothing is sent, so nothing can be in its way.
    const live = await this.liveFor(
      sessionId,
      () => !this.host.decisionDispatches.has(sessionId, entryId),
    )
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision') throw notFound(t('session.waiting.decision.gone'))
    if (entry.status !== 'answered') {
      throw new HostError('conflict', t('session.waiting.decision.cannotUndo'))
    }

    const unsent = this.cancelDecisionDispatch(sessionId, entryId)
    this.reopen(live, entry)
    if (unsent) return { dispatched: false }

    // Already dispatched: tell the session to pause before carrying out the undone choice.
    const undoText = formatDecisionUndoPrompt(entry)
    const event = {
      kind: 'decision_undo' as const,
      decisionId: entry.id,
      title: entry.title,
    }
    await this.onItsWay(sessionId, async (delivery) => {
      try {
        await this.tell(delivery, undoText, event, portId, device)
      } catch (error) {
        // A session that was stopped has nothing left to hold.
        if (!delivery.stopped) throw error
      }
    })
    return { dispatched: true }
  }

  /**
   * The session of a card the user did something with, once its folder is free if `sends` says that
   * this sends it on. Fails when it was stopped meanwhile: what the user did came before that.
   */
  private liveFor(sessionId: string, sends: () => boolean): Promise<Live> {
    this.host.recordOf(sessionId)
    return this.onItsWay(sessionId, async (delivery) => {
      const live = await this.host.revive(sessionId)
      if (sends()) await this.refuseIfHeldUp(sessionId)
      if (delivery.stopped) throw new HostError('conflict', t('session.waiting.decision.stopped'))
      return live
    })
  }

  /** Refuses what would send a Bot's work on while other work is changing its folder. */
  private async refuseIfHeldUp(sessionId: string): Promise<void> {
    const held = await this.host.deps.botWorkHeldUp?.(sessionId)
    if (held) throw held
  }

  /** Tells the session what the user did with a card, as a message of theirs. */
  private async tell(
    delivery: Delivery,
    text: string,
    event: Extract<FromKettuEvent, { kind: 'decision_answer' | 'decision_undo' }>,
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const { sessionId } = delivery
    await this.host.sendOnWork(sessionId, event.decisionId, () =>
      this.host.queue(sessionId, [{ type: 'text', text }], portId, device, undefined, {
        kettu: true,
        from: { sessionId: '', title: '', report: false, event },
        isDue: () => !delivery.stopped,
      }),
    )
  }

  /** Calls off an answer that was not sent yet; false when there is none. */
  private cancelDecisionDispatch(sessionId: string, entryId: string): boolean {
    const pending = this.host.decisionDispatches.take(sessionId, entryId)
    if (!pending) return false
    clearTimeout(pending.timer)
    return true
  }

  /** Drops queued `decision_answer` / `decision_undo` prompts targeting any of `entryIds`. */
  private dropQueuedDecisionEvents(live: Live, entryIds: ReadonlySet<string>): boolean {
    if (entryIds.size === 0) return false
    const { queue } = live.thread.session
    if (queue.length === 0) return false
    const kept: QueuedPrompt[] = []
    const dropped: QueuedPrompt[] = []
    for (const item of queue) {
      const event = item.from?.event
      if (
        (event?.kind === 'decision_answer' || event?.kind === 'decision_undo') &&
        entryIds.has(event.decisionId)
      ) {
        dropped.push(item)
      } else {
        kept.push(item)
      }
    }
    if (dropped.length === 0) return false
    for (const item of dropped) {
      this.host.cancelPreparingSteer(live, item.id)
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    this.host.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
    return true
  }

  /**
   * Withdraws waiting decision cards superseded by a new prompt entering the session:
   * - Blocking decisions (`wait: true`) settle on any incoming prompt/steer so the blocked tool
   *   call unblocks instead of deadlocking behind the message;
   * - Non-blocking decisions (`wait: false`) withdraw when the user personally sends or steers a
   *   message (`includeNonBlocking = true`), clearing `permissionCount` and the waiting badge
   *   immediately and across restarts without disturbing other waiting cards on automated turns.
   */
  settleWaitingDecisionsForPrompt(
    live: Live,
    includeNonBlocking: boolean,
    options?: { notify?: boolean },
  ): boolean {
    const withdrawnIds = new Set<string>()
    let changed = false
    const withdrawOne = (entryId: string): void => {
      withdrawnIds.add(entryId)
      changed = true
      this.cancelDecisionDispatch(live.id, entryId)
      if (this.host.decisionWaits.has(live.id, entryId)) {
        this.settleDecisionWait(live.id, entryId, { kind: 'withdrawn' })
        return
      }
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && entry.status === 'waiting') {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { status: 'withdrawn', blocking: false } },
        ])
      }
    }

    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'decision' || entry.status !== 'waiting') continue
      const isBlocking = this.host.decisionWaits.has(live.id, entry.id) || entry.blocking
      if (!includeNonBlocking && !isBlocking) continue
      withdrawOne(entry.id)
    }

    for (const [requestId, entryId] of [...live.origins]) {
      if (!requestId.startsWith('decision:') || withdrawnIds.has(entryId)) continue
      const entry = live.thread.byId[entryId]
      const isBlocking =
        this.host.decisionWaits.has(live.id, entryId) ||
        (entry?.kind === 'decision' && entry.blocking)
      if (!includeNonBlocking && !isBlocking) continue
      withdrawOne(entryId)
    }

    if (withdrawnIds.size > 0 && this.dropQueuedDecisionEvents(live, withdrawnIds)) {
      changed = true
    }

    if (includeNonBlocking && live.record.waitingDecisions?.length) {
      this.syncWaitingDecisionsRecord(live)
      changed = true
    } else if (changed) {
      this.syncWaitingDecisionsRecord(live)
    }

    if (!changed) return false
    if (options?.notify !== false) {
      this.host.stopWaiting(live)
      this.host.persist(live)
      this.host.touch(live.id)
    } else if (live.thread.session.status === 'awaiting_permission') {
      this.host.stopWaiting(live)
    }
    this.host.updateBadge()
    return true
  }

  private async commitDecisionAnswer(
    delivery: Delivery,
    entryId: string,
    answer: DecisionAnswer,
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const { sessionId } = delivery
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    const live =
      this.host.live.get(sessionId) ?? (await this.host.revive(sessionId).catch(() => null))
    if (!live) return
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision' || entry.status !== 'answered') return
    if (delivery.stopped) return this.reopen(live, entry)

    const committedAnswer: DecisionAnswer = { ...answer }
    delete committedAnswer.pendingDispatch
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          answer: committedAnswer,
          blocking: false,
        },
      },
    ])
    this.host.persist(live)

    const waitResolve = this.host.decisionWaits.take(sessionId, entryId)
    if (waitResolve) {
      const picked =
        committedAnswer.kind === 'pick'
          ? entry.options.find((opt) => opt.id === committedAnswer.optionId)
          : undefined
      waitResolve({
        kind: 'answered',
        answer: committedAnswer,
        ...(picked ? { optionThen: picked.then } : {}),
      })
      return
    }

    const prompt = formatDecisionResumePrompt(entry, committedAnswer)
    const event = {
      kind: 'decision_answer' as const,
      decisionId: entry.id,
      answer: committedAnswer.kind,
      ...(committedAnswer.optionId !== undefined ? { optionId: committedAnswer.optionId } : {}),
      ...(committedAnswer.optionLabel !== undefined
        ? { optionLabel: committedAnswer.optionLabel }
        : {}),
      ...(committedAnswer.note !== undefined ? { note: committedAnswer.note } : {}),
    }
    try {
      await this.tell(delivery, prompt, event, portId, device)
    } catch (error) {
      if (!delivery.stopped) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not deliver decision answer for ${sessionId}/${entryId}: ${(error as Error).message}`,
        )
      }
      // The session never got the answer, so the card takes it again.
      const now = this.host.live.get(sessionId)
      const card = now?.thread.byId[entryId]
      if (!now || now.closing || now.removing || this.host.isArchived(now.record)) return
      if (card?.kind !== 'decision' || card.status !== 'answered') return
      if (card.answer?.answeredAt === answer.answeredAt) this.reopen(now, card)
    }
  }

  private armDecisionWait(
    live: Live,
    entryId: string,
    title: string,
    waitMs: number,
  ): Promise<DecisionWaitOutcome> {
    live.origins.set(`decision:${entryId}`, entryId)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      t('attention.decision', { title }),
      { id: entryId },
    )
    return new Promise<DecisionWaitOutcome>((resolve) => {
      const timer = setTimeout(
        () => this.settleDecisionWait(live.id, entryId, { kind: 'expired' }),
        waitMs,
      )
      this.host.decisionWaits.set(live.id, entryId, (outcome) => {
        clearTimeout(timer)
        resolve(outcome)
      })
    })
  }

  settleDecisionWait(sessionId: string, entryId: string, outcome: DecisionWaitOutcome): void {
    const resolve = this.host.decisionWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`decision:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'decision' && entry.status === 'waiting') {
        const nextStatus = outcome.kind === 'withdrawn' ? 'withdrawn' : 'expired'
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { status: nextStatus, blocking: false },
          },
        ])
      }
      this.syncWaitingDecisionsRecord(live)
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(outcome)
  }

  /** Keeps `record.waitingDecisions` synced with non-blocking waiting decisions for cold summaries. */
  private syncWaitingDecisionsRecord(live: Live): void {
    const waiting: string[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'decision' && entry.status === 'waiting' && !entry.blocking) {
        waiting.push(entry.id)
      }
    }
    const prev = live.record.waitingDecisions ?? []
    const same = prev.length === waiting.length && prev.every((id, i) => id === waiting[i])
    if (same) return
    if (waiting.length > 0) live.record.waitingDecisions = waiting
    else delete live.record.waitingDecisions
    this.host.syncRecordWaitingDecision(live.record)
    this.host.syncSessionBusy(live.id)
    if (this.host.records.has(live.id)) this.host.saveIndex(live.id)
  }

  /**
   * Drops from a closed session's record the decisions its stored thread no longer asks, such as
   * after the app ended between the two writes. A thread that does not read changes nothing.
   */
  async dropSettled(sessionId: string): Promise<void> {
    const { records, live, deps } = this.host
    const listed = records.get(sessionId)?.waitingDecisions
    if (!listed?.length || live.has(sessionId) || !deps.threads) return
    const stored = await deps.threads.byKind(sessionId, 'decision').catch(() => null)
    const record = records.get(sessionId)
    if (!stored || !record || live.has(sessionId) || record.waitingDecisions !== listed) return
    const asked = new Set<string>()
    for (const { entry } of stored.entries) {
      if (entry.kind === 'decision' && entry.status === 'waiting') asked.add(entry.id)
    }
    const waiting = listed.filter((id) => asked.has(id))
    if (waiting.length === listed.length) return
    if (waiting.length > 0) record.waitingDecisions = waiting
    else delete record.waitingDecisions
    this.host.syncRecordWaitingDecision(record)
    this.host.syncSessionBusy(sessionId)
    this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    this.host.updateBadge()
  }

  /**
   * The error for an answer to a request that no longer waits. A card that still shows it is
   * cleared, so that the user is not left with one that does nothing.
   */
  requestGone(sessionId: string, requestId: string): HostError {
    const live = this.host.live.get(sessionId)
    for (const id of live?.thread.order ?? []) {
      const entry = live!.thread.byId[id]
      if (entry?.kind !== 'tool' && entry?.kind !== 'bot_work_request') continue
      if (entry.permission?.requestId !== requestId) continue
      this.host.emit(live!, [
        { op: 'entry.update', id, changes: { permission: null, permissionResult: 'withdrawn' } },
      ])
      this.host.stopWaiting(live!)
    }
    this.host.touch(sessionId)
    return notFound(t('session.waiting.permission.gone'))
  }

  /** Withdraws all waiting decision cards of a session (used on archive and delete). */
  async withdrawSessionDecisions(sessionId: string): Promise<void> {
    for (const [, pending] of this.host.decisionDispatches.takeSession(sessionId)) {
      clearTimeout(pending.timer)
    }

    const record = this.host.records.get(sessionId)
    const live = this.host.live.get(sessionId)
    if (live) {
      const withdrawnIds = new Set<string>()
      let changed = false
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'decision' || entry.status !== 'waiting') continue
        withdrawnIds.add(entry.id)
        changed = true
        if (this.host.decisionWaits.has(live.id, entry.id)) {
          this.settleDecisionWait(live.id, entry.id, { kind: 'withdrawn' })
        } else {
          live.origins.delete(`decision:${entry.id}`)
          live.lateCards.delete(entry.id)
          this.host.emit(live, [
            { op: 'entry.update', id: entry.id, changes: { status: 'withdrawn', blocking: false } },
          ])
        }
      }
      // Settle any remaining blocking waiter for this session (e.g. answered inside the undo
      // grace window whose dispatch timer was just cancelled above).
      for (const [entryId, resolve] of this.host.decisionWaits.takeSession(live.id)) {
        live.origins.delete(`decision:${entryId}`)
        live.lateCards.delete(entryId)
        resolve({ kind: 'withdrawn' })
      }
      if (withdrawnIds.size > 0 && this.dropQueuedDecisionEvents(live, withdrawnIds)) {
        changed = true
      }
      if (live.record.waitingDecisions) {
        delete live.record.waitingDecisions
        this.host.syncRecordWaitingDecision(live.record)
        this.host.syncSessionBusy(live.id)
        changed = true
      }
      if (changed) {
        this.host.persist(live)
        this.host.updateBadge()
      }
      return
    }

    for (const [, resolve] of this.host.decisionWaits.takeSession(sessionId)) {
      resolve({ kind: 'withdrawn' })
    }

    if (!record?.waitingDecisions?.length) return
    const pendingIds = new Set(record.waitingDecisions)
    delete record.waitingDecisions
    this.host.syncRecordWaitingDecision(record)
    this.host.syncSessionBusy(record.id)
    if (this.host.deps.threads) {
      const stored = await this.host.readThread(record).catch(() => null)
      if (stored) {
        const updated: { pos: number; entry: ThreadEntry }[] = []
        for (const item of stored.entries) {
          if (
            item.entry.kind === 'decision' &&
            item.entry.status === 'waiting' &&
            pendingIds.has(item.entry.id)
          ) {
            updated.push({
              pos: item.pos,
              entry: { ...item.entry, status: 'withdrawn', blocking: false },
            })
          }
        }
        if (updated.length > 0) {
          await this.host.deps.threads
            .write(sessionId, {
              head: stored.head,
              session:
                record.origin !== 'subagent' && stored.session.subagent != null
                  ? { ...stored.session, subagent: null }
                  : stored.session,
              entries: updated,
            })
            .catch(() => {})
        }
      }
    }
    this.host.updateBadge()
  }
}
