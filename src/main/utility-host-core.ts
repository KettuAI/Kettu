import type { MessagePortMain, UtilityProcess, WebContents } from 'electron'
import { STOP_TIMEOUT_MS } from '@shared/host-stop'
import type { HostResetEvent, HostSilentEvent } from '@shared/ipc'
import { INSPECT_ENV, isInspectorMessage } from '@shared/log/debug-inspector'
import { forwardOutputLines } from '@shared/log/forward-output'
import { logEnvironment, writePerfRecord } from '@shared/log/process-log'
import { flowAnswer } from '@shared/paced-port'
import type { HostAhead } from './host-ahead'
import { createLogger, type Logger } from './log'
import { onPageGone } from './page-cleanup'
import { RestartPolicy } from './restart-policy'

export type UtilityHostState =
  | 'idle' // never started, or stopped cleanly after idle timeout
  | 'starting' // forked, waiting for its ready message
  | 'ready'
  | 'waiting' // crashed, restart scheduled
  | 'failed' // crashed too often; waits for the user
  | 'stopping'
  | 'stopped'

export interface UtilityHostEvent {
  at: number
  event:
    | 'start'
    | 'ready'
    | 'exit'
    | 'crash'
    | 'restart-scheduled'
    | 'failed'
    | 'user-restart'
    | 'silent' // ready, and answering nothing for a while
    | 'answers' // again, after it was silent
  detail?: string
}

export type UtilityHostExitReason = 'shutdown' | 'idle' | 'crash'

/** Explicit outcome of querying a host's busy state, separating confirmed idle from timeout/unknown. */
export type BusyQueryResult<T> =
  { ok: true; items: T[] } | { ok: false; reason: 'timeout' | 'unavailable' }

/**
 * Queries a utility host's busy items with explicit tri-state semantics:
 * - `idle` / `stopped` / `failed` hosts have no live child process and are confirmed empty (`ok: true`).
 * - `starting` / `waiting` / `stopping` hosts are transitioning (`ok: false, reason: 'unavailable'`).
 * - `ready` hosts must answer before `timeoutMs` to return `ok: true`; otherwise `timeout` or `unavailable`.
 */
export function queryUtilityHostBusy<T>(params: {
  state: UtilityHostState
  timeoutMs: number
  nextRequestId: () => number
  pending: Map<number, (result: BusyQueryResult<T>) => void>
  post: (requestId: number) => boolean
  onTimeout?: (timeoutMs: number) => void
}): Promise<BusyQueryResult<T>> {
  if (params.state === 'idle' || params.state === 'stopped' || params.state === 'failed') {
    return Promise.resolve({ ok: true, items: [] })
  }
  if (params.state !== 'ready') {
    return Promise.resolve({ ok: false, reason: 'unavailable' })
  }
  const requestId = params.nextRequestId()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      params.pending.delete(requestId)
      params.onTimeout?.(params.timeoutMs)
      resolve({ ok: false, reason: 'timeout' })
    }, params.timeoutMs)
    params.pending.set(requestId, (result) => {
      clearTimeout(timer)
      resolve(result)
    })
    if (!params.post(requestId)) {
      params.pending.get(requestId)?.({ ok: false, reason: 'unavailable' })
      params.pending.delete(requestId)
    }
  })
}

export interface UtilityHostRuntime {
  fork(
    modulePath: string,
    args: string[],
    options: {
      serviceName: string
      stdio: 'pipe'
      env: NodeJS.ProcessEnv
      execArgv?: string[]
    },
  ): UtilityProcess
  windowIdOf(webContents: WebContents): number
  createMessageChannel(): { port1: MessagePortMain; port2: MessagePortMain }
  inspectEnv(): Record<string, string>
  onInspector(label: string, url: string | null): void
}

/** What a host's process is forked with. */
export interface HostProcess {
  label: string
  modulePath: string
  serviceName: string
  /** Optional Node/V8 arguments passed to `utilityProcess.fork` (e.g. heap ceiling). */
  execArgv?: string[]
  /** Optional extra environment variables merged into the forked process environment. */
  env?: Record<string, string | undefined>
}

