import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { RoundView, TaskStepSummary, TaskSummary } from '@shared/workflow'
import { hasSessionIndicator } from '@renderer/features/sidebar/row-status'
import { stepRowStatus, taskRowStatus } from './model'

function makeStep(overrides: Partial<TaskStepSummary> = {}): TaskStepSummary {
  return {
    id: 'prepare-env',
    name: 'Prepare local integration environment',
    state: 'done',
    rounds: 1,
    agentId: 'codex',
    sessionId: 'sess-step-1',
    startedAt: 1_000,
    endedAt: 2_000,
    ...overrides,
  }
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-step-1',
    agentId: 'codex',
    projectPath: '/repo',
    scratch: false,
    title: 'Workflow · Prepare local integration environment',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentId: null,
    origin: 'task',
    routine: null,
    task: { taskId: 'task-1', stepId: 'prepare-env', roundId: 'round-1' },
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: 'acp-step-1',
    ...overrides,
  }
}

function makeRound(overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: 'round-1',
    stepId: 'prepare-env',
    n: 1,
    state: 'done',
    by: { agentId: 'codex', model: null, effort: null },
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: 'sess-step-1',
    branch: null,
    queuedAt: 900,
    startedAt: 1_000,
    endedAt: 2_000,
    outcome: 'done',
    note: null,
    document: null,
    sentBack: null,
    stuck: null,
    asking: false,
    merge: null,
    ...overrides,
  }
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/repo',
    title: 'Ship workflow',
    workflowId: 'wf-1',
    workflowName: 'Ship',
    status: 'done',
    end: 'done',
    steps: [makeStep()],
    at: 1,
    needsYou: false,
    needKinds: [],
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['codex'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    endedAt: 2_000,
    from: null,
    ...overrides,
  }
}

