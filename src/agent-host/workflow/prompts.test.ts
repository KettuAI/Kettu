import { describe, expect, it } from 'vitest'
import type { Workflow } from '@shared/workflow'
import type { RoundRecord, TaskRecord } from './model'
import {
  againPrompt,
  continueHeldPrompt,
  localStructuredAgainPrompt,
  localStructuredStepPrompt,
  remoteAgainPrompt,
  remoteStepPrompt,
  stepPrompt,
  structuredContinueHeldPrompt,
} from './prompts'

const LOOP_WORKFLOW: Workflow = {
  format: 1,
  name: 'Loop Review Flow',
  description: 'Draft, review, finalize, and optionally loop back from gate.',
  sendBackLimit: 3,
  locales: {},
  steps: [
    {
      id: 'draft',
      name: 'Draft',
      by: 'agent',
      hint: null,
      handIn: 'document',
      youReview: false,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
      prompt: 'Write or update the draft document.',
      outcomes: [{ name: 'Ready', to: ['review'], end: null, limit: null }],
    },
    {
      id: 'review',
      name: 'Review',
      by: 'agent',
      hint: null,
      handIn: 'note',
      youReview: false,
      reviewOf: ['draft'],
      tools: { mcp: [], skills: [] },
      prompt: 'Review the draft and report findings.',
      outcomes: [{ name: 'Reviewed', to: ['finalize'], end: null, limit: null }],
    },
    {
      id: 'finalize',
      name: 'Finalize',
      by: 'agent',
      hint: null,
      handIn: 'document',
      youReview: false,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
      prompt: 'Incorporate review findings into the final document.',
      outcomes: [{ name: 'Done', to: ['gate'], end: null, limit: null }],
    },
    {
      id: 'gate',
      name: 'Gate',
      by: 'you',
      hint: null,
      handIn: 'outcome',
      youReview: false,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
      prompt: 'Accept or send back to Draft.',
      outcomes: [
        { name: 'Accept', to: [], end: 'done', limit: null },
        { name: 'Redo', to: ['draft'], end: null, limit: 3 },
      ],
    },
  ],
}

function makeRound(
  overrides: Partial<RoundRecord> & Pick<RoundRecord, 'id' | 'stepId' | 'n'>,
): RoundRecord {
  return {
    state: 'done',
    by: { agentId: 'claude-code', model: 'sonnet', effort: null },
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: `sess-${overrides.stepId}`,
    lane: 'main',
    queuedAt: 1_000,
    startedAt: 1_100,
    endedAt: 1_200,
    outcome: 'Ready',
    note: null,
    document: null,
    sentBack: null,
    retryNote: null,
    stuck: null,
    asking: false,
    merge: null,
    reminded: false,
    turned: false,
    picks: null,
    reviewShared: false,
    ...overrides,
  }
}

function makeTask(rounds: RoundRecord[], notes: TaskRecord['notes'] = []): TaskRecord {
  return {
    id: 't-000000000001',
    projectPath: '/repo',
    title: 'Loop task',
    text: 'Ship the spec after review.',
    workflowId: 'wf-loop',
    workflowName: LOOP_WORKFLOW.name,
    workflowSource: 'user',
    workflowHash: 'hash-loop',
    workflow: LOOP_WORKFLOW,
    first: { agentId: 'claude-code', options: {} },
    pins: {},
    status: 'running',
    end: null,
    rounds,
    waiting: [],
    lanes: [
      { id: 'main', parent: null, worktree: null, base: null, state: 'open', createdAt: 1_000 },
    ],
    arrows: {},
    extra: {},
    ahead: {},
    notes,
    ending: null,
    needing: false,
    from: null,
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    endedAt: null,
  }
}

