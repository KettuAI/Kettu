// Tracks deferred final completion reports for child sessions whose turn ended while not idle.

import type { LastTurn } from '@shared/agent-host'
import type { ReportPendingWork } from '@shared/host-dispatch'
import { sanitizeSessionEndedFailure, type SessionEndedFailure } from '@shared/session-failure'
import type { FromSession, Patch, StopReason } from '@shared/thread'
import { reportText } from '../session-tools/reports'
import type { SessionRecord } from '../storage'
import type { Live, Turn } from './live'
import { delegatedWorkCallerOf } from './turn-end-attention'

/**
 * Delay before reporting an idle `waitingBackground` reply segment to parent callers when the
 * underlying agent prompt stays open without active background work.
 */
export const WAITING_BACKGROUND_REPORT_MS = 30_000

/** A caller that received a "not idle" report and awaits one final idle/terminal notification. */
export interface PendingIdleReport {
  starterId: string
  entryId: string
  round?: number
  pos?: number
  at: number
}

/** Parses persisted `pendingIdleReports` on a SessionRecord, dropping malformed entries. */
export function parsePendingIdleReports(value: unknown): {
  pendingIdleReports?: PendingIdleReport[]
} {
  if (!Array.isArray(value) || value.length === 0) return {}
  const byStarter = new Map<string, PendingIdleReport>()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (typeof item.starterId !== 'string' || item.starterId.length === 0) continue
    if (typeof item.entryId !== 'string' || item.entryId.length === 0) continue
    if (typeof item.at !== 'number' || !Number.isFinite(item.at)) continue
    const round =
      typeof item.round === 'number' && Number.isSafeInteger(item.round) && item.round >= 1
        ? item.round
        : undefined
    const pos =
      typeof item.pos === 'number' && Number.isSafeInteger(item.pos) && item.pos >= 0
        ? item.pos
        : undefined
    byStarter.set(item.starterId, {
      starterId: item.starterId,
      entryId: item.entryId,
      ...(round !== undefined ? { round } : {}),
      ...(pos !== undefined ? { pos } : {}),
      at: item.at,
    })
  }
  const pendingIdleReports = [...byStarter.values()]
  return pendingIdleReports.length > 0 ? { pendingIdleReports } : {}
}

export interface IdleReportHost {
  syncQueue(live: Live): void
  stopped(): boolean
  now(): number
  getLive(sessionId: string): Live | undefined
  getRecord(sessionId: string): SessionRecord | undefined
  allRecords(): Iterable<SessionRecord>
  agentName(sessionId: string): string
  toolName(sessionId: string): string
  stopEpochOf(sessionId: string): number
  reportableCallerOf(live: Live, entryId: string): { starterId: string; senderKey: string } | null
  turnRoundOf(live: Live, entryId: string): number | undefined
  pendingWorkOf(sessionId: string): ReportPendingWork | null
  hasActiveBackgroundWorkForWait?(live: Live): boolean
  hasImmediateFollowUp?(live: Live): boolean
  blockingWaitingCount?(live: Live): number
  hasOwedReports?(sessionId: string): boolean
  oweReport(starterId: string): () => void
  deliverReport(
    starterId: string,
    text: string,
    from: FromSession,
    isStillValid: () => boolean,
    releaseOwed?: () => void,
  ): Promise<boolean>
  onReportDropped?(starterId: string): void
  saveRecord(sessionId: string, writeNow?: boolean): void
  logWarn(message: string): void
}

function outcomeFromRecord(
  record: SessionRecord,
  live: Live | undefined,
  now: number,
): { stopReason: StopReason | null; failure: SessionEndedFailure | null } {
  const status = live?.thread.session.status
  const lastTurn: LastTurn | undefined = record.lastTurn
  if (
    status === 'failed' ||
    status === 'auth_required' ||
    lastTurn?.reason === 'failed' ||
    lastTurn?.reason === 'limit'
  ) {
    const failure =
      lastTurn?.failureReason !== undefined
        ? sanitizeSessionEndedFailure(
            { reason: lastTurn.failureReason, retryAt: lastTurn.retryAt },
            now,
          )
        : null
    return { stopReason: null, failure }
  }
  if (lastTurn?.reason === 'cancelled') return { stopReason: 'cancelled', failure: null }
  if (
    lastTurn?.reason === 'max_tokens' ||
    lastTurn?.reason === 'max_turn_requests' ||
    lastTurn?.reason === 'refusal'
  ) {
    return { stopReason: lastTurn.reason, failure: null }
  }
  return { stopReason: 'end_turn', failure: null }
}

