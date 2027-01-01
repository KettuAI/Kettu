// One host under Node.js, as main's UtilityHost runs one in the desktop app: forked through its
// node-main.ts entry, restarted with main's backoff when it exits, and given up on after too many
// crashes. A host that takes ports listens on a private socket, the same one for every process it
// runs, so what was told the path can still reach it after a restart.

import { fork, type ChildProcess } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { STOP_TIMEOUT_MS } from '@shared/host-stop'
import { isInspectorMessage } from '@shared/log/debug-inspector'
import { forwardOutputLines } from '@shared/log/forward-output'
import { privateSocketPath, type SocketPath } from '@shared/socket-port'
import type { Logger } from '../main/log'
import {
  DEFAULT_RESTART_POLICY,
  RestartPolicy,
  type RestartPolicyOptions,
} from '../main/restart-policy'

export type HostState =
  | 'idle' // never started
  | 'starting' // forked, waiting for its ready message
  | 'ready'
  | 'waiting' // exited, restart scheduled
  | 'failed' // crashed too often; not restarted again
  | 'stopping'
  | 'stopped'

export interface HostTimings {
  readyMs: number
  /** Hard total timeout while starting even when progress keeps arriving (default 120 s). */
  maxStartMs?: number
  stopMs: number
  killGraceMs: number
}

// Main's UtilityHost waits as long.
/** Main's MAX_START_MS. */
const MAX_START_MS = 120_000
/** Main's SLOW_START_MS. */
const SLOW_START_MS = 30 * 60_000
const TIMINGS: HostTimings = {
  readyMs: 20_000,
  maxStartMs: MAX_START_MS,
  stopMs: STOP_TIMEOUT_MS,
  killGraceMs: 2000,
}

/** Extracts a safe static step label from a startup progress message. */
function startStepOf(message: unknown): string | null {
  const step = (message as { step?: unknown }).step
  if (typeof step !== 'string' || step.length === 0 || step.length > 64) return null
  return /^[a-z0-9._-]+$/i.test(step) ? step : null
}

/** A program that takes Node.js's messages without being Node.js. */
export interface HostProgram<ToChild> {
  file: string
  /** The argument that has it run as this host. */
  command: string
  /** A message as the program takes it. */
  encode(message: ToChild): object
}

export interface ForkedHostConfig<ToChild, FromChild extends { type: string }> {
  log: Logger
  modulePath: string
  /** Another program to run in place of the module; null for the module after all. */
  program?(): HostProgram<ToChild> | null
  /** Names the folder of the socket the host takes ports on; null for a host that takes none. */
  socketName: string | null
  env: NodeJS.ProcessEnv
  /** Extra Node.js flags for the forked host process (never inherits the daemon's own flags). */
  execArgv?: readonly string[]
  /** `failedStarts` counts as main's UtilityHost counts it. */
  initMessage(socketPath: string | null, failedStarts: number): ToChild
  /** What follows init at each start, before any other message, as main's UtilityHost sends. */
  startMessages?(): ToChild[]
  shutdownMessage: ToChild
  readyType: FromChild['type']
  stoppedType: FromChild['type']
  /** As main's UtilityHost takes them. */
  renewingType?: FromChild['type']
  slowStartType?: FromChild['type']
  progressType?: FromChild['type']
  stuckType?: FromChild['type']
  onMessage(message: FromChild): void
  onReady?(): void
  /** Called once a process is gone; `clean` is false for a crash or a kill. */
  onExit?(clean: boolean): void
  /** Where the process's inspector listens in a debug run, or null once it is gone. */
  inspector?(url: string | null): void
  timings?: HostTimings
  policy?: RestartPolicyOptions
  /** Clock function for deterministic timer tests. */
  now?: () => number
}

class Unavailable extends Error {}

const FAILED = 'down: it exited too often'
const STOPPING = 'stopping'

/** Why a host cannot be reached: it failed, or the daemon is stopping. */
export function isUnavailable(error: unknown): error is Error {
  return error instanceof Unavailable
}

interface Waiter {
  resolve(): void
  reject(error: Error): void
}

export class ForkedHost<ToChild, FromChild extends { type: string }> {
  private child: ChildProcess | null = null
  private program: HostProgram<ToChild> | null = null
  private failedInitChild: ChildProcess | null = null
  private folder: SocketPath | null = null
  private status: HostState = 'idle'
  private readonly policy: RestartPolicy
  private readonly timings: HostTimings
  private readonly now: () => number
  private readonly waiters: Waiter[] = []
  private restartTimer: NodeJS.Timeout | null = null
  private readyTimer: NodeJS.Timeout | null = null
  private startBeganAt = 0
  private startDeadlineAt = 0
  private slowStart = false
  private lastStartStep: string | null = null
  private exited: Promise<void> | null = null
  private cleanStop = false
  private renewing = false
  private stuck: string | null = null
  private shutDown = false
  private restartCount = 0
  /** Settles, never rejecting, once the start in progress is over. */
  private starting: Promise<void> | null = null
  /** The latest start, renewal or stop; an earlier one that is still waiting gives way to it. */
  private turn = 0

