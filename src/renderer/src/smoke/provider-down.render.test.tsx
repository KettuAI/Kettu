// The notice that a local provider is not running holds the user from sending, so it must not come
// from a status that no longer holds.
import { act, cleanup, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import { PROVIDER_RECHECK_MS } from '@renderer/features/session/composer/provider-checks'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores } from './fixtures'

const CODEX = 'codex' as AgentId
const HOST = 'b'.repeat(32)

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const provider = (state: ModelProvider['status']['state']): ModelProvider =>
  ({
    id: 'proxy',
    name: 'Local proxy',
    icon: 'custom',
    kind: 'local',
    isLocal: true,
    endpoints: { responses: 'http://127.0.0.1:4000/v1' },
    models: [],
    status: { state, checkedAt: 1, latencyMs: null, error: null },
  }) as unknown as ModelProvider

/** The computer that has the provider: whether it runs now, and what was stored of it. */
let running = false
let stored: ModelProvider['status']['state'] = 'unreachable'
let checks: { host: string | null; answer: () => void }[] = []
let hold = false

function request(host: string | null, method: string): Promise<unknown> {
  if (method === 'providers.list') return Promise.resolve([provider(stored)])
  if (method === 'agentProviders.listAll') return Promise.resolve({})
  if (method !== 'providers.refreshModels') return new Promise(() => {})
  return new Promise((resolve) => {
    const answer = () => {
      const before = stored
      stored = running ? 'connected' : 'unreachable'
      resolve({
        updatedIds: stored === before ? [] : ['proxy'],
        failedIds: running ? [] : ['proxy'],
      })
    }
    checks.push({ host, answer })
    if (!hold) answer()
  })
}

const composer = (id: string, host: string | null) => (
  <Composer key={id} sessionId={id} agentName="Codex" trayAgentId={CODEX} trayHostId={host} />
)
const page = (ids: string[], host: string | null = null) => (
  <TooltipProvider>{ids.map((id) => composer(id, host))}</TooltipProvider>
)
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const notices = () =>
  [...document.querySelectorAll('[role="alert"]')].filter((el) =>
    el.textContent?.includes('Local proxy'),
  ).length

beforeEach(() => {
  vi.useFakeTimers()
  applyLanguage('en')
  running = false
  stored = 'unreachable'
  checks = []
  hold = false
  const noop = () => () => {}
  const served = (value: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, name) => (name === 'request' ? value : noop),
    })
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = served((method: string) => request(null, method))
  api.hosts = served((host: string, method: string) => request(host, method))
  seedStores()
  useAgentProvidersStore.setState({ byHost: {} })
  openOn(null)
})

/** Has the sessions run on that computer. */
function openOn(host: string | null): void {
  const session = (id: string) => ({
    state: {
      order: [],
      byId: {},
      session: {
        id,
        agentId: CODEX,
        projectPath: host ? `kettu-host:${host}:/srv/app` : '/Users/me/code/app',
        status: 'ready',
        origin: 'user',
        parentId: null,
        title: id,
        commands: [],
        config: [],
        queue: [],
        provider: { providerId: 'proxy', protocol: 'responses', model: 'm' },
      },
    },
  })
  useThreadsStore.setState({ replicas: { one: session('one'), two: session('two') } } as never)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('a local provider stored as not running (#10582)', () => {
  it.each([null, HOST])('is checked before the notice shows, on host %s', async (host) => {
    running = true
    hold = true
    openOn(host)
    render(page(['one'], host))
    await pass(100)
    expect(checks.map((check) => check.host)).toEqual([host])
    expect(notices()).toBe(0)
    await act(async () => checks[0]!.answer())
    await pass(PROVIDER_RECHECK_MS * 3)
    expect(notices()).toBe(0)
    expect(checks).toHaveLength(1)
  })

  it('shows the notice once a check failed, until the provider answers', async () => {
    render(page(['one']))
    await pass(100)
    expect(notices()).toBe(1)
    await pass(PROVIDER_RECHECK_MS)
    expect(notices()).toBe(1)
    running = true
    await pass(PROVIDER_RECHECK_MS)
    expect(notices()).toBe(0)
    const asked = checks.length
    await pass(PROVIDER_RECHECK_MS * 3)
    expect(checks).toHaveLength(asked)
  })

  it('checks once for all the sessions that show it, and not after they close', async () => {
    hold = true
    const shown = render(page(['one', 'two']))
    await pass(PROVIDER_RECHECK_MS * 2)
    expect(checks).toHaveLength(1)
    await act(async () => checks[0]!.answer())
    expect(notices()).toBe(2)
    await pass(PROVIDER_RECHECK_MS)
    expect(checks).toHaveLength(2)
    shown.unmount()
    await act(async () => checks[1]!.answer())
    await pass(PROVIDER_RECHECK_MS * 3)
    expect(checks).toHaveLength(2)
  })
})
