import { describe, expect, it } from 'vitest'
import type { PlanItem } from '@shared/thread'
import { PLAN_TOOL, PlanTools } from './plan-tool'

const CALLER = { sessionId: 'session-1', project: '/project', subagent: false }

describe('PlanTools duplicate-plan detection (#11245)', () => {
  it('returns a concise confirmation without prompting another set_plan call when the plan is unchanged', () => {
    const saved: PlanItem[][] = []
    const tools = new PlanTools({
      set: (_sessionId, items) => {
        saved.push(items)
        return true
      },
    })

    const input = {
      steps: [
        { content: 'Inspect logs', status: 'in_progress' },
        { content: 'Fix root cause', status: 'pending' },
      ],
    }

    const first = tools.call(CALLER, PLAN_TOOL, input)
    expect(first.isError).toBeUndefined()
    expect((first.content[0] as { text: string }).text).toContain('Plan saved:')
    expect((first.content[0] as { text: string }).text).toContain(`call ${PLAN_TOOL}`)
    expect(first.structuredContent).toEqual({ done: 0, total: 2, next: 'Inspect logs' })

    // Repeating the exact same plan (or whitespace-equivalent content) returns a concise no-nudge reply.
    const duplicate = tools.call(CALLER, PLAN_TOOL, {
      steps: [
        { content: '  Inspect   logs ', status: 'in_progress' },
        { content: 'Fix root cause', status: 'pending' },
      ],
    })
    expect(duplicate.isError).toBeUndefined()
    const dupText = (duplicate.content[0] as { text: string }).text
    expect(dupText).toBe(
      'Plan unchanged: 0 of 2 steps done. Next: Inspect logs. Proceed with the task.',
    )
    expect(dupText).not.toContain(PLAN_TOOL)
    expect(duplicate.structuredContent).toEqual({ done: 0, total: 2, next: 'Inspect logs' })

    // Changing any step status returns the standard saved response again.
    const updated = tools.call(CALLER, PLAN_TOOL, {
      steps: [
        { content: 'Inspect logs', status: 'completed' },
        { content: 'Fix root cause', status: 'in_progress' },
      ],
    })
    expect((updated.content[0] as { text: string }).text).toContain(
      'Plan saved: 1 of 2 steps done.',
    )
    expect(updated.structuredContent).toEqual({ done: 1, total: 2, next: 'Fix root cause' })

    // Completing all steps and repeating identically returns the concise completed confirmation.
    const allDone = {
      steps: [
        { content: 'Inspect logs', status: 'completed' },
        { content: 'Fix root cause', status: 'completed' },
      ],
    }
    const doneFirst = tools.call(CALLER, PLAN_TOOL, allDone)
    expect((doneFirst.content[0] as { text: string }).text).toBe(
      'Plan saved: all 2 steps are done.',
    )
    const doneDup = tools.call(CALLER, PLAN_TOOL, allDone)
    expect((doneDup.content[0] as { text: string }).text).toBe(
      'Plan unchanged: all 2 steps are done.',
    )
    expect(doneDup.structuredContent).toEqual({ done: 2, total: 2, next: null })
  })

  it('clears cached plan state on forget() and when a session is no longer open', () => {
    let open = true
    const tools = new PlanTools({ set: () => open })
    const input = { steps: [{ content: 'Run check', status: 'in_progress' }] }

    expect((tools.call(CALLER, PLAN_TOOL, input).content[0] as { text: string }).text).toContain(
      'Plan saved:',
    )
    expect((tools.call(CALLER, PLAN_TOOL, input).content[0] as { text: string }).text).toContain(
      'Plan unchanged:',
    )

    // Forgetting resets cached plan state.
    tools.forget(CALLER.sessionId)
    expect((tools.call(CALLER, PLAN_TOOL, input).content[0] as { text: string }).text).toContain(
      'Plan saved:',
    )

    // Closed session reports not_found and clears cached state.
    open = false
    const closed = tools.call(CALLER, PLAN_TOOL, input)
    expect(closed.isError).toBe(true)
    expect(closed.structuredContent).toMatchObject({ code: 'not_found' })

    open = true
    expect((tools.call(CALLER, PLAN_TOOL, input).content[0] as { text: string }).text).toContain(
      'Plan saved:',
    )
  })
})
