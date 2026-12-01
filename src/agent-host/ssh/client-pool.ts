// Pure-JS ssh2 connection pool and probe engine for Managed SSH Servers.
// Connections are strictly scoped per (sessionId, serverId), verified against trusted SHA-256
// host key fingerprints, support up to 3-hop jump chains via forwardOut, and disconnect
// immediately on idle timeout, session stop, or lease revocation.

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { Duplex } from 'node:stream'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import {
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_EXEC_OUTPUT_BYTES,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_JUMP_HOPS,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshCredentialSecret,
  type SshSecretsPush,
  type SshTestResult,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'

const CONNECT_TIMEOUT_MS = 15_000
const IDLE_CLOSE_MS = 2 * 60_000

export class SshUnverifiedHostError extends Error {
  constructor(readonly server: ManagedSshServer) {
    super(`Server "${server.alias}" has no trusted host fingerprint. Verify it in Settings first.`)
    this.name = 'SshUnverifiedHostError'
  }
}

export class SshHostKeyMismatchError extends Error {
  constructor(
    readonly server: ManagedSshServer,
    readonly expectedAlgorithm: string,
    readonly expectedFingerprint: string,
    readonly receivedAlgorithm: string,
    readonly receivedFingerprint: string,
  ) {
    super(
      `Host key fingerprint mismatch for "${server.alias}" (${server.host}:${server.port}). Connection aborted.`,
    )
    this.name = 'SshHostKeyMismatchError'
  }
}

export interface SshExecOutput {
  exitCode: number | null
  signal?: string
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  durationMs: number
}

export interface SshReadFileOutput {
  content: string
  totalBytes: number
  linesReturned: number
  truncated: boolean
}

interface PooledConnection {
  key: string
  sessionId: string
  serverId: string
  clients: Client[]
  leaf: Client
  idleTimer: NodeJS.Timeout | null
  inFlight: number
}

/** Extracts the SSH algorithm name from the wire-format host key blob (uint32 len + ASCII name). */
export function hostKeyAlgorithm(keyBuffer: Buffer): string {
  if (keyBuffer.length < 4) return 'ssh-key'
  const len = keyBuffer.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > keyBuffer.length) return 'ssh-key'
  return keyBuffer.subarray(4, 4 + len).toString('ascii')
}

function expandHome(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return `${homedir()}${rawPath.slice(1)}`
  }
  return rawPath
}

async function resolveAuth(
  server: ManagedSshServer,
  credentialsById: ReadonlyMap<string, SshCredentialMeta>,
  secrets: SshSecretsPush,
): Promise<Partial<ConnectConfig>> {
  if (!server.credentialId) {
    throw new Error(`No credential bound to server "${server.alias}".`)
  }
  const meta = credentialsById.get(server.credentialId)
  if (!meta) {
    throw new Error(`Credential for server "${server.alias}" was not found.`)
  }
  const secret: SshCredentialSecret | undefined = secrets.byId[meta.id]
  if (meta.authType === 'managed_key') {
    if (!secret?.privateKey) {
      throw new Error(`Private key for credential "${meta.name}" is missing from the secret store.`)
    }
    return {
      privateKey: secret.privateKey,
      ...(secret.passphrase ? { passphrase: secret.passphrase } : {}),
    }
  }
  if (meta.authType === 'managed_password') {
    if (!secret?.password) {
      throw new Error(`Password for credential "${meta.name}" is missing from the secret store.`)
    }
    return { password: secret.password }
  }
  if (!meta.keyFilePath) {
    throw new Error(`Key file path for credential "${meta.name}" is missing.`)
  }
  const pem = await readFile(expandHome(meta.keyFilePath), 'utf8')
  return {
    privateKey: pem,
    ...(secret?.passphrase ? { passphrase: secret.passphrase } : {}),
  }
}

/** Builds ordered hop chain `[outermostJump, ..., target]` with cycle and max-hop guards. */
function resolveHopChain(
  target: ManagedSshServer,
  serversById: ReadonlyMap<string, ManagedSshServer>,
): ManagedSshServer[] {
  const chain: ManagedSshServer[] = [target]
  const seen = new Set<string>([target.id])
  let cur = target
  while (cur.jumpServerId) {
    if (chain.length > MAX_SSH_JUMP_HOPS) {
      throw new Error(`Jump chain for "${target.alias}" exceeds ${MAX_SSH_JUMP_HOPS} hops.`)
    }
    if (seen.has(cur.jumpServerId)) {
      throw new Error(`Jump chain for "${target.alias}" contains a cycle.`)
    }
    const hop = serversById.get(cur.jumpServerId)
    if (!hop) {
      throw new Error(`Jump host for "${cur.alias}" no longer exists.`)
    }
    seen.add(hop.id)
    chain.unshift(hop)
    cur = hop
  }
  return chain
}

