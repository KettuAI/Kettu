// Opens the card of a started workflow in every state it can be in, in both languages.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskDeliveryEntry as Delivery } from '@shared/thread'
import type {
  TaskNeed,
  TaskStepSummary,
  TaskSummary,
  TaskView,
  WorkflowSuggestion,
} from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { TaskDeliveryEntry } from '@renderer/features/session/entries/task-delivery-entry'
import { StartedWorkflowCard } from '@renderer/features/session/entries/workflow-run-card'
import {
  WorkflowPlacesContext,
  type WorkflowPlace,
} from '@renderer/features/session/workflow-places'
import { applyLanguage } from '@renderer/lib/i18n'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore, type Replica } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const NAMES = ['Plan', 'Build', 'Test', 'Review', 'Deliver']
const TITLE = 'Fix the checkout total'

const step = (n: number, own: Partial<TaskStepSummary>): TaskStepSummary => ({
  id: `s${n}`,
  name: NAMES[n % NAMES.length]!,
  state: 'not_reached',
  rounds: 0,
  agentId: null,
  sessionId: null,
  startedAt: null,
  endedAt: null,
  ...own,
})
const done = (n: number): TaskStepSummary =>
  step(n, {
    state: 'done',
    did: 'Rounds once, at the end',
    agentId: 'claude-code',
    sessionId: 'pinned',
    startedAt: 1_000,
    endedAt: 121_000,
  })
const begun = (n: number, own: Partial<TaskStepSummary>): TaskStepSummary =>
  step(n, { agentId: 'codex', sessionId: 'pinned', startedAt: 121_000, ...own })
const after = (own: Partial<TaskStepSummary>): TaskStepSummary[] => [
  done(0),
  done(1),
  begun(2, own),
  step(3, {}),
]

interface Case {
  steps: TaskStepSummary[]
  needs?: TaskNeed[]
  ended?: Delivery['status']
  own?: Partial<TaskSummary>
  entry?: Partial<Delivery>
  place?: Partial<WorkflowPlace>
}

const CASES: Record<string, Case> = {
  running: { steps: after({ state: 'running' }) },
  'left out': { steps: [done(0), step(1, { skipped: true }), begun(2, { state: 'running' })] },
  'asks in words': { steps: after({ state: 'needs_you', question: 'Refunds too?' }) },
  'asks in its session': { steps: after({ state: 'needs_you' }) },
  'held by the user': { steps: after({ state: 'waiting', heldByUser: 'stopped' }) },
  stuck: {
    steps: after({ state: 'error' }),
    needs: [
      { kind: 'stuck', stepId: 's2', roundId: 'r1', reason: 'no_report', detail: null },
    ] as TaskNeed[],
  },
  long: {
    steps: [
      ...Array.from({ length: 6 }, (_, n) => done(n)),
      begun(6, { state: 'running' }),
      begun(7, { state: 'running' }),
      ...Array.from({ length: 4 }, (_, n) => step(n + 8, {})),
    ],
  },
  'done, with deliveries': {
    steps: [done(0), done(1)],
    ended: 'done',
    own: { result: 'The total rounds once, at the end.' },
    entry: {
      written: { agentId: 'claude-code' },
      deliverables: [
        { kind: 'pull_request', url: 'https://github.com/acme/shop/pull/12' },
        { kind: 'document', artifactId: 'art-1', version: 1, title: 'Plan' },
      ],
    },
  },
  'ended early': { steps: [done(0), step(1, {})], ended: 'done', own: { endedEarly: true } },
  'ended early, two steps halfway': {
    steps: [done(0), begun(1, { stoppedHalfway: true }), begun(2, { stoppedHalfway: true })],
    ended: 'done',
    own: { endedEarly: true },
  },
  stopped: { steps: after({ state: 'not_reached' }), ended: 'cancelled' },
  dropped: { steps: [done(0), step(1, {})], ended: 'dropped' },
  'done, with its result below': {
    steps: [done(0), done(1)],
    ended: 'done',
    place: { below: true },
  },
}

