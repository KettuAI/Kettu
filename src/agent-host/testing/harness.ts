// Test helpers: the fake agent in-process, a renderer port, and a whole host in a temp dir.

import { mkdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AgentApp } from '@agentclientprotocol/sdk/unstable'
import type {
  HostEvent,
  HostMethod,
  HostParams,
  HostResult,
  SessionSummary,
} from '@shared/agent-host'
import type { BotRemoteAnswer, BotRemoteCall } from '@shared/bots'
import type { HostToMain } from '@shared/host-control'
import type { PluginRecall } from '@shared/plugin-recalls'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError, type FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { DEFAULT_SETTINGS, type AddedAgent, type HostSettings } from '@shared/settings'
import { addedAgentId } from '@shared/agents'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type SessionSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher, AgentTimings } from '../agent-manager/deps'
import { detectAgent, fakeAgent } from '../catalog'
import type { Env } from '../find-command'
import { electronNodeRuntime } from '@shared/node-runtime'
import { AgentHost } from '../host'
import type { HostOptions } from '../host/options'
import type { ProcessControl } from '../process-tree'
import type { CacheTtlReader } from '../prompt-cache'
import type { SessionTimings } from '../sessions/deps'
import type { RoutineTimings } from '../routines/manager'
import type { RoutineClock } from '../routines/scheduler'
import type { LogReader } from '../usage/model'
import { isolateEnv } from './env'
import type { FakeAppServer } from './fake-app-server'
import type { TestPluginHost } from './plugin-host'
import { tempFolder } from './temp'
import { inThreadWorker } from './thread-worker'
import { inUsageWorker } from './usage-worker'

export const FAKE_AGENT_MAIN = path.resolve('tools/fake-agent/main.ts')
export const SESSION_ROUTER = path.resolve('src/agent-host/session-router/router.ts')

export interface FakeAgentModule {
  createFakeAgent(options: {
    env?: Env
    exit?: (code: number) => void
    log?: (line: string) => void
    oneSession?: boolean
  }): AgentApp
}

let fakeAgentModule: Promise<FakeAgentModule> | null = null

/**
 * The fake agent's own module. It is imported by URL because its `.ts` import specifiers,
 * which Node.js needs to run it directly, are outside this project's TypeScript settings.
 */
export function loadFakeAgent(): Promise<FakeAgentModule> {
  const url = pathToFileURL(path.resolve('tools/fake-agent/agent.ts')).href
  fakeAgentModule ??= import(/* @vite-ignore */ url) as Promise<FakeAgentModule>
  return fakeAgentModule
}

export interface InProcessLauncher extends AgentLauncher {
  launches: number
  /** Ends the current agent as a crash would. */
  crash(code?: number): void
}

/** Runs the fake agent inside the test process, connected through an in-memory stream. */
export function inProcessLauncher(module: FakeAgentModule, env: Env = {}): InProcessLauncher {
  let current: ((info: ExitInfo) => void) | null = null
  const launcher: InProcessLauncher = {
    launches: 0,
    crash: (code = 3) => current?.({ code, signal: null }),
    launch: (_def, spec, baseEnv, output) => {
      launcher.launches++
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo): void => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      current = finish
      const app = module.createFakeAgent({
        env: { ...baseEnv, ...spec.env, FAKE_AGENT_DELAY_SCALE: '0', ...env },
        // Like process.exit, the agent's code after exit() never gets to answer.
        exit: (code) => setTimeout(() => finish({ code, signal: null }), 0),
        log: (line) => output.stderr(`${line}\n`),
      })
      const transport = inProcessTransport(app)
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }
  return launcher
}

/** Gives Codex a scripted app-server in place of a process, and every other agent the base launcher. */
function appServerLauncher(base: AgentLauncher, server: FakeAppServer): AgentLauncher {
  return {
    launch: (def, spec, env, output) => {
      if (def.id !== 'codex') return base.launch(def, spec, env, output)
      const exited = new Promise<ExitInfo>(() => {})
      return {
        pid: null,
        startedAt: Date.now(),
        transport: server.transport,
        exited,
        hasExited: false,
        stop: async () => {
          server.close()
          return { code: 0, signal: null }
        },
        kill: async () => {
          server.close()
        },
      }
    },
  }
}

