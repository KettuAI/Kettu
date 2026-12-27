// Cua Driver as computer use runs it: `cua-driver mcp --direct --legacy-mcp --no-overlay`, a child
// of this host spoken to over stdio, started on the first call and ended when idle, on Stop and at
// shutdown. As a direct child it is in Kettu's responsibility chain, so macOS answers its
// permission checks with Kettu's grants, and in embedded mode it never prompts or relaunches
// itself.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ComputerPermissions } from '@shared/computer-use'
import { processControl, toolLimits } from '../process-tree'
import type { LogFn } from '../storage'

/**
 * CLI arguments for direct embedded stdio MCP using the per-tool legacy surface.
 * `--no-overlay` disables Cua Driver's built-in cursor overlay so it does not duplicate Kettu's
 * own ControlPointer on Windows and Linux.
 */
export const DRIVER_MCP_ARGS = ['mcp', '--direct', '--legacy-mcp', '--no-overlay'] as const

/** An idle driver ends after this; the next call starts it again. */
export const DRIVER_IDLE_MS = 5 * 60_000
/** A call the driver does not answer in this time fails. */
export const DRIVER_CALL_MS = 60_000
/** Startup MCP handshake timeout before tearing down a hung driver. */
export const DRIVER_CONNECT_MS = 15_000
/** Maximum time to wait for graceful driver close before escalating to a forced kill. */
export const DRIVER_CLOSE_MS = 4_500
/** Maximum time to wait for stdio close after a forced kill. */
export const DRIVER_FORCE_CLOSE_MS = 1_000
/** Time limit for Windows `taskkill /T /F` when terminating a wedged driver. */
export const DRIVER_KILL_MS = 5_000
/** Consecutive MCP `-32001` timeouts on a session before tearing it down to respawn fresh. */
export const DRIVER_TIMEOUT_RESET_THRESHOLD = 1
/** Sliding window used to detect repeated unexpected `cua-driver` crashes. */
export const DRIVER_CRASH_WINDOW_MS = 60_000
/** Unexpected driver crashes within `DRIVER_CRASH_WINDOW_MS` that open the crash breaker. */
export const DRIVER_CRASH_LIMIT = 3
/** Cooldown while the crash breaker is open so retries cannot trigger repeated crash loops. */
export const DRIVER_CRASH_COOLDOWN_MS = 30_000
/** JSON-RPC / MCP SDK error code for a timed-out request. */
export const MCP_REQUEST_TIMEOUT_CODE = -32001
/** JSON-RPC / MCP SDK error code for a closed transport connection. */
const MCP_CONNECTION_CLOSED_CODE = -32000

const CONNECTION_ERROR_CODES = new Set([
  'EPIPE',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
])

/** What a desktop session needs to reach its display, accessibility bus and input. */
const DESKTOP_VARIABLES = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TMP',
  'TEMP',
]

/**
 * The driver's environment beside the MCP SDK's safe defaults: the desktop session's variables,
 * and the switches that keep it embedded, off the network and out of the unrestricted mode. No
 * variable of the user's own Cua setup passes, so none can change its mode or reports.
 */
export function driverEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of DESKTOP_VARIABLES) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  // Without it the driver reaches a Wayland desktop only through XWayland.
  if (env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY)
    out.CUA_DRIVER_RS_ENABLE_WAYLAND = '1'
  return {
    ...out,
    CUA_DRIVER_EMBEDDED: '1',
    // Its usage reports are on by default; this switch wins over every other setting.
    DO_NOT_TRACK: '1',
    // Otherwise it asks GitHub and cua.ai for a newer release on every start.
    CUA_DRIVER_RS_UPDATE_CHECK: 'false',
    CUA_DRIVER_DISABLE_UNRESTRICTED: '1',
  }
}

/** Whether `error` is an MCP `-32001` request timeout (or equivalent timeout error). */
export function isMcpTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code === MCP_REQUEST_TIMEOUT_CODE || code === 'ETIMEDOUT') return true
  if (typeof message === 'string') {
    return /MCP error -32001\b/i.test(message) || /\brequest timed out\b/i.test(message)
  }
  return false
}

