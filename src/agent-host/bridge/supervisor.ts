// On-demand supervisor for Kettu's local protocol conversion sidecar (`native/bridge`).
// Starts only when the first session needs protocol conversion, once the host has the installed
// bridge (downloaded the first time it is needed), issues independent per-process
// session token leases, replays active leases across crash restarts with backoff, retries on
// port collisions, exits after idle time with zero active leases, and stops with the agent host.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import type { ProviderAuthKind, ProviderProtocol } from '@shared/providers'
import { addLogSecret } from '@shared/log/process-log'
import {
  encodeBridgeMessage,
  parseBridgeMessage,
  ProtocolConversionError,
  toBridgeWireProtocol,
  type BridgeConversionFailure,
  type BridgeToHostMessage,
  type HostToBridgeMessage,
} from './protocol'

const LEASE_TOKEN_PREFIX = 'kpb_'
const DEFAULT_IDLE_EXIT_MS = 5 * 60 * 1000
const DEFAULT_READY_TIMEOUT_MS = 10_000
const DEFAULT_STOP_GRACE_MS = 2_000
const DEFAULT_HEALTHY_RESET_MS = 30_000
const DEFAULT_RESTART_DELAYS_MS: readonly number[] = [250, 1_000, 3_000, 10_000]
const MAX_PORT_RETRIES = 4
const MAX_START_ATTEMPTS = 2
const CONVERSION_ERROR_TTL_MS = 60_000

export interface BridgeHelperProcess {
  write(line: string): void
  endStdin(): void
  onStdout(listener: (chunk: Buffer | string) => void): void
  onStderr(listener: (text: string) => void): void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  kill(signal?: NodeJS.Signals): void
}

export type SpawnBridgeHelper = (
  port: number,
  helperPath: string,
) => Promise<BridgeHelperProcess | null>

export interface AcquireBridgeLeaseInput {
  agentId?: string
  upstreamUrl: string
  agentProtocol: ProviderProtocol
  upstreamProtocol: ProviderProtocol
  authKind: ProviderAuthKind
  apiKey: string | null
  headers: Record<string, string>
}

export interface BridgeOriginChange {
  readonly previousOrigin: string
  readonly origin: string
  readonly affectedTokens: readonly string[]
}

export interface BridgeTokenLease {
  readonly token: string
  /** Current loopback origin of the running bridge, e.g. `http://127.0.0.1:54321`. Updates live on port fallback. */
  readonly origin: string
  /** Subscribes to origin changes if an unavoidable port fallback moves the bridge while this lease is active. */
  onOriginChange(listener: (nextOrigin: string, previousOrigin: string) => void): () => void
  /** Releases this token lease without affecting any other active lease. Idempotent. */
  release(): void
}

