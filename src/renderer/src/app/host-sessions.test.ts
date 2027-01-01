import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentOptions,
  AgentStatus,
  ArchivedSessionsStats,
  NoProject,
  Project,
  ProjectGroup,
  SessionSummary,
} from '@shared/agent-host'
import type { HostSessionChange } from '@shared/host-sessions'
import { onHost } from '@renderer/lib/host-paths'

const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const LEGACY_CACHE_KEY = 'hosts.sessions'
const CACHE_INDEX_KEY = 'hosts.sessions.hosts'
const CACHE_HOST_PREFIX = 'hosts.sessions:'

interface QuotaStorage extends Storage {
  setQuota(bytes: number | null): void
  setFailKeys(keys: Iterable<string>): void
  writes(): string[]
  clearWrites(): void
  dump(): Record<string, string>
}

function createQuotaStorage(initialQuota: number | null = null): QuotaStorage {
  const store = new Map<string, string>()
  let quota = initialQuota
  let failKeys = new Set<string>()
  const writeLog: string[] = []

  const totalBytes = (): number => {
    let total = 0
    for (const [k, v] of store) total += k.length + v.length
    return total
  }

  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      writeLog.push(key)
      if (failKeys.has(key)) {
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      }
      const prev = store.get(key)
      const delta = (prev === undefined ? key.length : 0) + value.length - (prev?.length ?? 0)
      if (quota !== null && totalBytes() + delta > quota) {
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      }
      store.set(key, value)
    },
    setQuota(bytes: number | null) {
      quota = bytes
    },
    setFailKeys(keys: Iterable<string>) {
      failKeys = new Set(keys)
    },
    writes() {
      return [...writeLog]
    },
    clearWrites() {
      writeLog.length = 0
    },
    dump() {
      return Object.fromEntries(store.entries())
    },
  }
}

function makeSummary(
  hostId: string,
  id: string,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: onHost(hostId, `/repo/${id}`),
    title: `Session ${id}`,
    status: 'ready',
    attention: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    ...extra,
  } as SessionSummary
}

function makeProject(hostId: string, name: string): Project {
  return {
    path: onHost(hostId, `/repo/${name}`),
    name,
    lastOpenedAt: 1_000,
    missing: false,
  }
}

type HostRequestHandler = (hostId: string, method: string, params: unknown) => Promise<unknown>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeRawSummary(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: `/repo/${id}`,
    title: `Session ${id}`,
    status: 'ready',
    attention: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    ...extra,
  } as SessionSummary
}

function makeRawProject(name: string): Project {
  return {
    path: `/repo/${name}`,
    name,
    lastOpenedAt: 1_000,
    missing: false,
  }
}

function makeAgent(name: string): AgentStatus {
  return {
    id: 'codex',
    harnessId: 'codex',
    name,
  } as AgentStatus
}

function makeAgentOptions(observedAt: number): AgentOptions {
  return {
    agentId: 'codex',
    config: [],
    levels: {},
    remembered: {},
    observedAt,
  }
}

