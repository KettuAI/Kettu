// Reporting back to the session that asked for the work.

import type { ReportPendingWork } from '@shared/host-dispatch'
import { randomUUID } from 'node:crypto'
import type { Patch, QueuedPrompt, StopReason, FromSession, ThreadEntry } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import {
  type SessionEndedFailure,
  type SessionFailureReason,
  sanitizeSessionEndedFailure,
} from '@shared/session-failure'
import { crossHostReportText } from '../session-tools/reports'
import type { IdleReportController } from './idle-reports'
import type { SessionRecord } from '../storage'
import type { Live, TurnSender, Turn } from './live'
import type { SessionManagerDeps } from './deps'
import { PAUSED } from './constants'

/** What it needs of the session manager. */
export interface WorkReportsHost {
  readonly deps: SessionManagerDeps
  readonly idleReports: IdleReportController
  readonly reportsOwed: Map<string, number>
  goesOnAfterRestart(live: Live): boolean
  readonly live: Map<string, Live>
  readonly releasing: Map<string, Promise<void>>
  readonly closing: Map<string, Promise<void>>
  readonly now: () => number
  readonly records: Map<string, SessionRecord>
  readonly reportsSent: Map<string, number>
  touch(sessionId: string): void
  refreshRelease(from: Live): void
  teardownOver(sessionId: string): string | null
  teardownEnd(sessionId: string): Promise<void>
  stopped(): boolean
  has(sessionId: string): boolean
  isArchived(record: SessionRecord): boolean
  recordOf(sessionId: string): SessionRecord
  revive(sessionId: string): Promise<Live>
  isLiveCurrent(sessionId: string, live: Live): boolean
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean
  updateBadge(): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  enqueueInterSession(live: Live, queued: QueuedPrompt, front?: boolean): void
  scheduleInterSessionDelivery(live: Live, immediate?: boolean): void
}

/** Tells the asking session how a turn ended. */
export class WorkReports {
  constructor(private readonly host: WorkReportsHost) {}

  acceptsReports(record: SessionRecord): boolean {
    if (record.origin !== 'bot_work') return true
    const live = this.host.live.get(record.id)
    const continuing =
      live && (live.turn || live.handoffSendNext || this.host.goesOnAfterRestart(live))
    if (record.lastTurn?.reason === 'cancelled' && !continuing) return false
    const { deps } = this.host
    const unfinished = deps.botWorkHasUnfinishedRequest ?? deps.botWorkHasActiveRequest
    return record.bot?.homeHostId != null || unfinished?.(record.id) !== false
  }

