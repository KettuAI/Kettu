// Tracks and retries remote workflow step stop requests that failed while a paired computer was
// offline or transiently unreachable, verifying local task state, remote session ownership, and
// remote-clock turn identity before re-sending stop.

import {
  ACTIVE_DISPATCH_STATUSES,
  type HostBridgeAnswer,
  type HostBridgeCall,
  type RemoteSessionInspect,
  type RemoteSessionSummary,
} from '@shared/host-dispatch'
import type { PendingRemoteStop, PendingRemoteStopReason } from '@shared/workflow'
import type { RoundRecord, TaskRecord } from './model'
import { LIVE } from './views'

/** Timed retry backoff for connected-but-failing stops: 30s, 2m, 10m; afterwards wait for reconnect or boot. */
export const DEFAULT_REMOTE_STOP_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000]

export interface RemoteStopDeps {
  tasks: Map<string, TaskRecord>
  isClosed(): boolean
  hasRemote(): boolean
  selfHostId(): string
  now(): number
  locked<T>(fn: () => T | Promise<T>): Promise<T>
  save(task: TaskRecord): void
  syncRemoteEvents(): void
  callRemote(call: HostBridgeCall, timeoutMs: number): Promise<HostBridgeAnswer>
  timeoutMs(): number
  retryDelaysMs?: readonly number[]
  log(level: 'info' | 'warn' | 'error', message: string): void
}

function sameTarget(entry: PendingRemoteStop, hostId: string, sessionId: string): boolean {
  return entry.hostId === hostId && entry.sessionId === sessionId
}

function stopKey(taskId: string, hostId: string, sessionId: string): string {
  return `${taskId}:${hostId}:${sessionId}`
}

/** Classifies a failed remote call as offline vs connected-but-failing (timeout or transient error). */
function failureReason(answer: Extract<HostBridgeAnswer, { ok: false }>): PendingRemoteStopReason {
  if (answer.code === 'offline' && answer.remoteCode !== 'timeout') return 'offline'
  return 'failed'
}

/**
 * Captures the remote computer's own turn timestamps (`turnStartedAt` and `userTurnAt`) observed
 * while `round` runs, so deferred stop checks compare only remote-clock values. Returns true when
 * `round.remoteTurn` changed.
 */
export function noteRemoteTurn(
  round: RoundRecord,
  summary: Pick<RemoteSessionSummary, 'turnStartedAt' | 'userTurnAt'> | null | undefined,
  options?: { resetTurn?: boolean },
): boolean {
  if (!summary) return false
  const prev = round.remoteTurn
  let startedAt = options?.resetTurn ? null : prev?.startedAt
  let userTurnAt = prev?.userTurnAt
  if (!options?.resetTurn && summary.turnStartedAt !== undefined) {
    if (summary.turnStartedAt !== null || startedAt === undefined) {
      startedAt = summary.turnStartedAt
    }
  }
  if (summary.userTurnAt !== undefined) {
    userTurnAt = summary.userTurnAt
  }
  const handledUserTurnAt = prev?.handledUserTurnAt
  if (startedAt === undefined && userTurnAt === undefined && handledUserTurnAt === undefined) {
    return false
  }
  if (
    prev &&
    prev.startedAt === startedAt &&
    prev.userTurnAt === userTurnAt &&
    prev.handledUserTurnAt === handledUserTurnAt
  ) {
    return false
  }
  round.remoteTurn = {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(userTurnAt !== undefined ? { userTurnAt } : {}),
    ...(handledUserTurnAt !== undefined ? { handledUserTurnAt } : {}),
  }
  return true
}

/** Clears the previous turn's `startedAt` before sending a new prompt to the same remote session. */
export function resetRemoteTurnForSend(round: RoundRecord | undefined): void {
  if (!round?.remoteTurn) return
  round.remoteTurn = {
    startedAt: null,
    ...(round.remoteTurn.userTurnAt !== undefined
      ? { userTurnAt: round.remoteTurn.userTurnAt }
      : {}),
    ...(round.remoteTurn.handledUserTurnAt !== undefined
      ? { handledUserTurnAt: round.remoteTurn.handledUserTurnAt }
      : {}),
  }
}

