// What the user changes about a running flow: a step left out or taken in again, the task ended
// early as done, and a finished step's outcome chosen anew.
//
// A step left out gets no round. Its arrow is passed from its waiting entry, which stays stored
// until then: passing may cut or merge branches, which takes a while, and a restart in between
// finds the entry and passes it.

import { canFinishEarly } from '@shared/task-steps'
import {
  canSkipStep,
  isBackArrow,
  wayForward,
  type StepUserInput,
  type SentBack,
  type TaskEnd,
  type TaskView,
  type Workflow,
  type WorkflowOutcome,
  type WorkflowStep,
} from '@shared/workflow'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { WorktreeRecord } from '../storage'
import { reopenEndedTask } from './breaker'
import { begun } from './cut-short'
import type { TaskGit } from './git'
import { arrowKey, forwardReach, outcomeOf, stepOf } from './graph'
import { isLeftOut, landing, putBack } from './left-out'
import type {
  CutRound,
  LaneRecord,
  PassedStep,
  RoundRecord,
  TaskRecord,
  WaitingRecord,
} from './model'
import { hasHandedIn, holdWaitingEntriesAtStart, owesPicks, unblockWaiting } from './round-state'
import { laneOf, LIVE, summaryOf, WORKING } from './views'
import {
  abortWorktreeMerge,
  mergeWorktreeBranch,
  worktreeMergeState,
  worktreeUncommitted,
} from './worktree-git'

const MAIN = 'main'

/** What reaching a step brings along. */
export interface Arrival {
  sentBack?: SentBack
  retryNote?: string | null
  userInput?: StepUserInput | null
}

export interface ChangeOptions {
  /** Whoever makes the change gets the state after it as the answer, so an end needs no report. */
  answered?: boolean
}

/** What it needs of the engine. Everything runs under the engine's lock. */
export interface FlowChangesHost {
  locked<T>(run: () => Promise<T>, options?: ChangeOptions): Promise<T>
  task(taskId: string): TaskRecord
  view(task: TaskRecord): TaskView
  now(): number
  closed(): boolean
  git: TaskGit
  /** Aborted when the engine closes. */
  signal: AbortSignal
  /** Runs what merges into a worktree once nothing else does. */
  mergeLock<T>(into: WorktreeRecord, run: () => Promise<T>): Promise<T>
  log(level: 'info' | 'warn', message: string): void
  hasSession(sessionId: string): boolean
  isCleaningLane?(taskId: string, laneId: string): boolean
  save(task: TaskRecord): void
  pump(): void
  advance(task: TaskRecord): void
  activate(task: TaskRecord, stepId: string, lane: string, extra: Arrival): void
  joinReady(task: TaskRecord, stepId: string): boolean
  laneOfJoin(task: TaskRecord, arrivals: string[]): string
  isUnder(task: TaskRecord, laneId: string, ancestorId: string): boolean
  split(task: TaskRecord, laneId: string, targets: string[]): Promise<void>
  stopRound(task: TaskRecord, round: RoundRecord): void
  /** Stops what the round's session does, whatever becomes of the round. */
  stopSession(task: TaskRecord, round: RoundRecord): void
  stopFrom(task: TaskRecord, target: string, except: string, keepLanes: readonly string[]): void
  afterReport(task: TaskRecord, round: RoundRecord): Promise<unknown>
  follow(task: TaskRecord, round: RoundRecord): Promise<unknown>
  /** Closes a round as done, without following its outcome. */
  settle(task: TaskRecord, round: RoundRecord): void
  end(
    task: TaskRecord,
    from: Pick<RoundRecord, 'id' | 'lane' | 'merge'>,
    end: TaskEnd,
  ): Promise<boolean>
  finish(task: TaskRecord, end: TaskEnd): void
  relocate(task: TaskRecord, source: WorktreeRecord, into: WorktreeRecord): Promise<unknown>
}

const refused = (message: string): HostError => new HostError('conflict', message)