/**
 * Coordinates immediate turn-end reports and deferred final idle reports so each dispatch
 * delivers at most one "not idle" warning followed by one final normal or terminal report.
 */
export class IdleReportController {
  private readonly checkingIdle = new Set<string>()
  private readonly waitingTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly host: IdleReportHost) {}

  /**
   * Resolves ordered, sender-deduplicated local report targets for `turn`, keeping the latest
   * eligible entry per `(hostId, sessionId)` sender and ordering `startedBy` first when present.
   */
  turnReportTargets(live: Live, turn: Turn): Array<{ starterId: string; entryId: string }> {
    const candidates: string[] = []
    if (turn.entryId !== null && !turn.reportEntryIds?.includes(turn.entryId)) {
      candidates.push(turn.entryId)
    }
    if (turn.reportEntryIds) candidates.push(...turn.reportEntryIds)
    if (candidates.length === 0) return []

    const bySender = new Map<string, { starterId: string; entryId: string }>()
    for (const entryId of candidates) {
      const target = this.host.reportableCallerOf(live, entryId)
      if (!target) continue
      bySender.set(target.senderKey, { starterId: target.starterId, entryId })
    }
    if (bySender.size === 0) return []

    const targets = [...bySender.values()]
    const startedBy = live.record.startedBy
    if (startedBy && targets.length > 1) {
      const idx = targets.findIndex((target) => target.starterId === startedBy)
      if (idx > 0) {
        const [starter] = targets.splice(idx, 1)
        targets.unshift(starter!)
      }
    }
    return targets
  }

  /**
   * Schedules a delayed `end_turn` report when a running turn settles into `waitingBackground`
   * with output, no immediate follow-up, and no active background work, so callers are not stuck
   * waiting forever if the agent never resolves `session/prompt`.
   */
  scheduleWaitingReport(
    live: Live,
    turn: Turn | null,
    options: {
      hadSegmentOutput: boolean
      hadAutoCompact: boolean
      hasImmediateFollowUp: boolean
    },
  ): void {
    this.cancelWaitingReport(live.id)
    if (this.host.stopped() || live.closing || live.removing) return
    if (!turn || turn.ended || turn.suppressReport || turn.cancelRequested || turn.reportedByWait) {
      return
    }
    if (!options.hadSegmentOutput || options.hadAutoCompact || options.hasImmediateFollowUp) return
    if (this.host.hasActiveBackgroundWorkForWait?.(live)) return
    const hasTargets = this.unreportedTargets(live, turn).length > 0
    const hasDeferred = (live.record.pendingIdleReports?.length ?? 0) > 0
    if (!hasTargets && !hasDeferred) return
    const sessionId = live.id
    const timer = setTimeout(() => {
      if (this.waitingTimers.get(sessionId) !== timer) return
      this.waitingTimers.delete(sessionId)
      this.fireWaitingReport(sessionId, live, turn)
    }, WAITING_BACKGROUND_REPORT_MS)
    this.waitingTimers.set(sessionId, timer)
  }

  /** Cancels any pending delayed waiting-background report timer for `sessionId`. */
  cancelWaitingReport(sessionId: string): void {
    const timer = this.waitingTimers.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.waitingTimers.delete(sessionId)
  }

  /** Clears all waiting-background report timers on host shutdown. */
  shutdown(): void {
    for (const timer of this.waitingTimers.values()) clearTimeout(timer)
    this.waitingTimers.clear()
  }

  /**
   * Records that new non-user turn output arrived; if the turn had left `waitingBackground`
   * spontaneously after an earlier waiting report, allow the new reply segment to report again.
   */
  noteTurnOutput(turn: Turn, patch: Patch): void {
    if (patch.op === 'entry.add' && patch.entry.kind === 'user') return
    if (turn.waitSpontaneousWake) {
      turn.waitSpontaneousWake = false
      turn.waitReported?.clear()
    }
  }

  private unreportedTargets(live: Live, turn: Turn): Array<{ starterId: string; entryId: string }> {
    const targets = this.turnReportTargets(live, turn)
    if (!turn.waitReported || turn.waitReported.size === 0) return targets
    return targets.filter((target) => turn.waitReported!.get(target.starterId) !== target.entryId)
  }

  private fireWaitingReport(sessionId: string, expectedLive: Live, turn: Turn): void {
    if (this.host.stopped()) return
    const live = this.host.getLive(sessionId)
    if (!live || live !== expectedLive || live.closing || live.removing) return
    if (live.turn !== turn || turn.ended || turn.suppressReport || turn.cancelRequested) return
    if (turn.reportedByWait) return
    if (
      live.thread.session.status !== 'running' ||
      live.thread.session.waitingBackground !== true
    ) {
      return
    }
    if (live.autoSteering || live.deliveringInterSession || live.steeringInFlight.size > 0) return
    if ((this.host.blockingWaitingCount?.(live) ?? 0) > 0) return
    if (this.host.hasImmediateFollowUp?.(live)) return
    if (this.host.hasActiveBackgroundWorkForWait?.(live)) return
    turn.reportedByWait = true
    this.reportTurn(live, turn, 'end_turn', null, { fromWaitingBackground: true })
  }

  /**
   * Delivers turn-end reports for `turn` and settles any deferred idle waiters once the session
   * becomes truly idle or reaches a terminal failure/cancellation outcome.
   */
  reportTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    failure: SessionEndedFailure | null = null,
    options?: { fromWaitingBackground?: boolean },
  ): void {
    this.cancelWaitingReport(live.id)
    if (turn.suppressReport || this.host.stopped() || live.closing) return
    const fromWaitingBackground = options?.fromWaitingBackground === true
    const targets = this.unreportedTargets(live, turn)
    const targetStarterIds = new Set(targets.map((target) => target.starterId))
    const deferredCandidates = (live.record.pendingIdleReports ?? []).filter(
      (item) => !targetStarterIds.has(item.starterId),
    )
    if (targets.length === 0 && deferredCandidates.length === 0) {
      this.checkAncestors(live.id)
      return
    }
    // Those told that it failed also hear how it ended, once it is sent again or carried on.
    if (stopReason === null) {
      const own = turn.entryId === null ? [] : [turn.entryId]
      const told = [...targets, ...deferredCandidates].map((item) => item.entryId)
      const before = live.record.failedReports ?? []
      live.record.failedReports = [...new Set([...before, ...own, ...told])]
    } else if (live.record.failedReports) {
      delete live.record.failedReports
      this.host.saveRecord(live.id)
    }
    if (fromWaitingBackground && targets.length > 0) {
      const reported = (turn.waitReported ??= new Map())
      for (const { starterId, entryId } of targets) reported.set(starterId, entryId)
    }

    const agent = this.host.agentName(live.id)
    const completedAt = this.host.now()
    const endedFailure =
      stopReason === null ? sanitizeSessionEndedFailure(failure, completedAt) : null
    const stopEpoch = this.host.stopEpochOf(live.id)
    const isStillValid = (): boolean => this.host.stopEpochOf(live.id) === stopEpoch

    const planned = targets.map(({ starterId, entryId }) => {
      const round = this.host.turnRoundOf(live, entryId)
      const pos = live.positions.get(entryId)
      const settle = this.host.oweReport(starterId)
      const from = this.buildFrom(live.id, agent, stopReason, completedAt, {
        entryId,
        round,
        pos,
        endedFailure,
      })
      return { starterId, entryId, round, pos, from, settle }
    })

    const deferredOwed = deferredCandidates.map((item) => ({
      item,
      settle: this.host.oweReport(item.starterId),
    }))

    queueMicrotask(() => {
      if (!isStillValid() || this.host.stopped()) {
        const droppedStarters = new Set<string>()
        for (const { starterId, settle } of planned) {
          settle()
          droppedStarters.add(starterId)
        }
        for (const { item, settle } of deferredOwed) {
          settle()
          droppedStarters.add(item.starterId)
        }
        if (!this.host.stopped()) {
          for (const starterId of droppedStarters) this.host.onReportDropped?.(starterId)
        }
        return
      }
      const currentLive = this.host.getLive(live.id)
      const currentRecord = currentLive?.record ?? this.host.getRecord(live.id)
      const pendingWork = currentRecord ? this.host.pendingWorkOf(live.id) : null
      const activeTurn =
        currentLive !== undefined && (currentLive.turn !== null || currentLive.agentTurn)

      if (currentRecord && planned.length > 0) {
        let changed = false
        for (const item of planned) {
          if (pendingWork !== null) {
            changed =
              this.upsertPending(currentRecord, {
                starterId: item.starterId,
                entryId: item.entryId,
                ...(item.round !== undefined ? { round: item.round } : {}),
                ...(item.pos !== undefined ? { pos: item.pos } : {}),
                at: completedAt,
              }) || changed
          } else {
            changed = this.removePending(currentRecord, item.starterId) || changed
          }
        }
        if (changed) this.host.saveRecord(live.id)
      }

      for (const { starterId, round, from, settle } of planned) {
        const text = reportText(agent, live.id, stopReason, round, endedFailure, { pendingWork })
        this.sendOne(starterId, text, from, isStillValid, settle)
      }

      const terminalOutcome = stopReason === null || stopReason === 'cancelled'
      const waitingIdle =
        fromWaitingBackground &&
        currentLive !== undefined &&
        currentLive.turn === turn &&
        !turn.ended &&
        currentLive.thread.session.waitingBackground === true &&
        !(this.host.hasActiveBackgroundWorkForWait?.(currentLive) ?? false)
      const shouldSettleDeferred =
        currentRecord !== undefined &&
        ((pendingWork === null && (!activeTurn || waitingIdle)) || terminalOutcome)

      if (shouldSettleDeferred && deferredOwed.length > 0) {
        const deferredToDeliver: Array<{ item: PendingIdleReport; settle: () => void }> = []
        let removedAny = false
        for (const entry of deferredOwed) {
          const present = this.removePending(currentRecord, entry.item.starterId)
          if (present) {
            removedAny = true
            deferredToDeliver.push(entry)
          } else {
            entry.settle()
          }
        }
        if (removedAny) this.host.saveRecord(live.id)
        const finalPending = pendingWork === null ? null : pendingWork
        for (const { item, settle } of deferredToDeliver) {
          const from = this.buildFrom(live.id, agent, stopReason, completedAt, {
            entryId: item.entryId,
            round: item.round,
            pos: item.pos,
            endedFailure,
          })
          const text = reportText(agent, live.id, stopReason, item.round, endedFailure, {
            pendingWork: finalPending,
          })
          this.sendOne(item.starterId, text, from, isStillValid, settle)
        }
      } else {
        for (const { settle } of deferredOwed) settle()
      }

      this.checkAncestors(live.id)
    })
  }

  /**
   * Schedules a microtask check to flush deferred idle reports if `sessionId` became truly idle
   * outside a turn end (for example, background work or waiting requests resolved silently).
   */
  scheduleIdleCheck(sessionId: string): void {
    if (this.host.stopped() || this.checkingIdle.has(sessionId)) return
    const record = this.host.getLive(sessionId)?.record ?? this.host.getRecord(sessionId)
    if (!record?.pendingIdleReports?.length) return
    this.checkingIdle.add(sessionId)
    queueMicrotask(() => {
      this.checkingIdle.delete(sessionId)
      if (this.host.stopped()) return
      const live = this.host.getLive(sessionId)
      const current = live?.record ?? this.host.getRecord(sessionId)
      if (!current?.pendingIdleReports?.length) return
      if (live && (live.closing || live.replaying)) return
      const waitingIdle =
        live !== undefined &&
        live.turn !== null &&
        !live.turn.ended &&
        live.turn.reportedByWait === true &&
        live.thread.session.waitingBackground === true &&
        !live.autoSteering &&
        !live.deliveringInterSession &&
        live.steeringInFlight.size === 0 &&
        !(this.host.hasActiveBackgroundWorkForWait?.(live) ?? false) &&
        !(this.host.hasImmediateFollowUp?.(live) ?? false) &&
        !(this.host.hasOwedReports?.(sessionId) ?? false)
      if (
        live &&
        ((live.turn !== null && !waitingIdle) ||
          live.agentTurn ||
          live.first !== null ||
          live.heldFirst !== null)
      ) {
        return
      }
      if (this.host.pendingWorkOf(sessionId) !== null) return
      const { stopReason, failure } = waitingIdle
        ? { stopReason: 'end_turn' as const, failure: null }
        : outcomeFromRecord(current, live, this.host.now())
      this.flush(sessionId, stopReason, failure)
      this.checkAncestors(sessionId)
    })
  }

  /** Checks ancestor sessions in case this child becoming idle cleared their descendant turns. */
  checkAncestors(sessionId: string): void {
    const seen = new Set<string>([sessionId])
    let current = this.host.getLive(sessionId)?.record ?? this.host.getRecord(sessionId)
    while (current) {
      const nextId = current.startedBy ?? current.parentId
      if (!nextId || seen.has(nextId)) break
      seen.add(nextId)
      this.scheduleIdleCheck(nextId)
      current = this.host.getLive(nextId)?.record ?? this.host.getRecord(nextId)
    }
  }

  /**
   * Synchronously clears and delivers all pending idle reports for `sessionId` with the given
   * final outcome so archive, delete, agent crash, or startup recovery never drops or duplicates.
   */
  flush(
    sessionId: string,
    stopReason: StopReason | null,
    failure: SessionEndedFailure | null = null,
    options?: { excludeStarterId?: string; writeNow?: boolean },
  ): void {
    this.cancelWaitingReport(sessionId)
    if (this.host.stopped()) return
    const record = this.host.getLive(sessionId)?.record ?? this.host.getRecord(sessionId)
    const items = record?.pendingIdleReports
    if (!record || !items || items.length === 0) return

    delete record.pendingIdleReports
    this.host.saveRecord(sessionId, options?.writeNow)

    const remaining = options?.excludeStarterId
      ? items.filter((item) => item.starterId !== options.excludeStarterId)
      : items
    if (remaining.length === 0) return

    const agent = this.host.agentName(sessionId)
    const completedAt = this.host.now()
    const endedFailure =
      stopReason === null ? sanitizeSessionEndedFailure(failure, completedAt) : null
    const stopEpoch = this.host.stopEpochOf(sessionId)
    const isStillValid = (): boolean => this.host.stopEpochOf(sessionId) === stopEpoch

    for (const item of remaining) {
      const settle = this.host.oweReport(item.starterId)
      const from = this.buildFrom(sessionId, agent, stopReason, completedAt, {
        entryId: item.entryId,
        round: item.round,
        pos: item.pos,
        endedFailure,
      })
      const text = reportText(agent, sessionId, stopReason, item.round, endedFailure, {
        pendingWork: null,
      })
      this.sendOne(item.starterId, text, from, isStillValid, settle)
    }
  }

  interruptWork(
    sessionId: string,
    why: StopReason | 'close' | 'stop' | null,
    finished?: Turn,
    batch?: ReadonlySet<string>,
    dropped?: Live['pendingInterSession'],
  ): void {
    const live = this.host.getLive(sessionId)
    if (this.host.stopped()) return
    const pending = (live?.record ?? this.host.getRecord(sessionId))?.pendingIdleReports ?? []
    if (why === 'close') this.clearForStop(sessionId)
    const { turn, pendingInterSession: queue = [] } = live ?? {}
    const stopReason = batch || why === 'cancelled' ? ('cancelled' as const) : null
    const waiting = new Map<string, Partial<PendingIdleReport>>()
    for (const item of dropped ?? [...queue, live?.startingBotPrompt]) {
      const id = delegatedWorkCallerOf(item?.from, sessionId)
      if (!item || !id || this.host.getRecord(id)?.origin !== 'bot_work') continue
      waiting.set(id, {})
      if (!dropped && why !== 'stop' && queue.includes(item)) queue.splice(queue.indexOf(item), 1)
    }
    if (!dropped) delete live?.startingBotPrompt
    if (live && !dropped && why !== 'stop' && waiting.size) this.host.syncQueue(live)
    if (live && batch && turn && !turn.ended && !turn.suppressReport) {
      turn.suppressReport = true
      for (const t of this.unreportedTargets(live, turn)) waiting.set(t.starterId, {})
    }
    if (live && finished && !finished.suppressReport)
      for (const target of this.unreportedTargets(live, finished)) waiting.delete(target.starterId)
    for (const item of pending) waiting.set(item.starterId, item)
    for (const [id, { entryId, round, pos }] of waiting) {
      if (batch?.has(id) || (entryId && !batch)) continue
      if ((!entryId || why !== 'close') && this.host.getRecord(id)?.origin !== 'bot_work') continue
      const agent = this.host.agentName(sessionId)
      const ended = { agent, stopReason, completedAt: this.host.now(), entryId, round, pos }
      const from = { sessionId, title: this.host.toolName(sessionId), ended }
      const epoch = this.host.stopEpochOf(id)
      const valid = () => this.host.stopEpochOf(id) === epoch
      const text = reportText(agent, sessionId, stopReason, round)
      this.sendOne(id, text, from, valid, this.host.oweReport(id))
    }
  }

  /** Clears pending idle reports when a session is stopped via `stop_session`. */
  clearForStop(sessionId: string, callerSessionId?: string): void {
    this.cancelWaitingReport(sessionId)
    const record = this.host.getLive(sessionId)?.record ?? this.host.getRecord(sessionId)
    if (!record?.pendingIdleReports?.length) return
    if (callerSessionId !== undefined) {
      this.flush(sessionId, 'cancelled', null, {
        excludeStarterId: callerSessionId,
        writeNow: true,
      })
      return
    }
    delete record.pendingIdleReports
    this.host.saveRecord(sessionId, true)
  }

  /** Delivers one final cancelled notification for persisted pending idle reports after restart. */
  flushAllOnStartup(): void {
    if (this.host.stopped()) return
    for (const record of [...this.host.allRecords()]) {
      if (!record.pendingIdleReports?.length) continue
      const live = this.host.getLive(record.id)
      if (live && (live.turn !== null || live.agentTurn)) continue
      this.flush(record.id, 'cancelled', null, { writeNow: true })
    }
  }

  private upsertPending(record: SessionRecord, next: PendingIdleReport): boolean {
    const list = record.pendingIdleReports ? [...record.pendingIdleReports] : []
    const idx = list.findIndex((item) => item.starterId === next.starterId)
    if (idx >= 0) list[idx] = next
    else list.push(next)
    record.pendingIdleReports = list
    return true
  }

  private removePending(record: SessionRecord, starterId: string): boolean {
    const list = record.pendingIdleReports
    if (!list || list.length === 0) return false
    const next = list.filter((item) => item.starterId !== starterId)
    if (next.length === list.length) return false
    if (next.length > 0) record.pendingIdleReports = next
    else delete record.pendingIdleReports
    return true
  }

  private buildFrom(
    sessionId: string,
    agent: string,
    stopReason: StopReason | null,
    completedAt: number,
    meta: {
      entryId: string
      round?: number
      pos?: number
      endedFailure: SessionEndedFailure | null
    },
  ): FromSession {
    return {
      sessionId,
      title: this.host.toolName(sessionId),
      ended: {
        agent,
        stopReason,
        ...(meta.round !== undefined ? { round: meta.round } : {}),
        completedAt,
        entryId: meta.entryId,
        ...(meta.pos !== undefined ? { pos: meta.pos } : {}),
        ...(meta.endedFailure
          ? {
              failureReason: meta.endedFailure.reason,
              ...(meta.endedFailure.retryAt !== undefined
                ? { retryAt: meta.endedFailure.retryAt }
                : {}),
            }
          : {}),
      },
    }
  }

  private sendOne(
    starterId: string,
    text: string,
    from: FromSession,
    isStillValid: () => boolean,
    settle: () => void,
  ): void {
    void this.host
      .deliverReport(starterId, text, from, isStillValid, settle)
      .catch((error: unknown) => {
        this.host.logWarn(`Could not report to session ${starterId}: ${(error as Error).message}`)
      })
      .finally(settle)
  }
}
