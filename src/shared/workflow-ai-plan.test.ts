import { describe, expect, it } from 'vitest'
import type { Workflow } from './workflow'
import {
  beginProjectAiPlan,
  EMPTY_PROJECT_AI_PLAN_STATE,
  getProjectAiPlanState,
  resetProjectAiPlan,
  setProjectAiDraft,
  setProjectAiPlanInput,
  setProjectAiRefineInput,
  settleProjectAiPlanFailure,
  WORKFLOW_AI_PLAN_MAX_HISTORY,
  type ProjectAiPlanState,
} from './workflow-ai-plan'
import { settleProjectAiPlanSuccess } from './workflow-ai-plan-result'

function sampleWorkflow(name: string): Workflow {
  return {
    format: 2,
    name,
    description: `${name} description`,
    locales: {},
    sendBackLimit: 3,
    steps: [
      {
        id: 'build',
        name: 'Build',
        mode: 'auto',
        by: 'agent',
        prompt: 'Build it.',
        handIn: 'note',
        outcomes: [{ name: 'done', to: [], end: 'done', limit: null }],
        youReview: false,
        interactive: false,
        hint: null,
        reviewOf: [],
        tools: { mcp: [], skills: [] },
      },
    ],
  }
}

describe('workflow Stage 1 AI plan state machine (#6605)', () => {
  it('preserves refine instruction, pending state, and updated draft across unmount/remount', () => {
    let plans: Record<string, ProjectAiPlanState> = {}
    const project = '/repo/a'

    // 1. Initial draft ready.
    const initial = setProjectAiDraft(getProjectAiPlanState(plans, project), {
      yaml: 'format: 2\nname: V1\n',
      workflow: sampleWorkflow('V1'),
      summary: 'Initial flow',
      history: [
        { role: 'user', text: 'Create flow' },
        { role: 'assistant', text: 'Initial flow' },
      ],
    })
    plans = { ...plans, [project]: initial.state }

    // 2. User types refine instruction and clicks Refine.
    const typed = setProjectAiRefineInput(
      getProjectAiPlanState(plans, project),
      'Add human review before build',
    )
    const begun = beginProjectAiPlan(typed, {
      requestId: 1,
      planId: 'wfplan-1',
      hostId: null,
      prompt: typed.refineInput,
      refine: true,
      source: 'card',
    })
    expect(begun).not.toBeNull()
    plans = { ...plans, [project]: begun!.state }

    // 3. Component unmounts and later remounts: reading store still shows instruction + pending,
    //    and blocks duplicate submission.
    const remounted = getProjectAiPlanState(plans, project)
    expect(remounted.refineInput).toBe('Add human review before build')
    expect(remounted.pending?.requestId).toBe(1)
    expect(remounted.draft?.workflow.name).toBe('V1')
    expect(
      beginProjectAiPlan(remounted, {
        requestId: 2,
        planId: 'wfplan-2',
        hostId: null,
        prompt: 'Duplicate submit',
        refine: true,
        source: 'card',
      }),
    ).toBeNull()

    // 4. Background request completes with V2: updates draft, appends history, clears refineInput.
    const settled = settleProjectAiPlanSuccess(
      remounted,
      1,
      {
        yaml: 'format: 2\nname: V2\n',
        workflow: sampleWorkflow('V2'),
        summary: 'Added review step',
        problems: [],
      },
      'Unreadable workflow',
    )
    expect(settled.applied).toBe(true)
    expect(settled.ok).toBe(true)
    expect(settled.state.draft?.workflow.name).toBe('V2')
    expect(settled.state.draft?.history).toEqual([
      { role: 'user', text: 'Create flow' },
      { role: 'assistant', text: 'Initial flow' },
      { role: 'user', text: 'Add human review before build' },
      { role: 'assistant', text: 'Added review step' },
    ])
    expect(settled.state.refineInput).toBe('')
    expect(settled.state.pending).toBeNull()
    expect(settled.state.error).toBeNull()
  })

  it('preserves previous draft and refine instruction on failure and allows edit + retry', () => {
    const withDraft = setProjectAiDraft(EMPTY_PROJECT_AI_PLAN_STATE, {
      yaml: 'format: 2\nname: V1\n',
      workflow: sampleWorkflow('V1'),
      summary: 'Initial flow',
      history: [],
    }).state
    const typed = setProjectAiRefineInput(withDraft, 'Split tests into parallel jobs')
    const begun = beginProjectAiPlan(typed, {
      requestId: 10,
      planId: 'wfplan-10',
      hostId: null,
      prompt: typed.refineInput,
      refine: true,
      source: 'card',
    })!

    // Request fails (e.g. stalled or timed out while user was on another session).
    const failed = settleProjectAiPlanFailure(
      begun.state,
      10,
      'Codex: generation stalled with no progress for 90 s',
    )
    expect(failed.applied).toBe(true)
    expect(failed.state.pending).toBeNull()
    expect(failed.state.draft?.workflow.name).toBe('V1')
    expect(failed.state.refineInput).toBe('Split tests into parallel jobs')
    expect(failed.state.error).toContain('stalled')

    // Validation problem response also keeps previous draft and instruction.
    const edited = setProjectAiRefineInput(failed.state, 'Split unit & e2e tests in parallel')
    const retry = beginProjectAiPlan(edited, {
      requestId: 11,
      planId: 'wfplan-11',
      hostId: null,
      prompt: edited.refineInput,
      refine: true,
      source: 'card',
    })!
    expect(retry.state.error).toBeNull()
    const invalid = settleProjectAiPlanSuccess(
      retry.state,
      11,
      {
        yaml: 'format: 2\nname: Broken\n',
        workflow: null,
        summary: '',
        problems: [{ at: 'steps[0].next', message: 'Unknown step target' }],
      },
      'Unreadable workflow',
    )
    expect(invalid.applied).toBe(true)
    expect(invalid.ok).toBe(false)
    expect(invalid.state.draft?.workflow.name).toBe('V1')
    expect(invalid.state.refineInput).toBe('Split unit & e2e tests in parallel')
    expect(invalid.state.error).toBe('Unknown step target')
  })

  it('ignores late success and late failure after reset, workflow switch, or newer request', () => {
    const withDraft = setProjectAiDraft(EMPTY_PROJECT_AI_PLAN_STATE, {
      yaml: 'format: 2\nname: V1\n',
      workflow: sampleWorkflow('V1'),
      summary: 'Initial',
      history: [],
    }).state
    const first = beginProjectAiPlan(setProjectAiRefineInput(withDraft, 'Old refine'), {
      requestId: 1,
      planId: 'wfplan-1',
      hostId: null,
      prompt: 'Old refine',
      refine: true,
      source: 'card',
    })!

    // User switches workflow or clicks Reset draft while request 1 is still in flight.
    const reset = resetProjectAiPlan(first.state, { clearPlanInput: true })
    expect(reset.cancelledPending?.planId).toBe('wfplan-1')
    expect(reset.state.draft).toBeNull()
    expect(reset.state.pending).toBeNull()

    // Late success from request 1 must be discarded.
    const lateSuccess = settleProjectAiPlanSuccess(
      reset.state,
      1,
      {
        yaml: 'format: 2\nname: Stale V2\n',
        workflow: sampleWorkflow('Stale V2'),
        summary: 'Late result',
        problems: [],
      },
      'Unreadable',
    )
    expect(lateSuccess.applied).toBe(false)
    expect(lateSuccess.state.draft).toBeNull()

    // User starts a brand-new plan (request 2); late failure from request 1 must not touch it.
    const second = beginProjectAiPlan(setProjectAiPlanInput(reset.state, 'New flow'), {
      requestId: 2,
      planId: 'wfplan-2',
      hostId: null,
      prompt: 'New flow',
      refine: false,
      source: 'card',
    })!
    const lateFailure = settleProjectAiPlanFailure(second.state, 1, 'Late timeout')
    expect(lateFailure.applied).toBe(false)
    expect(lateFailure.state.pending?.requestId).toBe(2)
    expect(lateFailure.state.error).toBeNull()

    // Request 2 succeeds normally.
    const freshSuccess = settleProjectAiPlanSuccess(
      lateFailure.state,
      2,
      {
        yaml: 'format: 2\nname: Fresh\n',
        workflow: sampleWorkflow('Fresh'),
        summary: 'Fresh flow',
        problems: [],
      },
      'Unreadable',
    )
    expect(freshSuccess.applied).toBe(true)
    expect(freshSuccess.ok).toBe(true)
    expect(freshSuccess.state.draft?.workflow.name).toBe('Fresh')
  })

  it('caps history length and isolates independent projects', () => {
    const longHistory = Array.from({ length: WORKFLOW_AI_PLAN_MAX_HISTORY }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `turn-${i}`,
    }))
    const projectA = setProjectAiDraft(EMPTY_PROJECT_AI_PLAN_STATE, {
      yaml: 'format: 2\nname: A\n',
      workflow: sampleWorkflow('A'),
      summary: 'A',
      history: longHistory,
    }).state
    const begunA = beginProjectAiPlan(setProjectAiRefineInput(projectA, 'Refine A'), {
      requestId: 5,
      planId: 'wfplan-5',
      hostId: null,
      prompt: 'Refine A',
      refine: true,
      source: 'card',
    })!

    let byProject: Record<string, ProjectAiPlanState> = {
      '/repo/a': begunA.state,
      '/repo/b': EMPTY_PROJECT_AI_PLAN_STATE,
    }
    // Resetting project B leaves project A completely untouched.
    byProject = {
      ...byProject,
      '/repo/b': resetProjectAiPlan(getProjectAiPlanState(byProject, '/repo/b')).state,
    }
    expect(getProjectAiPlanState(byProject, '/repo/a').pending?.requestId).toBe(5)

    const settledA = settleProjectAiPlanSuccess(
      getProjectAiPlanState(byProject, '/repo/a'),
      5,
      {
        yaml: 'format: 2\nname: A2\n',
        workflow: sampleWorkflow('A2'),
        summary: 'Updated A',
        problems: [],
      },
      'Unreadable',
    )
    expect(settledA.applied).toBe(true)
    expect(settledA.ok).toBe(true)
    expect(settledA.state.draft?.history).toHaveLength(WORKFLOW_AI_PLAN_MAX_HISTORY)
    expect(settledA.state.draft?.history.at(-2)).toEqual({ role: 'user', text: 'Refine A' })
    expect(settledA.state.draft?.history.at(-1)).toEqual({ role: 'assistant', text: 'Updated A' })
  })
})