/** Whether a round's session is meant to work; one the user stopped or a limit paused is not. */
function worksOn(round: RoundRecord): boolean {
  return (
    LIVE.has(round.state) &&
    !round.pausedByCircuitBreaker &&
    round.heldByUser !== 'stopped' &&
    round.state !== 'stuck'
  )
}

/** Whether a round at work in any running task currently owns `(hostId, sessionId)`. */
function hasActiveLocalOwner(
  tasks: ReadonlyMap<string, TaskRecord>,
  hostId: string,
  sessionId: string,
): boolean {
  for (const task of tasks.values()) {
    if (task.status !== 'running') continue
    for (const round of task.rounds) {
      if (round.hostId !== hostId || round.sessionId !== sessionId) continue
      if (worksOn(round)) return true
    }
  }
  return false
}

/** Verifies local task/round state still warrants stopping `entry` before calling the remote host. */
export function isPendingRemoteStopStillValid(
  tasks: ReadonlyMap<string, TaskRecord>,
  taskId: string,
  entry: PendingRemoteStop,
): boolean {
  const task = tasks.get(taskId)
  if (!task) return false
  if (!task.pendingRemoteStops?.some((s) => sameTarget(s, entry.hostId, entry.sessionId))) {
    return false
  }
  const round = task.rounds.find((r) => r.id === entry.roundId)
  if (!round || round.hostId !== entry.hostId) return false
  if (
    round.sessionId !== entry.sessionId &&
    !(round.sessionId === null && round.state === 'stopped')
  ) {
    return false
  }
  if (task.status === 'running' && worksOn(round)) return false
  return !hasActiveLocalOwner(tasks, entry.hostId, entry.sessionId)
}

/** Verifies an inspected remote session still belongs to `task` on this coordinator host. */
export function verifyRemoteStopOwnership(
  task: TaskRecord,
  entry: PendingRemoteStop,
  selfHostId: string,
  inspect: RemoteSessionInspect,
): boolean {
  if (inspect.summary.id !== entry.sessionId) return false
  if (inspect.summary.bot !== null && inspect.summary.bot !== undefined) return false
  if (inspect.summary.routine !== null && inspect.summary.routine !== undefined) return false
  if (inspect.remoteStartedBy === undefined) return true
  if (inspect.remoteStartedBy === null) return false
  const expectedSessionId = task.from?.sessionId ?? task.id
  return (
    inspect.remoteStartedBy.hostId === selfHostId &&
    inspect.remoteStartedBy.sessionId === expectedSessionId
  )
}

export type RemoteStopInspectDecision =
  { action: 'stop' } | { action: 'drop'; reason: 'ownership' | 'idle' | 'new_turn' }

/**
 * Decides whether a deferred `stop_session` should still be sent after inspecting the remote
 * session. Compares only remote-clock values (`turnStartedAt` and `userTurnAt`), never local
 * `since` against remote timestamps, and keeps legacy behavior when older hosts omit turn fields.
 */
export function verifyRemoteStopInspect(
  task: TaskRecord,
  entry: PendingRemoteStop,
  selfHostId: string,
  inspect: RemoteSessionInspect,
): RemoteStopInspectDecision {
  if (!verifyRemoteStopOwnership(task, entry, selfHostId, inspect)) {
    return { action: 'drop', reason: 'ownership' }
  }
  const summary = inspect.summary
  const turnActive = ACTIVE_DISPATCH_STATUSES.has(summary.status)
  const workActive =
    Boolean(inspect.runningWork && inspect.runningWork.length > 0) ||
    Boolean(summary.stillRunning) ||
    summary.workPending === true
  if (!turnActive && !workActive) {
    return { action: 'drop', reason: 'idle' }
  }
  if (
    typeof entry.turnStartedAt === 'number' &&
    typeof summary.turnStartedAt === 'number' &&
    summary.turnStartedAt !== entry.turnStartedAt
  ) {
    return { action: 'drop', reason: 'new_turn' }
  }
  if (typeof summary.userTurnAt === 'number') {
    const knownUserTurnAt = entry.userTurnAt ?? 0
    if (summary.userTurnAt > knownUserTurnAt) {
      return { action: 'drop', reason: 'new_turn' }
    }
  }
  return { action: 'stop' }
}