export interface ProtocolBridgeSupervisorDeps {
  /** The installed bridge's binary, downloaded first when missing; rejects when it cannot be. */
  resolveHelper: () => Promise<string>
  spawnHelper?: SpawnBridgeHelper
  resolveProxy?: (url: string, agentId?: string) => Promise<string | null>
  preferredPort?: number
  idleExitMs?: number
  readyTimeoutMs?: number
  stopGraceMs?: number
  healthyResetMs?: number
  restartDelaysMs?: readonly number[]
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

interface StoredLease {
  agentId?: string
  token: string
  upstreamUrl: string
  agentProtocol: ProviderProtocol
  upstreamProtocol: ProviderProtocol
  authKind: ProviderAuthKind
  apiKey: string | null
  headers: Record<string, string>
  proxyUrl: string | null
  origin: string | null
  readonly originListeners: Set<(nextOrigin: string, previousOrigin: string) => void>
}

function isPortBindConflict(requestedPort: number, detail: string): boolean {
  if (requestedPort <= 0 || !detail) return false
  const lower = detail.toLowerCase()
  if (
    lower.includes('eaddrinuse') ||
    lower.includes('address already in use') ||
    lower.includes('only one usage of each socket address')
  ) {
    return true
  }
  if (
    lower.includes('eacces') ||
    lower.includes('access a socket in a way forbidden by its access permissions')
  ) {
    return true
  }
  if (
    lower.includes('permission denied') &&
    (lower.includes('bind') || lower.includes('listen') || lower.includes(String(requestedPort)))
  ) {
    return true
  }
  return false
}

function minimalBridgeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SYSTEMROOT',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

const defaultSpawnHelper: SpawnBridgeHelper = async (port, helperPath) => {
  try {
    await access(helperPath, constants.X_OK)
  } catch {
    return null
  }
  const child = spawn(helperPath, ['--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: minimalBridgeEnv(),
    windowsHide: true,
  })
  const exitListeners: ((code: number | null, signal: string | null) => void)[] = []
  let exited = false
  let exitCode: number | null = null
  let exitSignal: string | null = null
  const notifyExit = (code: number | null, signal: string | null): void => {
    if (exited) return
    exited = true
    exitCode = code
    exitSignal = signal
    for (const listener of exitListeners) listener(code, signal)
  }
  child.on('exit', (code, signal) => notifyExit(code, signal))
  child.on('error', () => notifyExit(null, 'error'))
  child.stdin.on('error', () => undefined)
  child.stderr.setEncoding('utf8')
  return {
    write: (line) => {
      if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(line)
    },
    endStdin: () => {
      if (!child.stdin.destroyed) child.stdin.end()
    },
    onStdout: (listener) => {
      child.stdout.on('data', (chunk: Buffer) => listener(chunk))
    },
    onStderr: (listener) => {
      child.stderr.on('data', (text: string) => listener(text))
    },
    onExit: (listener) => {
      exitListeners.push(listener)
      if (exited) listener(exitCode, exitSignal)
    },
    kill: (signal) => {
      if (!exited) child.kill(signal)
    },
  }
}

export class ProtocolBridgeSupervisor {
  private readonly spawnHelper: SpawnBridgeHelper
  private readonly idleExitMs: number
  private readonly readyTimeoutMs: number
  private readonly stopGraceMs: number
  private readonly healthyResetMs: number
  private readonly restartDelaysMs: readonly number[]
  private readonly now: () => number

  private readonly leases = new Map<string, StoredLease>()
  private readonly conversionErrors = new Map<string, BridgeConversionFailure>()
  private readonly conversionListeners = new Set<(failure: BridgeConversionFailure) => void>()
  private readonly originListeners = new Set<(change: BridgeOriginChange) => void>()

  private proc: BridgeHelperProcess | null = null
  private host = '127.0.0.1'
  private port: number | null = null
  private lastBoundPort: number | null = null
  private startPromise: Promise<string> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private startedAt = 0
  private consecutiveRestarts = 0
  private stoppingProcess = false
  private disposed = false

  constructor(private readonly deps: ProtocolBridgeSupervisorDeps) {
    this.spawnHelper = deps.spawnHelper ?? defaultSpawnHelper
    this.idleExitMs = deps.idleExitMs ?? DEFAULT_IDLE_EXIT_MS
    this.readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
    this.healthyResetMs = deps.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS
    this.restartDelaysMs = deps.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS
    this.now = deps.now ?? (() => Date.now())
  }

  /** Whether the sidecar process is currently running. */
  isRunning(): boolean {
    return this.proc !== null && this.port !== null
  }

  /** Number of active per-process token leases. */
  activeLeaseCount(): number {
    return this.leases.size
  }

  /** Current loopback origin when running, or null when idle/stopped. */
  currentOrigin(): string | null {
    return this.port !== null ? `http://${this.host}:${this.port}` : null
  }

  onConversionError(listener: (failure: BridgeConversionFailure) => void): () => void {
    this.conversionListeners.add(listener)
    return () => {
      this.conversionListeners.delete(listener)
    }
  }

  /** Subscribes to unavoidable origin changes when the bridge restarts on a new port while leases are active. */
  onOriginChange(listener: (change: BridgeOriginChange) => void): () => void {
    this.originListeners.add(listener)
    return () => {
      this.originListeners.delete(listener)
    }
  }

  /** Reads and removes the latest conversion failure recorded for a lease token. */
  consumeConversionError(token: string): BridgeConversionFailure | null {
    const entry = this.conversionErrors.get(token)
    if (!entry) return null
    this.conversionErrors.delete(token)
    if (this.now() - entry.at > CONVERSION_ERROR_TTL_MS) return null
    return entry
  }