/** The step a task starts with when `skip` is left out; throws when those cannot be. */
export function firstStep(workflow: Workflow, skip: readonly string[]): WorkflowStep {
  for (const id of skip) {
    const step = stepOf(workflow, id)
    if (!step) throw invalidParams(t('tasks.noStep'))
    if (!canSkipStep(workflow, id, skip)) throw refused(t('tasks.cannotSkip', { step: step.name }))
  }
  const start = workflow.steps[0]!
  const first = stepOf(workflow, landing(workflow, skip, [start.id])[0] ?? '')
  if (!first) throw refused(t('tasks.cannotSkip', { step: start.name }))
  return first
}

/** The round as it is now, to go back to; null for one that has not begun. */
export function cutOf(round: RoundRecord): CutRound | null {
  const { state } = round
  switch (state) {
    case 'working':
    case 'picking':
      return round.sessionId ? { roundId: round.id, state, stuck: null } : null
    case 'reviewing':
    case 'person':
    case 'stuck':
      return { roundId: round.id, state, stuck: round.stuck ? { ...round.stuck } : null }
    default:
      return null
  }
}

/**
 * The branch an ended task goes on in after a round: the round's own while its folder is there,
 * the task's once it is merged or gone.
 */
function laneAfterEnd(task: TaskRecord, laneId: string): string {
  const lane = laneOf(task, laneId)
  const kept = lane?.state === 'abandoned' && (lane.kept?.length ?? 0) > 0
  return lane?.state === 'open' || kept ? laneId : MAIN
}

function count(task: TaskRecord, stepId: string, outcome: string, by: 1 | -1): void {
  const key = arrowKey(stepId, outcome)
  const taken = (task.arrows[key] ?? 0) + by
  if (taken > 0) task.arrows[key] = taken
  else delete task.arrows[key]
}

/** True when every dropped sibling arrival was already completed or passed before being cut. */
export function isFinishedArrival(
  task: TaskRecord,
  waiting: WaitingRecord,
  droppedBeside: readonly string[],
  passedBefore: Readonly<Record<string, PassedStep>>,
): boolean {
  if (waiting.heldAtStart || waiting.launch || waiting.blocked || waiting.picker || waiting.cut) {
    return false
  }
  return droppedBeside.every((laneId) => {
    const fromRound = task.rounds.some((r) => {
      if (r.notRedone) return false
      if (
        r.stepId === waiting.stepId &&
        r.lane === laneId &&
        (r.merge !== null || (laneId === MAIN && !waiting.sentBack))
      )
        return true
      if (r.state !== 'done' || (r.lane !== laneId && !r.merge?.lanes.includes(laneId))) {
        return false
      }
      const doneStep = stepOf(task.workflow, r.stepId)
      const outcome = doneStep ? outcomeOf(doneStep, r.outcome ?? '') : undefined
      return outcome
        ? landing(task.workflow, task.skipped ?? [], outcome.to).includes(waiting.stepId)
        : false
    })
    if (fromRound) return true
    return Object.entries(passedBefore).some(([passedId, passed]) => {
      if (!passed.arrivals.includes(laneId)) return false
      const way = wayForward(task.workflow, passedId)
      return way
        ? landing(task.workflow, task.skipped ?? [], way.to).includes(waiting.stepId)
        : false
    })
  })
}

export class FlowChanges {
  /** The tasks whose left out steps are about to be passed. */
  private readonly due = new Set<string>()

  constructor(private readonly host: FlowChangesHost) {}