/** Whether `error` indicates a closed or broken MCP stdio transport that needs a fresh driver. */
export function isMcpConnectionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code === MCP_CONNECTION_CLOSED_CODE) return true
  if (typeof code === 'string' && CONNECTION_ERROR_CODES.has(code)) return true
  if (typeof message === 'string') {
    return (
      /MCP error -32000\b/i.test(message) ||
      /\bconnection closed\b/i.test(message) ||
      /\bnot connected\b/i.test(message)
    )
  }
  return false
}

export interface DriverCrashDetails {
  readonly tool?: string
  readonly crashCount: number
  readonly circuitOpen: boolean
  /** True when the call was refused before spawning because the crash breaker was already open. */
  readonly blockedByCircuit: boolean
  readonly retryAfterMs?: number
  readonly detail?: string
  readonly cause?: unknown
}

/**
 * Raised when `cua-driver` exits unexpectedly mid-call (such as a native `SIGSEGV`) or when
 * repeated crashes have temporarily opened the crash-loop circuit breaker.
 */
export class ComputerDriverCrashError extends Error {
  readonly code = 'driver_crashed' as const
  readonly tool?: string
  readonly crashCount: number
  readonly circuitOpen: boolean
  readonly blockedByCircuit: boolean
  readonly retryAfterMs?: number
  readonly detail?: string

  constructor(message: string, details: DriverCrashDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'ComputerDriverCrashError'
    this.tool = details.tool
    this.crashCount = details.crashCount
    this.circuitOpen = details.circuitOpen
    this.blockedByCircuit = details.blockedByCircuit
    this.retryAfterMs = details.retryAfterMs
    this.detail = details.detail
  }
}

export function isDriverCrashError(error: unknown): error is ComputerDriverCrashError {
  return error instanceof ComputerDriverCrashError
}

export interface DriverCallOptions {
  /** Overrides `DRIVER_CALL_MS` for this call. */
  timeoutMs?: number
  /**
   * Whether an MCP `-32001` timeout on this call counts toward restarting the driver. Best-effort
   * background polls pass `false` so a short poll timeout cannot kill an active foreground call.
   */
  resetOnTimeout?: boolean
}

export interface DriverStderrLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface DriverTransportLike {
  readonly pid?: number | null
  readonly stderr?: DriverStderrLike | null
  onclose?: () => void
  onerror?: (error: Error) => void
  start?(): Promise<void>
  close(): Promise<void>
}

export interface DriverClientLike {
  onclose?: () => void
  onerror?: (error: Error) => void
  connect(transport: DriverTransportLike, options?: { timeout?: number }): Promise<void>
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { timeout?: number },
  ): Promise<unknown>
  close(): Promise<void>
}

export interface DriverConnection {
  client: DriverClientLike
  transport: DriverTransportLike
}

export interface ComputerDriverDeps {
  /** The `cua-driver` program the app ships. */
  path: string
  log: LogFn
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  idleMs?: number
  callTimeoutMs?: number
  connectTimeoutMs?: number
  closeTimeoutMs?: number
  timeoutResetThreshold?: number
  crashWindowMs?: number
  crashLimit?: number
  crashCooldownMs?: number
  /** Test seam for creating the MCP client and transport. */
  createConnection?: () => Promise<DriverConnection>
  /** Test seam for force-terminating a wedged child PID. */
  killPid?: (pid: number) => Promise<void>
}

interface CrashState {
  crashCount: number
  circuitOpen: boolean
  retryAfterMs?: number
}

interface DriverSession {
  readonly id: number
  client: DriverClientLike | null
  transport: DriverTransportLike | null
  pid: number | null
  ready: Promise<DriverClientLike>
  tail: string
  exitDetail: string
  closing: Promise<void> | null
  closed: boolean
  unexpectedExit: boolean
  crashRecorded: boolean
  forceKilled: boolean
  consecutiveTimeouts: number
}

function loadClient() {
  return Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]).then(([client, stdio]) => ({ ...client, ...stdio }))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Resolves `true` if `promise` settles within `ms`, or `false` on timeout. Never rejects. */
function waitBounded(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    promise.then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      () => {
        clearTimeout(timer)
        resolve(true)
      },
    )
  })
}

