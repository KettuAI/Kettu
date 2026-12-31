import { describe, expect, it } from 'vitest'
import type { RoutineView } from './routines'
import { filterOnlineRoutines, strongestSignal } from './routine-signal'

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-000000000001',
    name: 'Daily check',
    prompt: 'Check status',
    agentId: 'claude-code',
    projectPath: null,
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 0 } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 30,
    keptRunSessions: 10,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    checkedThrough: 1,
    state: 'on',
    nextRunAt: 1000,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    sessions: 0,
    ...overrides,
  }
}

describe('strongestSignal', () => {
  it('ignores unseen failed and ended counts on disabled (off) routines', () => {
    const offFailed = makeRoutine({
      enabled: false,
      state: 'off',
      unseen: { failed: 2, ended: 3 },
    })
    expect(strongestSignal([offFailed])).toBeNull()
  })

  it('still reports unseen failed and ended counts on completed one-time (done) routines', () => {
    const doneFailed = makeRoutine({
      enabled: false,
      state: 'done',
      unseen: { failed: 1, ended: 1 },
    })
    expect(strongestSignal([doneFailed])).toEqual({ kind: 'failed' })

    const doneEnded = makeRoutine({
      enabled: false,
      state: 'done',
      unseen: { failed: 0, ended: 1 },
    })
    expect(strongestSignal([doneEnded])).toEqual({ kind: 'unread' })
  })

  it('still reports active waiting/running runs even if a routine was just toggled off', () => {
    const waitingOff = makeRoutine({
      enabled: false,
      state: 'off',
      activeRun: {
        id: 'run-1',
        routineId: 'r-000000000001',
        sessionId: 's-1',
        trigger: 'schedule',
        scheduledFor: 10,
        count: 1,
        startedAt: 10,
        endedAt: null,
        workingMs: 0,
        status: 'waiting',
        reason: null,
        stopReason: null,
        error: null,
        output: null,
        usage: null,
        changedFiles: [],
        seen: false,
      },
    })
    expect(strongestSignal([waitingOff])).toEqual({ kind: 'waiting', count: 1 })
  })
})

describe('filterOnlineRoutines', () => {
  it('drops routines from away remote hosts while keeping local and online remote hosts', () => {
    const local = makeRoutine({ id: 'r-local' })
    const online = makeRoutine({ id: 'host-a:r-1' })
    const offline = makeRoutine({ id: 'host-b:r-2', unseen: { failed: 1, ended: 1 } })
    const hostOf = (id: string) => (id.includes(':') ? id.split(':')[0]! : null)

    const result = filterOnlineRoutines([local, online, offline], new Set(['host-b']), hostOf)
    expect(result.map((r) => r.id)).toEqual(['r-local', 'host-a:r-1'])
    expect(strongestSignal(result)).toBeNull()
  })
})
