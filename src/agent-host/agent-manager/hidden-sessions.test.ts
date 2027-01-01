// Hidden sessions (such as lightweight model questions) count as activity everywhere a process
// would be stopped or restarted for having no open sessions, and the idle timer restarts after
// the last hidden session ends.

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type AddedAgent, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { ExitInfo, SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CODEBUDDY } from '../agents/codebuddy'
import { CODEX } from '../agents/codex'
import { GLM } from '../agents/glm'
import { antigravityTokenFile } from '../antigravity-token'
import type { AgentDefinition, Detection } from '../catalog'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { glmCredentialsFile } from '../glm/credentials'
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
  index: number
  stopped: boolean
  closed: boolean
  pending: Map<string, Deferred<string[]>>
}

interface SetUpOptions {
  def?: AgentDefinition
  version?: string
  addedAgents?: (root: string) => AddedAgent[]
  hangRemove?: boolean
  hangNewSession?: boolean
  delayRemove?: () => Promise<void>
  capabilities?: Partial<AgentInit['capabilities']>
  request?: (launch: Launch, method: string) => Promise<unknown>
  readAuthStatus?: (launch: Launch, hooks: ConnectionHooks) => Promise<void>
  readLimits?: () => Promise<PlanLimit[]>
  onLogout?: (launch: Launch) => Promise<void>
  onStop?: (launch: Launch) => Promise<void> | void
}