async function killDriverPid(pid: number, platform: NodeJS.Platform, log: LogFn): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  if (platform === 'win32') {
    // Use `taskkill /T /F` on Windows so a wedged cua-driver.exe and any child helper processes
    // exit immediately and release inherited stdio handles.
    const control = processControl('win32', {
      limits: { ...toolLimits('win32'), taskkillMs: DRIVER_KILL_MS },
    })
    try {
      await control.taskkill([pid])
    } catch (error) {
      log('warn', `Could not taskkill Cua Driver process ${pid}: ${errorMessage(error)}`)
    }
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      log('warn', `Could not kill Cua Driver process ${pid}: ${errorMessage(error)}`)
    }
  }
}

export class ComputerDriver {
  private session: DriverSession | null = null
  private retiring: Promise<void> | null = null
  private idle: ReturnType<typeof setTimeout> | null = null
  /** Calls in flight; the driver never ends for idleness while one runs. */
  private running = 0
  private nextSessionId = 1
  /** Incremented by explicit `stop()` so callers waiting on teardown abort instead of respawning. */
  private stopEpoch = 0
  /** Timestamps of unexpected driver exits within the active sliding crash window. */
  private crashTimestamps: number[] = []
  /** Epoch timestamp until which respawns are paused after hitting the crash-loop limit. */
  private crashCooldownUntil = 0

  constructor(private readonly deps: ComputerDriverDeps) {}

  /** Calls one of the driver's tools; a driver that exited or timed out is started fresh. */
  async call(
    tool: string,
    args: Record<string, unknown>,
    options?: DriverCallOptions,
  ): Promise<CallToolResult> {
    this.running++
    this.clearIdle()
    const timeoutMs = options?.timeoutMs ?? this.deps.callTimeoutMs ?? DRIVER_CALL_MS
    const resetOnTimeout = options?.resetOnTimeout ?? true
    const callEpoch = this.stopEpoch
    let session: DriverSession | null = null
    try {
      const acquired = await this.acquire(tool)
      session = acquired.session
      const result = (await acquired.client.callTool({ name: tool, arguments: args }, undefined, {
        timeout: timeoutMs,
      })) as CallToolResult
      session.consecutiveTimeouts = 0
      return result
    } catch (error) {
      if (session) {
        const intentionalStop = this.stopEpoch !== callEpoch || session.closing !== null
        await this.handleCallFailure(
          session,
          tool,
          timeoutMs,
          resetOnTimeout,
          intentionalStop,
          error,
        )
        if (!intentionalStop && (session.unexpectedExit || isMcpConnectionError(error))) {
          session.unexpectedExit = true
          const crash = this.recordCrash(session)
          throw this.buildCrashError(tool, crash, session.exitDetail, error, false)
        }
      }
      throw error
    } finally {
      this.running--
      this.armIdle()
    }
  }

  /** Ends the driver, and with it any call still in flight. Never rejects. */
  async stop(): Promise<void> {
    this.stopEpoch++
    this.clearIdle()
    this.crashTimestamps = []
    this.crashCooldownUntil = 0
    const session = this.session
    this.session = null
    if (session) await this.teardownSession(session, 'stopped', false)
    if (this.retiring) await this.retiring.catch(() => {})
  }

  private async acquire(
    tool: string,
  ): Promise<{ session: DriverSession; client: DriverClientLike }> {
    const epoch = this.stopEpoch
    while (this.retiring) {
      await this.retiring.catch(() => {})
      if (this.stopEpoch !== epoch) throw new Error('Cua Driver was stopped')
    }
    const openCircuit = this.openCircuitState()
    if (openCircuit) {
      throw this.buildCrashError(tool, openCircuit, '', undefined, true)
    }
    const session = this.session ?? this.startSession()
    const client = await session.ready
    if (this.stopEpoch !== epoch || session.closing || session.closed) {
      throw new Error('Cua Driver was stopped')
    }
    return { session, client }
  }

  private startSession(): DriverSession {
    const session: DriverSession = {
      id: this.nextSessionId++,
      client: null,
      transport: null,
      pid: null,
      ready: null as unknown as Promise<DriverClientLike>,
      tail: '',
      exitDetail: '',
      closing: null,
      closed: false,
      unexpectedExit: false,
      crashRecorded: false,
      forceKilled: false,
      consecutiveTimeouts: 0,
    }
    this.session = session
    session.ready = this.openSession(session)
    // Prevent an unhandled rejection if `stop()` tears down a starting session with no caller awaiting.
    session.ready.catch(() => {})
    return session
  }

