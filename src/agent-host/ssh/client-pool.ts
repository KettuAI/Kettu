// Pure-JS ssh2 connection pool and probe engine for Managed SSH Servers.
// Connections are strictly scoped per (sessionId, serverId), verified against trusted SHA-256
// host key fingerprints, support up to 3-hop jump chains via forwardOut, and disconnect
// immediately on idle timeout, session stop, or lease revocation.

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix as posixPath } from 'node:path'
import type { Duplex } from 'node:stream'
import {
  Client,
  OpenSSHAgent,
  utils as sshUtils,
  type ClientChannel,
  type ConnectConfig,
  type IdentityCallback,
  type ParsedKey,
  type PublicKeyEntry,
  type SFTPWrapper,
} from 'ssh2'
import {
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_EXEC_OUTPUT_BYTES,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_JUMP_HOPS,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  normalizeSshAgentSocketPath,
  type ManagedSshServer,
  type SshAgentProvider,
  type SshCredentialMeta,
  type SshCredentialSecret,
  type SshSecretsPush,
  type SshTestResult,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint, parseSshPublicKeyFilter } from '../../main/ssh-secrets'

const CONNECT_TIMEOUT_MS = 15_000
/** 使用 SSH Agent（如 1Password 生物识别审批）时放宽握手超时，避免用户确认前提前断开。 */
const AGENT_CONNECT_TIMEOUT_MS = 60_000
const IDLE_CLOSE_MS = 2 * 60_000
const WINDOWS_DEFAULT_AGENT_PIPE = String.raw`\\.\pipe\openssh-ssh-agent`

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

/** 供本地端口转发隧道持有的底层托管 SSH 连接租借句柄。 */
export interface SshForwardClientLease {
  readonly sessionId: string
  readonly serverId: string
  readonly client: Client
  /** 返回底层 SSH 连接是否已经断开或被连接池销毁。 */
  isClosed(): boolean
  /** 订阅底层 SSH 连接断开或被连接池回收的事件（仅触发一次），返回取消订阅函数。 */
  onDisconnect(listener: () => void): () => void
  /** 释放当前隧道对底层连接的保活持有（幂等）。 */
  release(): void
}

interface PooledConnection {
  key: string
  sessionId: string
  serverId: string
  clients: Client[]
  leaf: Client
  idleTimer: NodeJS.Timeout | null
  inFlight: number
  /** 当前持有该连接的活跃端口转发隧道数，大于 0 时阻止空闲计时器误断连接。 */
  forwardHolds: number
  /** 连接销毁时触发的联动清理回调集合（如自动关闭所有关联的本地转发套接字）。 */
  onTeardown: Set<() => void>
  tornDown: boolean
}

/** Extracts the SSH algorithm name from the wire-format host key blob (uint32 len + ASCII name). */
export function hostKeyAlgorithm(keyBuffer: Buffer): string {
  if (keyBuffer.length < 4) return 'ssh-key'
  const len = keyBuffer.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > keyBuffer.length) return 'ssh-key'
  return keyBuffer.subarray(4, 4 + len).toString('ascii')
}

function expandHome(rawPath: string, home = homedir()): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return `${home}${rawPath.slice(1)}`
  }
  return rawPath
}

async function defaultPathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

/** 将 Windows 正斜杠命名管道路径（//./pipe/...）规范化为 Node net.Socket 兼容的反斜杠形式。 */
function normalizeWindowsPipe(rawPath: string): string {
  return rawPath.replace(/^[/\\]{2}\.[/\\]pipe[/\\]/i, '\\\\.\\pipe\\')
}

export interface ResolvedAgentEndpoint {
  provider: SshAgentProvider
  endpoint: string
}

/**
 * 解析 SSH Agent 凭据在当前主机上的连接端点：
 * - 1Password：按平台返回默认端点（Linux 下自动回落检查 Flatpak / Snap 常见路径）
 * - system：读取 SSH_AUTH_SOCK（Windows 下回落默认 OpenSSH 命名管道）
 * - custom：使用用户配置的自定义路径
 */