async function setUp(options?: SetUpOptions) {
  const def = options?.def ?? CODEX
  const version = options?.version ?? '1.0.0'
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-hidden-sessions-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const program = path.join(root, 'program')
  await writeFile(program, '')
  const platform = process.platform as 'darwin' | 'linux' | 'win32'
  const nodeRuntime = { command: process.execPath, env: {} }
  const launches: Launch[] = []
  const agentExits: Array<{ agentId: AgentId; info: ExitInfo }> = []
  let userLiveSessions = 0
  let userBusySessions = 0
  let settings: HostSettings = {
    ...hostSettings(DEFAULT_SETTINGS, 'en'),
    agents: { [def.id]: { enabled: true } },
    ...(options?.addedAgents ? { addedAgents: options.addedAgents(root) } : {}),
  }
  let nextSession = 0
  const pendingCollects = new Map<string, Deferred<string[]>>()
  const removedSessions: string[] = []
  const cancelledSessions: string[] = []

  const connect: ProcessDriver['connect'] = (_transport, ctx) => {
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
          name: def.name,
          version,
          authMethods: [],
          capabilities: { closeSession: true, ...options?.capabilities },
        }) as unknown as AgentInit,
      newSession: async () => {
        if (options?.hangNewSession) return new Promise<{ sessionId: string; config: [] }>(() => {})
        const sessionId = `hidden-${++nextSession}`
        return { sessionId, config: [] }
      },
      collect: async (sessionId: string) => {
        if (launch.closed) {
          throw new AgentRequestError('closed', `The connection to ${def.name} is closed`)
        }
        const wait = deferred<string[]>()
        pendingCollects.set(sessionId, wait)
        launch.pending.set(sessionId, wait)
        return wait.promise
      },
      cancel: async (sessionId: string) => {
        cancelledSessions.push(sessionId)
      },
      removeHidden: async (sessionId: string) => {
        removedSessions.push(sessionId)
        if (options?.hangRemove) return new Promise<void>(() => {})
        if (options?.delayRemove) await options.delayRemove()
      },
      setConfigOption: async () => [],
      closeSession: async () => {},
      logout: async () => {
        await options?.onLogout?.(launch)
      },
      ...(options?.request
        ? { request: async <T>(method: string) => (await options.request!(launch, method)) as T }
        : {}),
      ...(options?.readAuthStatus
        ? { readAuthStatus: async () => options.readAuthStatus!(launch, ctx.hooks) }
        : {}),
      ...(options?.readLimits ? { readLimits: options.readLimits } : {}),
      close: () => {
        launch.closed = true
        for (const wait of launch.pending.values()) {
          wait.reject(new AgentRequestError('closed', `The connection to ${def.name} is closed`))
        }
        launch.pending.clear()
      },
    } as unknown as AgentConnection
  }
  const reads = options?.readLimits ? { limits: true } : {}
  const driver: ProcessDriver = { kind: 'process', reads, connect } as unknown as ProcessDriver
  const agents = new AgentManager({
    catalog: [def],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: {
        PATH: '',
        HOME: root,
        USERPROFILE: root,
        XDG_CONFIG_HOME: path.join(root, '.config'),
        CODEX_HOME: path.join(root, '.codex'),
      },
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
        const launch: Launch = {
          index: launches.length,
          stopped: false,
          closed: false,
          pending: new Map(),
        }
        launches.push(launch)
        const stop = async (): Promise<ExitInfo> => {
          await options?.onStop?.(launch)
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
    drivers: { 'codex-app-server': driver, 'acp-providers': driver },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    timings: { idleMs: IDLE_MS, limitsMs: 0, antigravityUsageRetryDelaysMs: [] },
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
    probeCli: async () => ({ version }),
    runProgram: async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      output: { toString: () => '' } as never,
      stdout: '',
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => userLiveSessions,
    activeSessions: () => userLiveSessions,
    busySessions: () => userBusySessions,
    agentExited: (agentId, info) => {
      agentExits.push({ agentId, info })
    },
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
    agentExits,
    platform,
    root,
    setUserSessions: (live: number, busy = live) => {
      userLiveSessions = live
      userBusySessions = busy
    },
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
      proxy: { mode: 'custom', url: 'http://127.0.0.1:8888', noProxy: '' },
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

describe('a process started to read the quota', () => {
  const readLimits = async (): Promise<PlanLimit[]> => [
    {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 30,
      resetsAt: null,
      state: 'ok',
      observedAt: Date.now(),
    },
  ]
  const seconds = (count: number): Promise<unknown> => vi.advanceTimersByTimeAsync(count * 1_000)

  it('ends soon after the answer when nothing else asked for it', async () => {
    const { agents, launches } = await setUp({ readLimits })
    vi.useFakeTimers()

    await agents.refreshLimits('codex')
    expect(agents.status('codex').limits).toHaveLength(1)
    await seconds(9)
    expect(launches[0]?.stopped).toBe(false)
    await seconds(1)
    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('codex')).toBeNull()
    expect(agents.status('codex').limits).toHaveLength(1)
  })

  it('waits for the next answer when it is asked again', async () => {
    const { agents, launches } = await setUp({ readLimits })
    vi.useFakeTimers()

    await agents.refreshLimits('codex')
    await seconds(9)
    await agents.refreshLimits('codex')
    await seconds(9)
    expect(launches[0]?.stopped).toBe(false)
    await seconds(1)
    expect(launches[0]?.stopped).toBe(true)
    expect(launches).toHaveLength(1)
  })

  it.each([
    ['asked for it since', ['quota', 'other']],
    ['had started it', ['other', 'quota']],
  ])('keeps its five minutes when something else %s', async (_name, asks) => {
    const { agents, launches } = await setUp({ readLimits })
    vi.useFakeTimers()

    for (const ask of asks) {
      if (ask === 'quota') await agents.refreshLimits('codex')
      else await agents.ensureReady('codex')
    }
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[0]?.stopped).toBe(false)
    await seconds(1)
    expect(launches[0]?.stopped).toBe(true)
    expect(launches).toHaveLength(1)
  })
})

describe('account changes, logout, and credential cleanup ignore hidden sessions', () => {
  async function startHiddenQuestion(
    runtime: NonNullable<ReturnType<AgentManager['runtime']>>,
    dir: string,
    pendingCollects: Map<string, Deferred<string[]>>,
  ): Promise<{ outcome: Promise<unknown>; sessionId: string }> {
    const before = pendingCollects.size
    const question = askSmallModel(runtime, {
      dir,
      model: { small: true, model: null },
      prompt: 'Background question on old account',
      name: 'background question',
      log: () => {},
      timeoutMs: 60_000,
    })
    const outcome = question.catch((error: unknown) => error)
    await Promise.resolve()
    await Promise.resolve()
    const sessionId = [...pendingCollects.keys()][before]
    expect(sessionId).toBeDefined()
    return { outcome, sessionId: sessionId! }
  }

  it('stops an isolated Antigravity process during logout before removing local token files even while a hidden session runs', async () => {
    const events: string[] = []
    let tokenExistedDuringStop = false
    let tokenFile = ''
    const removeGate = deferred<void>()
    const { agents, launches, pendingCollects, agentExits, platform, root } = await setUp({
      def: ANTIGRAVITY,
      version: '1.5.32',
      addedAgents: (dir) => [
        {
          id: 'antigravity~work',
          harnessId: 'antigravity',
          name: 'Work',
          configDir: path.join(dir, 'agy-work'),
          created: true,
        },
      ],
      capabilities: { logout: true },
      delayRemove: () => removeGate.promise,
      onLogout: async () => {
        events.push('logout')
      },
      onStop: async (launch) => {
        if (launch.index === 0) {
          events.push('stop')
          tokenExistedDuringStop = await stat(tokenFile).then(
            () => true,
            () => false,
          )
        }
      },
    })

    const ownHome = path.join(root, 'agy-work')
    tokenFile = antigravityTokenFile(ownHome, platform)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'fake-work',
          refresh_token: 'fake-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
      'utf8',
    )

    vi.useFakeTimers()
    await agents.detectAll()
    const oldRuntime = await agents.ensureReady('antigravity~work')
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    await agents.logout('antigravity~work')

    expect(events).toEqual(['logout', 'stop'])
    expect(tokenExistedDuringStop).toBe(true)
    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('antigravity~work')).toBeNull()
    await expect(stat(tokenFile)).rejects.toThrow()
    expect(agentExits).toEqual([])
    expect(agents.status('antigravity~work').state).not.toBe('failed')

    // Start a fresh process BEFORE the interrupted hidden session finishes its cleanup; the new
    // process must start with 0 hidden sessions and idle-stop cleanly after 5 minutes.
    const newRuntime = await agents.ensureReady('antigravity~work')
    expect(launches).toHaveLength(2)
    expect(newRuntime).not.toBe(oldRuntime)

    removeGate.resolve()
    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    agents.sessionsChanged('antigravity~work')
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1_000)
    expect(launches[1]?.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('stops CodeBuddy during clearCredentials while a hidden session runs and starts a fresh process afterwards', async () => {
    let authFile = ''
    let authExistedDuringStop = false
    const { agents, launches, pendingCollects, agentExits, platform, root } = await setUp({
      def: CODEBUDDY,
      version: '2.189.0',
      request: async (_launch, method) => {
        if (method === '_codebuddy.ai/getUserInfo') {
          return {
            userInfo: {
              userId: 'u-expired',
              userName: 'expired@example.com',
              userNickname: 'Expired',
            },
          }
        }
        return {}
      },
      onStop: async (launch) => {
        if (launch.index === 0) {
          authExistedDuringStop = await stat(authFile).then(
            () => true,
            () => false,
          )
        }
      },
    })

    authFile = codebuddyCredentialFile({}, root, platform)
    const markerFile = codebuddyLogoutMarkerFile(authFile)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(authFile, '{"auth":{"accessToken":"expired"}}', 'utf8')
    await writeFile(markerFile, 'marker', 'utf8')

    vi.useFakeTimers()
    const oldRuntime = await agents.ensureReady('codebuddy')
    agents.authRequired('codebuddy', { credentialExpired: true })
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    await agents.clearCredentials('codebuddy')

    expect(authExistedDuringStop).toBe(true)
    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('codebuddy')).toBeNull()
    await expect(stat(authFile)).rejects.toThrow()
    await expect(stat(markerFile)).rejects.toThrow()
    expect(agentExits).toEqual([])
    expect(agents.status('codebuddy').state).not.toBe('failed')

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    const newRuntime = await agents.ensureReady('codebuddy')
    expect(launches).toHaveLength(2)
    expect(newRuntime).not.toBe(oldRuntime)
    agents.sessionsChanged('codebuddy')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('stops GLM when its key file changes or after sign-in even while a hidden session runs', async () => {
    const { agents, launches, pendingCollects, agentExits, platform, root } = await setUp({
      def: GLM,
      version: '1.0.0',
    })
    const credsFile = glmCredentialsFile(
      { XDG_CONFIG_HOME: path.join(root, '.config') },
      root,
      platform,
    )

    vi.useFakeTimers()
    await agents.detectAll()
    const oldRuntime = await agents.ensureReady('glm')
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    await mkdir(path.dirname(credsFile), { recursive: true })
    await writeFile(credsFile, JSON.stringify({ z_ai_api_key: 'fake-new-key' }), 'utf8')
    await agents.refreshAccount('glm', { force: true, afterSignIn: true })

    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('glm')).toBeNull()
    expect(agentExits).toEqual([])
    expect(agents.status('glm').state).not.toBe('failed')

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    const newRuntime = await agents.ensureReady('glm')
    expect(launches).toHaveLength(2)
    expect(newRuntime).not.toBe(oldRuntime)
    agents.sessionsChanged('glm')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('stops the process in credentialsChanged (e.g. agentEnvChanged) even while a hidden session runs', async () => {
    const { agents, launches, pendingCollects, agentExits, root } = await setUp()

    vi.useFakeTimers()
    const oldRuntime = await agents.ensureReady('codex')
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    await agents.agentEnvChanged('codex')

    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('codex')).toBeNull()
    expect(agentExits).toEqual([])
    expect(agents.status('codex').state).not.toBe('failed')

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    const newRuntime = await agents.ensureReady('codex')
    expect(launches).toHaveLength(2)
    expect(newRuntime).not.toBe(oldRuntime)
    agents.sessionsChanged('codex')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('restarts a pre-sign-in idle process after terminal sign-in (shouldRestartIdleAfterSignIn) despite a hidden session', async () => {
    const { agents, launches, pendingCollects, agentExits, root } = await setUp({
      def: CODEBUDDY,
      version: '2.189.0',
      request: async (launch, method) => {
        if (method === '_codebuddy.ai/getUserInfo') {
          if (launch.index === 0) return {}
          return {
            userInfo: {
              userId: 'u-fresh',
              userName: 'fresh@example.com',
              userNickname: 'Fresh',
            },
          }
        }
        return {}
      },
    })

    vi.useFakeTimers()
    const oldRuntime = await agents.ensureReady('codebuddy')
    agents.authRequired('codebuddy')
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    await agents.refreshAccount('codebuddy', { force: true, afterSignIn: true })

    expect(launches[0]?.stopped).toBe(true)
    expect(launches).toHaveLength(2)
    expect(agents.runtime('codebuddy')).not.toBe(oldRuntime)
    expect(agents.status('codebuddy').signIn).toBe('signed-in')
    expect(agents.status('codebuddy').account?.email).toBe('fresh@example.com')
    expect(agentExits).toEqual([])

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    agents.sessionsChanged('codebuddy')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('stops Antigravity immediately on account switch (releaseAfterAntigravitySwitch) despite a hidden session', async () => {
    const { agents, launches, pendingCollects, agentExits, root } = await setUp({
      def: ANTIGRAVITY,
      version: '1.5.32',
    })
    const logDir = path.join(root, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    await writeFile(
      path.join(logDir, 'cli-20261217_090001.log'),
      'I1217 09:00:01.100000 1 server_oauth.go:221] applyAuthResult: email=first@example.com\n',
      'utf8',
    )

    vi.useFakeTimers()
    await agents.detectAll()
    const oldRuntime = await agents.ensureReady('antigravity')
    agents.signedIn('antigravity', { verified: true })
    await agents.checkSharedAccount('antigravity')
    expect(agents.status('antigravity').account?.email).toBe('first@example.com')

    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    // Switch account externally and check shared account.
    await writeFile(
      path.join(logDir, 'cli-20261217_090002.log'),
      'I1217 09:00:02.100000 1 server_oauth.go:221] applyAuthResult: email=second@example.com\n',
      'utf8',
    )
    await agents.checkSharedAccount('antigravity')

    expect(launches[0]?.stopped).toBe(true)
    expect(agents.runtime('antigravity')).toBeNull()
    expect(agentExits).toEqual([])
    expect(agents.status('antigravity').state).not.toBe('failed')

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    const newRuntime = await agents.ensureReady('antigravity')
    expect(launches).toHaveLength(2)
    expect(newRuntime).not.toBe(oldRuntime)
    agents.sessionsChanged('antigravity')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(launches[1]?.stopped).toBe(true)
  })

  it('restarts Codex on afterSignIn despite a hidden session, while still deferring on config changes or busy user sessions', async () => {
    const accounts: AgentAccount[] = [
      { kind: 'account', label: 'ChatGPT Plus', email: 'old@example.com' },
      { kind: 'account', label: 'ChatGPT Plus', email: 'new@example.com' },
    ]
    const { agents, launches, pendingCollects, agentExits, root, setUserSessions } = await setUp({
      def: CODEX,
      version: '0.177.0',
      capabilities: { authStatus: true },
      readAuthStatus: async (launch, hooks) => {
        hooks.account(accounts[Math.min(launch.index, accounts.length - 1)]!)
      },
    })

    vi.useFakeTimers()
    const oldRuntime = await agents.ensureReady('codex')
    expect(agents.status('codex').account?.email).toBe('old@example.com')
    const { outcome } = await startHiddenQuestion(oldRuntime, root, pendingCollects)

    // Terminal sign-in refresh must stop the stale app-server immediately despite the hidden session.
    await agents.refreshAccount('codex', { force: true, afterSignIn: true })

    expect(launches[0]?.stopped).toBe(true)
    expect(launches).toHaveLength(2)
    expect(agents.runtime('codex')).not.toBe(oldRuntime)
    expect(agents.status('codex').account?.email).toBe('new@example.com')
    expect(agentExits).toEqual([])

    const err = await outcome
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')

    // A busy user session is still never interrupted by afterSignIn.
    setUserSessions(1, 1)
    await agents.refreshAccount('codex', { force: true, afterSignIn: true })
    expect(launches[1]?.stopped).toBe(false)

    // Once the user session finishes, the deferred restart flushes.
    setUserSessions(0, 0)
    agents.sessionsChanged('codex')
    await vi.waitFor(() => {
      expect(launches[1]?.stopped).toBe(true)
    })
  })

  it('still defers Codex config-change restart while a hidden session runs', async () => {
    const { agents, launches, pendingCollects, root } = await setUp({
      def: CODEX,
      version: '0.177.0',
    })
    const codexDir = path.join(root, '.codex')
    await mkdir(codexDir, { recursive: true })
    await writeFile(path.join(codexDir, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')

    vi.useFakeTimers()
    const runtime = await agents.ensureReady('codex')
    const { outcome, sessionId } = await startHiddenQuestion(runtime, root, pendingCollects)

    // Changing Codex config (not sign-in) must still wait for the running hidden session.
    await writeFile(path.join(codexDir, 'config.toml'), 'model = "o3"\n', 'utf8')
    await agents.terminalConfigChanged('codex')
    expect(launches[0]?.stopped).toBe(false)

    pendingCollects.get(sessionId)!.resolve(['answer'])
    await expect(outcome).resolves.toEqual(['answer'])
    await vi.waitFor(() => {
      expect(launches[0]?.stopped).toBe(true)
    })
  })
})
