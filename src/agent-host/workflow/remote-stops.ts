// Tracks and retries remote workflow step stop requests that failed while a paired computer was
// offline, verifying both local task state and remote session ownership before re-sending stop.

import type { HostBridgeAnswer, HostBridgeCall, RemoteSessionInspect } from '@shared/host-dispatch'
import type { PendingRemoteStop } from '@shared/workflow'
import type { RoundRecord, TaskRecord } from './model'
import { LIVE } from './views'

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
  log(level: 'info' | 'warn' | 'error', message: string): void
}

function sameTarget(entry: PendingRemoteStop, hostId: string, sessionId: string): boolean {
  return entry.hostId === hostId && entry.sessionId === sessionId
}

/** Whether any live, unpaused round across all running tasks currently owns `(hostId, sessionId)`. */
function hasActiveLocalOwner(
  tasks: ReadonlyMap<string, TaskRecord>,
  hostId: string,
  sessionId: string,
): boolean {
  for (const task of tasks.values()) {
    if (task.status !== 'running') continue
    for (const round of task.rounds) {
      if (round.hostId !== hostId || round.sessionId !== sessionId) continue
      if (LIVE.has(round.state) && !round.pausedByCircuitBreaker && round.state !== 'stuck') {
        return true
      }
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
  if (
    task.status === 'running' &&
    LIVE.has(round.state) &&
    !round.pausedByCircuitBreaker &&
    round.state !== 'stuck'
  ) {
    return false
  }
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

export class RemoteStopManager {
  private readonly inFlight = new Set<string>()

  constructor(private readonly deps: RemoteStopDeps) {}

  hasPending(): boolean {
    for (const task of this.deps.tasks.values()) {
      if (task.pendingRemoteStops && task.pendingRemoteStops.length > 0) return true
    }
    return false
  }

  /** Removes a pending stop entry from `task` (must hold engine lock). */
  clear(task: TaskRecord, hostId: string, sessionId: string): boolean {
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

  private record(task: TaskRecord, entry: PendingRemoteStop): boolean {
    const list = task.pendingRemoteStops ?? []
    if (list.some((existing) => sameTarget(existing, entry.hostId, entry.sessionId))) {
      return false
    }
    task.pendingRemoteStops = [...list, entry]
    return true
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
    this.deps.log(
      'warn',
      `Could not stop remote step session ${sessionId} on ${hostLabel}: ${answer.message}`,
    )
    await this.deps.locked(() => {
      if (this.deps.isClosed()) return
      const current = this.deps.tasks.get(taskId)
      if (!current) return
      if (hasActiveLocalOwner(this.deps.tasks, hostId, sessionId)) return
      const entry: PendingRemoteStop = {
        hostId,
        hostName,
        sessionId,
        roundId: round.id,
        stepId: round.stepId,
        since: this.deps.now(),
      }
      if (this.record(current, entry)) {
        this.deps.save(current)
        this.deps.syncRemoteEvents()
      }
    })
  }

  /** Retries pending remote stops for `hostId` (or all hosts when omitted) after verifying ownership. */
  async flush(hostId?: string): Promise<void> {
    if (!this.deps.hasRemote() || this.deps.isClosed()) return
    const work: { taskId: string; entry: PendingRemoteStop }[] = []
    for (const task of this.deps.tasks.values()) {
      for (const entry of task.pendingRemoteStops ?? []) {
        if (hostId !== undefined && entry.hostId !== hostId) continue
        work.push({ taskId: task.id, entry: { ...entry } })
      }
    }
    for (const item of work) {
      await this.retryOne(item.taskId, item.entry)
    }
  }

  private async retryOne(taskId: string, entry: PendingRemoteStop): Promise<void> {
    const key = `${taskId}:${entry.hostId}:${entry.sessionId}`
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
        if (inspect.code === 'offline') {
          return
        }
        if (inspect.remoteCode !== 'unknown_method') {
          this.deps.log(
            'warn',
            `Could not inspect remote step session ${entry.sessionId} on ${entry.hostName ?? entry.hostId} before stopping: ${inspect.message}`,
          )
          return
        }
      } else if (inspect.data) {
        const verified = await this.deps.locked(() => {
          const task = this.deps.tasks.get(taskId)
          if (!task || !isPendingRemoteStopStillValid(this.deps.tasks, taskId, entry)) return 'drop'
          if (
            !verifyRemoteStopOwnership(
              task,
              entry,
              this.deps.selfHostId(),
              inspect.data as RemoteSessionInspect,
            )
          ) {
            this.deps.log(
              'warn',
              `Skipped deferred stop for remote session ${entry.sessionId} on ${entry.hostName ?? entry.hostId}: session no longer belongs to task ${taskId}`,
            )
            return 'drop'
          }
          return 'ok'
        })
        if (verified !== 'ok') {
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
        this.deps.log(
          'warn',
          `Deferred stop for remote step session ${entry.sessionId} on ${entry.hostName ?? entry.hostId} failed: ${answer.message}`,
        )
      }
    } catch (error) {
      this.deps.log(
        'warn',
        `Deferred stop for remote step session ${entry.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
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