export interface UtilityHostConfig<
  ToChild,
  FromChild extends { type: string },
> extends HostProcess {
  /**
   * Prefix of the preload channels: `<channel>:port` and `<channel>:reset`. A host no page
   * connects to, as the remote host, has none and no `connectMessage`.
   */
  channel?: 'agent-host' | 'terminal-host' | 'device-host'
  /** Its process forked ahead, which the first start takes in place of forking one. */
  ahead?: HostAhead
  /** What one forked ahead is told before init, as its environment is from when it was forked. */
  aheadMessages?(): ToChild[]
  /**
   * Optional idle auto-shutdown timeout in ms. When set, the process cleanly exits once this
   * duration elapses with zero connected page clients (or even with connected page clients when
   * `allowIdleWithClients` is true) and `isIdle()` returning true, then transparently respawns
   * on the next `start()` or `connect()`.
   */
  idleTimeoutMs?: number
  /**
   * Allows idle auto-shutdown even while renderer pages hold passive ports (for hosts such as
   * `terminal-host` whose pages stay connected after all active terminals close). Connected pages
   * receive an `idle` reset so they disconnect silently without immediately respawning the host.
   */
  allowIdleWithClients?: boolean
  /** Returns whether the host has no active work/sessions preventing idle shutdown. */
  isIdle?(): boolean | Promise<boolean>
  /**
   * `failedStarts` counts the processes before this one that crashed with no healthy run between;
   * `replacesSilent` says that the user restarted the one before, which did not answer.
   */
  initMessage(failedStarts: number, replacesSilent: boolean): ToChild
  /** What follows init at each start, before any other message, as state the process needs first. */
  startMessages?(): ToChild[]
  /**
   * The message that hands the process a page's port; `webContents` is the page's. `early`: the
   * process still starts; null then has the page wait until it is ready.
   */
  connectMessage?(windowId: number, webContents: WebContents, early: boolean): ToChild | null
  shutdownMessage: ToChild
  readyType: FromChild['type']
  /**
   * Says that the process, which still starts, can answer the first requests of a page. Pages get
   * their ports from then on, and hear on them when it is ready.
   */
  earlyType?: FromChild['type']
  stoppedType: FromChild['type']
  /** Says that the process ends itself and wants another in its place at once, which is no crash. */
  renewingType?: FromChild['type']
  /** Says that this start does long work first, so it gets `SLOW_START_MS` to be ready. */
  slowStartType?: FromChild['type']
  /** Says that startup is advancing through steps; extends the ready wait up to `maxStartMs`. */
  progressType?: FromChild['type']
  /** Inactivity timeout while starting before the child is killed (default 20 s). */
  readyTimeoutMs?: number
  /** Hard total timeout while starting even when progress keeps arriving (default 120 s). */
  maxStartMs?: number
  /**
   * What the process answers at once, asked while it is ready to notice one that hangs. Its pages
   * are told on `<channel>:silent`; it is never restarted for that by itself, since a restart ends
   * what runs in it.
   */
  alive?: { ask: ToChild; answer: FromChild['type']; onAnswer?(message: FromChild): void }
  /** Carries a `message` for the user on why it cannot run, shown once it stays down. */
  stuckType?: FromChild['type']
  onMessage(message: FromChild): void
  /** Called each time a process reports ready, after the pages waiting for it got their ports. */
  onReady?(): void
  /** Called once the process is gone; `clean` is false for a crash or a kill. */
  onExit?(clean: boolean, reason?: UtilityHostExitReason): void
  /** Clock function for deterministic timer tests. */
  now?: () => number
}

const READY_TIMEOUT_MS = 20_000
/** Hard ceiling for a starting process that reports progress without becoming ready. */
const MAX_START_MS = 120_000
/** Long enough to move a very large history, and still an end for one that hangs. */
const SLOW_START_MS = 30 * 60_000
const KILL_GRACE_MS = 2000
/** How often a ready process is asked for a sign of life. */
export const ALIVE_BEAT_MS = 10_000
/** How long it may say nothing before its pages are told. */
export const SILENT_AFTER_MS = 30_000
const HISTORY_LIMIT = 100

