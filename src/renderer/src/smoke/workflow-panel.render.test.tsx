import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolEntry } from '@shared/thread'
import type { RoundView, TaskView, WorkflowStep } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { CommandLogsDialog } from '@renderer/features/board/command-logs-dialog'
import {
  collectSessionCommandRuns,
  type SessionCommandRun,
} from '@renderer/features/board/command-runs-model'
import { TaskInspector } from '@renderer/features/tasks/task-inspector'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore, type Replica } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const requests: {
  params: unknown
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}[] = []
const copies: { text: string; end: (copied: boolean) => void }[] = []

const { kettu } = window
/** Takes the requests that complete a step or read an entry whole; every other one stays unanswered, as in all of these. */
function takeCompletions() {
  const request = (method: string, params: unknown) =>
    method === 'tasks.completeStep' || method === 'sessions.entry'
      ? new Promise((resolve, reject) => requests.push({ params, resolve, reject }))
      : kettu.agents.request(method as never, params as never)
  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
}

/** A made-up clipboard, so the computer's own is left alone. */
function takeCopies() {
  vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(
    (text) =>
      new Promise((resolve, reject) =>
        copies.push({ text, end: (copied) => (copied ? resolve() : reject(new Error('denied'))) }),
      ),
  )
  Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true })
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  requests.length = 0
  copies.length = 0
  applyLanguage('en')
  seedStores()
  await settle()
  takeCompletions()
  takeCopies()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

describe('completing one of two parallel steps (#9813)', () => {
  const step = (id: string, name: string) =>
    ({
      id,
      name,
      mode: 'collab',
      prompt: name,
      by: 'agent',
      handIn: 'note',
      outcomes: [{ name: 'Done', to: [] }],
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: {},
    }) as unknown as WorkflowStep
  const round = (stepId: string) =>
    ({
      id: `round-${stepId}`,
      stepId,
      n: 1,
      state: 'working',
      by: null,
      pickedBy: 'auto',
      reason: null,
      sessionId: null,
      branch: null,
      queuedAt: 1,
      startedAt: 1,
      endedAt: null,
      outcome: null,
      note: null,
      document: null,
      sentBack: null,
      stuck: null,
      asking: false,
      merge: null,
    }) as unknown as RoundView
  const taskOf = (id: string) => {
    const steps = [step('front', 'Frontend'), step('back', 'Backend')]
    return {
      id,
      projectPath: '/Users/me/code/app',
      title: 'Task',
      workflowId: 'w',
      workflowName: 'W',
      status: 'running',
      end: null,
      steps: steps.map((item) => ({
        id: item.id,
        name: item.name,
        state: 'running',
        rounds: 1,
        agentId: null,
        sessionId: null,
        startedAt: 1,
        endedAt: null,
      })),
      at: 1,
      createdAt: 1,
      text: '',
      workflow: { format: 2, name: 'W', description: '', locales: {}, sendBackLimit: 3, steps },
      pins: {},
      notes: [],
      rounds: [round('front'), round('back')],
      waiting: [],
      arrows: [],
      needs: [],
      from: null,
    } as unknown as TaskView
  }
  const panel = (view: TaskView, stepId: string) => (
    <TooltipProvider>
      <TaskInspector
        view={view}
        selectedStepId={stepId}
        tab="step"
        onTabChange={() => {}}
        onClose={() => {}}
        overlay={false}
      />
    </TooltipProvider>
  )
  const field = () => screen.getByPlaceholderText<HTMLInputElement>(/handoff|note/i)
  const complete = () => screen.getByRole<HTMLButtonElement>('button', { name: /complete/i })

  it('sends no note typed for the other step, and keeps that one', async () => {
    const view = taskOf('parallel')
    const { rerender } = render(panel(view, 'front'), guard.rootOptions)
    fireEvent.change(field(), { target: { value: 'Frontend only' } })
    rerender(panel(view, 'back'))
    expect(field().value).toBe('')
    fireEvent.click(complete())
    expect(requests.map((r) => r.params)).toEqual([
      { taskId: 'parallel', stepId: 'back', roundId: 'round-back', outcome: 'Done' },
    ])
    rerender(panel(view, 'front'))
    expect(field().value).toBe('Frontend only')
    guard.expectNoCrash('TaskInspector')
  })

  it("keeps each step's busy state and error to itself, and drops a sent note", async () => {
    const view = taskOf('states')
    const { rerender } = render(panel(view, 'front'), guard.rootOptions)
    fireEvent.change(field(), { target: { value: 'Mine' } })
    fireEvent.click(complete())
    expect(complete().disabled).toBe(true)
    rerender(panel(view, 'back'))
    expect(complete().disabled).toBe(false)
    await act(async () => requests[0]!.reject(new Error('host went away')))
    expect(screen.queryByText(/host went away/)).toBeNull()
    rerender(panel(view, 'front'))
    expect(screen.queryByText(/host went away/)).not.toBeNull()
    expect(field().value).toBe('Mine')
    fireEvent.click(complete())
    await act(async () => requests[1]!.resolve(view))
    expect(field().value).toBe('')
  })
})

