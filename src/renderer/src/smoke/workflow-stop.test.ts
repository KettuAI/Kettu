import { afterEach, describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import type { RoundView, TaskView } from '@shared/workflow'
import {
  chooseNewSessionMode,
  chooseWorkflow,
  chooseWorkflowSelection,
  createInitialWorkflowChoiceState,
  taskStarted,
  useWorkflowChoice,
} from '../features/session/new-session/workflow-choice'
import { placeWorkflows } from '../features/session/workflow-places'
import { stepWord } from '../features/tasks/model'
import {
  resolveWorkflowStepTrayMode,
  showWorkflowStepHeaderStop,
} from '../features/tasks/workflow-stop-state'

describe('resolveWorkflowStepTrayMode', () => {
  it('shows the held tray row when the step is held and the session is idle', () => {
    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'stopped',
        sessionRun: { status: 'ready' },
      }),
    ).toBe('stopped')

    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'closed' },
      }),
    ).toBe('talking')

    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'running', waitingBackground: true },
      }),
    ).toBe('talking')
  })

  it('hides the held tray row while the step session is actively running a turn', () => {
    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'stopped',
        sessionRun: { status: 'running' },
      }),
    ).toBeNull()

    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'running', waitingBackground: false },
      }),
    ).toBeNull()

    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'awaiting_permission' },
      }),
    ).toBeNull()
  })

  it('keeps showing the workflow-stopped tray row even while the step session is running a turn', () => {
    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'cancelled',
        held: null,
        sessionRun: { status: 'running' },
      }),
    ).toBe('cancelled')

    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'cancelled',
        held: null,
        sessionRun: { status: 'awaiting_permission' },
      }),
    ).toBe('cancelled')
  })

  it('returns null when a running workflow step is not held', () => {
    expect(
      resolveWorkflowStepTrayMode({
        taskStatus: 'running',
        held: null,
        sessionRun: { status: 'ready' },
      }),
    ).toBeNull()
  })
})

describe('showWorkflowStepHeaderStop', () => {
  it('shows the top bar stop button whenever a running workflow step has no visible tray row', () => {
    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: null,
        sessionRun: { status: 'running' },
      }),
    ).toBe(true)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: null,
        sessionRun: { status: 'ready' },
      }),
    ).toBe(true)
  })

  it('shows the top bar stop button while a held step is running a follow-up turn', () => {
    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'stopped',
        sessionRun: { status: 'running' },
      }),
    ).toBe(true)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'running', waitingBackground: false },
      }),
    ).toBe(true)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'awaiting_permission' },
      }),
    ).toBe(true)
  })

  it('hides the top bar stop button while the held tray row is visible or workflow is not running', () => {
    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'stopped',
        sessionRun: { status: 'ready' },
      }),
    ).toBe(false)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'closed' },
      }),
    ).toBe(false)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'running',
        held: 'talking',
        sessionRun: { status: 'running', waitingBackground: true },
      }),
    ).toBe(false)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'cancelled',
        held: null,
        sessionRun: { status: 'running' },
      }),
    ).toBe(false)

    expect(
      showWorkflowStepHeaderStop({
        taskStatus: 'done',
        held: null,
        sessionRun: { status: 'ready' },
      }),
    ).toBe(false)
  })
})

