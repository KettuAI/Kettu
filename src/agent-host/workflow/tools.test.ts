import { gatePasses, type AccessTier } from '../permission-gates'
import { describe, expect, it } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { CheckNext } from '@shared/workflow'
import type { PickResult, ReportResult } from './engine'
import { PICK_TOOL, REPORT_TOOL, WorkflowTools, type WorkflowToolsDeps } from './tools'

function textOf(res: CallToolResult): string {
  return res.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function makeTools(overrides: Partial<WorkflowToolsDeps>): WorkflowTools {
  return new WorkflowTools({
    library: {
      list: async () => [],
      suggest: true,
    },
    marketplace: {
      publicWorkflows: async () => ({ items: [], status: 'available' }),
    },
    suggestions: {
      suggest: async () => {
        throw new Error('unused')
      },
      draft: async () => {
        throw new Error('unused')
      },
      keep: async () => {
        throw new Error('unused')
      },
      revoke: async () => {
        throw new Error('unused')
      },
      revokeSession: async () => [],
    },
    report:
      overrides.report ??
      (async () => ({
        accepted: true,
        checks: [{ check: 'step_open', ok: true, detail: null }],
        next: { kind: 'start', steps: ['next'] },
        facts: null,
      })),
    pick:
      overrides.pick ??
      (async () => ({
        accepted: true,
        checks: [],
        next: { kind: 'start', steps: ['next'] },
      })),
    isStep: (sessionId) => sessionId === 'step-1',
    agentOf: () => 'claude-code',
    ...overrides,
  })
}

const STEP_CALLER = { sessionId: 'step-1', project: '/repo' }

describe('WorkflowTools report_step and pick_step_agents response text (#7382)', () => {
  it('distinguishes start from wait (join vs blocked vs circuit breaker) and all other next.kind variants in report_step', async () => {
    const callWith = async (result: ReportResult) => {
      const tools = makeTools({ report: async () => result })
      return tools.call(STEP_CALLER, REPORT_TOOL, { outcome: 'Done', note: 'finished' })
    }

    const startSingle = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'start', steps: ['build'] },
      facts: null,
    })
    expect(startSingle.isError).toBeUndefined()
    expect(startSingle.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'start', steps: ['build'] },
    })
    expect(textOf(startSingle)).toBe(
      'Report accepted. Kettu started the next step: build. You are done.',
    )

    const startParallel = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'start', steps: ['front', 'back'] },
      facts: null,
    })
    expect(textOf(startParallel)).toBe(
      'Report accepted. Kettu started the next steps: front, back. You are done.',
    )

    const startEmpty = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'start', steps: [] },
      facts: null,
    })
    expect(textOf(startEmpty)).toBe('Report accepted. Kettu started the next step. You are done.')

    const waitJoin = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'wait', steps: ['join'] },
      facts: null,
    })
    expect(waitJoin.isError).toBeUndefined()
    expect(waitJoin.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'wait', steps: ['join'] },
    })
    expect(textOf(waitJoin)).toBe(
      'Report accepted. Next step join has not started yet and is waiting for other parallel branches to finish before starting (no user action needed). Your step is done.',
    )

    const waitBlocked = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: {
        kind: 'wait',
        steps: ['review'],
        reason: 'agent codex is disabled',
        needsUser: true,
      },
      facts: null,
    })
    expect(waitBlocked.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'wait',
        steps: ['review'],
        reason: 'agent codex is disabled',
        needsUser: true,
      },
    })
    expect(textOf(waitBlocked)).toBe(
      'Report accepted. Next step review has not started yet and is waiting: agent codex is disabled. User intervention is required before it can start. Your step is done.',
    )

    const waitMultiBlocked = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: {
        kind: 'wait',
        steps: ['front', 'back'],
        reason: 'front: agent codex is disabled; back: target host "studio" is offline',
        needsUser: true,
      },
      facts: null,
    })
    expect(textOf(waitMultiBlocked)).toBe(
      'Report accepted. Next steps front, back have not started yet and are waiting: front: agent codex is disabled; back: target host "studio" is offline. User intervention is required before they can start. Your step is done.',
    )

    const waitNoUserAction = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: {
        kind: 'wait',
        steps: ['join'],
        reason: 'another step is still picking who runs it',
        needsUser: false,
      },
      facts: null,
    })
    expect(textOf(waitNoUserAction)).toBe(
      'Report accepted. Next step join has not started yet and is waiting: another step is still picking who runs it. No user action is needed. Your step is done.',
    )

    const waitNeedsUserWithoutReason = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'wait', steps: ['deploy'], needsUser: true },
      facts: null,
    })
    expect(textOf(waitNeedsUserWithoutReason)).toBe(
      'Report accepted. Next step deploy has not started yet and is waiting for user intervention before starting. Your step is done.',
    )

    const personStep = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'person', steps: ['approve'] },
      facts: null,
    })
    expect(textOf(personStep)).toBe(
      'Report accepted. Next step approve is waiting for user input before the task can continue. Your step is done.',
    )

    const reviewStep = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'review' },
      facts: null,
    })
    expect(textOf(reviewStep)).toBe(
      'Report accepted. The user reviews what you handed in; your step is done for now.',
    )

    const pickStep = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'pick', steps: ['front', 'back'] },
      facts: { steps: [], agents: [], history: [], notes: [] } as unknown as ReportResult['facts'],
    })
    expect(textOf(pickStep)).toContain(
      `Report accepted. Now pick who does front, back with ${PICK_TOOL}, from these facts:`,
    )

    const endDone = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'end', end: 'done' },
      facts: null,
    })
    expect(textOf(endDone)).toBe('Report accepted. The task ends as done; you are done.')

    const endDropped = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'end', end: 'dropped' },
      facts: null,
    })
    expect(textOf(endDropped)).toBe('Report accepted. The task ends as dropped; you are done.')

    const stuck = await callWith({
      accepted: true,
      checks: [{ check: 'step_open', ok: true, detail: null }],
      next: { kind: 'stuck' },
      facts: null,
    })
    expect(textOf(stuck)).toBe(
      'Report accepted, but this arrow back was taken as often as it may be; the task waits for the user. You are done for now.',
    )

    // Every accepted outcome produces a unique, unambiguous text response.
    const distinctTexts = [
      textOf(startSingle),
      textOf(waitJoin),
      textOf(waitBlocked),
      textOf(waitNoUserAction),
      textOf(personStep),
      textOf(reviewStep),
      textOf(pickStep),
      textOf(endDone),
      textOf(endDropped),
      textOf(stuck),
    ]
    expect(new Set(distinctTexts).size).toBe(distinctTexts.length)
  })

  it('gives clear actionable text on rejected report_step outcomes (retry, stop, pick, stuck)', async () => {
    const callRejected = async (next: CheckNext, detail: string) => {
      const tools = makeTools({
        report: async () => ({
          accepted: false,
          checks: [{ check: 'outcome', ok: false, detail }],
          next,
          facts: null,
        }),
      })
      return tools.call(STEP_CALLER, REPORT_TOOL, { outcome: 'Wrong', note: 'n' })
    }

    const retry = await callRejected({ kind: 'retry' }, 'Report one of: "Done".')
    expect(retry.isError).toBe(true)
    expect(textOf(retry)).toContain('Kettu refused the report:\n- Report one of: "Done".')
    expect(textOf(retry)).toContain(`call ${REPORT_TOOL} again`)

    const stop = await callRejected({ kind: 'stop' }, 'This step is not open for a report.')
    expect(stop.isError).toBe(true)
    expect(textOf(stop)).toContain('stop now and do not call report_step again')

    const pick = await callRejected({ kind: 'pick', steps: ['build'] }, 'Already accepted.')
    expect(pick.isError).toBe(true)
    expect(textOf(pick)).toContain(`Call ${PICK_TOOL} for: build.`)

    const stuck = await callRejected({ kind: 'stuck' }, 'Refused too often.')
    expect(stuck.isError).toBe(true)
    expect(textOf(stuck)).toContain('waiting for the user; stop now')
  })

  it('passes on what the step asks the user, and takes it only alone (#9780)', async () => {
    const reports: unknown[] = []
    const tools = makeTools({
      report: async (_session, input) => {
        reports.push(input)
        return { accepted: true, checks: [], next: { kind: 'user' }, facts: null }
      },
    })
    const asked = await tools.call(STEP_CALLER, REPORT_TOOL, { waiting_for_user: ' Publish? ' })
    expect(asked.isError).toBeUndefined()
    expect(textOf(asked)).toContain('End your turn now')
    const both = { waiting_for_user: 'Publish?', outcome: 'Done' }
    expect((await tools.call(STEP_CALLER, REPORT_TOOL, both)).isError).toBe(true)
    expect(reports).toEqual([expect.objectContaining({ question: 'Publish?', outcome: null })])
  })

  it('distinguishes start, wait, person, review, end, and partial pick in pick_step_agents', async () => {
    const callPick = async (answer: PickResult) => {
      const tools = makeTools({ pick: async () => answer })
      return tools.call(STEP_CALLER, PICK_TOOL, {
        picks: [{ step: 'build', agent: 'codex', reason: 'best fit' }],
      })
    }

    const started = await callPick({
      accepted: true,
      checks: [{ step: 'build', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: { kind: 'start', steps: ['build'] },
    })
    expect(textOf(started)).toBe('Picked. Kettu started the next step: build. You are done.')

    const waitJoin = await callPick({
      accepted: true,
      checks: [{ step: 'join', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: { kind: 'wait', steps: ['join'] },
    })
    expect(textOf(waitJoin)).toBe(
      'Picked. Next step join has not started yet and is waiting for other parallel branches to finish before starting (no user action needed). Your step is done.',
    )

    const waitBlocked = await callPick({
      accepted: true,
      checks: [{ step: 'build', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: {
        kind: 'wait',
        steps: ['build'],
        reason: 'task reached its round limit (2) and is paused for the user to extend or stop it',
        needsUser: true,
      },
    })
    expect(textOf(waitBlocked)).toContain('has not started yet and is waiting')
    expect(textOf(waitBlocked)).toContain('round limit (2)')
    expect(textOf(waitBlocked)).toContain('User intervention is required')

    const person = await callPick({
      accepted: true,
      checks: [{ step: 'build', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: { kind: 'person', steps: ['approve'] },
    })
    expect(textOf(person)).toBe(
      'Picked. Next step approve is waiting for user input before the task can continue. Your step is done.',
    )

    const review = await callPick({
      accepted: true,
      checks: [{ step: 'build', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: { kind: 'review' },
    })
    expect(textOf(review)).toBe(
      'Picked. The user reviews what you handed in; your step is done for now.',
    )

    const partial = await callPick({
      accepted: true,
      checks: [{ step: 'front', lines: [{ check: 'step', ok: true, detail: null }] }],
      next: { kind: 'pick', steps: ['back'] },
    })
    expect(textOf(partial)).toBe('Picked. Still to pick: back.')

    const refused = await callPick({
      accepted: false,
      checks: [
        { step: 'build', lines: [{ check: 'agent', ok: false, detail: 'Agent disabled.' }] },
      ],
      next: { kind: 'retry' },
    })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('Some picks do not hold')

    const stuck = await callPick({
      accepted: false,
      checks: [
        { step: 'build', lines: [{ check: 'agent', ok: false, detail: 'Agent disabled.' }] },
      ],
      next: { kind: 'stuck' },
    })
    expect(stuck.isError).toBe(true)
    expect(textOf(stuck)).toContain('refused the picks too often')
  })

  it('#8087: formats mixed parallel outcomes without claiming waiting or person branches started', async () => {
    const callReport = async (next: CheckNext) => {
      const tools = makeTools({
        report: async () => ({
          accepted: true,
          checks: [{ check: 'step_open', ok: true, detail: null }],
          next,
          facts: null,
        }),
      })
      return tools.call(STEP_CALLER, REPORT_TOOL, { outcome: 'Done', note: 'finished' })
    }
    const callPick = async (next: CheckNext) => {
      const tools = makeTools({
        pick: async () => ({
          accepted: true,
          checks: [{ step: 'front', lines: [{ check: 'step', ok: true, detail: null }] }],
          next,
        }),
      })
      return tools.call(STEP_CALLER, PICK_TOOL, {
        picks: [{ step: 'front', agent: 'claude-code', reason: 'best fit' }],
      })
    }

    const startAndBlocked = await callReport({
      kind: 'mixed',
      started: ['front'],
      waiting: {
        steps: ['back'],
        reason: 'agent codex is disabled',
        needsUser: true,
      },
    })
    expect(startAndBlocked.isError).toBeUndefined()
    expect(startAndBlocked.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        waiting: {
          steps: ['back'],
          reason: 'agent codex is disabled',
          needsUser: true,
        },
      },
    })
    expect(textOf(startAndBlocked)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step back has not started yet and is waiting: agent codex is disabled. ' +
        'User intervention is required before it can start. Your step is done.',
    )

    const startAndJoin = await callReport({
      kind: 'mixed',
      started: ['front'],
      waiting: { steps: ['join'] },
    })
    expect(textOf(startAndJoin)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step join has not started yet and is waiting for other parallel branches to finish before starting (no user action needed). ' +
        'Your step is done.',
    )

    const startAndPerson = await callReport({
      kind: 'mixed',
      started: ['front'],
      person: ['approve'],
    })
    expect(textOf(startAndPerson)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step approve is waiting for user input before the task can continue. ' +
        'Your step is done.',
    )

    const waitAndPerson = await callReport({
      kind: 'mixed',
      waiting: {
        steps: ['back'],
        reason: 'target host "mini" is offline',
        needsUser: true,
      },
      person: ['approve'],
    })
    expect(textOf(waitAndPerson)).not.toContain('Kettu started')
    expect(textOf(waitAndPerson)).toBe(
      'Report accepted. Next step back has not started yet and is waiting: target host "mini" is offline. ' +
        'User intervention is required before it can start. ' +
        'Next step approve is waiting for user input before the task can continue. ' +
        'Your step is done.',
    )

    const allThree = await callReport({
      kind: 'mixed',
      started: ['front', 'docs'],
      waiting: {
        steps: ['back'],
        reason: 'agent codex is disabled',
        needsUser: true,
      },
      person: ['approve', 'signoff'],
    })
    expect(textOf(allThree)).toBe(
      'Report accepted. Kettu started the next steps: front, docs. ' +
        'Next step back has not started yet and is waiting: agent codex is disabled. ' +
        'User intervention is required before it can start. ' +
        'Next steps approve, signoff are waiting for user input before the task can continue. ' +
        'Your step is done.',
    )

    const pickedMixed = await callPick({
      kind: 'mixed',
      started: ['front'],
      person: ['approve'],
    })
    expect(pickedMixed.isError).toBeUndefined()
    expect(textOf(pickedMixed)).toBe(
      'Picked. Kettu started the next step: front. ' +
        'Next step approve is waiting for user input before the task can continue. ' +
        'Your step is done.',
    )

    const emptyMixed = await callReport({ kind: 'mixed' })
    expect(textOf(emptyMixed)).toBe('Report accepted. Your step is done.')

    const pureMultiPerson = await callReport({ kind: 'person', steps: ['approve', 'signoff'] })
    expect(textOf(pureMultiPerson)).toBe(
      'Report accepted. Next steps approve, signoff are waiting for user input before the task can continue. Your step is done.',
    )
  })
})

describe('create_workflow keep in Full access', () => {
  const YAML = `format: 1
name: Flow
steps:
  - id: work
    name: Work
    prompt: Do the work.
    outcomes:
      - name: Done
        end: done
`
  const CALLER = { sessionId: 's1', project: '/repo' }

  function keepTools(tier: AccessTier) {
    const saved: string[] = []
    const cards: string[] = []
    const unused = async () => {
      throw new Error('unused')
    }
    const tools = makeTools({
      suggestions: {
        suggest: unused,
        draft: unused,
        revoke: unused,
        revokeSession: async () => [],
        keep: async (sessionId) => {
          cards.push(sessionId)
          return {
            id: 'card-1',
            workflow: { name: 'Flow' },
          } as unknown as Awaited<ReturnType<WorkflowToolsDeps['suggestions']['keep']>>
        },
      },
      approvesWorkflows: () => gatePasses(tier, 'workflow.approve'),
      saveApproved: async (sessionId) => {
        saved.push(sessionId)
        return { id: 'flow', name: 'Flow', version: null, hash: 'a'.repeat(64), saved: true }
      },
    })
    return { tools, saved, cards }
  }

  it.each(['full', 'auto'] as const)(
    'saves the workflow to the library, approved, without a card in %s',
    async (tier) => {
      const { tools, saved, cards } = keepTools(tier)
      const res = await tools.call(CALLER, 'create_workflow', { yaml: YAML, keep: true })
      expect(res.isError).toBeUndefined()
      expect(res.structuredContent).toMatchObject({ saved: true, workflow_id: 'flow' })
      expect(saved).toEqual(['s1'])
      expect(cards).toEqual([])
    },
  )

  it('still puts up the card for the user in Ask', async () => {
    const { tools, saved, cards } = keepTools('ask')
    const res = await tools.call(CALLER, 'create_workflow', { yaml: YAML, keep: true })
    expect(res.isError).toBeUndefined()
    expect(res.structuredContent).toMatchObject({ suggestion: { id: 'card-1', keep: true } })
    expect(saved).toEqual([])
    expect(cards).toEqual(['s1'])
  })
})