  private async createConnection(): Promise<DriverConnection> {
    if (this.deps.createConnection) return this.deps.createConnection()
    const sdk = await loadClient()
    const transport = new sdk.StdioClientTransport({
      command: this.deps.path,
      args: [...DRIVER_MCP_ARGS],
      env: driverEnv(this.deps.env ?? process.env),
      stderr: 'pipe',
    })
    const client = new sdk.Client({ name: 'kettu', version: '1' })
    return { client: client as unknown as DriverClientLike, transport }
  }

  private async openSession(session: DriverSession): Promise<DriverClientLike> {
    const startEpoch = this.stopEpoch
    let connection: DriverConnection
    try {
      connection = await this.createConnection()
    } catch (error) {
      if (this.session === session) this.session = null
      throw error
    }

    const { client, transport } = connection
    session.client = client
    session.transport = transport

    transport.stderr?.on('data', (chunk: Buffer | string) => {
      session.tail = (session.tail + chunk.toString()).slice(-2_000)
    })
    // Guard against unhandled 'error' events on stderr streams crashing the agent host.
    transport.stderr?.on('error', (error: Error) => {
      if (session.closed || session.closing) return
      this.deps.log('warn', `Cua Driver stderr error: ${errorMessage(error)}`)
    })

    client.onerror = (error: Error) => {
      if (session.closed || session.closing) return
      this.deps.log('warn', `Cua Driver transport error: ${errorMessage(error)}`)
    }
    client.onclose = () => {
      session.closed = true
      const unexpected = this.session === session && !session.closing
      if (this.session === session) this.session = null
      if (unexpected) {
        session.unexpectedExit = true
        session.exitDetail = session.tail.trim().slice(-500)
        const crash = this.recordCrash(session)
        const limit = this.crashLimit()
        const pauseNote =
          crash.circuitOpen && crash.retryAfterMs !== undefined
            ? `; pausing respawns for ${Math.ceil(crash.retryAfterMs / 1_000)}s`
            : ''
        this.deps.log(
          'warn',
          session.exitDetail
            ? `Cua Driver exited unexpectedly (${crash.crashCount}/${limit}${pauseNote}): ${session.exitDetail}`
            : `Cua Driver exited unexpectedly (${crash.crashCount}/${limit}${pauseNote})`,
        )
      }
    }

    if (session.closing || this.session !== session) {
      await this.teardownSession(session, 'stopped before connect', false)
      throw new Error('Cua Driver was stopped while starting')
    }

    // Capture the spawned PID right after `transport.start()` so it remains available for forced
    // termination even if `initialize` times out and `Client.connect()` clears `transport.pid`.
    if (typeof transport.start === 'function') {
      const open = transport.start.bind(transport)
      transport.start = async () => {
        await open()
        if (typeof transport.pid === 'number') session.pid = transport.pid
        if (session.closing || this.session !== session) {
          await this.forceKillSession(session, session.pid)
          await transport.close().catch(() => {})
          throw new Error('Cua Driver was stopped while starting')
        }
      }
    }

    const connectTimeoutMs = this.deps.connectTimeoutMs ?? DRIVER_CONNECT_MS
    try {
      await client.connect(transport, { timeout: connectTimeoutMs })
    } catch (error) {
      if (typeof transport.pid === 'number') session.pid = transport.pid
      const intentionalStop = this.stopEpoch !== startEpoch || session.closing !== null
      const crashed = !intentionalStop && (session.unexpectedExit || isMcpConnectionError(error))
      let crash: CrashState | null = null
      if (crashed) {
        session.unexpectedExit = true
        if (!session.exitDetail) session.exitDetail = session.tail.trim().slice(-500)
        crash = this.recordCrash(session)
      }
      if (this.session === session) this.session = null
      await this.teardownSession(session, 'startup failed', isMcpTimeoutError(error) || crashed)
      if (crash) {
        throw this.buildCrashError(undefined, crash, session.exitDetail, error, false)
      }
      throw error
    }

    if (typeof transport.pid === 'number') session.pid = transport.pid
    if (session.closing || this.session !== session) {
      await this.teardownSession(session, 'stopped during connect', false)
      throw new Error('Cua Driver was stopped while starting')
    }

    this.deps.log('info', `Cua Driver started, process ${session.pid ?? 'unknown'}`)
    return client
  }