  constructor(private readonly config: ForkedHostConfig<ToChild, FromChild>) {
    this.policy = new RestartPolicy(config.policy ?? DEFAULT_RESTART_POLICY)
    this.timings = config.timings ?? TIMINGS
    this.now = config.now ?? Date.now
  }

  get state(): HostState {
    return this.status
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  /** How many times the host was restarted after it exited. */
  get restarts(): number {
    return this.restartCount
  }

  /** The socket the host takes ports on, from its first start until it is stopped. */
  get socketPath(): string | null {
    return this.folder?.path ?? null
  }

  /** Starts the process if it is not running; a no-op once stopped, failed or waiting. */
  start(): void {
    if (this.shutDown || this.status !== 'idle') return
    void this.spawn()
  }

  /** A restart the owner asked for after the host failed, as main's; ignored in any other state. */
  restart(): boolean {
    if (this.shutDown || this.status !== 'failed') return false
    this.policy.reset()
    this.config.log.info('Restarting, as the owner asked')
    void this.spawn()
    return true
  }

  /** Settles once the host is ready, starting it if it never ran; rejects once it cannot run. */
  ready(): Promise<void> {
    if (this.status === 'ready') return Promise.resolve()
    if (this.shutDown || this.status === 'failed') {
      return Promise.reject(
        new Unavailable(this.status === 'failed' ? (this.stuck ?? FAILED) : STOPPING),
      )
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
      this.start()
    })
  }

  /** Posts to the process if it runs; messages sent before it is ready wait behind its init. */
  post(message: ToChild): boolean {
    const child = this.child
    if (!child?.connected || this.status === 'stopping') return false
    try {
      child.send(this.encode(message))
      return true
    } catch (error) {
      this.config.log.warn(`Could not send message: ${(error as Error).message}`)
      return false
    }
  }

  /** Kills a process that stopped answering; it restarts as after a crash. */
  kill(): void {
    if (this.status !== 'ready' || !this.child) return
    this.config.log.error('It stopped answering; killing it')
    this.child.kill('SIGKILL')
  }

  /**
   * Asks the process to exit and waits for it, killing it if it does not, then removes its socket.
   * Nothing restarts afterwards.
   */
  async stop(): Promise<void> {
    this.shutDown = true
    this.turn++
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.rejectWaiters(STOPPING)
    if (!(await this.end())) this.status = 'stopped'
    await this.removeFolder()
  }

  /**
   * Stops the process as stop() does and starts a new one at once, with a new init message, on
   * the socket it had; it counts as no crash. A no-op once stopped or failed. Of renewals that
   * overlap, the last one starts the process.
   */
  async renew(): Promise<void> {
    if (this.shutDown || this.status === 'failed') return
    this.config.log.info('Renewing it')
    const turn = ++this.turn
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    await this.end()
    // stop() or another start came while the process ended.
    if (turn !== this.turn) return
    await this.spawn()
  }

  /**
   * Asks the process to exit and waits for it, killing it if it does not; false without one. A
   * start in progress is over first, so that its process cannot come up afterwards.
   */
  private async end(): Promise<boolean> {
    while (this.starting) await this.starting
    const child = this.child
    const exited = this.exited
    if (!child || !exited) return false
    const asked = this.status === 'stopping'
    this.status = 'stopping'
    if (!asked && child.connected) {
      try {
        child.send(this.config.shutdownMessage as object)
      } catch (error) {
        this.config.log.warn(`Could not send shutdown message: ${(error as Error).message}`)
      }
    }
    if (!(await settles(exited, this.timings.stopMs))) {
      this.config.log.warn(`Did not exit within ${this.timings.stopMs} ms; killing it`)
      child.kill('SIGTERM')
      if (!(await settles(exited, this.timings.killGraceMs))) {
        child.kill('SIGKILL')
        if (!(await settles(exited, this.timings.killGraceMs))) {
          this.config.log.error(
            `Did not exit within ${this.timings.killGraceMs} ms after SIGKILL; abandoning pid ${child.pid ?? 'unknown'}`,
          )
          if (this.child === child) {
            if (this.readyTimer) clearTimeout(this.readyTimer)
            this.readyTimer = null
            this.slowStart = false
            this.lastStartStep = null
            this.failedInitChild = null
            this.child = null
            this.exited = null
            this.config.inspector?.(null)
            if (this.shutDown) this.status = 'stopped'
          }
        }
      }
    }
    return true
  }

