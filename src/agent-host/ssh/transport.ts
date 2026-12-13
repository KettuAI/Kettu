// Transport interface, shared errors, output helpers, and SSH failure/OS classifiers shared by
// the pure-JS ssh2 transport and the system-ssh transport for Managed SSH Servers.

import type { Duplex } from 'node:stream'
import type {
  ManagedSshServer,
  SshAuthFailureReason,
  SshCredentialMeta,
  SshRemoteOsFamily,
  SshSecretsPush,
  SshTestResult,
} from '@shared/ssh-vault'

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
}

export interface SshExecRequest extends SshTransportContext {
  command: string
  cwd?: string
  timeoutSec?: number
  signal?: AbortSignal
}

export interface SshReadFileRequest extends SshTransportContext {
  remotePath: string
  tailLines?: number
  maxBytes?: number
}

/** Unified transport contract implemented by both ssh2 and system-ssh backends. */
export interface SshTransport {
  exec(options: SshExecRequest): Promise<SshExecOutput>
  readFile(options: SshReadFileRequest): Promise<SshReadFileOutput>
  acquireForForward(options: SshTransportContext): Promise<SshForwardClientLease>
  probe(
    server: ManagedSshServer,
    allServers: readonly ManagedSshServer[],
    credentials: readonly SshCredentialMeta[],
    secrets: SshSecretsPush,
  ): Promise<SshTestResult>
  disconnectSession(sessionId: string, options?: { keepHeld?: boolean }): number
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
export function classifyAuthFailureReason(message: string): SshAuthFailureReason {
  if (/No credential bound|Credential for server .+ was not found/i.test(message)) {
    return 'no_credential'
  }
  if (/Too many authentication failures/i.test(message)) {
    return 'too_many_failures'
  }
  if (
    /Permission denied \([^)]*(?:password|keyboard-interactive)[^)]*\)/i.test(message) ||
    /No more authentication methods to try/i.test(message)
  ) {
    return 'password_required'
  }
  if (/Permission denied \(publickey\)/i.test(message)) {
    return 'publickey_rejected'
  }
  return 'other'
}

/** Returns true when an ssh2 error represents an authentication failure rather than a network outage. */
export function isSsh2AuthError(error: Error & { level?: string }): boolean {
  if (error.level === 'client-authentication' || error.level === 'agent') return true
  return /All configured authentication methods failed|No credential bound|Credential for server .+ was not found|missing from the secret store|SSH agent|Pinned public key/i.test(
    error.message,
  )
}
