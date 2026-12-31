// What clients see of a task: its sidebar summary, its full view and what waits for the person.

import {
  doneSteps,
  isBackArrow,
  outcomeName,
  stepIndex,
  stepModeOf,
  stepName,
  stepPrefixOf,
  workflowShortName,
  type ArrowView,
  type RoundState,
  type RoundView,
  type StepState,
  type TaskDeliverable,
  type TaskNeed,
  type TaskStepSummary,
  type TaskSummary,
  type TaskSummaryEdge,
  type TaskView,
  type WaitingView,
} from '@shared/workflow'
import type { AgentId, TaskDeliveryEntry } from '@shared/thread'
import { collectStepRoundSessions } from '@shared/workflow-step-rows'
import { currentLocale } from '../i18n'
import { keptWorktrees } from './branch-worktrees'
import { didOf, resultOf } from './brought-about'
import { begun, stoppedHalfway } from './cut-short'
import { arrowKey, stepOf } from './graph'
import { isLeftOut } from './left-out'
import type { LaneRecord, RoundRecord, TaskRecord } from './model'
import { hasHandedIn } from './round-state'

/** Rounds that still belong to the flow: they can go on, so a join waits for them. */
export const LIVE: ReadonlySet<RoundState> = new Set([
  'queued',
  'starting',
  'working',
  'picking',
  'reviewing',
  'person',
  'stuck',
])

/** Rounds whose session works now, which the limit on working sessions counts. */
export const WORKING: ReadonlySet<RoundState> = new Set(['starting', 'working', 'picking'])

export function laneOf(task: TaskRecord, laneId: string): LaneRecord | undefined {
  return task.lanes.find((lane) => lane.id === laneId)
}

function latestRound(task: TaskRecord, stepId: string): RoundRecord | undefined {
  return task.rounds.findLast((round) => round.stepId === stepId)
}

/** Whether the agent of the step that ends the task is resolving the merge the end waits on. */
function agentMerges(task: TaskRecord): boolean {
  const round = task.rounds.find((r) => r.id === task.ending?.roundId)
  return task.ending?.byAgent === true && round !== undefined && WORKING.has(round.state)
}

function stepState(task: TaskRecord, stepId: string): StepState {
  const waiting = task.waiting.find((w) => w.stepId === stepId)
  const round = latestRound(task, stepId)
  const breakerTripped = task.status === 'running' && task.circuitBreaker?.tripped != null
  if (isLeftOut(task, stepId) && (!round || !LIVE.has(round.state))) {
    return task.ending?.stepId === stepId ? 'error' : 'not_reached'
  }
  if (waiting && (!round || !LIVE.has(round.state))) {
    if (breakerTripped) return 'needs_you'
    if (waiting.blocked && waiting.blocked.kind !== 'picking') return 'needs_you'
    return 'waiting'
  }
  if (!round) return 'not_reached'
  if (task.ending?.roundId === round.id && !agentMerges(task)) {
    return task.ending.conflicts.length > 0 || task.ending.error !== null ? 'error' : 'done'
  }
  switch (round.state) {
    case 'queued':
      return breakerTripped ? 'needs_you' : 'waiting'
    case 'starting':
    case 'working':
    case 'picking':
      if (round.pausedByCircuitBreaker) return 'needs_you'
      if (round.heldByUser) return 'waiting'
      return round.asking || round.limited || round.awaitingUser || round.question !== undefined
        ? 'needs_you'
        : 'running'
    case 'reviewing':
    case 'person':
      return 'needs_you'
    case 'stuck':
      return 'error'
    case 'done':
      return round.notRedone ? 'not_reached' : 'done'
    case 'stopped':
      return 'not_reached'
  }
}

