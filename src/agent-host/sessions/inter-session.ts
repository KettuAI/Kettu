// Messages between sessions: queued, taken together and delivered.

import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import {
  type SessionView,
  type ThreadEntry,
  type FromSession,
  type QueuedPrompt,
  type UserContent,
  type FromDevice,
  type FromChannel,
  type InterSessionKind,
  type PendingInterSessionTask,
  toPendingInterSessionTasks,
  samePendingInterSessionTasks,
  type ThreadState,
  sessionReportFrom,
  harnessOf,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { isContextWindowFull, isContextOverflowError } from '../context-overflow'
import { combineReportTexts } from '../session-tools/reports'
import type { IdleReportController } from './idle-reports'
import type { ToolDelivery } from '../session-tools/types'
import type { TurnPrompt } from '../turn-origin'
import type { SessionRecord } from '../storage'
import type { Live, Turn } from './live'
import type { SessionManagerDeps, SessionTimings } from './deps'
import { sanitizedTitle } from './titles'
import { canSend } from './agent-tasks'
import { type OutsideTurns, type LevelPrompt, mayShareTurn } from './outside-turns'
import { isOwnerWorkReportPrompt } from './unattended-questions'
import type { BotLevels } from './bot-levels'
import { type BotTurnPlan, droppedNotice } from './bot-turn-plan'
import * as rt from './routine-target'
import type { UpdateResume } from './update-resume'
import type { SessionRestarts } from './restarts'
import type { ContextCompaction } from './context-compaction'
import type { BackgroundWaits } from './background-waits'

/** What it needs of the session manager. */
export interface InterSessionHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly idleReports: IdleReportController
  readonly restarts: SessionRestarts
  readonly deps: SessionManagerDeps
  readonly botLevels: BotLevels
  readonly outsideTurns: OutsideTurns
  readonly compactions: ContextCompaction
  readonly now: () => number
  readonly updateResume: UpdateResume
  readonly timings: SessionTimings
  readonly backgroundWaits: BackgroundWaits
  update(live: Live, changes: Partial<SessionView>): void
  turnEntries(live: Live, turn: Turn): ThreadEntry[]
  drainQueue(live: Live, chosen?: boolean): void
  withOrigin(from: FromSession): FromSession
  persist(live: Live): void
  touch(sessionId: string): void
  stopped(): boolean
  refreshRelease(from: Live): void
  runsHeld(): boolean
  isLiveCurrent(sessionId: string, live: Live): boolean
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
  isTeardownPending(sessionId: string): boolean
  waitsForWorktree(live: Live): boolean
  isBotWorkReadOnly(sessionId: string): boolean
  botTurnPlan(
    live: Live,
    level: BotGrantLevel,
    outside: boolean,
    routine?: boolean,
  ): BotTurnPlan | null
  dropInterSession(live: Live, itemId: string): boolean
  noteDroppedCall(live: Live, item: LevelPrompt): void
  addBotNotice(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
    options?: { once?: true },
  ): Promise<void>
  startBotTurn(
    live: Live,
    item: QueuedPrompt,
    plan: { optionId: string; mode: string; scope: PermissionScope | null },
  ): Promise<void>
  noteTurnOrigin(
    live: Live,
    prompts: readonly TurnPrompt[],
    options?: { joins?: boolean; content?: readonly UserContent[] },
  ): void
  addPrompt(
    live: Live,
    content: UserContent[],
    now: number,
    from?: FromSession,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    language?: string,
    channel?: FromChannel,
    options?: { deferTouch?: boolean; commentBatch?: CommentBatchMessage },
  ): string
  startTurn(
    live: Live,
    content: UserContent[],
    now: number,
    entryId?: string | null,
    portId?: string | null,
    interSession?: false | InterSessionKind,
    recoverGoneWorktree?: boolean,
    retryNoticeId?: string | null,
  ): void
  blockingWaitingCount(live: Live): number
  canSteerInterSession(live: Live, now?: true): boolean
  steerInterSessionBatch(
    live: Live,
    batch: readonly QueuedPrompt[],
  ): Promise<'injected' | 'promptRequired'>
  drainWaitingQueue(live: Live): Promise<void>
  cancel(sessionId: string, options?: { byUser?: boolean }): Promise<void>
}

