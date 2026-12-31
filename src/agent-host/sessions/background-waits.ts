// A turn that waits for work in the background.

import type { StopReason, SessionView, TokenTotals, ThreadEntry, Patch } from '@shared/thread'
import * as commentBatches from './comment-batches'
import { replySummary, changedFiles } from '../attention'
import { agentError } from '../agent-manager/errors'
import { t } from '../i18n'
import { isSleepToolEntry } from '../interruptible-wait'
import type { SessionEndedFailure } from '@shared/session-failure'
import type { IdleReportController } from './idle-reports'
import type { StepSendDelivery } from '../workflow/engine'
import type { SessionRecord } from '../storage'
import type { TurnUsage } from '@shared/turn-usage'
import { type Live, type Turn, type SteerOutcome, resetWaitSegment } from './live'
import type { SessionManagerDeps } from './deps'
import { knownUsed } from './usage-values'
import { segmentEnd } from './round-breaks'
import {
  type AutoArchiveSessionHost,
  emitTurnEndedAttention as emitNormalTurnEndedAttention,
} from './auto-archive'
import type { UpdateResume } from './update-resume'
import type { Subagents } from './subagents'
import type { StallWatch } from './stall-watch'
import type { AutoFixTurns } from './autofix-turns'
import type { ContextCompaction } from './context-compaction'

/** What it needs of the session manager. */
export interface BackgroundWaitsHost {
  readonly now: () => number
  readonly compactions: ContextCompaction
  readonly autoFixTurns: AutoFixTurns
  readonly deps: SessionManagerDeps
  readonly stallWatch: StallWatch
  readonly idleReports: IdleReportController
  readonly updateResume: UpdateResume
  readonly live: Map<string, Live>
  readonly subagents: Subagents
  pauseQueue(live: Live): void
  failTurn(
    live: Live,
    turn: Turn,
    error: unknown,
    options?: { forceContextOverflow?: boolean; compactFailed?: boolean },
  ): void
  finishTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    usage?: TurnUsage | null,
    failure?: SessionEndedFailure | null,
    compactionError?: boolean,
  ): string | null
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
  reportRun(
    live: Live,
    result: {
      stopReason: StopReason | null
      error: { message: string; detail?: string } | null
      usage: TokenTotals | null
      turn: Turn | null
    },
  ): boolean
  reportStep(
    live: Live,
    turn?: Turn | null,
    cancelled?: boolean,
    error?: string | null,
    cancelledByUser?: boolean,
  ): boolean
  titleOf(live: Live): string
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  turnEntries(live: Live, turn: Turn): ThreadEntry[]
  cancelPreparingSteer(live: Live, itemId?: string, includeSending?: boolean): void
  steerItemWithOutcome(
    live: Live,
    itemId: string,
    byUser?: boolean,
    options?: { quickReply?: true },
  ): Promise<SteerOutcome>
  sendItemNow(live: Live, itemId: string): Promise<'steered' | 'interrupted' | 'queued'>
  maybeResumeInterSessionDelivery(live: Live): void
  canWakeInterruptible(live: Live): boolean
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  autoArchiveHost(): AutoArchiveSessionHost
  canAutoSteer(live: Live): boolean
  blockingWaitingCount(live: Live): number
  closeStreamingEntries(live: Live, flush?: boolean, now?: number): void
  waitingCountOf(live: Live, now?: number): number
  skipTurnEndUnread(live: Live, suppress: boolean): boolean
  shouldSuppressTurnEndedAttention(live: Live, turn: Turn, stopReason: StopReason): boolean
  shouldPrioritizeUserQueueOverInterSession(live: Live): boolean
  drainWaitingQueue(live: Live): Promise<void>
  scheduleInterSessionDelivery(live: Live, immediate?: boolean): void
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
}

/** Keeps a turn open while its background work runs, and wakes it. */
export class BackgroundWaits {
  constructor(private readonly host: BackgroundWaitsHost) {}