describe('copying from one of several command runs (#9824)', () => {
  const run = (id: string) =>
    ({
      id,
      title: `Build ${id}`,
      command: `build ${id}`,
      kind: 'shell',
      status: 'completed',
      exitCode: 0,
      startedAt: 1,
      endedAt: 2,
      durationMs: 1,
      stopCapability: 'none',
      outputReadable: false,
      entryOutput: `bundle-${id}.js`,
      summary: null,
      isSchedule: false,
      isBackground: false,
      seq: 1,
    }) as unknown as SessionCommandRun
  const runs = [run('A'), run('B')]
  const dialog = (openRunId: string) => (
    <TooltipProvider>
      <CommandLogsDialog
        sessionId="running"
        runs={runs}
        openRunId={openRunId}
        onOpenChange={() => {}}
        onSelectRun={() => {}}
      />
    </TooltipProvider>
  )
  const press = (name: RegExp) => fireEvent.click(screen.getAllByRole('button', { name })[0]!)
  const end = (index: number, copied: boolean) => act(async () => copies[index]!.end(copied))

  it.each([/^copy log$|^copy$/i, /copy command/i])(
    'says so for that run alone: %s',
    async (name) => {
      const { rerender } = render(dialog('A'), guard.rootOptions)
      await settle()
      press(name)
      await end(0, true)
      expect(screen.getAllByText('Copied')).toHaveLength(1)
      rerender(dialog('B'))
      expect(screen.queryByText('Copied')).toBeNull()
    },
  )

  it('changes nothing in another run when a copy ends late or fails', async () => {
    const { rerender } = render(dialog('A'), guard.rootOptions)
    await settle()
    press(/copy command/i)
    rerender(dialog('B'))
    await end(0, true)
    expect(screen.queryByText('Copied')).toBeNull()
    press(/copy command/i)
    await end(1, false)
    expect(screen.queryByText('Copied')).toBeNull()
    expect(copies.map((copy) => copy.text)).toEqual(['build A', 'build B'])
  })
})

describe('the output of a command that came as a digest (#10506)', () => {
  const SESSION = 'digested'
  const digested = {
    id: 'call-1',
    kind: 'tool',
    toolKind: 'execute',
    title: 'pnpm test',
    status: 'completed',
    rawInput: 'pnpm test',
    locations: [],
    permission: null,
    content: [{ type: 'digest', of: 'markdown', size: 4096, lines: 100 }],
  } as unknown as ToolEntry
  const whole = (markdown: string) => ({ ...digested, content: [{ type: 'markdown', markdown }] })

  function Panel() {
    const entry = useThreadsStore((s) => s.replicas[SESSION]?.state?.byId['call-1'])
    const runs = collectSessionCommandRuns({
      sessionId: SESSION,
      backgroundTasks: [],
      thread: { order: ['call-1'], byId: { 'call-1': entry! } },
      projectPath: '/repo',
      harness: 'claude-code',
    })
    return (
      <TooltipProvider>
        <CommandLogsDialog
          sessionId={SESSION}
          runs={runs}
          openRunId="call-1"
          onOpenChange={() => {}}
          onSelectRun={() => {}}
        />
      </TooltipProvider>
    )
  }

  beforeEach(() => {
    const replica = { state: { session: {}, order: ['call-1'], byId: { 'call-1': digested } } }
    useThreadsStore.setState({ replicas: { [SESSION]: replica as unknown as Replica } })
  })

  it('is read whole, says so meanwhile, and gives the reason when that fails', async () => {
    render(<Panel />, guard.rootOptions)
    await settle()
    expect(requests.map((request) => request.params)).toEqual([
      { sessionId: SESSION, entryId: 'call-1' },
    ])
    expect(screen.queryByText('Loading output...')).not.toBeNull()
    expect(screen.queryByText(/has not produced any captured output/)).toBeNull()

    await act(async () => requests[0]!.reject(new Error('computer is offline')))
    expect(screen.queryByText(/computer is offline/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(async () => requests[1]!.resolve(whole('149 tests passed')))
    expect(screen.queryAllByText('149 tests passed')).not.toHaveLength(0)
  })

  it('is said to be missing only once the whole of it is empty', async () => {
    render(<Panel />, guard.rootOptions)
    await settle()
    await act(async () => requests[0]!.resolve(whole('')))
    expect(screen.queryByText(/has not produced any captured output/)).not.toBeNull()
  })
})