  /** Leaves a step out, or takes it in again. */
  skipStep(
    taskId: string,
    stepId: string,
    skip: boolean,
    options?: ChangeOptions,
  ): Promise<TaskView> {
    return this.host.locked(async () => {
      const task = this.running(taskId)
      const step = stepOf(task.workflow, stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      if (skip !== isLeftOut(task, stepId)) {
        if (skip) await this.leaveOut(task, step)
        else this.takeIn(task, stepId)
        await this.goOn(task)
      }
      return this.host.view(task)
    }, options)
  }

  private async leaveOut(task: TaskRecord, step: WorkflowStep): Promise<void> {
    if (!canSkipStep(task.workflow, step.id, task.skipped ?? [])) {
      throw refused(t('tasks.cannotSkip', { step: step.name }))
    }
    const latest = task.rounds.findLast((r) => r.stepId === step.id)
    const live = latest && LIVE.has(latest.state) ? latest : undefined
    const waiting = task.waiting.find((w) => w.stepId === step.id)
    if (!live && !waiting && latest?.state === 'done' && !this.stillComes(task, step.id)) {
      throw refused(t('tasks.skipAlreadyDone', { step: step.name }))
    }
    // The work of a step on another computer is not in the folder here.
    if (live && !live.hostId) {
      const left = await this.leftBehind(task, live, live.lane, wayForward(task.workflow, step.id))
      if (left > 0) throw refused(t('tasks.skipUncommitted', { count: left }))
    }

    task.skipped = [...(task.skipped ?? []), step.id]
    if (live) {
      const cut = cutOf(live)
      this.host.stopRound(task, live)
      if (task.ending?.roundId === live.id) task.ending = null
      for (const other of task.waiting) if (other.picker === live.id) other.picker = null
      task.waiting = task.waiting.filter((w) => w !== waiting)
      task.waiting.push({
        stepId: step.id,
        since: this.host.now(),
        arrivals: [
          ...new Set([live.lane, ...(live.merge?.lanes ?? []), ...(waiting?.arrivals ?? [])]),
        ],
        sentBack: live.sentBack,
        retryNote: live.retryNote,
        ...(live.userInput ? { userInput: structuredClone(live.userInput) } : {}),
        blocked: null,
        picker: null,
        ...(cut ? { cut } : {}),
      })
    } else if (waiting) {
      unblockWaiting(waiting)
      waiting.picker = null
    }
    // Its session was told to stop, so a restart from here on must not wake it.
    this.host.save(task)
    await this.dropPick(task, step.id)
  }

  /** Whether the flow can still come to a step, from what goes on or waits before it. */
  private stillComes(task: TaskRecord, stepId: string): boolean {
    const from = [...task.rounds.filter((r) => LIVE.has(r.state)), ...task.waiting]
    return from.some((at) => forwardReach(task.workflow, at.stepId).has(stepId))
  }

  /** An agent that still owes its pick for a step left out does not have to make it. */
  private async dropPick(task: TaskRecord, stepId: string): Promise<void> {
    for (const round of [...task.rounds]) {
      const { picks } = round
      if (!picks?.needed.includes(stepId)) continue
      if (!owesPicks(round)) continue
      picks.needed = picks.needed.filter((id) => id !== stepId)
      if (picks.needed.every((id) => picks.made.includes(id))) {
        await this.host.afterReport(task, round)
      }
    }
  }

  /**
   * How many files of a round's folder would not reach the next step when the task goes on along
   * `way`: those not committed stay behind when its branch is merged away or split.
   */
  private async leftBehind(
    task: TaskRecord,
    round: RoundRecord,
    laneId: string,
    way: WorkflowOutcome | null,
    includeCutBeside = false,
  ): Promise<number> {
    const lane = laneOf(task, laneId)
    if (!lane?.worktree || lane.state === 'removed') return 0
    if (!this.leavesFolder(task, round, laneId, way, includeCutBeside)) return 0
    const { left, error } = await worktreeUncommitted(
      this.host.git,
      lane.worktree,
      this.host.signal,
    )
    if (error !== null) throw refused(error)
    return left.length
  }

  private leavesFolder(
    task: TaskRecord,
    round: RoundRecord,
    laneId: string,
    first: WorkflowOutcome | null,
    includeCutBeside = false,
  ): boolean {
    const branch = laneId !== MAIN
    for (let way = first; way;) {
      if (way.end !== null) return branch && way.end === 'done'
      if (way.to.length > 1) return true
      const next = way.to[0]!
      if (branch && this.meetsOthers(task, round, laneId, next, includeCutBeside)) return true
      if (!isLeftOut(task, next)) return false
      way = wayForward(task.workflow, next)
    }
    return false
  }

  /** Whether other branches come, or came, to a step after this round. */
  private meetsOthers(
    task: TaskRecord,
    round: RoundRecord,
    laneId: string,
    stepId: string,
    includeCutBeside = false,
  ): boolean {
    const others = [
      ...task.rounds.filter((r) => r !== round && LIVE.has(r.state)),
      ...task.waiting.filter((w) => w.stepId !== stepId),
    ]
    const since = task.rounds.slice(task.rounds.indexOf(round) + 1)
    const cutBeside = includeCutBeside
      ? (round.cutBeside ?? []).flatMap((entry) => {
          const arrivals = entry.arrivals.filter((id) => laneOf(task, id)?.state !== 'merged')
          return arrivals.length > 0 ? [{ ...entry, arrivals }] : []
        })
      : []
    return (
      others.some((other) => forwardReach(task.workflow, other.stepId).has(stepId)) ||
      task.waiting.some((w) => w.stepId === stepId && w.arrivals.some((id) => id !== laneId)) ||
      since.some((r) => r.stepId === stepId && r.state !== 'stopped' && r.lane !== laneId) ||
      cutBeside.some(
        (entry) => entry.stepId !== stepId && forwardReach(task.workflow, entry.stepId).has(stepId),
      ) ||
      cutBeside.some(
        (entry) => entry.stepId === stepId && entry.arrivals.some((id) => id !== laneId),
      )
    )
  }

  /** Takes a step in again: the task goes back to it if it was passed. */
  private takeIn(task: TaskRecord, stepId: string): void {
    const waiting = task.waiting.find((w) => w.stepId === stepId)
    const passed = this.undoPass(task, stepId)
    putBack(task, stepId)
    if (task.ending?.stepId === stepId) task.ending = null
    const at = passed ?? (waiting?.cut ? waiting : null)
    if (!at) return
    task.waiting = task.waiting.filter((w) => w.stepId !== stepId)
    if (at.cut && this.goBackTo(task, at.cut)) return
    for (const lane of at.arrivals) {
      this.host.activate(task, stepId, lane, {
        ...(at.sentBack ? { sentBack: at.sentBack } : {}),
        retryNote: at.retryNote,
        userInput: at.userInput ?? null,
      })
    }
  }

  /** Stops what came after a step the task passed; null when it has not passed it. */
  undoPass(task: TaskRecord, stepId: string): PassedStep | null {
    const passed = task.passed?.[stepId]
    if (!passed) return null
    const way = wayForward(task.workflow, stepId)
    if (way) count(task, stepId, way.name, -1)
    this.rewind(task, stepId, passed.arrivals, passed.after)
    return passed
  }

  /** The round as it was, held by the user: nothing is sent and nothing runs until they say so. */
  private goBackTo(task: TaskRecord, cut: CutRound): boolean {
    const index = task.rounds.findIndex((r) => r.id === cut.roundId)
    const round = task.rounds[index]
    if (round?.state !== 'stopped') return false
    if (round.sessionId && !round.hostId && !this.host.hasSession(round.sessionId)) return false
    round.state = cut.state
    round.stuck = cut.stuck ? { ...cut.stuck } : null
    if (cut.state === 'working' || cut.state === 'picking') round.heldByUser = 'stopped'
    if (cut.state !== 'reviewing' && cut.state !== 'stuck') round.endedAt = null
    if (task.rounds.slice(index + 1).some((r) => r.stepId === round.stepId)) {
      task.rounds.splice(index, 1)
      task.rounds.push(round)
    }
    return true
  }

  /**
   * Stops what came after a step that worked in `arrivals`. A join that had merged its branch by
   * then waits for it anew and keeps what the other branches had brought. `after` is the task's
   * last round before any of that.
   */
  private rewind(
    task: TaskRecord,
    stepId: string,
    arrivals: string[],
    after: string | null,
    except = '',
  ): void {
    const reached = forwardReach(task.workflow, stepId)
    const later = task.rounds.slice(task.rounds.findIndex((r) => r.id === after) + 1)
    const joins: { stepId: string; arrivals: string[] }[] = []
    for (let lane = this.host.laneOfJoin(task, arrivals); lane !== MAIN;) {
      const own = lane
      const join = later.find((r) => reached.has(r.stepId) && this.host.isUnder(task, own, r.lane))
      if (!join) break
      const brought = (join.merge?.lanes ?? []).filter(
        (id) => id !== own && !this.host.isUnder(task, id, own),
      )
      joins.push({ stepId: join.stepId, arrivals: [join.lane, ...brought] })
      const branch = laneOf(task, own)
      if (branch && branch.state !== 'removed') branch.state = 'open'
      lane = join.lane
    }
    this.host.stopFrom(task, stepId, except, arrivals)
    for (const join of joins) {
      for (const lane of join.arrivals) {
        this.host.activate(task, join.stepId, lane, {})
      }
    }
  }

  /** Passes the left out steps the task has come to, once the lock is free. */
  passSoon(task: TaskRecord, hold = false): void {
    if (this.due.has(task.id)) return
    this.due.add(task.id)
    void this.host
      .locked(async () => {
        this.due.delete(task.id)
        if (this.host.closed() || !(await this.pass(task))) return
        // On a host that starts with its tasks paused, the step after them waits as the others do.
        if (hold) holdWaitingEntriesAtStart(task, (id) => this.host.joinReady(task, id))
        else this.host.advance(task)
        this.host.save(task)
        this.host.pump()
      })
      .catch((error: unknown) => {
        this.host.log('warn', `Could not pass a skipped step: ${(error as Error).message}`)
      })
  }

  /** Passes the left out steps the task has come to; false when there was none. */
  async pass(task: TaskRecord): Promise<boolean> {
    let changed = false
    while (task.status === 'running' && task.skipped) {
      const waiting = task.waiting.find((w) => this.canPass(task, w))
      if (!waiting) break
      changed = true
      if (!(await this.passOne(task, waiting))) break
    }
    return changed
  }

  private canPass(task: TaskRecord, waiting: WaitingRecord): boolean {
    if (!isLeftOut(task, waiting.stepId) || waiting.heldAtStart) return false
    // One end at a time: the merge it waits on is for the user or that step's agent to settle.
    if (task.ending && wayForward(task.workflow, waiting.stepId)?.end) return false
    return this.host.joinReady(task, waiting.stepId)
  }

  private async passOne(task: TaskRecord, waiting: WaitingRecord): Promise<boolean> {
    const { stepId, arrivals } = waiting
    const way = wayForward(task.workflow, stepId)
    if (!way || (way.to.length > 1 && arrivals.length > 1)) {
      // Nothing can pass it, so it is done after all.
      putBack(task, stepId)
      return true
    }
    const passed: PassedStep = {
      arrivals: [...arrivals],
      after: task.rounds.at(-1)?.id ?? null,
      ...(waiting.cut ? { cut: waiting.cut } : {}),
      sentBack: waiting.sentBack,
      retryNote: waiting.retryNote,
      ...(waiting.userInput ? { userInput: waiting.userInput } : {}),
    }
    if (way.end !== null) {
      const lane = this.host.laneOfJoin(task, arrivals)
      const merge = { lanes: arrivals.filter((id) => id !== lane), conflicts: [], error: null }
      const from = { id: `left-out:${stepId}`, lane, merge }
      count(task, stepId, way.name, 1)
      if (await this.host.end(task, from, way.end)) return true
      count(task, stepId, way.name, -1)
      if (task.ending?.roundId === from.id) task.ending.stepId = stepId
      return false
    }
    if (way.to.length > 1) {
      await this.host.split(task, arrivals[0]!, way.to)
    } else {
      for (const lane of arrivals) this.host.activate(task, way.to[0]!, lane, {})
    }
    task.waiting = task.waiting.filter((w) => w !== waiting)
    task.passed = { ...task.passed, [stepId]: passed }
    count(task, stepId, way.name, 1)
    return true
  }

  /** Tries again to end the task where a left out last step did not merge. */
  async retryEnd(task: TaskRecord): Promise<void> {
    task.ending = null
    await this.goOn(task)
  }

  private async goOn(task: TaskRecord): Promise<void> {
    await this.pass(task)
    this.host.advance(task)
    this.host.save(task)
    this.host.pump()
  }

  private running(taskId: string): TaskRecord {
    const task = this.host.task(taskId)
    if (task.status !== 'running') throw refused(t('tasks.ended'))
    return task
  }

  /**
   * Ends the task as done where it is; the branches that are finished are merged first. A step that
   * handed in its work is done too: the user lets it go without their review, nobody is left to pick
   * for, and a send back past its limit is not wanted.
   */
  finishEarly(taskId: string, options?: ChangeOptions): Promise<TaskView> {
    return this.host.locked(async () => {
      const task = this.running(taskId)
      if (!canFinishEarly(summaryOf(task))) throw refused(t('tasks.finishEarlyNoDone'))
      const live = task.rounds.filter((r) => LIVE.has(r.state))
      const { waiting } = task
      // Sent back and not begun again: what these handed in is no more finished than work underway.
      const redo = [...waiting, ...live.filter((r) => !begun(r) && r.state !== 'person')].filter(
        (at) => at.sentBack,
      )
      const unfinished = new Set([
        ...live
          .filter((r) => (WORKING.has(r.state) || r.state === 'stuck') && !hasHandedIn(r))
          .map((r) => r.lane),
        ...redo.flatMap((at) => ('lane' in at ? at.lane : at.arrivals)),
      ])
      const arrived = new Set([
        ...task.rounds.filter((r) => r.state === 'done' || hasHandedIn(r)).map((r) => r.lane),
        ...waiting.flatMap((w) => w.arrivals),
        ...live.flatMap((r) => r.merge?.lanes ?? []),
      ])
      const finished = task.lanes.flatMap((lane) =>
        lane.id !== MAIN &&
        lane.state === 'open' &&
        lane.worktree &&
        !unfinished.has(lane.id) &&
        arrived.has(lane.id)
          ? [{ lane, worktree: lane.worktree }]
          : [],
      )
      const ownMerge = task.ending !== null || live.some((r) => r.lane === MAIN && r.merge !== null)
      for (const { stepId } of redo) {
        const before = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'done')
        if (before) before.notRedone = true
      }
      for (const round of live) {
        if (hasHandedIn(round)) {
          // An agent that still picks has nothing left to do.
          if (owesPicks(round)) this.host.stopSession(task, round)
          round.limited = null
          this.host.settle(task, round)
        } else this.host.stopRound(task, round)
      }
      task.waiting = []
      task.ahead = {}
      await this.mergeFinished(task, finished, ownMerge)
      // Nothing was stored so far, so a host that closes here finds the task as it was.
      if (this.host.closed()) return this.host.view(task)
      task.endedEarly = true
      this.host.finish(task, 'done')
      this.host.save(task)
      this.host.pump()
      return this.host.view(task)
    }, options)
  }