describe('placeWorkflows', () => {
  const card = {
    kind: 'tool',
    id: 'card',
    title: 'suggest_workflow',
    rawInput: '{}',
    status: 'completed',
    permission: null,
    structured: { suggestion: { id: 'wfs-abcdefghijkl' } },
    content: [],
  } as unknown as ThreadEntry
  const user = (id: string, extra: object = {}) =>
    ({ kind: 'user', id, ...extra }) as unknown as ThreadEntry
  const end = { kind: 'task_delivery', id: 'end', taskId: 'task-1' } as unknown as ThreadEntry
  const place = (
    entries: ThreadEntry[],
    signature: string,
    started: string | null | undefined = 'task-1',
  ) =>
    placeWorkflows(
      entries.map((entry) => entry.id),
      signature,
      Object.fromEntries(entries.map((entry) => [entry.id, entry])),
      () => started,
    )

  it('shows the result in the card while the user has not written since', () => {
    expect(place([card, end], 'fq')).toEqual({
      places: { 'task-1': { end: 'end', below: false, past: false } },
      signature: 'fx',
    })
    // What another session or Kettu wrote is not the user going on.
    expect(place([card, user('u1', { from: { kind: 'agent' } }), end], 'fuq').signature).toBe('fux')
  })

  it('shows the result below once the conversation went on', () => {
    expect(place([card, user('u1'), end], 'fuq')).toEqual({
      places: { 'task-1': { end: 'end', below: true, past: false } },
      signature: 'fuo',
    })
    expect(place([card, end, user('u1')], 'fqu').places['task-1']).toEqual({
      end: 'end',
      below: false,
      past: true,
    })
  })

  it('shows the result alone without a card, and waits for one that is not read yet', () => {
    expect(place([end], 'q').signature).toBe('o')
    expect(place([card, end], 'fq', null).signature).toBe('fo')
    expect(place([card, end], 'fq', undefined).signature).toBe('fx')
  })
})

describe('workflow-choice mode lifecycle (#14446)', () => {
  afterEach(() => {
    useWorkflowChoice.setState({
      chosen: {},
      modes: {},
      selections: {},
      recentIds: [],
      draftOverrides: {},
      roleChecks: {},
      aiPlans: {},
    })
  })

  it('opens in normal chat mode even when legacy storage recorded workflow mode and workflow choice', () => {
    const legacyStorage: Record<string, unknown> = {
      'workflow-choice': { '/repo/app': 'wf-ship' },
      'workflow-mode': { '/repo/app': 'workflow' },
      'workflow-recent': ['wf-ship'],
    }
    const initial = createInitialWorkflowChoiceState(<T>(key: string, fallback: T): T =>
      key in legacyStorage ? (legacyStorage[key] as T) : fallback,
    )
    expect(initial.modes).toEqual({})
    expect(initial.chosen).toEqual({ '/repo/app': 'wf-ship' })
    expect(initial.selections).toEqual({
      '/repo/app': { kind: 'library', workflowId: 'wf-ship' },
    })
    expect(initial.recentIds).toEqual(['wf-ship'])
  })

  it('preserves unsent workflow mode in memory and resets only the started project back to chat after launch', () => {
    chooseWorkflow('/repo/alpha', 'wf-review')
    chooseWorkflowSelection('/repo/beta', { kind: 'library', workflowId: 'wf-ship' })
    // Unsent selections stay in workflow mode across page switches.
    expect(useWorkflowChoice.getState().modes['/repo/alpha']).toBe('workflow')
    expect(useWorkflowChoice.getState().modes['/repo/beta']).toBe('workflow')

    // Starting a workflow in /repo/alpha returns /repo/alpha to chat while keeping the chosen
    // workflow remembered and leaving /repo/beta's unsent workflow mode intact.
    taskStarted('/repo/alpha')
    expect(useWorkflowChoice.getState().modes['/repo/alpha']).toBe('chat')
    expect(useWorkflowChoice.getState().chosen['/repo/alpha']).toBe('wf-review')
    expect(useWorkflowChoice.getState().selections['/repo/alpha']).toEqual({
      kind: 'library',
      workflowId: 'wf-review',
    })
    expect(useWorkflowChoice.getState().modes['/repo/beta']).toBe('workflow')

    // Manually switching back to workflow mode still remembers wf-review.
    chooseNewSessionMode('/repo/alpha', 'workflow')
    expect(useWorkflowChoice.getState().modes['/repo/alpha']).toBe('workflow')
    expect(useWorkflowChoice.getState().selections['/repo/alpha']).toEqual({
      kind: 'library',
      workflowId: 'wf-review',
    })
  })
})

describe('stepWord for stopped workflow steps (#13818)', () => {
  it('returns stopped when a step summary is not_reached but its latest round was stopped', () => {
    const view = {
      rounds: [{ id: 'r1', stepId: 'deploy', state: 'stopped' } as RoundView],
    } as unknown as TaskView
    expect(stepWord({ id: 'deploy', state: 'not_reached' }, view)).toBe('stopped')
    expect(stepWord({ id: 'verify', state: 'not_reached' }, view)).toBeNull()
  })
})
