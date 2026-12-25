// Transport interface, shared errors, output helpers, and SSH failure/OS classifiers shared by
// the pure-JS ssh2 transport and the system-ssh transport for Managed SSH Servers.

import type { Duplex } from 'node:stream'
import {
  classifySshProbeError,
  isSshCredentialErrorCode,
  type ManagedSshServer,
  type SshAuthFailureReason,
  type SshCredentialMeta,
  type SshRemoteOsFamily,
  type SshSecretsPush,
  type SshTestResult,
} from '@shared/ssh-vault'
import type { SshSignIn, SshSignInError } from './sign-in'

/** What a check reports when the user's part of a sign-in was not completed. */
export function signInFailedResult(
  error: SshSignInError,
): Pick<SshTestResult, 'status' | 'authReason' | 'errorCode' | 'error'> {
  return {
    status: 'auth_failed',
    authReason: 'other',
    errorCode: error.reason === 'rejected' ? 'sign_in_rejected' : 'sign_in_needed',
    error: `The sign-in the server asked the user for was not completed (${error.reason}).`,
  }
}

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

export class SshExecAbortedError extends Error {
  readonly remoteStarted: boolean
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly durationMs: number

  constructor(options: {
    remoteStarted: boolean
    alias?: string
    stdout?: string
    stderr?: string
    truncated?: boolean
    durationMs?: number
    message?: string
  }) {
    const defaultMessage = options.remoteStarted
      ? `SSH execution waiting was aborted after the command had already started${options.alias ? ` on ${options.alias}` : ''}. The remote command may still be running; check remote process and lock state before retrying.`
      : 'SSH execution was cancelled before starting on the remote host.'
    super(options.message ?? defaultMessage)
    this.name = 'SshExecAbortedError'
    this.remoteStarted = options.remoteStarted
    this.stdout = options.stdout ?? ''
    this.stderr = options.stderr ?? ''
    this.truncated = options.truncated ?? false
    this.durationMs = options.durationMs ?? 0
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
  /** True once the remote command channel or SSH client process was started. */
  remoteStarted?: boolean
  /** True when the SSH channel or connection closed after launch without a confirmed remote exit. */
  disconnectedAfterLaunch?: boolean
  /** Optional transport error detail when disconnected after launch. */
  transportError?: string
}

export interface SshReadFileOutput {
  content: string
  totalBytes: number
  linesReturned: number
  truncated: boolean
}

/** Bidirectional tunneled stream opened by a transport for a local port forward. */
export interface SshForwardStream extends Duplex {
  close?(): void
}

/** Transport-agnostic lease held by a local 127.0.0.1 TCP port forward tunnel. */
export interface SshForwardClientLease {
  readonly sessionId: string
  readonly serverId: string
  /** Opens a bidirectional stream to `remoteHost:remotePort` on the remote server. */
  openForwardStream(
    srcIp: string,
    srcPort: number,
    remoteHost: string,
    remotePort: number,
    callback: (err: Error | undefined, stream?: SshForwardStream) => void,
  ): void
  /** Returns whether the underlying SSH connection or control master is already closed. */
  isClosed(): boolean
  /** Subscribes to underlying connection disconnect/teardown (fires at most once). */
  onDisconnect(listener: () => void): () => void
  /** Releases this tunnel's hold on the underlying connection (idempotent). */
  release(): void
}

export interface SshTransportContext {
  sessionId: string
  server: ManagedSshServer
  allServers: readonly ManagedSshServer[]
  credentials: readonly SshCredentialMeta[]
  secrets: SshSecretsPush
  /** Starts the user's part of a sign-in when the server asks for more than what is saved. */
  signIn?: SshSignIn
}

export interface SshExecRequest extends SshTransportContext {
  command: string
  cwd?: string
  timeoutSec?: number
  signal?: AbortSignal
  /** Keeps the underlying SSH connection and exec stream alive across normal turn ends. */
  surviveTurnEnd?: boolean
}

export interface SshReadFileRequest extends SshTransportContext {
  remotePath: string
  tailLines?: number
  maxBytes?: number
}

export interface SshDisconnectOptions {
  /** Keeps what outlives a turn: forwards, approved commands, and signed-in connections. */
  keepHeld?: boolean
  /** With `keepHeld`, closes the connections the user signed in to as well. */
  closeSignedIn?: boolean
}

/** Unified transport contract implemented by both ssh2 and system-ssh backends. */
export interface SshTransport {
  exec(options: SshExecRequest): Promise<SshExecOutput>
  readFile(options: SshReadFileRequest): Promise<SshReadFileOutput>
  acquireForForward(options: SshTransportContext): Promise<SshForwardClientLease>
  probe(
    server: ManagedSshServer,
    options?: { signal?: AbortSignal; signIn?: SshSignIn },
  ): Promise<SshTestResult>
  disconnectSession(sessionId: string, options?: SshDisconnectOptions): number
  disconnectServers(sessionId: string, serverIds: readonly string[]): number
  disconnectServersAcrossSessions(serverIds: readonly string[]): number
  disconnectAll(): number
}

export function appendBounded(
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
export function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

const OS_MARK = '__KETTU_OS__='

/**
 * Lightweight, POSIX-portable command that prints the remote OS kernel name and pretty distro
 * label without requiring elevated privileges or non-POSIX tools.
 */
export const REMOTE_OS_PROBE_COMMAND =
  `sh -c 'os=$(uname -s 2>/dev/null || true); pretty=""; ` +
  `if [ "$os" = "Darwin" ]; then ver=$(sw_vers -productVersion 2>/dev/null || true); pretty="macOS\${ver:+ $ver}"; ` +
  `elif [ -r /etc/os-release ]; then pretty=$(sed -n "s/^PRETTY_NAME=//p" /etc/os-release 2>/dev/null | head -n 1 | tr -d "\\042\\047"); fi; ` +
  `printf "${OS_MARK}%s|%s\\n" "$os" "$pretty"'`

export interface ParsedRemoteOs {
  osFamily: SshRemoteOsFamily
  osLabel?: string
}

/** Shortens verbose distro names like `Ubuntu 24.04.1 LTS` to `Ubuntu 24.04`. */
function compactOsLabel(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\s+/g, ' ')
  if (!trimmed) return undefined
  const ubuntu = /^(Ubuntu \d+\.\d+)(?:\.\d+)?(?:\s+LTS)?$/i.exec(trimmed)
  if (ubuntu) return ubuntu[1]
  const debian = /^(Debian GNU\/Linux \d+)(?:\s+\([^)]+\))?$/i.exec(trimmed)
  if (debian) return debian[1]!.replace(/^Debian GNU\/Linux/i, 'Debian')
  return trimmed.slice(0, 48)
}

