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
  type GetStreamCallback,
  type IdentityCallback,
  type ParsedKey,
  type PublicKeyEntry,
  type SFTPWrapper,
} from 'ssh2'
import {
  classifySshProbeError,
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_EXEC_OUTPUT_BYTES,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_JUMP_HOPS,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  normalizeSshAgentSocketPath,
  normalizeSshKeyFilePath,
  sanitizeSshRawError,
  serverSignInMode,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshAgentProvider,
  type SshCredentialMeta,
  type SshCredentialSecret,
  type SshSecretsPush,
  type SshTestResult,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint, parseSshPublicKeyFilter } from '../../main/ssh-secrets'
import { keyboardAuth } from './keyboard-auth'
import { SshSignInError, type SshSignIn, type SshSignInFlow } from './sign-in'
import { SystemSshTransport, type SystemSshTransportOptions } from './system-transport'
import {
  appendBounded,
  classifyAuthFailureReason,
  classifyUnreachableCause,
  isGitOnlySshBanner,
  isSsh2AuthError,
  looksBinary,
  parseRemoteOsOutput,
  REMOTE_OS_PROBE_COMMAND,
  SshExecAbortedError,
  signInFailedResult,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
  type ParsedRemoteOs,
  type SshDisconnectOptions,
  type SshExecOutput,
  type SshForwardClientLease,
  type SshReadFileOutput,
} from './transport'

export {
  SshExecAbortedError,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
  type SshExecOutput,
  type SshForwardClientLease,
  type SshReadFileOutput,
} from './transport'

const CONNECT_TIMEOUT_MS = 15_000
/** Extended timeout when using an SSH agent (e.g. biometric approval prompts). */
const AGENT_CONNECT_TIMEOUT_MS = 60_000
const IDLE_CLOSE_MS = 2 * 60_000
/** For a connection the user signed in to, which would need them again. */
const SIGNED_IN_IDLE_CLOSE_MS = 30 * 60_000
const OS_PROBE_TIMEOUT_MS = 4_000
const WINDOWS_DEFAULT_AGENT_PIPE = String.raw`\\.\pipe\openssh-ssh-agent`

interface PooledConnection {
  key: string
  sessionId: string
  serverId: string
  /** Target server id plus any intermediate jump-host server ids used to reach it. */
  hopServerIds: ReadonlySet<string>
  clients: Client[]
  leaf: Client
  idleTimer: NodeJS.Timeout | null
  inFlight: number
  /** Active port-forward tunnels holding this connection open across turn ends and idle timers. */
  forwardHolds: number
  /** Active approved ssh_exec runs holding this connection open across normal turn ends. */
  execHolds: number
  /** The user answered the server to open it, so it outlives the turn and a short pause. */
  signedIn: boolean
  /** Teardown listeners invoked when the connection closes. */
  onTeardown: Set<() => void>
  tornDown: boolean
}

interface PendingConnection {
  key: string
  sessionId: string
  serverId: string
  alias: string
  hopServerIds: ReadonlySet<string>
  waiters: number
  busyHolds: number
  forwardHolds: number
  execHolds: number
  revoked: boolean
  settled: boolean
  abortController: AbortController
  promise: Promise<PooledConnection>
}

class PoolConnectionRevokedError extends Error {
  constructor(alias: string) {
    super(`SSH connection to "${alias}" was cancelled during disconnect.`)
    this.name = 'PoolConnectionRevokedError'
  }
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
  const provider: SshAgentProvider = meta.agentProvider ?? 'system'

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
export function extractParsedKey(entry: ParsedKey | PublicKeyEntry): ParsedKey | null {
  if (isParsedKey(entry)) return entry
  const inner = entry.pubKey
  if (isParsedKey(inner)) return inner
  const raw = inner.pubKey
  if (isParsedKey(raw)) return raw
  const parsed = sshUtils.parseKey(raw)
  return parsed instanceof Error || Array.isArray(parsed) ? null : parsed
}

/** OpenSSHAgent subclass that destroys active agent sockets immediately when aborted. */
export class CancellableOpenSSHAgent extends OpenSSHAgent {
  private readonly activeStreams = new Set<Duplex>()
  private readonly onAbort = (): void => {
    for (const stream of [...this.activeStreams]) {
      this.activeStreams.delete(stream)
      try {
        stream.destroy()
      } catch {
        // Ignore agent stream teardown errors.
      }
    }
  }

  constructor(
    socketPath: string,
    private readonly signal?: AbortSignal,
  ) {
    super(socketPath)
    this.signal?.addEventListener('abort', this.onAbort, { once: true })
  }

  detach(destroyActive: boolean): void {
    this.signal?.removeEventListener('abort', this.onAbort)
    if (destroyActive) this.onAbort()
  }

