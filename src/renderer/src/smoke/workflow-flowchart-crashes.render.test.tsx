// Regression tests for workflow flowchart & task page crashes:
// - #13054: useModelText unstable origin snapshot causing React error #185 on provider/gateway models
// - #13543: TaskPage (flow: true) crashing on open with React error #185 when paused on input step
// - #13472: remote task.changed corrupting TaskStepSummary.id (sessionId: null) and factsOf null safety

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { AgentOptions, HostEvent } from '@shared/agent-host'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import type { RoundView, StepPick, TaskStepSummary, TaskView, WorkflowStep } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Flowchart } from '@renderer/features/tasks/flowchart'
import { useModelText } from '@renderer/features/tasks/model'
import { TaskInspector } from '@renderer/features/tasks/task-inspector'
import TaskPage from '@renderer/features/tasks/task-page'
import { forgetHostSessions, fromHostEvent, sessionHost } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useTasksStore } from '@renderer/stores/tasks'
import { mountGuard, seedStores, settle } from './fixtures'

const REMOTE_HOST = 'a'.repeat(32)

const DEMO_PROVIDER: ModelProvider = {
  id: 'demo',
  name: 'Demo',
  endpoints: {},
  models: [{ id: 'demo-model', name: 'Demo Model', enabled: true }],
} as unknown as ModelProvider

const PROVIDER_PICK: StepPick = {
  agentId: 'codex' as AgentId,
  model: encodeProviderModelChoice('demo', 'demo-model'),
  effort: null,
}

const GATEWAY_PICK: StepPick = {
  agentId: 'codex' as AgentId,
  model: 'openrouter/anthropic/claude-4',
  effort: 'high',
}

function makeStep(overrides: Partial<WorkflowStep> & { id: string; name: string }): WorkflowStep {
  return {
    mode: 'auto',
    prompt: overrides.name,
    by: 'agent',
    handIn: 'note',
    outcomes: [{ name: 'Done', to: [], end: null, limit: null }],
    youReview: false,
    hint: null,
    reviewOf: [],
    tools: {},
    ...overrides,
  } as unknown as WorkflowStep
}

function makeRound(overrides: Partial<RoundView> & { id: string; stepId: string }): RoundView {
  return {
    n: 1,
    state: 'done',
    by: null,
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: null,
    branch: null,
    queuedAt: 1,
    startedAt: 1,
    endedAt: 2,
    outcome: 'Done',
    note: null,
    document: null,
    sentBack: null,
    stuck: null,
    asking: false,
    merge: null,
    ...overrides,
  } as unknown as RoundView
}

function makeSummary(
  overrides: Partial<TaskStepSummary> & { id: string; name: string },
): TaskStepSummary {
  return {
    state: 'not_reached',
    rounds: 0,
    agentId: null,
    sessionId: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
  } as unknown as TaskStepSummary
}

