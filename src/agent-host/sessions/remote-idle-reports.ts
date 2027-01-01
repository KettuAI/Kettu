// Ordering and deferred idle-report tracking for cross-host dispatches.

import type { SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  ACTIVE_DISPATCH_STATUSES,
  summarizeReportPendingWork,
  type RemoteSessionInspect,
} from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import type { SessionEndedFailure } from '@shared/session-failure'
import type { SessionStatus, StopReason } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { classifyRemoteSessionFailure } from '../session-failure'

/** One cross-host dispatch in the ledger the host persists. */
export interface PersistedRemoteDispatch {
  id: string
  kind: 'agent' | 'manual'
  originSessionId: string
  targetHostId: string
  targetHostName: string
  targetHostPlatform?: Platform
  targetSessionId: string
  targetProjectPath: string | null
  targetProjectName: string | null
  targetAgentId: AgentId
  targetAgentName: string
  targetTitle: string
  report: boolean
  startedAt: number
  sawActive: boolean
  /** Target's last turn end before the dispatch, to tell a new turn of an existing session. */
  baseLastTurnAt: number | null
  /** Execution order among unsettled dispatches targeting the same remote session. */
  queueOrder?: number
  /** Head dispatch id whose running turn absorbed this steered follow-up. */
  steeredIntoDispatchId?: string
  /** True for an interrupted dispatch until the cancelled prior turn snapshot passes. */
  skipPriorCancel?: boolean
  /** Interrupted turn start timestamp, to detect a new turn if the cancel snapshot was dropped. */
  baseTurnStartedAt?: number | null
  settled: boolean
  settledAt?: number
  /** True after a "not idle" report was delivered and one final idle/terminal report is owed. */
  awaitingIdle?: boolean
  status: SessionStatus
  round: number
  /** Whether someone else's text set off the turn that sent it; absent before 0.1.97. */
  outside?: boolean
}