type Waiter = { check: () => boolean; resolve: () => void }

/** A renderer port: requests with `request`, events in `events`, replicas of watched threads. */
export class TestPort implements PortChannel<FromPort<HostEvent>> {
  readonly events: HostEvent[] = []
  readonly replicas = new Map<string, { thread: ThreadState; seq: number; batches: number }>()
  private listener: ((data: unknown) => void) | null = null
  private closeListener: (() => void) | null = null
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private readonly waiters = new Set<Waiter>()
  private counter = 0
  closed = false

  send(message: FromPort<HostEvent>): void {
    // A real port clones every message; this catches values that would not survive it.
    const copy = structuredClone(message)
    if (copy.type === 'event') {
      this.events.push(copy.event)
      if (copy.event.type === 'session.patches') this.applyBatch(copy.event.batch)
    } else {
      const request = this.pending.get(copy.id)
      this.pending.delete(copy.id)
      if (copy.type === 'response') request?.resolve(copy.result)
      else request?.reject(new PortRequestError(copy.error))
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.check()) {
        this.waiters.delete(waiter)
        waiter.resolve()
      }
    }
  }

  private applyBatch(batch: { sessionId: string; seq: number; patches: unknown[] }): void {
    const replica = this.replicas.get(batch.sessionId)
    if (!replica) return
    if (batch.seq <= replica.seq) return
    if (batch.seq !== replica.seq + 1) {
      throw new Error(`Gap in ${batch.sessionId}: seq ${batch.seq} after ${replica.seq}`)
    }
    replica.thread = applyPatches(replica.thread, batch.patches as never)
    replica.seq = batch.seq
    replica.batches++
  }

  onMessage(listener: (data: unknown) => void): void {
    this.listener = listener
  }

  onClose(listener: () => void): void {
    this.closeListener = listener
  }

  close(): void {
    this.closed = true
  }

  /** The page went away. */
  disconnect(): void {
    this.closeListener?.()
  }

  post(data: unknown): void {
    this.listener?.(structuredClone(data))
  }

  request<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>> {
    const id = ++this.counter
    return new Promise<HostResult<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.post({ type: 'request', id, method, params })
    })
  }

  /** Opens, watches and shows a session the way the renderer does, keeping a replica of it. */
  async open(sessionId: string): Promise<SessionSnapshot> {
    await this.request('sessions.watch', { sessionId })
    await this.request('sessions.show', { sessionIds: [sessionId] })
    const snapshot = await this.request('sessions.open', { sessionId })
    this.track(snapshot)
    return snapshot
  }

  track(snapshot: SessionSnapshot): void {
    this.replicas.set(snapshot.session.id, {
      thread: threadFromSnapshot(snapshot),
      seq: snapshot.seq,
      batches: 0,
    })
  }

  thread(sessionId: string): ThreadState {
    const replica = this.replicas.get(sessionId)
    if (!replica) throw new Error(`No replica for ${sessionId}`)
    return replica.thread
  }

  entries(sessionId: string): ThreadEntry[] {
    return threadEntries(this.thread(sessionId))
  }

  /** The latest summary this port received for a session. */
  summary(sessionId: string): SessionSummary | undefined {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const event = this.events[i]!
      if (event.type === 'session.summary' && event.summary.id === sessionId) return event.summary
    }
    return undefined
  }

  until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
    if (check()) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { check, resolve: () => (clearTimeout(timer), resolve()) }
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`Timed out waiting: ${check.toString()}`))
      }, timeoutMs)
      this.waiters.add(waiter)
    })
  }

  untilStatus(sessionId: string, ...statuses: string[]): Promise<void> {
    return this.until(() => statuses.includes(this.summary(sessionId)?.status ?? ''))
  }

  untilEntry(sessionId: string, check: (entry: ThreadEntry) => boolean): Promise<void> {
    return this.until(() => this.replicas.has(sessionId) && this.entries(sessionId).some(check))
  }
}

