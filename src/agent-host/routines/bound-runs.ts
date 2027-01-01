// The runs of a Routine bound to one of the user's own sessions: each sends the Routine's prompt
// into that session instead of starting one. While the session works on another turn the run waits
// here, in memory, and tries again once that turn ends; the session never keeps it across a restart.

import { minGrantLevel } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import { joinedHold, routineHoldOf, runLevelOf } from '@shared/routine-hold'
import {
  routineSenderMark,
  type RoutineTargetLoss,
  type RoutineTargetView,
} from '@shared/routine-target'
import { withoutWait } from '@shared/routine-wait'
import {
  revisedAt,
  type Routine,
  type RoutineChanges,
  type RoutineHold,
  type RoutineRun,
  type RunStatus,
} from '@shared/routines'
import type { AgentId, FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { LogFn } from '../storage'
import { messageOf } from './helpers'
import type { RoutineDropReason, RoutineSessions, RoutineTargetInfo, RunTurnResult } from './hooks'
import { evaluateRoutineTurnEnd } from './subsessions'

/** How long a waiting run goes before it looks at its session again, should no turn end tell it. */
export const BOUND_RETRY_MS = 60_000

/**
 * Where a bound run is: sending its prompt, waiting for the session to try again, its prompt in
 * the session's queue (`sent`), or in a turn of it.
 */
export interface BoundState {
  sessionId: string
  phase: 'sending' | 'waiting' | 'sent' | 'running'
  /** The session's current turn is the one its prompt started, which stopping the run stops. */
  owns: boolean
  retry: ReturnType<typeof setTimeout> | null
}

export interface BoundLive {
  run: RoutineRun
  hold: RoutineHold | null
  intent: 'timed_out' | 'cancelled' | null
  bound?: BoundState
}

/** What the bound runs need of the routines manager. */
export interface BoundRunsHost<L extends BoundLive> {
  runs: ReadonlyMap<string, L>
  /** The routine unless it is gone or being deleted. */
  routine(routineId: string): Routine | undefined
  routines(): Iterable<Routine>
  sessions: RoutineSessions
  now(): number
  log: LogFn
  /** Shows a run's new status: stores it, sends it and the routine's view. */
  changed(live: L): void
  resumeClock(live: L): void
  stopClock(live: L): void
  finish(
    live: L,
    status: RunStatus,
    end: {
      reason?: RoutineRun['reason']
      error?: RoutineRun['error']
      stopReason?: RoutineRun['stopReason']
      output?: string | null
      usage?: RoutineRun['usage']
      changedFiles?: string[]
    },
  ): void
  takeOwed(live: L, routine: Routine, scheduled: boolean): Promise<boolean>
  /** Saves a changed routine and shows it. */
  store(routine: Routine): void
  /** Tells the user, once, that a routine turned off. */
  told(agentId: AgentId, title: string, body: string): void
}

/** The level a bound run's turn may go to: the Routine's own, and no further than its hold. */
export function boundLevel(routine: Routine, hold: RoutineHold | null): BotGrantLevel {
  const own = runLevelOf({ scope: routine.scope, permissionMode: routine.permissionMode ?? null })
  return hold ? minGrantLevel(own, hold.level) : own
}

export class BoundRuns<L extends BoundLive> {
  constructor(private readonly host: BoundRunsHost<L>) {}

  /** The state a run of `routine` starts with, when the routine is bound to a session. */
  stateOf(routine: Routine): BoundState | undefined {
    const sessionId = routine.targetSessionId
    return sessionId ? { sessionId, phase: 'sending', owns: false, retry: null } : undefined
  }

  /** The session a routine is bound to, as its page shows it. */
  viewOf(routine: Routine): { target?: RoutineTargetView } {
    const sessionId = routine.targetSessionId
    if (!sessionId) return {}
    const info = this.host.sessions.target?.(sessionId) ?? null
    if (!info) return { target: { title: '', missing: true } }
    return {
      target: {
        title: info.title,
        missing: false,
        ...(info.botId ? { botId: info.botId } : {}),
      },
    }
  }

  /**
   * The session a routine is to be bound to; throws when it may not be. A turn someone else set
   * off binds none, and a routine works for a Bot or runs in a session, never both.
   */
  checkTarget(
    sessionId: string,
    by: RoutineHold | null | undefined,
    botId: string | null | undefined,
  ): RoutineTargetInfo {
    if (by?.outside) throw new HostError('restricted', t('routines.target.outside'))
    if (botId) throw new HostError('invalid_params', t('routines.target.withBot'))
    const info = this.host.sessions.target?.(sessionId) ?? null
    const refusal = info ? info.refusal : 'deleted'
    if (!info || refusal) {
      throw new HostError('invalid_params', t(`routines.target.${refusal ?? 'refused'}`))
    }
    return info
  }

  /** Applies a change's binding and send mode to `next`, the routine `routine` becomes. */
  applyChanges(
    next: Routine,
    routine: Routine,
    changes: RoutineChanges,
    by: RoutineHold | null | undefined,
  ): void {
    const sessionId =
      changes.targetSessionId === undefined ? next.targetSessionId : changes.targetSessionId
    if (!sessionId) {
      delete next.targetSessionId
      delete next.targetBotId
      delete next.sendMode
      delete next.targetLost
      return
    }
    const moved = sessionId !== routine.targetSessionId
    // Turned on again while its session was lost: the session is looked at again.
    const retried = changes.enabled === true && next.targetLost !== undefined
    if (moved || retried || changes.botId) {
      const target = this.checkTarget(sessionId, moved ? by : null, next.botId)
      next.agentId = target.agentId
      next.targetSessionId = sessionId
      if (target.botId) next.targetBotId = target.botId
      else delete next.targetBotId
      delete next.targetLost
    }
    const mode = changes.sendMode ?? next.sendMode
    if (mode === 'steer') next.sendMode = 'steer'
    else delete next.sendMode
  }

  /** The run started: no time limit runs until its turn does. */
  async start(live: L, routine: Routine, scheduled: boolean): Promise<void> {
    this.host.stopClock(live)
    if (!(await this.host.takeOwed(live, routine, scheduled))) return
    await this.deliver(live)
  }

  private current(live: L): boolean {
    return this.host.runs.get(live.run.id) === live
  }

  /** Sends the run's prompt into its session, or leaves it waiting there for the turn to end. */
  async deliver(live: L): Promise<void> {
    const bound = live.bound
    if (!bound || !this.current(live) || bound.phase === 'running' || bound.phase === 'sent') return
    this.clearRetry(bound)
    const routine = this.host.routine(live.run.routineId)
    if (!routine) return
    if (live.intent !== null) return this.host.finish(live, live.intent, {})
    // Bound to another session since: this run's session is no longer the routine's.
    if (routine.targetSessionId !== bound.sessionId) {
      return this.host.finish(live, 'cancelled', {})
    }
    const refusal = this.refusalOf(bound.sessionId)
    if (refusal) return this.lose(bound.sessionId, refusal)
    const send = this.host.sessions.sendToTarget
    if (!send) return this.lose(bound.sessionId, 'refused')
    bound.phase = 'sending'
    let delivered: Awaited<ReturnType<typeof send>>
    try {
      delivered = await send(
        bound.sessionId,
        routine.prompt,
        this.fromOf(routine, live),
        routine.sendMode === 'steer',
      )
    } catch (error) {
      if (!this.current(live)) return
      bound.phase = 'waiting'
      const lost = this.refusalOf(bound.sessionId)
      if (lost) return this.lose(bound.sessionId, lost)
      // Anything else, such as an agent with no mode narrow enough, fails this run alone.
      this.host.log('warn', `The run of ${routine.name} could not start: ${messageOf(error)}`)
      return this.host.finish(live, 'failed', { error: { message: messageOf(error) } })
    }
    // The turn may have started (and told us so) while the prompt was being sent.
    if (!this.current(live) || (bound.phase as BoundState['phase']) === 'running') return
    if (delivered === 'busy') {
      bound.phase = 'waiting'
      if (live.run.status !== 'queued') {
        live.run.status = 'queued'
        this.host.changed(live)
      }
      bound.retry = setTimeout(() => void this.deliver(live), BOUND_RETRY_MS)
      bound.retry.unref?.()
      return
    }
    // Its turn starts once the session's mode is lowered to the routine's level; the time limit
    // runs meanwhile, so a prompt the session never takes up still ends.
    bound.phase = 'sent'
    // One that waited as queued counts as starting again, so its time limit runs.
    if (live.run.status === 'queued') live.run.status = 'starting'
    live.run.startedAt = this.host.now()
    this.host.resumeClock(live)
    this.host.changed(live)
  }

  private fromOf(routine: Routine, live: L): FromSession {
    return {
      sessionId: routineSenderMark(routine.id),
      title: routine.name,
      report: false,
      routine: {
        id: routine.id,
        name: routine.name,
        runId: live.run.id,
        // The routine's own hold and the one this run started under, whichever is lower.
        level: boundLevel(routine, joinedHold(routineHoldOf(routine), live.hold)),
        web: routine.scope.web,
      },
    }
  }

  private refusalOf(sessionId: string): RoutineTargetLoss | null {
    const info = this.host.sessions.target?.(sessionId)
    return info ? info.refusal : 'deleted'
  }

  private clearRetry(bound: BoundState): void {
    if (bound.retry) clearTimeout(bound.retry)
    bound.retry = null
  }

  private liveOf(runId: string): L | null {
    const live = this.host.runs.get(runId)
    return live?.bound ? live : null
  }

  /** Whether the run still wants its prompt sent. */
  isActive(runId: string): boolean {
    return this.liveOf(runId)?.intent === null
  }

  /** A turn of the session took the run's prompt. */
  turnStarted(runId: string, joined: boolean): void {
    const live = this.liveOf(runId)
    if (!live || live.intent !== null) return
    const bound = live.bound!
    this.clearRetry(bound)
    bound.phase = 'running'
    bound.owns = !joined
    live.run.status = 'running'
    live.run.startedAt = this.host.now()
    if (joined) live.run.joined = true
    else delete live.run.joined
    this.host.resumeClock(live)
    this.host.changed(live)
  }

  /** That turn ended, or the agent read the prompt after it did. */
  turnEnded(runId: string, result: RunTurnResult): void {
    const live = this.liveOf(runId)
    if (!live || live.bound!.phase !== 'running') return
    const decision = evaluateRoutineTurnEnd({
      routine: undefined,
      intent: live.intent,
      previousTurn: null,
      result,
      hasOpenChildWork: false,
    })
    if (decision.action === 'finish') this.host.finish(live, decision.status, decision.end)
  }

  /**
   * The turn that took the prompt ended before the agent read it: stopping the run no longer stops
   * the session's turn. Put back in the session's queue, the prompt waits there for a turn of its
   * own, which `turnStarted` tells of.
   */
  turnLeft(runId: string, putBack: boolean): void {
    const live = this.liveOf(runId)
    if (!live) return
    const bound = live.bound!
    bound.owns = false
    if (!putBack || live.intent !== null) return
    bound.phase = 'sent'
    delete live.run.joined
    live.run.status = 'queued'
    this.host.stopClock(live)
    this.host.changed(live)
  }

  /** The live run whose prompt started the session's current turn, if one did. */
  owning(sessionId: string): L | null {
    for (const live of this.host.runs.values()) {
      if (live.bound?.sessionId === sessionId && live.bound.owns) return live
    }
    return null
  }

  /** The session dropped the prompt: nothing could hold its turn to the routine's level. */
  dropped(runId: string, why: RoutineDropReason = 'tooWide'): void {
    const live = this.liveOf(runId)
    if (live) this.host.finish(live, 'failed', { error: { message: t(`routines.target.${why}`) } })
  }

  /** A turn of the session ended: a run waiting for it tries again. */
  idle(sessionId: string): void {
    for (const live of this.host.runs.values()) {
      const bound = live.bound
      if (bound?.sessionId !== sessionId || bound.phase !== 'waiting') continue
      this.clearRetry(bound)
      bound.retry = setTimeout(() => void this.deliver(live), 0)
      bound.retry.unref?.()
    }
  }

  /** A scheduled time came while the routine's run still waits: it tries again now, once. */
  nudge(routineId: string): void {
    for (const live of this.host.runs.values()) {
      if (live.run.routineId === routineId && live.bound?.phase === 'waiting') {
        void this.deliver(live)
      }
    }
  }

  /** Stops the run: the turn it started, never one it only joined. */
  async cancel(live: L, intent: 'timed_out' | 'cancelled'): Promise<void> {
    const bound = live.bound!
    live.intent = intent
    this.clearRetry(bound)
    const own = bound.owns
    bound.owns = false
    this.host.finish(live, intent, {})
    if (!own) return
    await this.host.sessions.cancel(bound.sessionId).catch((error: unknown) => {
      this.host.log('warn', `Could not stop the run's turn: ${messageOf(error)}`)
    })
  }

  /**
   * The session is gone or takes no more runs: every routine bound to it turns off with the
   * reason, and its runs end. A routine bound to another session since keeps going.
   */
  lose(sessionId: string, reason: RoutineTargetLoss): void {
    const now = this.host.now()
    for (const routine of [...this.host.routines()]) {
      if (routine.targetSessionId !== sessionId || routine.targetLost) continue
      this.host.store({
        ...withoutWait(routine),
        enabled: false,
        targetLost: { at: now, reason },
        updatedAt: revisedAt(routine, now),
      })
      if (routine.enabled) {
        const title = t('routines.target.lostTitle', { name: routine.name })
        this.host.told(routine.agentId, title, t(`routines.target.${reason}`))
      }
    }
    const error = { message: t(`routines.target.${reason}`) }
    for (const live of [...this.host.runs.values()]) {
      const bound = live.bound
      if (bound?.sessionId !== sessionId) continue
      this.clearRetry(bound)
      bound.owns = false
      if (bound.phase === 'running') this.host.finish(live, 'interrupted', { error })
      else this.host.finish(live, 'skipped', { reason: 'session_unavailable', error })
    }
  }

  /** The host stops: no run tries again. */
  stop(): void {
    for (const live of this.host.runs.values()) {
      if (live.bound) this.clearRetry(live.bound)
    }
  }
}