export function forkHost(host: HostProcess, runtime: UtilityHostRuntime): UtilityProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, ...host.env, ...logEnvironment() }
  delete env[INSPECT_ENV]
  return runtime.fork(host.modulePath, [], {
    serviceName: host.serviceName,
    stdio: 'pipe',
    env: { ...env, ...runtime.inspectEnv() },
    ...(host.execArgv?.length ? { execArgv: host.execArgv } : {}),
  })
}

/** Extracts a safe static step label from a startup progress message. */
function startStepOf(message: unknown): string | null {
  const step = (message as { step?: unknown }).step
  if (typeof step !== 'string' || step.length === 0 || step.length > 64) return null
  return /^[a-z0-9._-]+$/i.test(step) ? step : null
}

/**
 * Runs one utility process: forks it, hands a MessagePort to every page that asks, restarts it
 * with backoff when it crashes, optionally reaps it when idle, and gives up after too many crashes
 * until the user restarts it.
 */
export class UtilityHostCore<ToChild, FromChild extends { type: string }> {
  private child: UtilityProcess | null = null
  private failedInitChild: UtilityProcess | null = null
  private status: UtilityHostState = 'idle'
  private readonly policy = new RestartPolicy()
  private readonly clients = new Set<WebContents>()
  private readonly watchedClients = new Set<WebContents>()
  private readonly pendingConnects = new Map<number, WebContents>()
  private readonly events: UtilityHostEvent[] = []
  private readonly log: Logger
  private readonly now: () => number
  private restartTimer: NodeJS.Timeout | null = null
  private readyTimer: NodeJS.Timeout | null = null
  private idleTimer: NodeJS.Timeout | null = null
  /** While it starts: whether it takes ports already. */
  private early = false
  private startBeganAt = 0
  private startDeadlineAt = 0
  private slowStart = false
  private lastStartStep: string | null = null
  private exited: Promise<void> | null = null
  private cleanStop = false
  private renewing = false
  /** Why the last process said it cannot run. */
  private stuck: string | null = null
  private shutDown = false
  private idleStopping = false
  private restartAfterIdleStop = false
  private checkingIdle = false
  private lastActivityAt: number
  private aliveTimer: NodeJS.Timeout | null = null
  private aliveBeatAt = 0
  /** Whether it said anything since the last beat. */
  private heard = false
  private quietMs = 0
  /** Since when it has not answered, once that is long enough to tell its pages. */
  private silentSince: number | null = null
  /** The user asked for another process in place of one that does not answer. */
  private replacing = false

  constructor(
    private readonly config: UtilityHostConfig<ToChild, FromChild>,
    private readonly runtime: UtilityHostRuntime,
  ) {
    this.log = createLogger(config.label)
    this.now = config.now ?? Date.now
    this.lastActivityAt = this.now()
  }