export interface TestHostOptions {
  userDataPath?: string
  agentEnv?: Env
  settings?: HostSettings
  git?: HostOptions['git']
  agentTimings?: Partial<AgentTimings>
  sessionTimings?: Partial<SessionTimings>
  routineTimings?: Partial<RoutineTimings>
  routineClock?: RoutineClock
  treeNoteMs?: number
  limitMergeMs?: number
  processControl?: ProcessControl
  launcher?: AgentLauncher
  projectDir?: string
  resolveEnv?: HostOptions['resolveEnv']
  /** Log readers for Usage on this computer, read by both the manager and the worker. */
  usageReaders?: readonly LogReader[]
  cacheTtl?: CacheTtlReader
  /**
   * Agents that run the fake agent under their own id, such as Claude Code for its folder. They
   * speak ACP whatever protocol the catalog gives them.
   */
  fakeAs?: AgentId[]
  /**
   * Agents that run the fake agent with `--one-session`, through the session router or, with
   * `router` false, as one process for all their sessions, to show what the router is for.
   */
  fakeThroughRouter?: { agentIds: AgentId[]; oneSession?: boolean; router?: boolean }
  /** A scripted `codex app-server` that Codex runs against, with Codex enabled and found. */
  fakeAppServer?: FakeAppServer
  /** Protocols over the fake agent's default ACP, by agent id. */
  protocols?: HostOptions['protocols']
  /** Drivers over the built-in ones, by protocol. */
  drivers?: HostOptions['drivers']
  /** The version detection reads from the program of an agent that runs the fake agent. */
  programVersions?: Partial<Record<AgentId, string>>
  /** The version of Kettu's own install that the launch of an agent running the fake agent names. */
  installedVersions?: Partial<Record<AgentId, string>>
  /** The thread worker, the service in the test's own thread unless given. */
  threadWorker?: HostOptions['threadWorker']
  /** Runs the plugin host in the test's own process, for the host to load plugins' scripts in. */
  pluginHost?: boolean
  /** Optional mock OS system proxy resolver for proxy-fallback integration tests. */
  resolveSystemProxy?: HostOptions['resolveSystemProxy']
  /** Optional mock fetch, release URL & pinned helper for external migration integration tests. */
  migratorFetch?: HostOptions['migratorFetch']
  migratorReleaseBaseUrl?: HostOptions['migratorReleaseBaseUrl']
  migratorKeys?: HostOptions['migratorKeys']
  /** Whether the test host models a desktop app with its own local main browser. */
  hasMainBrowser?: boolean
  /** Whether the host runs in the desktop app, whose windows connect while it still starts. */
  isDesktopApp?: boolean
  /** Gets the host as soon as it is made, before it has started. */
  onCreated?: HostOptions['onCreated']
  /** The limits on the sessions agents start, the defaults unless given. */
  startedSessions?: HostSettings['startedSessions']
  /** 可选跨主机桥接回调，用于双主机端到端集成测试。 */
  hostBridge?: HostOptions['hostBridge']
  /** The same for what a Bot asks of its computers. */
  botRemote?: (call: BotRemoteCall) => Promise<BotRemoteAnswer>
  /** 可选终端控制通道回调，用于验证 `host:terminal-call`（如项目脚本或回复代码块运行）。 */
  onTerminalCall?: (call: TerminalCall) => TerminalCallAnswer | Promise<TerminalCallAnswer>
  /** Called when the host ends itself for its parent to start another. */
  onExit?: () => void
  /** Hears every message to the main process, also of a host whose start fails. */
  onSent?: (message: HostToMain) => void
  /** The recalls the Marketplace lists, read at each request; none unless given. */
  recalls?: () => PluginRecall[]
}

