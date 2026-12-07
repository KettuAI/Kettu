// Host-side Kettu gateway supervisor: spawns the local Go helper, speaks its stdin/stdout JSONL
// control protocol, pushes providers/keys/session tokens, retries up to twice per start on crash,
// and switches port automatically on `port_in_use`.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'
import {
  GATEWAY_DEFAULT_HOST,
  GATEWAY_DEFAULT_PORT,
  GATEWAY_MAX_RESTARTS,
  GATEWAY_REQUESTS_DIRNAME,
  type GatewayControlProvider,
  type GatewayKeyCreateInput,
  type GatewayKeyCreateResult,
  type GatewayKeyInfo,
  type GatewayKeyUpdatePatch,
  type GatewayRequestRecord,
  type GatewayRequestSource,
  type GatewayRequestStart,
  type GatewayStatus,
  type HostToGatewayMessage,
} from '@shared/gateway'
import { addLogSecret } from '@shared/log/process-log'
import { GatewayKeyStore } from './keys'
import type { GatewayManagerService, GatewaySessionTokenInput } from './index'
import { encodeControlMessage, parseGatewayMessage } from './protocol'

const SESSION_TOKEN_PREFIX = 'kgs_'
const MAX_PORT_PROBES = 16
const READY_TIMEOUT_MS = 10_000
const STOP_GRACE_MS = 2_000
const MAX_ACTIVE_REQUESTS = 1_000

export interface GatewayHelperProcess {
  write(line: string): void
  endStdin(): void
  onStdout(listener: (chunk: Buffer | string) => void): void
  onStderr(listener: (text: string) => void): void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  kill(signal?: NodeJS.Signals): void
}

export type SpawnGatewayHelper = (
  port: number,
  dataDir: string,
) => Promise<GatewayHelperProcess | null>

interface ActiveSessionToken {
  token: string
  source: Extract<GatewayRequestSource, { kind: 'session' }>
  provider: string
}

export interface GatewaySupervisorDeps {
  userDataPath: string
  helperPath: string | null
  getControlProviders(): GatewayControlProvider[]
  spawnHelper?: SpawnGatewayHelper
  defaultPort?: number
  restartDelaysMs?: readonly number[]
  readyTimeoutMs?: number
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function minimalHelperEnv(): NodeJS.ProcessEnv {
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
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

async function resolveExecutableHelper(preferred: string | null): Promise<string | null> {
  if (!preferred) return null
  const dir = path.dirname(preferred)
  const fallbackName = process.platform === 'win32' ? 'gateway.exe' : 'gateway'
  const candidates = [preferred, path.join(dir, fallbackName)]
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  return null
}

function defaultSpawnHelper(helperPath: string | null): SpawnGatewayHelper {
  return async (port: number, dataDir: string) => {
    const file = await resolveExecutableHelper(helperPath)
    if (!file) return null
    const child = spawn(file, ['--port', String(port), '--data', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: minimalHelperEnv(),
      windowsHide: true,
    })
    const exitListeners: ((code: number | null, signal: string | null) => void)[] = []
    let exited = false
    const notifyExit = (code: number | null, signal: string | null): void => {
      if (exited) return
      exited = true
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
      },
      kill: (signal) => {
        if (!exited) child.kill(signal)
      },
    }
  }
}

export class GatewaySupervisor implements GatewayManagerService {
  private readonly keyStore: GatewayKeyStore
  private readonly spawnHelper: SpawnGatewayHelper
  private readonly basePort: number
  private readonly restartDelaysMs: readonly number[]
  private readonly readyTimeoutMs: number
  private readonly now: () => number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void

  private child: GatewayHelperProcess | null = null
  private generation = 0
  private stopping = false
  private currentPort: number
  private lastBoundPort: number | null = null
  private portAttempts = 0
  private portRetryPending = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private startWaiters: ((status: GatewayStatus) => void)[] = []
  private lastHelperError: { code: string; message: string } | null = null

  private currentStatus: GatewayStatus
  private readonly sessions = new Map<string, ActiveSessionToken>()
  private readonly active = new Map<string, GatewayRequestStart>()

