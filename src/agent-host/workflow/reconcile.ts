// Reconciles local workflow rounds whose step session was archived, deleted, or failed, or whose
// worktree disappeared, so abandoned tasks settle out of running and freeze their elapsed timers.

import type { SessionSummary } from '@shared/agent-host'
import type { StuckReason } from '@shared/workflow'
import type { WorktreeRecord } from '../storage'
import type { TaskWorktreeRemoval } from './branch-worktrees'
import type { LaneRecord, RoundRecord, TaskRecord } from './model'
import { LIVE } from './views'

export interface AbandonedRoundFinding {
  reason: StuckReason
  detail: string | null
  clearSession?: boolean
  detachSession?: boolean
  markLaneRemoved?: boolean
}

export interface AbandonedRoundCandidate {
  taskId: string
  roundId: string
  sessionId: string | null
  laneId: string
  worktreePath: string | null
  finding: AbandonedRoundFinding
}

export interface RoundSessionReader {
  has(sessionId: string): boolean
  summary?(sessionId: string): SessionSummary | null
}

function worktreeSummaryGone(summary: SessionSummary | null): boolean {
  const state = summary?.worktree?.state
  return state === 'gone' || state === 'removed'
}

/**
 * Inspects a local `working` or `picking` round against its session state and worktree health.
 * Returns a finding when the round can no longer make progress on its own.
 */
export function inspectLocalRoundSession(
  round: RoundRecord,
  summary: SessionSummary | null,
  sessionExists: boolean,
  now: number,
  options?: { worktreeGone?: boolean; onlyFatal?: boolean },
): AbandonedRoundFinding | null {
  const worktreeGone = options?.worktreeGone === true || worktreeSummaryGone(summary)
  if (!round.sessionId) {
    return {
      reason: 'start_failed',
      detail: 'Interrupted by a restart before the step session was recorded.',
      ...(worktreeGone ? { markLaneRemoved: true } : {}),
    }
  }
  if (!sessionExists) {
    return {
      reason: 'session_gone',
      detail: null,
      clearSession: true,
      detachSession: true,
      ...(worktreeGone ? { markLaneRemoved: true } : {}),
    }
  }
  if (summary?.archivedAt != null) {
    return {
      reason: 'session_gone',
      detail: 'Step session was archived.',
      detachSession: true,
      ...(worktreeGone ? { markLaneRemoved: true } : {}),
    }
  }
  if (worktreeGone) {
    return {
      reason: 'start_failed',
      detail: 'Step worktree is no longer available.',
      markLaneRemoved: true,
    }
  }
  if (options?.onlyFatal || !summary) return null
  const active =
    summary.status === 'running' ||
    summary.status === 'starting' ||
    summary.status === 'awaiting_permission' ||
    summary.permissionCount > 0
  if (active) return null
  const continuesAt = summary.lastTurn?.continuesAt
  if (typeof continuesAt === 'number' && continuesAt > now) return null
  if (summary.lastTurn?.reason === 'limit' && summary.lastTurn.continuePaused) return null
  const lastTurnEndedAt = summary.lastTurn?.endedAt
  const staleBeforeResume =
    round.resumedAt != null &&
    (lastTurnEndedAt !== undefined
      ? lastTurnEndedAt <= round.resumedAt
      : typeof summary.updatedAt === 'number' && summary.updatedAt <= round.resumedAt)
  const lastTurnFailed =
    (summary.status === 'closed' || summary.status === 'ready') &&
    summary.lastTurn?.reason === 'failed' &&
    !staleBeforeResume &&
    (round.startedAt === null || summary.lastTurn.endedAt >= round.startedAt)
  const failed = (summary.status === 'failed' && !staleBeforeResume) || lastTurnFailed
  if (!failed) return null
  return {
    reason: round.state === 'picking' ? 'no_pick' : 'no_report',
    detail: summary.error ?? summary.lastTurn?.error ?? 'Step session failed.',
  }
}

/** Checks disk existence once per unique lane worktree across active local working/picking rounds. */
export async function findMissingLaneWorktrees(
  tasks: Iterable<TaskRecord>,
  worktrees: Pick<TaskWorktreeRemoval, 'folderExists'> | null,
): Promise<Set<string>> {
  const missing = new Set<string>()
  const check = worktrees?.folderExists
  if (!check) return missing
  const checked = new Map<string, boolean>()
  for (const task of tasks) {
    if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
    for (const round of task.rounds) {
      if (round.hostId || round.pausedByCircuitBreaker) continue
      if (round.state !== 'working' && round.state !== 'picking') continue
      const lane = task.lanes.find((entry) => entry.id === round.lane)
      const worktree = lane?.worktree
      if (!lane || !worktree) continue
      if (lane.state === 'removed') {
        missing.add(worktree.path)
        continue
      }
      let exists = checked.get(worktree.path)
      if (exists === undefined) {
        exists = await check(worktree).catch(() => true)
        checked.set(worktree.path, exists)
      }
      if (!exists) missing.add(worktree.path)
    }
  }
  return missing
}

