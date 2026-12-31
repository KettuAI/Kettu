import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { canShow } from '@renderer/app/history'
import { TaskDeliveryEntry } from '@renderer/features/session/entries/task-delivery-entry'
import TaskPage from '@renderer/features/tasks/task-page'
import { applyLanguage } from '@renderer/lib/i18n'
import { learnTaskHost } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { useSessionsStore } from '@renderer/stores/sessions'
import { tasksHostClosed, useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore, type Replica } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { mountGuard, seedStores, settle } from './fixtures'

interface Asked {
  hostId: string | null
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const { kettu } = window
let asked: Asked[] = []

/** Holds each read of a task list and of a task until the test answers it. */
function takeRequests(): void {
  const hold = (hostId: string | null, method: string, otherwise: () => unknown) =>
    method === 'tasks.list' || method === 'tasks.get'
      ? new Promise((resolve, reject) => asked.push({ hostId, method, resolve, reject }))
      : otherwise()
  const patch = <T extends object>(target: T, own: Record<string, unknown>): T =>
    new Proxy(target, {
      get: (from, key) => (key in own ? own[key as string] : Reflect.get(from, key)),
    })
  const request = (method: string, params: unknown) =>
    hold(null, method, () => kettu.agents.request(method as never, params as never))
  const remote = (hostId: string, method: string, params: unknown) =>
    hold(hostId, method, () => kettu.hosts.request(hostId, method as never, params as never))
  Object.defineProperty(window, 'kettu', {
    configurable: true,
    value: patch(kettu, {
      agents: patch(kettu.agents, { request }),
      hosts: patch(kettu.hosts, { request: remote }),
    }),
  })
}

const calls = (method: string) => asked.filter((call) => call.method === method)
const answer = (call: Asked | undefined, value: unknown) =>
  act(async () => {
    if (value instanceof Error) call!.reject(value)
    else call!.resolve(value)
    await new Promise((done) => setTimeout(done))
  })

const summary = (id: string, projectPath = '/work/site'): TaskSummary =>
  ({
    id,
    title: 'Ship the banner',
    status: 'done',
    end: 'done',
    at: null,
    needsYou: false,
    error: false,
    running: 0,
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    updatedAt: 1,
    createdAt: 1,
    projectPath,
    steps: [],
    agents: [],
  }) as unknown as TaskSummary

/** A conversation with the delivery of `task`, beside the page that is open. */
function Window({ sessionId }: { sessionId: string }) {
  const main = useViewStore((s) => s.main)
  return (
    <TooltipProvider>
      {main.kind === 'task' ? (
        <TaskPage taskId={main.taskId} flow={false} />
      ) : (
        <TaskDeliveryEntry sessionId={sessionId} entryId="delivery" />
      )}
    </TooltipProvider>
  )
}

function seedDelivery(sessionId: string, taskId: string): void {
  const entry = {
    kind: 'task_delivery',
    id: 'delivery',
    taskId,
    title: 'Ship the banner',
    status: 'done',
    steps: 1,
    durationMs: 1000,
    deliverables: [],
    written: null,
    after: null,
  }
  const replica = { state: { session: {}, order: ['delivery'], byId: { delivery: entry } } }
  useThreadsStore.setState({ replicas: { [sessionId]: replica as unknown as Replica } })
}

const openFromDelivery = () =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }))
  })
const backToConversation = (sessionId: string) =>
  act(async () => useViewStore.setState({ main: { kind: 'session', sessionId } as never }))

const GONE = 'This task is gone'
const FAILED = 'Couldn’t open this task'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  asked = []
  applyLanguage('en')
  seedStores()
  await settle()
  takeRequests()
  guard = mountGuard()
  useTasksStore.setState({
    summaries: {},
    views: {},
    hosts: {},
    loaded: false,
    error: null,
    remoteSettled: { studio: true },
    remoteErrors: {},
  })
  seedDelivery('pinned', 'task-1')
  await backToConversation('pinned')
})