function makeTaskView(overrides: Partial<TaskView> = {}): TaskView {
  const steps: WorkflowStep[] = [
    makeStep({
      id: 'audit',
      name: 'Audit disk',
      outcomes: [{ name: 'Done', to: ['confirm'], end: null, limit: null }],
    }),
    makeStep({
      id: 'confirm',
      name: 'Confirm cleanup',
      mode: 'input',
      by: 'you',
      input: { required: true, placeholder: 'Select items' },
      outcomes: [{ name: 'Proceed', to: ['clean'], end: null, limit: null }],
    }),
    makeStep({
      id: 'clean',
      name: 'Clean confirmed items',
      outcomes: [{ name: 'Done', to: ['verify'], end: null, limit: null }],
    }),
    makeStep({
      id: 'verify',
      name: 'Verify free space',
      outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
    }),
  ]
  return {
    id: 't-flow-1',
    projectPath: '/Users/me/code/app',
    title: 'Disk audit and cleanup',
    workflowId: 'draft:36lc2t27d4hl',
    workflowName: 'Disk cleanup',
    status: 'running',
    end: null,
    steps: [
      makeSummary({
        id: 'audit',
        name: 'Audit disk',
        state: 'done',
        rounds: 1,
        agentId: 'codex' as AgentId,
        sessionId: 'sess-audit',
        startedAt: 1,
        endedAt: 2,
      }),
      makeSummary({
        id: 'confirm',
        name: 'Confirm cleanup',
        state: 'needs_you',
        rounds: 1,
        startedAt: 3,
      }),
      makeSummary({ id: 'clean', name: 'Clean confirmed items', state: 'not_reached' }),
      makeSummary({ id: 'verify', name: 'Verify free space', state: 'not_reached' }),
    ],
    at: 2,
    needsYou: true,
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['codex' as AgentId],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 3,
    text: 'Check disk space and clean confirmed items.',
    workflow: {
      format: 2,
      name: 'Disk cleanup',
      description: '',
      locales: {},
      sendBackLimit: 3,
      steps,
    },
    workflowHash: 'hash',
    pins: {},
    notes: [],
    rounds: [
      makeRound({
        id: 'r-audit',
        stepId: 'audit',
        state: 'done',
        by: PROVIDER_PICK,
        sessionId: 'sess-audit',
      }),
      makeRound({
        id: 'r-confirm',
        stepId: 'confirm',
        state: 'person',
        by: null,
        outcome: null,
        endedAt: null,
      }),
    ],
    waiting: [],
    arrows: [
      { from: 'audit', outcome: 'Done', to: ['confirm'], back: false, taken: 1, limit: null },
    ],
    needs: [{ kind: 'person', stepId: 'confirm', roundId: 'r-confirm' }],
    from: null,
    ...overrides,
  } as unknown as TaskView
}

function ModelTextProbe({
  hostId,
  pick,
  onRender,
}: {
  hostId: string | null
  pick: StepPick | null
  onRender?: () => void
}) {
  onRender?.()
  const text = useModelText(hostId, pick)
  return (
    <div data-testid="model-probe">
      {text.model ?? 'none'}|{text.origin?.source ?? ''}|{text.origin?.upstream ?? ''}|
      {text.effort ?? ''}
    </div>
  )
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  useAgentOptionsStore.setState({ byId: {}, hosts: {}, loaded: true })
  useAgentProvidersStore.setState({
    byHost: {
      __local__: {
        providers: [DEMO_PROVIDER],
        configs: {},
        loaded: true,
        loading: false,
        error: null,
      },
    },
  })
  useTasksStore.setState({ summaries: {}, views: {}, hosts: {}, loaded: true })
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  vi.restoreAllMocks()
  forgetHostSessions(REMOTE_HOST)
  useAgentOptionsStore.setState({ byId: {}, hosts: {}, loaded: false })
  useAgentProvidersStore.setState({ byHost: {} })
  useTasksStore.setState({ summaries: {}, views: {}, hosts: {}, loaded: false })
})

