import { describe, expect, it } from 'vitest'
import { WORKFLOW_FORMAT, type StepPick, type Workflow, type WorkflowStep } from './workflow'
import { diffWorkflows } from './workflow-diff'

function makeStep(overrides: Partial<WorkflowStep> & { id: string }): WorkflowStep {
  return {
    name: overrides.id,
    prompt: `Run ${overrides.id}.`,
    by: 'agent',
    handIn: 'note',
    outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
    youReview: false,
    hint: null,
    reviewOf: [],
    tools: { mcp: [], skills: [] },
    ...overrides,
  }
}

function makeWorkflow(steps: WorkflowStep[], overrides: Partial<Workflow> = {}): Workflow {
  return {
    format: WORKFLOW_FORMAT,
    name: 'Release Flow',
    description: 'Build and review.',
    locales: {},
    sendBackLimit: 3,
    steps,
    ...overrides,
  }
}

const PIN: StepPick = { agentId: 'claude-code', model: 'my-custom/sonnet', effort: 'high' }

describe('diffWorkflows', () => {
  it('highlights added/removed/modified steps, escalated tools, removed review gates, host changes and pin preservation', () => {
    const prev = makeWorkflow([
      makeStep({
        id: 'plan',
        name: 'Plan',
        youReview: true,
        outcomes: [{ name: 'Done', to: ['build'], end: null, limit: null }],
      }),
      makeStep({
        id: 'build',
        name: 'Build',
        tools: { mcp: ['github'], skills: [] },
        outcomes: [{ name: 'Done', to: ['legacy-check'], end: null, limit: null }],
      }),
      makeStep({
        id: 'legacy-check',
        name: 'Legacy check',
        by: 'you',
        handIn: 'outcome',
        outcomes: [
          { name: 'Ship', to: [], end: 'done', limit: null },
          { name: 'Stop', to: [], end: 'dropped', limit: null },
        ],
      }),
    ])

    const next = makeWorkflow(
      [
        makeStep({
          id: 'plan',
          name: 'Plan',
          youReview: false, // removed human review gate
          prompt: 'Plan aggressively.', // prompt changed
          outcomes: [{ name: 'Done', to: ['build', 'audit'], end: null, limit: null }],
        }),
        makeStep({
          id: 'build',
          name: 'Build',
          host: 'mac-mini', // added remote host
          tools: { mcp: ['github', 'filesystem'], skills: ['deploy-skill'] },
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
        }),
        makeStep({
          id: 'audit',
          name: 'Security audit',
          tools: { mcp: ['snyk'], skills: [] },
          outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
        }),
      ],
      { sendBackLimit: 5 },
    )

    const diff = diffWorkflows(prev, next, {
      plan: PIN,
      build: PIN,
      'legacy-check': PIN,
    })

    expect(diff.hasBaseline).toBe(true)
    expect(diff.metaChanged).toEqual(['send_back_limit'])
    expect(diff.stepsAdded.map((s) => s.id)).toEqual(['audit'])
    expect(diff.stepsRemoved).toEqual([
      { id: 'legacy-check', name: 'Legacy check', hadReviewGate: true },
    ])
    expect(diff.stepsModified.map((s) => s.id)).toEqual(['plan', 'build'])

    const planMod = diff.stepsModified.find((s) => s.id === 'plan')!
    expect(planMod.reviewGateRemoved).toBe(true)
    expect(planMod.changes).toContain('prompt')
    expect(planMod.changes).toContain('you_review')
    expect(planMod.changes).toContain('outcomes')

    const buildMod = diff.stepsModified.find((s) => s.id === 'build')!
    expect(buildMod.hostChanged).toEqual({ from: null, to: 'mac-mini' })
    expect(buildMod.addedMcp).toEqual(['filesystem'])
    expect(buildMod.addedSkills).toEqual(['deploy-skill'])

    expect(diff.toolsAdded).toEqual({
      mcp: ['filesystem', 'snyk'],
      skills: ['deploy-skill'],
    })
    expect(diff.riskFlags).toEqual([
      'new_tools',
      'review_gate_removed',
      'remote_host_changed',
      'prompt_changed',
    ])
    expect(diff.pinsKept).toEqual(['plan', 'build'])
    expect(diff.pinsDropped).toEqual(['legacy-check'])
  })

  it('reports zero risk flags and keeps all pins on non-sensitive metadata-only edits', () => {
    const step = makeStep({ id: 'fix', name: 'Fix' })
    const prev = makeWorkflow([step])
    const next = makeWorkflow([makeStep({ id: 'fix', name: 'Fix quickly', hint: 'fast model' })])
    const diff = diffWorkflows(prev, next, { fix: PIN })
    expect(diff.riskFlags).toEqual([])
    expect(diff.toolsAdded).toEqual({ mcp: [], skills: [] })
    expect(diff.pinsKept).toEqual(['fix'])
    expect(diff.pinsDropped).toEqual([])
  })

  it('handles missing approved baseline gracefully while still classifying local pins', () => {
    const next = makeWorkflow([
      makeStep({ id: 'a' }),
      makeStep({ id: 'b', by: 'you', handIn: 'outcome' }),
    ])
    const diff = diffWorkflows(null, next, { a: PIN, b: PIN, gone: PIN })
    expect(diff.hasBaseline).toBe(false)
    expect(diff.pinsKept).toEqual(['a'])
    expect(diff.pinsDropped).toEqual(['b', 'gone'])
  })
})
