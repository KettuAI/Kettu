import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { PlanEntry, PlanItem, ThreadEntry, ThreadState } from '@shared/thread'
import {
  attachSessionToPlanItems,
  latestPlanInThread,
  mergePlanStepSessions,
  normalizePlanText,
  pickPlanStepForChild,
  resolvePlanStepSessions,
  textSimilarity,
} from './plan-subagents'

function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'claude-code',
    projectPath: '/repo',
    scratch: false,
    title: overrides.id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentId: 'parent',
    origin: 'subagent',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makeThread(entries: ThreadEntry[]): ThreadState {
  const byId: Record<string, ThreadEntry> = {}
  const order: string[] = []
  for (const entry of entries) {
    order.push(entry.id)
    byId[entry.id] = entry
  }
  return {
    order,
    byId,
    session: {
      id: 'parent',
      agentId: 'claude-code',
      projectPath: '/repo',
      acpSessionId: null,
      status: 'running',
      title: 'Parent',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
  }
}

describe('plan-subagents matching and persistence helpers', () => {
  it('normalizes step numbering and computes language-agnostic similarity', () => {
    expect(normalizePlanText('1. Audit worktree lifecycle')).toBe('audit worktree lifecycle')
    expect(normalizePlanText('Step 2: Modify scheduler')).toBe('modify scheduler')
    expect(normalizePlanText('2、并行修改调度器与单测')).toBe('并行修改调度器与单测')
    expect(textSimilarity('1. Audit worktree lifecycle', 'Audit worktree lifecycle')).toBe(1)
    expect(textSimilarity('2. 并行修改调度器与单测覆盖', '调度器核心改造')).toBeGreaterThan(0.2)
    expect(textSimilarity('Audit worktree lifecycle', 'Update PR notes')).toBeLessThan(0.1)
  })

  it('links single and parallel child sessions to the in_progress step without duplicates', () => {
    const initial: PlanItem[] = [
      { content: '1. Audit worktree', priority: 'medium', status: 'in_progress' },
      { content: '2. Modify scheduler', priority: 'medium', status: 'pending' },
    ]
    const withFirst = attachSessionToPlanItems(initial, 'child-1')
    expect(withFirst?.[0]?.sessionIds).toEqual(['child-1'])
    expect(withFirst?.[1]?.sessionIds).toBeUndefined()

    // Idempotent when the same session id arrives again.
    expect(attachSessionToPlanItems(withFirst!, 'child-1')).toBeNull()

    // Parallel spawn during the same step appends in order.
    const withSecond = attachSessionToPlanItems(withFirst!, 'child-2')
    expect(withSecond?.[0]?.sessionIds).toEqual(['child-1', 'child-2'])
  })

  it('disambiguates multiple in_progress steps using child text overlap', () => {
    const items: PlanItem[] = [
      { content: 'Update scheduler logic', priority: 'medium', status: 'in_progress' },
      { content: 'Write renderer unit tests', priority: 'medium', status: 'in_progress' },
    ]
    expect(pickPlanStepForChild(items, { childText: 'Scheduler core refactor' })).toBe(0)
    expect(pickPlanStepForChild(items, { childText: 'Renderer unit tests coverage' })).toBe(1)
    // Falls back to latest active step when no hint disambiguates.
    expect(pickPlanStepForChild(items, { childText: 'Helper task' })).toBe(1)
  })

  it('allows first pending fallback only when requested and never links completed-only plans', () => {
    const allPending: PlanItem[] = [
      { content: 'Step 1', priority: 'medium', status: 'pending' },
      { content: 'Step 2', priority: 'medium', status: 'pending' },
    ]
    expect(pickPlanStepForChild(allPending, { allowPendingFallback: false })).toBe(-1)
    expect(pickPlanStepForChild(allPending, { allowPendingFallback: true })).toBe(0)

    const allDone: PlanItem[] = [
      { content: 'Step 1', priority: 'medium', status: 'completed' },
      { content: 'Step 2', priority: 'medium', status: 'completed' },
    ]
    expect(pickPlanStepForChild(allDone, { allowPendingFallback: true })).toBe(-1)
  })

  it('preserves linked sessionIds across in-place updates, reordered steps, and reworded steps', () => {
    const previous: PlanItem[] = [
      {
        content: '1. Audit worktree',
        priority: 'medium',
        status: 'in_progress',
        sessionIds: ['c1'],
      },
      {
        content: '2. Modify scheduler',
        priority: 'medium',
        status: 'in_progress',
        sessionIds: ['c2', 'c3'],
      },
      { content: '3. Run tests', priority: 'medium', status: 'pending' },
    ]

    // Normal progression: step 1 completed, step 2 completed, step 3 in_progress.
    const next = mergePlanStepSessions(
      previous,
      [
        { content: '1. Audit worktree', priority: 'medium', status: 'completed' },
        { content: '2. Modify scheduler', priority: 'medium', status: 'completed' },
        { content: '3. Run tests', priority: 'medium', status: 'in_progress' },
      ],
      { mode: 'update' },
    )
    expect(next[0]?.sessionIds).toEqual(['c1'])
    expect(next[1]?.sessionIds).toEqual(['c2', 'c3'])
    expect(next[2]?.sessionIds).toBeUndefined()

    // Inserted step shifts old step 0 to index 1: exact content match moves links accurately.
    const shifted = mergePlanStepSessions(
      previous,
      [
        { content: '0. Check branch status', priority: 'medium', status: 'completed' },
        { content: '1. Audit worktree', priority: 'medium', status: 'completed' },
        { content: '2. Modify scheduler', priority: 'medium', status: 'in_progress' },
        { content: '3. Run tests', priority: 'medium', status: 'pending' },
      ],
      { mode: 'update' },
    )
    expect(shifted[0]?.sessionIds).toBeUndefined()
    expect(shifted[1]?.sessionIds).toEqual(['c1'])
    expect(shifted[2]?.sessionIds).toEqual(['c2', 'c3'])

    // Equal-length rewrite preserves same-index link on in-place update.
    const rewritten = mergePlanStepSessions(
      previous,
      [
        { content: '1. Finished cleanup investigation', priority: 'medium', status: 'completed' },
        { content: '2. Modify scheduler', priority: 'medium', status: 'completed' },
        { content: '3. Run tests', priority: 'medium', status: 'in_progress' },
      ],
      { mode: 'update' },
    )
    expect(rewritten[0]?.sessionIds).toEqual(['c1'])
    expect(rewritten[1]?.sessionIds).toEqual(['c2', 'c3'])
  })

  it('carries links across turns for the same plan but never leaks onto an unrelated new task', () => {
    const previous: PlanItem[] = [
      { content: '1. Audit worktree', priority: 'medium', status: 'completed', sessionIds: ['c1'] },
      { content: '2. Modify scheduler', priority: 'medium', status: 'in_progress' },
    ]

    const continued = mergePlanStepSessions(
      previous,
      [
        { content: '1. Audit worktree', priority: 'medium', status: 'completed' },
        { content: '2. Modify scheduler', priority: 'medium', status: 'completed' },
        { content: '3. Run tests', priority: 'medium', status: 'in_progress' },
      ],
      { mode: 'new_turn' },
    )
    expect(continued[0]?.sessionIds).toEqual(['c1'])
    expect(continued[1]?.sessionIds).toBeUndefined()

    const unrelated = mergePlanStepSessions(
      previous,
      [
        { content: '1. Design onboarding banner', priority: 'medium', status: 'in_progress' },
        { content: '2. Publish release notes', priority: 'medium', status: 'pending' },
      ],
      { mode: 'new_turn' },
    )
    expect(unrelated[0]?.sessionIds).toBeUndefined()
    expect(unrelated[1]?.sessionIds).toBeUndefined()
  })

  it('tracks latestPlanInThread across child reports vs new human prompts', () => {
    const plan: PlanEntry = {
      id: 'p1',
      kind: 'plan',
      items: [{ content: 'Step 1', priority: 'medium', status: 'in_progress' }],
    }
    const afterReport = makeThread([
      { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Go' }] },
      plan,
      {
        kind: 'user',
        id: 'u2',
        content: [{ type: 'text', text: 'Done' }],
        from: { sessionId: 'c1', title: 'Research' },
      },
    ])
    expect(latestPlanInThread(afterReport)).toEqual({
      entry: plan,
      index: 1,
      ownTurn: true,
      hasActiveStep: true,
    })

    const afterHuman = makeThread([
      { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Go' }] },
      plan,
      { kind: 'user', id: 'u3', content: [{ type: 'text', text: 'Next question' }] },
    ])
    expect(latestPlanInThread(afterHuman)).toEqual({
      entry: plan,
      index: 1,
      ownTurn: false,
      hasActiveStep: true,
    })
  })

  it('resolves explicit sessionIds accurately and drops deleted or prepared sessions', () => {
    const plan: PlanEntry = {
      id: 'p1',
      kind: 'plan',
      items: [
        {
          content: '1. Research',
          priority: 'medium',
          status: 'completed',
          sessionIds: ['c1', 'deleted-child'],
        },
        {
          content: '2. Build in parallel',
          priority: 'medium',
          status: 'in_progress',
          sessionIds: ['c2', 'c3', 'c2'],
        },
        { content: '3. Verify in main session', priority: 'medium', status: 'completed' },
      ],
    }
    const c1 = makeSummary({ id: 'c1', title: 'Research subagent' })
    const c2 = makeSummary({ id: 'c2', title: 'Scheduler refactor', status: 'running' })
    const c3 = makeSummary({ id: 'c3', title: 'Unit tests' })
    const unlinked = makeSummary({ id: 'c4', title: 'Verify in main session' })

    const resolved = resolvePlanStepSessions({
      plan,
      threadState: makeThread([
        plan,
        { kind: 'subagent', id: 's:c1', sessionId: 'c1' },
        { kind: 'subagent', id: 's:c2', sessionId: 'c2' },
        { kind: 'subagent', id: 's:c3', sessionId: 'c3' },
        { kind: 'subagent', id: 's:c4', sessionId: 'c4' },
      ]),
      sessionsById: { c1, c2, c3, c4: unlinked },
      parentSessionId: 'parent',
    })

    expect(resolved[0]!.map((s) => s.id)).toEqual(['c1'])
    expect(resolved[1]!.map((s) => s.id)).toEqual(['c2', 'c3'])
    // Step 3 stays unlinked because explicit links exist on the plan.
    expect(resolved[2]).toEqual([])
  })

  it('falls back to time window, running step, and text match on legacy plans without sessionIds', () => {
    const plan: PlanEntry = {
      id: 'p1',
      kind: 'plan',
      items: [
        { content: '1. Audit worktree lifecycle', priority: 'medium', status: 'completed' },
        { content: '2. Modify scheduler core', priority: 'medium', status: 'in_progress' },
        { content: '3. Update pull request notes', priority: 'medium', status: 'pending' },
      ],
    }
    const c1 = makeSummary({
      id: 'c1',
      title: 'Audit worktree lifecycle',
      status: 'ready',
      createdAt: 10_000,
    })
    const c2 = makeSummary({
      id: 'c2',
      title: 'Codex worker',
      status: 'running',
      createdAt: 25_000,
    })
    const cPendingNoise = makeSummary({
      id: 'c3',
      title: 'Update pull request notes',
      status: 'ready',
      createdAt: 5_000,
    })

    const resolved = resolvePlanStepSessions({
      plan,
      threadState: makeThread([
        { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Run task' }] },
        plan,
        { kind: 'subagent', id: 's:c1', sessionId: 'c1' },
        { kind: 'subagent', id: 's:c2', sessionId: 'c2' },
        { kind: 'subagent', id: 's:c3', sessionId: 'c3' },
      ]),
      sessionsById: { c1, c2, c3: cPendingNoise },
      parentSessionId: 'parent',
    })

    expect(resolved[0]!.map((s) => s.id)).toEqual(['c1'])
    expect(resolved[1]!.map((s) => s.id)).toEqual(['c2'])
    // Pending steps never receive historical completed subagents.
    expect(resolved[2]).toEqual([])
  })
})