function makeArchivedStats(total: number): ArchivedSessionsStats {
  return {
    total,
    topLevel: total,
    lastUserStartedAt: null,
    byProject: {},
    byProjectTopLevel: {},
    byBot: {},
  }
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

async function setupModule(storage: QuotaStorage, options?: { request?: HostRequestHandler }) {
  vi.resetModules()
  vi.stubGlobal('localStorage', storage)
  let sessionListener: ((hostId: string, change: HostSessionChange) => void) | null = null
  const requestMock = vi.fn<HostRequestHandler>(options?.request ?? (() => Promise.resolve([])))
  vi.stubGlobal('window', {
    kettu: {
      hosts: {
        onSession: (listener: (hostId: string, change: HostSessionChange) => void) => {
          sessionListener = listener
          return () => {
            if (sessionListener === listener) sessionListener = null
          }
        },
        request: requestMock,
        status: vi.fn(() =>
          Promise.resolve({
            self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
            hosts: [],
            plainTextKey: false,
            keyFailed: false,
          }),
        ),
      },
    },
  })
  const [
    { hostListed, hostListsFailed, initHostSessions, persistedSummary, subscribeHostLists },
    { useSessionsStore },
    { useProjectsStore },
    { useHostsStore },
    { useAgentsStore },
    { useAgentOptionsStore },
    { useArchivedStatsStore },
    hostRequests,
  ] = await Promise.all([
    import('./host-sessions'),
    import('@renderer/stores/sessions'),
    import('@renderer/stores/projects'),
    import('@renderer/stores/hosts'),
    import('@renderer/stores/agents'),
    import('@renderer/stores/agent-options'),
    import('@renderer/stores/archived-sessions'),
    import('@renderer/features/settings/host-requests'),
  ])
  const handlers = {
    event: vi.fn(),
    opened: vi.fn((hostId: string) => hostRequests.hostRequestsOpened(hostId)),
    closed: vi.fn((hostId: string) => hostRequests.hostRequestsClosed(hostId)),
    resync: vi.fn(),
  }
  return {
    hostListed,
    hostListsFailed,
    initHostSessions,
    persistedSummary,
    subscribeHostLists,
    useSessionsStore,
    useProjectsStore,
    useHostsStore,
    useAgentsStore,
    useAgentOptionsStore,
    useArchivedStatsStore,
    hostRequests,
    handlers,
    requestMock,
    emitSession: (hostId: string, change: HostSessionChange) => {
      if (!sessionListener) throw new Error('onSession listener was not registered')
      sessionListener(hostId, change)
    },
  }
}

async function flushSaveTimers(): Promise<void> {
  await vi.advanceTimersByTimeAsync(2_100)
}

describe('host-sessions per-host localStorage persistence and migration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('splits per-host cache keys and rewrites only dirty hosts while ignoring live-only fields', async () => {
    const storage = createQuotaStorage()
    const { initHostSessions, persistedSummary, useSessionsStore, useProjectsStore, handlers } =
      await setupModule(storage)
    initHostSessions(handlers)

    const sA = makeSummary(HOST_A, 's-a1')
    const sB = makeSummary(HOST_B, 's-b1')
    useSessionsStore.getState().upsertMany([sA, sB])
    useProjectsStore.getState().setAll([makeProject(HOST_A, 'pA')], HOST_A)
    useProjectsStore.getState().setAll([makeProject(HOST_B, 'pB')], HOST_B)

    await flushSaveTimers()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]')).toEqual([HOST_A, HOST_B])
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_A}`)).toBeTruthy()
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_B}`)).toBeTruthy()

    // Updating only HOST_A rewrites HOST_A without touching HOST_B or the index.
    storage.clearWrites()
    useSessionsStore.getState().upsertMany([makeSummary(HOST_A, 's-a1', { title: 'Renamed A' })])
    await flushSaveTimers()
    expect(storage.writes()).toEqual([`${CACHE_HOST_PREFIX}${HOST_A}`])

    // Live-only fields are stripped and must not trigger localStorage writes.
    storage.clearWrites()
    const withLive = makeSummary(HOST_A, 's-a1', {
      title: 'Renamed A',
      activity: { kind: 'tool', label: 'Running' } as never,
      phase: 'thinking',
      turnStartedAt: 9_999,
    })
    expect(persistedSummary(withLive).activity).toBeUndefined()
    expect(persistedSummary(withLive).phase).toBeUndefined()
    expect(persistedSummary(withLive).turnStartedAt).toBeUndefined()
    useSessionsStore.getState().upsertMany([withLive])
    await flushSaveTimers()
    expect(storage.writes()).toEqual([])
  })

  it('migrates legacy hosts.sessions into per-host keys and removes the legacy key', async () => {
    const storage = createQuotaStorage()
    const legacy = {
      [HOST_A]: {
        sessions: [makeSummary(HOST_A, 'leg-a')],
        projects: [makeProject(HOST_A, 'leg-a')],
      },
      [HOST_B]: {
        sessions: [makeSummary(HOST_B, 'leg-b')],
        projects: [makeProject(HOST_B, 'leg-b')],
      },
    }
    storage.setItem(LEGACY_CACHE_KEY, JSON.stringify(legacy))

    const { initHostSessions, useSessionsStore, useProjectsStore, handlers } =
      await setupModule(storage)
    initHostSessions(handlers)

    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual([
      `kettu-host:${HOST_A}:leg-a`,
      `kettu-host:${HOST_B}:leg-b`,
    ])
    expect(
      useProjectsStore
        .getState()
        .projects.map((p) => p.name)
        .sort(),
    ).toEqual(['leg-a', 'leg-b'])

    await flushSaveTimers()
    expect(storage.getItem(LEGACY_CACHE_KEY)).toBeNull()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]').sort()).toEqual([HOST_A, HOST_B])
    expect(
      JSON.parse(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_A}`) ?? '{}').sessions,
    ).toHaveLength(1)
    expect(
      JSON.parse(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_B}`) ?? '{}').sessions,
    ).toHaveLength(1)
  })

  it('recovers from QuotaExceededError during legacy migration by freeing legacy blob before retrying', async () => {
    const pad = 'x'.repeat(2_000)
    const legacy = {
      [HOST_A]: {
        sessions: [makeSummary(HOST_A, 'big-a', { title: pad })],
        projects: [makeProject(HOST_A, 'big-a')],
      },
      [HOST_B]: {
        sessions: [makeSummary(HOST_B, 'big-b', { title: pad })],
        projects: [makeProject(HOST_B, 'big-b')],
      },
    }
    const legacyRaw = JSON.stringify(legacy)
    // Allow ~1.4x the legacy payload: enough to hold the migrated per-host keys + index,
    // but too small to hold both legacy and both per-host keys simultaneously (~2x).
    const storage = createQuotaStorage(Math.floor(legacyRaw.length * 1.4))
    storage.setItem(LEGACY_CACHE_KEY, legacyRaw)

    const { initHostSessions, handlers } = await setupModule(storage)
    initHostSessions(handlers)
    await flushSaveTimers()

    expect(storage.getItem(LEGACY_CACHE_KEY)).toBeNull()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]').sort()).toEqual([HOST_A, HOST_B])
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_A}`)).toContain('big-a')
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_B}`)).toContain('big-b')

    // Subsequent launch reads every migrated host cleanly from the per-host cache.
    const next = await setupModule(storage)
    next.initHostSessions(next.handlers)
    expect(Object.keys(next.useSessionsStore.getState().byId).sort()).toEqual([
      `kettu-host:${HOST_A}:big-a`,
      `kettu-host:${HOST_B}:big-b`,
    ])
  })

  it('never writes a partial index and restores legacy hosts.sessions if migration retry still hits quota', async () => {
    const pad = 'y'.repeat(1_500)
    const legacy = {
      [HOST_A]: {
        sessions: [makeSummary(HOST_A, 'keep-a', { title: pad })],
        projects: [makeProject(HOST_A, 'keep-a')],
      },
      [HOST_B]: {
        sessions: [makeSummary(HOST_B, 'keep-b', { title: pad })],
        projects: [makeProject(HOST_B, 'keep-b')],
      },
    }
    const legacyRaw = JSON.stringify(legacy)
    const storage = createQuotaStorage()
    storage.setItem(LEGACY_CACHE_KEY, legacyRaw)
    // Simulate permanent quota failure on HOST_B even after freeing the legacy blob.
    storage.setFailKeys([`${CACHE_HOST_PREFIX}${HOST_B}`])

    const { initHostSessions, useSessionsStore, handlers } = await setupModule(storage)
    initHostSessions(handlers)
    await flushSaveTimers()

    // Index must NOT be written and legacy blob must be restored intact with zero data loss.
    expect(storage.getItem(CACHE_INDEX_KEY)).toBeNull()
    expect(storage.getItem(LEGACY_CACHE_KEY)).toBe(legacyRaw)
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_A}`)).toBeNull()
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_B}`)).toBeNull()

    // A restart still recovers both hosts from legacy.
    const restarted = await setupModule(storage)
    restarted.initHostSessions(restarted.handlers)
    expect(Object.keys(restarted.useSessionsStore.getState().byId).sort()).toEqual([
      `kettu-host:${HOST_A}:keep-a`,
      `kettu-host:${HOST_B}:keep-b`,
    ])

    // Once quota clears on the original session and another flush runs, failed hosts remain dirty and migrate.
    storage.setFailKeys([])
    useSessionsStore.getState().upsertMany([makeSummary(HOST_A, 'keep-a', { title: `${pad}!` })])
    await flushSaveTimers()
    expect(storage.getItem(LEGACY_CACHE_KEY)).toBeNull()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]').sort()).toEqual([HOST_A, HOST_B])
  })

  it('removes per-host cache entries and updates the index when a host is forgotten', async () => {
    const storage = createQuotaStorage()
    const { initHostSessions, useSessionsStore, useProjectsStore, useHostsStore, handlers } =
      await setupModule(storage)
    initHostSessions(handlers)

    useSessionsStore
      .getState()
      .upsertMany([makeSummary(HOST_A, 'rm-a'), makeSummary(HOST_B, 'rm-b')])
    useProjectsStore.getState().setAll([makeProject(HOST_A, 'rm-a')], HOST_A)
    useProjectsStore.getState().setAll([makeProject(HOST_B, 'rm-b')], HOST_B)
    await flushSaveTimers()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]').sort()).toEqual([HOST_A, HOST_B])

    // Reporting only HOST_A in known hosts forgets HOST_B and cleans up its storage key.
    useHostsStore.setState({
      status: {
        hosts: [
          {
            id: HOST_A,
            name: 'Host A',
            connection: { state: 'connected' },
          },
        ],
      } as never,
    })
    await flushSaveTimers()

    expect(handlers.closed).toHaveBeenCalledWith(HOST_B)
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_B}`)).toBeNull()
    expect(storage.getItem(`${CACHE_HOST_PREFIX}${HOST_A}`)).toBeTruthy()
    expect(JSON.parse(storage.getItem(CACHE_INDEX_KEY) ?? '[]')).toEqual([HOST_A])
  })
})

describe('host-sessions connection epoch and readLists failure guards', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function seedOnlineHost(
    useHostsStore: Awaited<ReturnType<typeof setupModule>>['useHostsStore'],
    hostId: string,
    features: string[] = ['archived-sessions-lazy'],
  ): void {
    useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: [
          {
            id: hostId,
            name: 'Remote Host',
            platform: 'linux',
            connection: { state: 'online', relay: 'self', features },
          },
        ],
      } as never,
    })
  }

  it('ignores stale in-flight readLists and prevents host-requests resurrection on open -> closed', async () => {
    const storage = createQuotaStorage()
    const sessionsReq = deferred<SessionSummary[]>()
    const statsReq = deferred<ArchivedSessionsStats>()
    const projectsReq = deferred<Project[]>()
    const noProjectReq = deferred<NoProject>()
    const groupsReq = deferred<ProjectGroup[]>()
    const agentsReq = deferred<AgentStatus[]>()
    const agentOptionsReq = deferred<AgentOptions[]>()

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        switch (method) {
          case 'sessions.list':
            return sessionsReq.promise
          case 'sessions.archivedStats':
            return statsReq.promise
          case 'projects.list':
            return projectsReq.promise
          case 'projects.noProject':
            return noProjectReq.promise
          case 'projects.groups':
            return groupsReq.promise
          case 'agents.list':
            return agentsReq.promise
          case 'agents.options':
            return agentOptionsReq.promise
          default:
            return Promise.resolve(undefined)
        }
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A)
    env.initHostSessions(env.handlers)

    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    // Connection drops before any initial list request finishes.
    env.emitSession(HOST_A, { kind: 'closed' })
    expect(env.handlers.closed).toHaveBeenCalledTimes(1)
    expect(env.handlers.closed).toHaveBeenCalledWith(HOST_A)

    // Stale responses resolve late after the disconnect.
    sessionsReq.resolve([makeRawSummary('stale-s1')])
    statsReq.resolve(makeArchivedStats(3))
    projectsReq.resolve([makeRawProject('stale-p1')])
    noProjectReq.resolve({ pinnedAt: 100 })
    groupsReq.resolve([{ id: 'g-stale', name: 'Stale', order: 0 }])
    agentsReq.resolve([makeAgent('Stale Codex')])
    agentOptionsReq.resolve([makeAgentOptions(100)])
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId['stale-s1']).toBeUndefined()
    expect(env.useProjectsStore.getState().projects).toEqual([])
    expect(env.useProjectsStore.getState().noProjects[HOST_A]).toBeUndefined()
    expect(env.useProjectsStore.getState().projectGroups[HOST_A]).toBeUndefined()
    expect(env.useArchivedStatsStore.getState().byHost[HOST_A]).toBeUndefined()
    expect(env.useAgentsStore.getState().hosts[HOST_A]).toBeUndefined()
    expect(env.useAgentOptionsStore.getState().hosts[HOST_A]).toBeUndefined()

    // Disconnected host must not be resurrected in host-requests' open set.
    const lateSubscriber = {
      discovery: vi.fn(),
      joined: vi.fn(),
      opened: vi.fn(),
      closed: vi.fn(),
    }
    const off = env.hostRequests.onHostRequests(lateSubscriber)
    expect(lateSubscriber.opened).not.toHaveBeenCalled()
    off()
  })

  it('prevents stale epoch from overwriting newer state or firing duplicate opened on open -> closed -> open', async () => {
    const storage = createQuotaStorage()
    const epoch1 = {
      sessions: deferred<SessionSummary[]>(),
      stats: deferred<ArchivedSessionsStats>(),
      projects: deferred<Project[]>(),
      noProject: deferred<NoProject>(),
      groups: deferred<ProjectGroup[]>(),
      agents: deferred<AgentStatus[]>(),
      agentOptions: deferred<AgentOptions[]>(),
    }
    const epoch2 = {
      sessions: deferred<SessionSummary[]>(),
      stats: deferred<ArchivedSessionsStats>(),
      projects: deferred<Project[]>(),
      noProject: deferred<NoProject>(),
      groups: deferred<ProjectGroup[]>(),
      agents: deferred<AgentStatus[]>(),
      agentOptions: deferred<AgentOptions[]>(),
    }
    const counts: Record<string, number> = {}
    const pick = <K extends keyof typeof epoch1>(key: K) => {
      const n = (counts[key] ?? 0) + 1
      counts[key] = n
      return (n === 1 ? epoch1[key] : epoch2[key]).promise
    }

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        switch (method) {
          case 'sessions.list':
            return pick('sessions')
          case 'sessions.archivedStats':
            return pick('stats')
          case 'projects.list':
            return pick('projects')
          case 'projects.noProject':
            return pick('noProject')
          case 'projects.groups':
            return pick('groups')
          case 'agents.list':
            return pick('agents')
          case 'agents.options':
            return pick('agentOptions')
          default:
            return Promise.resolve(undefined)
        }
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A)
    env.initHostSessions(env.handlers)

    // First connection opens, then flaps closed -> open before epoch 1 settles.
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()
    env.emitSession(HOST_A, { kind: 'closed' })
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    // Newer epoch completes first.
    epoch2.sessions.resolve([makeRawSummary('fresh-s')])
    epoch2.stats.resolve(makeArchivedStats(5))
    epoch2.projects.resolve([makeRawProject('fresh-p')])
    epoch2.noProject.resolve({ pinnedAt: 200 })
    epoch2.groups.resolve([{ id: 'g-fresh', name: 'Fresh', order: 0 }])
    epoch2.agents.resolve([makeAgent('Fresh Codex')])
    epoch2.agentOptions.resolve([makeAgentOptions(200)])
    await flushMicrotasks()

    expect(env.handlers.opened).toHaveBeenCalledTimes(1)
    expect(env.handlers.opened).toHaveBeenCalledWith(HOST_A)
    expect(env.hostListed(HOST_A)).toBe(true)
    expect(Object.keys(env.useSessionsStore.getState().byId)).toEqual([
      `kettu-host:${HOST_A}:fresh-s`,
    ])
    expect(env.useProjectsStore.getState().projects.map((p) => p.name)).toEqual(['fresh-p'])
    expect(env.useArchivedStatsStore.getState().byHost[HOST_A]?.total).toBe(5)
    expect(env.useAgentsStore.getState().hosts[HOST_A]?.byId.codex?.name).toBe('Fresh Codex')
    expect(env.useAgentOptionsStore.getState().hosts[HOST_A]?.codex?.observedAt).toBe(200)

    // Older epoch resolves out of order after epoch 2 already committed.
    epoch1.sessions.resolve([makeRawSummary('stale-s')])
    epoch1.stats.resolve(makeArchivedStats(99))
    epoch1.projects.resolve([makeRawProject('stale-p')])
    epoch1.noProject.resolve({ pinnedAt: 100 })
    epoch1.groups.resolve([{ id: 'g-stale', name: 'Stale', order: 0 }])
    epoch1.agents.resolve([makeAgent('Stale Codex')])
    epoch1.agentOptions.resolve([makeAgentOptions(100)])
    await flushMicrotasks()

    expect(env.handlers.opened).toHaveBeenCalledTimes(1)
    expect(Object.keys(env.useSessionsStore.getState().byId)).toEqual([
      `kettu-host:${HOST_A}:fresh-s`,
    ])
    expect(env.useProjectsStore.getState().projects.map((p) => p.name)).toEqual(['fresh-p'])
    expect(env.useProjectsStore.getState().noProjects[HOST_A]?.pinnedAt).toBe(200)
    expect(env.useProjectsStore.getState().projectGroups[HOST_A]?.map((g) => g.id)).toEqual([
      'g-fresh',
    ])
    expect(env.useArchivedStatsStore.getState().byHost[HOST_A]?.total).toBe(5)
    expect(env.useAgentsStore.getState().hosts[HOST_A]?.byId.codex?.name).toBe('Fresh Codex')
    expect(env.useAgentOptionsStore.getState().hosts[HOST_A]?.codex?.observedAt).toBe(200)
  })

  it('ignores an older epoch that resolves after a newer open started but before the newer epoch finishes', async () => {
    const storage = createQuotaStorage()
    const epoch1 = {
      sessions: deferred<SessionSummary[]>(),
      projects: deferred<Project[]>(),
    }
    const epoch2 = {
      sessions: deferred<SessionSummary[]>(),
      projects: deferred<Project[]>(),
    }
    let sessionCall = 0
    let projectCall = 0

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (method === 'sessions.list') {
          return (++sessionCall === 1 ? epoch1.sessions : epoch2.sessions).promise
        }
        if (method === 'projects.list') {
          return (++projectCall === 1 ? epoch1.projects : epoch2.projects).promise
        }
        if (method === 'projects.noProject') return Promise.resolve({ pinnedAt: null })
        if (method === 'projects.groups') return Promise.resolve([])
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A, [])
    env.initHostSessions(env.handlers)

    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()
    env.emitSession(HOST_A, { kind: 'closed' })
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    // Epoch 1 resolves while epoch 2 is still in flight.
    epoch1.sessions.resolve([makeRawSummary('stale-early')])
    epoch1.projects.resolve([makeRawProject('stale-early')])
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId).toEqual({})
    expect(env.useProjectsStore.getState().projects).toEqual([])

    // Epoch 2 now completes and opens the host exactly once with fresh lists.
    epoch2.sessions.resolve([makeRawSummary('live-s')])
    epoch2.projects.resolve([makeRawProject('live-p')])
    await flushMicrotasks()

    expect(env.handlers.opened).toHaveBeenCalledTimes(1)
    expect(env.handlers.opened).toHaveBeenCalledWith(HOST_A)
    expect(env.hostListed(HOST_A)).toBe(true)
    expect(Object.keys(env.useSessionsStore.getState().byId)).toEqual([
      `kettu-host:${HOST_A}:live-s`,
    ])
    expect(env.useProjectsStore.getState().projects.map((p) => p.name)).toEqual(['live-p'])
  })

  it('does not invoke handlers.opened or commit partial state when readLists fails with disconnect errors', async () => {
    const storage = createQuotaStorage()
    let attempt = 0

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (method === 'sessions.list') {
          if (attempt === 1) {
            return Promise.reject(codedError('host_restarted', 'The connection to the host ended'))
          }
          if (attempt === 2) return Promise.resolve([makeRawSummary('partial-s')])
          return Promise.resolve([makeRawSummary('ok-s')])
        }
        if (method === 'projects.list') {
          if (attempt === 2) {
            return Promise.reject(codedError('host_offline', 'The host is not connected'))
          }
          return Promise.resolve([makeRawProject('ok-p')])
        }
        if (method === 'projects.noProject') {
          if (attempt === 3) {
            return Promise.reject(codedError('host_restarted', 'The connection to the host ended'))
          }
          return Promise.reject(codedError('unknown_method', 'Unknown method'))
        }
        if (method === 'projects.groups') {
          return Promise.reject(codedError('unknown_method', 'Unknown method'))
        }
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A, [])
    env.initHostSessions(env.handlers)

    // Attempt 1: sessions.list rejects -> readLists fails without opening host or mutating projects.
    attempt = 1
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId).toEqual({})
    expect(env.useProjectsStore.getState().projects).toEqual([])
    expect(console.warn).toHaveBeenCalled()

    // Attempt 2: sessions.list resolves but projects.list rejects -> no partial sessions commit, no opened.
    attempt = 2
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId['partial-s']).toBeUndefined()
    expect(env.useProjectsStore.getState().projects).toEqual([])

    // Attempt 3: optional projects.noProject fails with disconnect code -> propagates as readLists failure.
    attempt = 3
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId).toEqual({})

    // Attempt 4: legacy host returns unknown_method for optional calls -> succeeds and opens once.
    attempt = 4
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).toHaveBeenCalledTimes(1)
    expect(env.handlers.opened).toHaveBeenCalledWith(HOST_A)
    expect(env.hostListed(HOST_A)).toBe(true)
    expect(Object.keys(env.useSessionsStore.getState().byId)).toEqual([`kettu-host:${HOST_A}:ok-s`])
    expect(env.useProjectsStore.getState().projects.map((p) => p.name)).toEqual(['ok-p'])
  })

  it('invalidates in-flight readLists when a host is forgotten/removed before lists settle', async () => {
    const storage = createQuotaStorage()
    const sessionsReq = deferred<SessionSummary[]>()
    const projectsReq = deferred<Project[]>()

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (method === 'sessions.list') return sessionsReq.promise
        if (method === 'projects.list') return projectsReq.promise
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A, [])
    env.initHostSessions(env.handlers)

    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    // Host is removed before its open readLists completes.
    env.useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: [
          {
            id: HOST_A,
            name: 'Removed Host',
            platform: 'linux',
            connection: { state: 'stopped', reason: 'removed' },
          },
        ],
      } as never,
    })
    expect(env.handlers.closed).toHaveBeenCalledWith(HOST_A)

    sessionsReq.resolve([makeRawSummary('ghost-s')])
    projectsReq.resolve([makeRawProject('ghost-p')])
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId['ghost-s']).toBeUndefined()
    expect(env.useProjectsStore.getState().projects).toEqual([])
  })

  it('propagates disconnect errors from sessions.archivedStats without opening the host', async () => {
    const storage = createQuotaStorage()
    let failDisconnect = true

    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (method === 'sessions.list') return Promise.resolve([makeRawSummary('lazy-s')])
        if (method === 'sessions.archivedStats') {
          return failDisconnect
            ? Promise.reject(codedError('host_restarted', 'The connection to the host ended'))
            : Promise.reject(codedError('internal', 'Transient stats error'))
        }
        if (method === 'projects.list') return Promise.resolve([makeRawProject('lazy-p')])
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A)
    env.initHostSessions(env.handlers)

    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).not.toHaveBeenCalled()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.useSessionsStore.getState().byId['lazy-s']).toBeUndefined()
    expect(env.useProjectsStore.getState().projects).toEqual([])

    // Non-disconnect stats failures degrade gracefully and still open the host.
    failDisconnect = false
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()

    expect(env.handlers.opened).toHaveBeenCalledTimes(1)
    expect(env.handlers.opened).toHaveBeenCalledWith(HOST_A)
    expect(env.hostListed(HOST_A)).toBe(true)
    expect(Object.keys(env.useSessionsStore.getState().byId)).toEqual([
      `kettu-host:${HOST_A}:lazy-s`,
    ])
  })

  it('notifies host-list subscribers only after sessions byId is flushed and tracks sync failures', async () => {
    const storage = createQuotaStorage()
    let failRead = true
    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (failRead) return Promise.reject(codedError('internal', 'temporary failure'))
        if (method === 'sessions.list') return Promise.resolve([makeRawSummary('synced-s')])
        if (method === 'projects.list') return Promise.resolve([makeRawProject('synced-p')])
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A, [])
    env.initHostSessions(env.handlers)

    const observed: Array<{
      hostId: string
      listed: boolean
      failed: boolean
      hasSession: boolean
      hasProject: boolean
    }> = []
    const unsubscribe = env.subscribeHostLists((hostId) => {
      observed.push({
        hostId,
        listed: env.hostListed(hostId),
        failed: env.hostListsFailed(hostId),
        hasSession: Boolean(env.useSessionsStore.getState().byId[`kettu-host:${HOST_A}:synced-s`]),
        hasProject: env.useProjectsStore.getState().projects.some((p) => p.name === 'synced-p'),
      })
    })

    // First attempt fails -> hostListsFailed flips true without marking hostListed.
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()
    expect(env.hostListed(HOST_A)).toBe(false)
    expect(env.hostListsFailed(HOST_A)).toBe(true)
    expect(observed.at(-1)).toEqual({
      hostId: HOST_A,
      listed: false,
      failed: true,
      hasSession: false,
      hasProject: false,
    })

    // Second attempt succeeds -> when listed notification fires, both sessions and projects are committed.
    failRead = false
    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()
    expect(env.hostListed(HOST_A)).toBe(true)
    expect(env.hostListsFailed(HOST_A)).toBe(false)
    expect(observed.at(-1)).toEqual({
      hostId: HOST_A,
      listed: true,
      failed: false,
      hasSession: true,
      hasProject: true,
    })
    unsubscribe()
  })

  it('hydrates remote host agentOrder on open so remote menus follow remote order before Settings opens (#6455)', async () => {
    const storage = createQuotaStorage()
    const env = await setupModule(storage, {
      request: (_hostId, method) => {
        if (method === 'agents.list') {
          return Promise.resolve([
            { id: 'claude-code', harnessId: 'claude-code', name: 'Claude Code' } as AgentStatus,
            { id: 'codex', harnessId: 'codex', name: 'Codex' } as AgentStatus,
            { id: 'pi', harnessId: 'pi', name: 'Pi' } as AgentStatus,
            {
              id: 'antigravity~work',
              harnessId: 'antigravity',
              name: 'Antigravity Work',
            } as unknown as AgentStatus,
          ])
        }
        if (method === 'settings.get') {
          return Promise.resolve({ agentOrder: ['antigravity~work', 'pi', 'codex'] })
        }
        return Promise.resolve([])
      },
    })
    seedOnlineHost(env.useHostsStore, HOST_A, [])
    env.initHostSessions(env.handlers)

    env.emitSession(HOST_A, { kind: 'open' })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(env.useAgentsStore.getState().hosts[HOST_A]?.order).toEqual([
      'antigravity~work',
      'pi',
      'codex',
      'claude-code',
    ])
  })

  it('isolates identical sessionIds across two paired remote peers and local simultaneously (#11158)', async () => {
    const storage = createQuotaStorage()
    const env = await setupModule(storage, {
      request: (hostId, method) => {
        if (method === 'sessions.list') {
          const label = hostId === HOST_A ? 'From Host A' : 'From Host B'
          const projectPath = hostId === HOST_A ? '/repo/a' : '/repo/b'
          return Promise.resolve([
            makeRawSummary('shared-parent', { projectPath, title: `Parent ${label}` }),
            makeRawSummary('shared-child', {
              projectPath,
              parentId: 'shared-parent',
              title: `Child ${label}`,
            }),
          ])
        }
        if (method === 'projects.list') {
          return Promise.resolve([makeRawProject(hostId === HOST_A ? 'proj-a' : 'proj-b')])
        }
        return Promise.resolve([])
      },
    })
    env.useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: [
          {
            id: HOST_A,
            name: 'Peer A',
            platform: 'linux',
            connection: { state: 'online', relay: 'self', features: [] },
          },
          {
            id: HOST_B,
            name: 'Peer B',
            platform: 'darwin',
            connection: { state: 'online', relay: 'self', features: [] },
          },
        ],
      } as never,
    })

    // Seed a local session with the exact same bare IDs as both remote peers.
    env.useSessionsStore.getState().setAll(
      [
        makeRawSummary('shared-parent', { projectPath: '/repo/local', title: 'Parent Local' }),
        makeRawSummary('shared-child', {
          projectPath: '/repo/local',
          parentId: 'shared-parent',
          title: 'Child Local',
        }),
      ],
      null,
    )
    await flushMicrotasks()

    env.initHostSessions(env.handlers)
    // Open both peers in the same microtask to exercise concurrent setAll flushing.
    env.emitSession(HOST_A, { kind: 'open' })
    env.emitSession(HOST_B, { kind: 'open' })
    await flushMicrotasks()
    await flushMicrotasks()

    const byId = env.useSessionsStore.getState().byId
    const keyAParent = `kettu-host:${HOST_A}:shared-parent`
    const keyAChild = `kettu-host:${HOST_A}:shared-child`
    const keyBParent = `kettu-host:${HOST_B}:shared-parent`
    const keyBChild = `kettu-host:${HOST_B}:shared-child`

    expect(byId['shared-parent']?.title).toBe('Parent Local')
    expect(byId['shared-child']?.parentId).toBe('shared-parent')
    expect(byId[keyAParent]?.title).toBe('Parent From Host A')
    expect(byId[keyAChild]?.parentId).toBe(keyAParent)
    expect(byId[keyBParent]?.title).toBe('Parent From Host B')
    expect(byId[keyBChild]?.parentId).toBe(keyBParent)

    // Removing Peer A must leave Peer B and Local completely intact.
    env.useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: [
          {
            id: HOST_A,
            name: 'Peer A',
            platform: 'linux',
            connection: { state: 'stopped', reason: 'removed' },
          },
          {
            id: HOST_B,
            name: 'Peer B',
            platform: 'darwin',
            connection: { state: 'online', relay: 'self', features: [] },
          },
        ],
      } as never,
    })
    await flushMicrotasks()

    const afterRemove = env.useSessionsStore.getState().byId
    expect(afterRemove[keyAParent]).toBeUndefined()
    expect(afterRemove[keyAChild]).toBeUndefined()
    expect(afterRemove[keyBParent]?.title).toBe('Parent From Host B')
    expect(afterRemove[keyBChild]?.parentId).toBe(keyBParent)
    expect(afterRemove['shared-parent']?.title).toBe('Parent Local')
  })

  it('keeps thread replicas and outbound RPCs isolated when two peers share a sessionId (#11158)', async () => {
    const storage = createQuotaStorage()
    const sentRequests: Array<{ hostId: string; method: string; params: unknown }> = []
    const env = await setupModule(storage, {
      request: (hostId, method, params) => {
        sentRequests.push({ hostId, method, params })
        if (method === 'sessions.list') {
          const projectPath = hostId === HOST_A ? '/repo/a' : '/repo/b'
          return Promise.resolve([
            makeRawSummary('same-uuid', {
              projectPath,
              title: hostId === HOST_A ? 'Session on A' : 'Session on B',
            }),
          ])
        }
        if (method === 'sessions.open') {
          const projectPath = hostId === HOST_A ? '/repo/a' : '/repo/b'
          return Promise.resolve({
            session: makeRawSummary('same-uuid', {
              projectPath,
              title: hostId === HOST_A ? 'Session on A' : 'Session on B',
            }),
            entries: [
              {
                kind: 'user',
                id: 'u-1',
                content: [{ type: 'text', text: hostId === HOST_A ? 'hello A' : 'hello B' }],
                at: 100,
              },
            ],
            seq: 1,
            older: null,
            plan: null,
          })
        }
        if (method === 'projects.list') return Promise.resolve([])
        return Promise.resolve(undefined)
      },
    })
    env.useHostsStore.setState({
      status: {
        self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
        hosts: [
          {
            id: HOST_A,
            name: 'Peer A',
            platform: 'linux',
            connection: { state: 'online', relay: 'self', features: [] },
          },
          {
            id: HOST_B,
            name: 'Peer B',
            platform: 'darwin',
            connection: { state: 'online', relay: 'self', features: [] },
          },
        ],
      } as never,
    })

    const { host } = await import('@renderer/lib/host')
    const { focusSession, receiveBatch, useThreadsStore } = await import('@renderer/stores/threads')

    env.initHostSessions({
      ...env.handlers,
      event: (_hostId, event) => {
        if (event.type === 'session.patches') {
          receiveBatch(event.batch)
        }
      },
    })
    env.emitSession(HOST_A, { kind: 'open' })
    env.emitSession(HOST_B, { kind: 'open' })
    await flushMicrotasks()
    await flushMicrotasks()

    const keyA = `kettu-host:${HOST_A}:same-uuid`
    const keyB = `kettu-host:${HOST_B}:same-uuid`

    // Open both sessions simultaneously through focusSession (exercises real threads.ts pipeline).
    await focusSession(keyA)
    await focusSession(keyB)

    // Wire requests stripped kettu-host:<hostId>: and hit each peer with raw 'same-uuid'.
    const openCalls = sentRequests.filter((r) => r.method === 'sessions.open')
    expect(openCalls).toEqual([
      { hostId: HOST_A, method: 'sessions.open', params: { sessionId: 'same-uuid' } },
      { hostId: HOST_B, method: 'sessions.open', params: { sessionId: 'same-uuid' } },
    ])

    // Live patches for Peer A must only update Peer A's replica, leaving Peer B untouched.
    env.emitSession(HOST_A, {
      kind: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 'same-uuid',
          seq: 2,
          patches: [
            {
              op: 'entry.add',
              entry: { kind: 'agent', id: 'a-1', markdown: 'Reply from A', at: 200 },
            },
          ],
        },
      } as never,
    })

    const replicaA = useThreadsStore.getState().replicas[keyA]?.state
    const replicaB = useThreadsStore.getState().replicas[keyB]?.state
    expect(replicaA?.order).toEqual(['u-1', 'a-1'])
    expect(replicaB?.order).toEqual(['u-1'])

    // Sending a prompt to keyB goes strictly to HOST_B with raw 'same-uuid'.
    sentRequests.length = 0
    await host('sessions.prompt', {
      sessionId: keyB,
      content: [{ type: 'text', text: 'follow-up B' }],
    })
    expect(sentRequests).toEqual([
      {
        hostId: HOST_B,
        method: 'sessions.prompt',
        params: { sessionId: 'same-uuid', content: [{ type: 'text', text: 'follow-up B' }] },
      },
    ])
  })
})

describe("another host's model providers (#9267)", () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const theirs = {
    'claude-code': { bindings: [{ providerId: 'relay' }], officialDisabled: true },
  }
  const providers = [{ id: 'relay', name: 'Relay', models: [] }]

  async function setup(request: HostRequestHandler) {
    await setupModule(createQuotaStorage(), { request })
    const store = await import('@renderer/stores/agent-providers')
    return { ...store, state: () => store.getHostProviderState(HOST_A) }
  }

  it('never counts a failed read as an answer, and reads again once the host is back', async () => {
    let online = false
    const env = await setup((_hostId, method) => {
      if (!online) return Promise.reject(codedError('host_offline', 'Not connected'))
      return Promise.resolve(method === 'providers.list' ? providers : theirs)
    })

    await env.loadHostModelProviders(HOST_A)
    expect(env.state()).toMatchObject({ loaded: false, loading: false, unsupported: false })
    expect(env.state()?.error).toBeTruthy()

    online = true
    await env.agentProvidersHostOpened(HOST_A)
    expect(env.state()).toMatchObject({ loaded: true, error: null, configs: theirs, providers })
  })

  it('tells an older host that lacks the call from one that could not be reached', async () => {
    const env = await setup((_hostId, method) =>
      method === 'providers.list'
        ? Promise.resolve(providers)
        : Promise.reject(codedError('unknown_method', 'Unknown method')),
    )
    await env.loadHostModelProviders(HOST_A)
    expect(env.state()).toMatchObject({ loaded: false, unsupported: true })
  })

  it('counts an answer it cannot read as a failed read instead of waiting for good', async () => {
    const env = await setup(() => Promise.resolve(null))
    await env.loadHostModelProviders(HOST_A)
    expect(env.state()).toMatchObject({ loaded: false, loading: false })
    expect(env.state()?.error).toBeTruthy()
  })

  it('drops the late reply of a connection the host has since replaced', async () => {
    const late = deferred<unknown>()
    let reads = 0
    const env = await setup((_hostId, method) => {
      if (method === 'providers.list') return Promise.resolve(providers)
      reads += 1
      return reads === 1 ? late.promise : Promise.resolve(theirs)
    })
    const first = env.loadHostModelProviders(HOST_A)
    await env.agentProvidersHostOpened(HOST_A)
    late.reject(codedError('host_restarted', 'Gone'))
    await first
    expect(env.state()).toMatchObject({ loaded: true, error: null, configs: theirs })
  })

  it('keeps what the host has when a change was sent before its first answer', async () => {
    const saved = deferred<unknown>()
    const env = await setup((_hostId, method) => {
      if (method === 'providers.list') return Promise.resolve(providers)
      if (method === 'agentProviders.listAll') return Promise.resolve(theirs)
      return saved.promise
    })
    const remembered = env.rememberAgentModelSelection(HOST_A, 'claude-code', { kind: 'official' })
    expect(env.state()?.loaded ?? false).toBe(false)
    expect(env.state()?.configs['claude-code']).toBeUndefined()

    await env.loadHostModelProviders(HOST_A)
    expect(env.state()?.configs['claude-code']).toMatchObject(theirs['claude-code'])

    saved.reject(codedError('timeout', 'No answer'))
    await remembered
    expect(env.state()?.configs['claude-code']).toEqual(theirs['claude-code'])
  })
})

describe('web page-visibility focus guards and bootstrap Bot focus sync (#14144)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('ignores programmatic focus/focusin while document.hidden is true and clears blur only when visible', async () => {
    vi.resetModules()
    const winListeners = new Map<string, Set<() => void>>()
    const docListeners = new Map<string, Set<() => void>>()
    const attrs = new Set<string>()
    let hidden = false
    let focused = true

    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => winListeners.get(type)?.delete(fn),
    })
    vi.stubGlobal('document', {
      get hidden() {
        return hidden
      },
      activeElement: { tagName: 'DIV' },
      hasFocus: () => focused,
      documentElement: {
        dataset: {},
        hasAttribute: (name: string) => attrs.has(name),
        toggleAttribute: (name: string, force?: boolean) => {
          const on = force ?? !attrs.has(name)
          if (on) attrs.add(name)
          else attrs.delete(name)
          return on
        },
      },
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => docListeners.get(type)?.delete(fn),
    })

    const pv = await import('@renderer/lib/page-visibility')
    const stop = pv.followWindowFocus()
    try {
      expect(pv.isWindowUnfocused()).toBe(false)

      // Tab hides while a blur timer is queued -> immediately reports unfocused and timer cannot clear it.
      for (const fn of winListeners.get('blur') ?? []) fn()
      hidden = true
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      expect(pv.isWindowUnfocused()).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(pv.isWindowUnfocused()).toBe(true)

      // Programmatic `.focus()` (`focusin` / `focus`) while `document.hidden === true` must NOT flip unfocused to false.
      for (const fn of docListeners.get('focusin') ?? []) fn()
      for (const fn of winListeners.get('focus') ?? []) fn()
      expect(pv.isWindowUnfocused()).toBe(true)

      // Becoming visible again with document focus clears unfocused state.
      hidden = false
      focused = true
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      expect(pv.isWindowUnfocused()).toBe(false)
    } finally {
      stop()
    }
  })

  it('replays an explicit chatless Bot opening on refocus when blur superseded its queued send, while keeping unfocused updates passive', async () => {
    vi.resetModules()
    const storage = createQuotaStorage()
    vi.stubGlobal('localStorage', storage)
    let stallFirstBotShow: Promise<void> | null = null
    let releaseStall!: () => void
    let failNextFocusShow = false
    const localCalls: Array<{ method: string; params: unknown }> = []
    vi.stubGlobal('window', {
      addEventListener: () => {},
      removeEventListener: () => {},
      kettu: {
        client: 'desktop',
        agents: {
          request: vi.fn(async (method: string, params?: unknown) => {
            if (method === 'sessions.show' || method === 'bots.show') {
              localCalls.push({ method, params })
              if (
                method === 'sessions.show' &&
                failNextFocusShow &&
                (params as { focused?: boolean })?.focused === true
              ) {
                failNextFocusShow = false
                throw new Error('focus sync failed')
              }
              if (
                method === 'bots.show' &&
                (params as { botId?: string })?.botId === 'bot-x' &&
                stallFirstBotShow
              ) {
                await stallFirstBotShow
              }
            }
            return undefined
          }),
        },
        hosts: {
          request: vi.fn(async () => undefined),
        },
      },
    })
    vi.stubGlobal('document', {
      hidden: false,
      activeElement: null,
      hasFocus: () => true,
      documentElement: {
        dataset: {},
        hasAttribute: () => false,
        toggleAttribute: () => false,
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    })

    const [{ showFront }, { setWindowBlurred }, { useBotsStore }, { useViewStore }] =
      await Promise.all([
        import('@renderer/app/bootstrap'),
        import('@renderer/lib/page-visibility'),
        import('@renderer/stores/bots'),
        import('@renderer/stores/view'),
      ])

    useBotsStore.setState({
      byId: {
        'bot-x': { id: 'bot-x', name: 'Bot X', handle: 'bot-x', mainSessionId: null } as never,
        'bot-a': { id: 'bot-a', name: 'Bot A', handle: 'bot-a', mainSessionId: null } as never,
      },
      homes: { 'bot-x': null, 'bot-a': null },
      chatShown: {},
    })

    stallFirstBotShow = new Promise<void>((resolve) => {
      releaseStall = resolve
    })

    // 1. Actively open chatless Bot X while stalling its `bots.show` request on the host queue.
    useViewStore.setState({ main: { kind: 'bot', botId: 'bot-x' } as never })
    showFront()
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'bots.show',
        params: { botId: 'bot-x', opened: true },
      })
    })

    // 2. Select chatless Bot A while focused; its `bots.show(..., { opened: true })` queues behind Bot X.
    useViewStore.setState({ main: { kind: 'bot', botId: 'bot-a' } as never })
    showFront()

    // 3. Blur before Bot A's queued request runs; unfocused updates remain passive and downgrade the queued send.
    setWindowBlurred(true)
    showFront()
    showFront()

    stallFirstBotShow = null
    releaseStall()
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'bots.show',
        params: { botId: 'bot-a', opened: false },
      })
    })
    expect(localCalls).not.toContainEqual({
      method: 'bots.show',
      params: { botId: 'bot-a', opened: true },
    })

    // 4. If `sessions.show(focused: true)` fails while `bots.show(bot-a, opened: true)` succeeds,
    // `pendingBotOpen` is retained until focus sync AND `bots.show` both succeed together.
    localCalls.length = 0
    failNextFocusShow = true
    setWindowBlurred(false)
    showFront()
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'bots.show',
        params: { botId: 'bot-a', opened: true },
      })
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    localCalls.length = 0
    showFront()
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'bots.show',
        params: { botId: 'bot-a', opened: true },
      })
    })

    localCalls.length = 0
    showFront(true)
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'bots.show',
        params: { botId: 'bot-a', opened: false },
      })
    })
  })

  it('does not overwrite an unprobed local Bot chat with an empty sessions.show when paired remote hosts exist', async () => {
    vi.resetModules()
    const storage = createQuotaStorage()
    vi.stubGlobal('localStorage', storage)
    let releaseProbe!: (value: { summary: { id: string } }) => void
    const probeGate = new Promise<{ summary: { id: string } }>((resolve) => {
      releaseProbe = resolve
    })
    const localCalls: Array<{ method: string; params: unknown }> = []
    vi.stubGlobal('window', {
      addEventListener: () => {},
      removeEventListener: () => {},
      kettu: {
        client: 'desktop',
        agents: {
          request: vi.fn(async (method: string, params?: unknown) => {
            localCalls.push({ method, params })
            if (method === 'sessions.summary') return probeGate
            return undefined
          }),
        },
        hosts: {
          request: vi.fn(async () => undefined),
        },
      },
    })
    vi.stubGlobal('document', {
      hidden: false,
      activeElement: null,
      hasFocus: () => true,
      documentElement: {
        dataset: {},
        hasAttribute: () => false,
        toggleAttribute: () => false,
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    })

    const [{ showFront }, { followPairedRemoteHosts }, { useBotsStore }, { useViewStore }] =
      await Promise.all([
        import('@renderer/app/bootstrap'),
        import('@renderer/lib/host'),
        import('@renderer/stores/bots'),
        import('@renderer/stores/view'),
      ])

    followPairedRemoteHosts(() => true)
    useBotsStore.setState({
      byId: {
        'bot-local': {
          id: 'bot-local',
          name: 'Local Bot',
          handle: 'bot-local',
          mainSessionId: 'unprobed-bot-chat',
          unread: true,
        } as never,
      },
      homes: { 'bot-local': null },
      chatShown: {},
    })
    useViewStore.setState({ main: { kind: 'bot', botId: 'bot-local' } as never })

    showFront()
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'sessions.summary',
        params: { sessionId: 'unprobed-bot-chat' },
      })
    })
    // A second non-forced sync while the bare session probe is still in flight (`!sentSessions`)
    // must not queue an empty/truncated `sessions.show([])` either.
    useBotsStore.setState((s) => ({
      byId: {
        ...s.byId,
        'bot-local': { ...s.byId['bot-local']!, unread: false } as never,
      },
    }))
    showFront()

    releaseProbe({ summary: { id: 'unprobed-bot-chat' } })
    await vi.waitFor(() => {
      expect(localCalls).toContainEqual({
        method: 'sessions.show',
        params: {
          sessionIds: ['unprobed-bot-chat'],
          reminders: true,
          focused: true,
          opened: ['unprobed-bot-chat'],
        },
      })
    })
    const showCalls = localCalls.filter((c) => c.method === 'sessions.show')
    expect(showCalls).toHaveLength(1)
    expect(showCalls[0]!.params).toMatchObject({ sessionIds: ['unprobed-bot-chat'] })
  })
})
