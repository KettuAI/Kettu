// Verifies RoutinesStore host-aware cancelRun and runNow routing across local and remote hosts.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoutineRun, RoutineView } from '@shared/routines'

const { hostMock, hostAtMock, routineHosts } = vi.hoisted(() => ({
  hostMock: vi.fn<(method: string, params: unknown) => Promise<unknown>>(),
  hostAtMock: vi.fn<(hostId: string | null, method: string, params: unknown) => Promise<unknown>>(),
  routineHosts: new Map<string, string>(),
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params: unknown) => hostMock(method, params),
  hostAt: (hostId: string | null, method: string, params: unknown) =>
    hostAtMock(hostId, method, params),
  routineHost: (id: string) => routineHosts.get(id) ?? null,
  learnRoutineHost: (id: string, hostId: string | null) => {
    if (hostId === null) routineHosts.delete(id)
    else routineHosts.set(id, hostId)
    return true
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { useRoutinesStore } from './routines'

function makeRoutine(id: string): RoutineView {
  return {
    id,
    name: 'Nightly sweep',
    prompt: 'Run tests',
    agentId: 'claude-code',
    projectPath: '/repo',
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 100,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    checkedThrough: 1,
    state: 'on',
    nextRunAt: null,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    sessions: 0,
  }
}

function makeRun(routineId: string, id: string): RoutineRun {
  return {
    id,
    routineId,
    trigger: 'manual',
    scheduledFor: null,
    count: 1,
    status: 'running',
    reason: null,
    sessionId: 'sess-1',
    startedAt: 1000,
    endedAt: null,
    workingMs: 0,
    stopReason: null,
    error: null,
    output: null,
    usage: null,
    changedFiles: [],
    seen: false,
  }
}

describe('useRoutinesStore', () => {
  beforeEach(() => {
    hostMock.mockReset()
    hostAtMock.mockReset()
    routineHosts.clear()
    useRoutinesStore.setState({
      byId: {},
      order: [],
      loaded: false,
      problem: null,
      error: null,
      others: {},
      runs: {},
      ending: null,
    })
  })

  it('routes cancelRun to the local host for local routines and the owning remote host for remote routines', async () => {
    hostAtMock.mockResolvedValue(undefined)
    useRoutinesStore.getState().receive(makeRoutine('r-111111111111'), null)
    useRoutinesStore.getState().receive(makeRoutine('r-222222222222'), 'host-remote-1')

    await useRoutinesStore.getState().cancelRun('r-111111111111', 'run-local')
    await useRoutinesStore.getState().cancelRun('r-222222222222', 'run-remote')

    expect(hostAtMock).toHaveBeenNthCalledWith(1, null, 'routines.cancelRun', {
      runId: 'run-local',
    })
    expect(hostAtMock).toHaveBeenNthCalledWith(2, 'host-remote-1', 'routines.cancelRun', {
      runId: 'run-remote',
    })
  })

  it('records activeRun immediately when runNow starts a remote routine', async () => {
    const routineId = 'r-333333333333'
    const run = makeRun(routineId, 'run-remote-start')
    hostMock.mockResolvedValue(run)
    useRoutinesStore.getState().receive(makeRoutine(routineId), 'host-remote-2')

    await useRoutinesStore.getState().runNow(routineId)

    expect(hostMock).toHaveBeenCalledWith('routines.runNow', { routineId })
    expect(useRoutinesStore.getState().byId[routineId]?.activeRun?.id).toBe('run-remote-start')
  })
})