export function clampLine(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cutText(cleaned, maxChars - 1).trimEnd()}…`
}

export function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

export function isLocalHostRef(value: string | null | undefined, localName: string): boolean {
  if (value === undefined || value === null) return true
  const norm = value.trim().toLowerCase()
  if (norm === '' || norm === 'local' || norm === 'self' || norm === 'this') return true
  return localName.trim() !== '' && norm === localName.trim().toLowerCase()
}

export function dispatchRootId(id: string): string {
  return id.replace(/(?:-r\d+)+$/, '') || id
}

export function normalizedDispatchRound(round: number): number {
  return Number.isFinite(round) && round >= 1 ? Math.floor(round) : 1
}

export function maxTimestamp(...values: (number | null | undefined)[]): number | null {
  let max: number | null = null
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      max = max === null ? value : Math.max(max, value)
    }
  }
  return max
}

/** Ordered unsettled dispatches still waiting for their turn (excluding awaiting-idle watchers). */
export function orderedTurnDispatches(
  dispatches: Iterable<PersistedRemoteDispatch>,
  hostId: string,
  sessionId: string,
): PersistedRemoteDispatch[] {
  const entries: { item: PersistedRemoteDispatch; index: number }[] = []
  let index = 0
  for (const item of dispatches) {
    if (
      !item.settled &&
      !item.awaitingIdle &&
      item.targetHostId === hostId &&
      item.targetSessionId === sessionId
    ) {
      entries.push({ item, index })
    }
    index++
  }
  entries.sort((a, b) => {
    const aOrder = a.item.queueOrder
    const bOrder = b.item.queueOrder
    if (aOrder !== undefined && bOrder !== undefined && aOrder !== bOrder) {
      return aOrder - bOrder
    }
    if (aOrder === undefined && bOrder !== undefined) return -1
    if (aOrder !== undefined && bOrder === undefined) return 1
    if (a.item.startedAt !== b.item.startedAt) return a.item.startedAt - b.item.startedAt
    return a.index - b.index
  })
  return entries.map((entry) => entry.item)
}

/** Active head dispatch group for the remote session's currently running or next turn. */
export function activeTurnDispatchGroup(
  dispatches: Iterable<PersistedRemoteDispatch>,
  hostId: string,
  sessionId: string,
): PersistedRemoteDispatch[] {
  const ordered = orderedTurnDispatches(dispatches, hostId, sessionId)
  if (ordered.length === 0) return []
  const head = ordered[0]!
  const groupKey = head.steeredIntoDispatchId ?? head.id
  const active: PersistedRemoteDispatch[] = [head]
  for (let i = 1; i < ordered.length; i++) {
    const candidate = ordered[i]!
    if (candidate.steeredIntoDispatchId === groupKey) {
      active.push(candidate)
    }
  }
  return active
}

/** Assigns a queue order slot among open dispatches targeting `(hostId, sessionId)`. */
export function assignDispatchQueueOrder(
  dispatches: Iterable<PersistedRemoteDispatch>,
  hostId: string,
  sessionId: string,
  placement: 'tail' | 'after_head' | 'front' | 'with_head',
  headTarget?: PersistedRemoteDispatch,
): number {
  const all = [...dispatches]
  const existing = orderedTurnDispatches(all, hostId, sessionId)
  if (existing.length === 0) return 1

  if (placement === 'with_head' && headTarget && !headTarget.settled) {
    const active = activeTurnDispatchGroup(all, hostId, sessionId)
    const activeIds = new Set(active.map((item) => item.id))
    if (headTarget.queueOrder === undefined) {
      for (const item of active) item.queueOrder = 1
      let next = 2
      for (const item of existing) {
        if (!activeIds.has(item.id)) item.queueOrder = next++
      }
    }
    return headTarget.queueOrder ?? 1
  }

  if (placement === 'front') {
    let next = 2
    for (const item of existing) {
      item.queueOrder = next++
    }
    return 1
  }

  if (placement === 'after_head') {
    const active = activeTurnDispatchGroup(all, hostId, sessionId)
    const activeIds = new Set(active.map((item) => item.id))
    for (const item of active) item.queueOrder = 1
    let next = 3
    for (const item of existing) {
      if (!activeIds.has(item.id)) item.queueOrder = next++
    }
    return 2
  }

  let maxOrder = 0
  for (let i = 0; i < existing.length; i++) {
    const item = existing[i]!
    if (item.queueOrder === undefined) {
      item.queueOrder = Math.max(maxOrder + 1, i + 1)
    }
    if (item.queueOrder > maxOrder) maxOrder = item.queueOrder
  }
  return maxOrder + 1
}

/** Open dispatches that already sent a "not idle" report and await a final idle/terminal report. */
export function awaitingIdleDispatches(
  dispatches: Iterable<PersistedRemoteDispatch>,
  hostId: string,
  sessionId: string,
): PersistedRemoteDispatch[] {
  const out: PersistedRemoteDispatch[] = []
  for (const item of dispatches) {
    if (
      !item.settled &&
      item.awaitingIdle === true &&
      item.targetHostId === hostId &&
      item.targetSessionId === sessionId
    ) {
      out.push(item)
    }
  }
  return out
}

/**
 * Settles older `awaitingIdle` watchers from the same origin session once a newer dispatch to the
 * same remote session takes over or settles, preventing duplicate completion reports.
 */
export function supersedeAwaitingIdleForOrigin(
  dispatches: Iterable<PersistedRemoteDispatch>,
  originSessionId: string,
  hostId: string,
  sessionId: string,
  now: number,
  excludeId?: string,
): boolean {
  let changed = false
  for (const item of dispatches) {
    if (
      item.id !== excludeId &&
      !item.settled &&
      item.awaitingIdle === true &&
      item.originSessionId === originSessionId &&
      item.targetHostId === hostId &&
      item.targetSessionId === sessionId
    ) {
      item.settled = true
      item.settledAt = now
      delete item.awaitingIdle
      changed = true
    }
  }
  return changed
}

/** Re-opens a settled agent dispatch to watch for true idle after delivering a "not idle" report. */
export function rearmDispatchAwaitingIdle(
  item: PersistedRemoteDispatch,
  turnEndedAt: number | null,
): void {
  item.settled = false
  delete item.settledAt
  item.awaitingIdle = true
  item.sawActive = false
  item.baseLastTurnAt = maxTimestamp(item.baseLastTurnAt, turnEndedAt)
}

/** Rearms `item` to watch for true idle when its turn ended with pending background work. */
export function maybeRearmDispatchAwaitingIdle(params: {
  item: PersistedRemoteDispatch
  allowRearmIdle?: boolean
  deliverReport?: boolean
  pendingWork: ReturnType<typeof summarizeReportPendingWork>
  teardownEpochMatches: boolean
  isStoppingRemote: boolean
  turnEndedAt: number | null
}): boolean {
  if (
    params.allowRearmIdle === false ||
    params.pendingWork === null ||
    params.deliverReport === false ||
    params.item.kind !== 'agent' ||
    !params.item.report ||
    !params.teardownEpochMatches ||
    params.isStoppingRemote
  ) {
    return false
  }
  rearmDispatchAwaitingIdle(params.item, params.turnEndedAt)
  return true
}

/** Drops oldest settled dispatches once `dispatches` exceeds `maxKept`. */
export function prunePersistedDispatches(
  dispatches: Map<string, PersistedRemoteDispatch>,
  maxKept: number,
): void {
  if (dispatches.size <= maxKept) return
  const sorted = [...dispatches.values()].sort((a, b) => b.startedAt - a.startedAt)
  const keep = new Set(
    sorted
      .filter((item) => !item.settled)
      .concat(sorted.filter((item) => item.settled).slice(0, maxKept))
      .slice(0, maxKept)
      .map((item) => item.id),
  )
  for (const id of [...dispatches.keys()]) {
    if (!keep.has(id)) dispatches.delete(id)
  }
}

export type AwaitingIdleVerdict =
  | { kind: 'running'; dirty: boolean }
  | { kind: 'still_busy'; dirty: boolean }
  | { kind: 'check_idle'; stopReason: StopReason }
  | {
      kind: 'settle'
      outcome: 'failed' | 'stopped'
      stopReason: StopReason | null
      errorText: string
      failure: SessionEndedFailure | null
    }

/** Evaluates a remote session summary for a dispatch that already delivered its "not idle" report. */
export function evaluateAwaitingIdleSummary(
  item: PersistedRemoteDispatch,
  summary: SessionSummary,
  now: number,
): AwaitingIdleVerdict {
  let dirty = false
  if (summary.title && summary.title !== item.targetTitle) {
    item.targetTitle = summary.title
    dirty = true
  }
  if (summary.status !== item.status) {
    item.status = summary.status
    dirty = true
  }

  if (ACTIVE_DISPATCH_STATUSES.has(summary.status)) {
    if (!item.sawActive) {
      item.sawActive = true
      dirty = true
    }
    return { kind: 'running', dirty }
  }

  if (summary.archivedAt != null) {
    return {
      kind: 'settle',
      outcome: 'stopped',
      stopReason: 'cancelled',
      errorText: 'The remote session was archived.',
      failure: null,
    }
  }

  const turnEndedAt = summary.lastTurn?.endedAt ?? null
  const turnReason = summary.lastTurn?.reason
  const hasNewTurn =
    summary.lastTurn != null &&
    (item.baseLastTurnAt === null || (turnEndedAt !== null && turnEndedAt > item.baseLastTurnAt))
  const turnProgressed = item.sawActive || hasNewTurn

  if (
    summary.status === 'failed' ||
    summary.status === 'auth_required' ||
    (turnProgressed &&
      (summary.attention === 'error' || turnReason === 'failed' || turnReason === 'limit'))
  ) {
    const sessionError = summary.error?.trim() || undefined
    const turnError = summary.lastTurn?.error?.trim() || undefined
    const errorText =
      summary.status === 'auth_required'
        ? `${item.targetAgentName} needs sign-in on ${item.targetHostName}.`
        : summary.status === 'failed'
          ? sessionError || (hasNewTurn ? turnError : undefined) || 'The remote turn failed.'
          : turnReason === 'limit'
            ? turnError || sessionError || 'The remote turn reached a plan limit.'
            : turnError || sessionError || 'The remote turn failed.'
    const failure = classifyRemoteSessionFailure(summary, hasNewTurn, now)
    return { kind: 'settle', outcome: 'failed', stopReason: null, errorText, failure }
  }

  if (turnProgressed && turnReason === 'cancelled') {
    return {
      kind: 'settle',
      outcome: 'stopped',
      stopReason: 'cancelled',
      errorText: 'The remote turn was stopped.',
      failure: null,
    }
  }

  if (summary.status === 'ready' || summary.status === 'closed') {
    if (
      (summary.permissionCount ?? 0) > 0 ||
      summary.stillRunning != null ||
      summary.workPending === true
    ) {
      const nextBase = maxTimestamp(item.baseLastTurnAt, turnEndedAt)
      if (nextBase !== item.baseLastTurnAt) {
        item.baseLastTurnAt = nextBase
        dirty = true
      }
      if (item.sawActive) {
        item.sawActive = false
        dirty = true
      }
      return { kind: 'still_busy', dirty }
    }
    const stopReason: StopReason =
      turnReason === 'max_tokens' || turnReason === 'max_turn_requests' || turnReason === 'refusal'
        ? turnReason
        : 'end_turn'
    return { kind: 'check_idle', stopReason }
  }

  return { kind: 'still_busy', dirty }
}

/**
 * Whether `originSessionId` still has an unsettled reporting agent dispatch or an in-flight
 * remote report being delivered to it. Excludes `report: false` and manual delegations.
 */
export function hasOpenReportingDispatch(
  dispatches: Iterable<PersistedRemoteDispatch>,
  deliveringReports: ReadonlyMap<string, number>,
  originSessionId: string,
): boolean {
  if ((deliveringReports.get(originSessionId) ?? 0) > 0) return true
  for (const item of dispatches) {
    if (
      !item.settled &&
      item.kind === 'agent' &&
      item.report &&
      item.originSessionId === originSessionId
    ) {
      return true
    }
  }
  return false
}

/** Counts an in-flight remote report delivery until `release` runs (idempotent). */
export function trackDeliveringReport(
  deliveringReports: Map<string, number>,
  originSessionId: string,
): () => void {
  deliveringReports.set(originSessionId, (deliveringReports.get(originSessionId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (deliveringReports.get(originSessionId) ?? 1) - 1
    if (left > 0) deliveringReports.set(originSessionId, left)
    else deliveringReports.delete(originSessionId)
  }
}

export interface RemoteIdleCoordinatorHost {
  dispatches(): Iterable<PersistedRemoteDispatch>
  now(): number
  isStoppingRemote(originSessionId: string, hostId: string, sessionId: string): boolean
  inspectRemoteSession(hostId: string, sessionId: string): Promise<RemoteSessionInspect>
  commitSettleDispatch(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
  ): boolean
  beginDeliveringReport?(originSessionId: string): () => void
  persistAndSync(): void
  notifyFinal(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
    stopReason: StopReason | null,
    errorText: string | null,
    options: {
      failure?: SessionEndedFailure | null
      summary?: SessionSummary | null
      inspected?: RemoteSessionInspect | null
    },
  ): Promise<void>
}

/** Coordinates deferred remote idle verification and final completion delivery per session. */
export class RemoteIdleCoordinator {
  private readonly teardownEpoch = new Map<string, number>()
  private readonly checksInFlight = new Set<string>()
  private readonly checkPending = new Map<string, SessionSummary>()

  constructor(private readonly host: RemoteIdleCoordinatorHost) {}

  private key(hostId: string, sessionId: string): string {
    return `${hostId}\0${sessionId}`
  }

  epochOf(hostId: string, sessionId: string): number {
    return this.teardownEpoch.get(this.key(hostId, sessionId)) ?? 0
  }

  bumpTeardownEpoch(hostId: string, sessionId: string): void {
    const key = this.key(hostId, sessionId)
    this.teardownEpoch.set(key, (this.teardownEpoch.get(key) ?? 0) + 1)
  }

  /** Processes any awaiting-idle dispatches on `(hostId, summary.id)`. */
  async processSummary(hostId: string, summary: SessionSummary): Promise<boolean> {
    const awaiting = awaitingIdleDispatches(this.host.dispatches(), hostId, summary.id)
    if (awaiting.length === 0) return false
    let dirty = false
    const toSettle: {
      item: PersistedRemoteDispatch
      outcome: 'failed' | 'stopped'
      stopReason: StopReason | null
      errorText: string
      failure: SessionEndedFailure | null
      release?: () => void
    }[] = []
    const toCheckIdle: { item: PersistedRemoteDispatch; stopReason: StopReason }[] = []

    for (const item of awaiting) {
      if (this.host.isStoppingRemote(item.originSessionId, hostId, summary.id)) continue
      const verdict = evaluateAwaitingIdleSummary(item, summary, this.host.now())
      if (verdict.kind === 'running' || verdict.kind === 'still_busy') {
        if (verdict.dirty) dirty = true
      } else if (verdict.kind === 'settle') {
        if (this.host.commitSettleDispatch(item, verdict.outcome)) {
          const release =
            item.kind === 'agent' && item.report
              ? this.host.beginDeliveringReport?.(item.originSessionId)
              : undefined
          toSettle.push({ item, ...verdict, release })
        }
      } else {
        toCheckIdle.push({ item, stopReason: verdict.stopReason })
      }
    }

    if (toSettle.length > 0) {
      this.host.persistAndSync()
      try {
        for (const entry of toSettle) {
          try {
            await this.host.notifyFinal(
              entry.item,
              entry.outcome,
              entry.stopReason,
              entry.errorText,
              { failure: entry.failure, summary },
            )
          } finally {
            entry.release?.()
          }
        }
      } finally {
        for (const entry of toSettle) entry.release?.()
      }
    } else if (dirty) {
      this.host.persistAndSync()
    }

    if (toCheckIdle.length > 0) {
      await this.verifyAndSettle(hostId, summary, toCheckIdle)
    }
    return toSettle.length > 0 || dirty
  }

  private async verifyAndSettle(
    hostId: string,
    summary: SessionSummary,
    candidates: readonly { item: PersistedRemoteDispatch; stopReason: StopReason }[],
  ): Promise<void> {
    const key = this.key(hostId, summary.id)
    if (this.checksInFlight.has(key)) {
      this.checkPending.set(key, summary)
      return
    }
    this.checksInFlight.add(key)
    try {
      const epoch = this.epochOf(hostId, summary.id)
      const inspected = await this.host.inspectRemoteSession(hostId, summary.id).catch(() => null)
      if (this.epochOf(hostId, summary.id) !== epoch) return
      const latestSummary = inspected?.summary ?? summary
      if (ACTIVE_DISPATCH_STATUSES.has(latestSummary.status)) return
      const pendingWork = summarizeReportPendingWork(summary.id, inspected?.runningWork, {
        waitingRequests: latestSummary.permissionCount,
        stillRunning: latestSummary.stillRunning,
      })
      if (pendingWork !== null) return

      const settledNow: {
        item: PersistedRemoteDispatch
        stopReason: StopReason
        release?: () => void
      }[] = []
      for (const { item, stopReason } of candidates) {
        if (
          item.settled ||
          item.awaitingIdle !== true ||
          this.host.isStoppingRemote(item.originSessionId, hostId, summary.id)
        ) {
          continue
        }
        if (this.host.commitSettleDispatch(item, 'completed')) {
          const release =
            item.kind === 'agent' && item.report
              ? this.host.beginDeliveringReport?.(item.originSessionId)
              : undefined
          settledNow.push({ item, stopReason, release })
        }
      }
      if (settledNow.length === 0) return
      this.host.persistAndSync()
      const finalSummary: SessionSummary = {
        ...latestSummary,
        pinnedAt: latestSummary.pinnedAt ?? summary.pinnedAt,
      }
      try {
        for (const { item, stopReason, release } of settledNow) {
          try {
            await this.host.notifyFinal(item, 'completed', stopReason, null, {
              summary: finalSummary,
              inspected,
            })
          } finally {
            release?.()
          }
        }
      } finally {
        for (const { release } of settledNow) release?.()
      }
    } finally {
      this.checksInFlight.delete(key)
      const queued = this.checkPending.get(key)
      this.checkPending.delete(key)
      if (queued && awaitingIdleDispatches(this.host.dispatches(), hostId, summary.id).length > 0) {
        void this.processSummary(hostId, queued)
      }
    }
  }
}