export function needsOf(task: TaskRecord): TaskNeed[] {
  if (task.status !== 'running') return []
  const needs: TaskNeed[] = []
  if (task.circuitBreaker?.tripped) {
    const tripped = task.circuitBreaker.tripped
    const focusStepId =
      task.rounds.findLast((r) => r.pausedByCircuitBreaker)?.stepId ??
      task.waiting[0]?.stepId ??
      task.rounds.at(-1)?.stepId ??
      task.workflow.steps[0]?.id ??
      ''
    needs.push({
      kind: 'circuit_breaker',
      stepId: focusStepId,
      reason: tripped.kind,
      rounds: tripped.rounds,
      ...(tripped.effectiveRounds !== undefined
        ? { effectiveRounds: tripped.effectiveRounds }
        : {}),
      ...(tripped.stoppedRounds !== undefined ? { stoppedRounds: tripped.stoppedRounds } : {}),
      elapsedMs: tripped.elapsedMs,
      limit: tripped.limit,
      maxRounds: task.circuitBreaker.maxRounds,
      maxDurationMinutes: task.circuitBreaker.maxDurationMinutes,
    })
  }
  const endMerge =
    task.ending !== null &&
    (task.ending.conflicts.length > 0 || task.ending.error !== null) &&
    !agentMerges(task)
  for (const round of task.rounds) {
    // The merge its end waits on is what this round needs now.
    if (endMerge && round.id === task.ending!.roundId) continue
    // A step held by the user is not an error and does not enter needs.
    if (WORKING.has(round.state) && round.heldByUser) continue
    if (round.state === 'person') {
      needs.push({ kind: 'person', stepId: round.stepId, roundId: round.id })
    } else if (round.state === 'reviewing') {
      needs.push({ kind: 'review', stepId: round.stepId, roundId: round.id })
    } else if (round.state === 'stuck' && round.stuck) {
      needs.push({
        kind: 'stuck',
        stepId: round.stepId,
        roundId: round.id,
        reason: round.stuck.reason,
        detail: round.stuck.detail,
      })
    } else if (WORKING.has(round.state) && round.limited) {
      needs.push({
        kind: 'blocked',
        stepId: round.stepId,
        reason: {
          ...round.limited,
          ...(round.limited.continuePaused
            ? { continuePaused: { ...round.limited.continuePaused } }
            : {}),
        },
      })
    } else if (WORKING.has(round.state) && (round.asking || round.question) && round.sessionId) {
      needs.push({
        kind: 'asking',
        stepId: round.stepId,
        roundId: round.id,
        sessionId: round.sessionId,
        ...(round.hostId ? { hostId: round.hostId } : {}),
        ...(round.hostName ? { hostName: round.hostName } : {}),
        ...(round.projectPath !== undefined ? { projectPath: round.projectPath } : {}),
        ...(round.question ? { question: round.question } : {}),
      })
    }
  }
  for (const waiting of task.waiting) {
    if (waiting.blocked && waiting.blocked.kind !== 'picking') {
      needs.push({ kind: 'blocked', stepId: waiting.stepId, reason: waiting.blocked })
    }
  }
  if (task.ending && endMerge) {
    const round = task.rounds.find((r) => r.id === task.ending!.roundId)
    needs.push({
      kind: 'end_merge',
      stepId: task.ending.stepId ?? round?.stepId ?? '',
      conflicts: [...task.ending.conflicts],
      error: task.ending.error,
    })
  }
  return needs
}

/**
 * Whether ending the task early cut the step short. What it handed in before it was to be done
 * again does not count then.
 */
function cutByEnd(task: TaskRecord, stepId: string): boolean {
  return (
    task.endedEarly === true &&
    !isLeftOut(task, stepId) &&
    stoppedHalfway(task.rounds.filter((round) => round.stepId === stepId))
  )
}

