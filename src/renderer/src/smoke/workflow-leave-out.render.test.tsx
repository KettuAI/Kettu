// The views of a workflow with a step left out open: its chart before the start, its flowchart,
// timeline and inspector while it runs, its summary once it ended, and the outcome's menu.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { RoundView, TaskView, Workflow } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Flowchart } from '@renderer/features/tasks/flowchart'
import { TaskCard } from '@renderer/features/tasks/task-card'
import { TaskInspector } from '@renderer/features/tasks/task-inspector'
import { Timeline } from '@renderer/features/tasks/timeline'
import { WorkflowChart } from '@renderer/features/tasks/workflow-chart'
import { applyLanguage } from '@renderer/lib/i18n'
import { useTasksStore } from '@renderer/stores/tasks'
import { mountGuard, seedStores, settle } from './fixtures'

const NAMES = { plan: 'Plan', build: 'Build', test: 'Test', review: 'Review', ship: 'Ship' }

const workflow = {
  format: 2,
  name: 'Fix checkout',
  description: '',
  when: '',
  locales: {},
  sendBackLimit: 3,
  steps: Object.entries({
    plan: [{ name: 'Done', to: ['build'], end: null, limit: null }],
    build: [{ name: 'Done', to: ['test'], end: null, limit: null }],
    test: [{ name: 'Done', to: ['review'], end: null, limit: null }],
    review: [
      { name: 'Pass', to: ['ship'], end: null, limit: null },
      { name: 'Changes', to: ['build'], end: null, limit: null },
    ],
    ship: [{ name: 'Done', to: [], end: 'done', limit: null }],
  }).map(([id, outcomes]) => ({
    id,
    name: NAMES[id as keyof typeof NAMES],
    prompt: '',
    by: 'agent',
    handIn: 'note',
    youReview: false,
    reviewOf: [],
    outcomes,
    tools: { mcp: [], skills: [] },
    hint: '',
  })),
} as Workflow

function round(stepId: string, at: number, overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: `r-${stepId}`,
    stepId,
    n: 1,
    state: 'done',
    by: null,
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: null,
    branch: null,
    queuedAt: at,
    startedAt: at,
    endedAt: at + 1,
    outcome: 'Done',
    note: 'Reported.',
    document: null,
    sentBack: null,
    stuck: null,
    asking: false,
    merge: null,
    ...overrides,
  } as RoundView
}

function taskView(overrides: Partial<TaskView> = {}): TaskView {
  const states = {
    plan: 'done',
    build: 'done',
    test: 'not_reached',
    review: 'done',
    ship: 'running',
  }
  return {
    id: 't-left-out',
    projectPath: '/Users/me/code/app',
    title: 'Fix checkout',
    workflowId: 'draft:left-out',
    workflowName: 'Fix checkout',
    status: 'running',
    end: null,
    steps: Object.entries(states).map(([id, state]) => ({
      id,
      name: NAMES[id as keyof typeof NAMES],
      state,
      rounds: id === 'test' ? 0 : 1,
      agentId: null,
      sessionId: null,
      startedAt: id === 'test' ? null : 1,
      endedAt: state === 'done' ? 2 : null,
      ...(id === 'test' ? { skipped: true } : {}),
    })),
    at: 5,
    needsYou: false,
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['codex' as AgentId],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 9,
    text: 'Fix the total.',
    workflow,
    workflowHash: 'hash',
    pins: {},
    notes: [],
    rounds: [
      round('plan', 1),
      round('build', 3),
      round('review', 5, { outcome: 'Pass' }),
      round('ship', 7, { state: 'working', outcome: null, endedAt: null }),
    ],
    waiting: [],
    arrows: [],
    needs: [],
    from: null,
    ...overrides,
  } as unknown as TaskView
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  useTasksStore.setState({ summaries: {}, views: {}, hosts: {}, loaded: true })
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  useTasksStore.setState({ summaries: {}, views: {}, hosts: {}, loaded: false })
})

describe('a workflow with a step left out', () => {
  it('opens its charts, timeline, hover card and summary', async () => {
    const view = taskView()
    render(
      <TooltipProvider>
        <WorkflowChart
          workflow={workflow}
          hostId={null}
          skipped={new Set(['test', 'review'])}
          onToggleSkip={() => {}}
        />
        <Flowchart view={view} onSelectStep={() => {}} />
        <TaskCard task={view} view={view} />
        <Timeline view={view} />
        <Timeline view={taskView({ status: 'done', end: 'done', endedEarly: true })} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('the views of a workflow with a step left out')
  })

  it('opens the menu of a finished step and the dialog that changes its outcome', async () => {
    const view = taskView()
    useTasksStore.setState({ summaries: { [view.id]: view }, views: { [view.id]: view } })
    render(
      <TooltipProvider>
        <TaskInspector
          view={view}
          selectedStepId="review"
          tab="step"
          onTabChange={() => {}}
          onClose={() => {}}
          overlay={false}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Pass/ })))
    const other = await screen.findByRole('menuitemradio', { name: /Changes/ })
    await act(async () => fireEvent.click(other))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    guard.expectNoCrash('the outcome menu and its dialog')
  })
})