  /** Peeks at the latest recent conversion failure for a lease token without clearing it. */
  peekConversionError(token: string): BridgeConversionFailure | null {
    const entry = this.conversionErrors.get(token)
    if (!entry) return null
    if (this.now() - entry.at > CONVERSION_ERROR_TTL_MS) {
      this.conversionErrors.delete(token)
      return null
    }
    return entry
  }

  /**
   * Starts the sidecar on demand (if not already running) and issues a fresh per-process token
   * lease. Never revokes or interferes with any other active lease.
   */
  async acquireLease(input: AcquireBridgeLeaseInput): Promise<BridgeTokenLease> {
    if (this.disposed) {
      throw new ProtocolConversionError('Protocol conversion sidecar is shutting down', {
        stage: 'startup',
      })
    }
    this.clearIdleTimer()
    this.clearRestartTimer()

    const token = `${LEASE_TOKEN_PREFIX}${randomBytes(24).toString('hex')}`
    addLogSecret(token)

    let proxyUrl: string | null = null
    if (this.deps.resolveProxy) {
      try {
        proxyUrl = await this.deps.resolveProxy(input.upstreamUrl, input.agentId)
      } catch (error) {
        this.deps.log?.(
          'warn',
          `Could not resolve proxy for protocol bridge upstream: ${(error as Error).message}`,
        )
      }
    }

    const stored: StoredLease = {
      ...(input.agentId ? { agentId: input.agentId } : {}),
      token,
      upstreamUrl: input.upstreamUrl,
      agentProtocol: input.agentProtocol,
      upstreamProtocol: input.upstreamProtocol,
      authKind: input.authKind,
      apiKey: input.apiKey,
      headers: { ...input.headers },
      proxyUrl,
      origin: null,
      originListeners: new Set(),
    }
    this.leases.set(token, stored)

    let origin: string
    try {
      origin = await this.ensureRunning()
    } catch (error) {
      this.leases.delete(token)
      if (this.leases.size === 0) this.scheduleIdleExit()
      if (error instanceof ProtocolConversionError) throw error
      throw new ProtocolConversionError(
        (error as Error)?.message || 'Protocol conversion sidecar could not start',
        { stage: 'startup', cause: error },
      )
    }

    // If the caller released while startup was in flight, do not push a stale lease.
    if (!this.leases.has(token)) {
      return {
        token,
        origin,
        onOriginChange: () => () => undefined,
        release: () => undefined,
      }
    }

    stored.origin = origin
    this.pushLease(stored)

    let released = false
    return {
      token,
      get origin() {
        return stored.origin ?? origin
      },
      onOriginChange: (listener) => {
        if (released || !this.leases.has(token)) return () => undefined
        stored.originListeners.add(listener)
        return () => {
          stored.originListeners.delete(listener)
        }
      },
      release: () => {
        if (released) return
        released = true
        this.releaseLease(token)
      },
    }
  }

  /** Re-resolves app proxy settings for every active lease and pushes updates to the sidecar. */
  async refreshProxy(): Promise<void> {
    if (!this.deps.resolveProxy || this.leases.size === 0) return
    for (const lease of this.leases.values()) {
      let nextProxy: string | null
      try {
        nextProxy = await this.deps.resolveProxy(lease.upstreamUrl, lease.agentId)
      } catch {
        continue
      }
      if (lease.proxyUrl !== nextProxy) {
        lease.proxyUrl = nextProxy
        if (this.proc && this.port !== null) {
          this.pushLease(lease)
        }
      }
    }
  }

  /** Ends the sidecar when its binary must not run any more; the next use asks for it again. */
  async halt(): Promise<void> {
    this.clearIdleTimer()
    this.clearRestartTimer()
    await this.stopProcess()
  }

  /** Gracefully stops the sidecar and clears all timers and leases. */
  async stop(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    this.clearRestartTimer()
    for (const lease of this.leases.values()) {
      lease.originListeners.clear()
    }
    this.leases.clear()
    this.conversionErrors.clear()
    this.lastBoundPort = null
    await this.stopProcess()
  }