  private readonly statusListeners = new Set<(status: GatewayStatus) => void>()
  private readonly keysChangedListeners = new Set<() => void>()
  private readonly keyRevokedListeners = new Set<(key: GatewayKeyInfo) => void>()
  private readonly portChangedListeners = new Set<(port: number, url: string) => void>()
  private readonly requestStartListeners = new Set<(request: GatewayRequestStart) => void>()
  private readonly requestEndListeners = new Set<(record: GatewayRequestRecord) => void>()

  constructor(private readonly deps: GatewaySupervisorDeps) {
    this.keyStore = new GatewayKeyStore({ userDataPath: deps.userDataPath, now: deps.now })
    this.spawnHelper = deps.spawnHelper ?? defaultSpawnHelper(deps.helperPath)
    this.basePort = deps.defaultPort ?? GATEWAY_DEFAULT_PORT
    this.currentPort = this.basePort
    this.restartDelaysMs = deps.restartDelaysMs ?? [250, 1_000]
    this.readyTimeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log ?? (() => {})
    this.currentStatus = {
      state: 'stopped',
      host: GATEWAY_DEFAULT_HOST,
      port: null,
      url: null,
      version: null,
      restarts: 0,
      errorCode: null,
      error: null,
      startedAt: null,
      inFlight: 0,
    }
  }

  async load(): Promise<void> {
    await this.keyStore.load()
  }

  hasActiveKeys(): boolean {
    return this.keyStore.hasActiveKeys()
  }

  status(): GatewayStatus {
    return { ...this.currentStatus, inFlight: this.active.size }
  }

  requestsDir(): string {
    return path.join(this.deps.userDataPath, GATEWAY_REQUESTS_DIRNAME)
  }

  activeRequests(): GatewayRequestStart[] {
    return [...this.active.values()].map((item) => structuredClone(item))
  }

  listKeys(): GatewayKeyInfo[] {
    return this.keyStore.listPublic()
  }

  async createKey(input: GatewayKeyCreateInput): Promise<GatewayKeyCreateResult> {
    const result = await this.keyStore.create(input)
    this.pushKeys()
    this.notifyKeysChanged()
    if (this.currentStatus.state === 'stopped') {
      void this.ensureRunning().catch(() => {})
    }
    return result
  }

  async updateKey(patch: GatewayKeyUpdatePatch): Promise<GatewayKeyInfo> {
    const updated = await this.keyStore.update(patch)
    this.pushKeys()
    this.notifyKeysChanged()
    return updated
  }

  async revokeKey(keyId: string): Promise<void> {
    const revoked = await this.keyStore.revoke(keyId)
    if (!revoked) return
    // Push updated key set immediately so revocation takes effect at once.
    this.pushKeys()
    this.notifyKeysChanged()
    for (const listener of this.keyRevokedListeners) listener(revoked)
  }

  async setKeyBlocked(keyId: string, blocked: boolean, reason: string | null): Promise<void> {
    const changed = await this.keyStore.setBlocked(keyId, blocked, reason)
    if (!changed) return
    this.pushKeys()
    this.notifyKeysChanged()
  }

  issueSessionToken(input: GatewaySessionTokenInput): string {
    const token = `${SESSION_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`
    addLogSecret(token)
    const entry: ActiveSessionToken = {
      token,
      source: {
        kind: 'session',
        agent: input.agent,
        session: input.session,
        project: input.project,
      },
      provider: input.provider,
    }
    this.sessions.set(token, entry)
    if (this.currentStatus.state === 'running') {
      this.send({
        type: 'session.add',
        token: entry.token,
        source: entry.source,
        provider: entry.provider,
      })
    } else if (this.currentStatus.state === 'stopped') {
      void this.ensureRunning().catch(() => {})
    }
    return token
  }

  revokeSessionToken(token: string): void {
    if (!this.sessions.delete(token)) return
    if (this.currentStatus.state === 'running') {
      this.send({ type: 'session.remove', token })
    }
  }

  /** Pushes the full provider list to the running helper; starts the helper if needed. */
  syncProviders(): void {
    const providers = this.deps.getControlProviders()
    if (this.currentStatus.state === 'running') {
      this.send({ type: 'config', providers })
    } else if (this.currentStatus.state === 'stopped' && providers.length > 0) {
      void this.ensureRunning().catch(() => {})
    }
  }