/** Scans running tasks for local `working`/`picking` rounds whose session or worktree is abandoned. */
export async function findAbandonedLocalRounds(
  tasks: Iterable<TaskRecord>,
  deps: {
    sessions: RoundSessionReader
    worktrees: Pick<TaskWorktreeRemoval, 'folderExists'> | null
    now: () => number
  },
): Promise<AbandonedRoundCandidate[]> {
  const snapshot = [...tasks]
  const missingWorktrees = await findMissingLaneWorktrees(snapshot, deps.worktrees)
  const now = deps.now()
  const out: AbandonedRoundCandidate[] = []
  for (const task of snapshot) {
    if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
    for (const round of task.rounds) {
      if (round.hostId || round.pausedByCircuitBreaker) continue
      if (round.state !== 'working' && round.state !== 'picking') continue
      const lane = task.lanes.find((entry) => entry.id === round.lane)
      const worktreeGone =
        lane?.worktree != null &&
        (lane.state === 'removed' || missingWorktrees.has(lane.worktree.path))
      const canInspectSession = deps.sessions.summary !== undefined
      const sessionExists = !canInspectSession
        ? true
        : round.sessionId !== null && deps.sessions.has(round.sessionId)
      const summary =
        canInspectSession && sessionExists && round.sessionId
          ? (deps.sessions.summary!(round.sessionId) ?? null)
          : null
      const finding = inspectLocalRoundSession(round, summary, sessionExists, now, {
        worktreeGone,
        onlyFatal: Boolean(round.limited || round.heldByUser),
      })
      if (!finding) continue
      out.push({
        taskId: task.id,
        roundId: round.id,
        sessionId: round.sessionId,
        laneId: round.lane,
        worktreePath: lane?.worktree?.path ?? null,
        finding,
      })
    }
  }
  return out
}

export interface ReconcileRoundHost {
  bySession: Map<string, { taskId: string; roundId: string }>
  clearRoundTracking(roundId: string): void
  stick(round: RoundRecord, reason: StuckReason, detail: string | null): void
  now(): number
}

/** Applies an abandoned-round finding to a live local round while holding the engine lock. */
export function applyAbandonedLocalRound(
  host: ReconcileRoundHost,
  task: TaskRecord,
  round: RoundRecord,
  finding: AbandonedRoundFinding,
): boolean {
  if (task.status !== 'running' || task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) {
    return false
  }
  if (round.state !== 'working' && round.state !== 'picking') return false
  const sid = round.sessionId
  if (sid && (finding.detachSession || finding.clearSession)) {
    const mapped = host.bySession.get(sid)
    if (mapped && mapped.taskId === task.id && mapped.roundId === round.id) {
      host.bySession.delete(sid)
    }
  }
  if (sid && finding.clearSession) {
    for (const entry of task.rounds) {
      if (entry.sessionId === sid) entry.sessionId = null
    }
  }
  if (finding.markLaneRemoved) {
    const lane = task.lanes.find((entry) => entry.id === round.lane)
    if (lane?.worktree && lane.state !== 'removed') lane.state = 'removed'
  }
  round.limited = null
  host.stick(round, finding.reason, finding.detail)
  return true
}

/** Settles a local round when its step session is deleted (`sessionGone`) or archived (`sessionArchived`). */
export function applyStepSessionRemovedOrArchived(
  host: ReconcileRoundHost,
  task: TaskRecord,
  round: RoundRecord,
  sessionId: string,
  kind: 'gone' | 'archived',
): boolean {
  host.bySession.delete(sessionId)
  host.clearRoundTracking(round.id)
  round.asking = false
  let changed = false
  if (task.status === 'running' && LIVE.has(round.state) && round.state !== 'reviewing') {
    round.limited = null
    if (kind === 'archived' && round.state === 'stuck') {
      if (
        round.stuck?.reason === 'no_report' ||
        round.stuck?.reason === 'no_pick' ||
        round.stuck?.reason === 'picks_refused' ||
        round.stuck?.reason === 'paths_outside'
      ) {
        round.stuck = { reason: 'session_gone', detail: 'Step session was archived.' }
        round.endedAt ??= host.now()
        changed = true
      }
    } else if (round.state !== 'stuck' || kind === 'gone') {
      host.stick(round, 'session_gone', kind === 'archived' ? 'Step session was archived.' : null)
      changed = true
    }
  }
  if (kind === 'gone') {
    for (const entry of task.rounds) {
      if (entry.sessionId === sessionId) {
        entry.sessionId = null
        changed = true
      }
    }
  }
  return changed || kind === 'gone'
}