  /** Starts a process once the start before it is over, unless a later turn came meanwhile. */
  private spawn(): Promise<void> {
    const turn = ++this.turn
    this.status = 'starting'
    const before = this.starting
    const start = before ? before.then(() => this.launch(turn)) : this.launch(turn)
    const over: Promise<void> = start
      .catch((error: unknown) => {
        this.config.log.error('Start failed unexpectedly', error)
      })
      .then(() => {
        if (this.starting === over) this.starting = null
      })
    this.starting = over
    return over
  }

  private async launch(turn: number): Promise<void> {
    if (turn !== this.turn) return
    this.cleanStop = false
    this.renewing = false
    this.stuck = null
    this.failedInitChild = null
    this.status = 'starting'
    let socketPath: string | null = null
    try {
      if (this.config.socketName) {
        if (!this.folder) {
          const folder = await privateSocketPath(this.config.socketName)
          if (turn !== this.turn) {
            await this.discard(folder)
            return
          }
          this.folder = folder
        }
        socketPath = this.folder.path
        // Left by a process that was killed, which would keep the next one from listening.
        if (process.platform !== 'win32') await rm(socketPath, { force: true })
      }
    } catch (error) {
      this.config.log.error('Could not prepare its socket', error)
      // A later turn starts the process itself, or wants none.
      if (turn === this.turn) this.scheduleRestart()
      return
    }
    if (turn !== this.turn) return
    let child: ChildProcess
    try {
      const program = this.config.program?.() ?? null
      this.program = program
      child = fork(program?.command ?? this.config.modulePath, [], {
        ...(program ? { execPath: program.file } : {}),
        env: this.config.env,
        // Never the daemon's own flags, such as --inspect, which a second process cannot take.
        execArgv: this.config.execArgv ? [...this.config.execArgv] : [],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        // A group of its own, so Ctrl+C in the daemon's terminal reaches the daemon alone, which
        // stops the host in order; without the daemon the host stops when its IPC disconnects.
        detached: true,
        // Prevent each forked host from opening a console window on Windows.
        windowsHide: true,
      })
    } catch (error) {
      this.config.log.error('Could not start', error)
      this.scheduleRestart()
      return
    }
    this.child = child
    this.forwardOutput(child)
    child.on('message', (message: unknown) => this.receive(child, message))
    this.exited = new Promise((resolve) => {
      let done = false
      const exit = (detail: string): void => {
        if (done) return
        done = true
        this.handleExit(child, detail)
        resolve()
      }
      child.once('exit', (code, signal) => exit(signal ? `signal ${signal}` : `code ${code}`))
      // A process that never started reports this alone.
      child.on('error', (error) => {
        this.config.log.error('Process error', error)
        if (child.pid === undefined) exit('no process')
      })
    })
    const now = this.now()
    const maxStartMs = Math.max(this.timings.readyMs, this.timings.maxStartMs ?? MAX_START_MS)
    this.startBeganAt = now
    this.startDeadlineAt = now + maxStartMs
    this.slowStart = false
    this.lastStartStep = null
    this.awaitReady(child, this.timings.readyMs, false)
    try {
      const init = this.config.initMessage(socketPath, this.policy.failedStarts)
      const startMessages = this.config.startMessages?.() ?? []
      child.send(this.encode(init))
      for (const message of startMessages) child.send(this.encode(message))
    } catch (error) {
      this.config.log.error('Could not initialize process', error)
      if (this.child === child) {
        this.failedInitChild = child
        if (this.readyTimer) clearTimeout(this.readyTimer)
        this.readyTimer = null
        try {
          child.kill('SIGKILL')
        } catch (killError) {
          this.config.log.error('Could not kill process after failed initialization', killError)
        }
      }
      return
    }
  }

  private encode(message: ToChild): object {
    return this.program?.encode(message) ?? (message as object)
  }