export function summaryOf(task: TaskRecord): TaskSummary {
  const locale = currentLocale()
  const steps: TaskStepSummary[] = task.workflow.steps.map((step) => {
    const rounds = task.rounds.filter((round) => round.stepId === step.id)
    const last = rounds.at(-1)
    const roundSessions = collectStepRoundSessions(rounds)
    const latestWithSession = roundSessions.at(-1)
    const effectiveSessionId = last?.sessionId ?? latestWithSession?.sessionId ?? null
    const effectiveHostId = last?.hostId ?? latestWithSession?.hostId
    const effectiveHostName = last?.hostName ?? latestWithSession?.hostName
    const effectiveProjectPath =
      last?.projectPath !== undefined ? last.projectPath : latestWithSession?.projectPath
    const generatedTitle = last?.generatedTitle ?? latestWithSession?.generatedTitle ?? null
    const localizedName = stepName(task.workflow, step.id, locale)
    const leftOut = isLeftOut(task, step.id)
    const halfway = (leftOut || task.status !== 'running') && stoppedHalfway(rounds)
    const did = cutByEnd(task, step.id) ? null : didOf(rounds)
    return {
      id: step.id,
      name: step.name,
      ...(localizedName !== step.name ? { displayName: localizedName } : {}),
      prefix: stepPrefixOf(task.workflow, step.id, locale),
      mode: stepModeOf(step),
      ...(generatedTitle ? { generatedTitle } : {}),
      state: stepState(task, step.id),
      ...(task.status === 'running' && last && WORKING.has(last.state) && last.heldByUser
        ? { heldByUser: last.heldByUser }
        : {}),
      ...(task.status === 'running' && last?.question ? { question: last.question } : {}),
      ...(leftOut ? { skipped: true as const } : {}),
      ...(halfway ? { stoppedHalfway: true as const } : {}),
      ...(!leftOut && last && hasHandedIn(last) ? { handedIn: true as const } : {}),
      ...(did ? { did } : {}),
      rounds: (leftOut ? rounds.filter(begun) : rounds).length,
      agentId: last?.by?.agentId ?? latestWithSession?.agentId ?? null,
      sessionId: effectiveSessionId,
      ...(roundSessions.length > 0 ? { roundSessions } : {}),
      ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
      ...(effectiveHostName ? { hostName: effectiveHostName } : {}),
      ...(effectiveProjectPath !== undefined ? { projectPath: effectiveProjectPath } : {}),
      startedAt: rounds[0]?.startedAt ?? null,
      ...(rounds.length > 1 ? { roundStartedAt: last?.startedAt ?? null } : {}),
      endedAt: last?.endedAt ?? null,
    }
  })
  const edges: TaskSummaryEdge[] = []
  for (const step of task.workflow.steps) {
    for (const outcome of step.outcomes) {
      const taken = task.arrows[arrowKey(step.id, outcome.name)] ?? 0
      const back = isBackArrow(task.workflow, step.id, outcome)
      const label = outcomeName(task.workflow, step.id, outcome.name, locale)
      edges.push({
        from: step.id,
        outcome: outcome.name,
        ...(label !== outcome.name ? { label } : {}),
        to: [...outcome.to],
        ...(outcome.end ? { end: outcome.end } : {}),
        back,
        taken,
        ...(back ? { limit: outcome.limit ?? task.workflow.sendBackLimit } : {}),
      })
    }
  }
  const started = task.rounds.map((round) => stepIndex(task.workflow, round.stepId))
  const needs = needsOf(task)
  const agents: AgentId[] = []
  for (const round of task.rounds) {
    if (round.by && !agents.includes(round.by.agentId)) agents.push(round.by.agentId)
  }
  const main = laneOf(task, 'main')
  const cutShort = task.workflow.steps.some((step) => cutByEnd(task, step.id))
  const result = cutShort ? null : resultOf(task)
  return {
    id: task.id,
    projectPath: task.projectPath,
    title: task.title,
    ...(task.titleManuallySet ? { titleManuallySet: true } : {}),
    workflowId: task.workflowId,
    workflowName: task.workflowName,
    workflowShortName: workflowShortName(task.workflow, locale),
    status: task.status,
    end: task.end,
    steps,
    edges,
    sendBackLimit: task.workflow.sendBackLimit,
    at: started.length > 0 ? Math.max(...started) + 1 : null,
    needsYou: needs.length > 0,
    needKinds: [...new Set(needs.map((need) => ('question' in need ? 'question' : need.kind)))],
    error: needs.some((need) => need.kind === 'stuck' || need.kind === 'end_merge'),
    running:
      task.circuitBreaker?.tripped == null &&
      task.rounds.some(
        (round) =>
          (WORKING.has(round.state) &&
            !round.limited &&
            !round.awaitingUser &&
            !round.heldByUser &&
            !round.question &&
            !round.pausedByCircuitBreaker) ||
          round.state === 'queued',
      ),
    branch: main?.worktree?.branch ?? null,
    worktreePath: main?.worktree?.path ?? null,
    agents,
    pinnedAt: task.pinnedAt,
    ...(task.pinnedAt !== null
      ? {
          pinScope:
            task.pinScope === 'project' || task.pinScope === 'sidebar'
              ? task.pinScope
              : ('global' as const),
        }
      : {}),
    archivedAt: task.archivedAt,
    unread: task.unread,
    ...(task.manualUnread ? { manualUnread: true as const } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    endedAt: task.endedAt,
    ...(task.endedEarly ? { endedEarly: true as const } : {}),
    ...(result ? { result } : {}),
    from: task.from ? { ...task.from } : null,
  }
}

function roundView(task: TaskRecord, round: RoundRecord): RoundView {
  const lane = laneOf(task, round.lane)
  return {
    id: round.id,
    stepId: round.stepId,
    n: round.n,
    state: round.state,
    by: round.by ? { ...round.by } : null,
    pickedBy: { ...round.pickedBy },
    reason: round.reason,
    sessionId: round.sessionId,
    ...(round.hostId ? { hostId: round.hostId } : {}),
    ...(round.hostName ? { hostName: round.hostName } : {}),
    ...(round.projectPath !== undefined ? { projectPath: round.projectPath } : {}),
    branch: lane?.worktree?.branch ?? null,
    queuedAt: round.queuedAt,
    startedAt: round.startedAt,
    endedAt: round.endedAt,
    outcome: round.outcome,
    note: round.note,
    document: round.document ? { ...round.document } : null,
    deliverables: (round.deliverables ?? []).map((item) => ({ ...item })),
    sentBack: round.sentBack ? structuredClone(round.sentBack) : null,
    stuck: round.stuck ? { ...round.stuck } : null,
    asking: round.asking || round.question !== undefined,
    ...(round.awaitingUser || round.question ? { awaitingUser: true } : {}),
    ...(round.heldByUser ? { heldByUser: round.heldByUser } : {}),
    ...(round.question ? { question: round.question } : {}),
    ...(round.pausedByCircuitBreaker ? { pausedByCircuitBreaker: true } : {}),
    ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
    ...(round.generatedTitle !== undefined ? { generatedTitle: round.generatedTitle } : {}),
    ...(round.titleLocked ? { titleLocked: true } : {}),
    ...(round.missingTools?.length ? { missingTools: [...round.missingTools] } : {}),
    merge: round.merge
      ? {
          branches: round.merge.lanes.map((id) => laneOf(task, id)?.worktree?.branch ?? id),
          conflicts: [...round.merge.conflicts],
          error: round.merge.error,
        }
      : null,
  }
}

function arrowsOf(task: TaskRecord): ArrowView[] {
  const views: ArrowView[] = []
  for (const step of task.workflow.steps) {
    for (const outcome of step.outcomes) {
      const taken = task.arrows[arrowKey(step.id, outcome.name)] ?? 0
      const back = isBackArrow(task.workflow, step.id, outcome)
      if (taken === 0 && !back) continue
      views.push({
        from: step.id,
        outcome: outcome.name,
        to: [...outcome.to],
        back,
        taken,
        limit: back ? (outcome.limit ?? task.workflow.sendBackLimit) : null,
      })
    }
    if (step.youReview) {
      views.push({
        from: step.id,
        outcome: '',
        to: [step.id],
        back: true,
        taken: task.arrows[arrowKey(step.id, null)] ?? 0,
        limit: task.workflow.sendBackLimit,
      })
    }
  }
  return views
}

function waitingView(task: TaskRecord): WaitingView[] {
  return task.waiting.map((waiting) => {
    const held = task.ahead[waiting.stepId]
    return {
      stepId: waiting.stepId,
      since: waiting.since,
      blocked: waiting.blocked ? structuredClone(waiting.blocked) : null,
      pick: held
        ? { by: { ...held.by }, pickedBy: { ...held.pickedBy }, reason: held.reason }
        : null,
    }
  })
}

/**
 * What a task delivered: the pull requests of its steps' sessions, then for each step in the
 * workflow's order the files and links its latest report handed over, then the documents they
 * handed in, each document once at its latest version.
 */
export function deliverablesOf(
  task: TaskRecord,
  pullRequests: readonly string[],
): TaskDeliverable[] {
  const out: TaskDeliverable[] = []
  const seen = new Set<string>()
  const add = (key: string, item: TaskDeliverable) => {
    if (seen.has(key)) return
    seen.add(key)
    out.push(item)
  }
  for (const url of pullRequests) add(`pr:${url}`, { kind: 'pull_request', url })
  const reported = task.workflow.steps.flatMap((step) => {
    const round = task.rounds.findLast((r) => r.stepId === step.id && r.outcome !== null)
    return round && !cutByEnd(task, step.id) ? [round] : []
  })
  for (const round of reported) {
    for (const item of round.deliverables ?? []) {
      add(item.kind === 'file' ? `file:${item.path}` : `link:${item.url}`, { ...item })
    }
  }
  const documents = new Map<string, Extract<TaskDeliverable, { kind: 'document' }>>()
  for (const round of reported) {
    const doc = round.document
    if (!doc) continue
    const known = documents.get(doc.artifactId)
    if (known && known.version >= doc.version) continue
    // A later version moves the document to where its step stands.
    documents.delete(doc.artifactId)
    documents.set(doc.artifactId, { kind: 'document', ...doc })
  }
  for (const doc of documents.values()) add(`doc:${doc.artifactId}`, doc)
  return out
}

export function viewOf(task: TaskRecord, pullRequests: readonly string[] = []): TaskView {
  const pins = structuredClone(task.pins)
  const kept = keptWorktrees(task)
  return {
    ...summaryOf(task),
    text: task.text,
    ...(task.pace !== undefined ? { pace: task.pace } : {}),
    ...(task.paceReason !== undefined ? { paceReason: task.paceReason } : {}),
    workflow: structuredClone(task.workflow),
    workflowHash: task.workflowHash,
    pins,
    stepOverrides: structuredClone(pins),
    notes: task.notes.map((note) => ({ ...note })),
    rounds: task.rounds.map((round) => roundView(task, round)),
    waiting: waitingView(task),
    arrows: arrowsOf(task),
    needs: needsOf(task),
    from: task.from ? { ...task.from } : null,
    ...(task.permission !== undefined
      ? { permission: task.permission ? { ...task.permission } : null }
      : {}),
    ...(task.stepModel !== undefined
      ? { stepModel: task.stepModel ? structuredClone(task.stepModel) : null }
      : {}),
    ...(task.autoPool !== undefined
      ? { autoPool: task.autoPool ? task.autoPool.map((c) => ({ ...c })) : null }
      : {}),
    ...(task.autoPoolSource !== undefined ? { autoPoolSource: task.autoPoolSource } : {}),
    ...(task.ignorePlanLimits !== undefined ? { ignorePlanLimits: task.ignorePlanLimits } : {}),
    ...(task.circuitBreaker !== undefined
      ? { circuitBreaker: task.circuitBreaker ? structuredClone(task.circuitBreaker) : null }
      : {}),
    deliverables: deliverablesOf(task, pullRequests),
    ...(kept.length > 0 ? { keptWorktrees: kept } : {}),
    ...(task.pendingRemoteStops?.length
      ? { pendingRemoteStops: task.pendingRemoteStops.map((s) => ({ ...s })) }
      : {}),
  }
}

/** A step's round whose work a used-up plan limit stopped, which someone pinned may take over. */
export function heldWorking(round: RoundRecord): boolean {
  return round.state === 'working' && !!round.limited
}

/**
 * 判断某步骤当前是否允许重新固定或切换执行者：
 * 仅限 agent 步骤，且不存在除限额挂起（`heldWorking`）与卡死（`stuck`）之外的其他活跃轮次；
 * 正在排队、启动、普通运行、选人或人工审核中的步骤继续受保护。
 */
export function canPinStep(task: TaskRecord, stepId: string): boolean {
  const step = stepOf(task.workflow, stepId)
  if (step?.by !== 'agent') return false
  return !task.rounds.some(
    (round) =>
      round.stepId === stepId &&
      LIVE.has(round.state) &&
      !heldWorking(round) &&
      !round.heldByUser &&
      round.state !== 'stuck',
  )
}

/**
 * What the conversation a task started from is told when it ends: how, the steps that ran (of one
 * ended early, those that are done), how long it took and what it delivered; `writtenBy` is the
 * agent that wrote its workflow for it.
 */
export function deliveryOf(
  view: TaskView,
  writtenBy: AgentId | null,
  now: number,
): Omit<TaskDeliveryEntry, 'kind' | 'id' | 'after'> {
  const leftOut = new Set(view.steps.filter((step) => step.skipped).map((step) => step.id))
  const ran = new Set(
    view.rounds.filter((r) => begun(r) && !leftOut.has(r.stepId)).map((r) => r.stepId),
  )
  const status = view.status === 'running' ? 'cancelled' : view.status
  return {
    taskId: view.id,
    title: view.title,
    status,
    steps: view.endedEarly ? doneSteps(view.steps) : ran.size,
    durationMs: Math.max(0, (view.endedAt ?? now) - view.createdAt),
    deliverables: (view.deliverables ?? []).map((item) => ({ ...item })),
    ...(view.result ? { result: view.result } : {}),
    written: writtenBy && status === 'done' ? { agentId: writtenBy } : null,
  }
}