  get state(): UtilityHostState {
    return this.status
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  history(): UtilityHostEvent[] {
    return this.events.slice()
  }

  /** Records recent activity so idle auto-shutdown postpones until the host goes quiet again. */
  touch(): void {
    this.lastActivityAt = this.now()
    if (this.status === 'ready') this.scheduleIdleCheck()
  }

  /** Starts the process if it is not running; a no-op once shut down or while it has failed. */
  start(): void {
    this.lastActivityAt = this.now()
    if (this.shutDown) return
    if (this.idleStopping) {
      this.restartAfterIdleStop = true
      return
    }
    if (this.child || this.status === 'waiting' || this.status === 'failed') return
    this.spawn()
  }

  /** Ready and answering, so that what only it can do is worth asking for. */
  get answers(): boolean {
    return this.status === 'ready' && this.silentSince === null
  }

  /**
   * A restart the user asked for, of a process that failed or that does not answer; ignored in any
   * other state.
   */
  restart(): boolean {
    if (this.shutDown) return false
    if (this.status === 'ready' && this.silentSince !== null) {
      if (this.replacing) return true
      this.replacing = true
      this.record('user-restart')
      this.kill()
      return true
    }
    if (this.status !== 'failed') return false
    this.lastActivityAt = this.now()
    this.policy.reset()
    this.record('user-restart')
    this.resetClients(false)
    this.spawn()
    return true
  }

  /** Hands a fresh port to the page in `webContents`, now or as soon as the process is ready. */
  connect(webContents: WebContents): void {
    if (webContents.isDestroyed() || this.shutDown) return
    this.lastActivityAt = this.now()
    this.clearIdleTimer()
    if (!this.watchedClients.has(webContents)) {
      this.watchedClients.add(webContents)
      onPageGone(webContents, () => {
        this.watchedClients.delete(webContents)
        const hadConnection = this.detachClient(webContents)
        if (
          hadConnection &&
          this.clients.size === 0 &&
          this.pendingConnects.size === 0 &&
          this.status === 'ready'
        ) {
          this.lastActivityAt = this.now()
          this.scheduleIdleCheck()
        }
      })
    }
    this.clients.add(webContents)
    if (this.silentSince !== null) this.sendSilent(webContents)
    if (this.status === 'failed') {
      this.sendReset(webContents, true)
      return
    }
    if (this.status === 'ready') {
      this.handOff(webContents)
      if (this.config.allowIdleWithClients) this.scheduleIdleCheck()
      return
    }
    if (this.status === 'starting' && this.early && this.handOff(webContents, true)) return
    this.pendingConnects.set(webContents.id, webContents)
    this.start()
  }

  /** Takes the page's port away; it gets a new one only by asking again through IPC. */
  revoke(webContents: WebContents): void {
    const hadConnection = this.detachClient(webContents)
    this.sendReset(webContents, true, true)
    if (
      hadConnection &&
      this.clients.size === 0 &&
      this.pendingConnects.size === 0 &&
      this.status === 'ready'
    ) {
      this.lastActivityAt = this.now()
      this.scheduleIdleCheck()
    }
  }

  private detachClient(webContents: WebContents): boolean {
    const removedClient = this.clients.delete(webContents)
    const removedPending = this.pendingConnects.delete(webContents.id)
    return removedClient || removedPending
  }

  /**
   * Posts to the process if it exists, with `transfer`'s ports; messages sent before it is ready
   * queue behind init.
   */
  post(message: ToChild, transfer: MessagePortMain[] = []): boolean {
    if (!this.child || this.status === 'stopping') return false
    this.lastActivityAt = this.now()
    if (this.status === 'ready' && this.idleTimer) this.scheduleIdleCheck()
    this.child.postMessage(message, transfer)
    return true
  }

  /** Posts to the process without refreshing idle activity, for internal idle probes. */
  postSilent(message: ToChild, transfer: MessagePortMain[] = []): boolean {
    if (!this.child || this.status === 'stopping') return false
    this.child.postMessage(message, transfer)
    return true
  }

  /** Kills a process that stopped answering; it restarts as after a crash. */
  kill(): void {
    if (this.status !== 'ready' || !this.child) return
    this.log.error('It stopped answering; killing it')
    const pid = this.child.pid
    // kill() sends SIGTERM on macOS and Linux, which a stuck process never handles.
    if (pid && process.platform !== 'win32') process.kill(pid, 'SIGKILL')
    else this.child.kill()
  }

  /**
   * Asks the process to exit with `shutdownMessage` and waits for it; kills it after 6 s. Nothing
   * restarts afterwards.
   */
  async stop(
    timeoutMs = STOP_TIMEOUT_MS,
    shutdownMessage: ToChild = this.config.shutdownMessage,
  ): Promise<void> {
    this.shutDown = true
    this.config.ahead?.drop()
    this.restartAfterIdleStop = false
    this.clearIdleTimer()
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.pendingConnects.clear()
    const child = this.child
    if (!child || !this.exited) {
      this.status = 'stopped'
      return
    }
    const exited = this.exited
    const alreadyStopping = this.status === 'stopping'
    this.status = 'stopping'
    if (!alreadyStopping) child.postMessage(shutdownMessage)
    await this.waitAndTerminate(child, exited, timeoutMs)
  }

  private async waitAndTerminate(
    child: UtilityProcess,
    exited: Promise<void>,
    timeoutMs: number,
  ): Promise<void> {
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), timeoutMs)),
    ])
    if (!timedOut) return
    this.log.warn(`Did not exit within ${timeoutMs} ms; killing it`)
    const pid = child.pid
    child.kill()
    const gone = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), KILL_GRACE_MS)),
    ])
    // kill() sends SIGTERM on macOS and Linux, which a process can ignore; quitting must not wait.
    if (!gone && pid && process.platform !== 'win32') {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        this.log.error('Could not kill it', error)
      }
    }
  }

  private watchAlive(): void {
    this.stopWatchingAlive()
    if (!this.config.alive) return
    this.heard = true
    this.aliveBeatAt = this.now()
    this.aliveTimer = setInterval(() => this.aliveBeat(), ALIVE_BEAT_MS)
    this.aliveTimer.unref?.()
  }

  private stopWatchingAlive(): void {
    if (this.aliveTimer) clearInterval(this.aliveTimer)
    this.aliveTimer = null
    this.quietMs = 0
    this.setSilent(null)
  }

  private aliveBeat(): void {
    const { alive } = this.config
    if (!this.child || this.status !== 'ready' || !alive) return
    const now = this.now()
    // A beat that comes late counts as one: the computer slept, or this process was busy itself.
    const passed = Math.min(Math.max(0, now - this.aliveBeatAt), ALIVE_BEAT_MS)
    this.aliveBeatAt = now
    this.quietMs = this.heard ? 0 : this.quietMs + passed
    this.heard = false
    this.child.postMessage(alive.ask)
    if (this.quietMs >= SILENT_AFTER_MS) this.setSilent(now - this.quietMs)
  }

  private setSilent(since: number | null): void {
    if ((this.silentSince === null) === (since === null)) return
    if (since === null) {
      // A process that exits instead of answering says so itself.
      if (this.status === 'ready' && this.child) {
        this.record('answers')
        this.log.warn('It answers again')
      }
    } else {
      this.record('silent')
      this.log.warn(`It has not answered for ${Math.round(this.quietMs / 1000)} s`)
      writePerfRecord(
        'main',
        'host.silent',
        { host: this.config.label, quietMs: Math.round(this.quietMs) },
        { urgent: true },
      )
    }
    this.silentSince = since
    for (const webContents of this.clients) this.sendSilent(webContents)
  }

  private sendSilent(webContents: WebContents): void {
    if (webContents.isDestroyed() || !this.config.channel) return
    const event: HostSilentEvent = { since: this.silentSince }
    webContents.send(`${this.config.channel}:silent`, event)
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private hasBlockingClients(): boolean {
    if (this.pendingConnects.size > 0) return true
    return !this.config.allowIdleWithClients && this.clients.size > 0
  }

  private scheduleIdleCheck(): void {
    this.clearIdleTimer()
    const timeoutMs = this.config.idleTimeoutMs
    if (!timeoutMs || timeoutMs <= 0) return
    if (this.shutDown || this.status !== 'ready') return
    if (this.hasBlockingClients()) return
    const delay = Math.max(0, this.lastActivityAt + timeoutMs - this.now())
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.checkIdle()
    }, delay)
    this.idleTimer.unref?.()
  }

  private async checkIdle(): Promise<void> {
    const timeoutMs = this.config.idleTimeoutMs
    if (!timeoutMs || timeoutMs <= 0 || this.checkingIdle) return
    if (this.shutDown || this.status !== 'ready') return
    if (this.hasBlockingClients()) return
    if (this.now() - this.lastActivityAt < timeoutMs) {
      this.scheduleIdleCheck()
      return
    }
    this.checkingIdle = true
    let idle = true
    try {
      if (this.config.isIdle) idle = await this.config.isIdle()
    } catch (error) {
      this.log.warn(`Idle check failed: ${String(error)}`)
      idle = false
    } finally {
      this.checkingIdle = false
    }
    if (this.shutDown || this.status !== 'ready') return
    if (this.hasBlockingClients()) return
    if (!idle) {
      this.lastActivityAt = this.now()
      this.scheduleIdleCheck()
      return
    }
    if (this.now() - this.lastActivityAt < timeoutMs) {
      this.scheduleIdleCheck()
      return
    }
    await this.idleStop()
  }

  private async idleStop(): Promise<void> {
    const child = this.child
    const exited = this.exited
    if (!child || !exited || this.shutDown || this.status !== 'ready') return
    this.clearIdleTimer()
    this.idleStopping = true
    this.restartAfterIdleStop = false
    this.status = 'stopping'
    this.log.info('Shutting down after idle timeout')
    child.postMessage(this.config.shutdownMessage)
    await this.waitAndTerminate(child, exited, STOP_TIMEOUT_MS)
  }

  private spawn(): void {
    this.clearIdleTimer()
    const replacesSilent = this.replacing
    this.replacing = false
    this.cleanStop = false
    this.renewing = false
    this.stuck = null
    this.failedInitChild = null
    this.idleStopping = false
    this.restartAfterIdleStop = false
    this.status = 'starting'
    this.early = false
    this.lastActivityAt = this.now()
    this.record('start')
    const ahead = this.config.ahead?.take()
    let child: UtilityProcess
    try {
      child = ahead?.child ?? forkHost(this.config, this.runtime)
    } catch (error) {
      this.record('crash', 'fork failed')
      this.log.error('Could not start', error)
      this.scheduleRestart()
      return
    }
    this.child = child
    this.forwardOutput(child)
    child.on('message', (message: unknown) => this.receive(child, message))
    child.on('error', (type, location) => this.log.error(`${type} at ${location}`))
    this.exited = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.handleExit(child, code)
        resolve()
      })
    })
    const now = this.now()
    const readyMs = this.config.readyTimeoutMs ?? READY_TIMEOUT_MS
    const maxStartMs = Math.max(readyMs, this.config.maxStartMs ?? MAX_START_MS)
    this.startBeganAt = now
    this.startDeadlineAt = now + maxStartMs
    this.slowStart = false
    this.lastStartStep = null
    this.awaitReady(child, readyMs, false)
    try {
      const init = this.config.initMessage(this.policy.failedStarts, replacesSilent)
      const startMessages = this.config.startMessages?.() ?? []
      const first = (ahead && this.config.aheadMessages?.()) ?? []
      for (const message of [...first, init, ...startMessages]) child.postMessage(message)
      for (const message of ahead?.said ?? []) this.receive(child, message)
    } catch (error) {
      this.record('crash', 'init failed')
      this.log.error('Could not initialize process', error)
      if (this.child === child) {
        this.failedInitChild = child
        if (this.readyTimer) clearTimeout(this.readyTimer)
        this.readyTimer = null
        try {
          child.kill()
        } catch (killError) {
          this.log.error('Could not kill process after failed initialization', killError)
        }
      }
      return
    }
  }

  private awaitReady(child: UtilityProcess, timeoutMs: number, ceiling: boolean): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null
      if (child !== this.child || this.status !== 'starting') return
      this.killStalledStart(child, ceiling ? this.now() - this.startBeganAt : timeoutMs, ceiling)
    }, timeoutMs)
  }

  private killStalledStart(child: UtilityProcess, ms: number, ceiling: boolean): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    const step = this.lastStartStep ? ` (last step: ${this.lastStartStep})` : ''
    if (ceiling && !this.slowStart) {
      this.log.error(
        `No ready message within ${Math.max(0, Math.round(ms))} ms total startup limit${step}; killing it`,
      )
    } else {
      const shownMs = this.slowStart ? SLOW_START_MS : ms
      this.log.error(`No ready message within ${shownMs} ms${step}; killing it`)
    }
    child.kill()
  }

  private receive(child: UtilityProcess, message: unknown): void {
    if (child !== this.child || child === this.failedInitChild) return
    if (typeof message !== 'object' || message === null) return
    this.heard = true
    if (this.silentSince !== null) this.setSilent(null)
    // Whatever its state, or a process that is stopping would hold back its last messages.
    const confirmed = flowAnswer(message)
    if (confirmed) {
      child.postMessage(confirmed)
      return
    }
    if (isInspectorMessage(message)) {
      this.runtime.onInspector(this.config.label, message.url)
      return
    }
    const typed = message as FromChild
    if (typeof typed.type !== 'string') return
    if (this.config.alive && typed.type === this.config.alive.answer) {
      this.config.alive.onAnswer?.(typed)
      return
    }
    if (typed.type === this.config.readyType) {
      if (this.readyTimer) clearTimeout(this.readyTimer)
      this.readyTimer = null
      this.slowStart = false
      this.lastStartStep = null
      if (this.status !== 'starting') return
      this.status = 'ready'
      this.lastActivityAt = this.now()
      this.policy.ready(this.now())
      this.record('ready', child.pid ? `pid ${child.pid}` : undefined)
      this.log.info(`Ready (pid ${child.pid ?? 'unknown'})`)
      const pending = [...this.pendingConnects.values()]
      this.pendingConnects.clear()
      for (const webContents of pending) this.handOff(webContents)
      try {
        this.config.onReady?.()
      } catch (error) {
        this.log.error('Ready handler failed', error)
      }
      this.watchAlive()
      this.scheduleIdleCheck()
      return
    }
    if (typed.type === this.config.earlyType) {
      if (this.status !== 'starting') return
      this.early = true
      for (const [id, webContents] of [...this.pendingConnects]) {
        if (this.handOff(webContents, true)) this.pendingConnects.delete(id)
      }
      return
    }
    if (typed.type === this.config.slowStartType) {
      if (this.status === 'starting') {
        this.slowStart = true
        this.startDeadlineAt = this.now() + SLOW_START_MS
        this.awaitReady(child, SLOW_START_MS, true)
      }
      return
    }
    if (this.config.progressType && typed.type === this.config.progressType) {
      if (this.status !== 'starting') return
      const step = startStepOf(message)
      if (step) this.lastStartStep = step
      if (this.slowStart) return
      const remaining = this.startDeadlineAt - this.now()
      const readyMs = this.config.readyTimeoutMs ?? READY_TIMEOUT_MS
      if (remaining <= 0) {
        this.killStalledStart(child, this.now() - this.startBeganAt, true)
        return
      }
      this.awaitReady(child, Math.min(readyMs, remaining), remaining <= readyMs)
      return
    }
    if (typed.type === this.config.renewingType) {
      this.renewing = true
      return
    }
    if (typed.type === this.config.stuckType) {
      const { message: reason } = message as { message?: unknown }
      if (typeof reason === 'string') this.stuck = reason
      return
    }
    if (typed.type === this.config.stoppedType) {
      this.cleanStop = true
      return
    }
    try {
      this.config.onMessage(typed)
    } catch (error) {
      this.log.error(`Failed to handle "${typed.type}"`, error)
    }
  }

  private handleExit(child: UtilityProcess, code: number): void {
    if (child !== this.child) return
    if (this.failedInitChild === child) this.failedInitChild = null
    this.clearIdleTimer()
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    this.slowStart = false
    this.lastStartStep = null
    this.child = null
    this.exited = null
    this.stopWatchingAlive()
    this.runtime.onInspector(this.config.label, null)
    const clean = this.cleanStop
    const wasIdleStop = this.idleStopping && !this.shutDown
    const shouldRestart = this.restartAfterIdleStop || this.pendingConnects.size > 0
    this.idleStopping = false
    this.restartAfterIdleStop = false
    const reason: UtilityHostExitReason = wasIdleStop
      ? 'idle'
      : this.status === 'stopping' || this.shutDown
        ? 'shutdown'
        : 'crash'
    try {
      this.config.onExit?.(clean, reason)
    } catch (error) {
      this.log.error('Exit handler failed', error)
    }
    if (wasIdleStop) {
      this.status = 'idle'
      this.record('exit', 'idle')
      this.log.info(`Stopped after idle with code ${code}`)
      // Release passive page clients silently so they do not respawn the host until next use.
      const pendingSet = new Set(this.pendingConnects.values())
      for (const webContents of [...this.clients]) {
        if (pendingSet.has(webContents)) continue
        this.clients.delete(webContents)
        this.sendReset(webContents, false, false, true)
      }
      if (shouldRestart && !this.shutDown) this.spawn()
      return
    }
    if (this.status === 'stopping' || this.shutDown) {
      this.status = 'stopped'
      this.record('exit', `code ${code}`)
      this.log.info(`Stopped with code ${code}${clean ? '' : ' without reporting a clean stop'}`)
      return
    }
    if (this.renewing && clean) {
      this.record('exit', 'renewing')
      this.log.info('Starting it again, as it asked')
      this.resetClients(false)
      this.spawn()
      return
    }
    if (this.replacing) {
      this.record('exit', 'replaced')
      this.log.info('Starting another in its place, as the user asked')
      this.policy.reset()
      this.resetClients(false)
      this.spawn()
      return
    }
    this.record('crash', `code ${code}`)
    this.log.error(`Exited unexpectedly with code ${code}`)
    this.scheduleRestart()
  }

  private scheduleRestart(): void {
    const decision = this.policy.crashed(this.now())
    if (decision.kind === 'give-up') {
      this.status = 'failed'
      this.record('failed')
      this.log.error('Crashed too often; not restarting until asked')
      this.pendingConnects.clear()
      this.resetClients(true)
      return
    }
    this.status = 'waiting'
    this.record('restart-scheduled', `${decision.delayMs} ms`)
    this.resetClients(false)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.shutDown) this.spawn()
    }, decision.delayMs)
  }

  /** Gives the page a port; false when it is still to get one, once the process is ready. */
  private handOff(webContents: WebContents, early = false): boolean {
    const { channel, connectMessage } = this.config
    if (webContents.isDestroyed() || !this.child || !channel || !connectMessage) return true
    // A page that lost its process asks again once it loads again.
    if (webContents.isCrashed()) return true
    const message = connectMessage(this.runtime.windowIdOf(webContents), webContents, early)
    if (!message) return false
    const { port1, port2 } = this.runtime.createMessageChannel()
    try {
      webContents.postMessage(`${channel}:port`, early ? { early } : null, [port2])
    } catch (error) {
      // The frame can go before the page's gone event; that page asks again too.
      this.log.warn(`Could not hand a port to a page that is going away: ${String(error)}`)
      return true
    }
    this.child.postMessage(message, [port1])
    return true
  }

  private resetClients(failed: boolean): void {
    for (const webContents of this.clients) this.sendReset(webContents, failed)
  }

  private sendReset(
    webContents: WebContents,
    failed: boolean,
    revoked = false,
    idle = false,
  ): void {
    if (webContents.isDestroyed() || !this.config.channel) return
    const event: HostResetEvent = {
      failed,
      ...(revoked ? { revoked: true } : {}),
      ...(idle ? { idle: true } : {}),
      ...(failed && !revoked && this.stuck !== null ? { reason: this.stuck } : {}),
    }
    webContents.send(`${this.config.channel}:reset`, event)
  }

  private forwardOutput(child: UtilityProcess): void {
    // A host writes its own log; its stdout only echoes that in development. Its stderr holds what
    // it could not log, such as a crash before its log opened.
    forwardOutputLines(child.stdout, (line) => console.log(line))
    forwardOutputLines(child.stderr, (line) => this.log.warn(line))
  }

  private record(event: UtilityHostEvent['event'], detail?: string): void {
    this.events.push({ at: this.now(), event, ...(detail ? { detail } : {}) })
    if (this.events.length > HISTORY_LIMIT)
      this.events.splice(0, this.events.length - HISTORY_LIMIT)
  }
}
