import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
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

async function setupModule(storage: QuotaStorage) {
  vi.resetModules()
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', {
    kettu: {
      hosts: {
        onSession: () => () => {},
      },
    },
  })
  const [
    { initHostSessions, persistedSummary },
    { useSessionsStore },
    { useProjectsStore },
    { useHostsStore },
  ] = await Promise.all([
    import('./host-sessions'),
    import('@renderer/stores/sessions'),
    import('@renderer/stores/projects'),
    import('@renderer/stores/hosts'),
  ])
  const handlers = {
    event: vi.fn(),
    opened: vi.fn(),
    closed: vi.fn(),
    resync: vi.fn(),
  }
  return {
    initHostSessions,
    persistedSummary,
    useSessionsStore,
    useProjectsStore,
    useHostsStore,
    handlers,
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

    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual(['leg-a', 'leg-b'])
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
    expect(Object.keys(next.useSessionsStore.getState().byId).sort()).toEqual(['big-a', 'big-b'])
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
      'keep-a',
      'keep-b',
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