  private awaitReady(child: ChildProcess, timeoutMs: number, ceiling: boolean): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null
      if (child !== this.child || this.status !== 'starting') return
      this.killStalledStart(child, ceiling ? this.now() - this.startBeganAt : timeoutMs, ceiling)
    }, timeoutMs)
  }

  private killStalledStart(child: ChildProcess, ms: number, ceiling: boolean): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    const step = this.lastStartStep ? ` (last step: ${this.lastStartStep})` : ''
    if (ceiling && !this.slowStart) {
      this.config.log.error(
        `No ready message within ${Math.max(0, Math.round(ms))} ms total startup limit${step}; killing it`,
      )
    } else {
      const shownMs = this.slowStart ? SLOW_START_MS : ms
      this.config.log.error(`No ready message within ${shownMs} ms${step}; killing it`)
    }
    child.kill('SIGKILL')
  }

  private receive(child: ChildProcess, message: unknown): void {
    if (child !== this.child || child === this.failedInitChild) return
    if (typeof message !== 'object' || message === null) return
    if (isInspectorMessage(message)) {
      this.config.inspector?.(message.url)
      return
    }
    const typed = message as FromChild
    if (typeof typed.type !== 'string') return
    if (typed.type === this.config.readyType) {
      if (this.readyTimer) clearTimeout(this.readyTimer)
      this.readyTimer = null
      this.slowStart = false
      this.lastStartStep = null
      if (this.status !== 'starting') return
      this.status = 'ready'
      this.policy.ready(this.now())
      this.config.log.info(`Ready (pid ${child.pid})`)
      for (const waiter of this.waiters.splice(0)) waiter.resolve()
      try {
        this.config.onReady?.()
      } catch (error) {
        this.config.log.error('Ready handler failed', error)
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
      if (remaining <= 0) {
        this.killStalledStart(child, this.now() - this.startBeganAt, true)
        return
      }
      this.awaitReady(
        child,
        Math.min(this.timings.readyMs, remaining),
        remaining <= this.timings.readyMs,
      )
      return
    }
    if (typed.type === this.config.renewingType) {
      this.renewing = true
      return
    }
    if (typed.type === this.config.stuckType) {
      const { message: reason } = message as { message?: unknown }
      if (typeof reason !== 'string') return
      this.stuck = reason
      this.config.log.error(reason)
      return
    }
    if (typed.type === this.config.stoppedType) {
      this.cleanStop = true
      return
    }
    try {
      this.config.onMessage(typed)
    } catch (error) {
      this.config.log.error(`Failed to handle "${typed.type}"`, error)
    }
  }

  private handleExit(child: ChildProcess, detail: string): void {
    if (child !== this.child) return
    if (this.failedInitChild === child) this.failedInitChild = null
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = null
    this.slowStart = false
    this.lastStartStep = null
    this.child = null
    this.exited = null
    this.config.inspector?.(null)
    const clean = this.cleanStop
    // Transition status before invoking onExit so callbacks and immediate retries see the
    // non-ready state instead of a stale 'ready' with no child process.
    if (this.status === 'stopping' || this.shutDown) {
      this.status = 'stopped'
      this.config.log.info(
        `Stopped with ${detail}${clean ? '' : ' without reporting a clean stop'}`,
      )
    } else if (this.renewing && clean) {
      this.config.log.info('Starting it again, as it asked')
      this.scheduleRestart('renew')
    } else {
      this.config.log.error(`Exited unexpectedly with ${detail}`)
      this.scheduleRestart('crash')
    }
    try {
      this.config.onExit?.(clean)
    } catch (error) {
      this.config.log.error('Exit handler failed', error)
    }
  }

  private scheduleRestart(reason: 'crash' | 'renew' = 'crash'): void {
    if (this.shutDown) {
      this.status = 'stopped'
      return
    }
    const decision = this.policy.crashed(this.now())
    if (decision.kind === 'give-up') {
      this.status = 'failed'
      this.config.log.error(
        reason === 'renew'
          ? 'Renewed too often; not restarting it'
          : 'Crashed too often; not restarting it',
      )
      this.rejectWaiters(this.stuck ?? FAILED)
      return
    }
    this.status = 'waiting'
    this.restartCount++
    this.config.log.info(
      reason === 'renew'
        ? `Restarting in ${decision.delayMs} ms, as it asked`
        : `Restarting in ${decision.delayMs} ms`,
    )
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.shutDown) void this.spawn()
    }, decision.delayMs)
  }

  private async removeFolder(): Promise<void> {
    const folder = this.folder
    this.folder = null
    if (folder) await this.discard(folder)
  }

  private async discard(folder: SocketPath): Promise<void> {
    await folder.remove().catch((error: unknown) => {
      this.config.log.warn(`Could not remove its socket folder: ${(error as Error).message}`)
    })
  }

  private rejectWaiters(reason: string): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Unavailable(reason))
  }

  private forwardOutput(child: ChildProcess): void {
    // A host writes its own log; its stdout only echoes that to a terminal. Its stderr holds what
    // it could not log, such as a crash before its log opened.
    forwardOutputLines(child.stdout, (line) => {
      if (process.stdout.isTTY) process.stdout.write(`${line}\n`)
    })
    forwardOutputLines(child.stderr, (line) => this.config.log.warn(line))
  }
}

/** Whether `promise` settles within `ms`. */
function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}
