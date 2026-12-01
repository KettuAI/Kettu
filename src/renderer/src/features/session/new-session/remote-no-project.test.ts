import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import { onHost } from '@renderer/lib/host-paths'
import type { OtherHost } from '@renderer/stores/hosts'

const { hostMock, hostAtMock } = vi.hoisted(() => {
  const storage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  }
  if (typeof globalThis.localStorage === 'undefined') {
    Object.assign(globalThis, { localStorage: storage })
  }
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        localStorage: storage,
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  return {
    hostMock: vi.fn(),
    hostAtMock: vi.fn(),
  }
})

vi.mock('@renderer/lib/host', () => ({
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  forgetSessionHost: vi.fn(),
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  routeOf: () => null,
  sessionHost: () => null,
}))

vi.mock('@renderer/features/session/markdown/preload', () => ({
  loadMarkdown: vi.fn(async () => {}),
  preloadRenderers: vi.fn(),
}))

vi.mock('@renderer/stores/threads', () => ({
  focusSession: vi.fn(async () => {}),
  forgetSession: vi.fn(),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({ byId: {} }),
  useAgentsStore: { getState: () => ({ byId: {}, hosts: {} }) },
}))

import {
  createSession,
  leaveSession,
  retryPendingSession,
  startNewSession,
  usePendingSession,
} from '@renderer/app/actions'
import { focusedPane } from '@renderer/features/split/layout'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  chooseNewSessionHost,
  chooseNewSessionProject,
  openNewSession,
  useViewStore,
} from '@renderer/stores/view'
import { prepareFor } from './prepared'
import { projectGroups } from './project-menu-model'

const HOST_A = 'a'.repeat(32)

function makeHost(id: string, state: OtherHost['connection']['state']): OtherHost {
  return {
    id,
    name: 'Remote Box',
    platform: 'linux',
    lastOnlineAt: 100,
    connection: { state } as OtherHost['connection'],
  }
}

function makeSummary(
  id: string,
  projectPath: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath,
    scratch: true,
    status: 'ready',
    title: 'Scratch',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinned: false,
    unread: false,
    description: null,
    branch: null,
    attention: null,
    permissionCount: 0,
    ...extra,
  } as SessionSummary
}

function makeProject(path: string, name: string): Project {
  return {
    path,
    name,
    missing: false,
    lastOpenedAt: 100,
    pinnedAt: null,
    archivedAt: null,
    order: null,
  }
}

describe('remote No project parity (#3253)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    hostAtMock.mockReset()
    usePendingSession.setState({ pending: null })
    useAgentOptionsStore.setState({
      prepared: null,
      picks: {},
      firstReads: {},
      byId: {},
      hosts: {},
    })
    useSessionsStore.setState({ byId: {}, loaded: true })
    openNewSession('/local/app', 'codex', false)
  })

  it('includes the No project group when ProjectMenu is scoped to a remote host', () => {
    const localProject = makeProject('/local/app', 'Local App')
    const remoteProject = makeProject(onHost(HOST_A, '/srv/app'), 'Remote App')
    const hosts = [makeHost(HOST_A, 'online')]

    const groups = projectGroups([localProject, remoteProject], hosts, HOST_A)
    expect(groups.map((g) => g.value)).toEqual(['none', 'recent', 'open'])
    expect(groups[0]!.items).toHaveLength(1)
    expect(groups[1]!.items).toEqual([remoteProject.path])
    expect(groups[2]!.items).toEqual([`\0open-on:${HOST_A}`])

    // Even when a remote host has zero projects yet, No project and Open project are both offered.
    const emptyHostGroups = projectGroups([localProject], hosts, HOST_A)
    expect(emptyHostGroups.map((g) => g.value)).toEqual(['none', 'open'])
  })

  it('preserves the chosen remote hostId when selecting No project and reopening New session', () => {
    chooseNewSessionHost(HOST_A, null)
    chooseNewSessionProject(null, HOST_A)

    const pane = focusedPane(useViewStore.getState().layout).view
    expect(pane).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: HOST_A,
    })

    // Reopening New session without specifying a project preserves the remote No project draft.
    openNewSession(null, null)
    const kept = focusedPane(useViewStore.getState().layout).view
    expect(kept).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: HOST_A,
    })

    // Explicitly opening remote No project targets HOST_A even when starting from a local view.
    openNewSession('/local/app', null, false)
    openNewSession(null, null, true, HOST_A)
    const explicit = focusedPane(useViewStore.getState().layout).view
    expect(explicit).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: HOST_A,
    })
  })

  it('routes sessions.prepare for a remote No project draft to hostAt(HOST_A)', async () => {
    const prepared = makeSummary('prep-remote-1', onHost(HOST_A, '/tmp/kettu-scratch-1'), {
      title: 'Untitled',
      prepared: { openedAt: 1, config: [], commands: [], notices: [] },
    })
    hostAtMock.mockResolvedValue(prepared)

    prepareFor({
      hostId: HOST_A,
      agentId: 'codex',
      projectPath: null,
      parentId: null,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(hostMock).not.toHaveBeenCalledWith('sessions.prepare', expect.anything())
    expect(hostAtMock).toHaveBeenCalledWith('a'.repeat(32), 'sessions.prepare', {
      agentId: 'codex',
      projectPath: null,
    })
  })

  it('routes sessions.create for a remote No project session to hostAt(HOST_A) and keeps hostId on retry', async () => {
    const created = makeSummary('sess-remote-scratch', onHost(HOST_A, '/tmp/kettu-scratch-2'))
    hostAtMock
      .mockRejectedValueOnce(new Error('temporary disconnect'))
      .mockResolvedValueOnce(created)

    await startNewSession(
      'codex',
      null,
      [{ type: 'text', text: 'hello remote scratch' }],
      null,
      null,
      null,
      null,
      HOST_A,
    )

    expect(hostMock).not.toHaveBeenCalledWith('sessions.create', expect.anything())
    expect(hostAtMock).toHaveBeenCalledWith(HOST_A, 'sessions.create', {
      agentId: 'codex',
      projectPath: null,
      prompt: [{ type: 'text', text: 'hello remote scratch' }],
      language: 'en',
    })
    expect(usePendingSession.getState().pending?.hostId).toBe(HOST_A)

    retryPendingSession()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(hostAtMock).toHaveBeenCalledTimes(2)
    expect(hostAtMock).toHaveBeenLastCalledWith(HOST_A, 'sessions.create', {
      agentId: 'codex',
      projectPath: null,
      prompt: [{ type: 'text', text: 'hello remote scratch' }],
      language: 'en',
    })
  })

  it('keeps local No project sessions routing through host() when hostId is null', async () => {
    const created = makeSummary('sess-local-scratch', '/tmp/local-scratch', {
      title: 'Local Scratch',
    })
    hostMock.mockResolvedValue(created)

    await createSession('codex', null, null, null, null, null, undefined, null, null, null)

    expect(hostMock).toHaveBeenCalledWith('sessions.create', {
      agentId: 'codex',
      projectPath: null,
    })
    expect(hostAtMock).not.toHaveBeenCalled()
  })

  it('returns to the same remote host No project when leaving a remote scratch session', () => {
    const remoteScratch = makeSummary(
      'sess-remote-scratch-leave',
      onHost(HOST_A, '/tmp/remote-scratch'),
      { title: 'Remote Scratch' },
    )
    leaveSession(remoteScratch)
    const view = focusedPane(useViewStore.getState().layout).view
    expect(view).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: HOST_A,
    })
  })
})