/** Evaluates a local `working`/`picking` round on boot; returns true if already settled as abandoned. */
export function reconcileBootLocalRound(
  host: ReconcileRoundHost,
  task: TaskRecord,
  round: RoundRecord,
  deps: {
    sessions: RoundSessionReader
    missingWorktrees: ReadonlySet<string>
    onlyFatal?: boolean
    checkMissingSession?: boolean
  },
): boolean {
  if (round.hostId) return false
  const lane = task.lanes.find((entry) => entry.id === round.lane)
  const worktreeGone =
    lane?.worktree != null &&
    (lane.state === 'removed' || deps.missingWorktrees.has(lane.worktree.path))
  const canInspectSession = deps.sessions.summary !== undefined
  const checkExists = canInspectSession || deps.checkMissingSession === true
  const sessionExists = !checkExists
    ? true
    : round.sessionId !== null && deps.sessions.has(round.sessionId)
  const summary =
    canInspectSession && sessionExists && round.sessionId
      ? (deps.sessions.summary!(round.sessionId) ?? null)
      : null
  const finding = inspectLocalRoundSession(round, summary, sessionExists, host.now(), {
    worktreeGone,
    onlyFatal: deps.onlyFatal === true || Boolean(round.limited || round.heldByUser),
  })
  if (!finding) return false
  return applyAbandonedLocalRound(host, task, round, finding)
}

/** Runs an out-of-lock scan and settles any abandoned local rounds under `locked`. */
export async function reconcileAbandonedRoundsInEngine(engine: {
  closed: boolean
  tasks: ReadonlyMap<string, TaskRecord>
  sessions: RoundSessionReader
  worktrees: Pick<TaskWorktreeRemoval, 'folderExists'> | null
  host: ReconcileRoundHost
  locked<T>(fn: () => T | Promise<T>): Promise<T>
  roundOf(taskId: string, roundId: string): { task: TaskRecord; round: RoundRecord } | null
  save(task: TaskRecord): void
  pump(): void
}): Promise<boolean> {
  if (engine.closed) return false
  const candidates = await findAbandonedLocalRounds(engine.tasks.values(), {
    sessions: engine.sessions,
    worktrees: engine.worktrees,
    now: () => engine.host.now(),
  })
  if (engine.closed || candidates.length === 0) return false
  return engine.locked(() => {
    if (engine.closed) return false
    const now = engine.host.now()
    const touched = new Set<TaskRecord>()
    for (const item of candidates) {
      const found = engine.roundOf(item.taskId, item.roundId)
      if (!found) continue
      const { task, round } = found
      if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
      if (round.hostId || round.pausedByCircuitBreaker) continue
      if (round.state !== 'working' && round.state !== 'picking') continue
      if (round.sessionId !== item.sessionId) continue
      // Re-inspect live session & lane state under lock so a round resumed or healed mid-scan is never killed.
      const liveLane = task.lanes.find((entry) => entry.id === round.lane)
      const worktreeGone =
        liveLane?.worktree != null &&
        (liveLane.state === 'removed' ||
          (item.finding.markLaneRemoved === true && liveLane.worktree.path === item.worktreePath))
      const canInspectSession = engine.sessions.summary !== undefined
      const sessionExists = !canInspectSession
        ? true
        : round.sessionId !== null && engine.sessions.has(round.sessionId)
      const summary =
        canInspectSession && sessionExists && round.sessionId
          ? (engine.sessions.summary!(round.sessionId) ?? null)
          : null
      const liveFinding = inspectLocalRoundSession(round, summary, sessionExists, now, {
        worktreeGone,
        onlyFatal: Boolean(round.limited || round.heldByUser),
      })
      if (!liveFinding) continue
      if (applyAbandonedLocalRound(engine.host, task, round, liveFinding)) {
        touched.add(task)
      }
    }
    for (const task of touched) engine.save(task)
    if (touched.size > 0) engine.pump()
    return touched.size > 0
  })
}