  /** Merges branches into the task's folder. One that does not merge keeps its own folder. */
  private async mergeFinished(
    task: TaskRecord,
    lanes: readonly { lane: LaneRecord; worktree: WorktreeRecord }[],
    ownMerge: boolean,
  ): Promise<void> {
    const into = laneOf(task, MAIN)?.worktree
    if (!into) return
    const { git, signal } = this.host
    try {
      const { merging, conflicts } = await worktreeMergeState(git, into, signal)
      if (merging) {
        // Only a merge of Kettu's own that nobody resolved is given up.
        if (!ownMerge || conflicts.length === 0) return
        await abortWorktreeMerge(git, into)
      }
      for (const { lane, worktree } of lanes) {
        if (signal.aborted) return
        const { left, error } = await worktreeUncommitted(git, worktree, signal)
        if (error !== null || left.length > 0) continue
        const { merged } = await this.host.mergeLock(into, async () => {
          const message = `Merge ${worktree.branch}`
          const result = await mergeWorktreeBranch(git, into, worktree, message, signal)
          if (!result.merged) await abortWorktreeMerge(git, into)
          return result
        })
        if (!merged) continue
        lane.state = 'merged'
        await this.host.relocate(task, worktree, into)
      }
    } catch (error) {
      this.host.log('warn', `Ended ${task.id} with unmerged branches: ${(error as Error).message}`)
    }
  }

