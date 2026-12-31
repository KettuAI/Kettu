import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  callControl,
  ControlError,
  NotRunning,
  serveControl,
  type ControlHandlers,
  type DaemonBusyWorkReport,
  type DaemonStatus,
} from './control'
import { confirmDaemonRestart, formatRestartWarning, type RestartGuardDeps } from './restart-guard'

const RUNNING_DAEMON: DaemonStatus = {
  version: '0.1.85',
  pid: 2000,
  startedAt: 1_700_000_000_000,
  stopping: false,
  dataPath: '/tmp/kettu-data',
  service: true,
  key: { storage: 'file', path: '/tmp/kettu-data/key', private: true },
  hosts: {
    agent: { state: 'ready', pid: 2001, restarts: 0 },
    terminal: { state: 'ready', pid: 2002, restarts: 0 },
    remote: { state: 'ready', pid: 2003, restarts: 0 },
  },
  connectedDevices: 1,
  direct: null,
}

describe('confirmDaemonRestart incomplete busy-probe guard (#7472)', () => {
  it('warns and requires confirmation when terminalsCovered is false even with empty lists', async () => {
    const writes: string[] = []
    const errors: string[] = []
    const ask = vi.fn(async () => 'n')

    const interactiveAllowed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: true,
        terminalsCovered: false,
      }),
      terminal: {
        write: (text) => writes.push(text),
        error: (msg) => errors.push(msg),
        interactive: true,
        ask,
      },
    })
    expect(interactiveAllowed).toBe(false)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(writes.join('')).toContain('could not verify active sessions or terminals')
    expect(errors).toHaveLength(0)

    const nonInteractiveErrors: string[] = []
    const nonInteractiveAllowed = await confirmDaemonRestart({
      action: 'update',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: false,
        terminalsCovered: true,
      }),
      terminal: {
        write: () => {},
        error: (msg) => nonInteractiveErrors.push(msg),
        interactive: false,
        ask: vi.fn(async () => null),
      },
    })
    expect(nonInteractiveAllowed).toBe(false)
    expect(nonInteractiveErrors[0]).toContain('--force')
  })

  it('proceeds without prompt when both probes are covered and empty', async () => {
    const ask = vi.fn(async () => 'n')
    const allowed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: true,
        terminalsCovered: true,
      }),
      terminal: {
        write: () => {},
        error: () => {},
        interactive: true,
        ask,
      },
    })
    expect(allowed).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('appends partial-uncertainty note when known work and incomplete probe coexist', () => {
    const warning = formatRestartWarning('update', {
      sessions: [
        {
          sessionId: 'sess-1',
          agentId: 'codex',
          title: 'Build',
          turnStartedAt: 1_700_000_000_000,
          background: null,
        },
      ],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: true,
      terminalsCovered: false,
    })
    expect(warning).toContain('Active sessions (1):')
    expect(warning).toContain('Could not verify all running sessions or terminals')
  })
})

describe('confirmDaemonRestart when the busy probe fails', () => {
  const cleanups: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  /** Runs the guard; what it answered, asked and said. `answer` null plays no terminal. */
  async function guard(answer: string | null, deps: Partial<RestartGuardDeps>) {
    const said: string[] = []
    const ask = vi.fn(async () => answer)
    const allowed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'linux',
      callerPid: 9999,
      fetchBusyWork: () => Promise.reject(new Error('The daemon did not answer within 5 s')),
      terminal: {
        write: (text) => said.push(text),
        error: (message) => said.push(message),
        interactive: answer !== null,
        ask,
      },
      ...deps,
    })
    return { allowed, asked: ask.mock.calls.length, said: said.join('') }
  }

  it.each(['restart', 'update'] as const)('warns and asks before a %s', async (action) => {
    const no = await guard('n', { action })
    expect(no).toMatchObject({ allowed: false, asked: 1 })
    expect(no.said).toContain('could not verify active sessions or terminals')
    expect(await guard('y', { action })).toMatchObject({ allowed: true, asked: 1 })
  })

  it('protects a harness install without a terminal and respects force', async () => {
    const fetchBusyWork = async () => ({
      sessions: [],
      terminals: [],
      harnessInstalling: true,
      systemdCgroupKill: false,
    })
    const held = await guard(null, { fetchBusyWork })
    expect(held.allowed).toBe(false)
    expect(held.said).toContain('harness')
    expect(await guard(null, { fetchBusyWork, force: true })).toMatchObject({
      allowed: true,
      asked: 0,
    })
  })

  it.each(['restart', 'update'] as const)(
    'requires --force for a %s without a terminal',
    async (action) => {
      const refused = await guard(null, { action })
      expect(refused).toMatchObject({ allowed: false, asked: 0 })
      expect(refused.said).toContain('requires --force')
      expect(await guard(null, { action, force: true })).toEqual({
        allowed: true,
        asked: 0,
        said: '',
      })
    },
  )

  it('asks when a daemon does not answer, drops the request or does not know it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-guard-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const socket = path.join(dir, 'c.sock')
    let busy: () => Promise<DaemonBusyWorkReport> = () => new Promise(() => {})
    const handlers = { 'busy.get': () => busy() } as unknown as ControlHandlers
    const server = await serveControl(socket, handlers, () => {})
    cleanups.push(() => server.close())
    const fetchBusyWork = () => callControl(socket, 'busy.get', {}, 100)

    expect(await guard('n', { fetchBusyWork })).toMatchObject({ allowed: false, asked: 1 })
    busy = () => Promise.reject(new Error('broken'))
    expect(await guard('n', { fetchBusyWork })).toMatchObject({ allowed: false, asked: 1 })
    busy = () => Promise.reject(new ControlError('unknown_method', 'Unknown method'))
    const running = { ...RUNNING_DAEMON, service: false }
    expect(await guard('n', { fetchBusyWork, running })).toMatchObject({ allowed: false, asked: 1 })
    expect(await guard('n', { fetchBusyWork, platform: 'darwin' })).toMatchObject({
      allowed: false,
      asked: 1,
    })
    busy = () => new Promise(() => void server.close())
    const dropped = () => callControl(socket, 'busy.get', {}, 5_000)
    expect(await guard('n', { fetchBusyWork: dropped })).toMatchObject({ allowed: false, asked: 1 })
  })

  it('goes on without asking when the daemon does not run', async () => {
    const stopped = { allowed: true, asked: 0, said: '' }
    const fetchBusyWork = () => Promise.reject(new NotRunning())
    expect(await guard(null, { fetchBusyWork })).toEqual(stopped)
    expect(await guard(null, { running: null })).toEqual(stopped)
  })

  it("still scans the service's processes for an older daemon on Linux", async () => {
    const fetchBusyWork = () => Promise.reject(new ControlError('unknown_method', 'Unknown method'))
    const scan = (terminals: DaemonBusyWorkReport['terminals']) => async () => ({
      sessions: [],
      terminals,
      systemdCgroupKill: true,
    })
    expect(await guard(null, { fetchBusyWork, fallbackCgroupScan: scan([]) })).toEqual({
      allowed: true,
      asked: 0,
      said: '',
    })
    const job = { title: 'sleep', projectPath: '', pid: 42, background: true }
    const found = await guard('n', {
      fetchBusyWork,
      fallbackCgroupScan: scan([job as DaemonBusyWorkReport['terminals'][number]]),
    })
    expect(found).toMatchObject({ allowed: false, asked: 1 })
    expect(found.said).toContain('sleep (PID 42')
  })
})