export async function resolveSshAgentEndpoint(
  meta: Pick<SshCredentialMeta, 'name' | 'agentProvider' | 'agentSocketPath'>,
  options?: {
    platform?: NodeJS.Platform
    home?: string
    env?: NodeJS.ProcessEnv
    pathExists?: (targetPath: string) => Promise<boolean>
  },
): Promise<ResolvedAgentEndpoint> {
  const platform = options?.platform ?? process.platform
  const home = options?.home ?? homedir()
  const env = options?.env ?? process.env
  const pathExists = options?.pathExists ?? defaultPathExists
  const provider: SshAgentProvider = meta.agentProvider ?? '1password'

  const explicit = meta.agentSocketPath ? normalizeSshAgentSocketPath(meta.agentSocketPath) : ''
  if (explicit) {
    const endpoint =
      platform === 'win32' ? normalizeWindowsPipe(explicit) : expandHome(explicit, home)
    return { provider, endpoint }
  }

  if (provider === '1password') {
    if (platform === 'win32') {
      return { provider, endpoint: WINDOWS_DEFAULT_AGENT_PIPE }
    }
    if (platform === 'darwin') {
      return {
        provider,
        endpoint: posixPath.join(
          home,
          'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
        ),
      }
    }
    const candidates = [
      posixPath.join(home, '.1password/agent.sock'),
      posixPath.join(home, '.var/app/com.onepassword.OnePassword/data/.1password/agent.sock'),
      posixPath.join(home, 'snap/1password/current/.1password/agent.sock'),
    ]
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return { provider, endpoint: candidate }
      }
    }
    return { provider, endpoint: candidates[0]! }
  }

  if (provider === 'system') {
    const envSock = env.SSH_AUTH_SOCK?.trim()
    if (envSock) {
      return {
        provider,
        endpoint: platform === 'win32' ? normalizeWindowsPipe(envSock) : envSock,
      }
    }
    if (platform === 'win32') {
      return { provider, endpoint: WINDOWS_DEFAULT_AGENT_PIPE }
    }
    throw new Error(
      `SSH_AUTH_SOCK is not set on this host. Start an SSH agent or switch credential "${meta.name}" to 1Password or a custom socket path.`,
    )
  }

  throw new Error(`SSH agent socket path for credential "${meta.name}" is missing.`)
}

/** 当凭据限定了公钥指纹但 SSH Agent 中未找到匹配密钥时抛出的明确错误。 */
class SshAgentKeyNotFoundError extends Error {
  constructor(
    readonly expectedFingerprint: string,
    readonly availableCount: number,
  ) {
    super(
      `Pinned public key (${expectedFingerprint}) was not found in the SSH agent (${availableCount} key(s) available). Unlock the agent or verify that this key is enabled.`,
    )
    this.name = 'SshAgentKeyNotFoundError'
  }
}

/** 判断对象是否为 ssh2 已解析的 ParsedKey 实例。 */
function isParsedKey(value: unknown): value is ParsedKey {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getPublicSSH' in value &&
    typeof (value as { getPublicSSH?: unknown }).getPublicSSH === 'function'
  )
}

/** 从 OpenSSHAgent.getIdentities 返回的条目中提取标准 ParsedKey。 */
function extractParsedKey(entry: ParsedKey | PublicKeyEntry): ParsedKey | null {
  if (isParsedKey(entry)) return entry
  const inner = entry.pubKey
  if (isParsedKey(inner)) return inner
  const raw = inner.pubKey
  if (isParsedKey(raw)) return raw
  const parsed = sshUtils.parseKey(raw)
  return parsed instanceof Error || Array.isArray(parsed) ? null : parsed
}

/**
 * 带公钥指纹过滤的 OpenSSHAgent：仅返回与指定 SHA-256 指纹匹配的密钥，
 * 等价于 OpenSSH `IdentitiesOnly yes`，避免密钥数超过服务器 `MaxAuthTries` 上限。
 */
class FilteredOpenSSHAgent extends OpenSSHAgent {
  constructor(
    socketPath: string,
    private readonly expectedFingerprint: string,
  ) {
    super(socketPath)
  }

  override getIdentities(cb: IdentityCallback<ParsedKey>): void {
    super.getIdentities((err, keys) => {
      if (err) {
        cb(err)
        return
      }
      const list = Array.isArray(keys) ? keys : []
      const matched: ParsedKey[] = []
      for (const entry of list) {
        const parsed = extractParsedKey(entry)
        if (!parsed) continue
        if (formatHostKeyFingerprint(parsed.getPublicSSH()) === this.expectedFingerprint) {
          matched.push(parsed)
        }
      }
      if (matched.length === 0) {
        cb(new SshAgentKeyNotFoundError(this.expectedFingerprint, list.length))
        return
      }
      cb(null, matched)
    })
  }
}

interface ResolvedAuth {
  connectConfig: Partial<ConnectConfig>
  agentInfo?: ResolvedAgentEndpoint
}