afterEach(async () => {
  cleanup()
  // Reads of one task are shared while they run, so none is left for the next test.
  for (const call of asked) call.reject(new Error('The test ended'))
  await settle()
  guard.restore()
  vi.restoreAllMocks()
  learnTaskHost('task-1', null)
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

describe('opening a task when its list failed to load (#10763)', () => {
  it('says so, and Try again reads the list and goes on to the same task', async () => {
    render(<Window sessionId="pinned" />, guard.rootOptions)
    void useTasksStore.getState().load()
    await openFromDelivery()
    expect(screen.queryByText(GONE)).toBeNull()
    await answer(calls('tasks.list')[0], new Error('The list broke'))

    expect(screen.queryByText(GONE)).toBeNull()
    expect(screen.queryByText(FAILED)).not.toBeNull()
    expect(screen.queryByText('The list broke')).not.toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
    expect(calls('tasks.list')).toHaveLength(2)
    // Loading again, neither failed nor gone.
    expect(screen.queryByText(FAILED)).toBeNull()
    expect(screen.queryByText(GONE)).toBeNull()

    await answer(calls('tasks.list')[1], [summary('task-1')])
    expect(calls('tasks.get')).toHaveLength(1)
    expect(screen.queryAllByText('Ship the banner').length).toBeGreaterThan(0)
  })

  it('tries again when the delivery is opened once more', async () => {
    render(<Window sessionId="pinned" />, guard.rootOptions)
    void useTasksStore.getState().load()
    await openFromDelivery()
    await answer(calls('tasks.list')[0], new Error('The list broke'))
    await backToConversation('pinned')
    await openFromDelivery()
    expect(calls('tasks.list')).toHaveLength(2)
    expect(screen.queryByText(FAILED)).toBeNull()
    await answer(calls('tasks.list')[1], new Error('Still broken'))
    expect(screen.queryByText('Still broken')).not.toBeNull()
    // It asks once for each time it is opened, not over and over.
    await settle()
    expect(calls('tasks.list')).toHaveLength(2)
  })

  it('says it is gone only once the list was read without it', async () => {
    render(<Window sessionId="pinned" />, guard.rootOptions)
    void useTasksStore.getState().load()
    await openFromDelivery()
    await answer(calls('tasks.list')[0], [])
    expect(screen.queryByText(GONE)).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('works the same for a task on a paired computer', async () => {
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        away: { ...s.byId.pinned!, id: 'away', projectPath: onHost('studio', '/w') },
      },
    }))
    seedDelivery('away', 'task-1')
    useTasksStore.setState({ loaded: true, remoteSettled: {} })
    await backToConversation('away')
    render(<Window sessionId="away" />, guard.rootOptions)
    void useTasksStore.getState().load('studio')
    await openFromDelivery()
    expect(screen.queryByText(GONE)).toBeNull()
    await answer(calls('tasks.list')[0], new Error('Studio broke'))
    expect(screen.queryByText('Studio broke')).not.toBeNull()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
    expect(calls('tasks.list').map((call) => call.hostId)).toEqual(['studio', 'studio'])
    await answer(calls('tasks.list')[1], [summary('task-1', '/w')])
    expect(calls('tasks.get').map((call) => call.hostId)).toEqual(['studio'])
  })

  it('keeps the way back to the task while its list failed', async () => {
    const view = { kind: 'task', taskId: 'task-1' } as never
    useTasksStore.setState({ loaded: true, error: 'The list broke' })
    expect(canShow(view)).toBe(true)
    useTasksStore.setState({ error: null })
    expect(canShow(view)).toBe(false)
  })
})

describe('the state of the task lists', () => {
  it('is not failed by an older read that ends after a newer one worked', async () => {
    const older = useTasksStore.getState().load()
    const newer = useTasksStore.getState().load()
    await answer(calls('tasks.list')[1], [summary('task-1')])
    await answer(calls('tasks.list')[0], new Error('late'))
    await Promise.all([older, newer])
    expect(useTasksStore.getState().error).toBeNull()
  })

  it('forgets a failure with the connection, and counts an older Kettu as having no tasks', async () => {
    void useTasksStore.getState().load('studio')
    await answer(calls('tasks.list')[0], new Error('Studio broke'))
    expect(useTasksStore.getState().remoteErrors).toEqual({ studio: 'Studio broke' })
    tasksHostClosed('studio')
    expect(useTasksStore.getState().remoteErrors).toEqual({})

    void useTasksStore.getState().load('studio')
    await answer(
      calls('tasks.list')[1],
      Object.assign(new Error('unknown'), { code: 'unknown_method' }),
    )
    expect(useTasksStore.getState().remoteErrors).toEqual({})
    expect(useTasksStore.getState().remoteSettled).toEqual({ studio: true })
  })
})