  /**
   * Resolves the local caller session that should receive a turn-end completion report for
   * `entryId`, or null when the entry is ineligible or guarded against local reporting.
   */
  reportableCallerOf(live: Live, entryId: string): { starterId: string; senderKey: string } | null {
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'user' || !entry.from) return null
    // Never report back for a turn woken by a completion report, avoiding ping-pong loops.
    if (entry.from.ended !== undefined) return null
    // Cross-host messages are reported by the origin host's SessionDispatcher, not locally.
    if (entry.from.hostId) return null
    // Synthetic Kettu event entries (inbox answers, decision/file-access prompts) never report.
    if (entry.from.event !== undefined) return null
    const starterId = entry.from.sessionId
    if (!starterId || starterId === live.id) return null
    if (entry.from.report === false) return null
    if (
      live.record.origin === 'bot_work' &&
      (this.host.deps.botWorkReportsTo?.(live.id, starterId) ||
        (live.record.bot?.botId !== undefined &&
          entry.from.bot?.id === live.record.bot.botId &&
          this.host.records.get(starterId)?.origin !== 'bot_work'))
    ) {
      return null
    }
    return {
      starterId,
      senderKey: `${entry.from.hostId ?? ''}\0${starterId}`,
    }
  }

  turnReportTargets(live: Live, turn: Turn): Array<{ starterId: string; entryId: string }> {
    return this.host.idleReports.turnReportTargets(live, turn)
  }

  reportTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    failure: SessionEndedFailure | null = null,
  ): void {
    this.host.idleReports.reportTurn(live, turn, stopReason, failure)
  }

  /**
   * Counts a report on its way to a session, whose agent is kept until the returned function says
   * the report was queued there or given up.
   */
  oweReport(sessionId: string): () => void {
    this.host.reportsOwed.set(sessionId, (this.host.reportsOwed.get(sessionId) ?? 0) + 1)
    let settled = false
    return () => {
      if (settled) return
      settled = true
      const owed = (this.host.reportsOwed.get(sessionId) ?? 1) - 1
      if (owed > 0) this.host.reportsOwed.set(sessionId, owed)
      else this.host.reportsOwed.delete(sessionId)
      this.host.touch(sessionId)
      const live = this.host.live.get(sessionId)
      if (live) this.host.refreshRelease(live)
    }
  }

  /**
   * Hands the live session to `put`, brought back when it is not live. One being closed is opened
   * again once that is done, unless it was archived or deleted. Returns false, with a log line,
   * when the report has nowhere to go; throws when the session cannot be brought back.
   */
  private async putReport(sessionId: string, put: (live: Live) => boolean): Promise<boolean> {
    const settle = this.oweReport(sessionId)
    try {
      for (;;) {
        // An archived session is marked so only after its close, and must not come back between.
        const teardown = this.host.teardownOver(sessionId)
        if (teardown !== null) {
          await this.host.teardownEnd(teardown)
          continue
        }
        if (this.host.stopped()) return this.reportDropped(sessionId, 'the host is stopping')
        if (!this.host.has(sessionId)) return this.reportDropped(sessionId, 'it was deleted')
        if (this.host.isArchived(this.host.recordOf(sessionId))) {
          return this.reportDropped(sessionId, 'it is archived')
        }
        const live = await this.host.revive(sessionId)
        if (this.host.teardownOver(sessionId) !== null) continue
        // `put` runs in the same tick as this check, so no close comes between them.
        if (this.host.isLiveCurrent(sessionId, live)) return put(live)
        if (
          this.host.live.get(sessionId) === live &&
          !this.host.releasing.has(sessionId) &&
          !this.host.closing.has(sessionId)
        ) {
          return this.reportDropped(sessionId, 'it is closing')
        }
      }
    } finally {
      settle()
    }
  }

  private reportDropped(sessionId: string, why: string): false {
    this.host.deps.diagnostics.log('warn', `Dropped a report to session ${sessionId}: ${why}`)
    return false
  }

  /** Delivers a structured cross-host completion or failure report to the local origin session. */
  async deliverCrossHostReport(params: {
    originSessionId: string
    targetHostId: string
    targetHostName: string
    targetSessionId: string
    targetTitle: string
    targetAgentName: string
    stopReason: StopReason | null
    round: number
    failureReason?: SessionFailureReason
    retryAt?: number
    pendingWork?: ReportPendingWork | null
    outside?: boolean
  }): Promise<void> {
    const completedAt = this.host.now()
    const endedFailure =
      params.stopReason === null
        ? sanitizeSessionEndedFailure(
            { reason: params.failureReason, retryAt: params.retryAt },
            completedAt,
          )
        : null
    const text = crossHostReportText({
      targetAgentName: params.targetAgentName,
      targetSessionId: params.targetSessionId,
      targetHostId: params.targetHostId,
      targetHostName: params.targetHostName,
      stopReason: params.stopReason,
      round: params.round,
      failure: endedFailure,
      pendingWork: params.pendingWork,
    })
    const from: FromSession = {
      sessionId: params.targetSessionId,
      title: params.targetTitle,
      hostId: params.targetHostId,
      hostName: params.targetHostName,
      ...(params.outside ? { outside: true as const } : {}),
      ended: {
        agent: params.targetAgentName,
        stopReason: params.stopReason,
        round: params.round,
        completedAt,
        ...(endedFailure
          ? {
              failureReason: endedFailure.reason,
              ...(endedFailure.retryAt !== undefined ? { retryAt: endedFailure.retryAt } : {}),
            }
          : {}),
      },
    }
    await this.deliverReport(params.originSessionId, text, from)
  }

  /**
   * Delivers a finished workflow task's final step outcomes and replies back to the originating
   * session over the independent inter-session report channel.
   */
  async deliverWorkflowReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.deliverReport(sessionId, text, from)
  }

  /** Delivers the outcome of work handed to a Bot back to the session that handed it. */
  async deliverBotReport(sessionId: string, text: string, from: FromSession): Promise<boolean> {
    return this.deliverReport(sessionId, text, from)
  }

  /**
   * Shows a Bot's report in the session's thread without waking its agent, as when reports there
   * are paused: the user still sees how the work they handed out ended.
   */
  async showBotReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.putReport(sessionId, (live) => {
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.host.nextId(live),
        content: [{ type: 'text', text }],
        at: this.host.now(),
        from,
        shown: true,
      }
      this.host.emit(live, [{ op: 'entry.add', entry }])
      if (!this.host.inFrontForUnread(live.id, live.sender)) {
        live.unread = true
        this.host.updateBadge()
      }
      this.host.checkpoint(live)
      this.host.touch(live.id)
      return true
    }).catch((error: unknown) =>
      this.reportDropped(sessionId, `it did not open: ${(error as Error).message}`),
    )
  }

  notifyDroppedRoutineReport(sessionId: string): void {
    const target = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (target?.origin === 'routine') this.host.deps.routine?.current?.childWorkSettled?.(sessionId)
  }

  /**
   * Delivers a child-session completion report over the independent inter-session channel, never
   * mixing it into the user's composer queue or letting `queuePaused` freeze it. Multiple reports
   * arriving together are coalesced into a single turn or steering injection. An archived session
   * gets none, and exceeding the per-user-turn limit posts one notice and drops later reports.
   */
  async deliverReport(
    sessionId: string,
    text: string,
    from: FromSession,
    isStillValid?: () => boolean,
    releaseOwed?: () => void,
  ): Promise<boolean> {
    const notifyDropped = (): void => {
      releaseOwed?.()
      this.notifyDroppedRoutineReport(sessionId)
    }
    const target = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if ((target && !this.acceptsReports(target)) || (isStillValid && !isStillValid())) {
      notifyDropped()
      return false
    }
    const limitOf = (): number | null => this.host.deps.settings().startedSessions.reports
    // The notice already told the user that reports are paused.
    const pausedBefore = (): boolean =>
      this.host.reportsSent.get(sessionId) === PAUSED && limitOf() !== null
    if (pausedBefore()) {
      notifyDropped()
      return false
    }
    let delivered: boolean
    try {
      delivered = await this.putReport(sessionId, (live) => {
        if (!this.acceptsReports(live.record)) return false
        if ((isStillValid && !isStillValid()) || pausedBefore()) return false
        // Counted only here, so a report that never arrives uses up none of the limit.
        const reportLimit = limitOf()
        const rawSent = this.host.reportsSent.get(sessionId) ?? 0
        const sent = rawSent === PAUSED ? 0 : rawSent
        // A limit lowered below what already went pauses at the next report.
        if (reportLimit !== null && sent >= reportLimit) {
          this.host.reportsSent.set(sessionId, PAUSED)
          this.host.emit(live, [
            {
              op: 'entry.add',
              entry: {
                kind: 'notice',
                id: this.host.nextId(live),
                severity: 'info',
                title: t('notice.reportsPaused.title'),
                description: t('notice.reportsPaused.description', { count: sent }),
                cause: 'reports_paused',
                after: agentEntryBefore(live.thread),
              },
            },
          ])
          this.host.touch(live.id)
          return false
        }
        this.host.reportsSent.set(sessionId, sent + 1)
        this.host.enqueueInterSession(live, {
          id: randomUUID(),
          content: [{ type: 'text', text }],
          at: this.host.now(),
          from,
          interSessionKind: 'notification',
        })
        this.host.scheduleInterSessionDelivery(live)
        const { status } = live.thread.session
        if (status === 'failed' || status === 'auth_required') {
          this.host.deps.diagnostics.log(
            'warn',
            `A report to session ${sessionId} waits: the session could not start (${status})`,
          )
        }
        return true
      })
    } catch (error) {
      notifyDropped()
      throw error
    }
    if (!delivered) notifyDropped()
    return delivered
  }
}
