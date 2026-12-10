import { describe, expect, it } from 'vitest'
import type { TaskStepSummary, TaskSummary } from './workflow'
import {
  allTaskStepSessionIds,
  buildWorkflowStepRows,
  collectStepRoundSessions,
} from './workflow-step-rows'

function makeStep(overrides: Partial<TaskStepSummary> = {}): TaskStepSummary {
  return {
    id: 'review',
    name: 'Review',
    state: 'running',
    rounds: 1,
    agentId: 'claude-code',
    sessionId: 'sess-r1',
    startedAt: 1000,
    endedAt: null,
    ...overrides,
  }
}

function makeTask(steps: TaskStepSummary[]): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/repo',
    title: 'Ship fix',
    workflowId: 'wf-1',
    workflowName: 'Ship fix',
    status: 'running',
    end: null,
    steps,
    at: 1,
    needsYou: false,
    needKinds: [],
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 900,
    updatedAt: 1200,
    endedAt: null,
    from: null,
  }
}

describe('workflow step round session preservation (#4923)', () => {
  it('keeps single-round steps as one unnumbered sidebar row', () => {
    const task = makeTask([
      makeStep({
        roundSessions: [{ roundId: 'r1', n: 1, sessionId: 'sess-r1', agentId: 'claude-code' }],
      }),
    ])
    const rows = buildWorkflowStepRows(task)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'sess-r1',
      sessionId: 'sess-r1',
      roundNumber: null,
      isLatestRound: true,
    })
  })

  it('preserves prior step sessions in the sidebar after human approval loops or retries', () => {
    const roundSessions = collectStepRoundSessions([
      { id: 'r1', n: 1, sessionId: 'sess-r1', by: { agentId: 'claude-code' } },
      // Retry queued with null sessionId before spawning round 2 session
      { id: 'r2', n: 2, sessionId: null, by: { agentId: 'claude-code' } },
    ])
    expect(roundSessions).toEqual([
      { roundId: 'r1', n: 1, sessionId: 'sess-r1', agentId: 'claude-code' },
    ])

    // Once round 2 starts with a new session, BOTH round 1 and round 2 remain accessible
    const afterRound2 = collectStepRoundSessions([
      { id: 'r1', n: 1, sessionId: 'sess-r1', by: { agentId: 'claude-code' } },
      { id: 'r2', n: 2, sessionId: 'sess-r2', by: { agentId: 'codex' } },
    ])
    const task = makeTask([
      makeStep({
        rounds: 2,
        agentId: 'codex',
        sessionId: 'sess-r2',
        roundSessions: afterRound2,
      }),
    ])

    const rows = buildWorkflowStepRows(task)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: 'sess-r1',
      sessionId: 'sess-r1',
      agentId: 'claude-code',
      roundNumber: 1,
      isLatestRound: false,
    })
    expect(rows[1]).toMatchObject({
      id: 'sess-r2',
      sessionId: 'sess-r2',
      agentId: 'codex',
      roundNumber: 2,
      isLatestRound: true,
    })
    expect(allTaskStepSessionIds(task)).toEqual(['sess-r1', 'sess-r2'])
  })

  it('deduplicates when a retry reuses the same underlying step session', () => {
    const reused = collectStepRoundSessions([
      { id: 'r1', n: 1, sessionId: 'sess-shared', by: { agentId: 'claude-code' } },
      { id: 'r2', n: 2, sessionId: 'sess-shared', by: { agentId: 'claude-code' } },
    ])
    expect(reused).toHaveLength(1)
    expect(reused[0]).toMatchObject({ roundId: 'r2', n: 2, sessionId: 'sess-shared' })
  })
})