interface ConnectOneResult {
  client: Client
  algorithm: string
  fingerprint: string
}

function connectSingleHop(
  server: ManagedSshServer,
  auth: Partial<ConnectConfig>,
  options: {
    sock?: Duplex
    requireVerified: boolean
  },
): Promise<ConnectOneResult> {
  if (options.requireVerified && !server.hostKey) {
    return Promise.reject(new SshUnverifiedHostError(server))
  }

  return new Promise((resolve, reject) => {
    const client = new Client()
    let settled = false
    let capturedAlgorithm = 'ssh-key'
    let capturedFingerprint = ''
    let mismatchError: SshHostKeyMismatchError | null = null

    const finish = (err: Error | null): void => {
      if (settled) return
      settled = true
      if (err) {
        try {
          client.destroy()
        } catch {
          // Ignore teardown errors.
        }
        reject(err)
      } else {
        resolve({
          client,
          algorithm: capturedAlgorithm,
          fingerprint: capturedFingerprint,
        })
      }
    }

    client.once('ready', () => {
      // Keep a silent listener after handshake so teardown/ECONNRESET never emits uncaught errors.
      client.on('error', () => {})
      finish(null)
    })
    client.on('error', (err) => finish(mismatchError ?? err))
    client.once('close', () => {
      if (!settled) finish(mismatchError ?? new Error(`SSH connection to "${server.alias}" closed.`))
    })

    const config: ConnectConfig = {
      ...(options.sock ? { sock: options.sock } : { host: server.host, port: server.port }),
      username: server.username,
      ...auth,
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepaliveInterval: 20_000,
      keepaliveCountMax: 2,
      hostVerifier: (key: Buffer | string): boolean => {
        const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, 'hex')
        capturedAlgorithm = hostKeyAlgorithm(buf)
        capturedFingerprint = formatHostKeyFingerprint(buf)
        if (!options.requireVerified) {
          // Probe mode: verify against existing key if set, otherwise allow handshake to report it.
          if (server.hostKey && server.hostKey.fingerprint !== capturedFingerprint) {
            mismatchError = new SshHostKeyMismatchError(
              server,
              server.hostKey.algorithm,
              server.hostKey.fingerprint,
              capturedAlgorithm,
              capturedFingerprint,
            )
            return false
          }
          return true
        }
        const expected = server.hostKey!
        if (expected.fingerprint !== capturedFingerprint) {
          mismatchError = new SshHostKeyMismatchError(
            server,
            expected.algorithm,
            expected.fingerprint,
            capturedAlgorithm,
            capturedFingerprint,
          )
          return false
        }
        return true
      },
    }

    try {
      client.connect(config)
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

function openForwardStream(jumpClient: Client, targetHost: string, targetPort: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    jumpClient.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
      if (err) reject(err)
      else resolve(stream)
    })
  })
}

/**
 * Probes connectivity and host key fingerprint for Settings "Test connection" and fingerprint trust.
 * Jump hops must already be trusted when probing a target behind a jump host.
 */