describe('TaskDeliveryEntry cancelled deduplication', () => {
  it('hides cancelled delivery only when the session renders a started workflow card for the same task', () => {
    const cardId = 'wfs-abcdefghijkl'
    const makeDelivery = (
      status: 'done' | 'dropped' | 'cancelled',
      extra?: { deliverables?: unknown[]; written?: { agentId: string } | null },
    ) => ({
      kind: 'task_delivery',
      id: 'delivery',
      taskId: 'task-1',
      title: 'Ship the banner',
      status,
      steps: 2,
      durationMs: 14_000,
      deliverables: extra?.deliverables ?? [],
      written: extra?.written ?? null,
      after: null,
    })
    const startTool = {
      kind: 'tool',
      id: 'start-card',
      title: 'suggest_workflow',
      rawInput: '{}',
      status: 'completed',
      permission: null,
      structured: { suggestion: { id: cardId } },
      content: [],
    }
    const seed = (
      status: 'done' | 'dropped' | 'cancelled',
      withStartCard: boolean,
      extra?: { deliverables?: unknown[]; written?: { agentId: string } | null },
    ) => {
      useThreadsStore.setState({
        replicas: {
          pinned: {
            state: {
              session: {},
              order: withStartCard ? ['start-card', 'delivery'] : ['delivery'],
              byId: withStartCard
                ? { 'start-card': startTool, delivery: makeDelivery(status, extra) }
                : { delivery: makeDelivery(status, extra) },
            },
          } as unknown as Replica,
        },
      })
      useSuggestionsStore.setState({
        byId: withStartCard
          ? {
              [cardId]: {
                id: cardId,
                sessionId: 'pinned',
                answer: { kind: 'started', taskId: 'task-1' },
              } as never,
            }
          : {},
      })
    }

    // 1. Cancelled + matching start card in session -> hidden so StartedWorkflowLine is the sole stopped line.
    seed('cancelled', true)
    const { container, rerender } = render(
      <TooltipProvider>
        <TaskDeliveryEntry sessionId="pinned" entryId="delivery" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    expect(container.textContent).toBe('')

    // 2. Cancelled WITH start card + deliverables or written workflow -> kept visible.
    act(() =>
      seed('cancelled', true, {
        deliverables: [{ kind: 'file', title: 'Audit report', path: 'audit.md' }],
      }),
    )
    rerender(
      <TooltipProvider>
        <TaskDeliveryEntry sessionId="pinned" entryId="delivery" />
      </TooltipProvider>,
    )
    expect(container.textContent).toContain('Workflow stopped')
    expect(container.textContent).toContain('Audit report')

    act(() => seed('cancelled', true, { written: { agentId: 'claude-code' } }))
    rerender(
      <TooltipProvider>
        <TaskDeliveryEntry sessionId="pinned" entryId="delivery" />
      </TooltipProvider>,
    )
    expect(container.textContent).toContain('Workflow stopped')

    // 3. Cancelled WITHOUT start card -> still shown so the thread is never empty.
    act(() => seed('cancelled', false))
    rerender(
      <TooltipProvider>
        <TaskDeliveryEntry sessionId="pinned" entryId="delivery" />
      </TooltipProvider>,
    )
    expect(container.textContent).toContain('Workflow stopped')

    // 4. Done / dropped WITH start card -> still shown unchanged.
    for (const status of ['done', 'dropped'] as const) {
      act(() => seed(status, true))
      rerender(
        <TooltipProvider>
          <TaskDeliveryEntry sessionId="pinned" entryId="delivery" />
        </TooltipProvider>,
      )
      expect(screen.getByRole('button', { name: 'Open task' })).toBeTruthy()
    }
    useSuggestionsStore.setState({ byId: {} })
  })
})
