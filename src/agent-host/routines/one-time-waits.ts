// One-time routines whose run could not start at its time: each keeps the run it owes, over
// restarts too, until one run of it starts.

import { withoutWait, type RoutineWait, type RoutineWaitReason } from '@shared/routine-wait'
import type { Routine, RoutineRun } from '@shared/routines'

/** What they need of the routines manager. */
export interface OneTimeWaitsHost {
  /** The routines that are not being deleted. */
  routines(): Routine[]
  /** Whether no run may start now, as while the host stops. */
  held(): boolean
  /** Whether a run of the routine is queued or works. */
  active(routineId: string): boolean
  /** Whether a run of the Bot is about to start, which may take the slot that is free. */
  botStarting(botId: string): boolean
  /** Whether its plan limits hold the routine back, by what was read last. */
  limited(routine: Routine): boolean
  /** Reads the plan limits again when they were read too long ago to trust. */
  readLimits(routine: Routine): Promise<void>
  /** Which limit of its own keeps the Bot from a run now; null when none does. */
  botLimit(botId: string): Promise<RoutineWaitReason | null>
  /** Stores the routine and shows it. */
  store(routine: Routine): void
  /** Flushes pending routine writes and resolves to whether the write reached disk. */
  flushWritten(): Promise<boolean>
  start(routine: Routine, wait: RoutineWait): void
}

/** Result of claiming a one-time routine's owed run on disk before starting its session. */
export type TakeWaitResult = 'taken' | 'gone' | 'unwritten'

/** Why a skipped run did not start, when that passes by itself; null for any other end. */
export function waitReasonOf(
  run: Pick<RoutineRun, 'status' | 'reason'>,
  botLimit: RoutineWaitReason | undefined,
): RoutineWaitReason | null {
  if (run.status !== 'skipped') return null
  if (run.reason === 'plan_limit' || run.reason === 'overlap') return run.reason
  return run.reason === 'bot_limit' ? (botLimit ?? 'bot_slots') : null
}

/** Builds the ended run record for a launch whose wait-clearing write did not reach disk. */
export function deferredUnwrittenRun(
  run: RoutineRun,
  now: number,
  scheduled: boolean,
  intent: 'timed_out' | 'cancelled' | null,
): RoutineRun {
  return {
    ...run,
    status: intent ?? (scheduled ? 'skipped' : 'failed'),
    reason: null,
    sessionId: null,
    startedAt: scheduled ? null : run.startedAt,
    endedAt: now,
    workingMs: 0,
    error: intent ? null : { message: 'Could not save routine state before starting run' },
    seen: false,
  }
}

export class OneTimeWaits {
  /** The routines whose conditions are being looked at. */
  private readonly checking = new Set<string>()

  constructor(private readonly host: OneTimeWaitsHost) {}

  /** The routine's run could not start: it owes that run, or still does. */
  hold(routine: Routine, at: number, reason: RoutineWaitReason): void {
    this.note(routine, { for: reason, at: routine.waiting?.at ?? at })
  }

  /** Starts each run that nothing holds back any more, the earliest first. */
  review(): void {
    const owing = this.host.routines().filter((routine) => routine.waiting)
    owing.sort((a, b) => a.waiting!.at - b.waiting!.at || a.createdAt - b.createdAt)
    for (const routine of owing) void this.check(routine.id)
  }

  /**
   * A run is about to start its session. `owed` is the time of the run the routine owed when this
   * one was launched: the run takes its place, on the disk first, so no restart runs it again.
   * Returns `'gone'` if the owed run was already given up or taken, or `'unwritten'` (restoring
   * `waiting` if the routine was not changed, disabled, or deleted meanwhile) when disk flush fails.
   */
  async take(routineId: string, owed: number): Promise<TakeWaitResult> {
    const routine = this.owing(routineId)
    if (routine?.waiting?.at !== owed) return 'gone'
    const waiting = routine.waiting
    const triggerKey = JSON.stringify(routine.trigger)
    const checkedThrough = routine.checkedThrough
    this.host.store(withoutWait(routine))
    const written = await this.host.flushWritten().catch(() => false)
    if (written) return 'taken'
    // Put `waiting` back only if the routine was not deleted, disabled, or rescheduled while
    // flushing, so stale wait state never overwrites newer changes and pending retries match it.
    const current = this.host.routines().find((each) => each.id === routineId)
    if (
      current?.enabled &&
      current.waiting === undefined &&
      current.trigger.schedule.kind === 'once' &&
      current.checkedThrough === checkedThrough &&
      JSON.stringify(current.trigger) === triggerKey
    ) {
      this.host.store({ ...current, waiting })
    }
    return 'unwritten'
  }

  private async check(routineId: string): Promise<void> {
    if (this.checking.has(routineId) || !this.ready(routineId)) return
    this.checking.add(routineId)
    try {
      await this.host.readLimits(this.owing(routineId)!)
      const botId = this.ready(routineId)?.botId
      const botLimit = botId ? await this.host.botLimit(botId) : null
      // Read again after every wait: it may be changed, off, gone or running by now.
      const routine = this.ready(routineId)
      if (!routine) return
      const reason = this.host.limited(routine) ? 'plan_limit' : botLimit
      if (reason) this.note(routine, { ...routine.waiting, for: reason })
      else if (!routine.botId || !this.host.botStarting(routine.botId)) {
        this.host.start(routine, routine.waiting)
      }
    } finally {
      this.checking.delete(routineId)
    }
  }

  private owing(routineId: string): (Routine & { waiting: RoutineWait }) | null {
    const routine = this.host.routines().find((each) => each.id === routineId)
    return routine?.enabled && routine.waiting ? { ...routine, waiting: routine.waiting } : null
  }

  private ready(routineId: string): (Routine & { waiting: RoutineWait }) | null {
    return this.host.held() || this.host.active(routineId) ? null : this.owing(routineId)
  }

  private note(routine: Routine, waiting: RoutineWait): void {
    if (routine.waiting?.for === waiting.for && routine.waiting.at === waiting.at) return
    this.host.store({ ...routine, waiting })
  }
}