  private releaseLease(token: string): void {
    const stored = this.leases.get(token)
    if (!stored) return
    stored.originListeners.clear()
    this.leases.delete(token)
    this.send({ type: 'lease_delete', token })
    if (this.leases.size === 0 && !this.disposed) {
      this.clearRestartTimer()
      if (!this.proc) {
        this.lastBoundPort = null
      }
      this.scheduleIdleExit()
    }
  }

  private hasLeaseRequiringLastPort(): boolean {
    if (this.lastBoundPort === null || this.lastBoundPort <= 0) return false
    for (const lease of this.leases.values()) {
      if (lease.origin !== null) return true
    }
    return false
  }

  private pushLease(lease: StoredLease): void {
    this.send({
      type: 'lease_set',
      token: lease.token,
      upstreamUrl: lease.upstreamUrl,
      agentProtocol: toBridgeWireProtocol(lease.agentProtocol),
      upstreamProtocol: toBridgeWireProtocol(lease.upstreamProtocol),
      authKind: lease.authKind,
      ...(lease.apiKey ? { apiKey: lease.apiKey } : {}),
      ...(Object.keys(lease.headers).length > 0 ? { headers: lease.headers } : {}),
      ...(lease.proxyUrl ? { proxyUrl: lease.proxyUrl } : {}),
    })
  }

  private replayAllLeases(): void {
    for (const lease of this.leases.values()) {
      this.pushLease(lease)
    }
  }

  private send(message: HostToBridgeMessage): void {
    if (!this.proc) return
    try {
      this.proc.write(encodeBridgeMessage(message))
    } catch {
      // Write failures surface through the exit handler.
    }
  }

  private async ensureRunning(): Promise<string> {
    if (this.proc && this.port !== null) {
      return `http://${this.host}:${this.port}`
    }
    if (this.startPromise) return this.startPromise

    this.startPromise = this.startWithRetries().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startWithRetries(): Promise<string> {
    let helperPath: string
    try {
      helperPath = await this.deps.resolveHelper()
    } catch (error) {
      throw new ProtocolConversionError(
        (error as Error)?.message || 'Protocol conversion helper could not be installed',
        { stage: 'download', cause: error },
      )
    }
    let lastError: Error | null = null
    let lastPortBlocked = false
    for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
      if (this.disposed) {
        throw new ProtocolConversionError('Protocol conversion sidecar is shutting down', {
          stage: 'startup',
        })
      }
      if (this.leases.size === 0) {
        throw new ProtocolConversionError(
          'Protocol conversion sidecar start cancelled because no leases remain',
          { stage: 'startup' },
        )
      }
      const reuseLastPort = !lastPortBlocked && this.hasLeaseRequiringLastPort()
      const requestedPort = reuseLastPort
        ? this.lastBoundPort!
        : !lastPortBlocked && attempt === 0
          ? (this.deps.preferredPort ?? 0)
          : 0
      const outcome = await this.spawnWithPortRetry(requestedPort, helperPath)
      if (outcome.ok) return outcome.origin
      if (outcome.initialPortBlocked) {
        lastPortBlocked = true
      }
      lastError = outcome.error
      this.deps.log?.(
        'warn',
        `Protocol bridge start attempt ${attempt + 1} failed: ${lastError.message}`,
      )
    }
    throw new ProtocolConversionError(
      lastError?.message || 'Protocol conversion sidecar failed to start',
      { stage: 'startup', cause: lastError ?? undefined },
    )
  }

  private async spawnWithPortRetry(
    initialPort: number,
    helperPath: string,
  ): Promise<
    | { ok: true; origin: string }
    | { ok: false; error: ProtocolConversionError; initialPortBlocked: boolean }
  > {
    let portToTry = initialPort
    let initialPortBlocked = false
    for (let retry = 0; retry < MAX_PORT_RETRIES; retry++) {
      const result = await this.spawnOnce(portToTry, helperPath)
      if (result.kind === 'ready') {
        return { ok: true, origin: this.applyReadyOrigin(result.host, result.port) }
      }
      if (result.kind === 'port_in_use') {
        if (portToTry === initialPort && initialPort > 0) {
          initialPortBlocked = true
        }
        this.deps.log?.(
          'info',
          `Protocol bridge port ${portToTry} could not be bound; retrying on a random loopback port`,
        )
        portToTry = 0
        continue
      }
      return {
        ok: false,
        error: new ProtocolConversionError(result.error, { stage: 'startup' }),
        initialPortBlocked,
      }
    }
    return {
      ok: false,
      error: new ProtocolConversionError(
        'Protocol conversion sidecar could not bind a loopback port',
        { stage: 'startup' },
      ),
      initialPortBlocked,
    }
  }