  override getStream(cb: GetStreamCallback): void {
    if (this.signal?.aborted) {
      cb(new Error('SSH agent request was cancelled.'))
      return
    }
    super.getStream((err, stream) => {
      if (err || !stream) {
        cb(err, stream)
        return
      }
      if (this.signal?.aborted) {
        try {
          stream.destroy()
        } catch {
          // Ignore agent stream teardown errors.
        }
        cb(new Error('SSH agent request was cancelled.'))
        return
      }
      this.activeStreams.add(stream)
      stream.once('close', () => {
        this.activeStreams.delete(stream)
      })
      cb(null, stream)
    })
  }
}

/**
 * 带公钥指纹过滤的 OpenSSHAgent：仅返回与指定 SHA-256 指纹匹配的密钥，
 * 等价于 OpenSSH `IdentitiesOnly yes`，避免密钥数超过服务器 `MaxAuthTries` 上限。
 */
class FilteredOpenSSHAgent extends CancellableOpenSSHAgent {
  constructor(
    socketPath: string,
    private readonly expectedFingerprint: string,
    signal?: AbortSignal,
  ) {
    super(socketPath, signal)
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
  agent?: CancellableOpenSSHAgent
}

async function resolveAuth(
  server: ManagedSshServer,
  credentialsById: ReadonlyMap<string, SshCredentialMeta>,
  secrets: SshSecretsPush,
  signal?: AbortSignal,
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
      ? new FilteredOpenSSHAgent(agentInfo.endpoint, pinnedFingerprint, signal)
      : new CancellableOpenSSHAgent(agentInfo.endpoint, signal)
    return {
      connectConfig: { agent, readyTimeout: AGENT_CONNECT_TIMEOUT_MS },
      agentInfo,
      agent,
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
  const keyPath = expandHome(normalizeSshKeyFilePath(meta.keyFilePath))
  const keyStat = await stat(keyPath)
  if (keyStat.isDirectory()) {
    throw Object.assign(new Error(`Key file path is a directory: ${meta.keyFilePath}`), {
      code: 'EISDIR',
    })
  }
  if (!keyStat.isFile()) {
    throw new Error(`Key file path is not a regular file: ${meta.keyFilePath}`)
  }
  if (keyStat.size === 0) {
    throw new Error(`Key file is empty: ${meta.keyFilePath}`)
  }
  if (keyStat.size > 64 * 1024) {
    throw new Error(`Key file exceeds 64 KB limit: ${meta.keyFilePath}`)
  }
  const pem = await readFile(keyPath, 'utf8')
  return {
    connectConfig: {
      privateKey: pem,
      ...(secret?.passphrase ? { passphrase: secret.passphrase } : {}),
    },
  }
}

/** Collects target and jump-hop server ids along a route without throwing on malformed chains. */
function collectHopServerIds(
  target: ManagedSshServer,
  allServers: readonly ManagedSshServer[],
): ReadonlySet<string> {
  const ids = new Set<string>([target.id])
  const byId = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
  let cur: ManagedSshServer | undefined = target
  let hops = 0
  while (cur?.jumpServerId && hops < MAX_SSH_JUMP_HOPS) {
    const nextId = cur.jumpServerId
    if (ids.has(nextId)) break
    ids.add(nextId)
    cur = byId.get(nextId)
    hops++
  }
  return ids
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

class SshNewHostKeyError extends Error {
  constructor(
    readonly server: ManagedSshServer,
    readonly algorithm: string,
    readonly fingerprint: string,
  ) {
    super(
      `Captured unverified host key fingerprint for "${server.alias}" (${server.host}:${server.port}).`,
    )
    this.name = 'SshNewHostKeyError'
  }
}

class SshProbeAuthError extends Error {
  constructor(
    message: string,
    readonly algorithm: string,
    readonly fingerprint: string,
    readonly errnoCode?: string,
  ) {
    super(message)
    this.name = 'SshProbeAuthError'
  }
}

function connectSingleHop(
  server: ManagedSshServer,
  auth: ResolvedAuth | null,
  options: {
    sock?: Duplex
    requireVerified: boolean
    authError?: Error
    signal?: AbortSignal
    /** Handshake deadline; an SSH agent login keeps its own longer one. */
    readyTimeoutMs?: number
    /** Lets the user answer what the server still asks after the saved sign-in. */
    signIn?: { flow: SshSignInFlow; target: ManagedSshServer }
  },
): Promise<ConnectOneResult> {
  if (options.signal?.aborted) {
    auth?.agent?.detach(true)
    return Promise.reject(new PoolConnectionRevokedError(server.alias))
  }
  if (options.requireVerified && !server.hostKey) {
    auth?.agent?.detach(true)
    return Promise.reject(new SshUnverifiedHostError(server))
  }

  return new Promise((resolve, reject) => {
    const client = new Client()
    let settled = false
    let capturedAlgorithm = 'ssh-key'
    let capturedFingerprint = ''
    let mismatchError: SshHostKeyMismatchError | null = null
    let newHostKeyError: SshNewHostKeyError | null = null

    const onAbort = (): void => {
      finish(new PoolConnectionRevokedError(server.alias))
    }

    let readyTimer: NodeJS.Timeout | null = null
    const stopReadyTimer = (): void => {
      if (readyTimer) clearTimeout(readyTimer)
      readyTimer = null
    }

    let userAnswered = false

    const finish = (reason: (Error & { level?: string }) | null): void => {
      if (settled) return
      settled = true
      stopReadyTimer()
      let err = reason
      if (options.signIn && err) {
        // What the server says when it refuses the user's answers is its own text, so it is dropped.
        if (userAnswered && !options.signal?.aborted && err.level !== 'client-socket') {
          if (!(err instanceof SshSignInError)) {
            err = new SshSignInError(options.signIn.target.alias, 'rejected')
          }
        }
        if (err instanceof SshSignInError) options.signIn.flow.end(err.reason)
      }
      options.signal?.removeEventListener('abort', onAbort)
      auth?.agent?.detach(err !== null)
      if (err) {
        try {
          client.destroy()
        } catch {
          // Ignore teardown errors.
        }
        if (options.sock && !options.sock.destroyed) {
          try {
            options.sock.destroy()
          } catch {
            // Ignore jump stream destroy errors.
          }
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

    options.signal?.addEventListener('abort', onAbort, { once: true })

    client.once('ready', () => {
      // Keep a silent listener after handshake so teardown/ECONNRESET never emits uncaught errors.
      client.on('error', () => {})
      if (options.signal?.aborted) {
        finish(new PoolConnectionRevokedError(server.alias))
        return
      }
      if (mismatchError) {
        finish(mismatchError)
        return
      }
      if (newHostKeyError) {
        finish(newHostKeyError)
        return
      }
      if (!server.hostKey) {
        finish(new SshUnverifiedHostError(server))
        return
      }
      finish(null)
    })
    client.on('error', (err: Error & { level?: string }) => {
      if (options.signal?.aborted) {
        finish(new PoolConnectionRevokedError(server.alias))
        return
      }
      if (mismatchError) {
        finish(mismatchError)
        return
      }
      if (newHostKeyError) {
        finish(newHostKeyError)
        return
      }
      if (!options.requireVerified && capturedFingerprint) {
        if (options.authError) {
          finish(
            new SshProbeAuthError(
              options.authError.message,
              capturedAlgorithm,
              capturedFingerprint,
              (options.authError as NodeJS.ErrnoException).code,
            ),
          )
          return
        }
        if (isSsh2AuthError(err)) {
          let message = err.message
          if (auth?.agentInfo && err.level === 'agent') {
            if (err instanceof SshAgentKeyNotFoundError) {
              message = err.message
            } else if (/failed to connect to agent/i.test(err.message)) {
              message =
                auth.agentInfo.provider === '1password'
                  ? `Could not connect to the 1Password SSH agent for "${server.alias}" (${auth.agentInfo.endpoint}). Enable the SSH agent in 1Password on this host or verify the socket path.`
                  : `Could not connect to the SSH agent for "${server.alias}" (${auth.agentInfo.endpoint}): ${err.message}`
            } else {
              message = `SSH agent authentication failed for "${server.alias}". Check that your SSH agent is unlocked and approved the signing request: ${err.message}`
            }
          }
          finish(
            new SshProbeAuthError(
              message,
              capturedAlgorithm,
              capturedFingerprint,
              (err as NodeJS.ErrnoException).code,
            ),
          )
          return
        }
      }
      if (auth?.agentInfo && err.level === 'agent') {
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
      if (auth?.agentInfo && err.level === 'client-timeout') {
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
        finish(
          options.signal?.aborted
            ? new PoolConnectionRevokedError(server.alias)
            : (mismatchError ??
                newHostKeyError ??
                new Error(`SSH connection to "${server.alias}" closed.`)),
        )
    })

    const baseTimeoutMs = options.readyTimeoutMs ?? CONNECT_TIMEOUT_MS
    const readyTimeoutMs = auth?.connectConfig.readyTimeout ?? baseTimeoutMs
    // ssh2's own deadline cannot stop while the user answers, so this one stands in for it.
    const startReadyTimer = (): void => {
      stopReadyTimer()
      readyTimer = setTimeout(() => {
        client.emit(
          'error',
          Object.assign(new Error('Timed out while waiting for handshake'), {
            level: 'client-timeout',
          }),
        )
      }, readyTimeoutMs)
    }
    const signIn = auth ? options.signIn : undefined
    const authConfig =
      auth && signIn
        ? {
            ...keyboardAuth(auth.connectConfig, {
              flow: signIn.flow,
              username: server.username,
              who: {
                server: sshServerDisplayName(server),
                address: `${server.username}@${server.host}:${server.port}`,
                ...(server.id === signIn.target.id
                  ? {}
                  : { jumpFor: sshServerDisplayName(signIn.target) }),
              },
              waiting: stopReadyTimer,
              answered: () => {
                userAnswered = true
              },
              passed: () => {
                userAnswered = false
                startReadyTimer()
              },
              fail: finish,
            }),
            readyTimeout: 0,
          }
        : auth?.connectConfig
    void signIn?.flow.failed.then(finish)

    const config: ConnectConfig = {
      ...(options.sock ? { sock: options.sock } : { host: server.host, port: server.port }),
      username: server.username,
      readyTimeout: baseTimeoutMs,
      ...(authConfig ?? { authHandler: () => false }),
      keepaliveInterval: 20_000,
      keepaliveCountMax: 2,
      hostVerifier: (key: Buffer | string): boolean => {
        if (options.signal?.aborted) {
          return false
        }
        const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, 'hex')
        capturedAlgorithm = hostKeyAlgorithm(buf)
        capturedFingerprint = formatHostKeyFingerprint(buf)
        if (!options.requireVerified) {
          // Probe mode: abort before ssh-userauth when the host key is unpinned so credentials
          // are never sent and no remote command runs before TOFU confirmation.
          if (!server.hostKey) {
            newHostKeyError = new SshNewHostKeyError(server, capturedAlgorithm, capturedFingerprint)
            return false
          }
          if (server.hostKey.fingerprint !== capturedFingerprint) {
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
      if (signIn) startReadyTimer()
      client.connect(config)
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** Runs a quick non-fatal remote OS probe on an already-authenticated ssh2 client. */
function probeSsh2RemoteOs(
  client: Client,
): Promise<{ os: ParsedRemoteOs | null; gitOnly: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    const done = (result: { os: ParsedRemoteOs | null; gitOnly: boolean }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => done({ os: null, gitOnly: false }), OS_PROBE_TIMEOUT_MS)
    client.exec(REMOTE_OS_PROBE_COMMAND, { pty: false }, (err, stream) => {
      if (err) {
        done({ os: null, gitOnly: false })
        return
      }
      stream.end()
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let outBytes = 0
      let errBytes = 0
      stream.on('data', (chunk: Buffer) => {
        outBytes = appendBounded(outChunks, outBytes, chunk, 8192).bytes
      })
      stream.stderr.on('data', (chunk: Buffer) => {
        errBytes = appendBounded(errChunks, errBytes, chunk, 8192).bytes
      })
      stream.on('error', () => done({ os: null, gitOnly: false }))
      stream.once('close', () => {
        const stdout = Buffer.concat(outChunks).toString('utf8')
        const stderr = Buffer.concat(errChunks).toString('utf8')
        const gitOnly = isGitOnlySshBanner(`${stdout}\n${stderr}`)
        done({ os: parseRemoteOsOutput(stdout, stderr), gitOnly })
      })
    })
  })
}

function openForwardStream(
  jumpClient: Client,
  targetHost: string,
  targetPort: number,
  options?: { signal?: AbortSignal; alias?: string },
): Promise<Duplex> {
  const alias = options?.alias ?? `${targetHost}:${targetPort}`
  if (options?.signal?.aborted) {
    return Promise.reject(new PoolConnectionRevokedError(alias))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const closeStream = (stream: Duplex): void => {
      try {
        const withClose = stream as Duplex & { close?: () => void }
        withClose.close?.()
        if (!stream.destroyed) stream.destroy()
      } catch {
        // Ignore stream close errors.
      }
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      options?.signal?.removeEventListener('abort', onAbort)
      reject(new PoolConnectionRevokedError(alias))
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      jumpClient.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
        options?.signal?.removeEventListener('abort', onAbort)
        if (settled || options?.signal?.aborted) {
          if (!err && stream) closeStream(stream)
          if (!settled) {
            settled = true
            reject(new PoolConnectionRevokedError(alias))
          }
          return
        }
        settled = true
        if (err) reject(err)
        else {
          stream.on('error', () => {})
          resolve(stream)
        }
      })
    } catch (syncErr) {
      options?.signal?.removeEventListener('abort', onAbort)
      if (!settled) {
        settled = true
        reject(syncErr instanceof Error ? syncErr : new Error(String(syncErr)))
      }
    }
  })
}

/**
 * Probes connectivity, remote OS, and host key fingerprint for one managed server.
 * Routes `ssh_config` servers through the system `ssh` binary and credential servers through ssh2
 * (reading the host key before authentication so no credential is needed to inspect it).
 */
export async function probeManagedSshServer(
  server: ManagedSshServer,
  allServers: readonly ManagedSshServer[],
  credentials: readonly SshCredentialMeta[],
  secrets: SshSecretsPush,
  systemTransport?: SystemSshTransport | SystemSshTransportOptions,
  options?: { timeoutMs?: number; signal?: AbortSignal; signIn?: SshSignIn },
): Promise<SshTestResult> {
  if (serverSignInMode(server) === 'ssh_config') {
    const transport =
      systemTransport instanceof SystemSshTransport
        ? systemTransport
        : new SystemSshTransport(systemTransport)
    return transport.probe(server, options)
  }

  const startedAt = Date.now()
  const serversById = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
  const credsById = new Map(credentials.filter((c) => !c.deletedAt).map((c) => [c.id, c]))
  const jumpAlias = server.jumpServerId
    ? serversById.get(server.jumpServerId)?.alias
    : server.proxyJump
  const base = {
    serverId: server.id,
    alias: server.alias,
    host: server.host,
    port: server.port,
    username: server.username,
    ...(jumpAlias ? { jumpAlias } : {}),
  }

  const opened: Client[] = []
  const flow = options?.signIn?.(server.alias)
  try {
    const chain = resolveHopChain(server, serversById)
    let sock: Duplex | undefined
    let leafResult: ConnectOneResult | null = null

    for (let i = 0; i < chain.length; i++) {
      const hop = chain[i]!
      const isLeaf = i === chain.length - 1
      let auth: ResolvedAuth | null = null
      let authError: Error | undefined
      if (isLeaf) {
        if (hop.hostKey) {
          try {
            auth = await resolveAuth(hop, credsById, secrets, options?.signal)
          } catch (err) {
            authError = err instanceof Error ? err : new Error(String(err))
          }
        }
      } else {
        if (!hop.hostKey) {
          throw new SshUnverifiedHostError(hop)
        }
        auth = await resolveAuth(hop, credsById, secrets, options?.signal)
      }
      const conn = await connectSingleHop(hop, auth, {
        sock,
        requireVerified: !isLeaf,
        authError,
        signal: options?.signal,
        readyTimeoutMs: options?.timeoutMs,
        ...(flow ? { signIn: { flow, target: server } } : {}),
      })
      opened.push(conn.client)
      if (!isLeaf) {
        const nextHop = chain[i + 1]!
        sock = await openForwardStream(conn.client, nextHop.host, nextHop.port, {
          signal: options?.signal,
          alias: nextHop.alias,
        })
      } else {
        leafResult = conn
      }
    }

    flow?.end('done')
    const latencyMs = Date.now() - startedAt
    if (!leafResult) {
      return {
        ...base,
        status: 'error',
        errorCode: 'unknown',
        error: 'Handshake did not complete.',
      }
    }
    const osProbe = await probeSsh2RemoteOs(leafResult.client)
    if (osProbe.gitOnly) {
      return { ...base, status: 'git_only', latencyMs }
    }
    const osFields = osProbe.os
      ? {
          remoteOs: osProbe.os.osFamily,
          ...(osProbe.os.osLabel ? { remoteOsLabel: osProbe.os.osLabel } : {}),
        }
      : {}
    if (!server.hostKey) {
      return {
        ...base,
        status: 'new_fingerprint',
        algorithm: leafResult.algorithm,
        fingerprint: leafResult.fingerprint,
        ...osFields,
        latencyMs,
      }
    }
    return {
      ...base,
      status: 'verified',
      algorithm: leafResult.algorithm,
      fingerprint: leafResult.fingerprint,
      trustSource: server.hostKey.trustSource ?? 'vault',
      ...osFields,
      latencyMs,
    }
  } catch (error) {
    const latencyMs = Date.now() - startedAt
    if (error instanceof SshSignInError) {
      return { ...base, ...signInFailedResult(error), latencyMs }
    }
    if (error instanceof SshHostKeyMismatchError) {
      return {
        ...base,
        status: 'mismatch',
        algorithm: error.receivedAlgorithm,
        fingerprint: error.receivedFingerprint,
        expectedAlgorithm: error.expectedAlgorithm,
        expectedFingerprint: error.expectedFingerprint,
        errorCode: 'host_key_changed',
        error: sanitizeSshRawError(error.message),
        latencyMs,
      }
    }
    if (error instanceof SshNewHostKeyError) {
      return {
        ...base,
        status: 'new_fingerprint',
        algorithm: error.algorithm,
        fingerprint: error.fingerprint,
        latencyMs,
      }
    }
    if (error instanceof SshProbeAuthError) {
      if (!server.hostKey) {
        return {
          ...base,
          status: 'new_fingerprint',
          algorithm: error.algorithm,
          fingerprint: error.fingerprint,
          latencyMs,
        }
      }
      return {
        ...base,
        status: 'auth_failed',
        algorithm: error.algorithm,
        fingerprint: error.fingerprint,
        trustSource: server.hostKey.trustSource ?? 'vault',
        authReason: classifyAuthFailureReason(error.message, error.errnoCode),
        errorCode: classifySshProbeError(error.message, {
          errnoCode: error.errnoCode,
          status: 'auth_failed',
        }),
        error: sanitizeSshRawError(error.message),
        latencyMs,
      }
    }
    const errObj: Error & { level?: string; code?: string } =
      error instanceof Error
        ? (error as Error & { level?: string; code?: string })
        : new Error(String(error))
    if (isSsh2AuthError(errObj)) {
      return {
        ...base,
        status: 'auth_failed',
        authReason: classifyAuthFailureReason(errObj.message, errObj.code),
        errorCode: classifySshProbeError(errObj.message, {
          errnoCode: errObj.code,
          status: 'auth_failed',
        }),
        error: sanitizeSshRawError(errObj.message),
        latencyMs,
      }
    }
    return {
      ...base,
      status: 'unreachable',
      unreachableCause: classifyUnreachableCause(errObj.message),
      errorCode: classifySshProbeError(errObj.message, {
        errnoCode: errObj.code,
        status: 'unreachable',
      }),
      error: sanitizeSshRawError(errObj.message),
      latencyMs,
    }
  } finally {
    flow?.end('closed')
    for (let i = opened.length - 1; i >= 0; i--) {
      try {
        opened[i]!.destroy()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

/** Returns true when a server (or any jump hop) uses an ssh2 SSH-agent credential. */
function usesSshAgent(
  server: ManagedSshServer,
  serversById: ReadonlyMap<string, ManagedSshServer>,
  credsById: ReadonlyMap<string, SshCredentialMeta>,
): boolean {
  if (serverSignInMode(server) === 'ssh_config') return false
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
 * Batch-probes managed SSH servers: runs non-agent targets concurrently (bounded) and serializes
 * ssh2 SSH-agent targets to avoid simultaneous biometric approval prompts.
 */
export async function probeManagedSshServers(
  targets: readonly ManagedSshServer[],
  allServers: readonly ManagedSshServer[],
  credentials: readonly SshCredentialMeta[],
  secrets: SshSecretsPush,
  systemTransport?: SystemSshTransport | SystemSshTransportOptions,
  signIn?: SshSignIn,
): Promise<SshTestResult[]> {
  const sharedSystem =
    systemTransport instanceof SystemSshTransport
      ? systemTransport
      : systemTransport
        ? new SystemSshTransport(systemTransport)
        : undefined
  if (targets.length <= 1) {
    return Promise.all(
      targets.map((server) =>
        probeManagedSshServer(server, allServers, credentials, secrets, sharedSystem, { signIn }),
      ),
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
        sharedSystem,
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
        sharedSystem,
      )
    }
  })()

  await Promise.all([runConcurrent, runSerial])
  return results
}

export class SshClientPool {
  private readonly connections = new Map<string, PooledConnection>()
  private readonly connecting = new Map<string, PendingConnection>()
  private readonly activeStreams = new Map<string, Map<ClientChannel, boolean>>()
  private readonly systemTransport: SystemSshTransport

  constructor(systemOptions?: SystemSshTransportOptions) {
    this.systemTransport = new SystemSshTransport(systemOptions)
  }

  private poolKey(sessionId: string, serverId: string): string {
    return `${sessionId}\0${serverId}`
  }

  private isConnectionActive(entry: PooledConnection): boolean {
    return !entry.tornDown && this.connections.get(entry.key) === entry
  }

  private cancelPendingConnection(pending: PendingConnection): boolean {
    if (pending.revoked || pending.settled) {
      if (this.connecting.get(pending.key) === pending) {
        this.connecting.delete(pending.key)
      }
      return false
    }
    pending.revoked = true
    if (this.connecting.get(pending.key) === pending) {
      this.connecting.delete(pending.key)
    }
    pending.abortController.abort()
    return true
  }

  private revokePendingConnections(predicate: (pending: PendingConnection) => boolean): number {
    let revoked = 0
    for (const [key, pending] of [...this.connecting.entries()]) {
      if (!predicate(pending)) continue
      if (this.cancelPendingConnection(pending)) {
        revoked++
      } else if (this.connecting.get(key) === pending) {
        this.connecting.delete(key)
      }
    }
    return revoked
  }

  /** Returns true when `server` has a trusted host key (vault pin for ssh2, known_hosts for ssh_config). */
  async isServerHostTrusted(server: ManagedSshServer): Promise<boolean> {
    if (serverSignInMode(server) === 'ssh_config') {
      return this.systemTransport.isHostKeyTrusted(server)
    }
    return Boolean(server.hostKey)
  }

  /** Probes one or more servers via the matching transport (system ssh or ssh2). */
  probeServers(
    targets: readonly ManagedSshServer[],
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
    signIn?: SshSignIn,
  ): Promise<SshTestResult[]> {
    return probeManagedSshServers(
      targets,
      allServers,
      credentials,
      secrets,
      this.systemTransport,
      signIn,
    )
  }

  /** Awaits pending system-ssh ControlMaster exit calls (for tests and graceful shutdown). */
  flushSystemTeardowns(): Promise<void> {
    return this.systemTransport.flushTeardowns()
  }

  /** Active system-ssh ControlMaster socket path for `(sessionId, serverId)`, if any. */
  systemControlPathFor(sessionId: string, serverId: string): string | null {
    return this.systemTransport.controlPathFor(sessionId, serverId)
  }

  /**
   * Tears down pooled SSH connections for a session. When `keepHeld` is true (e.g. end of turn),
   * keeps connections held by active port-forward tunnels or turn-surviving approved commands open
   * while cancelling turn-scoped commands and releasing idle connections. One the user signed in to
   * stays open for the next turn too, unless `closeSignedIn` says the user stopped the turn.
   */
  disconnectSession(sessionId: string, options?: SshDisconnectOptions): number {
    const keepHeld = options?.keepHeld === true
    const keepSignedIn = keepHeld && options?.closeSignedIn !== true
    let closed = this.revokePendingConnections(
      (pending) =>
        pending.sessionId === sessionId &&
        !(keepHeld && (pending.forwardHolds > 0 || pending.execHolds > 0)),
    )
    for (const [key, entry] of [...this.connections.entries()]) {
      if (entry.sessionId === sessionId) {
        if (keepHeld && (entry.forwardHolds > 0 || entry.execHolds > 0)) continue
        if (keepSignedIn && entry.signedIn) continue
        this.teardownEntry(key, entry)
        closed++
      }
    }
    const streams = this.activeStreams.get(sessionId)
    if (streams) {
      for (const [stream, surviveTurnEnd] of [...streams.entries()]) {
        if (keepHeld && surviveTurnEnd) continue
        streams.delete(stream)
        try {
          stream.close()
        } catch {
          // Ignore close errors.
        }
      }
      if (streams.size === 0) this.activeStreams.delete(sessionId)
    }
    closed += this.systemTransport.disconnectSession(sessionId, options)
    return closed
  }

  /** Destroys connections for specific server ids within one session (e.g. lease revocation). */
  disconnectServers(sessionId: string, serverIds: readonly string[]): number {
    if (serverIds.length === 0) return 0
    const idSet = new Set(serverIds)
    let closed = this.revokePendingConnections(
      (pending) => pending.sessionId === sessionId && idSet.has(pending.serverId),
    )
    for (const [key, entry] of [...this.connections.entries()]) {
      if (entry.sessionId === sessionId && idSet.has(entry.serverId)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    closed += this.systemTransport.disconnectServers(sessionId, serverIds)
    return closed
  }

  /** Tears down connections for specific server ids across all sessions (server removed/changed). */
  disconnectServersAcrossSessions(serverIds: readonly string[]): number {
    if (serverIds.length === 0) return 0
    const idSet = new Set(serverIds)
    const matchesAnyHop = (hopServerIds: ReadonlySet<string>): boolean => {
      for (const id of hopServerIds) {
        if (idSet.has(id)) return true
      }
      return false
    }
    let closed = this.revokePendingConnections((pending) => matchesAnyHop(pending.hopServerIds))
    for (const [key, entry] of [...this.connections.entries()]) {
      if (matchesAnyHop(entry.hopServerIds)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    closed += this.systemTransport.disconnectServersAcrossSessions(serverIds)
    return closed
  }

  /** Destroys every open SSH connection across all sessions (e.g. master toggle turned off). */
  disconnectAll(): number {
    let closed = this.revokePendingConnections(() => true)
    for (const [key, entry] of [...this.connections.entries()]) {
      this.teardownEntry(key, entry)
      closed++
    }
    for (const streams of this.activeStreams.values()) {
      for (const stream of streams.keys()) {
        try {
          stream.close()
        } catch {
          // Ignore close errors.
        }
      }
    }
    this.activeStreams.clear()
    closed += this.systemTransport.disconnectAll()
    return closed
  }

  /**
   * Acquires a verified SSH connection lease for a local port-forward tunnel over either transport.
   */
  async acquireForForward(options: {
    sessionId: string
    server: ManagedSshServer
    allServers: readonly ManagedSshServer[]
    credentials: readonly SshCredentialMeta[]
    secrets: SshSecretsPush
    signIn?: SshSignIn
  }): Promise<SshForwardClientLease> {
    if (serverSignInMode(options.server) === 'ssh_config') {
      return this.systemTransport.acquireForForward(options)
    }
    const pooled = await this.acquire(
      options.sessionId,
      options.server,
      options.allServers,
      options.credentials,
      options.secrets,
      { holdForward: true, signIn: options.signIn },
    )
    if (!this.isConnectionActive(pooled)) {
      this.markForwardHold(pooled, -1)
      throw new Error(`SSH connection to "${options.server.alias}" closed before forwarding began.`)
    }
    let released = false
    const listeners = new Set<() => void>()

    return {
      sessionId: pooled.sessionId,
      serverId: pooled.serverId,
      openForwardStream: (srcIp, srcPort, remoteHost, remotePort, callback) => {
        pooled.leaf.forwardOut(srcIp, srcPort, remoteHost, remotePort, callback)
      },
      isClosed: () => !this.isConnectionActive(pooled),
      onDisconnect: (listener) => {
        if (!this.isConnectionActive(pooled)) {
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
    surviveTurnEnd?: boolean
    signIn?: SshSignIn
  }): Promise<SshExecOutput> {
    if (serverSignInMode(options.server) === 'ssh_config') {
      return this.systemTransport.exec(options)
    }
    if (options.signal?.aborted) {
      throw new SshExecAbortedError({ remoteStarted: false })
    }
    const startedAt = Date.now()
    const timeoutMs =
      Math.min(
        Math.max(options.timeoutSec ?? DEFAULT_SSH_EXEC_TIMEOUT_SEC, 5),
        MAX_SSH_EXEC_TIMEOUT_SEC,
      ) * 1000
    const surviveTurnEnd = options.surviveTurnEnd === true
    let pooled: PooledConnection
    try {
      pooled = await this.acquire(
        options.sessionId,
        options.server,
        options.allServers,
        options.credentials,
        options.secrets,
        {
          holdBusy: true,
          holdExec: surviveTurnEnd,
          signal: options.signal,
          signIn: options.signIn,
        },
      )
    } catch (error) {
      if (error instanceof PoolConnectionRevokedError) {
        throw new SshExecAbortedError({
          remoteStarted: false,
          alias: options.server.alias,
          durationMs: Date.now() - startedAt,
          message: error.message,
        })
      }
      throw error
    }

    const fullCommand = options.cwd
      ? `cd ${shellSingleQuote(options.cwd)} && (${options.command})`
      : options.command

    try {
      if (options.signal?.aborted) {
        throw new SshExecAbortedError({ remoteStarted: false })
      }
      if (!this.isConnectionActive(pooled)) {
        throw new SshExecAbortedError({
          remoteStarted: false,
          alias: options.server.alias,
          durationMs: Date.now() - startedAt,
          message: `SSH connection to "${options.server.alias}" was closed before starting the command.`,
        })
      }
      return await new Promise<SshExecOutput>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new SshExecAbortedError({ remoteStarted: false }))
          return
        }

        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let truncated = false
        let timedOut = false
        let done = false
        let activeStream: ClientChannel | null = null
        let destroyFallbackTimer: NodeJS.Timeout | null = null
        let leafCloseFallbackTimer: NodeJS.Timeout | null = null

        const snapshot = () => ({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          truncated,
          durationMs: Date.now() - startedAt,
        })

        const cleanup = (): void => {
          clearTimeout(timer)
          if (destroyFallbackTimer) {
            clearTimeout(destroyFallbackTimer)
            destroyFallbackTimer = null
          }
          if (leafCloseFallbackTimer) {
            clearTimeout(leafCloseFallbackTimer)
            leafCloseFallbackTimer = null
          }
          options.signal?.removeEventListener('abort', onAbort)
          pooled.leaf.removeListener('close', onLeafClose)
          if (activeStream) {
            this.untrackStream(options.sessionId, activeStream)
          }
        }

        const onAbort = (): void => {
          if (done) return
          done = true
          cleanup()
          if (activeStream) {
            try {
              activeStream.close()
            } catch {
              // Ignore close errors.
            }
          }
          reject(
            new SshExecAbortedError({
              // Once leaf.exec() has been invoked, the exec request may already be executing on
              // the remote host even if CHANNEL_SUCCESS has not reached the client yet.
              remoteStarted: true,
              alias: options.server.alias,
              ...snapshot(),
            }),
          )
        }

        const onLeafClose = (): void => {
          if (done) return
          // Normally ssh2's ChannelManager.cleanup() emits 'close' (or invokes the exec callback
          // with an error) right after Client 'close'. Guard against any edge case where that
          // callback/event never arrives by settling after a short grace window.
          leafCloseFallbackTimer = setTimeout(() => {
            if (done) return
            done = true
            cleanup()
            if (activeStream) {
              try {
                activeStream.destroy()
              } catch {
                // Ignore destroy errors.
              }
              resolve({
                exitCode: null,
                ...snapshot(),
                timedOut,
                remoteStarted: true,
                ...(!timedOut ? { disconnectedAfterLaunch: true } : {}),
              })
            } else {
              reject(new Error(`SSH connection to "${options.server.alias}" closed unexpectedly.`))
            }
          }, 100)
          leafCloseFallbackTimer.unref?.()
        }

        const timer = setTimeout(() => {
          if (done) return
          timedOut = true
          if (activeStream) {
            try {
              activeStream.close()
            } catch {
              // Ignore close errors.
            }
          }
          // Guard against half-open connections where stream.close() never emits 'close', or
          // where channel open / exec request itself stalled before a stream was returned.
          destroyFallbackTimer = setTimeout(() => {
            if (done) return
            done = true
            cleanup()
            if (activeStream) {
              try {
                activeStream.destroy()
              } catch {
                // Ignore destroy errors.
              }
            }
            resolve({
              exitCode: null,
              ...snapshot(),
              timedOut: true,
              remoteStarted: activeStream !== null,
            })
          }, 250)
          destroyFallbackTimer.unref?.()
        }, timeoutMs)

        options.signal?.addEventListener('abort', onAbort, { once: true })
        pooled.leaf.once('close', onLeafClose)

        try {
          pooled.leaf.exec(fullCommand, { pty: false }, (err, stream) => {
            if (done) {
              if (!err && stream) {
                try {
                  stream.close()
                } catch {
                  // Ignore close errors on already-settled exec.
                }
              }
              return
            }
            if (err) {
              done = true
              cleanup()
              if (options.signal?.aborted) {
                reject(new SshExecAbortedError({ remoteStarted: false }))
              } else {
                reject(err)
              }
              return
            }
            activeStream = stream
            if (options.signal?.aborted) {
              onAbort()
              return
            }
            // Close stdin immediately so commands never hang waiting for interactive password prompts.
            stream.end()
            this.trackStream(options.sessionId, stream, surviveTurnEnd)

            stream.on('data', (chunk: Buffer) => {
              const next = appendBounded(
                stdoutChunks,
                stdoutBytes,
                chunk,
                MAX_SSH_EXEC_OUTPUT_BYTES,
              )
              stdoutBytes = next.bytes
              if (next.truncated) truncated = true
            })
            stream.stderr.on('data', (chunk: Buffer) => {
              const next = appendBounded(
                stderrChunks,
                stderrBytes,
                chunk,
                MAX_SSH_EXEC_OUTPUT_BYTES,
              )
              stderrBytes = next.bytes
              if (next.truncated) truncated = true
            })
            stream.on('error', (streamErr: Error) => {
              if (done) return
              done = true
              cleanup()
              resolve({
                exitCode: null,
                ...snapshot(),
                timedOut,
                remoteStarted: true,
                ...(!timedOut ? { disconnectedAfterLaunch: true } : {}),
                transportError: streamErr.message,
              })
            })
            stream.once('close', (code: number | null, signalName?: string) => {
              if (done) return
              done = true
              cleanup()
              const exitCode = timedOut ? null : (code ?? null)
              const disconnectedAfterLaunch = !timedOut && exitCode === null && !signalName
              resolve({
                exitCode,
                ...(signalName ? { signal: signalName } : {}),
                ...snapshot(),
                timedOut,
                remoteStarted: true,
                ...(disconnectedAfterLaunch ? { disconnectedAfterLaunch: true } : {}),
              })
            })
          })
        } catch (syncErr) {
          if (!done) {
            done = true
            cleanup()
            reject(syncErr)
          }
        }
      })
    } finally {
      if (surviveTurnEnd) this.markExecHold(pooled, -1)
      this.markBusy(pooled, -1)
    }
  }

  /** Reads a remote text file (or its tail) over SFTP (ssh2) or exec (system ssh) with strict caps. */
  async readFile(options: {
    sessionId: string
    server: ManagedSshServer
    allServers: readonly ManagedSshServer[]
    credentials: readonly SshCredentialMeta[]
    secrets: SshSecretsPush
    remotePath: string
    tailLines?: number
    maxBytes?: number
    signIn?: SshSignIn
  }): Promise<SshReadFileOutput> {
    if (serverSignInMode(options.server) === 'ssh_config') {
      return this.systemTransport.readFile(options)
    }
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
      { holdBusy: true, signIn: options.signIn },
    )

    try {
      if (!this.isConnectionActive(pooled)) {
        throw new Error(
          `SSH connection to "${options.server.alias}" closed before reading "${options.remotePath}".`,
        )
      }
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

  private acquire(
    sessionId: string,
    server: ManagedSshServer,
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
    options?: {
      holdBusy?: boolean
      holdExec?: boolean
      holdForward?: boolean
      signal?: AbortSignal
      /** Used only when this call opens the connection; calls that join it share its sign-in. */
      signIn?: SshSignIn
    },
  ): Promise<PooledConnection> {
    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(new SshExecAbortedError({ remoteStarted: false }))
    }

    const holdBusy = options?.holdBusy === true
    const holdExec = options?.holdExec === true
    const holdForward = options?.holdForward === true
    const key = this.poolKey(sessionId, server.id)

    const existing = this.connections.get(key)
    if (existing && !existing.tornDown) {
      if (holdBusy) this.markBusy(existing, 1)
      if (holdExec) this.markExecHold(existing, 1)
      if (holdForward) this.markForwardHold(existing, 1)
      if (!holdBusy && !holdExec && !holdForward && existing.idleTimer) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = null
      }
      return Promise.resolve(existing)
    }

    let pending = this.connecting.get(key)
    if (pending && !pending.revoked && !pending.settled) {
      pending.waiters++
      if (holdBusy) pending.busyHolds++
      if (holdExec) pending.execHolds++
      if (holdForward) pending.forwardHolds++
    } else {
      const created: PendingConnection = {
        key,
        sessionId,
        serverId: server.id,
        alias: server.alias,
        hopServerIds: collectHopServerIds(server, allServers),
        waiters: 1,
        busyHolds: holdBusy ? 1 : 0,
        forwardHolds: holdForward ? 1 : 0,
        execHolds: holdExec ? 1 : 0,
        revoked: false,
        settled: false,
        abortController: new AbortController(),
        promise: Promise.resolve() as unknown as Promise<PooledConnection>,
      }
      this.connecting.set(key, created)
      created.promise = this.openPooled(
        created,
        server,
        allServers,
        credentials,
        secrets,
        options?.signIn,
      )
      // Suppress unhandledRejection when every caller detaches via AbortSignal before settlement.
      created.promise.catch(() => {})
      pending = created
    }

    if (!signal) {
      return pending.promise
    }

    const releaseEntryHolds = (conn: PooledConnection): void => {
      if (holdForward) this.markForwardHold(conn, -1)
      if (holdExec) this.markExecHold(conn, -1)
      if (holdBusy) this.markBusy(conn, -1)
      if (!holdBusy && !holdExec && !holdForward) {
        this.scheduleIdleIfUnused(conn)
      }
    }

    const activePending = pending
    return new Promise<PooledConnection>((resolve, reject) => {
      let done = false
      const onAbort = (): void => {
        if (done) return
        done = true
        if (!activePending.settled) {
          activePending.waiters = Math.max(0, activePending.waiters - 1)
          if (holdBusy) activePending.busyHolds = Math.max(0, activePending.busyHolds - 1)
          if (holdExec) activePending.execHolds = Math.max(0, activePending.execHolds - 1)
          if (holdForward) {
            activePending.forwardHolds = Math.max(0, activePending.forwardHolds - 1)
          }
          if (activePending.waiters === 0) {
            this.cancelPendingConnection(activePending)
          }
        } else {
          void activePending.promise.then(
            (conn) => releaseEntryHolds(conn),
            () => {},
          )
        }
        reject(new SshExecAbortedError({ remoteStarted: false }))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      activePending.promise.then(
        (conn) => {
          signal.removeEventListener('abort', onAbort)
          if (done) return
          done = true
          if (signal.aborted) {
            releaseEntryHolds(conn)
            reject(new SshExecAbortedError({ remoteStarted: false }))
            return
          }
          resolve(conn)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          if (done) return
          done = true
          if (signal.aborted) {
            reject(new SshExecAbortedError({ remoteStarted: false }))
            return
          }
          reject(err)
        },
      )
    })
  }

  private async openPooled(
    pending: PendingConnection,
    server: ManagedSshServer,
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
    signIn?: SshSignIn,
  ): Promise<PooledConnection> {
    const signal = pending.abortController.signal
    const flow = signIn?.(server.alias)
    const opened: Client[] = []
    let sock: Duplex | undefined
    let hopClosedDuringSetup = false

    const destroyOpened = (): void => {
      if (sock && !sock.destroyed) {
        try {
          sock.destroy()
        } catch {
          // Ignore jump stream teardown errors.
        }
      }
      sock = undefined
      for (let i = opened.length - 1; i >= 0; i--) {
        try {
          opened[i]!.destroy()
        } catch {
          // Ignore teardown errors.
        }
      }
      opened.length = 0
    }

    const assertNotRevoked = (): void => {
      if (pending.revoked || signal.aborted || this.connecting.get(pending.key) !== pending) {
        throw new PoolConnectionRevokedError(pending.alias)
      }
    }

    signal.addEventListener('abort', destroyOpened, { once: true })

    try {
      assertNotRevoked()
      const serversById = new Map(allServers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
      const credsById = new Map(credentials.filter((c) => !c.deletedAt).map((c) => [c.id, c]))
      const chain = resolveHopChain(server, serversById)

      for (let i = 0; i < chain.length; i++) {
        assertNotRevoked()
        const hop = chain[i]!
        if (!hop.hostKey) {
          throw new SshUnverifiedHostError(hop)
        }
        const auth = await resolveAuth(hop, credsById, secrets, signal)
        if (pending.revoked || signal.aborted || this.connecting.get(pending.key) !== pending) {
          auth.agent?.detach(true)
          throw new PoolConnectionRevokedError(pending.alias)
        }
        const hopSock = sock
        sock = undefined
        const conn = await connectSingleHop(hop, auth, {
          sock: hopSock,
          requireVerified: true,
          signal,
          ...(flow ? { signIn: { flow, target: server } } : {}),
        })
        opened.push(conn.client)
        conn.client.once('close', () => {
          hopClosedDuringSetup = true
        })
        assertNotRevoked()
        if (i < chain.length - 1) {
          const nextHop = chain[i + 1]!
          sock = await openForwardStream(conn.client, nextHop.host, nextHop.port, {
            signal,
            alias: pending.alias,
          })
          assertNotRevoked()
        }
      }

      assertNotRevoked()
      if (hopClosedDuringSetup) {
        throw new Error(`SSH connection to "${server.alias}" closed during handshake.`)
      }

      const existing = this.connections.get(pending.key)
      if (existing && !existing.tornDown) {
        existing.inFlight += pending.busyHolds
        existing.forwardHolds += pending.forwardHolds
        existing.execHolds += pending.execHolds
        pending.settled = true
        destroyOpened()
        this.scheduleIdleIfUnused(existing)
        return existing
      }

      const clients = [...opened]
      const leaf = clients[clients.length - 1]!
      const entry: PooledConnection = {
        key: pending.key,
        sessionId: pending.sessionId,
        serverId: server.id,
        hopServerIds: pending.hopServerIds,
        clients,
        leaf,
        idleTimer: null,
        inFlight: pending.busyHolds,
        forwardHolds: pending.forwardHolds,
        execHolds: pending.execHolds,
        signedIn: flow?.answered === true,
        onTeardown: new Set(),
        tornDown: false,
      }
      // Listen for close on any hop in the jump chain to clean up the pool entry and tunnels.
      for (const hopClient of clients) {
        hopClient.once('close', () => {
          if (this.connections.get(pending.key) === entry) {
            this.teardownEntry(pending.key, entry)
          }
        })
      }
      this.connections.set(pending.key, entry)
      pending.settled = true
      flow?.end('done')
      this.scheduleIdleIfUnused(entry)
      return entry
    } catch (error) {
      destroyOpened()
      throw error
    } finally {
      flow?.end('closed')
      pending.settled = true
      signal.removeEventListener('abort', destroyOpened)
      if (this.connecting.get(pending.key) === pending) {
        this.connecting.delete(pending.key)
      }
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
      entry.execHolds === 0 &&
      this.connections.get(entry.key) === entry
    ) {
      entry.idleTimer = setTimeout(
        () => {
          if (
            !entry.tornDown &&
            entry.inFlight === 0 &&
            entry.forwardHolds === 0 &&
            entry.execHolds === 0 &&
            this.connections.get(entry.key) === entry
          ) {
            this.teardownEntry(entry.key, entry)
          }
        },
        entry.signedIn ? SIGNED_IN_IDLE_CLOSE_MS : IDLE_CLOSE_MS,
      )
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

  private markExecHold(entry: PooledConnection, delta: 1 | -1): void {
    entry.execHolds = Math.max(0, entry.execHolds + delta)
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

  private trackStream(sessionId: string, stream: ClientChannel, surviveTurnEnd = false): void {
    let streams = this.activeStreams.get(sessionId)
    if (!streams) {
      streams = new Map()
      this.activeStreams.set(sessionId, streams)
    }
    streams.set(stream, surviveTurnEnd)
  }

  private untrackStream(sessionId: string, stream: ClientChannel): void {
    const streams = this.activeStreams.get(sessionId)
    if (!streams) return
    streams.delete(stream)
    if (streams.size === 0) this.activeStreams.delete(sessionId)
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
