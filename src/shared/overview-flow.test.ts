import { describe, expect, it } from 'vitest'
import {
  MAX_OUTCOMES,
  MAX_WORKFLOW_PARALLEL,
  MAX_WORKFLOW_STEPS,
  type TaskStepSummary,
  type TaskSummaryEdge,
} from './workflow'
import {
  buildOverviewFlow,
  defaultOverviewFlowStep,
  formatCjkBoundaries,
  overviewFlowStepState,
  wasWorkflowStepStarted,
  type OverviewFlowLabels,
} from './overview-flow'

const LABELS: OverviewFlowLabels = {
  wait: 'Waiting',
  round: (n) => `Round ${n}`,
  shortRound: (n) => `R${n}`,
}

function makeStep(
  id: string,
  name: string,
  state: TaskStepSummary['state'],
  extra?: Partial<TaskStepSummary>,
): TaskStepSummary {
  return {
    id,
    name,
    state,
    rounds: state === 'not_reached' ? 0 : 1,
    agentId: state === 'not_reached' ? null : 'claude-code',
    sessionId: state === 'not_reached' ? null : `sess-${id}`,
    startedAt: state === 'not_reached' ? null : 1_000,
    endedAt: state === 'done' ? 2_000 : null,
    ...extra,
  }
}

describe('buildOverviewFlow', () => {
  const threeWaySteps: TaskStepSummary[] = [
    makeStep('rule', 'Rules', 'done', { displayName: '定规则', mode: 'review' }),
    makeStep('api', 'Backend', 'done', { displayName: '服务端' }),
    makeStep('web', 'Web', 'needs_you', { displayName: '网页', mode: 'review' }),
    makeStep('app', 'Mobile', 'running', { displayName: '手机' }),
    makeStep('load', 'Load', 'running', { displayName: '压测' }),
    makeStep('join', 'Join', 'not_reached', { displayName: '联调' }),
    makeStep('check', 'Review', 'not_reached', { displayName: '审查' }),
    makeStep('ship', 'Ship', 'not_reached', { displayName: '发布' }),
  ]

  const threeWayEdges: TaskSummaryEdge[] = [
    {
      from: 'rule',
      outcome: 'Done',
      label: '做完',
      to: ['api', 'web', 'app'],
      back: false,
      taken: 1,
    },
    { from: 'api', outcome: 'Done', label: '做完', to: ['load'], back: false, taken: 1 },
    { from: 'web', outcome: 'Done', label: '做完', to: ['join'], back: false, taken: 0 },
    { from: 'app', outcome: 'Done', label: '做完', to: ['join'], back: false, taken: 0 },
    { from: 'load', outcome: 'Fast', label: '够快', to: ['join'], back: false, taken: 0 },
    { from: 'load', outcome: 'Slow', label: '太慢', to: ['api'], back: true, taken: 1, limit: 3 },
    { from: 'join', outcome: 'Pass', label: '通过', to: ['check'], back: false, taken: 0 },
    {
      from: 'join',
      outcome: 'Mismatch',
      label: '对不上',
      to: ['rule'],
      back: true,
      taken: 0,
      limit: 3,
    },
    { from: 'check', outcome: 'Approve', label: '通过', to: ['ship'], back: false, taken: 0 },
    {
      from: 'check',
      outcome: 'Changes',
      label: '要改',
      to: ['join'],
      back: true,
      taken: 0,
      limit: 3,
    },
    {
      from: 'ship',
      outcome: 'Merged',
      label: '合并了',
      to: [],
      end: 'done',
      back: false,
      taken: 0,
    },
  ]

  it('lays out a 3-way parallel fork and join with pass-through segments and taken back edges only in compact mode', () => {
    const layout = buildOverviewFlow({
      steps: threeWaySteps,
      edges: threeWayEdges,
      sendBackLimit: 3,
      taskStatus: 'running',
      mode: 'compact',
      availableWidth: 900,
      labels: LABELS,
    })

    expect(layout.kind).toBe('graph')
    if (layout.kind !== 'graph') return
    expect(layout.mode).toBe('compact')
    expect(layout.maxParallel).toBe(3)
    expect(layout.nodes).toHaveLength(threeWaySteps.length)
    // Only the taken back edge (`load -> api`) appears in compact mode; untaken back edges are omitted.
    const backLines = layout.lines.filter((line) => line.back)
    expect(backLines).toHaveLength(1)
    expect(backLines[0]!.went).toBe(true)
    // Compact mode draws no edge labels and no end circles.
    expect(layout.labels).toHaveLength(0)
    expect(layout.ends).toHaveLength(0)
    // Shorter parallel branches (`web`, `app`) produce pass-through segments beside `load`.
    expect(layout.lines.some((line) => line.id.startsWith('pass:'))).toBe(true)
  })

  it('shows localized back-edge labels with taken/limit counts in vertical mode and includes done end', () => {
    const layout = buildOverviewFlow({
      steps: threeWaySteps,
      edges: threeWayEdges,
      sendBackLimit: 3,
      taskStatus: 'running',
      mode: 'vertical',
      availableWidth: 400,
      labels: LABELS,
    })

    expect(layout.kind).toBe('graph')
    if (layout.kind !== 'graph') return
    expect(layout.mode).toBe('vertical')
    expect(layout.ends.map((e) => e.end)).toEqual(['done'])
    expect(layout.labels.some((l) => l.text === '太慢 1/3' && l.went)).toBe(true)
    expect(layout.labels.some((l) => l.text === '对不上' && !l.went)).toBe(true)
    expect(layout.zoom).toBeGreaterThanOrEqual(0.72)
    expect(layout.zoom).toBeLessThanOrEqual(1)
  })

  it('progressively shrinks done then todo steps in compact mode when room is tight', () => {
    const tight = buildOverviewFlow({
      steps: threeWaySteps,
      edges: threeWayEdges,
      sendBackLimit: 3,
      taskStatus: 'running',
      mode: 'compact',
      availableWidth: 320,
      labels: LABELS,
    })

    expect(tight.kind).toBe('graph')
    if (tight.kind !== 'graph') return
    const tinyIds = tight.nodes.filter((n) => n.tiny).map((n) => n.id)
    expect(tinyIds).toContain('rule')
    expect(tinyIds).toContain('api')
    // Active waiting / running steps never shrink to dots.
    expect(tinyIds).not.toContain('web')
    expect(tinyIds).not.toContain('app')
    expect(tinyIds).not.toContain('load')
  })

  it('falls back from expanded to compact when the expanded chart exceeds available width', () => {
    const layout = buildOverviewFlow({
      steps: threeWaySteps,
      edges: threeWayEdges,
      sendBackLimit: 3,
      taskStatus: 'running',
      mode: 'expanded',
      availableWidth: 420,
      labels: LABELS,
    })

    expect(layout.kind).toBe('graph')
    if (layout.kind !== 'graph') return
    expect(layout.mode).toBe('compact')
  })

  it('returns linear step list without guessing edges when older host omits edges', () => {
    const layout = buildOverviewFlow({
      steps: threeWaySteps,
      edges: undefined,
      taskStatus: 'running',
      mode: 'compact',
      availableWidth: 640,
      labels: LABELS,
    })

    expect(layout.kind).toBe('linear')
    if (layout.kind !== 'linear') return
    expect(layout.steps.map((s) => s.id)).toEqual(threeWaySteps.map((s) => s.id))
    expect(layout.steps[0]!.label).toBe('定规则')
  })

  it('handles maximum limits (30 steps, 8 outcomes, 12 parallel branches) cleanly without NaN or zoom below 0.72', () => {
    const steps: TaskStepSummary[] = [makeStep('s0', 'Start', 'done')]
    const parallelIds: string[] = []
    for (let i = 1; i <= MAX_WORKFLOW_PARALLEL; i++) {
      const id = `p${i}`
      parallelIds.push(id)
      steps.push(makeStep(id, `Lane ${i}`, i === 1 ? 'needs_you' : 'running'))
    }
    for (let i = steps.length; i < MAX_WORKFLOW_STEPS; i++) {
      steps.push(makeStep(`tail${i}`, `Step ${i}`, 'not_reached'))
    }

    const edges: TaskSummaryEdge[] = [
      { from: 's0', outcome: 'Fork', to: parallelIds, back: false, taken: 1 },
    ]
    for (const id of parallelIds) {
      edges.push({
        from: id,
        outcome: 'Next',
        to: [`tail${MAX_WORKFLOW_PARALLEL + 1}`],
        back: false,
        taken: 0,
      })
    }
    // Give the join step MAX_OUTCOMES outcomes (mix of forward, back, and ends).
    const joinId = `tail${MAX_WORKFLOW_PARALLEL + 1}`
    for (let o = 0; o < MAX_OUTCOMES - 2; o++) {
      const target = steps[Math.min(steps.length - 1, MAX_WORKFLOW_PARALLEL + 2 + o)]!.id
      edges.push({ from: joinId, outcome: `Branch ${o + 1}`, to: [target], back: false, taken: 0 })
    }
    edges.push({ from: joinId, outcome: 'Retry', to: ['s0'], back: true, taken: 2, limit: 3 })
    edges.push({ from: joinId, outcome: 'Drop', to: [], end: 'dropped', back: false, taken: 0 })
    for (let i = MAX_WORKFLOW_PARALLEL + 2; i < steps.length - 1; i++) {
      edges.push({
        from: steps[i]!.id,
        outcome: 'Done',
        to: [steps[i + 1]!.id],
        back: false,
        taken: 0,
      })
    }
    edges.push({
      from: steps.at(-1)!.id,
      outcome: 'Finish',
      to: [],
      end: 'done',
      back: false,
      taken: 0,
    })

    for (const mode of ['compact', 'expanded', 'vertical'] as const) {
      const layout = buildOverviewFlow({
        steps,
        edges,
        sendBackLimit: 3,
        taskStatus: 'running',
        mode,
        availableWidth: 400,
        labels: LABELS,
      })
      expect(layout.kind).toBe('graph')
      if (layout.kind !== 'graph') continue
      expect(Number.isFinite(layout.width)).toBe(true)
      expect(Number.isFinite(layout.height)).toBe(true)
      expect(layout.nodes).toHaveLength(MAX_WORKFLOW_STEPS)
      expect(layout.zoom).toBeGreaterThanOrEqual(0.72)
    }
  })

  it('picks waiting, then held, then running, then stopped step by default', () => {
    expect(defaultOverviewFlowStep({ steps: threeWaySteps, status: 'running' })).toBe('web')
    expect(
      defaultOverviewFlowStep({
        steps: [
          makeStep('find', 'Find', 'done'),
          makeStep('edit', 'Edit', 'waiting', { heldByUser: 'stopped' }),
          makeStep('verify', 'Verify', 'running'),
        ],
        status: 'running',
      }),
    ).toBe('edit')
    expect(
      overviewFlowStepState(
        'waiting',
        'running',
        makeStep('edit', 'Edit', 'waiting', { heldByUser: 'stopped' }),
      ),
    ).toBe('cut')
    expect(
      defaultOverviewFlowStep({
        steps: [makeStep('a', 'A', 'done'), makeStep('b', 'B', 'running')],
        status: 'cancelled',
      }),
    ).toBe('b')
  })

  it('maps started-then-stopped steps on cancelled workflows to cut while keeping unreached steps todo (#13818)', () => {
    const steps: TaskStepSummary[] = [
      makeStep('build', 'Build', 'done'),
      // Matches summaryOf() output when engine stops a running round: state is not_reached,
      // but rounds > 0 / startedAt / sessionId record that this step actually started.
      makeStep('deploy', 'Deploy', 'not_reached', {
        rounds: 1,
        agentId: 'claude-code',
        sessionId: 'sess-deploy',
        startedAt: 2_000,
        endedAt: 3_000,
      }),
      makeStep('verify', 'Verify', 'not_reached'),
    ]
    const edges: TaskSummaryEdge[] = [
      { from: 'build', outcome: 'Done', to: ['deploy'], back: false, taken: 1 },
      { from: 'deploy', outcome: 'Done', to: ['verify'], back: false, taken: 0 },
      { from: 'verify', outcome: 'Done', to: [], end: 'done', back: false, taken: 0 },
    ]

    expect(wasWorkflowStepStarted(steps[1]!)).toBe(true)
    expect(wasWorkflowStepStarted(steps[2]!)).toBe(false)
    expect(overviewFlowStepState('not_reached', 'cancelled', steps[1])).toBe('cut')
    expect(overviewFlowStepState('not_reached', 'cancelled', steps[2])).toBe('todo')

    const layout = buildOverviewFlow({
      steps,
      edges,
      sendBackLimit: 3,
      taskStatus: 'cancelled',
      mode: 'vertical',
      availableWidth: 400,
      labels: LABELS,
    })
    expect(layout.kind).toBe('graph')
    if (layout.kind !== 'graph') return
    expect(layout.nodes.find((n) => n.id === 'build')?.state).toBe('done')
    expect(layout.nodes.find((n) => n.id === 'deploy')?.state).toBe('cut')
    expect(layout.nodes.find((n) => n.id === 'verify')?.state).toBe('todo')
    expect(defaultOverviewFlowStep({ steps, status: 'cancelled' })).toBe('deploy')
  })

  it('drops trailing vertical icons before truncating step names when three parallel columns hold long R2 steps', () => {
    const steps: TaskStepSummary[] = [
      makeStep('rule', 'Rules', 'done', { agentId: 'claude-code' }),
      makeStep('api', 'Backend', 'done', { rounds: 2, agentId: 'claude-code' }),
      makeStep('load', 'Load test', 'done', { rounds: 2, agentId: 'codex' }),
      makeStep('web', 'Web checkout flow', 'needs_you', { mode: 'review', agentId: 'claude-code' }),
      makeStep('app', 'Mobile client', 'running', { rounds: 2, agentId: 'claude-code' }),
      makeStep('join', 'Integration', 'not_reached'),
    ]
    const edges: TaskSummaryEdge[] = [
      { from: 'rule', outcome: 'Done', to: ['api', 'web', 'app'], back: false, taken: 1 },
      { from: 'api', outcome: 'Done', to: ['load'], back: false, taken: 1 },
      { from: 'load', outcome: 'Too slow', to: ['api'], back: true, taken: 1, limit: 3 },
      { from: 'load', outcome: 'Fast', to: ['join'], back: false, taken: 1 },
      { from: 'web', outcome: 'Done', to: ['join'], back: false, taken: 0 },
      { from: 'app', outcome: 'Done', to: ['join'], back: false, taken: 0 },
      { from: 'join', outcome: 'Mismatch', to: ['rule'], back: true, taken: 0, limit: 3 },
      { from: 'join', outcome: 'Ship', to: [], end: 'done', back: false, taken: 0 },
    ]
    const layout = buildOverviewFlow({
      steps,
      edges,
      sendBackLimit: 3,
      taskStatus: 'running',
      mode: 'vertical',
      availableWidth: 392,
      labels: LABELS,
    })
    expect(layout.kind).toBe('graph')
    if (layout.kind !== 'graph') return
    expect(layout.zoom).toBeGreaterThanOrEqual(0.72)
    const loadNode = layout.nodes.find((n) => n.id === 'load')!
    const webNode = layout.nodes.find((n) => n.id === 'web')!
    const ruleNode = layout.nodes.find((n) => n.id === 'rule')!
    // Long three-column nodes drop their trailing icon first so the label never escapes the box.
    expect(loadNode.showIcon).toBe(false)
    expect(webNode.showIcon).toBe(false)
    // Short single-word step still has room for its icon.
    expect(ruleNode.showIcon).toBe(true)
  })

  it('spaces CJK/Latin template boundaries without mutating commands, paths, questions, or names', () => {
    expect(formatCjkBoundaries((slot) => `${slot('Web')}等你审阅`)).toBe('Web 等你审阅')
    expect(formatCjkBoundaries((slot) => `${slot('Plan')}等你审阅`)).toBe('Plan 等你审阅')
    expect(formatCjkBoundaries((slot) => `${slot('网页')}等你审阅`)).toBe('网页等你审阅')
    expect(formatCjkBoundaries((slot) => `批准，进入${slot('Integration')}`)).toBe(
      '批准，进入 Integration',
    )
    expect(formatCjkBoundaries((slot) => `批准，进入${slot('发布')}`)).toBe('批准，进入发布')
    expect(formatCjkBoundaries((slot) => `正在做${slot('Backend')}、${slot('Mobile')}`)).toBe(
      '正在做 Backend、Mobile',
    )
    expect(formatCjkBoundaries((slot) => `正在做${slot('服务端')}、${slot('手机')}`)).toBe(
      '正在做服务端、手机',
    )
    expect(formatCjkBoundaries((slot) => `等${slot('Web')}、${slot('Mobile')}做完就开始。`)).toBe(
      '等 Web、Mobile 做完就开始。',
    )
    expect(formatCjkBoundaries((slot) => `给「${slot('Web')}」补充要求并重跑…`)).toBe(
      '给「Web」补充要求并重跑…',
    )
    // Inserted commands, file paths, agent questions, and mixed CJK+Latin names stay verbatim.
    expect(formatCjkBoundaries((slot) => `等你同意运行 ${slot('rm 报告v2.md')}`)).toBe(
      '等你同意运行 rm 报告v2.md',
    )
    expect(formatCjkBoundaries((slot) => `等你同意${slot('rm 报告v2.md')}`)).toBe(
      '等你同意 rm 报告v2.md',
    )
    expect(formatCjkBoundaries((slot) => `${slot('用v2接口还是v3？')}，2 路还在做`)).toBe(
      '用v2接口还是v3？，2 路还在做',
    )
    expect(formatCjkBoundaries((slot) => `${slot('前端v2')}等你审阅`)).toBe('前端v2 等你审阅')
    expect(formatCjkBoundaries((slot) => `${slot('小橘v2')}派的活`)).toBe('小橘v2 派的活')
    expect(formatCjkBoundaries((slot) => `${slot('Scout')}派的活`)).toBe('Scout 派的活')
  })
})
