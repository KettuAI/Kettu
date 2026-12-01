import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { harnessOf, type AgentId } from '@shared/thread'

const hostAtMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import {
  agentName,
  forgetHostAgents,
  hostAgentChanged,
  hostAgentRemoved,
  isAgentRemoved,
  readHostAgents,
  useAgentsStore,
} from './agents'

function statusOf(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
  const harnessId = harnessOf(id)
  return {
    id,
    harnessId,
    name: id === harnessId ? 'Google Antigravity' : 'Account 1',
    harnessName: 'Google Antigravity',
    isDefault: id === harnessId,
    hidden: false,
    apiKey: null,
    state: 'available',
    detail: null,
    version: null,
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    installUrl: null,
    progress: [],
    launchCommand: 'agy acp',
    binaryOverride: null,
    binaryCommand: 'agy',
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: false, active: null },
    capabilities: {
      loadSession: true,
      listSessions: false,
      resumeSession: true,
      closeSession: true,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: null,
      prompt: { image: false, audio: false, embeddedContext: false },
    },
    ...overrides,
  }
}

beforeEach(() => {
  hostAtMock.mockReset()
  useAgentsStore.setState({
    byId: {},
    order: [],
    hosts: {},
    hostsLoaded: {},
    environment: null,
    details: {},
    loaded: false,
    updateCheck: { running: false, finishedAt: null, error: null },
    updated: {},
    taskErrors: {},
  })
})

describe('isAgentRemoved and removed added-agent fallback', () => {
  it('does not treat an absent added agent as removed before the local agent list loads', () => {
    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~1', null)).toBe(false)
  })

  it('detects both removed added agents and unregistered default agents once loaded', () => {
    useAgentsStore.getState().setAll([
      statusOf('antigravity', { registered: true }),
      statusOf('claude-code', {
        name: 'Claude Code',
        harnessName: 'Claude Code',
        registered: false,
      }),
      statusOf('antigravity~1', { name: 'Account 1' }),
    ])

    const before = useAgentsStore.getState()
    expect(isAgentRemoved(before, 'antigravity', null)).toBe(false)
    expect(isAgentRemoved(before, 'claude-code', null)).toBe(true)
    expect(isAgentRemoved(before, 'antigravity~1', null)).toBe(false)
    expect(isAgentRemoved(before, 'antigravity~2', null)).toBe(true)

    // Removing the added profile drops it from byId; isAgentRemoved flips true and agentName
    // falls back to the harness name.
    useAgentsStore.getState().remove('antigravity~1')
    const after = useAgentsStore.getState()
    expect(after.byId['antigravity~1']).toBeUndefined()
    expect(isAgentRemoved(after, 'antigravity~1', null)).toBe(true)
    expect(agentName('antigravity~1', null)).toBe('Google Antigravity')
  })

  it('tracks remote host load state before reporting missing added agents as removed', async () => {
    // A single incremental status event before readHostAgents completes must not mark other agents
    // on that host as removed.
    hostAgentChanged('host-b', statusOf('antigravity', { registered: true }))
    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~1', 'host-b')).toBe(false)

    hostAtMock.mockResolvedValueOnce([
      statusOf('antigravity', { registered: true }),
      statusOf('antigravity~1', { name: 'Work' }),
    ])
    await readHostAgents('host-b')

    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~1', 'host-b')).toBe(false)
    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~2', 'host-b')).toBe(true)

    hostAgentRemoved('host-b', 'antigravity~1')
    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~1', 'host-b')).toBe(true)
    expect(agentName('antigravity~1', 'host-b')).toBe('Google Antigravity')

    forgetHostAgents('host-b')
    expect(isAgentRemoved(useAgentsStore.getState(), 'antigravity~1', 'host-b')).toBe(false)
  })
})
