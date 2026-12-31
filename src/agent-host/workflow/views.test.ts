import { describe, expect, it } from 'vitest'
import { WORKFLOW_FORMAT, type Workflow } from '@shared/workflow'
import type { TaskRecord } from './model'
import { canPinStep, needsOf, summaryOf, viewOf } from './views'

function makeTask(workflow: Workflow, overrides?: Partial<TaskRecord>): TaskRecord {
  return {
    id: 't-000000000001',
    projectPath: '/workspace/demo',
    title: 'Coupon stacking rules',
    text: 'Implement coupon stacking across backend, web, and mobile.',
    workflowId: 'wf-multi',
    workflowName: workflow.name,
    workflowSource: 'user',
    workflowHash: 'abc123',
    workflow,
    first: { agentId: 'claude-code', options: {} },
    pins: {},
    status: 'running',
    end: null,
    rounds: [],
    waiting: [],
    lanes: [
      { id: 'main', parent: null, worktree: null, base: null, state: 'open', createdAt: 1000 },
    ],
    arrows: {},
    extra: {},
    ahead: {},
    notes: [],
    ending: null,
    needing: false,
    from: null,
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1000,
    updatedAt: 5000,
    endedAt: null,
    ...overrides,
  }
}

describe('summaryOf workflow edges and step metadata', () => {
  it('emits all explicit edges with taken counts, send-back limits, and omits youReview self-loops', () => {
    const workflow: Workflow = {
      format: WORKFLOW_FORMAT,
      name: 'Multi-surface',
      description: 'Build across three surfaces in parallel',
      locales: {
        'zh-CN': {
          steps: { rule: '定规则', api: '服务端', web: '网页', app: '手机', join: '联调' },
          outcomes: {
            rule: { Done: '做完' },
            join: { Pass: '通过', Mismatch: '对不上' },
          },
        },
      },
      sendBackLimit: 3,
      steps: [
        {
          id: 'rule',
          name: 'Define rules',
          prompt: '',
          by: 'agent',
          handIn: 'document',
          youReview: true,
          mode: 'review',
          outcomes: [{ name: 'Done', to: ['api', 'web', 'app'], end: null, limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'api',
          name: 'Backend',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: ['join'], end: null, limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'web',
          name: 'Web',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: true,
          mode: 'review',
          outcomes: [{ name: 'Done', to: ['join'], end: null, limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'app',
          name: 'Mobile',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: ['join'], end: null, limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'join',
          name: 'Integration',
          prompt: '',
          by: 'agent',
          handIn: 'outcome',
          youReview: false,
          outcomes: [
            { name: 'Pass', to: [], end: 'done', limit: null },
            { name: 'Mismatch', to: ['rule'], end: null, limit: 2 },
          ],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
      ],
    }

    const task = makeTask(workflow, {
      arrows: {
        'rule/Done': 1,
        'join/Mismatch': 1,
        'rule#review': 2,
      },
      rounds: [
        {
          id: 'r1',
          stepId: 'rule',
          n: 1,
          state: 'done',
          by: { agentId: 'claude-code', model: null, effort: null },
          pickedBy: { kind: 'first' },
          reason: null,
          sessionId: 's-rule-1',
          lane: 'main',
          queuedAt: 1000,
          startedAt: 1100,
          endedAt: 1500,
          outcome: 'Done',
          note: null,
          document: null,
          sentBack: null,
          retryNote: null,
          stuck: null,
          asking: false,
          merge: null,
          reminded: false,
          turned: true,
          picks: null,
          reviewShared: false,
        },
        {
          id: 'r2',
          stepId: 'rule',
          n: 2,
          state: 'working',
          by: { agentId: 'claude-code', model: null, effort: null },
          pickedBy: { kind: 'previous', roundId: 'r1' },
          reason: null,
          sessionId: 's-rule-2',
          lane: 'main',
          queuedAt: 2000,
          startedAt: 2200,
          endedAt: null,
          outcome: null,
          note: null,
          document: null,
          sentBack: null,
          retryNote: null,
          stuck: null,
          asking: false,
          merge: null,
          reminded: false,
          turned: true,
          picks: null,
          reviewShared: false,
        },
      ],
    })

    const summary = summaryOf(task)
    expect(summary.sendBackLimit).toBe(3)
    expect(summary.edges).toHaveLength(6)
    // Explicit 3-way fork edge.
    expect(summary.edges![0]).toMatchObject({
      from: 'rule',
      outcome: 'Done',
      to: ['api', 'web', 'app'],
      back: false,
      taken: 1,
    })
    // End edge preserves `end: 'done'` and empty `to`.
    const passEdge = summary.edges!.find((e) => e.from === 'join' && e.outcome === 'Pass')
    expect(passEdge).toMatchObject({ to: [], end: 'done', back: false, taken: 0 })
    // Explicit back edge carries taken count and its own limit override (2 instead of workflow 3).
    const backEdge = summary.edges!.find((e) => e.from === 'join' && e.outcome === 'Mismatch')
    expect(backEdge).toMatchObject({
      to: ['rule'],
      back: true,
      taken: 1,
      limit: 2,
    })
    // Synthetic `youReview` self-loops are excluded.
    expect(summary.edges!.some((e) => e.outcome === '')).toBe(false)
    // Round-2 step preserves round-1 `startedAt` and emits latest `roundStartedAt`.
    const ruleStep = summary.steps.find((s) => s.id === 'rule')!
    expect(ruleStep.rounds).toBe(2)
    expect(ruleStep.startedAt).toBe(1100)
    expect(ruleStep.roundStartedAt).toBe(2200)
  })

  it('projects heldByUser rounds as waiting, non-running, non-needing, and pinnable', () => {
    const workflow: Workflow = {
      format: WORKFLOW_FORMAT,
      name: 'Two Branch',
      description: 'Parallel branches',
      locales: {},
      sendBackLimit: 3,
      steps: [
        {
          id: 'front',
          name: 'Frontend',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'back',
          name: 'Backend',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
      ],
    }

    const baseRound = {
      by: { agentId: 'claude-code' as const, model: null, effort: null },
      pickedBy: { kind: 'first' as const },
      reason: null,
      lane: 'main',
      queuedAt: 1000,
      startedAt: 1100,
      endedAt: null,
      outcome: null,
      note: null,
      document: null,
      sentBack: null,
      retryNote: null,
      stuck: null,
      asking: false,
      merge: null,
      reminded: false,
      turned: true,
      picks: null,
      reviewShared: false,
    }

    const heldOnly = makeTask(workflow, {
      rounds: [
        {
          ...baseRound,
          id: 'r1',
          stepId: 'front',
          n: 1,
          state: 'working',
          sessionId: 's-front',
          heldByUser: 'stopped',
        },
      ],
    })
    const heldSummary = summaryOf(heldOnly)
    expect(heldSummary.status).toBe('running')
    expect(heldSummary.running).toBe(false)
    expect(heldSummary.needsYou).toBe(false)
    expect(heldSummary.needKinds).toEqual([])
    expect(heldSummary.error).toBe(false)
    expect(heldSummary.steps[0]).toMatchObject({
      id: 'front',
      state: 'waiting',
      heldByUser: 'stopped',
    })
    expect(needsOf(heldOnly)).toEqual([])
    expect(viewOf(heldOnly).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(canPinStep(heldOnly, 'front')).toBe(true)

    // When a sibling branch is still actively working, the task stays running while the held step waits.
    const mixed = makeTask(workflow, {
      rounds: [
        {
          ...baseRound,
          id: 'r1',
          stepId: 'front',
          n: 1,
          state: 'picking',
          sessionId: 's-front',
          heldByUser: 'talking',
        },
        {
          ...baseRound,
          id: 'r2',
          stepId: 'back',
          n: 1,
          state: 'working',
          sessionId: 's-back',
        },
      ],
    })
    const mixedSummary = summaryOf(mixed)
    expect(mixedSummary.running).toBe(true)
    expect(mixedSummary.needsYou).toBe(false)
    expect(mixedSummary.steps[0]).toMatchObject({
      id: 'front',
      state: 'waiting',
      heldByUser: 'talking',
    })
    expect(mixedSummary.steps[1]).toMatchObject({ id: 'back', state: 'running' })
    expect(mixedSummary.steps[1]?.heldByUser).toBeUndefined()
    expect(canPinStep(mixed, 'front')).toBe(true)
    expect(canPinStep(mixed, 'back')).toBe(false)
  })

  it('preserves rounds, startedAt, endedAt, and sessionId on stopped steps after cancellation (#13818)', () => {
    const workflow: Workflow = {
      format: WORKFLOW_FORMAT,
      name: 'Stopped Summary',
      description: '',
      locales: {},
      sendBackLimit: 3,
      steps: [
        {
          id: 'front',
          name: 'Frontend',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: ['back'], end: null, limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
        {
          id: 'back',
          name: 'Backend',
          prompt: '',
          by: 'agent',
          handIn: 'note',
          youReview: false,
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
          hint: null,
          reviewOf: [],
          tools: { mcp: [], skills: [] },
        },
      ],
    }
    const cancelled = makeTask(workflow, {
      status: 'cancelled',
      endedAt: 5_000,
      rounds: [
        {
          id: 'r1',
          stepId: 'front',
          n: 1,
          state: 'stopped',
          by: { agentId: 'claude-code', model: null, effort: null },
          pickedBy: { kind: 'first' },
          reason: null,
          sessionId: 's-front',
          lane: 'main',
          queuedAt: 1_000,
          startedAt: 2_000,
          endedAt: 5_000,
          outcome: null,
          note: null,
          document: null,
          sentBack: null,
          retryNote: null,
          stuck: null,
          asking: false,
          merge: null,
          reminded: false,
          turned: true,
          picks: null,
          reviewShared: false,
        },
      ],
    })
    const summary = summaryOf(cancelled)
    // Protocol StepState stays 'not_reached' for stopped rounds, while round metadata stays intact
    // so desktop and mobile clients can distinguish a stopped step from an unstarted one.
    expect(summary.steps[0]).toMatchObject({
      id: 'front',
      state: 'not_reached',
      rounds: 1,
      startedAt: 2_000,
      endedAt: 5_000,
      sessionId: 's-front',
      agentId: 'claude-code',
      roundSessions: [{ roundId: 'r1', n: 1, sessionId: 's-front', agentId: 'claude-code' }],
    })
    expect(summary.steps[1]).toMatchObject({
      id: 'back',
      state: 'not_reached',
      rounds: 0,
      startedAt: null,
      endedAt: null,
      sessionId: null,
    })
  })
})