/** Restores a stuck round back into an active state and clears its frozen `endedAt` timestamp. */
export function resumeStuckRoundState(
  round: RoundRecord,
  nextState: 'working' | 'picking',
  resumedAt?: number,
): void {
  round.state = nextState
  round.stuck = null
  round.endedAt = null
  if (resumedAt !== undefined) round.resumedAt = resumedAt
}

/** Whether a lane's recorded worktree is marked removed or missing on disk and must be recreated. */
export async function isLaneWorktreeMissing(
  lane: LaneRecord,
  worktrees: Pick<TaskWorktreeRemoval, 'folderExists'> | null,
): Promise<boolean> {
  const worktree: WorktreeRecord | null = lane.worktree
  if (!worktree) return false
  if (lane.state === 'removed') return true
  if (!worktrees?.folderExists) return false
  return !(await worktrees.folderExists(worktree).catch(() => true))
}

/**
 * Checks whether `lane` lost its worktree on disk before launching a retry round, recreating
 * `main`'s worktree when the project is a Git repo or clearing a parallel lane so launch recreates it.
 */
export async function repairMissingLaneWorktree(params: {
  taskId: string
  roundId: string
  task: TaskRecord
  round: RoundRecord
  mainLaneId: string
  worktrees:
    | (Pick<TaskWorktreeRemoval, 'folderExists' | 'remove'> & {
        create(
          projectPath: string,
          request: { base: string; branch?: string; repositories?: string[]; text: string },
          first?: Pick<TaskRecord['first'], 'agentId' | 'options'>,
        ): Promise<WorktreeRecord>
      })
    | null
  isGitRepo(projectPath: string): Promise<boolean>
  locked<T>(fn: () => T | Promise<T>): Promise<T>
  isStartingRound(): boolean
  pauseStartingRoundOnBreaker(): void
  save(): void
  log(level: 'warn', message: string): void
}): Promise<
  | { kind: 'ok' }
  | { kind: 'abort' }
  | {
      kind: 'recreated_main'
      created: { projectPath: string; lane: LaneRecord; worktree: WorktreeRecord }
    }
> {
  const { task, round, mainLaneId, worktrees } = params
  if (round.hostId) return { kind: 'ok' }
  const snapshot = await params.locked(() => {
    if (!params.isStartingRound()) {
      params.pauseStartingRoundOnBreaker()
      return null
    }
    const lane = task.lanes.find((l) => l.id === round.lane)
    return lane ? { lane, worktree: lane.worktree ? structuredClone(lane.worktree) : null } : null
  })
  if (!snapshot) return { kind: 'abort' }
  if (!snapshot.worktree) return { kind: 'ok' }
  const missing = await isLaneWorktreeMissing(snapshot.lane, worktrees)
  if (!missing) return { kind: 'ok' }

  if (snapshot.lane.id !== mainLaneId) {
    const ok = await params.locked(() => {
      if (!params.isStartingRound()) {
        params.pauseStartingRoundOnBreaker()
        return false
      }
      const lane = task.lanes.find((l) => l.id === round.lane)
      if (lane) {
        lane.worktree = null
        lane.state = 'open'
        params.save()
      }
      return true
    })
    return ok ? { kind: 'ok' } : { kind: 'abort' }
  }

  const canRecreate = worktrees !== null && (await params.isGitRepo(task.projectPath))
  if (!canRecreate) {
    const ok = await params.locked(() => {
      if (!params.isStartingRound()) {
        params.pauseStartingRoundOnBreaker()
        return false
      }
      const lane = task.lanes.find((l) => l.id === mainLaneId)
      if (lane) {
        lane.worktree = null
        lane.state = 'open'
        params.save()
      }
      return true
    })
    return ok ? { kind: 'ok' } : { kind: 'abort' }
  }

  const createdWorktree = await worktrees.create(
    task.projectPath,
    { base: 'HEAD', text: task.title },
    task.first,
  )
  const attached = await params.locked((): LaneRecord | null => {
    if (!params.isStartingRound()) {
      params.pauseStartingRoundOnBreaker()
      return null
    }
    const lane = task.lanes.find((l) => l.id === mainLaneId)
    if (!lane) return null
    lane.worktree = createdWorktree
    lane.state = 'open'
    params.save()
    return lane
  })
  if (!attached) {
    const result = await worktrees.remove(
      { projectPath: task.projectPath, record: createdWorktree, into: [] },
      'delete',
    )
    if (!result.removed) {
      params.log('warn', `Kept a cancelled lane worktree at ${createdWorktree.path}`)
    }
    return { kind: 'abort' }
  }
  return {
    kind: 'recreated_main',
    created: { projectPath: task.projectPath, lane: attached, worktree: createdWorktree },
  }
}