async function resolveAuth(
  server: ManagedSshServer,
  credentialsById: ReadonlyMap<string, SshCredentialMeta>,
  secrets: SshSecretsPush,
): Promise<ResolvedAuth> {
  if (!server.credentialId) {
    throw new Error(`No credential bound to server "${server.alias}".`)
  }
  const meta = credentialsById.get(server.credentialId)
  if (!meta) {
    throw new Error(`Credential for server "${server.alias}" was not found.`)
  }
  if (meta.authType === 'ssh_agent') {
    const agentInfo = await resolveSshAgentEndpoint(meta)
    const pinnedFingerprint =
      meta.keyFingerprint ??
      (meta.agentPublicKey ? parseSshPublicKeyFilter(meta.agentPublicKey).fingerprint : undefined)
    const agent = pinnedFingerprint
      ? new FilteredOpenSSHAgent(agentInfo.endpoint, pinnedFingerprint)
      : new OpenSSHAgent(agentInfo.endpoint)
    return {
      connectConfig: { agent, readyTimeout: AGENT_CONNECT_TIMEOUT_MS },
      agentInfo,
    }
  }
  const secret: SshCredentialSecret | undefined = secrets.byId[meta.id]
  if (meta.authType === 'managed_key') {
    if (!secret?.privateKey) {
      throw new Error(`Private key for credential "${meta.name}" is missing from the secret store.`)
    }
    return {
      connectConfig: {
        privateKey: secret.privateKey,
        ...(secret.passphrase ? { passphrase: secret.passphrase } : {}),
      },
    }
  }
  if (meta.authType === 'managed_password') {
    if (!secret?.password) {
      throw new Error(`Password for credential "${meta.name}" is missing from the secret store.`)
    }
    return { connectConfig: { password: secret.password } }
  }
  if (!meta.keyFilePath) {
    throw new Error(`Key file path for credential "${meta.name}" is missing.`)
  }
  const pem = await readFile(expandHome(meta.keyFilePath), 'utf8')
  return {
    connectConfig: {
      privateKey: pem,
      ...(secret?.passphrase ? { passphrase: secret.passphrase } : {}),
    },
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
  auth: ResolvedAuth,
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
    client.on('error', (err: Error & { level?: string }) => {
      if (mismatchError) {
        finish(mismatchError)
        return
      }
      if (auth.agentInfo && err.level === 'agent') {
        if (err instanceof SshAgentKeyNotFoundError) {
          finish(err)
          return
        }
        if (/failed to connect to agent/i.test(err.message)) {
          const msg =
            auth.agentInfo.provider === '1password'
              ? `Could not connect to the 1Password SSH agent for "${server.alias}" (${auth.agentInfo.endpoint}). Enable the SSH agent in 1Password on this host or verify the socket path.`
              : `Could not connect to the SSH agent for "${server.alias}" (${auth.agentInfo.endpoint}): ${err.message}`
          finish(new Error(msg))
          return
        }
        finish(
          new Error(
            `SSH agent authentication failed for "${server.alias}". Check that your SSH agent is unlocked and approved the signing request: ${err.message}`,
          ),
        )
        return
      }
      if (auth.agentInfo && err.level === 'client-timeout') {
        finish(
          new Error(
            `Timed out connecting to "${server.alias}" after ${Math.round(AGENT_CONNECT_TIMEOUT_MS / 1000)}s. Check network connectivity and any pending SSH agent approval prompt.`,
          ),
        )
        return
      }
      finish(err)
    })
    client.once('close', () => {
      if (!settled)
        finish(mismatchError ?? new Error(`SSH connection to "${server.alias}" closed.`))
    })

    const config: ConnectConfig = {
      ...(options.sock ? { sock: options.sock } : { host: server.host, port: server.port }),
      username: server.username,
      readyTimeout: CONNECT_TIMEOUT_MS,
      ...auth.connectConfig,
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

function openForwardStream(
  jumpClient: Client,
  targetHost: string,
  targetPort: number,
): Promise<Duplex> {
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

/** 判断目标服务器及其跳板机链上是否存在使用 SSH Agent 的凭据。 */
function usesSshAgent(
  server: ManagedSshServer,
  serversById: ReadonlyMap<string, ManagedSshServer>,
  credsById: ReadonlyMap<string, SshCredentialMeta>,
): boolean {
  const seen = new Set<string>()
  let cur: ManagedSshServer | undefined = server
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    if (cur.credentialId && credsById.get(cur.credentialId)?.authType === 'ssh_agent') {
      return true
    }
    cur = cur.jumpServerId ? serversById.get(cur.jumpServerId) : undefined
  }
  return false
}

/**
 * 批量探测托管 SSH 服务器：
 * 对不依赖 SSH Agent 的目标保持并发探测；对绑定 SSH Agent（如 1Password）的目标按序串行探测，
 * 避免多个审批弹窗同时弹出导致后续连接等待超时，最终按原顺序返回结果。
 */
export async function probeManagedSshServers(
  targets: readonly ManagedSshServer[],
  allServers: readonly ManagedSshServer[],
  credentials: readonly SshCredentialMeta[],
  secrets: SshSecretsPush,
): Promise<SshTestResult[]> {
  if (targets.length <= 1) {
    return Promise.all(
      targets.map((server) => probeManagedSshServer(server, allServers, credentials, secrets)),
    )
  }

  const serversById = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
  const credsById = new Map(credentials.filter((c) => !c.deletedAt).map((c) => [c.id, c]))
  const results = new Array<SshTestResult>(targets.length)
  const concurrentIndices: number[] = []
  const serialIndices: number[] = []

  for (let i = 0; i < targets.length; i++) {
    if (usesSshAgent(targets[i]!, serversById, credsById)) {
      serialIndices.push(i)
    } else {
      concurrentIndices.push(i)
    }
  }

  const runConcurrent = Promise.all(
    concurrentIndices.map(async (index) => {
      results[index] = await probeManagedSshServer(
        targets[index]!,
        allServers,
        credentials,
        secrets,
      )
    }),
  )
  const runSerial = (async () => {
    for (const index of serialIndices) {
      results[index] = await probeManagedSshServer(
        targets[index]!,
        allServers,
        credentials,
        secrets,
      )
    }
  })()

  await Promise.all([runConcurrent, runSerial])
  return results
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
  private poolGeneration = 0

  private poolKey(sessionId: string, serverId: string): string {
    return `${sessionId}\0${serverId}`
  }

  /**
   * 销毁指定会话的托管 SSH 连接。
   * 当 `keepHeld` 为 `true`（例如单轮对话结束）时，仅关闭在途命令流与未持有活跃隧道的连接，
   * 保留仍由端口转发隧道保活的连接，避免预览隧道在回合结束时被误断。
   */
  disconnectSession(sessionId: string, options?: { keepHeld?: boolean }): number {
    const keepHeld = options?.keepHeld === true
    let closed = 0
    for (const [key, entry] of [...this.connections.entries()]) {
      if (entry.sessionId === sessionId) {
        if (keepHeld && entry.forwardHolds > 0) continue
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

  /** 跨全部会话销毁指向指定服务器的连接（如服务器被删除或主机指纹被重置时）。 */
  disconnectServersAcrossSessions(serverIds: readonly string[]): number {
    if (serverIds.length === 0) return 0
    const idSet = new Set(serverIds)
    let closed = 0
    for (const [key, entry] of [...this.connections.entries()]) {
      if (idSet.has(entry.serverId)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    return closed
  }

  /** Destroys every open SSH connection across all sessions (e.g. master toggle turned off). */
  disconnectAll(): number {
    this.poolGeneration++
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

  /**
   * 为本地端口转发隧道获取一个已校验指纹的托管 SSH 连接租借句柄：
   * - 复用连接池与跳板机链；
   * - 持有期间阻止 2 分钟空闲计时器自动断连；
   * - 底层连接断开或被连接池销毁时通过 `onDisconnect` 立即通知隧道关闭本地监听端口。
   */
  async acquireForForward(options: {
    sessionId: string
    server: ManagedSshServer
    allServers: readonly ManagedSshServer[]
    credentials: readonly SshCredentialMeta[]
    secrets: SshSecretsPush
  }): Promise<SshForwardClientLease> {
    const pooled = await this.acquire(
      options.sessionId,
      options.server,
      options.allServers,
      options.credentials,
      options.secrets,
    )
    if (pooled.tornDown) {
      throw new Error(`SSH connection to "${options.server.alias}" closed before forwarding began.`)
    }
    this.markForwardHold(pooled, 1)
    let released = false
    const listeners = new Set<() => void>()

    return {
      sessionId: pooled.sessionId,
      serverId: pooled.serverId,
      client: pooled.leaf,
      isClosed: () => pooled.tornDown,
      onDisconnect: (listener) => {
        if (pooled.tornDown) {
          queueMicrotask(listener)
          return () => {}
        }
        const wrapped = (): void => {
          listeners.delete(wrapped)
          pooled.onTeardown.delete(wrapped)
          listener()
        }
        listeners.add(wrapped)
        pooled.onTeardown.add(wrapped)
        return () => {
          listeners.delete(wrapped)
          pooled.onTeardown.delete(wrapped)
        }
      },
      release: () => {
        if (released) return
        released = true
        for (const wrapped of listeners) {
          pooled.onTeardown.delete(wrapped)
        }
        listeners.clear()
        this.markForwardHold(pooled, -1)
      },
    }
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
          stream.on('error', (streamErr: Error) => {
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
    const maxBytes = Math.min(
      Math.max(options.maxBytes ?? MAX_SSH_READ_BYTES, 1024),
      MAX_SSH_READ_BYTES,
    )
    const maxLines = Math.min(
      Math.max(options.tailLines ?? MAX_SSH_READ_LINES, 1),
      MAX_SSH_READ_LINES,
    )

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
      let onSftpAbort: ((err: Error) => void) | null = null
      sftp.on('error', (err: Error) => {
        onSftpAbort?.(err)
      })
      try {
        const stats = await new Promise<{ size: number }>((resolve, reject) => {
          let settled = false
          const fail = (err: Error): void => {
            if (settled) return
            settled = true
            onSftpAbort = null
            reject(err)
          }
          onSftpAbort = fail
          sftp.stat(options.remotePath, (err, st) => {
            if (settled) return
            settled = true
            onSftpAbort = null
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
          let settled = false
          let ended = false
          const stream = sftp.createReadStream(options.remotePath, {
            start: startOffset,
            end: startOffset + bytesToRead - 1,
          })
          const finishError = (err: Error): void => {
            if (settled) return
            settled = true
            onSftpAbort = null
            sftp.removeListener('close', onChannelClosed)
            sftp.removeListener('end', onChannelClosed)
            reject(err)
          }
          const onChannelClosed = (): void => {
            if (!ended) {
              finishError(new Error('SFTP channel closed before file read completed.'))
            }
          }
          onSftpAbort = finishError
          sftp.once('close', onChannelClosed)
          sftp.once('end', onChannelClosed)
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          // Keep an error listener attached for the full lifetime of ReadStream: when an SFTP
          // channel drops mid-read, ssh2 emits a first error from cleanupRequests and a second
          // error on nextTick when autoClose's _destroy -> sftp.close fails.
          stream.on('error', (err: Error) => {
            finishError(err)
          })
          stream.once('close', () => {
            if (!ended) {
              finishError(new Error('SFTP read stream closed before reaching EOF.'))
            }
          })
          stream.once('end', () => {
            ended = true
            if (settled) return
            settled = true
            onSftpAbort = null
            sftp.removeListener('close', onChannelClosed)
            sftp.removeListener('end', onChannelClosed)
            resolve(Buffer.concat(chunks))
          })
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

    const startGen = this.poolGeneration
    const promise = this.openPooled(key, sessionId, server, allServers, credentials, secrets)
    this.connecting.set(key, promise)
    try {
      const conn = await promise
      if (startGen !== this.poolGeneration) {
        this.teardownEntry(key, conn)
        throw new Error(`SSH connection to "${server.alias}" was cancelled during disconnect.`)
      }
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
        forwardHolds: 0,
        onTeardown: new Set(),
        tornDown: false,
      }
      // 监听整条跳板链上任意一跳断连，及时清理连接池条目并回收关联隧道。
      for (const hopClient of opened) {
        hopClient.once('close', () => {
          if (this.connections.get(key) === entry) {
            this.teardownEntry(key, entry)
          }
        })
      }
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

  private scheduleIdleIfUnused(entry: PooledConnection): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (
      !entry.tornDown &&
      entry.inFlight === 0 &&
      entry.forwardHolds === 0 &&
      this.connections.get(entry.key) === entry
    ) {
      entry.idleTimer = setTimeout(() => {
        if (
          !entry.tornDown &&
          entry.inFlight === 0 &&
          entry.forwardHolds === 0 &&
          this.connections.get(entry.key) === entry
        ) {
          this.teardownEntry(entry.key, entry)
        }
      }, IDLE_CLOSE_MS)
    }
  }

  private markBusy(entry: PooledConnection, delta: 1 | -1): void {
    entry.inFlight = Math.max(0, entry.inFlight + delta)
    this.scheduleIdleIfUnused(entry)
  }

  private markForwardHold(entry: PooledConnection, delta: 1 | -1): void {
    entry.forwardHolds = Math.max(0, entry.forwardHolds + delta)
    this.scheduleIdleIfUnused(entry)
  }

  private teardownEntry(key: string, entry: PooledConnection): void {
    if (entry.tornDown) return
    entry.tornDown = true
    if (this.connections.get(key) === entry) {
      this.connections.delete(key)
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    const callbacks = [...entry.onTeardown]
    entry.onTeardown.clear()
    for (const cb of callbacks) {
      try {
        cb()
      } catch {
        // 单个清理回调异常不影响其余回调与连接释放。
      }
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
