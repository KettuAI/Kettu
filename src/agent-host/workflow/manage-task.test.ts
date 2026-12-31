// manage_task: only the user's own turn changes a task, only in the conversation it started from,
// and each action goes to the engine as the task's page would send it.

import { describe, expect, it } from 'vitest'
import type { StepState, TaskView } from '@shared/workflow'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import type { ManageTaskDeps } from './manage-task'
import { MANAGE_TASK_TOOL, WorkflowTools, type WorkflowToolsDeps } from './tools'

const HERE: Caller = { sessionId: 'talk', project: '/repo' }
const ANSWERED = { answered: true }

function taskView(over: Partial<TaskView> = {}): TaskView {
  const step = (id: string, by: 'agent' | 'you', state: StepState) => ({ id, name: id, by, state })
  const steps = [
    step('build', 'agent', 'done'),
    step('check', 'agent', 'running'),
    step('accept', 'you', 'needs_you'),
    step('ship', 'agent', 'not_reached'),
  ]
  return {
    id: 't-1',
    title: 'Export',
    status: 'running',
    from: { sessionId: 'talk' },
    steps,
    workflow: { locales: {}, steps },
    rounds: ['build', 'check', 'accept'].map((stepId) => ({ stepId })),
    ...over,
  } as unknown as TaskView
}

function open(options: { view?: TaskView; userTurn?: boolean; refuse?: string } = {}) {
  const view = options.view ?? taskView()
  const calls: unknown[][] = []
  const does =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args])
      if (options.refuse) throw new HostError('conflict', options.refuse)
      return view
    }
  const engine = {
    get: (taskId: string) => {
      if (taskId !== view.id) throw new HostError('not_found', 'No such task')
      return view
    },
    skipStep: does('skipStep'),
    retriggerStep: does('retriggerStep'),
    note: does('note'),
    changeOutcome: does('changeOutcome'),
    finishEarly: does('finishEarly'),
    cancel: does('cancel'),
  }
  const manage: ManageTaskDeps = {
    startedByUser: () => options.userTurn !== false,
    engine: () => engine as unknown as ReturnType<ManageTaskDeps['engine']>,
  }
  const tools = new WorkflowTools({
    tasks: { list: () => [view], get: engine.get, manage },
    isStep: (sessionId: string) => sessionId === 'step',
  } as unknown as WorkflowToolsDeps)
  const manageTask = async (input: object, caller: Caller = HERE) => {
    const out = await tools.call(caller, MANAGE_TASK_TOOL, { task_id: 't-1', ...input })
    const text = out.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return { refused: out.isError === true, text, structured: out.structuredContent }
  }
  return { calls, manageTask }
}

describe('manage_task', () => {
  it.each([
    [{ action: 'skip_step', step_id: 'check' }, ['skipStep', 't-1', 'check', true, ANSWERED]],
    [{ action: 'restore_step', step_id: 'check' }, ['skipStep', 't-1', 'check', false]],
    [{ action: 'redo_step', step_id: 'build' }, ['retriggerStep', 't-1', { stepId: 'build' }]],
    [
      { action: 'redo_step', step_id: 'build', text: ' In blue ' },
      ['retriggerStep', 't-1', { stepId: 'build', text: 'In blue' }],
    ],
    [{ action: 'add_requirement', text: 'In blue' }, ['note', 't-1', 'In blue']],
    [
      { action: 'change_outcome', step_id: 'build', outcome: 'Done' },
      ['changeOutcome', 't-1', 'build', 'Done', null, ANSWERED],
    ],
    [
      { action: 'change_outcome', step_id: 'build', outcome: 'Done', text: 'Good' },
      ['changeOutcome', 't-1', 'build', 'Done', 'Good', ANSWERED],
    ],
    [{ action: 'finish_early' }, ['finishEarly', 't-1', ANSWERED]],
    [{ action: 'stop' }, ['cancel', 't-1']],
  ])('%j goes to the engine, and the state after it comes back', async (input, call) => {
    const h = open()
    const out = await h.manageTask(input)
    expect(out.refused).toBe(false)
    expect(h.calls).toEqual([call])
    expect(out.text).toContain('- check (check): at work')
    expect(out.structured).toMatchObject({ changed: true, task: { id: 't-1', status: 'running' } })
  })

  it('refuses every action in a turn the user did not set off', async () => {
    const h = open({ userTurn: false })
    for (const input of [
      { action: 'skip_step', step_id: 'check' },
      { action: 'restore_step', step_id: 'check' },
      { action: 'redo_step', step_id: 'build' },
      { action: 'add_requirement', text: 'In blue' },
      { action: 'change_outcome', step_id: 'build', outcome: 'Done' },
      { action: 'finish_early' },
      { action: 'stop' },
    ]) {
      const out = await h.manageTask(input)
      expect(out.refused, input.action).toBe(true)
      expect(out.text).toContain('the user must say it themselves')
    }
    expect(h.calls).toEqual([])
  })

  it('refuses a task of another conversation, also of the same project', async () => {
    for (const from of [{ sessionId: 'other' }, null]) {
      const h = open({ view: taskView({ from }) })
      expect((await h.manageTask({ action: 'stop' })).refused).toBe(true)
      expect(h.calls).toEqual([])
    }
    const h = open()
    const callers: Caller[] = [
      { ...HERE, sessionId: 'step' },
      { ...HERE, subagent: true },
      { ...HERE, external: { label: 'Client' } as unknown as NonNullable<Caller['external']> },
    ]
    for (const caller of callers) {
      expect((await h.manageTask({ action: 'stop' }, caller)).refused).toBe(true)
    }
    expect((await h.manageTask({ action: 'stop', task_id: 't-2' })).refused).toBe(true)
    expect(h.calls).toEqual([])
  })

  it('refuses what an action does not take, and what would do something else', async () => {
    const h = open()
    for (const input of [
      { action: 'delete' },
      { action: 'skip_step' },
      { action: 'skip_step', step_id: 'nowhere' },
      { action: 'skip_step', step_id: 'check', text: 'In blue' },
      { action: 'add_requirement', text: ' ' },
      { action: 'change_outcome', step_id: 'build' },
      // Not begun, so this would start it ahead of the others.
      { action: 'redo_step', step_id: 'ship' },
      // The text would be handed in as the user's answer.
      { action: 'redo_step', step_id: 'accept', text: 'Accept' },
    ]) {
      expect((await h.manageTask(input)).refused, JSON.stringify(input)).toBe(true)
    }
    expect(h.calls).toEqual([])
    const ended = open({ view: taskView({ status: 'done' }) })
    expect((await ended.manageTask({ action: 'add_requirement', text: 'Blue' })).refused).toBe(true)
    expect((await ended.manageTask({ action: 'stop' })).refused).toBe(true)
    expect(ended.calls).toEqual([])
  })

  it('says why the engine refused, and that nothing changed', async () => {
    const h = open({ refuse: '2 files are not committed' })
    const out = await h.manageTask({ action: 'skip_step', step_id: 'check' })
    expect(out.refused).toBe(true)
    expect(out.text).toContain('Nothing was changed. 2 files are not committed')
    expect(out.structured).toMatchObject({ changed: false, task: { status: 'running' } })
  })
})
