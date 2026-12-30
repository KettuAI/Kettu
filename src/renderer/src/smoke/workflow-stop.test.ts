import { describe, expect, it } from 'vitest'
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
