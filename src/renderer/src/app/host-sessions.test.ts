import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { onHost } from '@renderer/lib/host-paths'

const HOST_A = 'a'.repeat(32)

function makeSummary(
  id: string,
  projectPath: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath,
    acpSessionId: null,
    status: 'running',
    title: id,
    createdAt: 1,
    updatedAt: 100,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: false,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: 'main',
    pr: null,
    cache: { lastRequestAt: 100, ttl: 300_000 },
    model: 'claude-sonnet-4-6',
    ...overrides,
  }
}

describe('host-sessions persistence efficiency', () => {
  const storage = new Map<string, string>()
  let setItemSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    storage.clear()
    setItemSpy = vi.fn((key: string, value: string) => {
      storage.set(key, value)
    })
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: setItemSpy,
      removeItem: (key: string) => {
        storage.delete(key)
      },
    })
    vi.stubGlobal('window', {
      kettu: {
        hosts: {
          onSession: () => () => {},
        },
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('serializes once per save and skips localStorage writes for volatile activity churn', async () => {
    const { initHostSessions, persistedSummary } = await import('./host-sessions')
    const { useSessionsStore } = await import('@renderer/stores/sessions')
    const { useProjectsStore } = await import('@renderer/stores/projects')

    useSessionsStore.setState({ byId: {}, loaded: true, error: null })
    useProjectsStore.setState({ projects: [], loaded: true, error: null })

    initHostSessions({
      event: () => {},
      opened: () => {},
      closed: () => {},
      resync: () => {},
    })

    const stringifySpy = vi.spyOn(JSON, 'stringify')

    // 1. Persisted remote session change writes once with a single JSON.stringify call.
    const remote = makeSummary('s-remote', onHost(HOST_A, '/work/app'), {
      phase: 'thinking',
      turnStartedAt: 1000,
      activity: {
        entryId: 't1',
        toolKind: 'read',
        title: 'Read a.ts',
        detail: 'a.ts',
        startedAt: 1000,
      },
      plan: { done: 0, total: 2, current: { index: 0, text: 'Step 1' } },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    useSessionsStore.getState().upsert(remote)
    vi.advanceTimersByTime(2_100)

    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(stringifySpy).toHaveBeenCalledTimes(1)

    // Stored snapshot omits transient live-only activity fields.
    const stored = JSON.parse(storage.get('hosts.sessions')!)
    expect(stored[HOST_A].sessions).toEqual([persistedSummary(remote)])
    expect(stored[HOST_A].sessions[0]).not.toHaveProperty('activity')
    expect(stored[HOST_A].sessions[0]).not.toHaveProperty('phase')
    expect(stored[HOST_A].sessions[0]).not.toHaveProperty('plan')
    expect(stored[HOST_A].sessions[0]).not.toHaveProperty('turnStartedAt')
    expect(stored[HOST_A].sessions[0]).not.toHaveProperty('stillRunning')

    // 2. Repeated volatile activity/phase/plan/stillRunning updates do not schedule saves or stringify.
    setItemSpy.mockClear()
    stringifySpy.mockClear()
    for (let i = 0; i < 5; i++) {
      useSessionsStore.getState().upsert({
        ...remote,
        phase: i % 2 === 0 ? 'execute' : 'writing',
        turnStartedAt: 2000 + i,
        activity: {
          entryId: `t-${i}`,
          toolKind: 'execute',
          title: `Cmd ${i}`,
          detail: `cmd-${i}`,
          startedAt: 2000 + i,
        },
        plan: { done: i, total: 5, current: { index: i, text: `Step ${i}` } },
        stillRunning: { commands: i, subagents: 1, reportsBack: true },
      })
      vi.advanceTimersByTime(2_500)
    }
    expect(setItemSpy).toHaveBeenCalledTimes(0)
    expect(stringifySpy).toHaveBeenCalledTimes(0)

    // 3. Local-only session updates do not schedule remote host saves.
    useSessionsStore.getState().upsert(makeSummary('s-local', '/local/app'))
    vi.advanceTimersByTime(2_500)
    expect(setItemSpy).toHaveBeenCalledTimes(0)
    expect(stringifySpy).toHaveBeenCalledTimes(0)

    // 4. Genuine persisted field changes (title/status) save once with one JSON.stringify.
    useSessionsStore.getState().upsert({ ...remote, title: 'Renamed', status: 'ready' })
    vi.advanceTimersByTime(2_100)
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(storage.get('hosts.sessions')!)[HOST_A].sessions[0].title).toBe('Renamed')
  })
})
