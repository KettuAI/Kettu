import { act, cleanup, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { newSession } from '@renderer/app/actions'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import Onboarding from '@renderer/features/onboarding/onboarding'
import { NewSessionView } from '@renderer/features/session/new-session'
import { focusedPane } from '@renderer/features/split/layout'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentsStore } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { choosePaneAgent, resetLayout, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

// The failures here are made up: no agent starts.
const FIRST = 'claude-code'
const SECOND = 'codex'
const REASON = 'spawn made-up-agent ENOENT'

// happy-dom rejects a promise nobody waits for when an animation is cancelled.
MotionGlobalConfig.skipAnimations = true

let started: string[] = []

function setAgents(states: Partial<Record<string, AgentStatus['state']>>): void {
  useAgentsStore.setState((s) => {
    const order = Object.keys(states) as AgentId[]
    const byId = Object.fromEntries(
      order.map((id) => {
        const state = states[id]!
        return [id, { ...s.byId[id]!, state, detail: state === 'failed' ? REASON : null }]
      }),
    )
    return { loaded: true, order, byId } as never
  })
}

function setGeneral(general: object): void {
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, general: { ...s.settings.general, ...general } },
  }))
}

const pane = () => focusedPane(useViewStore.getState().layout)
function picked(): AgentId | null {
  const { view } = pane()
  return view.kind === 'new' ? view.agentId : null
}

async function openNew(): Promise<void> {
  act(() => {
    resetLayout(null, null)
    newSession(null, true, null)
  })
  render(
    <TooltipProvider>
      <Pane />
    </TooltipProvider>,
  )
  await settle()
}

function Pane() {
  const id = useViewStore((s) => focusedPane(s.layout).id)
  return <NewSessionView paneId={id} project={null} noProject />
}

beforeEach(() => {
  applyLanguage('en')
  started = []
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (_target, key) =>
      key === 'request'
        ? (method: string, params: { agentId: string }) => {
            if (method === 'agents.retry') return Promise.resolve()
            if (method === 'agents.readFirstOptions') started.push(params.agentId)
            return new Promise(() => {})
          }
        : () => () => {},
  })
  seedStores()
  useSessionsStore.getState().setAll([])
  setGeneral({ defaultAgent: null, defaultAgentUnset: 'last', lastUsedAgent: FIRST })
})

afterEach(() => cleanup())

describe('the first run with an agent that failed to start (#10648)', () => {
  async function openStep(): Promise<void> {
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        onboarding: { ...s.settings.onboarding, done: false, step: 'agents' },
      },
    }))
    render(<Onboarding />)
    await settle()
  }
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent

  it('names the only agent, gives the reason and tries again', async () => {
    setAgents({ [FIRST]: 'failed' })
    await openStep()
    expect(heading()).toBe(`${FIRST} couldn't start`)
    expect(screen.getByRole('alert').textContent).toContain(REASON)
    await act(async () => screen.getByRole('button', { name: 'Try again' }).click())
    expect(started).toEqual([FIRST])
  })

  it('calls them ready only once one has started', async () => {
    setAgents({ [FIRST]: 'failed', [SECOND]: 'starting' })
    await openStep()
    expect(heading()).toBe('Found your agents')
    act(() => setAgents({ [FIRST]: 'failed', [SECOND]: 'ready' }))
    expect(heading()).toBe('Your agents are ready')
    act(() => setAgents({ [FIRST]: 'failed', [SECOND]: 'failed' }))
    expect(heading()).toBe("Your agents couldn't start")
  })
})

describe('New session with an agent that failed to start (#10648)', () => {
  const line = () => screen.queryByTestId('failed-agents')?.textContent ?? null

  it('leaves the picker empty and says why, until it can start', async () => {
    setAgents({ [FIRST]: 'available' })
    await openNew()
    expect(picked()).toBe(FIRST)
    act(() => setAgents({ [FIRST]: 'failed' }))
    expect(picked()).toBeNull()
    expect(line()).toContain(REASON)
    started = []
    await act(async () => screen.getByRole('button', { name: 'Retry' }).click())
    expect(started).toEqual([FIRST])
    act(() => setAgents({ [FIRST]: 'available' }))
    expect(picked()).toBe(FIRST)
    expect(line()).toBeNull()
  })

  it('takes another agent that did not fail', async () => {
    setAgents({ [FIRST]: 'failed', [SECOND]: 'available' })
    await openNew()
    expect(picked()).toBe(SECOND)
    expect(line()).toBeNull()
  })

  it('keeps an agent the user picked and shows its state', async () => {
    setAgents({ [FIRST]: 'available', [SECOND]: 'available' })
    await openNew()
    act(() => choosePaneAgent(pane().id, FIRST))
    act(() => setAgents({ [FIRST]: 'failed', [SECOND]: 'available' }))
    expect(picked()).toBe(FIRST)
    expect(line()).toContain(REASON)
  })

  it('keeps the default agent set in Settings, and one with sessions', async () => {
    setAgents({ [FIRST]: 'failed', [SECOND]: 'available' })
    setGeneral({ defaultAgent: FIRST })
    await openNew()
    expect(picked()).toBe(FIRST)
    cleanup()
    setGeneral({ defaultAgent: null })
    useSessionsStore.setState({
      byId: { used: { id: 'used', agentId: FIRST, projectPath: '/Users/me/app' } as never },
    })
    await openNew()
    expect(picked()).toBe(FIRST)
  })
})