  private applyReadyOrigin(nextHost: string, nextPort: number): string {
    const nextOrigin = `http://${nextHost}:${nextPort}`
    const affected: { lease: StoredLease; previousOrigin: string }[] = []
    for (const lease of this.leases.values()) {
      if (lease.origin !== null && lease.origin !== nextOrigin) {
        affected.push({ lease, previousOrigin: lease.origin })
        lease.origin = nextOrigin
      }
    }

    this.host = nextHost
    this.port = nextPort
    this.lastBoundPort = nextPort
    this.startedAt = this.now()
    this.replayAllLeases()

    if (this.leases.size === 0 && !this.disposed) {
      this.scheduleIdleExit()
    }

    if (affected.length > 0) {
      const previousOrigin = affected[0]!.previousOrigin
      const affectedTokens = affected.map(({ lease }) => lease.token)
      for (const { lease, previousOrigin: prev } of affected) {
        if (!this.leases.has(lease.token)) continue
        for (const listener of [...lease.originListeners]) {
          try {
            listener(nextOrigin, prev)
          } catch {
            // Isolate listener failures.
          }
        }
      }
      const change: BridgeOriginChange = {
        previousOrigin,
        origin: nextOrigin,
        affectedTokens,
      }
      for (const listener of [...this.originListeners]) {
        try {
          listener(change)
        } catch {
          // Isolate listener failures.
        }
      }
    }

    return nextOrigin
  }

  private async spawnOnce(
    requestedPort: number,
    helperPath: string,
  ): Promise<
    | { kind: 'ready'; host: string; port: number }
    | { kind: 'port_in_use' }
    | { kind: 'failed'; error: string }
  > {
    const child = await this.spawnHelper(requestedPort, helperPath)
    if (!child) {
      return {
        kind: 'failed',
        error: 'Protocol conversion helper binary is missing or not executable',
      }
    }

    this.proc = child
    this.port = null

    return new Promise((resolve) => {
      let settled = false
      let stdoutBuf = ''
      let lastStderr = ''
      let lastBridgeError = ''

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.detachIfCurrent(child)
        child.kill('SIGTERM')
        resolve({
          kind: 'failed',
          error: 'Protocol conversion sidecar timed out waiting to become ready',
        })
      }, this.readyTimeoutMs)
      timer.unref?.()

      const finish = (
        outcome:
          | { kind: 'ready'; host: string; port: number }
          | { kind: 'port_in_use' }
          | { kind: 'failed'; error: string },
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(outcome)
      }

      const handleMessage = (msg: BridgeToHostMessage): void => {
        switch (msg.type) {
          case 'ready':
            if (this.disposed || this.proc !== child) {
              this.detachIfCurrent(child)
              try {
                child.kill('SIGTERM')
              } catch {
                // Already exited.
              }
              finish({ kind: 'failed', error: 'Protocol conversion sidecar is shutting down' })
              break
            }
            finish({ kind: 'ready', host: msg.host, port: msg.port })
            break
          case 'port_in_use':
            this.detachIfCurrent(child)
            finish({ kind: 'port_in_use' })
            break
          case 'conversion_error':
            this.recordConversionError({
              token: msg.token,
              statusCode: msg.status ?? null,
              stage: msg.stage ?? null,
              detail: msg.detail?.trim() ?? '',
              at: this.now(),
            })
            break
          case 'error':
            lastBridgeError = msg.message
            this.deps.log?.('warn', `Protocol bridge error: ${msg.message}`)
            break
        }
      }

      child.onStdout((chunk) => {
        stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        let nl = stdoutBuf.indexOf('\n')
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl)
          stdoutBuf = stdoutBuf.slice(nl + 1)
          const parsed = parseBridgeMessage(line)
          if (parsed) handleMessage(parsed)
          nl = stdoutBuf.indexOf('\n')
        }
      })

      child.onStderr((text) => {
        const trimmed = text.trim()
        if (trimmed) {
          lastStderr = trimmed.slice(-300)
          this.deps.log?.('warn', `Protocol bridge stderr: ${lastStderr}`)
        }
      })