/** Parses `REMOTE_OS_PROBE_COMMAND` output (with Windows fallback detection from stderr). */
export function parseRemoteOsOutput(stdout: string, stderr = ''): ParsedRemoteOs | null {
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const idx = line.indexOf(OS_MARK)
    if (idx < 0) continue
    const rest = line.slice(idx + OS_MARK.length)
    const pipe = rest.indexOf('|')
    const kernel = (pipe >= 0 ? rest.slice(0, pipe) : rest).trim()
    const prettyRaw = pipe >= 0 ? rest.slice(pipe + 1).trim() : ''
    const lower = kernel.toLowerCase()
    if (lower === 'linux') {
      return { osFamily: 'linux', osLabel: compactOsLabel(prettyRaw) ?? 'Linux' }
    }
    if (lower === 'darwin') {
      return { osFamily: 'darwin', osLabel: compactOsLabel(prettyRaw) ?? 'macOS' }
    }
    if (lower.startsWith('mingw') || lower.startsWith('msys') || lower.startsWith('cygwin')) {
      return { osFamily: 'windows', osLabel: 'Windows' }
    }
    if (kernel) {
      return { osFamily: 'other', osLabel: compactOsLabel(prettyRaw) ?? kernel }
    }
  }
  if (/'sh' is not recognized|is not recognized as an internal or external command/i.test(stderr)) {
    return { osFamily: 'windows', osLabel: 'Windows' }
  }
  return null
}

const GIT_ONLY_BANNER_PATTERNS: readonly RegExp[] = [
  /successfully authenticated,?\s+but\s+.+\s+does not provide shell access/i,
  /Welcome to GitLab, @/i,
  /Disallowed command/i,
  /authenticated via ssh key\.\s*You can use git to connect/i,
  /Shell access is disabled/i,
  /interactive git shell is not enabled/i,
  /Hi [^!\n]+! You've successfully authenticated, but Gitea does not provide shell access/i,
]

/** Returns true when a server responded with a Git-hosting banner refusing shell execution. */
export function isGitOnlySshBanner(output: string): boolean {
  return GIT_ONLY_BANNER_PATTERNS.some((pattern) => pattern.test(output))
}

/** Extracts a concise human-readable unreachable cause from `ssh` or `ssh2` error text. */
export function classifyUnreachableCause(message: string): string {
  if (/timed out|ETIMEDOUT|timeout/i.test(message)) return 'timed out'
  if (/Connection refused|ECONNREFUSED/i.test(message)) return 'connection refused'
  if (
    /Could not resolve hostname|Temporary failure in name resolution|Name or service not known|nodename nor servname|ENOTFOUND|EAI_AGAIN/i.test(
      message,
    )
  ) {
    return 'host not found'
  }
  if (/No route to host|EHOSTUNREACH/i.test(message)) return 'no route to host'
  if (/Network is unreachable|ENETUNREACH/i.test(message)) return 'network unreachable'
  if (/ProxyCommand|stdio forwarding failed/i.test(message)) return 'jump host failed'
  if (
    /Connection reset|Connection closed|kex_exchange_identification|ssh_exchange_identification|banner exchange|ECONNRESET/i.test(
      message,
    )
  ) {
    return 'connection closed'
  }
  return 'unreachable'
}

/** Classifies why SSH authentication failed from OpenSSH stderr or ssh2 error messages. */
export function classifyAuthFailureReason(
  message: string,
  errnoCode?: string,
): SshAuthFailureReason {
  const code = classifySshProbeError(message, { errnoCode, status: 'auth_failed' })
  switch (code) {
    case 'no_credential':
    case 'too_many_failures':
    case 'password_required':
    case 'publickey_rejected':
    case 'unsupported_key_format':
    case 'key_file_missing':
    case 'key_file_unreadable':
    case 'passphrase_required':
    case 'passphrase_invalid':
    case 'agent_unavailable':
      return code
    default:
      return 'other'
  }
}

/** Returns true when an ssh2 error represents a credential or auth failure rather than a network outage. */
export function isSsh2AuthError(error: Error & { level?: string; code?: string }): boolean {
  if (error.level === 'client-authentication' || error.level === 'agent') return true
  const classified = classifySshProbeError(error.message, { errnoCode: error.code })
  return isSshCredentialErrorCode(classified)
}

/**
 * Wraps `command` to run in `cwd` inside a subshell, ending `command` with a newline before `)`
 * so a trailing here-document terminator or `#` comment cannot swallow the closing parenthesis.
 */
export function wrapSshCommandWithCwd(command: string, cwd?: string): string {
  if (!cwd) return command
  const quoted = `'${cwd.replace(/'/g, `'\\''`)}'`
  const newline = command.endsWith('\n') ? '' : '\n'
  return `cd ${quoted} && (${command}${newline})`
}