  private async handleCallFailure(
    session: DriverSession,
    tool: string,
    timeoutMs: number,
    resetOnTimeout: boolean,
    intentionalStop: boolean,
    error: unknown,
  ): Promise<void> {
    if (this.session !== session || session.closing || session.closed) return

    if (isMcpTimeoutError(error)) {
      if (!resetOnTimeout) return
      session.consecutiveTimeouts += 1
      const threshold = Math.max(
        1,
        this.deps.timeoutResetThreshold ?? DRIVER_TIMEOUT_RESET_THRESHOLD,
      )
      if (session.consecutiveTimeouts >= threshold) {
        this.deps.log(
          'warn',
          `Cua Driver timed out on ${tool} after ${timeoutMs}ms (${session.consecutiveTimeouts}/${threshold}); restarting driver`,
        )
        await this.teardownSession(session, `timeout on ${tool}`, true)
      } else {
        this.deps.log(
          'warn',
          `Cua Driver timed out on ${tool} after ${timeoutMs}ms (${session.consecutiveTimeouts}/${threshold})`,
        )
      }
      return
    }

    if (!intentionalStop && isMcpConnectionError(error)) {
      session.unexpectedExit = true
      if (!session.exitDetail) session.exitDetail = session.tail.trim().slice(-500)
      const crash = this.recordCrash(session)
      const limit = this.crashLimit()
      const pauseNote =
        crash.circuitOpen && crash.retryAfterMs !== undefined
          ? `; pausing respawns for ${Math.ceil(crash.retryAfterMs / 1_000)}s`
          : '; resetting driver'
      this.deps.log(
        'warn',
        `Cua Driver connection failed on ${tool} (${crash.crashCount}/${limit}): ${errorMessage(error)}${pauseNote}`,
      )
      await this.teardownSession(session, `connection error on ${tool}`, true)
    }
  }

  private crashLimit(): number {
    return Math.max(1, this.deps.crashLimit ?? DRIVER_CRASH_LIMIT)
  }

