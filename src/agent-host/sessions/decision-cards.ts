import {
  sameAgentInboxSender,
  type AgentInboxArtifact,
  type AgentInboxFinishedPullRequest,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { githubReferenceFromLink, githubReferenceOf } from '@shared/git'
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
  type FromChannel,
  type FromDevice,
  type FromSession,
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
  buildAutoTurnReport,
  senderOfSessionRecord,
  type InboxSessionMeta,
} from '../inbox/auto-report'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { JsonFileSaveOptions, SessionRecord } from '../storage'
import type { StoredBlob, StoredThread } from '../threads/model'
import type { Live, Turn } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionTimings, SessionManagerDeps } from './deps'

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
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
    },
  ): Promise<{ itemId: string | null }>
  cancelPreparingSteer(live: Live, itemId?: string, includeSending?: boolean): void
  stopWaiting(live: Live): void
}

/** Cards that ask the user to pick one of a few options, from asking to the agent hearing the answer. */
export class DecisionCards {
  constructor(private readonly host: DecisionCardsHost) {}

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
   * is currently running). Returns false without throwing if the session is gone or archived.
   */
  async deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
  ): Promise<boolean> {
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined || record.origin === 'subagent') return false
    try {
      await this.host.queue(
        sessionId,
        [{ type: 'text', text: prompt }],
        portId,
        device,
        undefined,
        {
          kettu: true,
          from: { sessionId: '', title: '', report: false, event },
        },
      )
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
    if (stopReason !== 'end_turn') return
    if (turn.autoCompact !== undefined) return
    if (
      live.closing ||
      live.removing ||
      live.prepared !== null ||
      live.record.archivedAt !== undefined
    ) {
      return
    }
    if (live.record.origin === 'subagent' || live.record.startedBy !== undefined) return
    // Clear any lingering auto-generated `failed` item once the session recovers with a clean
    // turn (even when the session is currently visible), without touching automatic `report`s.
    if (!turn.cancelRequested) {
      inbox.resolveOpenForSessions?.([live.id], {
        kinds: ['failed'],
        autoGeneratedOnly: true,
        excludeTurnId: turn.turnId,
        label: 'Superseded',
        outcome: 'Superseded by a newer turn',
      })
    }
    if (turn.cancelRequested) return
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
    if (policy === 'never') return
    const shown = this.host.showing(live.id).length > 0
    if (policy === 'when-hidden' && shown) return
    if (inbox.hasTurnItem(live.id, turn.turnId, ['report'])) return
    const meta = this.inboxSessionMeta(live.id)
    if (!meta) return
    const details = extractTurnReportDetails(live, turn, this.host.now())
    inbox.add(
      buildAutoTurnReport({
        meta: { ...meta, turnId: turn.turnId },
        replyMarkdown: details.replyMarkdown,
        steps: details.steps,
        durationMs: details.durationMs,
        ...(details.pullRequests.length > 0 ? { pullRequests: details.pullRequests } : {}),
        ...(details.artifacts.length > 0 ? { artifacts: details.artifacts } : {}),
        unread: !shown && turn.markReadOnEnd !== true,
      }),
    )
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
    const shown = this.host.showing(live.id).length > 0
    if (policy === 'when-hidden' && shown) return
    if (inbox.hasTurnItem(live.id, turn.turnId, ['failed'])) return
    const meta = this.inboxSessionMeta(live.id)
    if (!meta) return
    inbox.resolveOpenForSessions?.([live.id], {
      kinds: ['failed'],
      autoGeneratedOnly: true,
      excludeTurnId: turn.turnId,
      label: 'Superseded',
      outcome: 'Superseded by a newer turn',
    })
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
   * completion `report` messages untouched.
   */
  resolveInboxOnContinuation(
    sessionId: string,
    options: { excludeTurnId?: string; outcome: string; includeBotWork?: boolean },
  ): void {
    this.host.deps.agentInbox?.resolveOpenForSessions?.([sessionId], {
      kinds: ['report', 'failed'],
      excludeAutoReports: true,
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
    this.host.recordOf(params.sessionId)
    const live = await this.host.revive(params.sessionId)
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
      void this.commitDecisionAnswer(params.sessionId, params.entryId, answer, portId, device)
    }, graceMs)
    this.host.decisionDispatches.set(params.sessionId, params.entryId, pending)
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
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision') throw notFound(t('session.waiting.decision.gone'))
    if (entry.status !== 'answered') {
      throw new HostError('conflict', t('session.waiting.decision.cannotUndo'))
    }

    const pending = this.host.decisionDispatches.take(sessionId, entryId)
    const fallbackMarkdown = buildDecisionFallbackMarkdown(
      entry.title,
      entry.context,
      entry.options,
      null,
    )

    if (pending) {
      clearTimeout(pending.timer)
      const stillBlocking = entry.blocking && this.host.decisionWaits.has(sessionId, entryId)
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: entryId,
          changes: {
            status: 'waiting',
            answer: null,
            blocking: stillBlocking,
            fallbackMarkdown,
          },
        },
      ])
      live.origins.set(`decision:${entryId}`, entryId)
      if (stillBlocking) {
        live.lateCards.delete(entryId)
        const status = live.thread.session.status
        if (status === 'running' || status === 'ready') {
          this.host.update(live, { status: 'awaiting_permission' })
        }
      } else {
        live.lateCards.add(entryId)
      }
      this.syncWaitingDecisionsRecord(live)
      this.host.persist(live)
      this.host.touch(live.id)
      this.host.updateBadge()
      return { dispatched: false }
    }

    // Already dispatched: reopen the card (non-blocking since any blocking wait already resolved)
    // and tell the session to pause before carrying out the undone choice.
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          status: 'waiting',
          answer: null,
          blocking: false,
          fallbackMarkdown,
        },
      },
    ])
    live.origins.set(`decision:${entryId}`, entryId)
    live.lateCards.add(entryId)
    this.syncWaitingDecisionsRecord(live)
    this.host.persist(live)
    this.host.touch(live.id)
    this.host.updateBadge()

    const undoText = formatDecisionUndoPrompt(entry)
    await this.host.queue(
      sessionId,
      [{ type: 'text', text: undoText }],
      portId,
      device,
      undefined,
      {
        kettu: true,
        from: {
          sessionId: '',
          title: '',
          report: false,
          event: {
            kind: 'decision_undo',
            decisionId: entry.id,
            title: entry.title,
          },
        },
      },
    )
    return { dispatched: true }
  }

  private cancelDecisionDispatch(sessionId: string, entryId: string): void {
    const pending = this.host.decisionDispatches.take(sessionId, entryId)
    if (!pending) return
    clearTimeout(pending.timer)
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
    sessionId: string,
    entryId: string,
    answer: DecisionAnswer,
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const record = this.host.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    const live =
      this.host.live.get(sessionId) ?? (await this.host.revive(sessionId).catch(() => null))
    if (!live) return
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'decision' || entry.status !== 'answered') return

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
    const event: FromKettuEvent = {
      kind: 'decision_answer',
      decisionId: entry.id,
      answer: committedAnswer.kind,
      ...(committedAnswer.optionId !== undefined ? { optionId: committedAnswer.optionId } : {}),
      ...(committedAnswer.optionLabel !== undefined
        ? { optionLabel: committedAnswer.optionLabel }
        : {}),
      ...(committedAnswer.note !== undefined ? { note: committedAnswer.note } : {}),
    }
    try {
      await this.host.queue(
        sessionId,
        [{ type: 'text', text: prompt }],
        portId,
        device,
        undefined,
        {
          kettu: true,
          from: { sessionId: '', title: '', report: false, event },
        },
      )
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not deliver decision answer for ${sessionId}/${entryId}: ${(error as Error).message}`,
      )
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

function turnEntriesOf(live: Live, turn: Turn): ThreadEntry[] {
  const { order, byId } = live.thread
  if (turn.entryId !== null) {
    const at = order.indexOf(turn.entryId)
    if (at >= 0) {
      const entries: ThreadEntry[] = []
      for (const id of order.slice(at + 1)) {
        const entry = byId[id]
        if (entry) entries.push(entry)
      }
      return entries
    }
  }
  const reversed: ThreadEntry[] = []
  let seenTurnEnd = false
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') break
    if (entry.kind === 'turn_end') {
      if (seenTurnEnd) break
      seenTurnEnd = true
      continue
    }
    reversed.push(entry)
  }
  return reversed.reverse()
}

function extractTurnReportDetails(
  live: Live,
  turn: Turn,
  now: number,
): {
  replyMarkdown: string | null
  steps: number
  durationMs: number
  artifacts: AgentInboxArtifact[]
  pullRequests: AgentInboxFinishedPullRequest[]
} {
  const entries = turnEntriesOf(live, turn)
  let replyMarkdown: string | null = null
  let steps = 0
  const artifacts = new Map<string, AgentInboxArtifact>()
  const pullRequests = new Map<string, AgentInboxFinishedPullRequest>()

  for (const entry of entries) {
    if (entry.kind === 'agent' && entry.markdown.trim() !== '') {
      replyMarkdown = entry.markdown
    } else if (entry.kind === 'tool') {
      steps++
    } else if (entry.kind === 'artifact' && entry.action !== 'delete') {
      artifacts.set(entry.artifactId, {
        id: entry.artifactId,
        title: entry.title || entry.artifactId,
        ...(entry.version !== null ? { version: entry.version } : {}),
      })
    } else if (entry.kind === 'git' && entry.event === 'pull_request') {
      const ref = githubReferenceOf(entry.url) ?? githubReferenceFromLink(entry.url)
      if (ref && ref.kind === 'pull') {
        pullRequests.set(ref.url, {
          url: ref.url,
          repo: `${ref.owner}/${ref.repo}`,
          number: ref.number,
        })
      }
    }
  }

  return {
    replyMarkdown,
    steps,
    durationMs: Math.max(0, Math.round(now - turn.startedAt)),
    artifacts: [...artifacts.values()],
    pullRequests: [...pullRequests.values()],
  }
}
