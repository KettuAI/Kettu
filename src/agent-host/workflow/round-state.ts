// What a round of a step is, read from its record.

import { stepModeOf, type StepPick, type StuckReason } from '@shared/workflow'
import { HostError, SESSION_CLOSING } from '../errors'
import { stepOf } from './graph'
import type { RoundRecord, TaskRecord, WaitingRecord } from './model'

export function samePick(a: StepPick | null, b: StepPick): boolean {
  return (
    a?.agentId === b.agentId &&
    a.model === b.model &&
    a.effort === b.effort &&
    (a.fast ?? null) === (b.fast ?? null) &&
    (a.serviceTier ?? null) === (b.serviceTier ?? null) &&
    (a.host ?? null) === (b.host ?? null) &&
    (a.project ?? null) === (b.project ?? null) &&
    (a.permissionMode ?? null) === (b.permissionMode ?? null)
  )
}

/**
 * Why a round is left for Retry when the host starts with its tasks paused, or null when starting
 * does nothing with it (it already waits for the user or a plan limit).
 */
export function heldAtStart(round: RoundRecord): StuckReason | null {
  if (round.state === 'queued' || round.state === 'starting') return 'start_failed'
  if (round.limited || round.question || round.awaitingUser || round.heldByUser) {
    return null
  }
  if (round.state === 'picking' || round.state === 'working') {
    if (!round.sessionId) return 'start_failed'
    return round.state === 'picking' ? 'no_pick' : 'no_report'
  }
  return null
}

/** Freezes actionable `task.waiting` entries on `load({ hold: true })` until explicitly retried. */
export function holdWaitingEntriesAtStart(
  task: TaskRecord,
  isJoinReady: (stepId: string) => boolean,
): boolean {
  if (task.circuitBreaker?.tripped) return false
  let changed = false
  for (const waiting of task.waiting) {
    if (waiting.heldAtStart || waiting.blocked?.kind === 'picking') continue
    if (waiting.blocked !== null || isJoinReady(waiting.stepId)) {
      waiting.heldAtStart = true
      changed = true
    }
  }
  return changed
}

/** Clears a waiting step's block reason and any startup hold so it may advance again. */
export function unblockWaiting(waiting: WaitingRecord): void {
  waiting.blocked = null
  delete waiting.heldAtStart
}

/** Whether a stuck round with a resumable reason still has a reachable session to continue in. */
export function canResumeStuckRoundInSession(
  round: Pick<RoundRecord, 'sessionId' | 'hostId'>,
  hasLocalSession: (sessionId: string) => boolean,
): boolean {
  return Boolean(round.sessionId) && (Boolean(round.hostId) || hasLocalSession(round.sessionId!))
}

/** Returns local and qualified remote session id keys for a single round's AgentInbox cleanup. */
export function roundInboxSessionIds(round: Pick<RoundRecord, 'sessionId' | 'hostId'>): string[] {
  if (!round.sessionId) return []
  return round.hostId
    ? [`kettu-host:${round.hostId}:${round.sessionId}`, round.sessionId]
    : [round.sessionId]
}

/** Collects all local and remote step session id keys across `task`'s rounds for AgentInbox cleanup. */
export function inboxSessionIdsOf(task: TaskRecord): string[] {
  const ids = new Set<string>()
  for (const round of task.rounds) {
    for (const id of roundInboxSessionIds(round)) ids.add(id)
  }
  return [...ids]
}

/** A round here that was queued and given up before it started, so it did nothing. */
function neverStarted(round: RoundRecord): boolean {
  return round.state === 'stopped' && round.startedAt === null && !round.sessionId && !round.hostId
}

/** Whether the round before this one of its step was refused for the very same choice. */
export function refusedBefore(task: TaskRecord, round: RoundRecord): boolean {
  const before = task.rounds.findLast((r) => r.stepId === round.stepId && r !== round)
  return before !== undefined && neverStarted(before) && round.by !== null
    ? samePick(before.by, round.by)
    : false
}

/**
 * Drops the rounds a step repeated without ever starting, which older versions could add without
 * end, and keeps the last of each such run. True when the record changed.
 */
export function dropRepeatedRounds(task: TaskRecord): boolean {
  const last = new Map<string, RoundRecord>()
  const dropped = new Set<RoundRecord>()
  for (const round of task.rounds) {
    const before = last.get(round.stepId)
    if (
      before &&
      neverStarted(before) &&
      neverStarted(round) &&
      round.by &&
      samePick(before.by, round.by)
    ) {
      // Who picked it is told by the first of the run, since that one names a round that is kept.
      round.pickedBy = before.pickedBy
      dropped.add(before)
    }
    last.set(round.stepId, round)
  }
  if (dropped.size === 0) return false
  task.rounds = task.rounds.filter((round) => !dropped.has(round))
  const count = new Map<string, number>()
  for (const round of task.rounds) {
    const n = (count.get(round.stepId) ?? 0) + 1
    count.set(round.stepId, n)
    round.n = n
  }
  return true
}

/** 判断工作流步骤是否开启了多轮自由对话模式（`mode: 'collab'` 或 v1 `interactive: true`）。 */
export function isInteractiveStep(task: TaskRecord, stepId: string): boolean {
  const step = stepOf(task.workflow, stepId)
  return step !== undefined && (stepModeOf(step) === 'collab' || step.interactive === true)
}

export function isReportStuck(round: RoundRecord): boolean {
  return round.state === 'stuck' && round.stuck?.reason === 'no_report' && round.picks === null
}

/** Unlike a missing report, this waits for the user: the agent cannot report again by itself. */
export function isPathsStuck(round: RoundRecord): boolean {
  return round.state === 'stuck' && round.stuck?.reason === 'paths_outside'
}

export function isPickStuck(round: RoundRecord): boolean {
  return (
    round.state === 'stuck' &&
    round.picks !== null &&
    (round.stuck?.reason === 'no_pick' || round.stuck?.reason === 'picks_refused')
  )
}

/** Whether a round handed in its work and its agent has yet to pick who does the next steps. */
export function owesPicks(round: RoundRecord): boolean {
  return round.state === 'picking' || isPickStuck(round)
}

/**
 * Whether a round handed in its work and only something after it is open still: the user's review,
 * its picks of who does the next steps, or a send back that was taken as often as it may be.
 */
export function hasHandedIn(round: RoundRecord): boolean {
  return (
    round.state === 'reviewing' ||
    owesPicks(round) ||
    (round.state === 'stuck' && round.stuck?.reason === 'send_back_limit')
  )
}

/**
 * Whether `pinStep` should stop and re-queue a stuck round: only recoverable failures whose
 * pinned target actually changed, never completed rounds gated by `send_back_limit`.
 */
export function canTakeOverStuckRound(
  round: RoundRecord | undefined,
  resolvedPin: StepPick,
): round is RoundRecord {
  return (
    round !== undefined &&
    round.stuck?.reason !== 'send_back_limit' &&
    !samePick(round.by, resolvedPin)
  )
}

/** Whether a session send error is a transient busy state rather than a permanent refusal. */
export function isTransientBusyError(error: unknown): boolean {
  return (
    error instanceof HostError &&
    error.code === 'busy' &&
    (error.data as { reason?: unknown } | undefined)?.reason !== SESSION_CLOSING
  )
}

/** A task's title from its requirement. */
export function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() || 'Task'
}