describe('workflow round 2+ reuse prompt builders', () => {
  it('includes latest upstream handoffs and task notes across all three reuse builders even without sentBack', () => {
    const r1Draft = makeRound({
      id: 'r1',
      stepId: 'draft',
      n: 1,
      outcome: 'Ready',
      document: { artifactId: 'art_draft', version: 1, title: 'Draft Spec' },
      note: 'Initial draft v1',
    })
    const r1Review = makeRound({
      id: 'r2',
      stepId: 'review',
      n: 1,
      outcome: 'Reviewed',
      note: 'Round 1 defect A',
    })
    const r1Finalize = makeRound({
      id: 'r3',
      stepId: 'finalize',
      n: 1,
      outcome: 'Done',
      document: { artifactId: 'art_final', version: 1, title: 'Final Spec' },
    })
    const r1Gate = makeRound({
      id: 'r4',
      stepId: 'gate',
      n: 1,
      by: null,
      pickedBy: { kind: 'person' },
      outcome: 'Redo',
      note: 'Rework scope for round 2',
    })
    const r2Draft = makeRound({
      id: 'r5',
      stepId: 'draft',
      n: 2,
      outcome: 'Ready',
      document: { artifactId: 'art_draft', version: 2, title: 'Draft Spec' },
      note: 'Revised draft v2',
    })
    const r2Review = makeRound({
      id: 'r6',
      stepId: 'review',
      n: 2,
      outcome: 'Reviewed',
      note: 'Round 2 defect B: tighten error handling',
    })
    const r2Finalize = makeRound({
      id: 'r7',
      stepId: 'finalize',
      n: 2,
      state: 'working',
      outcome: null,
      endedAt: null,
    })

    const task = makeTask(
      [r1Draft, r1Review, r1Finalize, r1Gate, r2Draft, r2Review, r2Finalize],
      [{ at: 1_500, text: 'Keep API backward compatible' }],
    )

    const local = againPrompt(task, r2Finalize, { folder: '/wt/task', branch: 'kettu/task' })
    const remote = remoteAgainPrompt(task, r2Finalize, {
      hostName: 'worker-mac',
      coordinatorName: 'main-mac',
      folder: '/remote/repo',
    })
    const structured = localStructuredAgainPrompt(task, r2Finalize, {
      folder: '/wt/task',
      branch: 'kettu/task',
    })

    for (const prompt of [local, remote, structured]) {
      expect(prompt).toContain('starts again (round 2)')
      expect(prompt).toContain('## Earlier steps')
      expect(prompt).toContain('Document "Draft Spec" (`art_draft`, version 2)')
      expect(prompt).toContain('Revised draft v2')
      expect(prompt).toContain('Round 2 defect B: tighten error handling')
      expect(prompt).not.toContain('Round 1 defect A')
      expect(prompt).not.toContain('Initial draft v1')
      expect(prompt).toContain('## Notes from the user')
      expect(prompt).toContain('- Keep API backward compatible')
      expect(prompt).toContain('## Where you work')
      expect(prompt).not.toContain('## Sent back')
      expect(prompt).not.toContain('## From the user')
    }
  })

  it('includes sentBack, retryNote, and userInput attachments consistently in all three reuse builders', () => {
    const r1Draft = makeRound({
      id: 'r1',
      stepId: 'draft',
      n: 1,
      outcome: 'Ready',
      document: { artifactId: 'art_draft', version: 1, title: 'Draft Spec' },
    })
    const r2Draft = makeRound({
      id: 'r2',
      stepId: 'draft',
      n: 2,
      state: 'working',
      outcome: null,
      endedAt: null,
      sentBack: {
        stepId: 'gate',
        roundId: 'r_gate',
        outcome: 'Redo',
        note: 'Add migration section',
        comments: ['Clarify rollback path'],
        by: 'person',
        count: 1,
        limit: 3,
      },
      retryNote: 'Also attach benchmark table',
      userInput: {
        text: 'Also attach benchmark table',
        at: 2_000,
        attachments: [
          { kind: 'file', name: 'bench.csv', path: '/repo/bench.csv' },
          { kind: 'image', name: 'diagram.png', mimeType: 'image/png' },
        ],
      },
    })
    const task = makeTask([r1Draft, r2Draft])

    const prompts = [
      againPrompt(task, r2Draft, { folder: '/wt/task', branch: 'kettu/task' }),
      remoteAgainPrompt(task, r2Draft, {
        hostName: 'worker-mac',
        coordinatorName: 'main-mac',
        folder: null,
      }),
      localStructuredAgainPrompt(task, r2Draft, { folder: '/wt/task', branch: 'kettu/task' }),
    ]

    for (const prompt of prompts) {
      expect(prompt).toContain('## Sent back')
      expect(prompt).toContain('Add migration section')
      expect(prompt).toContain('- Clarify rollback path')
      expect(prompt).toContain('## From the user')
      expect(prompt).toContain('Also attach benchmark table')
      expect(prompt).toContain('Attachments:')
      expect(prompt).toContain('- [file] bench.csv (`/repo/bench.csv`)')
      expect(prompt).toContain('- [image] diagram.png (image/png)')
    }
    expect(prompts[1]).toContain('You work on host "worker-mac".')
  })

  it('includes attachments-only userInput without retryNote and omits empty sections', () => {
    const r2Draft = makeRound({
      id: 'r2',
      stepId: 'draft',
      n: 2,
      state: 'working',
      outcome: null,
      endedAt: null,
      retryNote: null,
      userInput: {
        text: null,
        at: 2_000,
        attachments: [{ kind: 'file', name: 'spec.md', path: '/repo/spec.md' }],
      },
    })
    const task = makeTask([r2Draft])

    for (const prompt of [
      againPrompt(task, r2Draft, { folder: '/wt/task', branch: null }),
      remoteAgainPrompt(task, r2Draft, {
        hostName: 'worker-mac',
        coordinatorName: 'main-mac',
        folder: '/remote/repo',
      }),
      localStructuredAgainPrompt(task, r2Draft, { folder: '/wt/task', branch: null }),
    ]) {
      expect(prompt).not.toContain('## Earlier steps')
      expect(prompt).not.toContain('## Notes from the user')
      expect(prompt).not.toContain('## Sent back')
      expect(prompt).toContain('## From the user')
      expect(prompt).toContain('- [file] spec.md (`/repo/spec.md`)')
    }
  })

  it('formats merge prompt cleanly for both listed conflicts and uncommitted staged merges', () => {
    const withConflicts = makeRound({
      id: 'r1',
      stepId: 'draft',
      n: 1,
      state: 'working',
      outcome: null,
      endedAt: null,
      merge: { lanes: ['b~2'], conflicts: ['shared.txt'], error: null },
    })
    const conflictPrompt = stepPrompt(makeTask([withConflicts]), withConflicts, {
      folder: '/wt/task',
      branch: 'kettu/task',
    })
    expect(conflictPrompt).toContain('These files conflict: `shared.txt`.')

    const stagedMerge = makeRound({
      id: 'r2',
      stepId: 'draft',
      n: 2,
      state: 'working',
      outcome: null,
      endedAt: null,
      merge: { lanes: ['b~2'], conflicts: [], error: null },
    })
    const stagedPrompt = stepPrompt(makeTask([stagedMerge]), stagedMerge, {
      folder: '/wt/task',
      branch: 'kettu/task',
    })
    expect(stagedPrompt).toContain('an uncommitted merge is still in progress')
    expect(stagedPrompt).not.toContain('These files conflict: .')
  })

  it('#7074: resolves attachmentId to host paths and embeds inline text for remote steps', () => {
    const r1Input = makeRound({
      id: 'r1',
      stepId: 'draft',
      n: 1,
      outcome: 'Ready',
      userInput: {
        text: 'Read attached brief',
        at: 1_000,
        attachments: [
          {
            kind: 'file',
            name: 'brief.txt',
            mimeType: 'text/plain',
            attachmentId: 'att-input-1',
          },
        ],
      },
    })
    const r2Review = makeRound({
      id: 'r2',
      stepId: 'review',
      n: 1,
      state: 'working',
      outcome: null,
      endedAt: null,
      userInput: {
        text: null,
        at: 2_000,
        attachments: [
          {
            kind: 'file',
            name: 'retrigger.txt',
            mimeType: 'text/plain',
            attachmentId: 'att-retrigger-2',
          },
        ],
      },
    })
    const task = makeTask([r1Input, r2Review])

    const localResolve = (att: { attachmentId?: string }) =>
      att.attachmentId === 'att-input-1'
        ? '/host/attachments/sent/brief.txt'
        : att.attachmentId === 'att-retrigger-2'
          ? '/host/attachments/sent/retrigger.txt'
          : undefined

    for (const prompt of [
      stepPrompt(
        task,
        r2Review,
        { folder: '/wt/task', branch: null },
        { resolveAttachment: localResolve },
      ),
      againPrompt(
        task,
        r2Review,
        { folder: '/wt/task', branch: null },
        { resolveAttachment: localResolve },
      ),
      localStructuredStepPrompt(
        task,
        r2Review,
        { folder: '/wt/task', branch: null },
        { resolveAttachment: localResolve },
      ),
      localStructuredAgainPrompt(
        task,
        r2Review,
        { folder: '/wt/task', branch: null },
        { resolveAttachment: localResolve },
      ),
    ]) {
      expect(prompt).toContain('- [file] brief.txt (`/host/attachments/sent/brief.txt`)')
      expect(prompt).toContain('- [file] retrigger.txt (`/host/attachments/sent/retrigger.txt`)')
    }

    const remoteResolve = (att: { attachmentId?: string }) =>
      att.attachmentId === 'att-input-1'
        ? { path: null, text: 'INPUT_MARKER_7074\n```code```' }
        : att.attachmentId === 'att-retrigger-2'
          ? { path: null, note: 'stored on coordinator "main-mac"' }
          : undefined

    for (const remotePrompt of [
      remoteStepPrompt(
        task,
        r2Review,
        { hostName: 'worker-mac', coordinatorName: 'main-mac', folder: '/remote/repo' },
        { resolveAttachment: remoteResolve },
      ),
      remoteAgainPrompt(
        task,
        r2Review,
        { hostName: 'worker-mac', coordinatorName: 'main-mac', folder: '/remote/repo' },
        { resolveAttachment: remoteResolve },
      ),
    ]) {
      expect(remotePrompt).toContain('INPUT_MARKER_7074')
      expect(remotePrompt).toContain('````')
      expect(remotePrompt).toContain('stored on coordinator "main-mac"')
      expect(remotePrompt).not.toContain('/host/attachments/sent/')
    }
  })

  it('instructs agents in every step prompt to stop immediately when the user asks to stop', () => {
    const draftRound = makeRound({
      id: 'r1',
      stepId: 'draft',
      n: 1,
      state: 'working',
      outcome: null,
      endedAt: null,
    })
    const task = makeTask([draftRound])
    const interactiveTask = makeTask([draftRound])
    interactiveTask.workflow = {
      ...LOOP_WORKFLOW,
      steps: LOOP_WORKFLOW.steps.map((s) =>
        s.id === 'draft' ? { ...s, mode: 'collab' as const } : s,
      ),
    }

    const prompts = [
      stepPrompt(task, draftRound, { folder: '/wt/task', branch: null }),
      stepPrompt(interactiveTask, draftRound, { folder: '/wt/task', branch: null }),
      localStructuredStepPrompt(task, draftRound, { folder: '/wt/task', branch: null }),
      remoteStepPrompt(task, draftRound, {
        hostName: 'worker-mac',
        coordinatorName: 'main-mac',
        folder: '/remote/repo',
      }),
    ]
    for (const prompt of prompts) {
      expect(prompt).toContain('If the user asks you to stop')
      expect(prompt).toContain('do not report')
      expect(prompt).toContain('do not continue working')
    }
  })

  it('builds calm non-nagging continuation prompts when resuming a user-held round', () => {
    const workMsg = continueHeldPrompt(false, false)
    expect(workMsg).toContain('keep going')
    expect(workMsg).toContain('where you stopped')
    expect(workMsg).toContain('report_step')
    expect(workMsg).not.toContain('not reported')
    expect(workMsg).not.toContain('stops the task for the user')

    const pickMsg = continueHeldPrompt(true, false)
    expect(pickMsg).toContain('keep going')
    expect(pickMsg).toContain('pick_step_agents')
    expect(pickMsg).not.toContain('stops the task for the user')

    const interactiveMsg = continueHeldPrompt(false, true)
    expect(interactiveMsg).toContain('only after the user confirms')

    const structuredMsg = structuredContinueHeldPrompt(false)
    expect(structuredMsg).toContain('keep going')
    expect(structuredMsg).toContain('where you stopped')
    expect(structuredMsg).toContain('kettu-step-report')
    expect(structuredMsg).not.toContain('stops the task for the user')

    const structuredInteractiveMsg = structuredContinueHeldPrompt(true)
    expect(structuredInteractiveMsg).toContain('only after the user confirms')
  })
})