      child.onExit((code, signal) => {
        const wasCurrent = this.proc === child
        if (!settled) {
          this.detachIfCurrent(child)
          const combinedDetail = [lastBridgeError, lastStderr].filter(Boolean).join('\n')
          if (isPortBindConflict(requestedPort, combinedDetail)) {
            finish({ kind: 'port_in_use' })
            return
          }
          const detail =
            lastBridgeError ||
            lastStderr ||
            `Protocol conversion sidecar exited unexpectedly (${signal ?? `code ${code ?? 'unknown'}`})`
          finish({ kind: 'failed', error: detail })
          return
        }
        if (wasCurrent) {
          this.handleRuntimeExit(child, code, signal)
        }
      })
    })
  }

  private detachIfCurrent(child: BridgeHelperProcess): void {
    if (this.proc === child) {
      this.proc = null
      this.port = null
    }
  }

  private recordConversionError(failure: BridgeConversionFailure): void {
    this.conversionErrors.set(failure.token, failure)
    for (const listener of this.conversionListeners) {
      try {
        listener(failure)
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private handleRuntimeExit(
    child: BridgeHelperProcess,
    code: number | null,
    signal: string | null,
  ): void {
    this.detachIfCurrent(child)
    if (this.stoppingProcess || this.disposed) return

    const uptime = this.now() - this.startedAt
    if (uptime >= this.healthyResetMs) {
      this.consecutiveRestarts = 0
    }

    if (this.leases.size === 0) {
      this.lastBoundPort = null
      this.deps.log?.(
        'info',
        `Protocol bridge exited while idle (${signal ?? `code ${code ?? 'unknown'}`})`,
      )
      return
    }

    this.scheduleRestart(
      `Protocol bridge exited unexpectedly (${signal ?? `code ${code ?? 'unknown'}`}) with ${this.leases.size} active lease(s)`,
    )
  }

  private scheduleRestart(reason: string): void {
    const delayIdx = Math.min(this.consecutiveRestarts, this.restartDelaysMs.length - 1)
    const delayMs = this.restartDelaysMs[delayIdx] ?? 1_000
    this.consecutiveRestarts++
    this.deps.log?.('warn', `${reason}; restarting in ${delayMs}ms`)

    this.clearRestartTimer()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.disposed || this.leases.size === 0) return
      void this.ensureRunning().catch((error: unknown) => {
        const message = (error as Error)?.message ?? String(error)
        this.deps.log?.('error', `Protocol bridge restart failed: ${message}`)
        const isDownloadFailure =
          error instanceof ProtocolConversionError && error.stage === 'download'
        if (
          !this.disposed &&
          this.leases.size > 0 &&
          !isDownloadFailure &&
          this.consecutiveRestarts < this.restartDelaysMs.length
        ) {
          this.scheduleRestart(
            `Protocol bridge restart attempt failed (${message}) with ${this.leases.size} active lease(s)`,
          )
        }
      })
    }, delayMs)
    this.restartTimer.unref?.()
  }

  private scheduleIdleExit(): void {
    this.clearIdleTimer()
    if (!this.proc || this.leases.size > 0 || this.disposed) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.leases.size > 0 || this.disposed) return
      this.deps.log?.('info', 'Stopping idle protocol conversion sidecar')
      void this.stopProcess()
    }, this.idleExitMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private async stopProcess(): Promise<void> {
    const child = this.proc
    if (!child) {
      if (this.leases.size === 0) this.lastBoundPort = null
      return
    }
    this.stoppingProcess = true
    this.proc = null
    this.port = null
    if (this.leases.size === 0) this.lastBoundPort = null
    try {
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(killTimer)
          resolve()
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGTERM')
          } catch {
            // Already exited.
          }
          finish()
        }, this.stopGraceMs)
        killTimer.unref?.()

        child.onExit(() => finish())
        try {
          child.write(encodeBridgeMessage({ type: 'shutdown' }))
          child.endStdin()
        } catch {
          try {
            child.kill('SIGTERM')
          } catch {
            // Ignore.
          }
          finish()
        }
      })
    } finally {
      this.stoppingProcess = false
    }
  }
}