export class RemoteStopManager {
  private readonly inFlight = new Set<string>()
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retryAttempts = new Map<string, number>()

  constructor(private readonly deps: RemoteStopDeps) {}

  private retryDelays(): readonly number[] {
    return this.deps.retryDelaysMs ?? DEFAULT_REMOTE_STOP_RETRY_DELAYS_MS
  }

  /** Cancels all pending retry timers when the engine shuts down. */
  close(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.retryAttempts.clear()
  }

  private cancelRetryTimer(key: string): void {
    const timer = this.retryTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.retryTimers.delete(key)
    }
  }

  private scheduleRetry(taskId: string, entry: PendingRemoteStop): void {
    const key = stopKey(taskId, entry.hostId, entry.sessionId)
    this.cancelRetryTimer(key)
    if (this.deps.isClosed() || (entry.reason ?? 'offline') !== 'failed') return
    const delays = this.retryDelays()
    const attempt = this.retryAttempts.get(key) ?? 0
    if (attempt >= delays.length) return
    const delayMs = delays[attempt]!
    this.retryAttempts.set(key, attempt + 1)
    const timer = setTimeout(() => {
      this.retryTimers.delete(key)
      if (this.deps.isClosed()) return
      const current = this.deps.tasks
        .get(taskId)
        ?.pendingRemoteStops?.find((s) => sameTarget(s, entry.hostId, entry.sessionId))
      if (!current) return
      void this.retryOne(taskId, { ...current })
    }, delayMs)
    timer.unref?.()
    this.retryTimers.set(key, timer)
  }

  hasPending(): boolean {
    for (const task of this.deps.tasks.values()) {
      if (task.pendingRemoteStops && task.pendingRemoteStops.length > 0) return true
    }
    return false
  }

  /** Removes a pending stop entry from `task` (must hold engine lock). */
  clear(task: TaskRecord, hostId: string, sessionId: string): boolean {
    const key = stopKey(task.id, hostId, sessionId)
    this.cancelRetryTimer(key)
    this.retryAttempts.delete(key)
    const list = task.pendingRemoteStops
    if (!list || list.length === 0) return false
    const next = list.filter((entry) => !sameTarget(entry, hostId, sessionId))
    if (next.length === list.length) return false
    if (next.length === 0) delete task.pendingRemoteStops
    else task.pendingRemoteStops = next
    return true
  }

  /** Clears pending stops for a remote session across every task (e.g. on `session_removed`). */
  clearAcrossTasks(hostId: string, sessionId: string): boolean {
    let changed = false
    for (const task of this.deps.tasks.values()) {
      if (this.clear(task, hostId, sessionId)) {
        this.deps.save(task)
        changed = true
      }
    }
    if (changed) this.deps.syncRemoteEvents()
    return changed
  }

  private upsert(task: TaskRecord, entry: PendingRemoteStop): boolean {
    const list = task.pendingRemoteStops ?? []
    const idx = list.findIndex((existing) => sameTarget(existing, entry.hostId, entry.sessionId))
    if (idx < 0) {
      task.pendingRemoteStops = [...list, entry]
      return true
    }
    const existing = list[idx]!
    if (
      existing.reason === entry.reason &&
      existing.turnStartedAt === entry.turnStartedAt &&
      existing.userTurnAt === entry.userTurnAt
    ) {
      return false
    }
    const next = [...list]
    next[idx] = { ...existing, ...entry }
    task.pendingRemoteStops = next
    return true
  }

  private async updateReason(
    taskId: string,
    entry: PendingRemoteStop,
    reason: PendingRemoteStopReason,
  ): Promise<PendingRemoteStop | null> {
    return this.deps.locked(() => {
      if (this.deps.isClosed()) return null
      const task = this.deps.tasks.get(taskId)
      const list = task?.pendingRemoteStops
      if (!task || !list) return null
      const idx = list.findIndex((s) => sameTarget(s, entry.hostId, entry.sessionId))
      if (idx < 0) return null
      const existing = list[idx]!
      if (existing.reason === reason) return { ...existing }
      const updated: PendingRemoteStop = { ...existing, reason }
      const next = [...list]
      next[idx] = updated
      task.pendingRemoteStops = next
      this.deps.save(task)
      return { ...updated }
    })
  }

  /** Sends an immediate stop for a remote step session; records it for retry on failure. */
  async stopNow(
    task: TaskRecord,
    round: RoundRecord,
    hostId: string,
    sessionId: string,
  ): Promise<void> {
    if (!this.deps.hasRemote() || this.deps.isClosed()) return
    const taskId = task.id
    const hostName = round.hostName ?? null
    const hostLabel = hostName ?? hostId
    const turnStartedAt = round.remoteTurn?.startedAt
    const userTurnAt = round.remoteTurn?.userTurnAt
    let answer: HostBridgeAnswer
    try {
      answer = await this.deps.callRemote(
        { kind: 'stop_session', hostId, sessionId, cascade: true },
        this.deps.timeoutMs(),
      )
    } catch (error) {
      answer = {
        ok: false,
        code: 'failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    if (answer.ok || answer.code === 'not_found') {
      await this.deps.locked(() => {
        const current = this.deps.tasks.get(taskId)
        if (!current) return
        if (this.clear(current, hostId, sessionId)) {
          this.deps.save(current)
          this.deps.syncRemoteEvents()
        }
      })
      return
    }
    const reason = failureReason(answer)
    this.deps.log(
      'warn',
      `Could not stop remote step session ${sessionId} on ${hostLabel}: ${answer.message}`,
    )
    const recorded = await this.deps.locked(() => {
      if (this.deps.isClosed()) return null
      const current = this.deps.tasks.get(taskId)
      if (!current) return null
      if (hasActiveLocalOwner(this.deps.tasks, hostId, sessionId)) return null
      const entry: PendingRemoteStop = {
        hostId,
        hostName,
        sessionId,
        roundId: round.id,
        stepId: round.stepId,
        since: this.deps.now(),
        reason,
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
        ...(userTurnAt !== undefined ? { userTurnAt } : {}),
      }
      if (this.upsert(current, entry)) {
        this.deps.save(current)
        this.deps.syncRemoteEvents()
      }
      return entry
    })
    if (recorded && reason === 'failed') {
      const key = stopKey(taskId, hostId, sessionId)
      this.retryAttempts.delete(key)
      this.scheduleRetry(taskId, recorded)
    }
  }

  /** Retries pending remote stops for `hostId` (or all hosts when omitted) after verifying ownership. */
  async flush(hostId?: string): Promise<void> {
    if (!this.deps.hasRemote() || this.deps.isClosed()) return
    const work: { taskId: string; entry: PendingRemoteStop }[] = []
    for (const task of this.deps.tasks.values()) {
      for (const entry of task.pendingRemoteStops ?? []) {
        if (hostId !== undefined && entry.hostId !== hostId) continue
        const key = stopKey(task.id, entry.hostId, entry.sessionId)
        this.cancelRetryTimer(key)
        this.retryAttempts.delete(key)
        work.push({ taskId: task.id, entry: { ...entry } })
      }
    }
    for (const item of work) {
      await this.retryOne(item.taskId, item.entry)
    }
  }

  private async retryOne(taskId: string, entry: PendingRemoteStop): Promise<void> {
    const key = stopKey(taskId, entry.hostId, entry.sessionId)
    if (this.inFlight.has(key) || this.deps.isClosed()) return
    this.inFlight.add(key)
    try {
      const stillValid = await this.deps.locked(() => {
        if (this.deps.isClosed()) return false
        if (isPendingRemoteStopStillValid(this.deps.tasks, taskId, entry)) return true
        const task = this.deps.tasks.get(taskId)
        if (task && this.clear(task, entry.hostId, entry.sessionId)) {
          this.deps.save(task)
          this.deps.syncRemoteEvents()
        }
        return false
      })
      if (!stillValid) return

      const inspect = await this.deps.callRemote(
        { kind: 'inspect_session', hostId: entry.hostId, sessionId: entry.sessionId },
        this.deps.timeoutMs(),
      )
      if (!inspect.ok) {
        if (inspect.code === 'not_found') {
          await this.dropPending(taskId, entry)
          return
        }
        const reason = failureReason(inspect)
        if (reason === 'offline') {
          await this.updateReason(taskId, entry, 'offline')
          this.cancelRetryTimer(key)
          return
        }
        if (inspect.remoteCode !== 'unknown_method') {
          this.deps.log(
            'warn',
            `Could not inspect remote step session ${entry.sessionId} on ${entry.hostName ?? entry.hostId} before stopping: ${inspect.message}`,
          )
          const updated = await this.updateReason(taskId, entry, 'failed')
          if (updated) this.scheduleRetry(taskId, updated)
          return
        }
      } else if (inspect.data) {
        const decision = await this.deps.locked((): RemoteStopInspectDecision => {
          const task = this.deps.tasks.get(taskId)
          if (!task || !isPendingRemoteStopStillValid(this.deps.tasks, taskId, entry)) {
            return { action: 'drop', reason: 'ownership' }
          }
          return verifyRemoteStopInspect(
            task,
            entry,
            this.deps.selfHostId(),
            inspect.data as RemoteSessionInspect,
          )
        })
        if (decision.action === 'drop') {
          if (decision.reason === 'ownership') {
            this.deps.log(
              'warn',
              `Skipped deferred stop for remote session ${entry.sessionId} on ${entry.hostName ?? entry.hostId}: session no longer belongs to task ${taskId}`,
            )
          } else if (decision.reason === 'new_turn') {
            this.deps.log(
              'info',
              `Skipped deferred stop for remote session ${entry.sessionId} on ${entry.hostName ?? entry.hostId}: a newer turn is running there`,
            )
          }
          await this.dropPending(taskId, entry)
          return
        }
      }

      const stillValidBeforeStop = await this.deps.locked(() => {
        if (this.deps.isClosed()) return false
        if (isPendingRemoteStopStillValid(this.deps.tasks, taskId, entry)) return true
        const task = this.deps.tasks.get(taskId)
        if (task && this.clear(task, entry.hostId, entry.sessionId)) {
          this.deps.save(task)
          this.deps.syncRemoteEvents()
        }
        return false
      })
      if (!stillValidBeforeStop) return

      const answer = await this.deps.callRemote(
        { kind: 'stop_session', hostId: entry.hostId, sessionId: entry.sessionId, cascade: true },
        this.deps.timeoutMs(),
      )
      if (answer.ok || answer.code === 'not_found') {
        await this.dropPending(taskId, entry)
      } else {
        const reason = failureReason(answer)
        this.deps.log(
          'warn',
          `Deferred stop for remote step session ${entry.sessionId} on ${entry.hostName ?? entry.hostId} failed: ${answer.message}`,
        )
        const updated = await this.updateReason(taskId, entry, reason)
        if (updated && reason === 'failed') this.scheduleRetry(taskId, updated)
        else this.cancelRetryTimer(key)
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Deferred stop for remote step session ${entry.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      const updated = await this.updateReason(taskId, entry, 'failed')
      if (updated) this.scheduleRetry(taskId, updated)
    } finally {
      this.inFlight.delete(key)
    }
  }

  private async dropPending(taskId: string, entry: PendingRemoteStop): Promise<void> {
    await this.deps.locked(() => {
      const task = this.deps.tasks.get(taskId)
      if (task && this.clear(task, entry.hostId, entry.sessionId)) {
        this.deps.save(task)
        this.deps.syncRemoteEvents()
      }
    })
  }
}
