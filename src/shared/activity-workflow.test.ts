import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import type { TaskStepSummary, TaskSummary } from './workflow'
import {
  collectWorkflowStepSessions,
  formatActivityWorkflowSummary,
  summarizeActivityWorkflow,
} from './activity-workflow'

function makeStep(
  overrides: Partial<TaskStepSummary> & { id: string; name: string },
): TaskStepSummary {
  return {
    state: 'not_reached',
    rounds: 0,
    agentId: 'claude-code',
    sessionId: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    projectPath: '/repo',
    agentId: 'claude-code',
    title: overrides.id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'task',
    routine: null,
    task: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    worktree: null,
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  } as SessionSummary
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/repo',
    title: 'Ship feature',
    workflowId: 'wf-1',
    workflowName: 'Ship workflow',
    status: 'running',
    end: null,
    steps: [
      makeStep({ id: 'plan', name: 'Plan', state: 'done', sessionId: 'step-1' }),
      makeStep({ id: 'build', name: 'Build', state: 'done', sessionId: 'step-2' }),
      makeStep({ id: 'review', name: 'Review', state: 'running', sessionId: 'step-3' }),
      makeStep({ id: 'ship', name: 'Ship', state: 'not_reached', sessionId: null }),
    ],
    at: 3,
    needsYou: false,
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 10,
    ...overrides,
  }
}

const LABELS = {
  needsApproval: 'Needs approval',
  needsApprovalStep: (step: string, completed: number, total: number) =>
    `Needs approval: ${step} · ${completed}/${total}`,
  needsApprovalProgress: (completed: number, total: number) =>
    `Needs approval · ${completed}/${total}`,
  progress: (completed: number, total: number) => `${completed}/${total} steps`,
  completed: (completed: number, total: number) => `${completed}/${total} steps done`,
}

describe('activity workflow aggregation & approval summary (#4845)', () => {
  it('collects direct step sessions and nested child sub-sessions while ignoring archived ones', () => {
    const task = makeTask()
    const byId: Record<string, SessionSummary> = {
      'step-1': makeSession({
        id: 'step-1',
        task: { taskId: 'task-1', stepId: 'plan', roundId: 'r1' },
      }),
      'step-2': makeSession({
        id: 'step-2',
        archivedAt: 99,
        task: { taskId: 'task-1', stepId: 'build', roundId: 'r1' },
      }),
      'step-3': makeSession({ id: 'step-3', status: 'running' }),
      'step-3-child': makeSession({
        id: 'step-3-child',
        origin: 'user',
        parentId: 'step-3',
        status: 'running',
      }),
      'step-3-grandchild': makeSession({
        id: 'step-3-grandchild',
        origin: 'user',
        parentId: 'step-3-child',
        status: 'awaiting_permission',
        permissionCount: 1,
      }),
      'extra-by-task-ref': makeSession({
        id: 'extra-by-task-ref',
        task: { taskId: 'task-1', stepId: 'review', roundId: 'r1' },
      }),
      unrelated: makeSession({ id: 'unrelated', origin: 'user' }),
    }

    const collected = collectWorkflowStepSessions(task, byId)
    expect(collected.map((s) => s.id)).toEqual([
      'step-1',
      'step-3',
      'extra-by-task-ref',
      'step-3-child',
      'step-3-grandchild',
    ])
  })

  it('surfaces pending approval from a nested step child session up to its owning step', () => {
    const task = makeTask()
    const byId: Record<string, SessionSummary> = {
      'step-1': makeSession({ id: 'step-1' }),
      'step-3': makeSession({ id: 'step-3', status: 'running' }),
      'step-3-child': makeSession({
        id: 'step-3-child',
        origin: 'user',
        parentId: 'step-3',
        status: 'awaiting_permission',
        permissionCount: 1,
      }),
    }
    const stepSessions = collectWorkflowStepSessions(task, byId)
    const summary = summarizeActivityWorkflow(task, stepSessions, byId)

    expect(summary).toEqual({
      totalSteps: 4,
      completedSteps: 2,
      hasPendingApproval: true,
      hasError: false,
      waitingStepName: 'Review',
    })
    expect(formatActivityWorkflowSummary(summary, task.status, LABELS)).toBe(
      'Needs approval: Review · 2/4',
    )
  })

  it('formats running, needs_you, and completed step counts clearly', () => {
    const runningTask = makeTask()
    const runningSummary = summarizeActivityWorkflow(runningTask, [])
    expect(formatActivityWorkflowSummary(runningSummary, 'running', LABELS)).toBe('2/4 steps')

    const approvalTask = makeTask({
      needsYou: true,
      steps: [
        makeStep({ id: 'plan', name: 'Plan', state: 'done' }),
        makeStep({ id: 'gate', name: 'Human review', state: 'needs_you' }),
        makeStep({ id: 'ship', name: 'Ship', state: 'not_reached' }),
      ],
    })
    const approvalSummary = summarizeActivityWorkflow(approvalTask, [])
    expect(formatActivityWorkflowSummary(approvalSummary, 'running', LABELS)).toBe(
      'Needs approval: Human review · 1/3',
    )

    const doneTask = makeTask({
      status: 'done',
      running: false,
      steps: [
        makeStep({ id: 'plan', name: 'Plan', state: 'done' }),
        makeStep({ id: 'ship', name: 'Ship', state: 'done' }),
      ],
    })
    const doneSummary = summarizeActivityWorkflow(doneTask, [])
    expect(formatActivityWorkflowSummary(doneSummary, 'done', LABELS)).toBe('2/2 steps done')
  })
})