/** Delivers what other sessions send to a session. */
export class InterSession {
  constructor(private readonly host: InterSessionHost) {}

  /** Returns a shallow copy of pending inter-session messages/reports for diagnostics and tests. */
  pendingInterSessionOf(sessionId: string): readonly QueuedPrompt[] {
    const live = this.host.live.get(sessionId)
    if (live) return [...live.pendingInterSession]
    return [...(this.host.records.get(sessionId)?.pendingInterSession ?? [])]
  }

  /** Projects queued inter-session items into read-only task previews for SessionView. */
  pendingInterSessionTasksFor(
    items: readonly QueuedPrompt[] | undefined,
  ): PendingInterSessionTask[] {
    if (!items || items.length === 0) return []
    return toPendingInterSessionTasks(items, (sessionId) => {
      const live = this.host.live.get(sessionId)
      const record = live?.record ?? this.host.records.get(sessionId)
      if (!record) return null
      return sanitizedTitle(live?.thread.session.title ?? record.title)
    })
  }

  /** Emits a live `session.update` patch whenever the read-only pending task list changes. */
  syncPendingInterSessionView(live: Live): void {
    const next = this.pendingInterSessionTasksFor(live.pendingInterSession)
    if (samePendingInterSessionTasks(live.thread.session.pendingInterSession, next)) return
    this.host.update(live, { pendingInterSession: next })
  }

  /**
   * Classifies a stored user entry for retry replay:
   * - `'notification'` for passive completion reports, handoff reports, and session-attributed events
   * - `'directive'` for inter-session follow-up instructions (e.g. `send_message`) after round 1
   * - `false` for human prompts, Kettu event markers without a sender session, and a child's initial prompt
   */
  interSessionKindOfEntry(thread: ThreadState, entry: ThreadEntry): false | InterSessionKind {
    if (entry.kind !== 'user' || !entry.from) return false
    if (entry.from.ended !== undefined || entry.from.handoff !== undefined) return 'notification'
    if (entry.from.event !== undefined) {
      // Kettu-authored event markers (resumes, retries, decisions) carry no sender session.
      return entry.from.sessionId === '' ? false : 'notification'
    }
    if (sessionReportFrom(entry) !== null) return 'notification'
    const firstUserId = thread.order.find((id) => thread.byId[id]?.kind === 'user')
    return entry.id === firstUserId ? false : 'directive'
  }

  /** Resolves explicit or inferred inter-session delivery semantics for a queued item. */
  interSessionKindOfItem(item: QueuedPrompt): InterSessionKind {
    if (item.interSessionKind) return item.interSessionKind
    if (
      item.from?.ended !== undefined ||
      item.from?.handoff !== undefined ||
      item.from?.event !== undefined ||
      sessionReportFrom(item) !== null
    ) {
      return 'notification'
    }
    return 'directive'
  }

  /** Resolves inter-session delivery semantics for a coalesced batch. */
  interSessionKindOfBatch(batch: readonly QueuedPrompt[]): InterSessionKind {
    return batch.some((item) => this.interSessionKindOfItem(item) === 'notification')
      ? 'notification'
      : 'directive'
  }

  /** Whether the running turn currently has an active context compaction entry. */
  hasActiveCompaction(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    return this.host
      .turnEntries(live, live.turn)
      .some((entry) => entry.kind === 'compaction' && entry.status === 'in_progress')
  }

  /** Whether a queued prompt is an automatic child/subtask completion report. */
  isAutoReportItem(item: QueuedPrompt | undefined): boolean {
    return item?.from?.ended !== undefined
  }

