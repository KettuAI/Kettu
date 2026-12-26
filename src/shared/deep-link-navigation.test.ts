import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDeepLinkNavigationCoordinator,
  DEEP_LINK_LOCAL_TIMEOUT_MS,
  DEEP_LINK_REMOTE_TIMEOUT_MS,
  normalizeDeepLinkHostScope,
  type DeepLinkHydrationSnapshot,
  type DeepLinkProjectLike,
  type DeepLinkResolution,
  type DeepLinkSessionHydrationResult,
  type DeepLinkSessionLike,
} from './deep-link-navigation'

const HOST_A = '0123456789abcdef0123456789abcdef'
const HOST_B = 'fedcba9876543210fedcba9876543210'

const hostHelpers = {
  hostOfPath: (qualified: string) => {
    const match = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/.exec(qualified)
    return match ? match[1]! : null
  },
  rawPath: (qualified: string) => {
    const match = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/.exec(qualified)
    return match ? match[2]! : qualified
  },
}

const onHost = (hostId: string, rawPath: string): string => `kettu-host:${hostId}:${rawPath}`

function makeSession(
  id: string,
  projectPath: string,
  extra: Partial<DeepLinkSessionLike> = {},
): DeepLinkSessionLike {
  return {
    id,
    projectPath,
    projectOwner: undefined,
    archivedAt: null,
    origin: 'user',
    updatedAt: 1_000,
    scratch: false,
    ...extra,
  }
}