export interface TestHost {
  host: AgentHost
  launcher: InProcessLauncher | AgentLauncher
  sent: HostToMain[]
  /** What the plugins' scripts logged, when the plugin host runs. */
  pluginLogs: string[]
  dir: string
  project: string
  /** A window's port, or a paired device's when `device` names it. */
  connect(device?: PortDevice): TestPort
  stop(): Promise<void>
}

/**
 * A whole agent host on a temp data directory, with the fake agent and no other agent found. That
 * directory is the home folder too, and the developer's own variables are out of the environment.
 */
export async function startTestHost(options: TestHostOptions = {}): Promise<TestHost> {
  const dir = options.userDataPath ?? (await tempFolder('kettu-host-'))
  const project = options.projectDir ?? path.join(dir, 'project')
  await mkdir(project, { recursive: true })
  isolateEnv(dir)
  const module = await loadFakeAgent()
  const base = options.launcher ?? inProcessLauncher(module, options.agentEnv)
  const launcher = options.fakeAppServer ? appServerLauncher(base, options.fakeAppServer) : base
  const sent: HostToMain[] = []
  let plugins: TestPluginHost | null = null
  if (options.pluginHost) {
    // Load the QuickJS-backed test plugin host only for tests that exercise plugins.
    const { TestPluginHost: PluginHost } = await import('./plugin-host')
    plugins = new PluginHost((port) => started?.connectPluginHost(port))
  }
  let started: AgentHost | null = null
  const pluginSecrets: Record<string, Record<string, string>> = {}
  const channelSecrets: Record<string, Record<string, string>> = {}
  const initialSettings: HostSettings = options.settings ?? {
    // A test that runs the clock ahead would come to a timed check, which asks the real registry.
    checkAgentUpdates: false,
    locale: 'en',
    agents: Object.fromEntries(
      [
        'fake-agent',
        ...(options.fakeAppServer ? ['codex'] : []),
        ...(options.fakeAs ?? []),
        ...(options.fakeThroughRouter?.agentIds ?? []),
      ].map((id) => [id, { enabled: true }]),
    ),
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: options.startedSessions ?? DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    localizeUpstreamTitles: true,
    sessionTitleConstraints: '',
    thinkingTranslationModel: { mode: 'follow' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    // Tests never reach Kettu's download service.
    downloadService: false,
  }
  let testSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    addedAgents: structuredClone(initialSettings.addedAgents),
  }
  // The fake agent speaks ACP under every id it runs as, unless a test overrides its protocol.
  const protocols: HostOptions['protocols'] = {
    ...Object.fromEntries(
      [...(options.fakeAs ?? []), ...(options.fakeThroughRouter?.agentIds ?? [])].map((id) => [
        id,
        'acp',
      ]),
    ),
    ...options.protocols,
  }
  const host = await AgentHost.start({
    userDataPath: dir,
    appVersion: '0.0.0-test',
    platform: process.platform,
    nodeRuntime: electronNodeRuntime(),
    fakeAgentPath: FAKE_AGENT_MAIN,
    settings: initialSettings,
    baseEnv: { ...process.env, ...options.agentEnv },
    ...(options.hasMainBrowser !== undefined ? { hasMainBrowser: options.hasMainBrowser } : {}),
    ...(options.isDesktopApp !== undefined ? { isDesktopApp: options.isDesktopApp } : {}),
    ...(options.onCreated ? { onCreated: options.onCreated } : {}),
    ...(options.resolveSystemProxy ? { resolveSystemProxy: options.resolveSystemProxy } : {}),
    ...(options.migratorFetch ? { migratorFetch: options.migratorFetch } : {}),
    ...(options.migratorKeys ? { migratorKeys: options.migratorKeys } : {}),
    ...(options.migratorReleaseBaseUrl
      ? { migratorReleaseBaseUrl: options.migratorReleaseBaseUrl }
      : {}),
    send: (message) => {
      sent.push(structuredClone(message))
      options.onSent?.(message)
      if (message.type === 'host:plugin-host') plugins?.want(message.run)
      // The key store main keeps the secrets of plugins in, as it answers the host.
      if (message.type === 'host:plugin-secret') {
        const { callId, pluginId, key, value } = message
        if (key === null) delete pluginSecrets[pluginId]
        else if (value === null) delete pluginSecrets[pluginId]?.[key]
        else (pluginSecrets[pluginId] ??= {})[key] = value
        queueMicrotask(() => {
          started?.setMarketKeys({}, {}, {}, structuredClone(pluginSecrets))
          started?.pluginSecretResult(callId, null)
        })
      }
      if (message.type === 'host:bot-channel-secret') {
        const { callId, connectionId, values } = message
        if (values) channelSecrets[connectionId] = values
        else delete channelSecrets[connectionId]
        queueMicrotask(() => started?.botChannelSecretResult(callId, null))
      }
      if (message.type === 'host:provider-key') {
        const { callId } = message
        queueMicrotask(() => started?.providerKeyResult(callId, null))
      }
      // The settings a plugin install reads are the defaults; also supports registering isolated config dirs.
      if (message.type === 'host:settings-call') {
        const { callId, call } = message
        queueMicrotask(() => {
          if (call.kind === 'addAgent') {
            const existing = testSettings.addedAgents.find((a) => a.configDir === call.configDir)
            if (existing) {
              started?.settingsResult(callId, {
                result: { file: testSettings, desktop: false, facts: {} },
                addedAgentId: existing.id,
              })
              return
            }
            const id = addedAgentId(
              call.harnessId,
              call.name,
              testSettings.addedAgents.map((a) => a.id),
            )
            const added: AddedAgent = {
              id,
              name: call.name,
              configDir: call.configDir,
              created: false,
            }
            testSettings = {
              ...testSettings,
              addedAgents: [...testSettings.addedAgents, added],
            }
            started?.settingsResult(callId, {
              result: { file: testSettings, desktop: false, facts: {} },
              addedAgentId: id,
            })
            return
          }
          started?.settingsResult(callId, {
            result: { file: testSettings, desktop: false, facts: {} },
          })
        })
      }
      if (message.type === 'host:theme-call') {
        const { callId, call } = message
        queueMicrotask(() => {
          if (call.kind === 'list') {
            started?.themeResult(callId, {
              result: {
                kind: 'list',
                chosen: 'kettu',
                themes: [{ id: 'kettu', name: 'Kettu', active: true, source: 'builtin' }],
              },
            })
          } else {
            started?.themeResult(callId, { error: 'No themes store in test harness.' })
          }
        })
      }
      // Single-host tests have no paired remote computers unless a test injects a bridge.
      if (message.type === 'host:bot-remote-call' && options.botRemote) {
        const { callId, call } = message
        void options.botRemote(call).then((result) => {
          // The first calls come while the host still starts, as the Marketplace's below.
          const answer = () => {
            if (started) started.botRemoteResult(callId, result)
            else setTimeout(answer, 1).unref()
          }
          answer()
        })
      } else if (
        message.type === 'host:bot-remote-call' &&
        (message.call.kind === 'list_targets' || message.call.kind === 'list_remote_bots')
      ) {
        const { callId } = message
        queueMicrotask(() => started?.botRemoteResult(callId, { ok: true, data: [] }))
      }
      if (message.type === 'host:bridge-call' && message.call.kind === 'list_targets') {
        const { callId } = message
        queueMicrotask(() => started?.hostBridgeResult(callId, { ok: true, data: [] }))
      }
      if (message.type === 'host:market-call' && message.call.kind === 'recalls') {
        const { callId } = message
        const list = { version: 1, updatedAt: 0, recalls: options.recalls?.() ?? [] }
        // The first call comes while the host still starts; the answer waits for it, as main's does.
        const answer = () => {
          if (started) started.marketResult(callId, { result: { changed: true, etag: null, list } })
          else setTimeout(answer, 1).unref()
        }
        queueMicrotask(answer)
      }
      if (message.type === 'host:terminal-call' && options.onTerminalCall) {
        const { callId, call } = message
        void Promise.resolve(options.onTerminalCall(call)).then((answer) => {
          started?.terminalResult(callId, answer)
        })
      }
    },
    ...(options.onExit ? { exit: options.onExit } : {}),
    git: options.git ?? null,
    launcher,
    resolveEnv:
      options.resolveEnv ??
      (async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      })),
    sessionRouterPath: SESSION_ROUTER,
    // No Node.js is found, so only the fake agent is available.
    probeNode: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    detect: async (def, ctx) => {
      if (def.id === 'fake-agent') return detectAgent(def, ctx)
      if (def.id === 'codex' && options.fakeAppServer) {
        const display = { command: 'codex', args: ['app-server'], env: {} }
        return {
          state: 'available',
          spec: { command: 'codex', args: ['app-server'], env: {}, shell: false, display },
          adapter: null,
        }
      }
      if (options.fakeThroughRouter?.agentIds.includes(def.id)) {
        const flags = options.fakeThroughRouter.oneSession ? ['--one-session'] : []
        const router = options.fakeThroughRouter.router !== false
        // The host starts the router as the agent's process; the router runs the agent after it.
        const args = router
          ? [SESSION_ROUTER, process.execPath, FAKE_AGENT_MAIN, ...flags]
          : [FAKE_AGENT_MAIN, ...flags]
        return {
          state: 'available',
          spec: {
            command: process.execPath,
            args,
            env: {},
            shell: false,
            display: { command: 'node', args, env: {} },
          },
          adapter: null,
        }
      }
      if (options.fakeAs?.includes(def.id)) {
        const detection = await detectAgent(fakeAgent(FAKE_AGENT_MAIN), ctx)
        const version = options.programVersions?.[def.id]
        const installed = options.installedVersions?.[def.id]
        if (installed && detection.state === 'available' && detection.spec) {
          return { ...detection, spec: { ...detection.spec, version: installed } }
        }
        return version && detection.state === 'available'
          ? { ...detection, cli: { path: FAKE_AGENT_MAIN, version, variable: null, problem: null } }
          : detection
      }
      return {
        state: 'not-installed',
        detail: `${def.name} is not part of the tests`,
        reason: { kind: 'not-installed' },
      }
    },
    protocols,
    ...(options.drivers ? { drivers: options.drivers } : {}),
    agentTimings: options.agentTimings ?? {},
    sessionTimings: options.sessionTimings ?? {},
    ...(options.routineTimings ? { routineTimings: options.routineTimings } : {}),
    ...(options.routineClock ? { routineClock: options.routineClock } : {}),
    ...(options.treeNoteMs !== undefined ? { treeNoteMs: options.treeNoteMs } : {}),
    ...(options.limitMergeMs !== undefined ? { limitMergeMs: options.limitMergeMs } : {}),
    ...(options.processControl ? { processControl: options.processControl } : {}),
    threadWorker: options.threadWorker ?? inThreadWorker,
    usageWorker: (file) => inUsageWorker(file, options.usageReaders),
    ...(options.usageReaders ? { usageReaders: options.usageReaders } : {}),
    ...(options.cacheTtl ? { cacheTtl: options.cacheTtl } : {}),
    ...(options.hostBridge ? { hostBridge: options.hostBridge } : {}),
    homeDir: dir,
  })
  started = host
  let stopped = false
  return {
    host,
    launcher,
    sent,
    pluginLogs: plugins?.logs ?? [],
    dir,
    project: await realpath(project),
    connect: (device) => {
      const port = new TestPort()
      host.connect(port, device ?? null)
      return port
    },
    stop: async () => {
      if (stopped) return
      stopped = true
      await host.shutdown()
      plugins?.stop()
      if (!options.userDataPath) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    },
  }
}