describe('workflow flowchart model snapshot stability (#13054, #13543)', () => {
  it('keeps useModelText stable for custom provider models, gateway own models, inline picks, and null picks', async () => {
    const gatewayOptions: AgentOptions = {
      agentId: 'codex' as AgentId,
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'openrouter/anthropic/claude-4',
          choices: [
            {
              value: 'openrouter/anthropic/claude-4',
              name: 'Claude 4',
              description: 'via openrouter',
            },
            {
              value: 'openrouter/openai/gpt-5',
              name: 'GPT-5',
              description: 'via openrouter',
            },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          value: 'high',
          choices: [{ value: 'high', name: 'High' }],
        },
      ],
      levels: {},
      remembered: {},
    } as unknown as AgentOptions

    useAgentOptionsStore.setState({
      byId: { codex: gatewayOptions },
      loaded: true,
    })

    let providerRenders = 0
    const first = render(
      <ModelTextProbe
        hostId={null}
        pick={PROVIDER_PICK}
        onRender={() => {
          providerRenders += 1
        }}
      />,
      guard.rootOptions,
    )
    await settle()
    expect(providerRenders).toBeLessThan(5)
    expect(screen.getByTestId('model-probe').textContent).toBe('Demo Model|Demo||')
    first.unmount()

    let gatewayRenders = 0
    const second = render(
      <ModelTextProbe
        hostId={null}
        pick={GATEWAY_PICK}
        onRender={() => {
          gatewayRenders += 1
        }}
      />,
      guard.rootOptions,
    )
    await settle()
    expect(gatewayRenders).toBeLessThan(5)
    expect(screen.getByTestId('model-probe').textContent).toBe('Claude 4|Openrouter|anthropic|High')
    second.unmount()

    let inlineRenders = 0
    const third = render(
      <ModelTextProbe
        hostId={null}
        pick={{ ...PROVIDER_PICK }}
        onRender={() => {
          inlineRenders += 1
        }}
      />,
      guard.rootOptions,
    )
    await settle()
    expect(inlineRenders).toBeLessThan(5)
    third.unmount()

    const fourth = render(<ModelTextProbe hostId={null} pick={null} />, guard.rootOptions)
    await settle()
    expect(screen.getByTestId('model-probe').textContent).toBe('none|||')
    fourth.unmount()

    guard.expectNoCrash('useModelText')
  })

  it('mounts Flowchart and TaskInspector with a custom provider model without hitting React error #185', async () => {
    const view = makeTaskView()
    render(
      <TooltipProvider>
        <div style={{ width: 900, height: 600 }}>
          <Flowchart view={view} selectedStepId="audit" onSelectStep={() => {}} />
        </div>
        <TaskInspector
          view={view}
          selectedStepId="audit"
          tab="step"
          onTabChange={() => {}}
          onClose={() => {}}
          overlay={false}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Flowchart + TaskInspector with provider model')
  })

  it('opens TaskPage (flow: true) for a workflow paused at a mode: input step after a provider-model step (#13543)', async () => {
    const view = makeTaskView({ id: 't-612a984b9f80' })
    useTasksStore.getState().receive(view, null)
    render(
      <TooltipProvider>
        <TaskPage taskId="t-612a984b9f80" flow />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('TaskPage flow mode paused on input step')
    expect(screen.queryByPlaceholderText('Select items')).not.toBeNull()
  })
})

describe('workflow flowchart step transition null-safety and remote qualification (#13472)', () => {
  it('does not rewrite TaskStepSummary.id on remote task.changed when agentId is assigned before sessionId exists', async () => {
    const rawEvent: HostEvent = {
      type: 'task.changed',
      task: makeTaskView({
        id: 't-remote-1',
        projectPath: '/srv/work/app',
        steps: [
          makeSummary({
            id: 'audit',
            name: 'Audit disk',
            state: 'done',
            rounds: 1,
            agentId: 'codex' as AgentId,
            sessionId: 'sess-1',
            startedAt: 1,
            endedAt: 2,
          }),
          makeSummary({
            id: 'confirm',
            name: 'Confirm cleanup',
            state: 'done',
            rounds: 1,
            startedAt: 3,
            endedAt: 4,
          }),
          // Advancing to the next agent step: agentId is known, sessionId is still null while starting.
          makeSummary({
            id: 'clean',
            name: 'Clean confirmed items',
            state: 'running',
            rounds: 1,
            agentId: 'codex' as AgentId,
            sessionId: null,
            startedAt: 5,
            endedAt: null,
          }),
          makeSummary({ id: 'verify', name: 'Verify free space', state: 'not_reached' }),
        ],
        rounds: [
          makeRound({
            id: 'r-audit',
            stepId: 'audit',
            state: 'done',
            by: { agentId: 'codex' as AgentId, model: null, effort: null },
            sessionId: 'sess-1',
          }),
          makeRound({
            id: 'r-clean',
            stepId: 'clean',
            state: 'starting',
            by: { agentId: 'codex' as AgentId, model: null, effort: null },
            sessionId: null,
            outcome: null,
            endedAt: null,
          }),
        ],
        needs: [],
      }),
    }

    const qualified = fromHostEvent(REMOTE_HOST, rawEvent)
    expect(qualified.type).toBe('task.changed')
    if (qualified.type !== 'task.changed') return
    expect(qualified.task.projectPath).toBe(onHost(REMOTE_HOST, '/srv/work/app'))
    expect(qualified.task.steps.map((s) => s.id)).toEqual(['audit', 'confirm', 'clean', 'verify'])
    expect(sessionHost('clean')).toBeNull()

    render(
      <TooltipProvider>
        <div style={{ width: 900, height: 600 }}>
          <Flowchart view={qualified.task} selectedStepId="clean" onSelectStep={() => {}} />
        </div>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Flowchart on remote step transition')
  })

  it('renders Flowchart gracefully when view.steps transiently misses a workflow step summary', async () => {
    const initial = makeTaskView({
      id: 't-transient-1',
      rounds: [
        makeRound({
          id: 'r-audit',
          stepId: 'audit',
          state: 'done',
          by: { agentId: 'codex' as AgentId, model: null, effort: null },
        }),
      ],
      needs: [],
    })

    const { rerender } = render(
      <TooltipProvider>
        <div style={{ width: 900, height: 600 }}>
          <Flowchart view={initial} selectedStepId="audit" onSelectStep={() => {}} />
        </div>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Simulate a transient mismatch where view.steps omits the newly advancing step summary.
    const transitioning = makeTaskView({
      id: 't-transient-1',
      steps: initial.steps.filter((s) => s.id !== 'clean'),
      rounds: [
        ...initial.rounds,
        makeRound({
          id: 'r-clean',
          stepId: 'clean',
          state: 'working',
          by: { agentId: 'codex' as AgentId, model: null, effort: null },
          outcome: null,
          endedAt: null,
        }),
      ],
      needs: [],
    })

    rerender(
      <TooltipProvider>
        <div style={{ width: 900, height: 600 }}>
          <Flowchart view={transitioning} selectedStepId="clean" onSelectStep={() => {}} />
        </div>
      </TooltipProvider>,
    )
    await settle()
    guard.expectNoCrash('Flowchart with transiently missing step summary')
  })

  it('hides the retrigger composer on stopped TaskPage, shows Stopped chip on stopped round, and keeps composer for running tasks (#14446, #13818)', async () => {
    await applyLanguage('zh-CN')
    const stoppedView = makeTaskView({
      id: 't-stopped-page',
      status: 'cancelled',
      needsYou: false,
      running: false,
      needs: [],
      steps: [
        makeSummary({ id: 'audit', name: 'Audit disk', state: 'done', rounds: 1, startedAt: 1 }),
        makeSummary({
          id: 'confirm',
          name: 'Confirm cleanup',
          state: 'not_reached',
          rounds: 1,
          startedAt: 2,
          endedAt: 3,
        }),
        makeSummary({ id: 'clean', name: 'Clean confirmed items', state: 'not_reached' }),
        makeSummary({ id: 'verify', name: 'Verify', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({ id: 'r-audit', stepId: 'audit', state: 'done' }),
        makeRound({ id: 'r-confirm', stepId: 'confirm', state: 'stopped', outcome: null }),
      ],
    })
    useTasksStore.setState({
      summaries: { [stoppedView.id]: stoppedView },
      views: { [stoppedView.id]: stoppedView },
      hosts: { [stoppedView.id]: null },
      loaded: true,
    })

    const { container, rerender } = render(
      <TooltipProvider>
        <div style={{ width: 1200, height: 800 }}>
          <TaskPage taskId={stoppedView.id} flow />
        </div>
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Stopped TaskPage render')

    // Cancelled TaskPage does not mount the bottom retrigger composer.
    expect(container.querySelector('[data-kettu-region="composer"]')).toBeNull()
    expect(container.textContent).toContain('已停止')

    // Running TaskPage still keeps its bottom step composer.
    const runningView = makeTaskView({
      id: 't-running-page',
      status: 'running',
      needsYou: false,
      running: true,
      needs: [],
    })
    useTasksStore.setState({
      summaries: { [runningView.id]: runningView },
      views: { [runningView.id]: runningView },
      hosts: { [runningView.id]: null },
      loaded: true,
    })
    rerender(
      <TooltipProvider>
        <div style={{ width: 1200, height: 800 }}>
          <TaskPage taskId={runningView.id} flow />
        </div>
      </TooltipProvider>,
    )
    await settle()
    expect(container.querySelector('[data-kettu-region="composer"]')).not.toBeNull()
  })
})