describe('stepRowStatus (#4029)', () => {
  it('preserves initial running step behavior before and during its active session', () => {
    const step = makeStep({ state: 'running', endedAt: null })

    // Summary not loaded yet (e.g. remote host or initial fetch in flight).
    const unloaded = stepRowStatus(step, undefined, makeRound({ state: 'working', endedAt: null }))
    expect(unloaded).toEqual({
      waiting: 0,
      failed: false,
      running: true,
      interrupted: false,
      background: null,
      starting: false,
      unread: false,
    })

    // Unloaded summary with round.asking preserves waiting fallback.
    const unloadedAsking = stepRowStatus(
      step,
      undefined,
      makeRound({ state: 'working', asking: true, endedAt: null }),
    )
    expect(unloadedAsking.waiting).toBe(1)

    // Active running session.
    const active = stepRowStatus(
      step,
      makeSummary({ status: 'running', phase: 'writing' }),
      undefined,
    )
    expect(active.running).toBe(true)
    expect(active.starting).toBe(false)

    // Brief ready state between workflow prompts while round is still running.
    const betweenPrompts = stepRowStatus(step, makeSummary({ status: 'ready' }), undefined)
    expect(betweenPrompts.running).toBe(true)

    // Starting session yields starting instead of running.
    const starting = stepRowStatus(step, makeSummary({ status: 'starting' }), undefined)
    expect(starting.running).toBe(false)
    expect(starting.starting).toBe(true)

    // Waiting on background work yields BackgroundDots instead of TurnDots.
    const waitingBg = stepRowStatus(
      step,
      makeSummary({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      }),
      undefined,
    )
    expect(waitingBg.running).toBe(false)
    expect(waitingBg.background).toEqual({ commands: 1, subagents: 0 })
  })

  it('shows no indicator for an idle completed step', () => {
    const step = makeStep({ state: 'done' })

    for (const summary of [
      undefined,
      makeSummary({ status: 'ready', attention: 'none' }),
      makeSummary({ status: 'closed', attention: 'none' }),
    ]) {
      const status = stepRowStatus(step, summary, makeRound({ state: 'done' }))
      expect(status).toEqual({
        waiting: 0,
        failed: false,
        running: false,
        interrupted: false,
        background: null,
        starting: false,
        unread: false,
      })
      expect(hasSessionIndicator(status, null)).toBe(false)
    }
  })

  it('shows running when a completed step conversation is resumed and actively working', () => {
    const step = makeStep({ state: 'done' })

    const activeNullPhase = stepRowStatus(
      step,
      makeSummary({ status: 'running', phase: null }),
      makeRound({ state: 'done' }),
    )
    expect(activeNullPhase).toEqual({
      waiting: 0,
      failed: false,
      running: true,
      interrupted: false,
      background: null,
      starting: false,
      unread: false,
    })
    expect(hasSessionIndicator(activeNullPhase, null)).toBe(true)

    // Active turn with named background work beside it still shows running.
    const activeWithBg = stepRowStatus(
      step,
      makeSummary({
        status: 'running',
        phase: 'execute',
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      }),
      makeRound({ state: 'done' }),
    )
    expect(activeWithBg.running).toBe(true)
    expect(activeWithBg.background).toEqual({ commands: 1, subagents: 0 })
  })

  it('tracks starting, waiting_background, permission, failure, and interrupted states on a resumed completed step', () => {
    const step = makeStep({ state: 'done' })

    // Starting.
    const starting = stepRowStatus(step, makeSummary({ status: 'starting' }), undefined)
    expect(starting.starting).toBe(true)
    expect(starting.running).toBe(false)
    expect(hasSessionIndicator(starting, null)).toBe(true)

    // Waiting on named background work.
    const waitingNamed = stepRowStatus(
      step,
      makeSummary({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 1, monitors: 1, reportsBack: true },
      }),
      undefined,
    )
    expect(waitingNamed.running).toBe(false)
    expect(waitingNamed.background).toEqual({ commands: 0, subagents: 1, monitors: 1 })
    expect(hasSessionIndicator(waitingNamed, null)).toBe(true)

    // Waiting on unnamed background work.
    const waitingUnnamed = stepRowStatus(
      step,
      makeSummary({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, reportsBack: true, unnamed: true },
      }),
      undefined,
    )
    expect(waitingUnnamed.running).toBe(false)
    expect(waitingUnnamed.background).toEqual({ commands: 0, subagents: 0, unnamed: true })

    // Waiting for permission.
    const asking = stepRowStatus(
      step,
      makeSummary({
        status: 'awaiting_permission',
        permissionCount: 2,
        attention: 'permission',
      }),
      undefined,
    )
    expect(asking.waiting).toBe(2)
    expect(asking.running).toBe(true)
    expect(asking.failed).toBe(false)

    // Failed resumed session.
    const failedSession = stepRowStatus(
      step,
      makeSummary({ status: 'failed', attention: 'error' }),
      undefined,
    )
    expect(failedSession.failed).toBe(true)
    expect(failedSession.running).toBe(false)

    // Error attention on a ready session.
    const errorAttention = stepRowStatus(
      step,
      makeSummary({ status: 'ready', attention: 'error' }),
      undefined,
    )
    expect(errorAttention.failed).toBe(true)
    expect(errorAttention.running).toBe(false)

    // Interrupted resumed session.
    const interrupted = stepRowStatus(
      step,
      makeSummary({
        status: 'closed',
        interrupted: { at: 3_000, reason: 'restart' },
      }),
      undefined,
    )
    expect(interrupted.interrupted).toBe(true)
    expect(interrupted.running).toBe(false)
    expect(hasSessionIndicator(interrupted, null)).toBe(true)
  })

  it('returns to unread or idle once a resumed completed step finishes its turn', () => {
    const step = makeStep({ state: 'done' })

    const unread = stepRowStatus(
      step,
      makeSummary({ status: 'ready', attention: 'unread' }),
      undefined,
    )
    expect(unread.running).toBe(false)
    expect(unread.unread).toBe(true)
    expect(hasSessionIndicator(unread, null)).toBe(true)

    const idleReady = stepRowStatus(
      step,
      makeSummary({ status: 'ready', attention: 'none' }),
      undefined,
    )
    expect(idleReady.running).toBe(false)
    expect(idleReady.unread).toBe(false)
    expect(hasSessionIndicator(idleReady, null)).toBe(false)

    const idleClosed = stepRowStatus(
      step,
      makeSummary({ status: 'closed', attention: 'none' }),
      undefined,
    )
    expect(hasSessionIndicator(idleClosed, null)).toBe(false)

    const detachedBackground = stepRowStatus(
      step,
      makeSummary({
        status: 'ready',
        attention: 'none',
        stillRunning: { commands: 1, subagents: 0, reportsBack: false },
      }),
      undefined,
    )
    expect(detachedBackground.running).toBe(false)
    expect(detachedBackground.background).toEqual({ commands: 1, subagents: 0 })
  })
})