  /** Whether the user's composer queue has an unpaused, runnable prompt waiting. */
  hasRunnableUserQueue(live: Live): boolean {
    const { queue, queuePaused } = live.thread.session
    if (queuePaused || queue.length === 0) return false
    return queue.some((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
  }

  /**
   * User-initiated queued prompts take priority over automatic completion reports buffered in
   * `pendingInterSession`, while explicit caller `send_message` tasks keep FIFO priority.
   */
  shouldPrioritizeUserQueueOverInterSession(live: Live): boolean {
    return this.hasRunnableUserQueue(live) && this.isAutoReportItem(live.pendingInterSession[0])
  }

  /** Drains the next waiting turn after a normal turn end, prioritizing user prompts over auto-reports. */
  drainNextAfterTurn(live: Live): void {
    if (this.shouldPrioritizeUserQueueOverInterSession(live)) {
      this.host.drainQueue(live, false)
      if (canSend(live.thread.session.status)) this.drainInterSessionSync(live)
      return
    }
    if (!this.drainInterSessionSync(live)) this.host.drainQueue(live, false)
  }

  /**
   * Takes the next batch from `pendingInterSession`: consecutive child-session completion reports
   * (`from.ended`) are coalesced into one batch so N parallel children wake the caller in a single
   * model turn/steer, while explicit `send_message` prompts are delivered individually in FIFO order.
   */
  /**
   * Whether a Bot's or a Routine's prompt needs a turn of its own at its level. A Bot's own
   * read-only (`bot_private`) work session already runs under the Bot's scope, so carrying
   * `from.bot` there for attribution clamps nothing.
   */
  private needsOwnTurn(live: Live, first: QueuedPrompt | undefined): boolean {
    const from = first?.from
    if (!first || (from?.bot === undefined && from?.routine === undefined)) return false
    if (this.host.outsideTurns.levelFor(live, first) !== null) return false
    return !(
      live.record.origin === 'bot_work' &&
      live.record.bot?.botId === from?.bot?.id &&
      this.host.isBotWorkReadOnly(live.id)
    )
  }

  private takeInterSessionBatch(live: Live): QueuedPrompt[] {
    const pending = live.pendingInterSession
    if (pending.length === 0) return []
    const first = pending[0]!
    if (!first.from?.ended) return [first]
    const batch: QueuedPrompt[] = []
    for (const item of pending) {
      if (!item.from?.ended || !mayShareTurn(live.record, first, item)) break
      batch.push(item)
    }
    return batch
  }

  /** Builds the wire prompt sent to the agent for an inter-session batch. */
  interSessionWireContent(batch: readonly QueuedPrompt[]): UserContent[] {
    if (batch.length === 1) return batch[0]!.content
    const texts = batch.map((item) =>
      item.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
        .trim(),
    )
    return [{ type: 'text', text: combineReportTexts(texts) }]
  }

  /** Appends (or prepends) an item to the independent inter-session channel and persists it. */
  enqueueInterSession(live: Live, queued: QueuedPrompt, front = false): void {
    const item = queued.from ? { ...queued, from: this.host.withOrigin(queued.from) } : queued
    live.pendingInterSession = front
      ? [item, ...live.pendingInterSession]
      : [...live.pendingInterSession, item]
    this.host.idleReports.cancelWaitingReport(live.id)
    this.syncPendingInterSessionView(live)
    this.host.persist(live)
    this.host.touch(live.id)
  }

  /** Schedules delivery of pending inter-session items with short micro-batch coalescing. */
  scheduleInterSessionDelivery(live: Live, immediate = false): void {
    if (
      this.host.stopped() ||
      live.closing ||
      live.removing ||
      live.pendingInterSession.length === 0
    ) {
      return
    }
    if (immediate) {
      if (live.interSessionTimer) {
        clearTimeout(live.interSessionTimer)
        live.interSessionTimer = null
      }
      queueMicrotask(() => {
        void this.flushInterSession(live)
      })
      return
    }
    if (live.interSessionTimer) return
    const delayMs = canSend(live.thread.session.status) ? 25 : 80
    live.interSessionTimer = setTimeout(() => {
      live.interSessionTimer = null
      void this.flushInterSession(live)
    }, delayMs)
    live.interSessionTimer.unref?.()
    this.host.refreshRelease(live)
  }

  /**
   * Starts a new turn from the next pending inter-session batch when the session is idle,
   * independent of `queuePaused` or user-queued prompts. Returns true if a turn was started.
   */
  drainInterSessionSync(live: Live): boolean {
    if (
      this.host.stopped() ||
      this.host.runsHeld() ||
      this.host.restarts.restartHoldsTurns(live) ||
      !this.host.isLiveCurrent(live.id, live) ||
      live.applyingPendingSwitch !== null ||
      this.host.hasActiveTransition(live) ||
      this.host.isTeardownPending(live.id) ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0 ||
      !this.host.deps.agents.has(live.record.agentId) ||
      this.host.deps.agents.isDisabled(live.record.agentId) ||
      !canSend(live.thread.session.status) ||
      this.host.waitsForWorktree(live)
    ) {
      return false
    }
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (this.host.botLevels.isChatAboveCeiling(live)) {
      void this.host.botLevels.capChatThenDeliver(live)
      return false
    }
    const batch = this.takeInterSessionBatch(live)
    const routines = this.host.deps.routine?.current
    if (batch[0] && rt.isStaleRoutineItem(routines, batch[0])) {
      return this.host.dropInterSession(live, batch[0].id) && this.drainInterSessionSync(live)
    }
    if (batch.length === 0 || this.host.outsideTurns.waitsForHelpers(live, batch[0]!)) return false
    if (
      isContextWindowFull(live.thread.session.usage) &&
      this.host.compactions.canAutoCompact(live)
    ) {
      this.host.compactions.startAutoCompact(live, { chosenInterSession: true })
      return true
    }
    const batchIds = new Set(batch.map((item) => item.id))
    const bot = batch[0]!.from?.bot
    const routine = batch[0]!.from?.routine
    const clampLevel = bot?.level ?? routine?.level
    const needsBotClamp = clampLevel !== undefined && this.needsOwnTurn(live, batch[0])
    // Only its agent lists the modes of a session it let go: a turn below full access waits for them.
    if (needsBotClamp && clampLevel !== 'full' && this.host.botLevels.attachForModes(live)) {
      return true
    }
    const outside = batch[0]!.from?.outside === true
    const plan = needsBotClamp
      ? this.host.botTurnPlan(live, clampLevel, outside, routine !== undefined)
      : null
    if (needsBotClamp ? plan === null : this.host.outsideTurns.refuses(live, batch[0]!)) {
      // The agent or its modes changed since the Bot sent it: nothing can hold it to its level.
      live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
      this.syncPendingInterSessionView(live)
      this.host.persist(live)
      this.host.deps.diagnostics.log(
        'warn',
        `Dropped a message to ${live.id}: no mode narrow enough`,
      )
      for (const item of batch) this.host.noteDroppedCall(live, item)
      rt.dropRoutineRuns(routines, batch)
      const notice = droppedNotice(batch, this.host.deps.agents.name(live.record.agentId))
      if (notice) void this.host.addBotNotice(live.id, notice)
      const started = this.drainInterSessionSync(live)
      if (!started) this.host.touch(live.id)
      return started
    }
    live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
    this.syncPendingInterSessionView(live)
    if (plan && plan.mode !== null) {
      live.deliveringInterSession = true
      this.host.persist(live)
      void this.host.startBotTurn(live, batch[0]!, plan)
      return true
    }
    live.used = true
    live.userTurn = false
    live.channelTurn = false
    this.host.noteTurnOrigin(
      live,
      batch.map((item) => ({ ...item, own: false })),
    )
    const now = this.host.now()
    const sent = batch.map((item) => ({
      item,
      entryId: this.host.addPrompt(
        live,
        item.content,
        now,
        item.from,
        undefined,
        undefined,
        item.kettu,
        undefined,
        undefined,
        { deferTouch: true },
      ),
    }))
    const wireContent = this.interSessionWireContent(batch)
    const interSessionKind = this.interSessionKindOfBatch(batch)
    this.host.persist(live)
    this.host.startTurn(live, wireContent, now, sent.at(-1)!.entryId, null, interSessionKind)
    if (live.turn) Object.assign(live.turn, { took: [...batchIds], batch: sent })
    rt.noteRoutineTurn(routines, live.turn, batch, false)
    if (live.turn && !batch.every(isOwnerWorkReportPrompt)) live.turn.ownerReportTurn = false
    this.host.updateResume.syncRunningSnapshot()
    return true
  }

  /**
   * Waits for a steer's answer, but not for long once its turn has ended: an agent that hangs may
   * never answer, and the delivery lock its caller holds would keep every later message queued.
   */
  async steerUntilTurnEnds(
    turn: Turn,
    sent: Promise<'injected' | 'promptRequired'>,
  ): Promise<'injected' | 'promptRequired'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onTurnEnded = (): void => {}
    const abandoned = new Promise<'promptRequired'>((resolve) => {
      onTurnEnded = () => {
        timer = setTimeout(() => resolve('promptRequired'), this.host.timings.steerSettleMs)
        timer.unref?.()
      }
    })
    turn.ends.push(onTurnEnded)
    try {
      return await Promise.race([sent, abandoned])
    } finally {
      clearTimeout(timer)
      const index = turn.ends.indexOf(onTurnEnded)
      if (index >= 0) turn.ends.splice(index, 1)
    }
  }

  /**
   * Whether OMP finished its reply and holds the prompt open only for background jobs. It refuses
   * to steer then, and only a new prompt wakes it. Other agents refuse as their turn is ending.
   */
  isIdleOmpWait(live: Live): boolean {
    return (
      harnessOf(live.record.agentId) === 'omp' &&
      live.thread.session.status === 'running' &&
      live.thread.session.waitingBackground === true &&
      live.turn !== null &&
      !live.turn.ended &&
      !live.turn.cancelRequested &&
      this.host.blockingWaitingCount(live) === 0
    )
  }

  /** Ends OMP's held prompt, whose jobs run on, so the pending inter-session items go next. */
  async endOmpWaitForInterSession(live: Live, item: QueuedPrompt): Promise<ToolDelivery> {
    const turn = live.turn
    if (turn) turn.endedFromWait = true
    const delivery = await this.interruptForInterSession(live, item, "a session's")
    if (turn && delivery.delivered !== 'interrupted') turn.endedFromWait = false
    return delivery
  }

  /** Flushes pending inter-session reports/messages via idle turn start or live steering. */
  private async flushInterSession(live: Live): Promise<void> {
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (
      this.host.stopped() ||
      this.host.restarts.restartHoldsTurns(live) ||
      !this.host.isLiveCurrent(live.id, live) ||
      this.host.hasActiveTransition(live) ||
      this.host.isTeardownPending(live.id) ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0
    ) {
      return
    }
    if (this.shouldPrioritizeUserQueueOverInterSession(live)) {
      if (canSend(live.thread.session.status)) {
        this.host.drainQueue(live, false)
        if (!canSend(live.thread.session.status)) return
      } else {
        // Keep automatic completion reports buffered while a user prompt is queued to go next.
        return
      }
    }
    if (this.drainInterSessionSync(live)) return
    if (!this.host.canSteerInterSession(live)) return
    const batch = this.takeInterSessionBatch(live)
    // A Bot's or a Routine's message never joins the user's turn; it waits for a turn of its own.
    if (batch.length === 0 || this.needsOwnTurn(live, batch[0])) return
    if (!this.host.outsideTurns.mayJoin(live, batch[0]!)) return
    live.deliveringInterSession = true
    let outcome: 'injected' | 'promptRequired' = 'promptRequired'
    try {
      outcome = await this.host.steerInterSessionBatch(live, batch)
    } catch (error) {
      if (isContextOverflowError(error)) {
        if (this.host.compactions.canAutoCompact(live)) {
          try {
            const compactOutcome = await this.host.compactions.steerAutoCompact(live)
            if (compactOutcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.host.compactions.startAutoCompact(live, { chosenInterSession: true })
            }
          } catch (compactError) {
            this.host.backgroundWaits.settleWedgedOverflowWait(live, compactError, true)
          }
        } else {
          this.host.backgroundWaits.settleWedgedOverflowWait(
            live,
            error,
            live.contextOverflowCompactTried,
          )
        }
        return
      }
      this.host.deps.diagnostics.log(
        'warn',
        `Could not steer inter-session batch into ${live.id}: ${(error as Error).message}`,
      )
    } finally {
      live.deliveringInterSession = false
    }
    if (live.pendingInterSession.length === 0) return
    if (outcome === 'promptRequired') {
      if (canSend(live.thread.session.status)) this.drainInterSessionSync(live)
      else if (this.isIdleOmpWait(live)) await this.endOmpWaitForInterSession(live, batch[0]!)
      return
    }
    if (canSend(live.thread.session.status) || this.host.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live)
    } else {
      this.host.refreshRelease(live)
    }
  }