export async function probeManagedSshServer(
  server: ManagedSshServer,
  allServers: readonly ManagedSshServer[],
  credentials: readonly SshCredentialMeta[],
  secrets: SshSecretsPush,
): Promise<SshTestResult> {
  const startedAt = Date.now()
  const serversById = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
  const credsById = new Map(credentials.filter((c) => !c.deletedAt).map((c) => [c.id, c]))
  const jumpAlias = server.jumpServerId ? serversById.get(server.jumpServerId)?.alias : undefined
  const base = {
    serverId: server.id,
    alias: server.alias,
    host: server.host,
    port: server.port,
    username: server.username,
    ...(jumpAlias ? { jumpAlias } : {}),
  }

  const opened: Client[] = []
  try {
    const chain = resolveHopChain(server, serversById)
    let sock: Duplex | undefined
    let leafResult: ConnectOneResult | null = null

    for (let i = 0; i < chain.length; i++) {
      const hop = chain[i]!
      const isLeaf = i === chain.length - 1
      const auth = await resolveAuth(hop, credsById, secrets)
      const conn = await connectSingleHop(hop, auth, {
        sock,
        requireVerified: !isLeaf,
      })
      opened.push(conn.client)
      if (!isLeaf) {
        const nextHop = chain[i + 1]!
        sock = await openForwardStream(conn.client, nextHop.host, nextHop.port)
      } else {
        leafResult = conn
      }
    }

    const latencyMs = Date.now() - startedAt
    if (!leafResult) {
      return { ...base, status: 'error', error: 'Handshake did not complete.' }
    }
    if (!server.hostKey) {
      return {
        ...base,
        status: 'new_fingerprint',
        algorithm: leafResult.algorithm,
        fingerprint: leafResult.fingerprint,
        latencyMs,
      }
    }
    return {
      ...base,
      status: 'verified',
      algorithm: leafResult.algorithm,
      fingerprint: leafResult.fingerprint,
      latencyMs,
    }
  } catch (error) {
    if (error instanceof SshHostKeyMismatchError) {
      return {
        ...base,
        status: 'mismatch',
        algorithm: error.receivedAlgorithm,
        fingerprint: error.receivedFingerprint,
        expectedAlgorithm: error.expectedAlgorithm,
        expectedFingerprint: error.expectedFingerprint,
        error: error.message,
      }
    }
    return {
      ...base,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    for (let i = opened.length - 1; i >= 0; i--) {
      try {
        opened[i]!.destroy()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

function appendBounded(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  limit: number,
): { bytes: number; truncated: boolean } {
  if (currentBytes >= limit) return { bytes: currentBytes, truncated: true }
  const remaining = limit - currentBytes
  if (chunk.length <= remaining) {
    chunks.push(chunk)
    return { bytes: currentBytes + chunk.length, truncated: false }
  }
  chunks.push(chunk.subarray(0, remaining))
  return { bytes: limit, truncated: true }
}

/** Detects likely binary payloads by checking for NUL bytes in the initial sample. */
function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export class SshClientPool {
  private readonly connections = new Map<string, PooledConnection>()
  private readonly connecting = new Map<string, Promise<PooledConnection>>()
  private readonly activeStreams = new Map<string, Set<ClientChannel>>()

  private poolKey(sessionId: string, serverId: string): string {
    return `${sessionId}\0${serverId}`
  }

  /** Immediately destroys every open SSH connection belonging to a session. */
  disconnectSession(sessionId: string): number {
    let closed = 0
    for (const [key, entry] of [...this.connections.entries()]) {
      if (entry.sessionId === sessionId) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    const streams = this.activeStreams.get(sessionId)
    if (streams) {
      for (const stream of streams) {
        try {
          stream.close()
        } catch {
          // Ignore close errors.
        }
      }
      this.activeStreams.delete(sessionId)
    }
    return closed
  }

  /** Destroys connections for specific server ids within one session (e.g. lease revocation). */
  disconnectServers(sessionId: string, serverIds: readonly string[]): number {
    const idSet = new Set(serverIds)
    let closed = 0
    for (const [key, entry] of [...this.connections.entries()]) {
      if (entry.sessionId === sessionId && idSet.has(entry.serverId)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    return closed
  }

  /** Destroys every open SSH connection across all sessions (e.g. master toggle turned off). */
  disconnectAll(): number {
    let closed = 0
    for (const [key, entry] of [...this.connections.entries()]) {
      this.teardownEntry(key, entry)
      closed++
    }
    for (const streams of this.activeStreams.values()) {
      for (const stream of streams) {
        try {
          stream.close()
        } catch {
          // Ignore close errors.
        }
      }
    }
    this.activeStreams.clear()
    return closed
  }

  async exec(options: {
    sessionId: string
    server: ManagedSshServer
    allServers: readonly ManagedSshServer[]
    credentials: readonly SshCredentialMeta[]
    secrets: SshSecretsPush
    command: string
    cwd?: string
    timeoutSec?: number
    signal?: AbortSignal
  }): Promise<SshExecOutput> {
    const startedAt = Date.now()
    const timeoutMs =
      Math.min(
        Math.max(options.timeoutSec ?? DEFAULT_SSH_EXEC_TIMEOUT_SEC, 5),
        MAX_SSH_EXEC_TIMEOUT_SEC,
      ) * 1000
    const pooled = await this.acquire(
      options.sessionId,
      options.server,
      options.allServers,
      options.credentials,
      options.secrets,
    )
    this.markBusy(pooled, 1)

    const fullCommand = options.cwd
      ? `cd ${shellSingleQuote(options.cwd)} && (${options.command})`
      : options.command

    try {
      return await new Promise<SshExecOutput>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('SSH execution was cancelled.'))
          return
        }
        pooled.leaf.exec(fullCommand, { pty: false }, (err, stream) => {
          if (err) {
            reject(err)
            return
          }
          // Close stdin immediately so commands never hang waiting for interactive password prompts.
          stream.end()
          this.trackStream(options.sessionId, stream)

          const stdoutChunks: Buffer[] = []
          const stderrChunks: Buffer[] = []
          let stdoutBytes = 0
          let stderrBytes = 0
          let truncated = false
          let timedOut = false
          let done = false

          const cleanup = (): void => {
            clearTimeout(timer)
            options.signal?.removeEventListener('abort', onAbort)
            this.untrackStream(options.sessionId, stream)
          }

          const onAbort = (): void => {
            if (done) return
            done = true
            cleanup()
            try {
              stream.close()
            } catch {
              // Ignore close errors.
            }
            reject(new Error('SSH execution was cancelled.'))
          }

          const timer = setTimeout(() => {
            if (done) return
            timedOut = true
            try {
              stream.close()
            } catch {
              // Ignore close errors.
            }
          }, timeoutMs)

          options.signal?.addEventListener('abort', onAbort, { once: true })

          stream.on('data', (chunk: Buffer) => {
            const next = appendBounded(stdoutChunks, stdoutBytes, chunk, MAX_SSH_EXEC_OUTPUT_BYTES)
            stdoutBytes = next.bytes
            if (next.truncated) truncated = true
          })
          stream.stderr.on('data', (chunk: Buffer) => {
            const next = appendBounded(stderrChunks, stderrBytes, chunk, MAX_SSH_EXEC_OUTPUT_BYTES)
            stderrBytes = next.bytes
            if (next.truncated) truncated = true
          })
          stream.once('error', (streamErr: Error) => {
            if (done) return
            done = true
            cleanup()
            reject(streamErr)
          })
          stream.once('close', (code: number | null, signalName?: string) => {
            if (done) return
            done = true
            cleanup()
            resolve({
              exitCode: timedOut ? null : (code ?? null),
              ...(signalName ? { signal: signalName } : {}),
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8'),
              truncated,
              timedOut,
              durationMs: Date.now() - startedAt,
            })
          })
        })
      })
    } finally {
      this.markBusy(pooled, -1)
    }
  }

  /** Reads a remote text file (or its tail) over SFTP with strict size, line, and binary caps. */
  async readFile(options: {
    sessionId: string
    server: ManagedSshServer
    allServers: readonly ManagedSshServer[]
    credentials: readonly SshCredentialMeta[]
    secrets: SshSecretsPush
    remotePath: string
    tailLines?: number
    maxBytes?: number
  }): Promise<SshReadFileOutput> {
    const maxBytes = Math.min(Math.max(options.maxBytes ?? MAX_SSH_READ_BYTES, 1024), MAX_SSH_READ_BYTES)
    const maxLines = Math.min(Math.max(options.tailLines ?? MAX_SSH_READ_LINES, 1), MAX_SSH_READ_LINES)

    const pooled = await this.acquire(
      options.sessionId,
      options.server,
      options.allServers,
      options.credentials,
      options.secrets,
    )
    this.markBusy(pooled, 1)

    try {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        pooled.leaf.sftp((err, wrapper) => {
          if (err) reject(err)
          else resolve(wrapper)
        })
      })
      try {
        const stats = await new Promise<{ size: number }>((resolve, reject) => {
          sftp.stat(options.remotePath, (err, st) => {
            if (err) reject(err)
            else resolve({ size: st.size })
          })
        })

        const startOffset =
          options.tailLines !== undefined && stats.size > maxBytes ? stats.size - maxBytes : 0
        const bytesToRead = Math.min(stats.size - startOffset, maxBytes)
        const truncatedBySize = stats.size > maxBytes

        const buf = await new Promise<Buffer>((resolve, reject) => {
          if (bytesToRead <= 0) {
            resolve(Buffer.alloc(0))
            return
          }
          const chunks: Buffer[] = []
          const stream = sftp.createReadStream(options.remotePath, {
            start: startOffset,
            end: startOffset + bytesToRead - 1,
          })
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.once('error', reject)
          stream.once('end', () => resolve(Buffer.concat(chunks)))
        })

        if (looksBinary(buf)) {
          throw new Error(`Refused to read "${options.remotePath}": file appears to be binary.`)
        }

        let text = buf.toString('utf8')
        // Drop an incomplete leading line if we started reading mid-file for a tail read.
        if (startOffset > 0) {
          const firstNewline = text.indexOf('\n')
          if (firstNewline >= 0) text = text.slice(firstNewline + 1)
        }

        const lines = text.split('\n')
        let truncatedByLines = false
        let selectedLines = lines
        if (lines.length > maxLines) {
          selectedLines =
            options.tailLines !== undefined
              ? lines.slice(lines.length - maxLines)
              : lines.slice(0, maxLines)
          truncatedByLines = true
        }

        return {
          content: selectedLines.join('\n'),
          totalBytes: stats.size,
          linesReturned: selectedLines.length,
          truncated: truncatedBySize || truncatedByLines,
        }
      } finally {
        try {
          sftp.end()
        } catch {
          // Ignore SFTP close errors.
        }
      }
    } finally {
      this.markBusy(pooled, -1)
    }
  }

  private async acquire(
    sessionId: string,
    server: ManagedSshServer,
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
  ): Promise<PooledConnection> {
    const key = this.poolKey(sessionId, server.id)
    const existing = this.connections.get(key)
    if (existing) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = null
      }
      return existing
    }

    const inflight = this.connecting.get(key)
    if (inflight) return inflight

    const promise = this.openPooled(key, sessionId, server, allServers, credentials, secrets)
    this.connecting.set(key, promise)
    try {
      const conn = await promise
      this.connections.set(key, conn)
      return conn
    } finally {
      this.connecting.delete(key)
    }
  }

  private async openPooled(
    key: string,
    sessionId: string,
    server: ManagedSshServer,
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
  ): Promise<PooledConnection> {
    const serversById = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
    const credsById = new Map(credentials.filter((c) => !c.deletedAt).map((c) => [c.id, c]))
    const chain = resolveHopChain(server, serversById)

    const opened: Client[] = []
    try {
      let sock: Duplex | undefined
      for (let i = 0; i < chain.length; i++) {
        const hop = chain[i]!
        const auth = await resolveAuth(hop, credsById, secrets)
        const conn = await connectSingleHop(hop, auth, {
          sock,
          requireVerified: true,
        })
        opened.push(conn.client)
        if (i < chain.length - 1) {
          const nextHop = chain[i + 1]!
          sock = await openForwardStream(conn.client, nextHop.host, nextHop.port)
        }
      }
      const leaf = opened[opened.length - 1]!
      const entry: PooledConnection = {
        key,
        sessionId,
        serverId: server.id,
        clients: opened,
        leaf,
        idleTimer: null,
        inFlight: 0,
      }
      leaf.once('close', () => {
        if (this.connections.get(key) === entry) {
          this.teardownEntry(key, entry)
        }
      })
      return entry
    } catch (error) {
      for (let i = opened.length - 1; i >= 0; i--) {
        try {
          opened[i]!.destroy()
        } catch {
          // Ignore teardown errors.
        }
      }
      throw error
    }
  }

  private markBusy(entry: PooledConnection, delta: 1 | -1): void {
    entry.inFlight = Math.max(0, entry.inFlight + delta)
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (entry.inFlight === 0 && this.connections.get(entry.key) === entry) {
      entry.idleTimer = setTimeout(() => {
        if (entry.inFlight === 0 && this.connections.get(entry.key) === entry) {
          this.teardownEntry(entry.key, entry)
        }
      }, IDLE_CLOSE_MS)
    }
  }

  private teardownEntry(key: string, entry: PooledConnection): void {
    this.connections.delete(key)
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    for (let i = entry.clients.length - 1; i >= 0; i--) {
      try {
        entry.clients[i]!.destroy()
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  private trackStream(sessionId: string, stream: ClientChannel): void {
    let set = this.activeStreams.get(sessionId)
    if (!set) {
      set = new Set()
      this.activeStreams.set(sessionId, set)
    }
    set.add(stream)
  }

  private untrackStream(sessionId: string, stream: ClientChannel): void {
    const set = this.activeStreams.get(sessionId)
    if (!set) return
    set.delete(stream)
    if (set.size === 0) this.activeStreams.delete(sessionId)
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
