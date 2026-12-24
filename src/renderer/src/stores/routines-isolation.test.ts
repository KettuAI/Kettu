import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import type { RoutineRun, RoutineView } from '@shared/routines'

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  multiHost: true,
  platform: 'darwin',
  hasCaptionButtons: false,
  TITLE_ROW: 44,
  formatShortcut: (shortcut: string) => shortcut,
}))

import { fromHost, fromHostEvent, routineKey } from '@renderer/lib/host'
import { useHostsStore } from './hosts'
import { routinesHostClosed, useRoutinesStore } from './routines'

const HOST_A = 'a'.repeat(32)
const ID = 'r-0123456789ab'
const REMOTE = routineKey(HOST_A, ID)

const run = (id: string, status: RoutineRun['status']): RoutineRun => ({
  id,
  routineId: ID,
  trigger: 'manual',
  scheduledFor: null,
  count: 1,
  status,
  reason: null,
  sessionId: `session-${id}`,
  startedAt: 1,
  endedAt: status === 'running' ? null : 2,
  workingMs: 0,
  stopReason: null,
  error: null,
  output: null,
  usage: null,
  changedFiles: [],
  seen: true,
})

const routine = (name: string, enabled: boolean): RoutineView => ({
  id: ID,
  name,
  prompt: 'Check the build',
  agentId: 'codex',
  projectPath: null,
  options: [],
  trigger: { kind: 'schedule', schedule: { kind: 'daily', time: '09:00' } as never },
  scope: { level: 'read' } as never,
  timeLimitMinutes: 30,
  keptRunSessions: 10,
  enabled,
  createdAt: 1,
  updatedAt: 1,
  checkedThrough: 1,
  state: enabled ? 'on' : 'off',
  nextRunAt: null,
  pause: null,
  activeRun: null,
  lastRun: null,
  unseen: { failed: 0, ended: 1 },
  runs: 0,
  sessions: 0,
})

/** A computer's routines behind the agent host's methods, with the requests it was sent. */
class FakeHost {
  calls: { method: string; params: unknown }[] = []
  routines: RoutineView[]

  constructor(
    readonly name: string,
    enabled: boolean,
  ) {
    this.routines = [routine(name, enabled)]
  }

  request(method: string, params: unknown): Promise<unknown> {
    this.calls.push({ method, params })
    const { routineId, changes } = (params ?? {}) as { routineId?: string; changes?: object }
    const at = this.routines.findIndex((item) => item.id === routineId)
    if (routineId !== undefined && at < 0) return Promise.reject(new Error('No such routine'))
    switch (method) {
      case 'routines.list':
        return Promise.resolve(structuredClone({ routines: this.routines, problem: null }))
      case 'routines.update':
        this.routines[at] = { ...this.routines[at]!, ...changes }
        return Promise.resolve(structuredClone(this.routines[at]))
      case 'routines.delete':
        this.routines.splice(at, 1)
        return Promise.resolve(undefined)
      case 'routines.runNow':
        return Promise.resolve(run(`${this.name}-now`, 'running'))
      case 'routines.runs':
        return Promise.resolve({
          runs: [{ ...run(`${this.name}-old`, 'succeeded'), session: null }],
          older: null,
        })
      default:
        return Promise.resolve(undefined)
    }
  }
}

let here: FakeHost
let there: FakeHost

const store = () => useRoutinesStore.getState()
const names = () => store().order.map((id) => store().byId[id]?.name)
const changesOf = (fake: FakeHost) => fake.calls.filter((call) => call.method !== 'routines.list')

const pair = (hostIds: string[]) =>
  useHostsStore.setState({
    status: { hosts: hostIds.map((id) => ({ id, connection: 'offline' })) } as never,
  })