  /** Sends what waited for a call the user allowed, now that one ended. */
  resumeHeld(live: Live): void {
    if (live.pendingInterSession.length > 0) this.maybeResumeInterSessionDelivery(live)
    else if (live.thread.session.queue.length > 0) void this.host.drainWaitingQueue(live)
  }

  /** Resumes deferred inter-session delivery once a transient steering lock clears. */
  maybeResumeInterSessionDelivery(live: Live): void {
    if (
      this.host.stopped() ||
      live.closing ||
      live.removing ||
      live.pendingInterSession.length === 0 ||
      this.host.live.get(live.id) !== live
    ) {
      return
    }
    if (canSend(live.thread.session.status) || this.host.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live, true)
    }
  }

  /**
   * Interrupts a running turn so an urgent (`now: true`) inter-session message runs first next.
   * Logs clearly whenever the turn could not be interrupted so callers never see silent loss.
   */
  async interruptForInterSession(
    live: Live,
    item: QueuedPrompt,
    label: "a session's" | "a Bot's",
    priorReason?: string,
  ): Promise<ToolDelivery> {
    // Stopping the turn would take the question from the user, which no plugin may answer.
    if (item.from?.plugin && this.host.blockingWaitingCount(live) > 0) {
      return { delivered: 'queued', reason: "it waits for the user's answer" }
    }
    if (!live.turn || live.turn.ended) {
      if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        if (!stillPending) return { delivered: 'sent' }
      }
      // Keep the urgent message first if the ending turn resolves as cancelled.
      live.sendNextInterSession = true
      const reason = priorReason ?? 'its turn was ending'
      this.host.deps.diagnostics.log(
        'warn',
        `Could not send ${label} message now on ${live.id}: ${reason}`,
      )
      return { delivered: 'queued', reason }
    }
    live.sendNextInterSession = true
    try {
      await this.host.cancel(live.id, { byUser: false })
      return { delivered: 'interrupted' }
    } catch (error) {
      live.sendNextInterSession = false
      const reason = (error as Error).message
      this.host.deps.diagnostics.log('warn', `Could not send ${label} message now: ${reason}`)
      return { delivered: 'queued', reason }
    }
  }
}
