// Hidden sessions (such as lightweight model questions) count as activity everywhere a process
// would be stopped or restarted for having no open sessions, and the idle timer restarts after
// the last hidden session ends.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { CODEX } from '../agents/codex'
import type { Detection } from '../catalog'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { LocalizedError } from '../localized-error'
import { askSmallModel } from '../outline-titles'
import { runReport } from '../reports'
import { EnvironmentService } from '../shell-env'
import { hostSettings } from '../../main/settings-schema'

const IDLE_MS = 5 * 60_000
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface Launch {
  stopped: boolean
  closed: boolean
}

async function setUp(options?: { hangRemove?: boolean; hangNewSession?: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-hidden-sessions-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const program = path.join(root, 'program')
  await writeFile(program, '')
  const platform = process.platform as 'darwin' | 'linux' | 'win32'
  const nodeRuntime = { command: process.execPath, env: {} }
  const launches: Launch[] = []
  let settings: HostSettings = {
    ...hostSettings(DEFAULT_SETTINGS, 'en'),
    agents: { codex: { enabled: true } },
  }
  let nextSession = 0
  const pendingCollects = new Map<string, Deferred<string[]>>()
  const removedSessions: string[] = []
  const cancelledSessions: string[] = []

  const connect: ProcessDriver['connect'] = () => {
    const launch = launches.at(-1)!
    return {
      get isClosed() {
        return launch.closed
      },
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      unpromptedSessions: true,
      initialize: async (): Promise<AgentInit> =>
        ({
          name: CODEX.name,
          version: '1.0.0',
          authMethods: [],
          capabilities: { closeSession: true },
        }) as unknown as AgentInit,
      newSession: async () => {
        if (options?.hangNewSession) return new Promise<{ sessionId: string; config: [] }>(() => {})
        const sessionId = `hidden-${++nextSession}`
        return { sessionId, config: [] }
      },
      collect: async (sessionId: string) => {
        const wait = deferred<string[]>()
        pendingCollects.set(sessionId, wait)
        return wait.promise
      },
      cancel: async (sessionId: string) => {
        cancelledSessions.push(sessionId)
      },
      removeHidden: async (sessionId: string) => {
        removedSessions.push(sessionId)
        if (options?.hangRemove) return new Promise<void>(() => {})
      },
      setConfigOption: async () => [],
      closeSession: async () => {},
      close: () => {
        launch.closed = true
      },
    } as unknown as AgentConnection
  }
  const driver: ProcessDriver = { kind: 'process', reads: {}, connect } as unknown as ProcessDriver
  const agents = new AgentManager({
    catalog: [CODEX],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root, CODEX_HOME: path.join(root, '.codex') },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        let exit!: (info: ExitInfo) => void
        const exited = new Promise<ExitInfo>((resolve) => (exit = resolve))
        const launch: Launch = { stopped: false, closed: false }
        launches.push(launch)
        const stop = async (): Promise<ExitInfo> => {
          const info = { code: 0, signal: null }
          launch.stopped = true
          exit(info)
          return info
        }
        return {
          pid: 6000 + launches.length,
          startedAt: Date.now(),
          exited,
          get hasExited() {
            return launch.stopped
          },
          stop,
          kill: async () => void (await stop()),
          transport: { kind: 'stdio', stdin: new PassThrough(), stdout: new PassThrough() },
          child: {} as SpawnedAgent['child'],
        }
      },
    },
    drivers: { 'codex-app-server': driver },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    timings: { idleMs: IDLE_MS },
    detect: async (): Promise<Detection> => ({
      state: 'available',
      spec: {
        command: program,
        args: [],
        env: {},
        shell: false,
        display: { command: program, args: [], env: {} },
      },
      adapter: null,
    }),
    probeCli: async () => ({ version: '1.0.0' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    activeSessions: () => 0,
    busySessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  cleanups.push(() => agents.stopAll())

  const updateSettings = async (next: HostSettings): Promise<void> => {
    const prev = settings
    settings = next
    await agents.settingsChanged(prev, next)
  }

  return {
    agents,
    launches,
    pendingCollects,
    removedSessions,
    cancelledSessions,
    root,
    getSettings: () => settings,
    updateSettings,
  }
}

describe('AgentManager hidden session activity', () => {
  it('does not idle-stop while a lightweight question runs and restarts the 5-minute timer afterwards', async () => {
    const { agents, launches, pendingCollects, root } = await setUp()
    vi.useFakeTimers()

    const runtime = await agents.ensureReady('codex')
    expect(launches).toHaveLength(1)

    // Advance 4 minutes 50 seconds into the idle window, then start a hidden question.
    await vi.advanceTimersByTimeAsync(IDLE_MS - 10_000)
    const question = askSmallModel(runtime, {
      dir: root,
      model: { small: true, model: null },
      prompt: 'Summarize this',
      name: 'plugin question',
      log: () => {},
      timeoutMs: 60_000,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingCollects.has('hidden-1')).toBe(true)

    // Passing the original 5-minute deadline must not stop the process.
    await vi.advanceTimersByTimeAsync(25_000)
    expect(launches[0]?.stopped).toBe(false)
    expect(agents.runtime('codex')).toBe(runtime)

    // Finish the question; the 5-minute idle timer starts fresh from now.
    pendingCollects.get('hidden-1')!.resolve(['answer'])
    await expect(question).resolves.toEqual(['answer'])

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[0]?.stopped).toBe(false)
    expect(agents.runtime('codex')).toBe(runtime)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('codex')).toBeNull()
  })

  it('ends a hung hidden session at its own timeout and then idle-stops the process normally', async () => {
    const { agents, launches, pendingCollects, cancelledSessions, root } = await setUp({
      hangRemove: true,
    })
    vi.useFakeTimers()

    const runtime = await agents.ensureReady('codex')

    // Start a hidden question that never answers and whose removeHidden also hangs.
    const question = askSmallModel(runtime, {
      dir: root,
      model: { small: true, model: null },
      prompt: 'Hang forever',
      name: 'hung question',
      log: () => {},
      timeoutMs: 60_000,
    })
    const outcome = question.catch((error: unknown) => error)
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingCollects.has('hidden-1')).toBe(true)

    // Still running before its own timeout.
    await vi.advanceTimersByTimeAsync(59_000)
    expect(launches[0]?.stopped).toBe(false)

    // At its own timeout (+ bounded removal wait), the question fails and releases the hold.
    await vi.advanceTimersByTimeAsync(2_000)
    const err = await outcome
    expect(err).toBeInstanceOf(LocalizedError)
    expect((err as LocalizedError).key).toBe('light.noAnswer')
    expect(cancelledSessions).toContain('hidden-1')
    expect(launches[0]?.stopped).toBe(false)

    // Five minutes after the hung question ended, the process stops on schedule.
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[0]?.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('codex')).toBeNull()
  })

  it('waits until the last of several concurrent hidden sessions finishes before counting 5 minutes', async () => {
    const { agents, launches, pendingCollects, root } = await setUp()
    vi.useFakeTimers()

    const runtime = await agents.ensureReady('codex')

    const q1 = askSmallModel(runtime, {
      dir: root,
      model: { small: true, model: null },
      prompt: 'First',
      name: 'first question',
      log: () => {},
      timeoutMs: 120_000,
    })
    const q2 = runReport(
      runtime,
      async () => (await runtime.connection.newSession(root, { hidden: 'limits' })).sessionId,
      { command: '/usage' },
      () => {},
      120_000,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingCollects.has('hidden-1')).toBe(true)
    expect(pendingCollects.has('hidden-2')).toBe(true)

    // First hidden session finishes at t = 30s; second keeps running past 60s.
    await vi.advanceTimersByTimeAsync(30_000)
    pendingCollects.get('hidden-1')!.resolve(['one'])
    await expect(q1).resolves.toEqual(['one'])

    // Still running while q2 is open.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(launches[0]?.stopped).toBe(false)

    // Finish q2; 5 minutes restart from here, not from when q1 ended.
    pendingCollects.get('hidden-2')!.resolve(['two'])
    await expect(q2).resolves.toEqual(['two'])

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[0]?.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(launches[0]?.stopped).toBe(true)
  })

  it('defers proxy restart, unhealthy recycle, and options refresh stops while a hidden session runs', async () => {
    const { agents, launches, pendingCollects, root, getSettings, updateSettings } = await setUp()
    vi.useFakeTimers()

    const runtime = await agents.ensureReady('codex')
    const question = askSmallModel(runtime, {
      dir: root,
      model: { small: true, model: null },
      prompt: 'Long answer',
      name: 'deferred restart check',
      log: () => {},
      timeoutMs: 60_000,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingCollects.has('hidden-1')).toBe(true)

    // Changing the proxy must not stop the running process while the hidden session is active.
    const current = getSettings()
    await updateSettings({
      ...current,
      proxy: { ...current.proxy, mode: 'custom', url: 'http://127.0.0.1:8888' },
    })
    expect(launches[0]?.stopped).toBe(false)

    // refreshOptions must not stop the process under the running hidden session either.
    await agents.refreshOptions('codex')
    expect(launches[0]?.stopped).toBe(false)

    // Unhealthy recycle also waits while the hidden session is at work.
    await agents.recycleUnhealthy('codex', 'test poison')
    expect(launches[0]?.stopped).toBe(false)

    // Once the hidden session ends, deferred restart flushes and stops the process.
    pendingCollects.get('hidden-1')!.resolve(['done'])
    await expect(question).resolves.toEqual(['done'])
    await vi.waitFor(() => {
      expect(launches[0]?.stopped).toBe(true)
    })
  })

  it('ends a hidden session that hangs in newSession at its own timeout and idle-stops afterwards', async () => {
    const { agents, launches, root } = await setUp({ hangNewSession: true })
    vi.useFakeTimers()

    const runtime = await agents.ensureReady('codex')
    const question = askSmallModel(runtime, {
      dir: root,
      model: { small: true, model: null },
      prompt: 'Hang opening',
      name: 'hung opening question',
      log: () => {},
      timeoutMs: 60_000,
    })
    const outcome = question.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(59_000)
    expect(launches[0]?.stopped).toBe(false)

    await vi.advanceTimersByTimeAsync(1_000)
    const err = await outcome
    expect(err).toBeInstanceOf(LocalizedError)
    expect((err as LocalizedError).key).toBe('light.noAnswer')
    expect(launches[0]?.stopped).toBe(false)

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[0]?.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(launches[0]?.stopped).toBe(true)
  })
})