  private pruneCrashes(now: number): void {
    const windowMs = Math.max(1, this.deps.crashWindowMs ?? DRIVER_CRASH_WINDOW_MS)
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < windowMs)
    if (this.crashCooldownUntil > 0 && now >= this.crashCooldownUntil) {
      this.crashCooldownUntil = 0
    }
  }

  private openCircuitState(): CrashState | null {
    const now = Date.now()
    this.pruneCrashes(now)
    if (this.crashCooldownUntil <= now) return null
    return {
      crashCount: this.crashTimestamps.length,
      circuitOpen: true,
      retryAfterMs: Math.max(1, this.crashCooldownUntil - now),
    }
  }

  private recordCrash(session: DriverSession): CrashState {
    const now = Date.now()
    this.pruneCrashes(now)
    if (!session.crashRecorded) {
      session.crashRecorded = true
      this.crashTimestamps.push(now)
      if (this.crashTimestamps.length >= this.crashLimit()) {
        const cooldownMs = Math.max(1, this.deps.crashCooldownMs ?? DRIVER_CRASH_COOLDOWN_MS)
        this.crashCooldownUntil = Math.max(this.crashCooldownUntil, now + cooldownMs)
      }
    }
    const circuitOpen = this.crashCooldownUntil > now
    return {
      crashCount: this.crashTimestamps.length,
      circuitOpen,
      ...(circuitOpen ? { retryAfterMs: Math.max(1, this.crashCooldownUntil - now) } : {}),
    }
  }

  private buildCrashError(
    tool: string | undefined,
    crash: CrashState,
    detail: string,
    cause: unknown,
    blockedByCircuit: boolean,
  ): ComputerDriverCrashError {
    const suffix = detail ? `: ${detail}` : ''
    const message = blockedByCircuit
      ? `Cua Driver is paused after ${crash.crashCount} recent crashes`
      : tool
        ? `Cua Driver crashed during ${tool}${suffix}`
        : `Cua Driver crashed unexpectedly${suffix}`
    return new ComputerDriverCrashError(message, {
      ...(tool ? { tool } : {}),
      crashCount: crash.crashCount,
      circuitOpen: crash.circuitOpen,
      blockedByCircuit,
      ...(crash.retryAfterMs !== undefined ? { retryAfterMs: crash.retryAfterMs } : {}),
      ...(detail ? { detail } : {}),
      ...(cause !== undefined ? { cause } : {}),
    })
  }

  private async forceKillSession(session: DriverSession, pid: number | null): Promise<void> {
    if (session.forceKilled || pid === null) return
    session.forceKilled = true
    const platform = this.deps.platform ?? process.platform
    try {
      if (this.deps.killPid) await this.deps.killPid(pid)
      else await killDriverPid(pid, platform, this.deps.log)
    } catch (error) {
      this.deps.log('warn', `Could not terminate Cua Driver process ${pid}: ${errorMessage(error)}`)
    }
  }

  private teardownSession(session: DriverSession, reason: string, force: boolean): Promise<void> {
    if (this.session === session) this.session = null
    if (session.closing) {
      if (force && !session.closed) {
        const pid = session.pid ?? session.transport?.pid ?? null
        void this.forceKillSession(session, pid)
      }
      return session.closing
    }

    const closePromise = (async () => {
      const pid = session.pid ?? session.transport?.pid ?? null
      const closeTimeoutMs = force
        ? (this.deps.closeTimeoutMs ?? DRIVER_FORCE_CLOSE_MS)
        : (this.deps.closeTimeoutMs ?? DRIVER_CLOSE_MS)

      const closeTask = (async () => {
        try {
          if (session.client) await session.client.close()
          else if (session.transport) await session.transport.close()
        } catch (error) {
          this.deps.log('warn', `Cua Driver close failed (${reason}): ${errorMessage(error)}`)
        }
      })()

      if (force) {
        await this.forceKillSession(session, pid)
      }

      const finished = await waitBounded(closeTask, closeTimeoutMs)
      if (!finished || !session.closed) {
        const remainingPid = session.pid ?? session.transport?.pid ?? pid
        if (!session.forceKilled && remainingPid !== null) {
          await this.forceKillSession(session, remainingPid)
          await waitBounded(closeTask, this.deps.closeTimeoutMs ?? DRIVER_FORCE_CLOSE_MS)
        }
      }

      if (!session.closed) {
        session.closed = true
        // If the child never emitted 'close', invoke transport.onclose so Protocol._onclose()
        // clears timers and rejects any remaining in-flight calls on this dead session.
        try {
          session.transport?.onclose?.()
        } catch {
          // Ignore teardown callback errors.
        }
      }
    })().catch((error: unknown) => {
      this.deps.log('warn', `Cua Driver teardown error (${reason}): ${errorMessage(error)}`)
    })

    session.closing = closePromise
    const previous = this.retiring
    const retired = previous
      ? Promise.all([previous.catch(() => {}), closePromise]).then(() => {})
      : closePromise
    this.retiring = retired
    void retired.finally(() => {
      if (this.retiring === retired) this.retiring = null
    })
    return closePromise
  }

  private armIdle(): void {
    this.clearIdle()
    if (this.running > 0 || !this.session) return
    this.idle = setTimeout(
      () => void this.stop().catch(() => {}),
      this.deps.idleMs ?? DRIVER_IDLE_MS,
    )
    this.idle.unref?.()
  }

  private clearIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
  }
}

/**
 * Kettu's macOS grants as a driver started for the check reports them, read-only, without a
 * prompt: a new process, since a running one may keep an old Screen Recording answer. Null when
 * the answer is not one this knows.
 */
export async function probePermissions(
  deps: Omit<ComputerDriverDeps, 'idleMs'>,
): Promise<ComputerPermissions | null> {
  const driver = new ComputerDriver(deps)
  try {
    const result = await driver.call('check_permissions', { prompt: false })
    const found = result.structuredContent as Record<string, unknown> | undefined
    if (
      result.isError ||
      typeof found?.accessibility !== 'boolean' ||
      typeof found.screen_recording !== 'boolean'
    ) {
      return null
    }
    return { accessibility: found.accessibility, screenRecording: found.screen_recording }
  } finally {
    await driver.stop()
  }
}
