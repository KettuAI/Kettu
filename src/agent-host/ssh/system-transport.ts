// System-ssh transport for Managed SSH Servers configured with `signIn: 'ssh_config'`.
// Drives the system `ssh` binary with BatchMode=yes so the user's ~/.ssh/config, keys, agent,
// ProxyJump/ProxyCommand, Include, and known_hosts apply identically to a terminal.
// On macOS and Linux, connections are reused per (sessionId, serverId) via a Kettu-owned
// ControlMaster socket in a private short directory (< 80 bytes to clear the ~104-byte Unix
// socket path limit) and torn down immediately on session stop, lease revoke, server removal,
// or master toggle off. On Windows, each command opens its own connection.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { Duplex } from 'node:stream'
import {
  classifySshProbeError,
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  isSshCredentialErrorCode,
  MAX_SSH_EXEC_OUTPUT_BYTES,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  sanitizeSshRawError,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshTestResult,
} from '@shared/ssh-vault'
import {
  customSshConfigArgs,
  defaultSshConfigFile,
  isGitOnlySshHost,
  resolveSshConfigAlias,
  type Resolve,
  type ResolvedSshConfig,
} from '../../main/ssh-config'
import {
  buildEffectiveKnownHostsFiles,
  defaultUserKnownHostsFiles,
  evaluateKnownHostsTrust,
  formatKnownHostsHostPattern,
  formatUserKnownHostsOption,
  matchKnownHostsPattern,
  parseKnownHostsText,
  shortenHomePath,
  sshKnownHostsFile,
} from '../../main/ssh-known-hosts'
import { writeFileAtomic } from '../../main/json-file'
import { CLOSE_GRACE_MS } from '../../remote-host/limits'
import {
  lastLines,
  OPTIONS as SSH_BASE_OPTIONS,
  sshProblem,
  SYSTEM_SSH,
  type SshProgram,
} from '../../remote-host/ssh'
import { quotePosix } from '../quote'
import { SshSignInError, type SshSignIn } from './sign-in'
import {
  asksForUser,
  hopConfig,
  namesQuestions,
  openMaster,
  proxyEnded,
  SshMasterFailedError,
  withPrivateDir,
  type SshMaster,
} from './system-sign-in'
import {
  appendBounded,
  classifyAuthFailureReason,
  classifyUnreachableCause,
  isGitOnlySshBanner,
  looksBinary,
  signInFailedResult,
  parseRemoteOsOutput,
  REMOTE_OS_PROBE_COMMAND,
  SshExecAbortedError,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
  type SshDisconnectOptions,
  type SshExecOutput,
  type SshExecRequest,
  type SshForwardClientLease,
  type SshForwardStream,
  type SshReadFileOutput,
  type SshReadFileRequest,
  type SshTransport,
  type SshTransportContext,
} from './transport'

const CONTROL_PERSIST_SEC = 120
const IDLE_CLOSE_MS = CONTROL_PERSIST_SEC * 1000
/** For a connection the user signed in to, which would need them again. */
const SIGNED_IN_IDLE_CLOSE_MS = 30 * 60_000
const PROBE_TIMEOUT_MS = 20_000
const SYSTEM_SSH_CONFIG = '/etc/ssh/ssh_config'
const CONTROL_EXIT_TIMEOUT_MS = 3_000
const MASTER_FD_GRACE_MS = 250
const MAX_UNIX_CONTROL_PATH_BYTES = 84
const READ_FILE_SIZE_PREFIX = '__KETTU_SIZE__='
const READ_FILE_ERR_PREFIX = '__KETTU_ERR__:'

interface SystemControlEntry {
  key: string
  sessionId: string
  serverId: string
  alias: string
  controlPath: string | null
  activeChildren: Set<ChildProcess>
  inFlight: number
  forwardHolds: number
  execHolds: number
  /** The connection the user signed in to, which this entry's commands share. */
  master: SshMaster | null
  signingIn: SigningIn | null
  /** The last sign-in that failed; commands that were already on their way share it. */
  signInFailure: { at: number; error: Error } | null
  onTeardown: Set<() => void>
  idleTimer: NodeJS.Timeout | null
  tornDown: boolean
}

interface SigningIn {
  promise: Promise<void>
  waiters: number
  abort: AbortController
}

/** What a sign-in needs to know of the server and the command line it stands in for. */
interface SignInTarget {
  server: ManagedSshServer
  resolved: ResolvedSshConfig | null
  /** Host key options and the like, which stay as strict as without a sign-in. */
  hostArgs: string[]
}

interface PendingControlEntry {
  key: string
  sessionId: string
  serverId: string
  alias: string
  busyHolds: number
  execHolds: number
  revoked: boolean
  promise: Promise<SystemControlEntry>
}

class ControlEntryRevokedError extends Error {
  constructor(alias: string) {
    super(`SSH connection to "${alias}" was closed before initialization completed.`)
    this.name = 'ControlEntryRevokedError'
  }
}

export interface SystemSshTransportOptions {
  dataPath?: string
  knownHostsFile?: string
  controlDir?: string
  program?: SshProgram
  resolve?: Resolve
  home?: string
  platform?: NodeJS.Platform
  controlPersistSec?: number
}

interface RawRunResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: string
  truncated: boolean
  timedOut: boolean
  spawned: boolean
  aborted: boolean
  killedByTeardown: boolean
  spawnError?: NodeJS.ErrnoException
}

interface RunOptions {
  entry: SystemControlEntry | null
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  signal?: AbortSignal
}

const isBatchMode = (option: string, next: string | undefined): boolean =>
  option.startsWith('BatchMode=') || (option === '-o' && next?.startsWith('BatchMode=') === true)

function signInTarget(
  server: ManagedSshServer,
  info: { resolved: ResolvedSshConfig | null },
  kh: { userKnownHostsFiles: string[] },
): SignInTarget {
  return {
    server,
    resolved: info.resolved,
    hostArgs: [
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
    ],
  }
}

const POST_LAUNCH_DISCONNECT_RE =
  /client_loop:\s*send disconnect|Broken pipe|Connection to .+ closed by remote host|Shared connection to .+ closed/i

/** Extracts an OpenSSH `SHA256:...` fingerprint printed in stderr when available. */
function extractStderrFingerprint(stderr: string): string | undefined {
  const match = /SHA256:[A-Za-z0-9+/]{40,46}/.exec(stderr)
  return match?.[0]
}

/** Builds a POSIX-safe remote read command that never passes `remotePath` as an option flag. */
export function buildRemoteReadFileCommand(
  remotePath: string,
  mode: 'head' | 'tail',
  maxBytes: number,
): string {
  const quotedPath = quotePosix(remotePath)
  const script =
    'p=$1; ' +
    `[ -e "$p" ] || { echo "${READ_FILE_ERR_PREFIX}ENOENT" >&2; exit 2; }; ` +
    `[ -f "$p" ] || { echo "${READ_FILE_ERR_PREFIX}EISDIR" >&2; exit 2; }; ` +
    `[ -r "$p" ] || { echo "${READ_FILE_ERR_PREFIX}EACCES" >&2; exit 2; }; ` +
    'sz=$(wc -c < "$p" | tr -d "[:space:]"); ' +
    `printf "${READ_FILE_SIZE_PREFIX}%s\\n" "$sz"; ` +
    'if [ "$2" = "tail" ]; then tail -c "$3" < "$p"; else head -c "$3" < "$p"; fi'
  return `sh -c ${quotePosix(script)} _ ${quotedPath} ${mode} ${maxBytes}`
}

/** Formats host:port for OpenSSH `-W`, bracketing IPv6 literals like `::1`. */
function formatForwardTarget(remoteHost: string, remotePort: number): string {
  const bare =
    remoteHost.startsWith('[') && remoteHost.endsWith(']') ? remoteHost.slice(1, -1) : remoteHost
  return bare.includes(':') ? `[${bare}]:${remotePort}` : `${bare}:${remotePort}`
}