describe('a synced routine with one id on two computers', () => {
  beforeEach(async () => {
    here = new FakeHost('here', false)
    there = new FakeHost('there', true)
    vi.stubGlobal('window', {
      kettu: {
        agents: { request: (method: string, params: unknown) => here.request(method, params) },
        hosts: {
          request: (hostId: string, method: string, params: unknown) =>
            hostId === HOST_A
              ? there.request(method, params)
              : Promise.reject(new Error('Unknown host')),
        },
      },
    })
    pair([HOST_A])
    useRoutinesStore.setState({ byId: {}, order: [], others: {}, runs: {}, editingDrafts: {} })
    await store().load(HOST_A)
    await store().load(null)
  })

  it('lists both, whichever was read first, and keeps both when either is read again', async () => {
    expect(names()).toEqual(['here', 'there'])
    expect(store().byId[ID]?.enabled).toBe(false)
    expect(store().byId[REMOTE]?.enabled).toBe(true)

    await store().load(HOST_A)
    expect(names()).toEqual(['here', 'there'])
    await store().load(null)
    expect(names()).toEqual(['here', 'there'])
  })

  it('sends each action to the computer of its row, under the id that computer knows', async () => {
    await store().update(REMOTE, { enabled: false })
    await store().runNow(REMOTE)
    await store().cancelRun(REMOTE, 'there-now')
    await store().loadRuns(REMOTE)
    await store().markSeen(REMOTE)
    expect(changesOf(here)).toEqual([])
    expect(changesOf(there)).toEqual([
      { method: 'routines.update', params: { routineId: ID, changes: { enabled: false } } },
      { method: 'routines.runNow', params: { routineId: ID } },
      { method: 'routines.cancelRun', params: { runId: 'there-now' } },
      { method: 'routines.runs', params: { routineId: ID } },
      { method: 'routines.markSeen', params: { routineId: ID } },
    ])
    expect(store().byId[REMOTE]).toMatchObject({ enabled: false, unseen: { ended: 0 } })
    expect(store().byId[REMOTE]?.activeRun?.id).toBe('there-now')
    expect(store().runs[REMOTE]?.items.map((item) => item.id)).toContain('there-old')
    expect(store().byId[ID]).toMatchObject({ activeRun: null, unseen: { ended: 1 } })
    expect(store().runs[ID]).toBeUndefined()

    there.calls = []
    await store().update(ID, { enabled: true })
    await store().runNow(ID)
    expect(changesOf(there)).toEqual([])
    expect(changesOf(here).map((call) => call.method)).toEqual([
      'routines.update',
      'routines.runNow',
    ])
    expect(store().byId[ID]?.enabled).toBe(true)
    expect(store().byId[REMOTE]?.enabled).toBe(false)
  })

  it("applies a computer's events to its own row alone", () => {
    const receive = (event: HostEvent) => fromHostEvent(HOST_A, structuredClone(event))
    const started = receive({ type: 'routine.run', run: run('live', 'running') })
    if (started.type === 'routine.run') store().receiveRun(started.run, HOST_A)
    expect(store().byId[REMOTE]?.activeRun?.id).toBe('live')
    expect(store().byId[ID]?.activeRun).toBeNull()

    const changed = receive({ type: 'routine.changed', routine: routine('renamed', true) })
    if (changed.type === 'routine.changed') store().receive(changed.routine, HOST_A)
    expect(names()).toEqual(['here', 'renamed'])

    const removed = receive({ type: 'routine.removed', routineId: ID })
    if (removed.type === 'routine.removed') store().removed(removed.routineId, HOST_A)
    expect(names()).toEqual(['here'])
  })

  it("keeps the other computer's row when this one's copy is deleted, and the reverse", async () => {
    await store().remove(ID)
    expect(here.routines).toEqual([])
    expect(there.routines).toHaveLength(1)
    expect(names()).toEqual(['there'])
    await store().load(HOST_A)
    expect(names()).toEqual(['there'])

    here.routines = [routine('here', false)]
    await store().load(null)
    await store().remove(REMOTE)
    expect(there.routines).toEqual([])
    expect(here.routines).toHaveLength(1)
    expect(names()).toEqual(['here'])
  })

  it("drops an unpaired computer's row, and keeps that of one only offline", () => {
    routinesHostClosed(HOST_A)
    expect(names()).toEqual(['here', 'there'])
    pair([])
    routinesHostClosed(HOST_A)
    expect(names()).toEqual(['here'])
  })

  it("links a run's session, its card and a Bot's work to the routine on their computer", () => {
    const [session] = fromHost(HOST_A, 'sessions.list', [
      {
        id: 's1',
        agentId: 'codex',
        projectPath: '/work',
        origin: 'routine',
        routine: { routineId: ID, runId: 'run', trigger: 'manual', scheduledFor: null },
      },
    ]) as SessionSummary[]
    expect(session!.routine?.routineId).toBe(REMOTE)

    const card = {
      kind: 'routine_change',
      id: 'e1',
      routineId: ID,
      outcome: { kind: 'done', routineId: ID },
    }
    expect(fromHost(HOST_A, 'sessions.entry', card, 's1')).toMatchObject({
      routineId: REMOTE,
      outcome: { routineId: REMOTE },
    })

    const work = { id: 'q1', botId: 'bot', source: { kind: 'routine', routineId: ID } }
    expect(fromHost(HOST_A, 'bots.get', { requests: [work] })).toMatchObject({
      requests: [{ source: { routineId: REMOTE } }],
    })
  })
})