  /** Gives a finished step another of its outcomes, and goes on from there. */
  changeOutcome(
    taskId: string,
    stepId: string,
    outcomeName: string,
    note: string | null,
    options?: ChangeOptions,
  ): Promise<TaskView> {
    return this.host.locked(async () => {
      const task = this.host.task(taskId)
      if (task.status === 'cancelled') throw refused(t('tasks.changeOutcomeCancelled'))
      if (task.circuitBreaker?.tripped) throw refused(t('tasks.pausedByBreaker'))
      const step = stepOf(task.workflow, stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      const outcome = outcomeOf(step, outcomeName)
      if (!outcome) {
        throw invalidParams(t('tasks.noOutcome', { step: step.name, outcome: outcomeName }))
      }
      const round = task.rounds.findLast((r) => r.stepId === stepId)
      const before = outcomeOf(step, round?.outcome ?? '')
      if (
        round?.state !== 'done' ||
        round.notRedone ||
        !before ||
        isLeftOut(task, stepId) ||
        task.waiting.some((w) => w.stepId === stepId)
      ) {
        throw refused(t('tasks.changeOutcomeNotDone', { step: step.name }))
      }
      if (before === outcome) throw refused(t('tasks.changeOutcomeSame', { outcome: outcome.name }))

      const laneId = task.status === 'running' ? round.lane : laneAfterEnd(task, round.lane)
      if (!isBackArrow(task.workflow, stepId, outcome)) {
        const left = await this.leftBehind(task, round, laneId, outcome, true)
        if (left > 0) throw refused(t('tasks.changeOutcomeUncommitted', { count: left }))
      }
      const terminal = outcome.end !== null
      if (!terminal) {
        const removedBranch =
          this.removedCutBesideBranch(task, round) ??
          (task.status !== 'running' ? this.removedLaneBranch(task, laneId) : null)
        if (removedBranch) {
          throw refused(t('tasks.changeOutcomeBranchRemoved', { branch: removedBranch }))
        }
      }

      if (task.status === 'running') {
        this.stopBefore(task, round, before.to)
        this.rewind(task, stepId, [round.lane], round.id, round.id)
      } else {
        reopenEndedTask(task, this.host.now())
        round.lane = laneId
        const lane = laneOf(task, laneId)
        if (lane?.state === 'abandoned') {
          lane.state = 'open'
          delete lane.kept
        }
        if (lane) this.reopenAncestors(task, lane)
      }
      if (!terminal) this.restoreCutBeside(task, round)
      count(task, stepId, before.name, -1)
      count(task, stepId, outcome.name, 1)
      round.changed = { from: round.changed?.from ?? before.name, note: note?.trim() || null }
      round.outcome = outcome.name
      // The user sends the work there, so it is to be done.
      if (outcome.to.length === 1 && this.isBefore(task, outcome.to[0]!, stepId)) {
        putBack(task, outcome.to[0]!)
      }
      await this.host.follow(task, round)
      return this.host.view(task)
    }, options)
  }

  /** Returns a retained branch name if `laneId` or one of its ancestors lost its worktree. */
  private removedLaneBranch(task: TaskRecord, laneId: string): string | null {
    const seen = new Set<string>()
    for (let id: string | null = laneId; id && id !== MAIN && !seen.has(id);) {
      seen.add(id)
      const lane = laneOf(task, id)
      if (!lane) break
      if (
        (lane.state === 'removed' || this.host.isCleaningLane?.(task.id, lane.id)) &&
        lane.worktree
      ) {
        return lane.worktree.branch
      }
      id = lane.parent
    }
    return null
  }

  /** Returns a retained branch name if a restorable sibling or ancestor lane lost its worktree. */
  private removedCutBesideBranch(task: TaskRecord, round: RoundRecord): string | null {
    for (const entry of round.cutBeside ?? []) {
      const unmerged = entry.arrivals.filter((id) => laneOf(task, id)?.state !== 'merged')
      for (const laneId of unmerged) {
        const removed = this.removedLaneBranch(task, laneId)
        if (removed) return removed
      }
    }
    return null
  }

  /** Reopens abandoned ancestor lanes above a restored branch. */
  private reopenAncestors(task: TaskRecord, lane: LaneRecord): void {
    const seen = new Set<string>([lane.id])
    for (let parentId = lane.parent; parentId && parentId !== MAIN && !seen.has(parentId);) {
      seen.add(parentId)
      const ancestor = laneOf(task, parentId)
      if (!ancestor) break
      if (ancestor.state === 'abandoned') {
        ancestor.state = 'open'
        delete ancestor.kept
      }
      parentId = ancestor.parent
    }
  }

  /** Takes sibling branches stopped by this round's back arrow back in, held by the user. */
  private restoreCutBeside(task: TaskRecord, round: RoundRecord): void {
    const beside = round.cutBeside
    if (!beside?.length) return
    delete round.cutBeside
    for (const entry of beside) {
      const arrivals = entry.arrivals.filter((id) => laneOf(task, id)?.state !== 'merged')
      if (arrivals.length === 0) continue
      for (const laneId of arrivals) {
        const lane = laneOf(task, laneId)
        if (!lane) continue
        if (lane.state === 'abandoned') {
          lane.state = 'open'
          delete lane.kept
        }
        this.reopenAncestors(task, lane)
      }
      if (entry.cut && !isLeftOut(task, entry.stepId) && this.goBackTo(task, entry.cut)) {
        if (entry.ahead) {
          for (const [aheadStepId, held] of Object.entries(entry.ahead)) {
            if (!(aheadStepId in task.ahead)) task.ahead[aheadStepId] = structuredClone(held)
          }
        }
        continue
      }
      if (!entry.held) {
        for (const laneId of arrivals) {
          this.host.activate(task, entry.stepId, laneId, {
            ...(entry.sentBack ? { sentBack: structuredClone(entry.sentBack) } : {}),
            retryNote: entry.retryNote,
            userInput: entry.userInput ? structuredClone(entry.userInput) : null,
          })
        }
        if (entry.launch) {
          const waiting = task.waiting.find((w) => w.stepId === entry.stepId)
          if (waiting && !waiting.launch) waiting.launch = structuredClone(entry.launch)
        }
        continue
      }
      const existing = task.waiting.find((w) => w.stepId === entry.stepId)
      if (existing) {
        for (const laneId of arrivals) {
          if (!existing.arrivals.includes(laneId)) existing.arrivals.push(laneId)
        }
        if (!existing.sentBack && entry.sentBack) {
          existing.sentBack = structuredClone(entry.sentBack)
        }
        if (!existing.retryNote && entry.retryNote) existing.retryNote = entry.retryNote
        if (!existing.userInput && entry.userInput) {
          existing.userInput = structuredClone(entry.userInput)
        }
        if (entry.launch && !existing.launch) existing.launch = structuredClone(entry.launch)
        if (entry.cut && !existing.cut) existing.cut = entry.cut
        existing.heldAtStart = true
      } else {
        task.waiting.push({
          stepId: entry.stepId,
          since: this.host.now(),
          arrivals: [...arrivals],
          sentBack: entry.sentBack ? structuredClone(entry.sentBack) : null,
          retryNote: entry.retryNote,
          ...(entry.userInput ? { userInput: structuredClone(entry.userInput) } : {}),
          blocked: null,
          heldAtStart: true,
          ...(entry.launch ? { launch: structuredClone(entry.launch) } : {}),
          ...(entry.cut ? { cut: entry.cut } : {}),
          picker: null,
        })
      }
    }
  }

  /** Stops what would lead to the step once more, such as the work it had sent back. */
  private stopBefore(task: TaskRecord, round: RoundRecord, sentTo: readonly string[]): void {
    const targets = sentTo.filter((id) => this.isBefore(task, id, round.stepId))
    const leading = [...task.rounds.filter((r) => LIVE.has(r.state)), ...task.waiting]
      .map((at) => at.stepId)
      .filter((id) => forwardReach(task.workflow, id).has(round.stepId))
    for (const target of new Set([...targets, ...leading])) {
      this.host.stopFrom(task, target, round.id, [round.lane])
    }
  }

  private isBefore(task: TaskRecord, stepId: string, other: string): boolean {
    const at = (id: string) => task.workflow.steps.findIndex((step) => step.id === id)
    return at(stepId) <= at(other)
  }
}