describe('taskRowStatus (#4029)', () => {
  it('keeps an expanded completed workflow row idle while a resumed step runs beneath it', () => {
    const task = makeTask({ status: 'done', running: false })
    const resumed = makeSummary({ status: 'running', phase: 'writing' })

    const expandedStatus = taskRowStatus(task, [resumed], false)
    expect(expandedStatus).toEqual({
      waiting: 0,
      failed: false,
      running: false,
      interrupted: false,
      background: null,
      starting: false,
      unread: false,
    })
  })

  it('surfaces resumed step activity on a folded completed workflow without altering workflow completion', () => {
    const task = makeTask({ status: 'done', running: false })

    // Running resumed step.
    const foldedRunning = taskRowStatus(
      task,
      [makeSummary({ status: 'running', phase: 'writing' })],
      true,
    )
    expect(foldedRunning.running).toBe(true)
    expect(foldedRunning.starting).toBe(false)
    expect(foldedRunning.background).toBeNull()

    // Starting resumed step.
    const foldedStarting = taskRowStatus(task, [makeSummary({ status: 'starting' })], true)
    expect(foldedStarting.running).toBe(false)
    expect(foldedStarting.starting).toBe(true)

    // Waiting on background work across steps.
    const foldedBackground = taskRowStatus(
      task,
      [
        makeSummary({
          id: 'sess-step-1',
          status: 'running',
          phase: 'waiting_background',
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
        makeSummary({
          id: 'sess-step-2',
          status: 'ready',
          stillRunning: { commands: 0, subagents: 1, scheduled: 1, reportsBack: false },
        }),
      ],
      true,
    )
    expect(foldedBackground.running).toBe(false)
    expect(foldedBackground.background).toEqual({ commands: 1, subagents: 1, scheduled: 1 })

    // Interrupted resumed step.
    const foldedInterrupted = taskRowStatus(
      task,
      [makeSummary({ status: 'closed', interrupted: { at: 4_000, reason: 'restart' } })],
      true,
    )
    expect(foldedInterrupted.running).toBe(false)
    expect(foldedInterrupted.interrupted).toBe(true)

    // Permission request on resumed step.
    const foldedWaiting = taskRowStatus(
      task,
      [makeSummary({ status: 'awaiting_permission', permissionCount: 1, attention: 'permission' })],
      true,
    )
    expect(foldedWaiting.waiting).toBe(1)
    expect(foldedWaiting.running).toBe(true)

    // Failed resumed step.
    const foldedFailed = taskRowStatus(
      task,
      [makeSummary({ status: 'failed', attention: 'error' })],
      true,
    )
    expect(foldedFailed.failed).toBe(true)
    expect(foldedFailed.running).toBe(false)

    // Returns to idle once step finishes and is read.
    const foldedIdle = taskRowStatus(
      task,
      [makeSummary({ status: 'ready', attention: 'none' }), undefined],
      true,
    )
    expect(hasSessionIndicator(foldedIdle, null)).toBe(false)
  })

  it('preserves own workflow status for live running tasks', () => {
    const task = makeTask({ status: 'running', end: null, running: true })
    expect(taskRowStatus(task, [undefined], false).running).toBe(true)
    expect(taskRowStatus(task, [undefined], true).running).toBe(true)
  })
})