export class SystemSshTransport implements SshTransport {
  private readonly program: SshProgram
  private readonly resolveFn?: Resolve
  private readonly home: string
  private readonly platform: NodeJS.Platform
  private readonly knownHostsFile: string
  private readonly explicitControlDir?: string
  private readonly controlPersistSec: number
  private readonly instanceId = randomBytes(4).toString('hex')
  private nextControlSeq = 0
  private readonly fallbackControlDirs = new Map<string, string>()
  private readonly entries = new Map<string, SystemControlEntry>()
  private readonly creatingEntries = new Map<string, PendingControlEntry>()
  private readonly pendingExits = new Set<Promise<void>>()
  private readonly teardownKilled = new WeakSet<ChildProcess>()
  private controlDirPromise: Promise<string> | null = null
  private sshVersion: Promise<string> | null = null
  /** Servers behind a jump host that asks the user, by id. */
  private readonly askingJumps = new Set<string>()

  constructor(options: SystemSshTransportOptions = {}) {
    this.program = options.program ?? SYSTEM_SSH
    this.resolveFn = options.resolve
    this.home = options.home ?? homedir()
    this.platform = options.platform ?? process.platform
    this.controlPersistSec = options.controlPersistSec ?? CONTROL_PERSIST_SEC
    this.explicitControlDir = options.controlDir
    this.knownHostsFile =
      options.knownHostsFile ??
      (options.dataPath
        ? sshKnownHostsFile(options.dataPath)
        : path.join(this.home, '.kettu', 'ssh-known-hosts'))
  }

  private get supportsControlMaster(): boolean {
    return this.platform !== 'win32'
  }

  private poolKey(sessionId: string, serverId: string): string {
    return `${sessionId}\0${serverId}`
  }

  private configArgs(): string[] {
    if (this.program.command !== 'ssh') return []
    return customSshConfigArgs(this.home, this.platform)
  }

  /** Creates or verifies a private `0700` short directory for Unix ControlMaster sockets. */
  private ensureControlDir(): Promise<string> {
    if (this.controlDirPromise) return this.controlDirPromise
    this.controlDirPromise = this.initControlDir().catch((error) => {
      this.controlDirPromise = null
      throw error
    })
    return this.controlDirPromise
  }

  private async initControlDir(): Promise<string> {
    if (this.explicitControlDir) {
      await mkdir(this.explicitControlDir, { recursive: true, mode: 0o700 })
      if (this.platform !== 'win32') await chmod(this.explicitControlDir, 0o700).catch(() => {})
      return this.explicitControlDir
    }
    if (this.platform === 'win32') {
      const dir = path.join(path.dirname(this.knownHostsFile), 'ssh-rt')
      await mkdir(dir, { recursive: true })
      return dir
    }

    const uid = process.getuid?.() ?? 0
    const xdg = process.env.XDG_RUNTIME_DIR?.trim()
    const preferred =
      this.platform === 'linux' && xdg && xdg.length <= 44
        ? path.join(xdg, 'kt-ssh')
        : `/tmp/kt-ssh-${uid}`

    try {
      await mkdir(preferred, { recursive: true, mode: 0o700 })
      const st = await lstat(preferred)
      const ownedByUs = typeof process.getuid !== 'function' || st.uid === uid
      if (!st.isSymbolicLink() && st.isDirectory() && ownedByUs) {
        if ((st.mode & 0o077) !== 0) await chmod(preferred, 0o700)
        return preferred
      }
    } catch {
      // Fall back to a freshly created 0700 temp directory below.
    }

    const fallback = await mkdtemp('/tmp/ks-')
    await chmod(fallback, 0o700).catch(() => {})
    return fallback
  }

  /** Builds a unique short (< 84 byte) Unix socket path for one control entry. */
  private async controlSocketPath(sessionId: string, serverId: string): Promise<string | null> {
    if (!this.supportsControlMaster) return null
    const dir = await this.ensureControlDir()
    const seq = (++this.nextControlSeq).toString(36)
    const nonce = randomBytes(4).toString('hex')
    const digest = createHash('sha256')
      .update(`${this.instanceId}\0${seq}\0${nonce}\0${sessionId}\0${serverId}`)
      .digest('hex')
      .slice(0, Math.max(8, 13 - seq.length))
    const fileName = `s-${digest}-${seq}`
    const sockPath = path.join(dir, fileName)
    if (Buffer.byteLength(sockPath, 'utf8') > MAX_UNIX_CONTROL_PATH_BYTES) {
      // Fall back to a shorter /tmp dir if a custom controlDir exceeded the sun_path budget.
      const shortDir = await mkdtemp('/tmp/ks-')
      await chmod(shortDir, 0o700).catch(() => {})
      const fallbackPath = path.join(shortDir, fileName)
      this.fallbackControlDirs.set(fallbackPath, shortDir)
      return fallbackPath
    }
    return sockPath
  }

  private async cleanupFallbackDir(controlPath: string | null): Promise<void> {
    if (!controlPath) return
    const fallbackDir = this.fallbackControlDirs.get(controlPath)
    if (!fallbackDir) return
    this.fallbackControlDirs.delete(controlPath)
    await rmdir(fallbackDir).catch(() => {})
  }

  private isEntryActive(entry: SystemControlEntry): boolean {
    return !entry.tornDown && this.entries.get(entry.key) === entry
  }

  private async ensureControlEntry(
    sessionId: string,
    server: ManagedSshServer,
    options?: { holdBusy?: boolean; holdExec?: boolean },
  ): Promise<SystemControlEntry> {
    const holdBusy = options?.holdBusy === true
    const holdExec = options?.holdExec === true
    const key = this.poolKey(sessionId, server.id)
    const existing = this.entries.get(key)
    if (existing && !existing.tornDown) {
      if (holdBusy) this.markBusy(existing, 1)
      if (holdExec) this.markExecHold(existing, 1)
      if (!holdBusy && !holdExec && existing.idleTimer) {
        clearTimeout(existing.idleTimer)
        existing.idleTimer = null
      }
      return existing
    }

    const inflight = this.creatingEntries.get(key)
    if (inflight && !inflight.revoked) {
      if (holdBusy) inflight.busyHolds++
      if (holdExec) inflight.execHolds++
      return inflight.promise
    }

    const pending: PendingControlEntry = {
      key,
      sessionId,
      serverId: server.id,
      alias: server.alias,
      busyHolds: holdBusy ? 1 : 0,
      execHolds: holdExec ? 1 : 0,
      revoked: false,
      promise: Promise.resolve() as unknown as Promise<SystemControlEntry>,
    }
    this.creatingEntries.set(key, pending)
    pending.promise = this.createControlEntry(pending)
    return pending.promise
  }

  private async createControlEntry(pending: PendingControlEntry): Promise<SystemControlEntry> {
    try {
      const controlPath = await this.controlSocketPath(pending.sessionId, pending.serverId)
      if (pending.revoked || this.creatingEntries.get(pending.key) !== pending) {
        await this.cleanupFallbackDir(controlPath)
        throw new ControlEntryRevokedError(pending.alias)
      }
      const existing = this.entries.get(pending.key)
      if (existing && !existing.tornDown) {
        await this.cleanupFallbackDir(controlPath)
        existing.inFlight += pending.busyHolds
        existing.execHolds += pending.execHolds
        this.scheduleIdleIfUnused(existing)
        return existing
      }
      const created: SystemControlEntry = {
        key: pending.key,
        sessionId: pending.sessionId,
        serverId: pending.serverId,
        alias: pending.alias,
        controlPath,
        activeChildren: new Set(),
        inFlight: pending.busyHolds,
        forwardHolds: 0,
        execHolds: pending.execHolds,
        master: null,
        signingIn: null,
        signInFailure: null,
        onTeardown: new Set(),
        idleTimer: null,
        tornDown: false,
      }
      this.entries.set(pending.key, created)
      this.scheduleIdleIfUnused(created)
      return created
    } finally {
      if (this.creatingEntries.get(pending.key) === pending) {
        this.creatingEntries.delete(pending.key)
      }
    }
  }

  private revokePendingEntries(predicate: (pending: PendingControlEntry) => boolean): void {
    for (const [key, pending] of [...this.creatingEntries.entries()]) {
      if (!predicate(pending)) continue
      pending.revoked = true
      if (this.creatingEntries.get(key) === pending) {
        this.creatingEntries.delete(key)
      }
    }
  }