  async ensureRunning(): Promise<GatewayStatus> {
    if (this.currentStatus.state === 'running') return this.status()
    if (this.currentStatus.state === 'starting') return this.waitForAttempt()
    if (this.currentStatus.state === 'error') return this.status()
    this.stopping = false
    this.portAttempts = 0
    this.currentPort = this.lastBoundPort ?? this.basePort
    return this.startAttempt(0)
  }

  async retry(): Promise<GatewayStatus> {
    this.clearTimers()
    this.terminateChild(false)
    this.stopping = false
    this.portAttempts = 0
    this.portRetryPending = false
    this.lastHelperError = null
    this.currentPort = this.lastBoundPort ?? this.basePort
    return this.startAttempt(0)
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.clearTimers()
    const current = this.child
    this.child = null
    this.active.clear()

    if (current) {
      let settled = false
      await new Promise<void>((resolve) => {
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          current.kill('SIGKILL')
          done()
        }, STOP_GRACE_MS)
        timer.unref?.()
        current.onExit(() => done())
        try {
          current.write(encodeControlMessage({ type: 'shutdown' }))
          current.endStdin()
        } catch {
          current.kill('SIGTERM')
        }
      })
    }

    this.setStatus({
      state: 'stopped',
      host: GATEWAY_DEFAULT_HOST,
      port: this.lastBoundPort,
      url: null,
      version: null,
      restarts: 0,
      errorCode: null,
      error: null,
      startedAt: null,
      inFlight: 0,
    })
    this.resolveWaiters()
    await this.keyStore.flush()
  }

  private waitForAttempt(): Promise<GatewayStatus> {
    return new Promise((resolve) => {
      this.startWaiters.push(resolve)
    })
  }

  private resolveWaiters(): void {
    const waiters = this.startWaiters.splice(0)
    const snap = this.status()
    for (const resolve of waiters) resolve(snap)
  }

  private clearTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
  }

  private terminateChild(graceful: boolean): void {
    const current = this.child
    this.child = null
    if (!current) return
    if (graceful) {
      try {
        current.write(encodeControlMessage({ type: 'shutdown' }))
        current.endStdin()
      } catch {
        // Ignore broken pipe.
      }
    }
    current.kill('SIGTERM')
  }

  private async startAttempt(restarts: number): Promise<GatewayStatus> {
    const gen = ++this.generation
    this.portRetryPending = false
    this.lastHelperError = null
    this.setStatus({
      state: 'starting',
      host: GATEWAY_DEFAULT_HOST,
      port: this.currentPort > 0 ? this.currentPort : null,
      url: null,
      version: null,
      restarts,
      errorCode: null,
      error: null,
      startedAt: null,
      inFlight: 0,
    })

    const waiter = this.waitForAttempt()

    let proc: GatewayHelperProcess | null
    try {
      proc = await this.spawnHelper(this.currentPort, this.deps.userDataPath)
    } catch (error) {
      if (gen !== this.generation) return waiter
      this.setStatus({
        state: 'error',
        host: GATEWAY_DEFAULT_HOST,
        port: null,
        url: null,
        version: null,
        restarts,
        errorCode: 'start_failed',
        error: (error as Error).message,
        startedAt: null,
        inFlight: 0,
      })
      this.resolveWaiters()
      return waiter
    }

    if (gen !== this.generation || this.stopping) {
      proc?.kill('SIGTERM')
      return waiter
    }

    if (!proc) {
      this.setStatus({
        state: 'error',
        host: GATEWAY_DEFAULT_HOST,
        port: null,
        url: null,
        version: null,
        restarts,
        errorCode: 'helper_missing',
        error: 'Kettu gateway helper binary was not found.',
        startedAt: null,
        inFlight: 0,
      })
      this.resolveWaiters()
      return waiter
    }

    this.child = proc
    let buffer = ''

    this.readyTimer = setTimeout(() => {
      if (gen !== this.generation || this.currentStatus.state !== 'starting') return
      this.log('warn', 'Kettu gateway did not emit ready in time; restarting')
      this.lastHelperError = {
        code: 'start_timeout',
        message: 'Gateway did not become ready in time.',
      }
      proc.kill('SIGKILL')
    }, this.readyTimeoutMs)
    this.readyTimer.unref?.()

    proc.onStdout((chunk) => {
      if (gen !== this.generation) return
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let idx = buffer.indexOf('\n')
      while (idx !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        this.handleLine(gen, line)
        idx = buffer.indexOf('\n')
      }
    })

    proc.onStderr((text) => {
      if (gen !== this.generation) return
      const trimmed = text.trim()
      if (trimmed) this.log('warn', `gateway stderr: ${trimmed.slice(0, 500)}`)
    })

    proc.onExit((code, signal) => {
      if (gen !== this.generation) return
      this.handleExit(gen, code, signal, restarts)
    })

    return waiter
  }

  private handleLine(gen: number, line: string): void {
    const msg = parseGatewayMessage(line)
    if (!msg) return
    if (gen !== this.generation) return

    switch (msg.type) {
      case 'ready': {
        if (this.readyTimer) {
          clearTimeout(this.readyTimer)
          this.readyTimer = null
        }
        const prevPort = this.lastBoundPort
        this.lastBoundPort = msg.port
        this.currentPort = msg.port
        this.portAttempts = 0
        const url = `http://${GATEWAY_DEFAULT_HOST}:${msg.port}`
        this.setStatus({
          state: 'running',
          host: GATEWAY_DEFAULT_HOST,
          port: msg.port,
          url,
          version: msg.version,
          restarts: this.currentStatus.restarts,
          errorCode: null,
          error: null,
          startedAt: this.now(),
          inFlight: this.active.size,
        })
        this.pushInitialState()
        this.resolveWaiters()
        if (prevPort !== null && prevPort !== msg.port) {
          for (const listener of this.portChangedListeners) listener(msg.port, url)
        } else if (prevPort === null && msg.port !== this.basePort) {
          for (const listener of this.portChangedListeners) listener(msg.port, url)
        }
        break
      }
      case 'request.start': {
        if (this.active.size >= MAX_ACTIVE_REQUESTS) {
          const oldest = this.active.keys().next().value
          if (oldest !== undefined) this.active.delete(oldest)
        }
        const request: GatewayRequestStart = {
          id: msg.id,
          start: msg.start,
          source: msg.source,
          provider: msg.provider,
          model: msg.model,
          ...(msg.protocol ? { protocol: msg.protocol } : {}),
        }
        this.active.set(request.id, request)
        if (request.source.kind === 'key') {
          this.keyStore.recordUse(request.source.key, request.start)
        }
        for (const listener of this.requestStartListeners) listener(structuredClone(request))
        break
      }
      case 'request.end': {
        this.active.delete(msg.id)
        const record: GatewayRequestRecord = {
          id: msg.id,
          start: msg.start,
          ttft_ms: msg.ttft_ms,
          total_ms: msg.total_ms,
          source: msg.source,
          provider: msg.provider,
          protocol: msg.protocol,
          model: msg.model,
          served_model: msg.served_model,
          status: msg.status,
          error_kind: msg.error_kind,
          error_text: msg.error_text,
          response_id: msg.response_id,
          input: msg.input,
          output: msg.output,
          cache_read: msg.cache_read,
          cache_write: msg.cache_write,
          reasoning: msg.reasoning,
          ...(msg.stream !== undefined ? { stream: msg.stream } : {}),
          ...(msg.max_tokens !== undefined ? { max_tokens: msg.max_tokens } : {}),
          ...(msg.stop_reason !== undefined ? { stop_reason: msg.stop_reason } : {}),
        }
        if (record.source.kind === 'key') {
          this.keyStore.recordUse(record.source.key, record.start + record.total_ms)
        }
        for (const listener of this.requestEndListeners) listener(structuredClone(record))
        break
      }
      case 'error': {
        this.lastHelperError = { code: msg.code, message: msg.message }
        if (msg.code === 'port_in_use') {
          this.portRetryPending = true
          this.log('info', `Gateway port ${this.currentPort} is in use; switching port`)
        } else {
          this.log('warn', `Gateway error (${msg.code}): ${msg.message}`)
        }
        break
      }
    }
  }

  private handleExit(
    gen: number,
    code: number | null,
    signal: string | null,
    restarts: number,
  ): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
    this.child = null
    this.active.clear()
    if (this.stopping || gen !== this.generation) return

    if (this.portRetryPending) {
      this.portRetryPending = false
      this.portAttempts++
      if (this.portAttempts <= MAX_PORT_PROBES) {
        this.currentPort =
          this.portAttempts === MAX_PORT_PROBES ? 0 : this.basePort + this.portAttempts
        void this.startAttempt(restarts)
        return
      }
      this.setStatus({
        state: 'error',
        host: GATEWAY_DEFAULT_HOST,
        port: null,
        url: null,
        version: null,
        restarts,
        errorCode: 'port_in_use',
        error:
          this.lastHelperError?.message ?? 'Could not find a free local port for Kettu gateway.',
        startedAt: null,
        inFlight: 0,
      })
      this.resolveWaiters()
      return
    }

    if (restarts < GATEWAY_MAX_RESTARTS) {
      const nextRestart = restarts + 1
      const delayMs = this.restartDelaysMs[restarts] ?? 1_000
      this.log(
        'warn',
        `Kettu gateway exited (code=${String(code)}, signal=${String(signal)}); restarting (${nextRestart}/${GATEWAY_MAX_RESTARTS})`,
      )
      this.setStatus({
        state: 'starting',
        host: GATEWAY_DEFAULT_HOST,
        port: this.currentPort > 0 ? this.currentPort : null,
        url: null,
        version: null,
        restarts: nextRestart,
        errorCode: null,
        error: null,
        startedAt: null,
        inFlight: 0,
      })
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (this.stopping || gen !== this.generation) return
        void this.startAttempt(nextRestart)
      }, delayMs)
      this.restartTimer.unref?.()
      return
    }

    const detail =
      this.lastHelperError?.message ??
      `Kettu gateway stopped after ${GATEWAY_MAX_RESTARTS} automatic restarts.`
    this.log('error', detail)
    this.setStatus({
      state: 'error',
      host: GATEWAY_DEFAULT_HOST,
      port: null,
      url: null,
      version: null,
      restarts,
      errorCode: 'crashed',
      error: detail,
      startedAt: null,
      inFlight: 0,
    })
    this.resolveWaiters()
  }

  private pushInitialState(): void {
    this.send({ type: 'config', providers: this.deps.getControlProviders() })
    this.pushKeys()
    for (const session of this.sessions.values()) {
      this.send({
        type: 'session.add',
        token: session.token,
        source: session.source,
        provider: session.provider,
      })
    }
  }

  private pushKeys(): void {
    if (this.currentStatus.state !== 'running') return
    this.send({ type: 'keys', keys: this.keyStore.toControlKeys() })
  }

  private send(message: HostToGatewayMessage): void {
    if (!this.child) return
    try {
      this.child.write(encodeControlMessage(message))
    } catch (error) {
      this.log('warn', `Could not write to gateway stdin: ${(error as Error).message}`)
    }
  }

  private setStatus(next: GatewayStatus): void {
    this.currentStatus = next
    const snapshot = this.status()
    for (const listener of this.statusListeners) listener(snapshot)
  }

  private notifyKeysChanged(): void {
    for (const listener of this.keysChangedListeners) listener()
  }

  onStatus(listener: (status: GatewayStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  onKeysChanged(listener: () => void): () => void {
    this.keysChangedListeners.add(listener)
    return () => {
      this.keysChangedListeners.delete(listener)
    }
  }

  onKeyRevoked(listener: (key: GatewayKeyInfo) => void): () => void {
    this.keyRevokedListeners.add(listener)
    return () => {
      this.keyRevokedListeners.delete(listener)
    }
  }

  onPortChanged(listener: (port: number, url: string) => void): () => void {
    this.portChangedListeners.add(listener)
    return () => {
      this.portChangedListeners.delete(listener)
    }
  }

  onRequestStart(listener: (request: GatewayRequestStart) => void): () => void {
    this.requestStartListeners.add(listener)
    return () => {
      this.requestStartListeners.delete(listener)
    }
  }

  onRequestEnd(listener: (record: GatewayRequestRecord) => void): () => void {
    this.requestEndListeners.add(listener)
    return () => {
      this.requestEndListeners.delete(listener)
    }
  }
}