function makeProject(
  path: string,
  name: string,
  extra: Partial<DeepLinkProjectLike> = {},
): DeepLinkProjectLike {
  return {
    path,
    name,
    folders: undefined,
    archivedAt: null,
    ...extra,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface TestState {
  sessionsById: Record<string, DeepLinkSessionLike>
  sessionsLoaded: boolean
  sessionsError: string | null
  projects: DeepLinkProjectLike[]
  projectsLoaded: boolean
  projectsError: string | null
  taskIds: Record<string, true>
  tasksLoaded: boolean
  tasksError: string | null
  localHostFailed: boolean
  remoteHostsDisabled: boolean
  selfHostId: string | null
  remoteHosts: DeepLinkHydrationSnapshot<DeepLinkSessionLike, DeepLinkProjectLike>['remoteHosts']
  remoteHostsKeyFailed: boolean
  listedHosts: Set<string>
  failedListHosts: Set<string>
  settledTaskHosts: Set<string>
  lazyHosts: Set<string | null>
  knownHostsBySession: Map<string, string>
}

function createHarness(
  initial: Partial<TestState> = {},
  options?: {
    hydrateSession?: (
      sessionId: string,
      hostId: string | null,
    ) => Promise<DeepLinkSessionHydrationResult<DeepLinkSessionLike>>
    localTimeoutMs?: number
    remoteTimeoutMs?: number
  },
) {
  const state: TestState = {
    sessionsById: {},
    sessionsLoaded: false,
    sessionsError: null,
    projects: [],
    projectsLoaded: false,
    projectsError: null,
    taskIds: {},
    tasksLoaded: false,
    tasksError: null,
    localHostFailed: false,
    remoteHostsDisabled: false,
    selfHostId: null,
    remoteHosts: [],
    remoteHostsKeyFailed: false,
    listedHosts: new Set(),
    failedListHosts: new Set(),
    settledTaskHosts: new Set(),
    lazyHosts: new Set(),
    knownHostsBySession: new Map(),
    ...initial,
  }

  const resolutions: DeepLinkResolution<DeepLinkSessionLike, DeepLinkProjectLike>[] = []
  const pendingChanges: boolean[] = []

  const coordinator = createDeepLinkNavigationCoordinator<DeepLinkSessionLike, DeepLinkProjectLike>(
    {
      getSnapshot: () => ({
        sessionsById: state.sessionsById,
        sessionsLoaded: state.sessionsLoaded,
        sessionsError: state.sessionsError,
        projects: state.projects,
        projectsLoaded: state.projectsLoaded,
        projectsError: state.projectsError,
        taskIds: state.taskIds,
        tasksLoaded: state.tasksLoaded,
        tasksError: state.tasksError,
        localHostFailed: state.localHostFailed,
        remoteHostsDisabled: state.remoteHostsDisabled,
        selfHostId: state.selfHostId,
        remoteHosts: state.remoteHosts,
        remoteHostsKeyFailed: state.remoteHostsKeyFailed,
        isRemoteHostListed: (hostId) => state.listedHosts.has(hostId),
        isRemoteHostListsFailed: (hostId) => state.failedListHosts.has(hostId),
        isRemoteHostTasksSettled: (hostId) => state.settledTaskHosts.has(hostId),
        canHydrateSession: (hostId) => state.lazyHosts.has(hostId),
      }),
      projectPathHelpers: hostHelpers,
      sessionHostOf: (session) =>
        state.knownHostsBySession.get(session.id) ?? hostHelpers.hostOfPath(session.projectPath),
      knownSessionHost: (sessionId) => state.knownHostsBySession.get(sessionId) ?? null,
      hydrateSession: options?.hydrateSession,
      onResolve: (resolution) => resolutions.push(resolution),
      onPendingChange: (pending) => pendingChanges.push(pending),
      localTimeoutMs: options?.localTimeoutMs,
      remoteTimeoutMs: options?.remoteTimeoutMs,
    },
  )

  return { state, coordinator, resolutions, pendingChanges }
}

describe('normalizeDeepLinkHostScope', () => {
  it('maps undefined, local/self aliases, and remote host ids accurately', () => {
    expect(normalizeDeepLinkHostScope(undefined)).toEqual({ kind: 'any' })
    expect(normalizeDeepLinkHostScope('local')).toEqual({ kind: 'local' })
    expect(normalizeDeepLinkHostScope('self')).toEqual({ kind: 'local' })
    expect(normalizeDeepLinkHostScope(HOST_A)).toEqual({ kind: 'remote', hostId: HOST_A })
  })
})

describe('createDeepLinkNavigationCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for cold-start local session hydration before opening and never toasts prematurely', () => {
    const { state, coordinator, resolutions, pendingChanges } = createHarness()

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'local-s1',
      entryId: 'entry-9',
      fromDeepLink: true,
    })

    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])
    expect(pendingChanges).toEqual([true])

    // Local sessions arrive asynchronously.
    const summary = makeSession('local-s1', '/Users/dev/kettu')
    state.sessionsById = { 'local-s1': summary }
    state.sessionsLoaded = true
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(pendingChanges).toEqual([true, false])
    expect(resolutions).toEqual([{ kind: 'open-session', summary, entryId: 'entry-9' }])
  })

  it('opens an archived local session via on-demand summary hydration after initial load completes', async () => {
    const hydrateReq = deferred<DeepLinkSessionHydrationResult<DeepLinkSessionLike>>()
    const hydrateSession = vi.fn(() => hydrateReq.promise)
    const { state, coordinator, resolutions } = createHarness(
      { lazyHosts: new Set([null]) },
      { hydrateSession },
    )

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'arch-1',
      hostId: 'local',
      fromDeepLink: true,
    })
    expect(hydrateSession).not.toHaveBeenCalled()

    // Active sessions load without the archived session.
    state.sessionsLoaded = true
    coordinator.notify()
    expect(hydrateSession).toHaveBeenCalledTimes(1)
    expect(hydrateSession).toHaveBeenCalledWith('arch-1', null)
    expect(resolutions).toEqual([])
    expect(coordinator.isPending()).toBe(true)

    const archived = makeSession('arch-1', '/Users/dev/kettu', { archivedAt: 5_000 })
    hydrateReq.resolve({ status: 'found', summary: archived })
    await Promise.resolve()
    await Promise.resolve()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-session', summary: archived, entryId: null }])
  })

  it("takes this computer's own id as this computer", async () => {
    const listed = makeSession('local-s1', '/Users/dev/kettu')
    const archived = makeSession('arch-1', '/Users/dev/kettu', { archivedAt: 5_000 })
    const hydrateSession = vi.fn(async () => ({ status: 'found' as const, summary: archived }))
    const { coordinator, resolutions } = createHarness(
      {
        selfHostId: HOST_A,
        sessionsById: { 'local-s1': listed },
        sessionsLoaded: true,
        lazyHosts: new Set([null]),
      },
      { hydrateSession },
    )

    const open = (sessionId: string, hostId: string): void =>
      coordinator.submit({ kind: 'open-session', sessionId, hostId, fromDeepLink: true })
    open('local-s1', HOST_A)
    expect(resolutions.at(-1)).toEqual({ kind: 'open-session', summary: listed, entryId: null })

    open('arch-1', HOST_A)
    await Promise.resolve()
    await Promise.resolve()
    expect(hydrateSession).toHaveBeenCalledWith('arch-1', null)
    expect(resolutions.at(-1)).toEqual({ kind: 'open-session', summary: archived, entryId: null })

    open('local-s1', HOST_B)
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'host_unavailable',
      notify: true,
    })
  })

  it('waits for both local projects and local sessions before opening a cold-start project deep link', () => {
    const { state, coordinator, resolutions } = createHarness()

    coordinator.submit({ kind: 'open-project-target', path: '/Users/dev/kettu' })
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // Projects load first; coordinator waits for sessions so it picks the newest active session.
    const project = makeProject('/Users/dev/kettu', 'Kettu')
    state.projects = [project]
    state.projectsLoaded = true
    coordinator.notify()

    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    const older = makeSession('s-old', '/Users/dev/kettu', { updatedAt: 100 })
    const newer = makeSession('s-new', '/Users/dev/kettu', { updatedAt: 500 })
    state.sessionsById = { 's-old': older, 's-new': newer }
    state.sessionsLoaded = true
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-project', project, session: newer }])
  })

  it('reports unregistered, archived, or ambiguous local projects as soon as local projects load', () => {
    const { state, coordinator, resolutions } = createHarness()

    coordinator.submit({ kind: 'open-project-target', path: '/Users/dev/missing' })
    expect(resolutions).toEqual([])

    state.projects = [
      makeProject('/Users/dev/archived', 'Old', { archivedAt: 100 }),
      makeProject('/Users/dev/a/dup', 'Dup'),
      makeProject('/Users/dev/b/dup', 'Dup'),
    ]
    state.projectsLoaded = true
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'failed', reason: 'project_not_found', notify: true }])

    // Warm checks resolve immediately without waiting on sessions.
    coordinator.submit({ kind: 'open-project-target', path: '/Users/dev/archived' })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'project_archived',
      notify: true,
    })

    coordinator.submit({ kind: 'open-project-target', id: 'Dup' })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'project_ambiguous',
      notify: true,
    })
  })

  it('waits for a targeted paired remote host to appear, connect, and sync its session list', () => {
    const { state, coordinator, resolutions } = createHarness({
      sessionsLoaded: true,
      projectsLoaded: true,
      remoteHosts: null,
    })

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'remote-s1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // Hosts status loads with HOST_A connecting.
    state.remoteHosts = [{ id: HOST_A, connection: { state: 'connecting' } }]
    coordinator.notify()
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // HOST_A comes online, readLists still in flight.
    state.remoteHosts = [{ id: HOST_A, connection: { state: 'online' } }]
    coordinator.notify()
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // HOST_A commits its session list.
    const remoteSummary = makeSession('remote-s1', onHost(HOST_A, '/srv/app'))
    state.sessionsById = { 'remote-s1': remoteSummary }
    state.listedHosts.add(HOST_A)
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-session', summary: remoteSummary, entryId: null }])
  })

  it('hydrates an archived remote-host session after the target paired host finishes listing', async () => {
    const hydrateReq = deferred<DeepLinkSessionHydrationResult<DeepLinkSessionLike>>()
    const hydrateSession = vi.fn(() => hydrateReq.promise)
    const { state, coordinator, resolutions } = createHarness(
      {
        sessionsLoaded: true,
        remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
        lazyHosts: new Set([HOST_A]),
      },
      { hydrateSession },
    )

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'remote-arch-1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(hydrateSession).not.toHaveBeenCalled()

    // HOST_A comes online and finishes listing active sessions (excluding archived).
    state.remoteHosts = [{ id: HOST_A, connection: { state: 'online' } }]
    state.listedHosts.add(HOST_A)
    coordinator.notify()

    expect(hydrateSession).toHaveBeenCalledTimes(1)
    expect(hydrateSession).toHaveBeenCalledWith('remote-arch-1', HOST_A)
    expect(resolutions).toEqual([])
    expect(coordinator.isPending()).toBe(true)

    const archived = makeSession('remote-arch-1', onHost(HOST_A, '/srv/app'), { archivedAt: 9_000 })
    hydrateReq.resolve({ status: 'found', summary: archived })
    await Promise.resolve()
    await Promise.resolve()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-session', summary: archived, entryId: null }])
  })

  it('waits for connecting paired remote hosts when open-session omits hostId and session is not local', () => {
    const { state, coordinator, resolutions } = createHarness({
      remoteHosts: null,
    })

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'remote-only',
      fromDeepLink: true,
    })

    // Local finishes first without the session; remote hosts are still loading.
    state.sessionsLoaded = true
    coordinator.notify()
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // HOST_A is connecting, HOST_B is offline.
    state.remoteHosts = [
      { id: HOST_A, connection: { state: 'connecting' } },
      { id: HOST_B, connection: { state: 'offline' } },
    ]
    coordinator.notify()
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // HOST_A syncs and delivers the session.
    const remoteSummary = makeSession('remote-only', onHost(HOST_A, '/srv/app'))
    state.sessionsById = { 'remote-only': remoteSummary }
    state.remoteHosts = [
      { id: HOST_A, connection: { state: 'online' } },
      { id: HOST_B, connection: { state: 'offline' } },
    ]
    state.listedHosts.add(HOST_A)
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-session', summary: remoteSummary, entryId: null }])
  })

  it('waits for targeted paired remote host sync on project deep link and falls back to cache if host goes offline', () => {
    const cachedProject = makeProject(onHost(HOST_A, '/srv/app'), 'RemoteApp')
    const cachedSession = makeSession('cached-s', onHost(HOST_A, '/srv/app'), { updatedAt: 100 })
    const liveSession = makeSession('live-s', onHost(HOST_A, '/srv/app'), { updatedAt: 900 })

    // Case 1: Host connects and syncs -> picks newer live session instead of stale cached one.
    const env1 = createHarness({
      projects: [cachedProject],
      sessionsById: { 'cached-s': cachedSession },
      remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
    })
    env1.coordinator.submit({
      kind: 'open-project-target',
      path: '/srv/app',
      hostId: HOST_A,
    })
    expect(env1.coordinator.isPending()).toBe(true)
    expect(env1.resolutions).toEqual([])

    env1.state.remoteHosts = [{ id: HOST_A, connection: { state: 'online' } }]
    env1.state.sessionsById = { 'cached-s': cachedSession, 'live-s': liveSession }
    env1.state.listedHosts.add(HOST_A)
    env1.coordinator.notify()

    expect(env1.coordinator.isPending()).toBe(false)
    expect(env1.resolutions).toEqual([
      { kind: 'open-project', project: cachedProject, session: liveSession },
    ])

    // Case 2: Host transitions to offline -> falls back to opening the cached project cleanly.
    const env2 = createHarness({
      projects: [cachedProject],
      sessionsById: { 'cached-s': cachedSession },
      remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
    })
    env2.coordinator.submit({
      kind: 'open-project-target',
      path: '/srv/app',
      hostId: HOST_A,
    })
    expect(env2.coordinator.isPending()).toBe(true)

    env2.state.remoteHosts = [{ id: HOST_A, connection: { state: 'offline' } }]
    env2.coordinator.notify()

    expect(env2.coordinator.isPending()).toBe(false)
    expect(env2.resolutions).toEqual([
      { kind: 'open-project', project: cachedProject, session: cachedSession },
    ])
  })

  it('reports session_not_found only after load completes and strictly enforces host scope', () => {
    const { state, coordinator, resolutions } = createHarness({
      remoteHosts: [{ id: HOST_A, connection: { state: 'online' } }],
      listedHosts: new Set([HOST_A]),
    })

    // Local session exists, but deep link explicitly targets HOST_A.
    state.sessionsById = {
      'local-s1': makeSession('local-s1', '/Users/dev/kettu'),
    }
    state.sessionsLoaded = true

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'local-s1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'failed', reason: 'session_not_found', notify: true }])

    // Non-deep-link open-session (e.g. notification click) suppresses user-facing toast on miss.
    coordinator.submit({
      kind: 'open-session',
      sessionId: 'missing-notif',
      hostId: 'local',
    })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'session_not_found',
      notify: false,
    })
  })

  it('fails immediately with host_unavailable or load_failed when targeted host is offline, unknown, stopped, or failed', () => {
    // Unknown host
    const envUnknown = createHarness({
      remoteHosts: [{ id: HOST_B, connection: { state: 'online' } }],
    })
    envUnknown.coordinator.submit({
      kind: 'open-session',
      sessionId: 'rs1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(envUnknown.coordinator.isPending()).toBe(false)
    expect(envUnknown.resolutions).toEqual([
      { kind: 'failed', reason: 'host_unavailable', notify: true },
    ])

    // Offline host with no cached project
    const envOffline = createHarness({
      remoteHosts: [{ id: HOST_A, connection: { state: 'offline' } }],
    })
    envOffline.coordinator.submit({
      kind: 'open-project-target',
      path: '/srv/app',
      hostId: HOST_A,
    })
    expect(envOffline.coordinator.isPending()).toBe(false)
    expect(envOffline.resolutions).toEqual([
      { kind: 'failed', reason: 'host_unavailable', notify: true },
    ])

    // Stopped/removed host
    const envStopped = createHarness({
      remoteHosts: [{ id: HOST_A, removed: true, connection: { state: 'stopped' } }],
    })
    envStopped.coordinator.submit({
      kind: 'open-session',
      sessionId: 'rs1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(envStopped.resolutions).toEqual([
      { kind: 'failed', reason: 'host_unavailable', notify: true },
    ])

    // Online host whose list sync failed
    const envFailed = createHarness({
      remoteHosts: [{ id: HOST_A, connection: { state: 'online' } }],
      failedListHosts: new Set([HOST_A]),
    })
    envFailed.coordinator.submit({
      kind: 'open-project-target',
      path: '/srv/app',
      hostId: HOST_A,
    })
    expect(envFailed.resolutions).toEqual([{ kind: 'failed', reason: 'load_failed', notify: true }])

    // Local host RPC failure
    const envLocalFail = createHarness({
      sessionsError: 'Agent host crashed',
    })
    envLocalFail.coordinator.submit({
      kind: 'open-session',
      sessionId: 's1',
      hostId: 'local',
      fromDeepLink: true,
    })
    expect(envLocalFail.resolutions).toEqual([
      { kind: 'failed', reason: 'load_failed', notify: true },
    ])

    // Device key failure or web client disables paired remote hosts immediately
    const envKeyFail = createHarness({
      remoteHosts: null,
      remoteHostsKeyFailed: true,
    })
    envKeyFail.coordinator.submit({
      kind: 'open-session',
      sessionId: 'rs1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(envKeyFail.coordinator.isPending()).toBe(false)
    expect(envKeyFail.resolutions).toEqual([
      { kind: 'failed', reason: 'host_unavailable', notify: true },
    ])

    const envWeb = createHarness({
      remoteHosts: null,
      remoteHostsDisabled: true,
    })
    envWeb.coordinator.submit({
      kind: 'open-project-target',
      path: '/srv/app',
      hostId: HOST_A,
    })
    expect(envWeb.coordinator.isPending()).toBe(false)
    expect(envWeb.resolutions).toEqual([
      { kind: 'failed', reason: 'host_unavailable', notify: true },
    ])
  })

  it('times out cleanly with bounded deadlines and ignores late hydration results after timeout', async () => {
    const hydrateReq = deferred<DeepLinkSessionHydrationResult<DeepLinkSessionLike>>()
    const { state, coordinator, resolutions } = createHarness(
      {
        remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
        lazyHosts: new Set([HOST_A]),
      },
      { hydrateSession: () => hydrateReq.promise },
    )

    // Remote timeout (15s)
    coordinator.submit({
      kind: 'open-session',
      sessionId: 'remote-slow',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    vi.advanceTimersByTime(DEEP_LINK_REMOTE_TIMEOUT_MS - 1)
    expect(resolutions).toEqual([])
    expect(coordinator.isPending()).toBe(true)

    vi.advanceTimersByTime(1)
    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'failed', reason: 'timed_out', notify: true }])

    // Late arrival after timeout does not trigger navigation.
    state.sessionsById = { 'remote-slow': makeSession('remote-slow', onHost(HOST_A, '/srv/app')) }
    state.listedHosts.add(HOST_A)
    coordinator.notify()
    expect(resolutions).toHaveLength(1)

    // Local timeout (10s)
    const localEnv = createHarness()
    localEnv.coordinator.submit({
      kind: 'open-session',
      sessionId: 'local-slow',
      hostId: 'local',
      fromDeepLink: true,
    })
    vi.advanceTimersByTime(DEEP_LINK_LOCAL_TIMEOUT_MS - 1)
    expect(localEnv.resolutions).toEqual([])
    vi.advanceTimersByTime(1)
    expect(localEnv.resolutions).toEqual([{ kind: 'failed', reason: 'timed_out', notify: true }])

    // Local project already found while sessions hang past timeout still opens the project.
    const project = makeProject('/Users/dev/kettu', 'Kettu')
    const partialEnv = createHarness({
      projects: [project],
      projectsLoaded: true,
      sessionsLoaded: false,
    })
    partialEnv.coordinator.submit({ kind: 'open-project-target', path: '/Users/dev/kettu' })
    expect(partialEnv.coordinator.isPending()).toBe(true)
    vi.advanceTimersByTime(DEEP_LINK_LOCAL_TIMEOUT_MS)
    expect(partialEnv.coordinator.isPending()).toBe(false)
    expect(partialEnv.resolutions).toEqual([{ kind: 'open-project', project, session: null }])

    // Late hydration resolve after timeout is ignored.
    hydrateReq.resolve({
      status: 'found',
      summary: makeSession('remote-slow', onHost(HOST_A, '/srv/app')),
    })
    await Promise.resolve()
    expect(resolutions).toHaveLength(1)
  })

  it('supersedes an earlier pending deep link when a newer command arrives and discards stale hydration', async () => {
    const firstHydrate = deferred<DeepLinkSessionHydrationResult<DeepLinkSessionLike>>()
    const hydrateSession = vi.fn(() => firstHydrate.promise)
    const { state, coordinator, resolutions } = createHarness(
      {
        sessionsLoaded: true,
        projectsLoaded: true,
        lazyHosts: new Set([null]),
        remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
      },
      { hydrateSession },
    )

    // First command starts async archived hydration on local.
    coordinator.submit({
      kind: 'open-session',
      sessionId: 'old-archived',
      hostId: 'local',
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(true)
    expect(hydrateSession).toHaveBeenCalledTimes(1)

    // Second command supersedes the first while waiting on HOST_A.
    coordinator.submit({
      kind: 'open-session',
      sessionId: 'new-remote',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(true)

    // First command's hydration resolves late -> must be ignored completely.
    firstHydrate.resolve({
      status: 'found',
      summary: makeSession('old-archived', '/Users/dev/kettu', { archivedAt: 100 }),
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(resolutions).toEqual([])
    expect(coordinator.isPending()).toBe(true)

    // Second command's host finishes syncing -> only the second command opens.
    const newer = makeSession('new-remote', onHost(HOST_A, '/srv/app'))
    state.sessionsById = { 'new-remote': newer }
    state.remoteHosts = [{ id: HOST_A, connection: { state: 'online' } }]
    state.listedHosts.add(HOST_A)
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-session', summary: newer, entryId: null }])
  })

  it('cancels pending deep-link wait silently on manual navigation without later hijacking or toasting', () => {
    const { state, coordinator, resolutions, pendingChanges } = createHarness({
      remoteHosts: [{ id: HOST_A, connection: { state: 'connecting' } }],
    })

    coordinator.submit({
      kind: 'open-session',
      sessionId: 'remote-s1',
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(true)

    // User manually navigates elsewhere.
    coordinator.cancel()
    expect(coordinator.isPending()).toBe(false)
    expect(pendingChanges).toEqual([true, false])
    expect(resolutions).toEqual([])

    // Target later arrives and timeout window passes -> no navigation and no toast.
    state.sessionsById = { 'remote-s1': makeSession('remote-s1', onHost(HOST_A, '/srv/app')) }
    state.remoteHosts = [{ id: HOST_A, connection: { state: 'online' } }]
    state.listedHosts.add(HOST_A)
    coordinator.notify()
    vi.advanceTimersByTime(DEEP_LINK_REMOTE_TIMEOUT_MS + 1_000)

    expect(resolutions).toEqual([])
  })

  it('waits for cold-start task hydration on open-task and fails silently if missing', () => {
    const { state, coordinator, resolutions } = createHarness({
      remoteHosts: [{ id: HOST_A, connection: { state: 'online' } }],
    })

    coordinator.submit({ kind: 'open-task', taskId: 'task-42' })
    expect(coordinator.isPending()).toBe(true)
    expect(resolutions).toEqual([])

    // Local tasks load without task-42, HOST_A task list still pending.
    state.tasksLoaded = true
    coordinator.notify()
    expect(coordinator.isPending()).toBe(true)

    // HOST_A delivers task-42.
    state.taskIds = { 'task-42': true }
    state.settledTaskHosts.add(HOST_A)
    coordinator.notify()

    expect(coordinator.isPending()).toBe(false)
    expect(resolutions).toEqual([{ kind: 'open-task', taskId: 'task-42' }])

    // Missing task fails silently once local and remote task lists have settled.
    coordinator.submit({ kind: 'open-task', taskId: 'task-missing' })
    expect(coordinator.isPending()).toBe(false)
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'session_not_found',
      notify: false,
    })
  })

  it('opens the page of a task whose list failed to load, which tries again', () => {
    const { state, coordinator, resolutions } = createHarness({ remoteHosts: [] })
    state.tasksError = 'The list broke'
    coordinator.submit({ kind: 'open-task', taskId: 'task-42' })
    expect(resolutions).toEqual([{ kind: 'open-task', taskId: 'task-42' }])
  })

  it('opens existing artifacts, refreshes when missing from cache, and reports missing or hidden artifacts', async () => {
    const artifactId = 'art_01M8YG41KWYR99RSENN8EMKZHW'
    const hiddenId = 'art_01M8YG41KWYR99RSENN8EMKZHX'
    const missingId = 'art_01M8YG41KWYR99RSENN8EMKZHY'
    const artifactsById: Record<
      string,
      { id: string; version: number; deletedAt?: number | null }
    > = {
      [artifactId]: { id: artifactId, version: 3, deletedAt: null },
    }
    const hiddenArtifactIds = new Set<string>([hiddenId])
    let artifactsLoaded = true
    const refreshCalls: string[] = []
    const resolutions: unknown[] = []

    const coordinator = createDeepLinkNavigationCoordinator({
      getSnapshot: () => ({
        sessionsById: {},
        sessionsLoaded: true,
        sessionsError: null,
        projects: [],
        projectsLoaded: true,
        projectsError: null,
        artifactsById,
        hiddenArtifactIds,
        artifactsLoaded,
        artifactsError: null,
        localHostFailed: false,
        remoteHostsDisabled: true,
        remoteHosts: [],
        remoteHostsKeyFailed: false,
        isRemoteHostListed: () => false,
        isRemoteHostListsFailed: () => false,
      }),
      projectPathHelpers: hostHelpers,
      sessionHostOf: () => null,
      hydrateArtifact: async (id) => {
        refreshCalls.push(id)
        if (id === 'art_01M8YG41KWYR99RSENN8EMKZHZ') {
          const fresh = { id, version: 1, deletedAt: null }
          artifactsById[id] = fresh
          return { status: 'found', artifact: fresh }
        }
        return { status: 'not_found' }
      },
      onResolve: (resolution) => resolutions.push(resolution),
    })

    // Existing artifact opens immediately without refresh.
    coordinator.submit({
      kind: 'open-artifact',
      artifactId,
      place: { kind: 'section', slug: 'intro' },
      fromDeepLink: true,
    })
    expect(resolutions.at(-1)).toEqual({
      kind: 'open-artifact',
      artifact: { id: artifactId, version: 3, deletedAt: null },
      place: { kind: 'section', slug: 'intro' },
    })
    expect(refreshCalls).toEqual([])

    // Hidden artifact is treated as not found.
    coordinator.submit({ kind: 'open-artifact', artifactId: hiddenId, fromDeepLink: true })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'artifact_not_found',
      notify: true,
    })

    // Newly created artifact missing from stale cache is found via one-shot read-only refresh.
    coordinator.submit({
      kind: 'open-artifact',
      artifactId: 'art_01M8YG41KWYR99RSENN8EMKZHZ',
      fromDeepLink: true,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(resolutions.at(-1)).toEqual({
      kind: 'open-artifact',
      artifact: { id: 'art_01M8YG41KWYR99RSENN8EMKZHZ', version: 1, deletedAt: null },
      place: null,
    })

    // Missing artifact reports artifact_not_found with notification after refresh.
    coordinator.submit({ kind: 'open-artifact', artifactId: missingId, fromDeepLink: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'artifact_not_found',
      notify: true,
    })

    // Cold start waits until artifacts load before deciding.
    artifactsLoaded = false
    coordinator.submit({ kind: 'open-artifact', artifactId: missingId, fromDeepLink: true })
    expect(coordinator.isPending()).toBe(true)
    artifactsLoaded = true
    coordinator.notify()
    await Promise.resolve()
    await Promise.resolve()
    expect(coordinator.isPending()).toBe(false)
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'artifact_not_found',
      notify: true,
    })
  })

  it('opens existing bot requests honoring host scope and waits on cold-start bot hydration', () => {
    const reqLocal = {
      id: 'req-0123456789ab',
      botId: 'bot-1',
      sessionId: 'sess-work-1',
      targetHostId: null,
      projectPath: '/work/app',
      status: 'running' as const,
    }
    const reqRemote = {
      id: 'req-fedcba987654',
      botId: 'bot-remote',
      sessionId: null,
      targetHostId: HOST_A,
      projectPath: '/srv/app',
      status: 'queued' as const,
    }
    const sessionWork = makeSession('sess-work-1', '/work/app')
    let botsLoaded = false
    const loadedBotHosts = new Set<string>()
    let requestsById: Record<string, typeof reqLocal | typeof reqRemote> = {}
    const resolutions: unknown[] = []

    const coordinator = createDeepLinkNavigationCoordinator({
      getSnapshot: () => ({
        sessionsById: { [sessionWork.id]: sessionWork },
        sessionsLoaded: true,
        sessionsError: null,
        projects: [],
        projectsLoaded: true,
        projectsError: null,
        requestsById,
        botsLoaded,
        botsError: null,
        localHostFailed: false,
        remoteHostsDisabled: false,
        selfHostId: 'self-host-id',
        remoteHosts: [{ id: HOST_A, connection: { state: 'online' } }],
        remoteHostsKeyFailed: false,
        isRemoteHostListed: (hostId) => loadedBotHosts.has(hostId),
        isRemoteHostListsFailed: () => false,
        isRemoteHostBotsLoaded: (hostId) => loadedBotHosts.has(hostId),
        isRemoteHostBotsFailed: () => false,
      }),
      projectPathHelpers: hostHelpers,
      sessionHostOf: (s) => hostHelpers.hostOfPath(s.projectPath),
      requestHostsOf: (req) => [req.targetHostId],
      onResolve: (resolution) => resolutions.push(resolution),
    })

    // Cold start waits for bots to load.
    coordinator.submit({
      kind: 'open-request',
      requestId: reqLocal.id,
      hostId: 'self-host-id',
      fromDeepLink: true,
    })
    expect(coordinator.isPending()).toBe(true)

    botsLoaded = true
    requestsById = { [reqLocal.id]: reqLocal }
    coordinator.notify()
    expect(coordinator.isPending()).toBe(false)
    expect(resolutions.at(-1)).toEqual({
      kind: 'open-request',
      request: reqLocal,
      session: sessionWork,
    })

    // Wrong host scope does not open a local request.
    loadedBotHosts.add(HOST_A)
    coordinator.submit({
      kind: 'open-request',
      requestId: reqLocal.id,
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'request_not_found',
      notify: true,
    })

    // Remote request opens when matching remote host scope.
    requestsById = { [reqLocal.id]: reqLocal, [reqRemote.id]: reqRemote }
    coordinator.submit({
      kind: 'open-request',
      requestId: reqRemote.id,
      hostId: HOST_A,
      fromDeepLink: true,
    })
    expect(resolutions.at(-1)).toEqual({
      kind: 'open-request',
      request: reqRemote,
      session: null,
    })

    // Missing request reports request_not_found with notification.
    coordinator.submit({
      kind: 'open-request',
      requestId: 'req-000000000000',
      fromDeepLink: true,
    })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'request_not_found',
      notify: true,
    })
  })

  it('reports session_ambiguous when two paired hosts hold the same sessionId and hostId is omitted', () => {
    const shared = 'shared-uuid-dup'
    const sA = makeSession(`kettu-host:${HOST_A}:${shared}`, `kettu-host:${HOST_A}:/srv/a`)
    const sB = makeSession(`kettu-host:${HOST_B}:${shared}`, `kettu-host:${HOST_B}:/srv/b`)
    const resolutions: unknown[] = []
    const hydrateSession = vi.fn()

    const coordinator = createDeepLinkNavigationCoordinator({
      getSnapshot: () => ({
        sessionsById: { [sA.id]: sA, [sB.id]: sB },
        sessionsLoaded: true,
        sessionsError: null,
        projects: [],
        projectsLoaded: true,
        projectsError: null,
        localHostFailed: false,
        remoteHostsDisabled: false,
        remoteHosts: [
          { id: HOST_A, connection: { state: 'online' } },
          { id: HOST_B, connection: { state: 'online' } },
        ],
        remoteHostsKeyFailed: false,
        isRemoteHostListed: () => true,
        isRemoteHostListsFailed: () => false,
        canHydrateSession: () => true,
      }),
      projectPathHelpers: hostHelpers,
      sessionHostOf: (s) => hostHelpers.hostOfPath(s.projectPath),
      hydrateSession,
      onResolve: (resolution) => resolutions.push(resolution),
    })

    // Without hostId -> ambiguous, must NOT silently query local or guess a host.
    coordinator.submit({ kind: 'open-session', sessionId: shared, fromDeepLink: true })
    expect(resolutions.at(-1)).toEqual({
      kind: 'failed',
      reason: 'session_ambiguous',
      notify: true,
    })
    expect(hydrateSession).not.toHaveBeenCalled()

    // With explicit hostId -> opens exact matching host's session.
    coordinator.submit({
      kind: 'open-session',
      sessionId: shared,
      hostId: HOST_B,
      fromDeepLink: true,
    })
    expect(resolutions.at(-1)).toEqual({ kind: 'open-session', summary: sB, entryId: null })
  })
})