  /**
   * Unblocks a background-waiting session that cannot continue past 100% context: pauses the
   * queue, surfaces an actionable notice, and settles the wedged turn cleanly to `ready`.
   */
  settleWedgedOverflowWait(live: Live, error: unknown, compactFailed: boolean): void {
    this.host.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const connection = live.connection
      const acpSessionId = live.record.acpSessionId
      if (connection && acpSessionId) {
        void connection.cancel(acpSessionId).catch(() => {})
      }
      if (error !== null) {
        this.host.failTurn(live, turn, error, { forceContextOverflow: true, compactFailed })
        return
      }
      this.host.finishTurn(live, turn, 'end_turn')
      const now = this.host.now()
      const overflowTitle = t('notice.contextOverflow.title')
      this.host.compactions.emitContextOverflowNotice(live, { compactFailed })
      this.host.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: overflowTitle },
      })
      this.host.persist(live)
      this.host.touch(live.id)
      const routineTurn =
        this.host.reportRun(live, {
          stopReason: null,
          error: { message: overflowTitle },
          usage: null,
          turn,
        }) || this.host.reportStep(live, turn, false, overflowTitle)
      this.host.autoFixTurns.resolveAutoFixTurn(live.id, { ok: false, error: overflowTitle })
      if (!routineTurn) {
        this.host.deps.events.attention(live.id, 'error', this.host.titleOf(live), overflowTitle)
      }
      this.host.checkpoint(live)
      return
    }
    this.host.compactions.emitContextOverflowNotice(live, {
      compactFailed,
      detail: error ? agentError(error).message : null,
    })
    this.host.persist(live)
    this.host.touch(live.id)
  }

  /** Whether the running turn is in an interruptible wait (sleep tool or background wait). */
  hasInterruptibleWait(live: Live): boolean {
    if (live.thread.session.waitingBackground === true) return true
    if (live.interruptibleWaits.size > 0) return true
    if (!live.turn || live.turn.ended) return false
    return this.host.turnEntries(live, live.turn).some((entry) => isSleepToolEntry(entry))
  }

  hasQueuedWake(live: Live): boolean {
    return live.thread.session.queue.some(
      (item) => live.kettuQueued.get(item.id)?.wakeInterruptible === true,
    )
  }

  /** Drops any leading Kettu-queued items whose `due` predicate has turned false. */
  dropStaleKettuPrefix(live: Live): void {
    const { queue } = live.thread.session
    if (queue.length === 0) return
    const start = queue.findIndex((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
    const dropped = start === -1 ? queue : queue.slice(0, start)
    if (dropped.length === 0) return
    for (const item of dropped) {
      this.host.cancelPreparingSteer(live, item.id)
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    const kept = queue.slice(dropped.length)
    this.host.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
    this.host.persist(live)
    if (kept.length === 0) this.host.touch(live.id)
  }

  /** Removes a single queued item and notifies its drop hook when requested. */
  removeQueuedItem(live: Live, itemId: string, notifyDrop: boolean): void {
    const { queue } = live.thread.session
    const removed = queue.find((item) => item.id === itemId)
    if (!removed) return
    this.host.cancelPreparingSteer(live, itemId)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((item) => item.id !== itemId)
    this.host.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.host.persist(live)
    this.host.touch(live.id)
    if (notifyDrop) {
      meta?.onDropped?.()
      commentBatches.notifyDroppedCommentBatch(live.id, removed, this.host.deps.commentBatches)
    }
  }

  /**
   * Delivers a queued Kettu prompt into a running turn that is blocked only in an interruptible
   * wait: via steering when supported, otherwise by interrupting the sleep turn so `endTurn`
   * immediately drains the prompt as the next turn.
   */
  async wakeQueuedItem(live: Live, itemId: string, steerOnly: boolean): Promise<StepSendDelivery> {
    const meta = live.kettuQueued.get(itemId)
    if (meta?.due && !meta.due()) {
      this.removeQueuedItem(live, itemId, true)
      return 'dropped'
    }
    if (steerOnly) live.autoSteering = true
    else live.wakingInterruptible = true
    try {
      const supportsSteering = this.host.deps.agents.status(live.record.agentId).capabilities
        .steering
      if (supportsSteering) {
        const outcome = await this.host.steerItemWithOutcome(live, itemId)
        if (outcome === 'steered') return 'steered'
        if (outcome === 'cancelled') {
          return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'dropped'
        }
        if (meta?.due && !meta.due()) return 'dropped'
        return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
      }
      if (steerOnly) return 'queued'
      await this.host.sendItemNow(live, itemId)
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept Kettu message queued while waking interruptible wait: ${String(error)}`,
      )
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } finally {
      if (steerOnly) live.autoSteering = false
      else live.wakingInterruptible = false
      this.host.maybeResumeInterSessionDelivery(live)
    }
  }

  /** Wakes an active interruptible wait when a workflow handoff prompt is waiting at the front. */
  async drainInterruptibleWait(live: Live): Promise<void> {
    if (!this.host.canWakeInterruptible(live)) return
    this.dropStaleKettuPrefix(live)
    const next = live.thread.session.queue[0]
    if (!next || live.kettuQueued.get(next.id)?.wakeInterruptible !== true) return
    await this.wakeQueuedItem(live, next.id, false)
  }

  /** Closes the active reply segment with an `end_turn` marker before idling on background work. */
  emitWaitingTurnEnd(live: Live, turn: Turn, now: number): void {
    if (turn.settledByWait || !turn.hadOutput) return
    turn.settledByWait = true
    const id = this.host.nextId(live)
    turn.waitingTurnEndId = id
    this.host.emit(live, [segmentEnd(live, turn, id, now)])
  }

  /**
   * Whether `live` still has actively working Swarm workers, running subagents, or non-daemon
   * background tasks expected to finish and report back before the user reviews the reply.
   */
  hasActiveBackgroundWorkForWait(live: Live): boolean {
    const hasSwarm = Boolean(live.thread.session.swarm)
    if (
      live.thread.session.swarm?.members.some(
        (member) => member.role !== 'coordinator' && member.state === 'working',
      )
    ) {
      return true
    }
    if (this.host.workingSubagents(live).length > 0) return true
    let listedDaemonScheduled = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.daemon === true || task.schedule?.daemon === true) {
        if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') {
          listedDaemonScheduled++
        }
        continue
      }
      // Once all Swarm workers are idle, an unscheduled shell process (such as a preview dev server)
      // should not suppress the coordinator's delivery notification.
      if (hasSwarm && task.kind === 'shell' && !task.schedule) continue
      return true
    }
    return live.scheduled > listedDaemonScheduled
  }

  /** Emits the `turn-ended` attention event matching `endTurn` formatting and sound routing. */
  emitTurnEndedAttention(
    live: Live,
    stopReason: StopReason,
    reply: string | null,
    changed: number,
  ): void {
    emitNormalTurnEndedAttention(this.host.autoArchiveHost(), live, stopReason, reply, changed)
  }

  /** Whether a queued user or inter-session follow-up is about to steer out of `waitingBackground`. */
  hasImmediateFollowUp(live: Live): boolean {
    return (
      live.pendingInterSession.length > 0 ||
      (!live.thread.session.queuePaused &&
        live.thread.session.queue.length > 0 &&
        this.host.canAutoSteer(live))
    )
  }

  /** Updates whether this running turn is idle waiting on background tasks, sub-agents, or timers. */
  setWaitingBackground(live: Live, waiting: boolean): void {
    if (waiting) {
      if (
        !live.turn ||
        live.turn.ended ||
        live.thread.session.status !== 'running' ||
        this.host.blockingWaitingCount(live) > 0
      ) {
        return
      }
      this.host.closeStreamingEntries(live)
    }
    if ((live.thread.session.waitingBackground === true) === waiting) return
    const now = this.host.now()
    if (waiting) {
      const turn = live.turn && !live.turn.ended ? live.turn : null
      const hadSegmentOutput = turn?.hadOutput === true
      const hadAutoCompact = turn?.autoCompact !== undefined
      if (turn) {
        if (hadSegmentOutput) this.emitWaitingTurnEnd(live, turn, now)
        if (turn.autoCompact) turn.autoCompact = undefined
        this.host.stallWatch.disarmModelWait(turn)
      }
      this.host.update(live, {
        waitingBackground: true,
        modelWait: null,
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
      const hasImmediateFollowUp = this.hasImmediateFollowUp(live)
      this.host.idleReports.scheduleWaitingReport(live, turn, {
        hadSegmentOutput,
        hadAutoCompact,
        hasImmediateFollowUp,
      })
      const reply =
        turn !== null &&
        !turn.notifiedByWait &&
        hadSegmentOutput &&
        !hadAutoCompact &&
        !hasImmediateFollowUp &&
        live.record.origin !== 'subagent' &&
        live.record.origin !== 'routine' &&
        live.record.origin !== 'task' &&
        !this.hasActiveBackgroundWorkForWait(live)
          ? replySummary(live.thread)
          : null
      let suppressTurnEndUnread = false
      if (reply !== null && turn !== null) {
        turn.notifiedByWait = true
        const nowWaiting =
          this.host.waitingCountOf(live, now) + (this.host.deps.cards?.waiting(live.id) ?? 0) > 0
        suppressTurnEndUnread =
          turn.markReadOnEnd === true &&
          !nowWaiting &&
          !live.thread.session.error &&
          live.thread.session.status !== 'failed'
        if (this.host.skipTurnEndUnread(live, suppressTurnEndUnread)) {
          live.record.lastViewedAt = Math.max(
            now,
            live.thread.session.updatedAt,
            live.record.updatedAt,
          )
          live.unread = false
        } else {
          live.unread = true
        }
      }
      this.host.persist(live)
      this.host.touch(live.id)
      this.host.updateResume.syncRunningSnapshot()
      this.host.deps.agents.sessionActivityChanged?.(live.record.agentId)
      if (reply !== null) {
        if (suppressTurnEndUnread) this.host.deps.events.seen(live.id)
        else if (
          turn === null ||
          !this.host.shouldSuppressTurnEndedAttention(live, turn, 'end_turn')
        ) {
          this.emitTurnEndedAttention(live, 'end_turn', reply, changedFiles(live.thread))
        }
      }
      if (this.host.shouldPrioritizeUserQueueOverInterSession(live)) {
        void this.host.drainWaitingQueue(live)
      } else if (live.pendingInterSession.length > 0) {
        this.host.scheduleInterSessionDelivery(live, true)
      } else {
        void this.host.drainWaitingQueue(live)
      }
      return
    }
    // While auto-steering a follow-up out of waitingBackground, let `tryAutoSteer` / `steerItem`
    // emit the new user entry and clear `waitingBackground` in the same patch batch so clients
    // never see a running frame before the user message arrives.
    if (live.autoSteering || live.deliveringInterSession) return
    const activeTurn = live.turn !== null && !live.turn.ended
    if (activeTurn && live.turn) resetWaitSegment(live.turn, now, { spontaneous: true })
    this.host.update(live, {
      waitingBackground: false,
      modelWait: null,
      turnStartedAt: activeTurn ? now : null,
      turnStartUsed: activeTurn ? knownUsed(live.thread.session.usage) : null,
      updatedAt: now,
    })
    if (activeTurn && live.turn) {
      this.host.stallWatch.noteModelActivity(live, live.turn)
    }
    if (!activeTurn) {
      for (const desc of this.host.descendants(live.id, 'subagent')) {
        const child = this.host.live.get(desc.id)
        if (child) this.host.subagents.scheduleSubagentUnload(child)
      }
    }
    this.host.touch(live.id)
    this.host.updateResume.syncRunningSnapshot()
  }
}