  private prepareKnownHosts(
    info: { hostPattern: string; userFiles: string[]; globalFiles: string[] },
    runtimeDir: string,
  ): ReturnType<typeof buildEffectiveKnownHostsFiles> {
    return buildEffectiveKnownHostsFiles({
      hostPattern: info.hostPattern,
      userFiles: info.userFiles,
      globalFiles: info.globalFiles,
      kettuFile: this.knownHostsFile,
      runtimeDir,
    })
  }

  private controlArgsFor(entry: SystemControlEntry | null): string[] {
    if (!entry?.controlPath || !this.supportsControlMaster) {
      return ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
    }
    return [
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPath=${entry.controlPath}`,
      '-o',
      `ControlPersist=${this.controlPersistSec}s`,
    ]
  }

  private async resolveAliasInfo(server: ManagedSshServer): Promise<{
    resolved: ResolvedSshConfig | null
    hostPattern: string
    userFiles: string[]
    globalFiles: string[]
    missingSsh: boolean
  }> {
    const res = await resolveSshConfigAlias(server.alias, {
      resolve: this.resolveFn,
      home: this.home,
      platform: this.platform,
    })
    if (!res.ok) {
      return {
        resolved: null,
        hostPattern: formatKnownHostsHostPattern(server.host, server.port),
        userFiles: defaultUserKnownHostsFiles(this.home, this.platform),
        globalFiles: [],
        missingSsh: res.reason === 'missing',
      }
    }
    const config = res.config
    return {
      resolved: config,
      hostPattern: formatKnownHostsHostPattern(config.hostname, config.port, config.hostKeyAlias),
      userFiles:
        config.userKnownHostsFiles.length > 0
          ? config.userKnownHostsFiles
          : defaultUserKnownHostsFiles(this.home, this.platform),
      globalFiles: config.globalKnownHostsFiles,
      missingSsh: false,
    }
  }

  /** Fast known_hosts check for policy gating without spawning a remote connection. */
  async isHostKeyTrusted(server: ManagedSshServer): Promise<boolean> {
    if (server.lastCheck?.status === 'host_key_changed') return false
    const info = await this.resolveAliasInfo(server)
    const decision = await evaluateKnownHostsTrust({
      hostPattern: info.hostPattern,
      userFiles: info.userFiles,
      globalFiles: info.globalFiles,
      kettuFile: this.knownHostsFile,
    })
    return decision.status === 'trusted'
  }

  async exec(options: SshExecRequest): Promise<SshExecOutput> {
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
    let entry: SystemControlEntry
    try {
      entry = await this.ensureControlEntry(options.sessionId, options.server, {
        holdBusy: true,
        holdExec: surviveTurnEnd,
      })
    } catch (error) {
      if (error instanceof ControlEntryRevokedError) {
        throw new SshExecAbortedError({
          remoteStarted: false,
          alias: options.server.alias,
          durationMs: Date.now() - startedAt,
          message: error.message,
        })
      }
      throw error
    }

    let kh: Awaited<ReturnType<typeof buildEffectiveKnownHostsFiles>> | null = null
    try {
      const checkPreLaunch = (): void => {
        if (options.signal?.aborted) {
          throw new SshExecAbortedError({
            remoteStarted: false,
            alias: options.server.alias,
            durationMs: Date.now() - startedAt,
          })
        }
        if (!this.isEntryActive(entry)) {
          throw new SshExecAbortedError({
            remoteStarted: false,
            alias: options.server.alias,
            durationMs: Date.now() - startedAt,
            message: `SSH connection to "${options.server.alias}" was closed before starting the command.`,
          })
        }
      }

      checkPreLaunch()
      const info = await this.resolveAliasInfo(options.server)
      if (info.missingSsh) {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      checkPreLaunch()
      const runtimeDir = await this.ensureControlDir()
      checkPreLaunch()
      kh = await this.prepareKnownHosts(info, runtimeDir)
      checkPreLaunch()

      const fullCommand = options.cwd
        ? `cd ${quotePosix(options.cwd)} && (${options.command})`
        : options.command

      const args = [
        ...this.program.args,
        ...this.configArgs(),
        ...SSH_BASE_OPTIONS,
        ...this.controlArgsFor(entry),
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
        '--',
        options.server.alias,
        fullCommand,
      ]

      const run = await this.runSignedIn(
        args,
        options.signIn,
        signInTarget(options.server, info, kh),
        {
          entry,
          timeoutMs,
          maxStdoutBytes: MAX_SSH_EXEC_OUTPUT_BYTES,
          maxStderrBytes: MAX_SSH_EXEC_OUTPUT_BYTES,
          signal: options.signal,
        },
      )
      const stdout = run.stdout.toString('utf8')
      const durationMs = Date.now() - startedAt

      if (run.spawnError?.code === 'ENOENT') {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      if (run.spawnError) throw run.spawnError
      if (run.aborted || options.signal?.aborted) {
        throw new SshExecAbortedError({
          remoteStarted: run.spawned,
          alias: options.server.alias,
          stdout,
          stderr: run.stderr,
          truncated: run.truncated,
          durationMs,
        })
      }
      if (run.killedByTeardown && !run.spawned) {
        throw new SshExecAbortedError({
          remoteStarted: false,
          alias: options.server.alias,
          durationMs,
          message: `SSH connection to "${options.server.alias}" was closed before starting the command.`,
        })
      }
      if (run.timedOut) {
        return {
          exitCode: null,
          stdout,
          stderr: run.stderr,
          truncated: run.truncated,
          timedOut: true,
          remoteStarted: true,
          durationMs,
        }
      }
      if (run.killedByTeardown || run.code === null) {
        return {
          exitCode: null,
          ...(run.signal ? { signal: run.signal } : {}),
          stdout,
          stderr: run.stderr,
          truncated: run.truncated,
          timedOut: false,
          remoteStarted: true,
          disconnectedAfterLaunch: true,
          durationMs,
        }
      }

      if (run.code === 255) {
        if (POST_LAUNCH_DISCONNECT_RE.test(run.stderr) || run.stdout.length > 0) {
          const detail = lastLines(run.stderr, 4)
          return {
            exitCode: null,
            stdout,
            stderr: run.stderr,
            truncated: run.truncated,
            timedOut: false,
            remoteStarted: true,
            disconnectedAfterLaunch: true,
            ...(detail ? { transportError: detail } : {}),
            durationMs,
          }
        }
        await this.throwClassifiedSshError(options.server, info, run.stderr)
      }

      return {
        exitCode: run.code,
        ...(run.signal ? { signal: run.signal } : {}),
        stdout,
        stderr: run.stderr,
        truncated: run.truncated,
        timedOut: false,
        remoteStarted: true,
        durationMs,
      }
    } finally {
      try {
        await kh?.cleanup?.()
      } finally {
        if (surviveTurnEnd) this.markExecHold(entry, -1)
        this.markBusy(entry, -1)
      }
    }
  }

  /** Reads a remote text file (or its tail) over exec with identical caps to the SFTP path. */
  async readFile(options: SshReadFileRequest): Promise<SshReadFileOutput> {
    const maxBytes = Math.min(
      Math.max(options.maxBytes ?? MAX_SSH_READ_BYTES, 1024),
      MAX_SSH_READ_BYTES,
    )
    const maxLines = Math.min(
      Math.max(options.tailLines ?? MAX_SSH_READ_LINES, 1),
      MAX_SSH_READ_LINES,
    )
    const mode = options.tailLines !== undefined ? 'tail' : 'head'
    const remoteCommand = buildRemoteReadFileCommand(options.remotePath, mode, maxBytes)

    const entry = await this.ensureControlEntry(options.sessionId, options.server, {
      holdBusy: true,
    })

    let kh: Awaited<ReturnType<typeof buildEffectiveKnownHostsFiles>> | null = null
    try {
      const checkPreLaunch = (): void => {
        if (!this.isEntryActive(entry)) {
          throw new Error(
            `SSH connection to "${options.server.alias}" closed before reading "${options.remotePath}".`,
          )
        }
      }

      checkPreLaunch()
      const info = await this.resolveAliasInfo(options.server)
      if (info.missingSsh) {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      checkPreLaunch()
      const runtimeDir = await this.ensureControlDir()
      checkPreLaunch()
      kh = await this.prepareKnownHosts(info, runtimeDir)
      checkPreLaunch()

      const args = [
        ...this.program.args,
        ...this.configArgs(),
        ...SSH_BASE_OPTIONS,
        ...this.controlArgsFor(entry),
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
        '--',
        options.server.alias,
        remoteCommand,
      ]

      const run = await this.runSignedIn(
        args,
        options.signIn,
        signInTarget(options.server, info, kh),
        {
          entry,
          timeoutMs: DEFAULT_SSH_EXEC_TIMEOUT_SEC * 1000,
          maxStdoutBytes: maxBytes + 256,
          maxStderrBytes: 16 * 1024,
        },
      )

      if (run.spawnError?.code === 'ENOENT') {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      if (run.spawnError) throw run.spawnError
      if (run.killedByTeardown) {
        throw new Error(
          run.spawned
            ? `SSH connection to "${options.server.alias}" closed while reading "${options.remotePath}".`
            : `SSH connection to "${options.server.alias}" closed before reading "${options.remotePath}".`,
        )
      }
      if (run.timedOut) {
        throw new Error(`Timed out reading "${options.remotePath}" on "${options.server.alias}".`)
      }
      if (run.code === 255) {
        await this.throwClassifiedSshError(options.server, info, run.stderr)
      }
      if (run.code !== 0) {
        if (run.stderr.includes(`${READ_FILE_ERR_PREFIX}ENOENT`)) {
          throw new Error(`No such file: "${options.remotePath}"`)
        }
        if (run.stderr.includes(`${READ_FILE_ERR_PREFIX}EISDIR`)) {
          throw new Error(`"${options.remotePath}" is not a regular file.`)
        }
        if (run.stderr.includes(`${READ_FILE_ERR_PREFIX}EACCES`)) {
          throw new Error(`Permission denied reading "${options.remotePath}".`)
        }
        throw new Error(
          lastLines(run.stderr, 4) ||
            `Failed to read "${options.remotePath}" (exit ${String(run.code)}).`,
        )
      }

      const raw = run.stdout
      const nlIdx = raw.indexOf(0x0a)
      const headerLine = nlIdx >= 0 ? raw.subarray(0, nlIdx).toString('utf8').trim() : ''
      if (!headerLine.startsWith(READ_FILE_SIZE_PREFIX)) {
        throw new Error(`Unexpected response while reading "${options.remotePath}".`)
      }
      const totalBytes = Number(headerLine.slice(READ_FILE_SIZE_PREFIX.length))
      const payloadFull = raw.subarray(nlIdx + 1)
      const buf = payloadFull.length > maxBytes ? payloadFull.subarray(0, maxBytes) : payloadFull

      if (looksBinary(buf)) {
        throw new Error(`Refused to read "${options.remotePath}": file appears to be binary.`)
      }

      const effectiveTotal =
        Number.isFinite(totalBytes) && totalBytes >= 0 ? totalBytes : buf.length
      const startOffset =
        options.tailLines !== undefined && effectiveTotal > maxBytes ? effectiveTotal - maxBytes : 0
      const truncatedBySize = effectiveTotal > maxBytes

      let text = buf.toString('utf8')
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
        totalBytes: effectiveTotal,
        linesReturned: selectedLines.length,
        truncated: truncatedBySize || truncatedByLines,
      }
    } finally {
      try {
        await kh?.cleanup?.()
      } finally {
        this.markBusy(entry, -1)
      }
    }
  }

  /**
   * Acquires a forward lease for an `ssh_config` server. Verifies host key & auth up front (and
   * warms the ControlMaster on POSIX) so each local socket tunnels via `ssh -W` over it.
   */
  async acquireForForward(options: SshTransportContext): Promise<SshForwardClientLease> {
    const entry = await this.ensureControlEntry(options.sessionId, options.server, {
      holdBusy: true,
    })

    let kh: Awaited<ReturnType<typeof buildEffectiveKnownHostsFiles>> | null = null
    let handedOff = false
    try {
      const checkPreLaunch = (): void => {
        if (!this.isEntryActive(entry)) {
          throw new Error(
            `SSH connection to "${options.server.alias}" closed before forwarding began.`,
          )
        }
      }

      checkPreLaunch()
      const info = await this.resolveAliasInfo(options.server)
      if (info.missingSsh) {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      checkPreLaunch()
      const runtimeDir = await this.ensureControlDir()
      checkPreLaunch()
      kh = await this.prepareKnownHosts(info, runtimeDir)
      checkPreLaunch()

      // Verify connectivity, host key, and auth before binding the local listening port.
      const warmupArgs = [
        ...this.program.args,
        ...this.configArgs(),
        ...SSH_BASE_OPTIONS,
        ...this.controlArgsFor(entry),
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
        '--',
        options.server.alias,
        'true',
      ]
      const signInTo = signInTarget(options.server, info, kh)
      const warmup = await this.runSignedIn(warmupArgs, options.signIn, signInTo, {
        entry,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 4096,
        maxStderrBytes: 16 * 1024,
      })
      if (warmup.killedByTeardown) {
        throw new Error(
          `SSH connection to "${options.server.alias}" closed before forwarding began.`,
        )
      }
      if (warmup.spawnError?.code === 'ENOENT') {
        throw new Error('OpenSSH client (ssh) is not installed on this host.')
      }
      if (warmup.spawnError) {
        throw warmup.spawnError
      }
      if (warmup.timedOut) {
        throw new Error(`Timed out connecting to "${options.server.alias}".`)
      }
      if (warmup.code === 255) {
        await this.throwClassifiedSshError(options.server, info, warmup.stderr)
      }
      checkPreLaunch()

      this.markForwardHold(entry, 1)
      handedOff = true
      const khCleanup = kh.cleanup
      const khOption = formatUserKnownHostsOption(kh.userKnownHostsFiles)
      let released = false
      const listeners = new Set<() => void>()

      const cleanupKh = (): void => {
        void khCleanup?.()
      }
      entry.onTeardown.add(cleanupKh)

      return {
        sessionId: entry.sessionId,
        serverId: entry.serverId,
        openForwardStream: (_srcIp, _srcPort, remoteHost, remotePort, callback) => {
          if (!this.isEntryActive(entry)) {
            callback(new Error(`SSH connection to "${options.server.alias}" is closed.`))
            return
          }
          const target = formatForwardTarget(remoteHost, remotePort)
          const child = spawn(
            this.program.command,
            [
              ...this.program.args,
              ...this.configArgs(),
              ...SSH_BASE_OPTIONS,
              ...this.controlArgsFor(entry),
              '-o',
              'StrictHostKeyChecking=yes',
              '-o',
              'UpdateHostKeys=no',
              '-o',
              `UserKnownHostsFile=${khOption}`,
              '-W',
              target,
              '--',
              options.server.alias,
            ],
            {
              env: this.program.env ?? process.env,
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
            },
          )
          entry.activeChildren.add(child)
          let settled = false
          let stderr = ''
          child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            stderr = (stderr + chunk).slice(-4096)
          })
          child.once('error', (err) => {
            entry.activeChildren.delete(child)
            if (!settled) {
              settled = true
              callback(err)
            }
          })
          child.once('close', () => {
            entry.activeChildren.delete(child)
          })
          child.once('spawn', () => {
            if (settled) return
            settled = true
            const stream = Duplex.from({
              readable: child.stdout,
              writable: child.stdin,
            }) as SshForwardStream
            stream.close = () => {
              try {
                child.stdin.end()
              } catch {
                // Ignore stdin close errors.
              }
              if (!stream.destroyed) stream.destroy()
              setTimeout(() => {
                if (child.exitCode === null && !child.killed) {
                  try {
                    child.kill()
                  } catch {
                    // Ignore kill errors.
                  }
                }
              }, CLOSE_GRACE_MS).unref()
            }
            child.stdin.on('error', () => {})
            child.stdout.on('error', () => {})
            child.once('close', () => {
              if (!stream.destroyed) stream.destroy()
            })
            callback(undefined, stream)
          })
        },
        isClosed: () => !this.isEntryActive(entry),
        onDisconnect: (listener) => {
          if (!this.isEntryActive(entry)) {
            queueMicrotask(listener)
            return () => {}
          }
          const wrapped = (): void => {
            listeners.delete(wrapped)
            entry.onTeardown.delete(wrapped)
            listener()
          }
          listeners.add(wrapped)
          entry.onTeardown.add(wrapped)
          return () => {
            listeners.delete(wrapped)
            entry.onTeardown.delete(wrapped)
          }
        },
        release: () => {
          if (released) return
          released = true
          for (const wrapped of listeners) {
            entry.onTeardown.delete(wrapped)
          }
          listeners.clear()
          entry.onTeardown.delete(cleanupKh)
          cleanupKh()
          this.markForwardHold(entry, -1)
        },
      }
    } finally {
      try {
        if (!handedOff) await kh?.cleanup?.()
      } finally {
        this.markBusy(entry, -1)
      }
    }
  }

  /**
   * Probes an `ssh_config` server via the system `ssh` binary:
   * - resolves `ssh -G <alias>`
   * - checks known_hosts (user's files + Kettu's file) strictly
   * - when unknown or changed, reads the host's public key through `ssh` itself without sign-in
   *   (preserving ProxyJump/ProxyCommand, never using ssh-keyscan)
   * - on success, records remote OS and latency
   */
  async probe(
    server: ManagedSshServer,
    options?: { signal?: AbortSignal; signIn?: SshSignIn },
  ): Promise<SshTestResult> {
    const startedAt = Date.now()
    const info = await this.resolveAliasInfo(server)
    const resolved = info.resolved
    const base = {
      serverId: server.id,
      alias: server.alias,
      host: resolved?.hostname ?? server.host,
      port: resolved?.port ?? server.port,
      username: resolved?.user ?? server.username,
      ...(resolved?.proxyJump
        ? { jumpAlias: resolved.proxyJump }
        : server.proxyJump
          ? { jumpAlias: server.proxyJump }
          : {}),
      ...(resolved
        ? {
            resolvedHost: resolved.hostname,
            resolvedPort: resolved.port,
            resolvedUsername: resolved.user,
            resolvedProxyJump: resolved.proxyJump ?? '',
          }
        : {}),
    }

    if (info.missingSsh) {
      return {
        ...base,
        status: 'error',
        errorCode: 'ssh_client_missing',
        error: 'OpenSSH client (ssh) is not installed on this host.',
      }
    }
    if (!resolved) {
      return {
        ...base,
        status: 'unreachable',
        unreachableCause: 'not in SSH config',
        errorCode: 'ssh_config_missing',
        error: `Could not resolve "${server.alias}" from ~/.ssh/config.`,
      }
    }

    if (isGitOnlySshHost(resolved.hostname, resolved.user)) {
      return {
        ...base,
        status: 'git_only',
      }
    }

    const runtimeDir = await this.ensureControlDir()
    const kh = await buildEffectiveKnownHostsFiles({
      hostPattern: info.hostPattern,
      userFiles: info.userFiles,
      globalFiles: info.globalFiles,
      kettuFile: this.knownHostsFile,
      runtimeDir,
    })

    try {
      const args = [
        ...this.program.args,
        ...this.configArgs(),
        ...SSH_BASE_OPTIONS,
        '-n',
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
        '--',
        server.alias,
        REMOTE_OS_PROBE_COMMAND,
      ]
      const limits = {
        entry: null,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 32 * 1024,
        maxStderrBytes: 32 * 1024,
      }
      let run = await this.spawnBuffered(args, limits)
      let latencyMs = Date.now() - startedAt
      const signInTo = signInTarget(server, info, kh)
      if (options?.signIn && (await this.needsUser(run, signInTo))) {
        const signedIn = await this.probeSignedIn(
          args,
          limits,
          signInTo,
          options.signIn,
          options.signal,
        )
        if (signedIn instanceof SshSignInError) {
          return { ...base, ...signInFailedResult(signedIn), latencyMs }
        }
        if (signedIn) {
          run = signedIn.run
          latencyMs = signedIn.latencyMs
        }
      }
      if (run.spawnError?.code === 'ENOENT') {
        return {
          ...base,
          status: 'error',
          errorCode: 'ssh_client_missing',
          error: 'OpenSSH client (ssh) is not installed on this host.',
        }
      }
      if (run.spawnError) {
        return {
          ...base,
          status: 'error',
          errorCode: classifySshProbeError(run.spawnError.message, {
            errnoCode: run.spawnError.code,
          }),
          error: sanitizeSshRawError(run.spawnError.message),
        }
      }
      if (run.timedOut) {
        return {
          ...base,
          status: 'unreachable',
          unreachableCause: 'timed out',
          errorCode: 'timeout',
          error: 'Connection timed out.',
        }
      }

      const stdoutText = run.stdout.toString('utf8')
      const combined = `${stdoutText}\n${run.stderr}`

      if (run.code !== 255) {
        if (isGitOnlySshBanner(combined)) {
          return { ...base, status: 'git_only', latencyMs }
        }
        const osInfo = parseRemoteOsOutput(stdoutText, run.stderr)
        const khDecision = await evaluateKnownHostsTrust({
          hostPattern: info.hostPattern,
          userFiles: info.userFiles,
          globalFiles: info.globalFiles,
          kettuFile: this.knownHostsFile,
        })
        return {
          ...base,
          status: 'verified',
          latencyMs,
          ...(osInfo
            ? {
                remoteOs: osInfo.osFamily,
                ...(osInfo.osLabel ? { remoteOsLabel: osInfo.osLabel } : {}),
              }
            : {}),
          ...(khDecision.status === 'trusted'
            ? {
                algorithm: khDecision.algorithm,
                fingerprint: khDecision.fingerprint,
                publicKeyBase64: khDecision.publicKeyBase64,
                hostPattern: info.hostPattern,
                trustSource: khDecision.trustSource,
                trustedFile: shortenHomePath(khDecision.trustedFile, this.home),
              }
            : {}),
        }
      }

      // Exit code 255: OpenSSH transport, host-key, or authentication error.
      const problem = sshProblem(run.stderr)
      if (problem === 'host_unknown') {
        const fetched = await this.fetchHostKeyViaSsh(server.alias, info, runtimeDir, false)
        const rawErr = sanitizeSshRawError(lastLines(run.stderr, 4))
        return {
          ...base,
          status: 'new_fingerprint',
          latencyMs,
          errorCode: 'host_key_untrusted',
          ...(fetched
            ? {
                algorithm: fetched.algorithm,
                fingerprint: fetched.fingerprint,
                publicKeyBase64: fetched.publicKeyBase64,
                hostPattern: fetched.hostPattern,
              }
            : {}),
          ...(fetched ? {} : rawErr ? { error: rawErr } : {}),
        }
      }

      if (problem === 'host_changed') {
        const existing = await evaluateKnownHostsTrust({
          hostPattern: info.hostPattern,
          userFiles: info.userFiles,
          globalFiles: info.globalFiles,
          kettuFile: this.knownHostsFile,
        })
        const fetched = await this.fetchHostKeyViaSsh(server.alias, info, runtimeDir, true)
        const receivedFp = fetched?.fingerprint ?? extractStderrFingerprint(run.stderr)
        return {
          ...base,
          status: 'mismatch',
          latencyMs,
          errorCode: 'host_key_changed',
          ...(fetched
            ? {
                algorithm: fetched.algorithm,
                fingerprint: fetched.fingerprint,
                publicKeyBase64: fetched.publicKeyBase64,
                hostPattern: fetched.hostPattern,
              }
            : receivedFp
              ? { fingerprint: receivedFp }
              : {}),
          ...(existing.status === 'trusted'
            ? {
                expectedAlgorithm: existing.algorithm,
                expectedFingerprint: existing.fingerprint,
                expectedFile: shortenHomePath(existing.trustedFile, this.home),
              }
            : server.hostKey
              ? {
                  expectedAlgorithm: server.hostKey.algorithm,
                  expectedFingerprint: server.hostKey.fingerprint,
                  ...(server.hostKey.trustedFile
                    ? { expectedFile: shortenHomePath(server.hostKey.trustedFile, this.home) }
                    : {}),
                }
              : {}),
          error: sanitizeSshRawError(
            lastLines(run.stderr, 4) || 'Host key changed, connection stopped.',
          ),
        }
      }

      if (problem === 'auth') {
        const khDecision = await evaluateKnownHostsTrust({
          hostPattern: info.hostPattern,
          userFiles: info.userFiles,
          globalFiles: info.globalFiles,
          kettuFile: this.knownHostsFile,
        })
        return {
          ...base,
          status: 'auth_failed',
          latencyMs,
          authReason: classifyAuthFailureReason(run.stderr),
          errorCode: classifySshProbeError(run.stderr, { status: 'auth_failed' }),
          error: sanitizeSshRawError(lastLines(run.stderr, 4) || 'Permission denied.'),
          ...(khDecision.status === 'trusted'
            ? {
                algorithm: khDecision.algorithm,
                fingerprint: khDecision.fingerprint,
                hostPattern: info.hostPattern,
                trustSource: khDecision.trustSource,
                trustedFile: shortenHomePath(khDecision.trustedFile, this.home),
              }
            : {}),
        }
      }

      const classified = classifySshProbeError(run.stderr, { status: 'unreachable' })
      if (isSshCredentialErrorCode(classified)) {
        return {
          ...base,
          status: 'auth_failed',
          latencyMs,
          authReason: classifyAuthFailureReason(run.stderr),
          errorCode: classified,
          error: sanitizeSshRawError(lastLines(run.stderr, 4) || 'Permission denied.'),
        }
      }

      return {
        ...base,
        status: 'unreachable',
        latencyMs,
        unreachableCause: classifyUnreachableCause(run.stderr),
        errorCode: classified,
        error: sanitizeSshRawError(lastLines(run.stderr, 4) || 'Could not reach server.'),
      }
    } finally {
      await kh.cleanup?.()
    }
  }

  /**
   * Fetches the target's host public key through `ssh` itself without authenticating
   * (`PreferredAuthentications=none`), so `ProxyJump` and `ProxyCommand` apply while writing
   * only into an ephemeral 0600 temp file (never touching `~/.ssh/known_hosts`).
   */
  private async fetchHostKeyViaSsh(
    alias: string,
    info: {
      hostPattern: string
      userFiles: string[]
      globalFiles: string[]
    },
    runtimeDir: string,
    excludeExistingForTarget: boolean,
  ): Promise<{
    hostPattern: string
    algorithm: string
    publicKeyBase64: string
    fingerprint: string
  } | null> {
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
    const tmpCapture = path.join(runtimeDir, `cap-${randomBytes(6).toString('hex')}`)
    let extraFilteredFile: string | null = null

    try {
      const otherFiles: string[] = []
      if (excludeExistingForTarget) {
        // Keep all other known hosts (such as ProxyJump bastions) intact while excluding the
        // target's stale entry so `accept-new` captures the target's newly presented key.
        const keptLines: string[] = []
        for (const file of [...info.userFiles, this.knownHostsFile]) {
          let text = ''
          try {
            text = await readFile(file, 'utf8')
          } catch {
            continue
          }
          for (const line of text.replace(/\r/g, '').split('\n')) {
            const trimmed = line.trim()
            if (!trimmed || trimmed.startsWith('#')) continue
            const parsed = parseKnownHostsText(line, file)[0]
            if (
              parsed &&
              !parsed.marker &&
              matchKnownHostsPattern(parsed.hostPatterns, info.hostPattern)
            ) {
              continue
            }
            keptLines.push(line)
          }
        }
        if (keptLines.length > 0) {
          extraFilteredFile = path.join(runtimeDir, `flt-${randomBytes(6).toString('hex')}`)
          await writeFileAtomic(extraFilteredFile, `${keptLines.join('\n')}\n`, 0o600)
          otherFiles.push(extraFilteredFile)
        }
      } else {
        otherFiles.push(...info.userFiles, this.knownHostsFile)
      }

      // OpenSSH writes newly accepted keys to the first file in UserKnownHostsFile (`tmpCapture`).
      const khList = [tmpCapture, ...otherFiles]
      const args = [
        ...this.program.args,
        ...this.configArgs(),
        ...SSH_BASE_OPTIONS,
        '-n',
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'HashKnownHosts=no',
        '-o',
        'CheckHostIP=no',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        'PreferredAuthentications=none',
        '-o',
        'NumberOfPasswordPrompts=0',
        '-o',
        `UserKnownHostsFile=${formatUserKnownHostsOption(khList)}`,
        '-o',
        'GlobalKnownHostsFile=none',
        '--',
        alias,
        'true',
      ]

      await this.spawnBuffered(args, {
        entry: null,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 4096,
        maxStderrBytes: 16 * 1024,
      })

      let captured = ''
      try {
        captured = await readFile(tmpCapture, 'utf8')
      } catch {
        return null
      }
      const parsed = parseKnownHostsText(captured, tmpCapture)
      if (parsed.length === 0) return null
      // Take the last entry written (the final target after any jump hops).
      const last = parsed[parsed.length - 1]!
      return {
        hostPattern: info.hostPattern,
        algorithm: last.algorithm,
        publicKeyBase64: last.publicKeyBase64,
        fingerprint: last.fingerprint,
      }
    } finally {
      await rm(tmpCapture, { force: true }).catch(() => {})
      if (extraFilteredFile) await rm(extraFilteredFile, { force: true }).catch(() => {})
    }
  }

  private async throwClassifiedSshError(
    server: ManagedSshServer,
    info: { hostPattern: string; userFiles: string[]; globalFiles: string[] },
    stderr: string,
  ): Promise<never> {
    const problem = sshProblem(stderr)
    if (problem === 'host_changed') {
      const existing = await evaluateKnownHostsTrust({
        hostPattern: info.hostPattern,
        userFiles: info.userFiles,
        globalFiles: info.globalFiles,
        kettuFile: this.knownHostsFile,
      })
      const expectedAlgorithm =
        existing.status === 'trusted'
          ? existing.algorithm
          : (server.hostKey?.algorithm ?? 'ssh-key')
      const expectedFingerprint =
        existing.status === 'trusted'
          ? existing.fingerprint
          : (server.hostKey?.fingerprint ?? 'unknown')
      const receivedFingerprint = extractStderrFingerprint(stderr) ?? 'unknown'
      throw new SshHostKeyMismatchError(
        server,
        expectedAlgorithm,
        expectedFingerprint,
        expectedAlgorithm,
        receivedFingerprint,
      )
    }
    if (problem === 'host_unknown') {
      throw new SshUnverifiedHostError(server)
    }
    if (problem === 'auth') {
      throw new Error(
        `SSH sign-in failed for "${server.alias}": ${lastLines(stderr, 4) || 'Permission denied.'}`,
      )
    }
    const detail = lastLines(stderr, 4)
    throw new Error(detail || `SSH connection to "${server.alias}" failed.`)
  }

  /**
   * Runs ssh with `args`, first without the user as always. When a server on the way only takes
   * them, they sign in once for the entry, and the command runs over that connection.
   */
  private async runSignedIn(
    args: string[],
    signIn: SshSignIn | undefined,
    target: SignInTarget,
    options: RunOptions & { entry: SystemControlEntry },
  ): Promise<RawRunResult> {
    const { entry } = options
    if (entry.signingIn) {
      await this.joinSignIn(entry, entry.signingIn, options.signal).catch((error: unknown) => {
        if (!(error instanceof SshMasterFailedError)) throw error
      })
    }
    const hadMaster = entry.master !== null
    const startedAt = Date.now()
    const run = await this.firstRun(args, target, options)
    if (!signIn || hadMaster || !(await this.needsUser(run, target))) return run
    if (!this.isEntryActive(entry) || options.signal?.aborted) return run
    if (!entry.master) {
      try {
        if (!entry.signingIn && entry.signInFailure && entry.signInFailure.at >= startedAt) {
          throw entry.signInFailure.error
        }
        entry.signingIn ??= this.startSignIn(entry, target, signIn)
        await this.joinSignIn(entry, entry.signingIn, options.signal)
      } catch (error) {
        // ssh ended before it asked the user anything: its first failure says why.
        if (error instanceof SshMasterFailedError) return run
        throw error
      }
    }
    // Without a question the server took this computer at once, so the command itself printed what
    // looked like a refusal, and must not run twice.
    const master = entry.master as SshMaster | null
    return master?.answered ? this.spawnBuffered(args, options) : run
  }

  /** Behind a jump host known to ask the user, no hop may answer it with nothing. */
  private async firstRun(
    args: string[],
    target: SignInTarget,
    options: RunOptions & { entry: SystemControlEntry },
  ): Promise<RawRunResult> {
    if (!this.askingJumps.has(target.server.id) || options.entry.master) {
      return this.spawnBuffered(args, options)
    }
    return withPrivateDir(await this.ensureControlDir(), async (dir) => {
      const at = args.indexOf('--')
      const hops = await this.hopArgs(dir, false)
      return this.spawnBuffered([...args.slice(0, at), ...hops, ...args.slice(at)], options)
    })
  }

  /** Whether `run` never reached the server's shell because a server on the way asks the user. */
  private async needsUser(run: RawRunResult, target: SignInTarget): Promise<boolean> {
    if (run.code !== 255 || run.stdout.length > 0 || run.killedByTeardown) return false
    const { resolved } = target
    if (asksForUser(run.stderr, resolved ? `${resolved.user}@${resolved.hostname}` : undefined)) {
      return true
    }
    if (!proxyEnded(run.stderr) || !this.supportsControlMaster) return false
    // A jump host's own message is lost, so ask once more with every hop saying why it stopped.
    const dir = await this.ensureControlDir()
    const again = await withPrivateDir(dir, async (askDir) =>
      this.spawnBuffered(
        [
          ...this.program.args,
          ...(await this.hopArgs(askDir, false)),
          ...SSH_BASE_OPTIONS,
          '-n',
          '-o',
          'ControlMaster=no',
          '-o',
          'ControlPath=none',
          ...target.hostArgs,
          '--',
          target.server.alias,
          'true',
        ],
        {
          entry: null,
          timeoutMs: PROBE_TIMEOUT_MS,
          maxStdoutBytes: 4096,
          maxStderrBytes: 16 * 1024,
        },
      ),
    )
    const asks = again.code === 255 && asksForUser(again.stderr)
    if (asks) this.askingJumps.add(target.server.id)
    return asks
  }

  private async hopArgs(dir: string, ask: boolean): Promise<string[]> {
    const file = path.join(dir, 'config')
    const custom = this.configArgs()
    const includes =
      custom.length > 0
        ? [custom[1]!]
        : [defaultSshConfigFile(this.home, this.platform), SYSTEM_SSH_CONFIG]
    await writeFile(file, hopConfig(ask, includes), { mode: 0o600 })
    return ['-F', file]
  }

  /** Why the user cannot sign in through this computer's ssh, or null when they can. */
  private async signInLimit(alias: string): Promise<SshSignInError | null> {
    const saveInstead =
      'The connection was stopped. Tell the user they can save the login of this server in ' +
      'Settings › SSH Servers instead of taking it from the SSH config.'
    if (!this.supportsControlMaster) {
      return new SshSignInError(
        alias,
        'unsupported',
        `"${alias}" asks the user to sign in, and the ssh of Windows cannot keep that connection ` +
          `open for the next command. ${saveInstead}`,
      )
    }
    this.sshVersion ??= this.spawnBuffered([...this.program.args, '-V'], {
      entry: null,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
    }).then((run) => run.stderr)
    if (namesQuestions(await this.sshVersion)) return null
    return new SshSignInError(
      alias,
      'unsupported',
      `"${alias}" asks the user to sign in, which needs OpenSSH 8.5 or later on this computer. ` +
        saveInstead,
    )
  }

  private async signInMaster(
    controlPath: string | null,
    target: SignInTarget,
    signIn: SshSignIn,
    signal: AbortSignal,
  ): Promise<SshMaster> {
    const { server, resolved, hostArgs } = target
    const limit = await this.signInLimit(server.alias)
    if (limit) throw limit
    if (!controlPath) throw new SshMasterFailedError()
    const flow = signIn(server.alias)
    try {
      const master = await withPrivateDir(await this.ensureControlDir(), async (askDir) => {
        const hops = await this.hopArgs(askDir, true)
        return openMaster({
          program: this.program,
          args: (ready) => [
            ...this.program.args,
            ...hops,
            ...SSH_BASE_OPTIONS.filter((option, i, all) => !isBatchMode(option, all[i + 1])),
            '-N',
            '-o',
            'ControlMaster=yes',
            '-o',
            `ControlPath=${controlPath}`,
            // In the background ssh would hide what a jump host asks.
            '-o',
            'ControlPersist=no',
            ...ready,
            ...hostArgs,
            '--',
            server.alias,
          ],
          askDir,
          platform: this.platform,
          flow,
          target: {
            name: sshServerDisplayName(server),
            address: `${resolved?.user ?? server.username}@${resolved?.hostname ?? server.host}:${resolved?.port ?? server.port}`,
          },
          signal,
        })
      })
      flow.end('done')
      return master
    } finally {
      flow.end('closed')
    }
  }

  private startSignIn(
    entry: SystemControlEntry,
    target: SignInTarget,
    signIn: SshSignIn,
  ): SigningIn {
    const abort = new AbortController()
    const stop = (): void => abort.abort()
    entry.onTeardown.add(stop)
    const open = async (): Promise<void> => {
      try {
        const master = await this.signInMaster(entry.controlPath, target, signIn, abort.signal)
        if (!this.isEntryActive(entry)) {
          master.close()
          throw new SshMasterFailedError()
        }
        entry.master = master
        void master.closed.then(() => this.teardownEntry(entry.key, entry))
      } catch (error) {
        entry.signInFailure = {
          at: Date.now(),
          error: error instanceof Error ? error : new Error(String(error)),
        }
        throw error
      } finally {
        entry.onTeardown.delete(stop)
        entry.signingIn = null
      }
    }
    const promise = open()
    promise.catch(() => {})
    return { promise, waiters: 0, abort }
  }

  /** Waits for the entry's one sign-in, which stops once no command waits for it any more. */
  private async joinSignIn(
    entry: SystemControlEntry,
    signingIn: SigningIn,
    signal?: AbortSignal,
  ): Promise<void> {
    signingIn.waiters++
    const aborted = (): SshExecAbortedError =>
      new SshExecAbortedError({ remoteStarted: false, alias: entry.alias })
    let onAbort: (() => void) | undefined
    try {
      await (signal
        ? Promise.race([
            signingIn.promise,
            new Promise<never>((_, reject) => {
              onAbort = () => reject(aborted())
              if (signal.aborted) onAbort()
              else signal.addEventListener('abort', onAbort, { once: true })
            }),
          ])
        : signingIn.promise)
    } catch (error) {
      if (!this.isEntryActive(entry)) throw aborted()
      throw error
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      if (--signingIn.waiters === 0) signingIn.abort.abort()
    }
  }

  /** Repeats a check over a connection of its own that the user signs in to; null when ssh failed. */
  private async probeSignedIn(
    args: string[],
    limits: RunOptions,
    target: SignInTarget,
    signIn: SshSignIn,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<{ run: RawRunResult; latencyMs: number } | SshSignInError | null> {
    const controlPath = await this.controlSocketPath('probe', target.server.id)
    let master: SshMaster | null = null
    try {
      master = await this.signInMaster(controlPath, target, signIn, signal)
      const startedAt = Date.now()
      const run = await this.spawnBuffered(
        args.map((arg) => (arg === 'ControlPath=none' ? `ControlPath=${controlPath}` : arg)),
        limits,
      )
      return { run, latencyMs: Date.now() - startedAt }
    } catch (error) {
      if (error instanceof SshSignInError) return error
      if (error instanceof SshMasterFailedError) return null
      throw error
    } finally {
      if (master) {
        master.close()
        await master.closed
      }
      if (controlPath) await rm(controlPath, { force: true }).catch(() => {})
      await this.cleanupFallbackDir(controlPath)
    }
  }

  disconnectSession(sessionId: string, options?: SshDisconnectOptions): number {
    const keepHeld = options?.keepHeld === true
    const keepSignedIn = keepHeld && options?.closeSignedIn !== true
    this.revokePendingEntries(
      (pending) => pending.sessionId === sessionId && !(keepHeld && pending.execHolds > 0),
    )
    let closed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.sessionId !== sessionId) continue
      if (keepHeld && (entry.forwardHolds > 0 || entry.execHolds > 0)) continue
      if (keepSignedIn && entry.master) continue
      this.teardownEntry(key, entry)
      closed++
    }
    return closed
  }

  disconnectServers(sessionId: string, serverIds: readonly string[]): number {
    const idSet = new Set(serverIds)
    this.revokePendingEntries(
      (pending) => pending.sessionId === sessionId && idSet.has(pending.serverId),
    )
    let closed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.sessionId === sessionId && idSet.has(entry.serverId)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    return closed
  }

  disconnectServersAcrossSessions(serverIds: readonly string[]): number {
    if (serverIds.length === 0) return 0
    const idSet = new Set(serverIds)
    this.revokePendingEntries((pending) => idSet.has(pending.serverId))
    let closed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (idSet.has(entry.serverId)) {
        this.teardownEntry(key, entry)
        closed++
      }
    }
    return closed
  }

  disconnectAll(): number {
    this.revokePendingEntries(() => true)
    let closed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      this.teardownEntry(key, entry)
      closed++
    }
    return closed
  }

  /** Awaits all pending `ssh -O exit` control-master teardowns (useful in tests and shutdown). */
  async flushTeardowns(): Promise<void> {
    await Promise.allSettled([...this.pendingExits])
  }

  /** Returns the active control socket path for `(sessionId, serverId)` if open (for diagnostics/tests). */
  controlPathFor(sessionId: string, serverId: string): string | null {
    const entry = this.entries.get(this.poolKey(sessionId, serverId))
    return entry && !entry.tornDown ? entry.controlPath : null
  }

  private scheduleIdleIfUnused(entry: SystemControlEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (
      !entry.tornDown &&
      entry.inFlight === 0 &&
      entry.forwardHolds === 0 &&
      entry.execHolds === 0 &&
      this.entries.get(entry.key) === entry
    ) {
      entry.idleTimer = setTimeout(
        () => {
          if (
            !entry.tornDown &&
            entry.inFlight === 0 &&
            entry.forwardHolds === 0 &&
            entry.execHolds === 0 &&
            this.entries.get(entry.key) === entry
          ) {
            this.teardownEntry(entry.key, entry)
          }
        },
        entry.master ? SIGNED_IN_IDLE_CLOSE_MS : IDLE_CLOSE_MS,
      )
      entry.idleTimer.unref()
    }
  }

  private markBusy(entry: SystemControlEntry, delta: 1 | -1): void {
    entry.inFlight = Math.max(0, entry.inFlight + delta)
    this.scheduleIdleIfUnused(entry)
  }

  private markForwardHold(entry: SystemControlEntry, delta: 1 | -1): void {
    entry.forwardHolds = Math.max(0, entry.forwardHolds + delta)
    this.scheduleIdleIfUnused(entry)
  }

  private markExecHold(entry: SystemControlEntry, delta: 1 | -1): void {
    entry.execHolds = Math.max(0, entry.execHolds + delta)
    this.scheduleIdleIfUnused(entry)
  }

  private teardownEntry(key: string, entry: SystemControlEntry): void {
    if (entry.tornDown) return
    entry.tornDown = true
    if (this.entries.get(key) === entry) {
      this.entries.delete(key)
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
        // Ignore individual teardown callback errors.
      }
    }
    for (const child of [...entry.activeChildren]) {
      this.teardownKilled.add(child)
      try {
        child.kill()
      } catch {
        // Ignore kill errors.
      }
    }
    entry.activeChildren.clear()
    entry.master?.close()

    if (entry.controlPath && this.supportsControlMaster) {
      const task = this.exitControlMaster(entry.controlPath, entry.alias).finally(() => {
        this.pendingExits.delete(task)
      })
      this.pendingExits.add(task)
    }
  }

  private exitControlMaster(controlPath: string, alias: string): Promise<void> {
    return new Promise((resolve) => {
      const args = [
        ...this.program.args,
        ...this.configArgs(),
        '-S',
        controlPath,
        '-O',
        'exit',
        '-o',
        'BatchMode=yes',
        '-o',
        'ControlMaster=no',
        '--',
        alias,
      ]
      const child = spawn(this.program.command, args, {
        env: this.program.env ?? process.env,
        stdio: 'ignore',
        windowsHide: true,
      })
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void rm(controlPath, { force: true })
          .catch(() => {})
          .then(() => this.cleanupFallbackDir(controlPath))
          .finally(resolve)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Ignore kill errors.
        }
        done()
      }, CONTROL_EXIT_TIMEOUT_MS)
      timer.unref()
      child.once('error', done)
      child.once('close', done)
    })
  }

  private spawnBuffered(args: string[], options: RunOptions): Promise<RawRunResult> {
    return new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve({
          code: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: '',
          truncated: false,
          timedOut: false,
          spawned: false,
          aborted: true,
          killedByTeardown: false,
        })
        return
      }
      if (options.entry && !this.isEntryActive(options.entry)) {
        resolve({
          code: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: '',
          truncated: false,
          timedOut: false,
          spawned: false,
          aborted: false,
          killedByTeardown: true,
        })
        return
      }

      const child = spawn(this.program.command, args, {
        env: this.program.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      options.entry?.activeChildren.add(child)

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let timedOut = false
      let aborted = false
      let done = false
      let exitGraceTimer: NodeJS.Timeout | null = null

      const finish = (
        code: number | null,
        signal: NodeJS.Signals | null,
        spawnError?: NodeJS.ErrnoException,
      ): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (exitGraceTimer) clearTimeout(exitGraceTimer)
        options.signal?.removeEventListener('abort', onAbort)
        options.entry?.activeChildren.delete(child)
        resolve({
          code,
          signal,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          truncated,
          timedOut,
          spawned: !spawnError,
          aborted,
          killedByTeardown: this.teardownKilled.has(child),
          ...(spawnError ? { spawnError } : {}),
        })
      }

      const onAbort = (): void => {
        aborted = true
        try {
          child.kill()
        } catch {
          // Ignore kill errors.
        }
        finish(null, null)
      }

      const timer = setTimeout(() => {
        if (done) return
        timedOut = true
        try {
          child.kill()
        } catch {
          // Ignore kill errors.
        }
      }, options.timeoutMs)

      options.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdin.on('error', () => {})
      try {
        child.stdin.end()
      } catch {
        // Ignore immediate stdin close errors.
      }

      child.stdout.on('data', (chunk: Buffer) => {
        const next = appendBounded(stdoutChunks, stdoutBytes, chunk, options.maxStdoutBytes)
        stdoutBytes = next.bytes
        if (next.truncated) truncated = true
      })
      child.stderr.on('data', (chunk: Buffer) => {
        const next = appendBounded(stderrChunks, stderrBytes, chunk, options.maxStderrBytes)
        stderrBytes = next.bytes
        if (next.truncated) truncated = true
      })

      child.once('error', (err: NodeJS.ErrnoException) => {
        finish(null, null, err)
      })
      child.once('close', (code, signal) => {
        finish(code, signal)
      })
      // A ControlPersist master forked by ssh may briefly keep stdio FDs open after the client exits.
      child.once('exit', (code, signal) => {
        exitGraceTimer = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
          finish(code, signal)
        }, MASTER_FD_GRACE_MS)
        exitGraceTimer.unref()
      })
    })
  }
}