const card = {
  id: 'wfs-abcdefghijkl',
  sessionId: 'pinned',
  title: TITLE,
  answer: { kind: 'started', taskId: 'task-1' },
  source: { kind: 'draft' },
  workflow: { format: 2, name: 'Fix it', locales: {}, steps: [], sendBackLimit: 3 },
} as unknown as WorkflowSuggestion

function seed({ steps, needs = [], ended, own, entry }: Case): void {
  const status = ended ?? 'running'
  const task = {
    id: 'task-1',
    projectPath: '/Users/me/code/app',
    title: TITLE,
    workflowId: 'draft:1',
    workflowName: 'Fix it',
    status,
    end: null,
    steps,
    worktreePath: null,
    createdAt: 1_000,
    endedAt: ended ? 300_000 : null,
    updatedAt: 1,
    ...own,
  } as unknown as TaskSummary
  const end = {
    kind: 'task_delivery',
    id: 'end',
    taskId: 'task-1',
    title: TITLE,
    status,
    steps: 2,
    durationMs: 299_000,
    deliverables: [],
    written: null,
    after: null,
    ...entry,
  }
  const view = { ...task, workflow: card.workflow, rounds: [], notes: [], waiting: [], needs }
  useTasksStore.setState({
    summaries: { 'task-1': task },
    views: { 'task-1': view as unknown as TaskView },
  })
  const state = { session: {}, order: ['end'], byId: { end } }
  useThreadsStore.setState({
    replicas: ended ? { pinned: { state } as unknown as Replica } : {},
  })
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  localStorage.clear()
  seedStores()
  guard = mountGuard()
  await settle()
})

afterEach(() => {
  cleanup()
  guard.restore()
  applyLanguage('en')
  useTasksStore.setState({ summaries: {}, views: {} })
  useThreadsStore.setState({ replicas: {} })
})

describe.each(['en', 'zh-CN'] as const)('the card of a started workflow in %s', (language) => {
  it.each(Object.entries(CASES))('opens %s', async (name, one) => {
    applyLanguage(language)
    seed(one)
    const place = { end: one.ended ? 'end' : null, below: false, past: false, ...one.place }
    const { container } = render(
      <TooltipProvider>
        <WorkflowPlacesContext value={{ 'task-1': place }}>
          <StartedWorkflowCard card={card} taskId="task-1" agent="Claude Code" />
          {place.below && <TaskDeliveryEntry sessionId="pinned" entryId="end" />}
        </WorkflowPlacesContext>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash(`${name} in ${language}`)
    expect(screen.getAllByText(TITLE)).toHaveLength(place.below ? 2 : 1)
    // Folds, opens and presses what only unfolds.
    for (const button of container.querySelectorAll<HTMLElement>('button[aria-expanded]')) {
      await act(async () => fireEvent.click(button))
    }
    await settle()
    guard.expectNoCrash(`${name} in ${language}`)
  })
})

it('offers to answer the next question of a step whose last one was just answered', async () => {
  const ask = (question: string): Case => ({ steps: after({ state: 'needs_you', question }) })
  const press = (name: string) =>
    act(async () => fireEvent.click(screen.getByRole('button', { name })))
  seed(ask('Refunds too?'))
  render(
    <TooltipProvider>
      <StartedWorkflowCard card={card} taskId="task-1" agent="Claude Code" />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  // The folded title line has the button too.
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Answer' }).at(-1)!))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Yes' } })
  await press('Send')
  await settle()
  expect(screen.queryAllByRole('button', { name: 'Answer' })).toHaveLength(0)

  // It asked again before its work in between ever showed.
  await act(async () => seed(ask('Shipping too?')))
  await settle()
  expect(screen.getByText('Shipping too?')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Answer' }).length).toBeGreaterThan(0)
  guard.expectNoCrash('the next question')
})
