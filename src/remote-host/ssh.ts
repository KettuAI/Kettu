// Reaching a machine through the system's own ssh, with the user's config and agent, so Kettu
// never reads or keeps a key. Short scripts run in `sh -s` there to install the daemon and record
// this computer's key on it, and each channel is `ssh -W` to the port the daemon takes channels
// on, on that machine's loopback alone.

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { Duplex, type Writable } from 'node:stream'
import { t } from '@shared/hosts-text'
import { MAX_FAILURE_DETAIL, type SshAddress } from '@shared/remote/hosts'
import type { Platform } from '@shared/platform'
import type { DirectAddress } from '@shared/remote/protocol'
import type { Transport } from '@shared/remote/transport'
import installScript from '../../tools/daemon/install.sh?raw'
import uninstallScript from '../../tools/daemon/uninstall.sh?raw'
import { quotePosix } from '../agent-host/quote'
import { downloadVerifiedPackage } from '../daemon/package-download'
import { signedChecksums, type SignedRequests } from '../daemon/signed-release'
import {
  checksumForFile,
  CHECKSUMS_ENV,
  daemonPackageFile,
  RELEASES_ENV,
  releaseSources,
} from '../daemon/update'
import { CLOSE_GRACE_MS } from './limits'
import { streamTransport } from './stream-transport'

/** The program run as ssh, and arguments before Kettu's own; tests run a fake one with node. */
export interface SshProgram {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

export const SYSTEM_SSH: SshProgram = { command: 'ssh', args: [] }

/** Where the daemon takes channels from SSH: its loopback, which only that machine reaches. */
export const SSH_LOOPBACK = '127.0.0.1'

/**
 * Before the user's config, which these override: no prompt, as nobody could answer one; no agent
 * or X11 forwarding and none of the config's port forwards, which nothing here needs; no
 * RemoteCommand, which the scripts and -W replace; and INFO, so a refused forward says why.
 */
export const OPTIONS = [
  '-T',
  '-a',
  '-x',
  ...['-o', 'BatchMode=yes'],
  ...['-o', 'ConnectTimeout=15'],
  ...['-o', 'ServerAliveInterval=15'],
  ...['-o', 'ServerAliveCountMax=3'],
  ...['-o', 'ClearAllForwardings=yes'],
  ...['-o', 'RemoteCommand=none'],
  ...['-o', 'LogLevel=INFO'],
]

/**
 * The machine, last on ssh's command line, after the port and key file of an address typed by
 * hand; the key file with `IdentitiesOnly`, so ssh offers it instead of the agent's keys.
 */
export function addressArgs(address: SshAddress): string[] {
  return [
    ...(address.sshPort === undefined ? [] : ['-p', String(address.sshPort)]),
    ...(address.identityFile === undefined
      ? []
      : ['-i', address.identityFile, '-o', 'IdentitiesOnly=yes']),
    '--',
    address.target,
  ]
}

/** What kept ssh from a machine, from what it printed. */
export type SshProblem =
  | 'missing'
  | 'unreachable'
  | 'auth'
  | 'host_unknown'
  | 'host_changed'
  /** The server does not forward connections. */
  | 'forwarding'
  /** Nothing took the forwarded connection on that machine. */
  | 'refused'

const PROBLEMS: [RegExp, SshProblem][] = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .+ has changed/i, 'host_changed'],
  [/Host key verification failed|No \S+ host key is known for/i, 'host_unknown'],
  [/administratively prohibited/i, 'forwarding'],
  [/open failed|stdio forwarding failed/i, 'refused'],
  [/Permission denied|Too many authentication failures|No more authentication methods/i, 'auth'],
  [
    /Could not resolve hostname|Temporary failure in name resolution|Name or service not known|nodename nor servname provided|connect to host|Connection refused|timed out|No route to host|Network is unreachable|Connection closed by|Connection reset|kex_exchange_identification|ssh_exchange_identification|banner exchange/i,
    'unreachable',
  ],
]

/** Why ssh failed, from its own messages; null when they say nothing known. */
export function sshProblem(stderr: string): SshProblem | null {
  return PROBLEMS.find(([pattern]) => pattern.test(stderr))?.[1] ?? null
}

/** The end of some output, at most `count` lines that hold something and the detail's length. */
export function lastLines(text: string, count = 15): string {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
  return lines.slice(-count).join('\n').slice(-MAX_FAILURE_DETAIL)
}

/** How long a script may run: setting up is quick, installing downloads the package. */
export const SETUP_TIMEOUT_MS = 60_000
export const INSTALL_TIMEOUT_MS = 10 * 60_000

/** Output kept of a script's run, from the end. */
const MAX_OUTPUT = 256 * 1024

/** How long output may go on after ssh exited. */
const OUTPUT_WAIT_MS = 1_000

export interface SshRun {
  /** The exit code; 255 is ssh's own failure, null when it was killed. */
  code: number | null
  stdout: string
  stderr: string
  /** Why ssh itself failed, or null when it did not or said nothing known. */
  problem: SshProblem | null
}

const keepEnd = (kept: string, chunk: string): string => {
  const next = kept + chunk
  return next.length > MAX_OUTPUT ? next.slice(-MAX_OUTPUT) : next
}

/**
 * Runs `script` in `sh -s` on the machine, which the user's shell starts whatever it is. Settles
 * once ssh exits, is killed for taking too long, or `signal` aborts; null when it was aborted.
 */
export function runSsh(
  program: SshProgram,
  address: SshAddress,
  script: string,
  options: { timeoutMs: number; signal: AbortSignal },
): Promise<SshRun | null> {
  return spawnSshCommand(program, address, 'sh -s', options, (stdin) => {
    stdin.end(script)
  })
}

/**
 * Streams a local file's raw bytes into `remoteCommand` over SSH stdin without buffering the whole
 * archive in memory. Settles once ssh exits, times out, or `signal` aborts; null when aborted.
 */
export function pipeFileOverSsh(
  program: SshProgram,
  address: SshAddress,
  remoteCommand: string,
  filePath: string,
  options: { timeoutMs: number; signal: AbortSignal },
): Promise<SshRun | null> {
  return spawnSshCommand(program, address, remoteCommand, options, (stdin, fail) => {
    const stream = createReadStream(filePath)
    const cleanup = (): void => {
      stream.destroy()
    }
    options.signal.addEventListener('abort', cleanup, { once: true })
    stream.once('error', (error: Error) => {
      options.signal.removeEventListener('abort', cleanup)
      stdin.destroy()
      fail(error.message)
    })
    stdin.once('close', () => {
      options.signal.removeEventListener('abort', cleanup)
      stream.destroy()
    })
    stream.pipe(stdin)
  })
}

function spawnSshCommand(
  program: SshProgram,
  address: SshAddress,
  remoteCommand: string,
  options: { timeoutMs: number; signal: AbortSignal },
  feedStdin: (stdin: Writable, fail: (message: string) => void) => void,
): Promise<SshRun | null> {
  return new Promise((resolve) => {
    if (options.signal.aborted) return resolve(null)
    const args = [...program.args, ...OPTIONS, ...addressArgs(address), remoteCommand]
    const child = spawn(program.command, args, {
      env: program.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (run: SshRun | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      resolve(run)
    }
    const abort = (): void => {
      child.kill()
      finish(null)
    }
    const timer = setTimeout(() => {
      child.kill()
      stderr += `\n${t('remote.sshTooSlow')}\n`
    }, options.timeoutMs)
    options.signal.addEventListener('abort', abort, { once: true })
    child.stdout
      .setEncoding('utf8')
      .on('data', (chunk: string) => (stdout = keepEnd(stdout, chunk)))
    child.stderr
      .setEncoding('utf8')
      .on('data', (chunk: string) => (stderr = keepEnd(stderr, chunk)))
    // ssh that exits before reading all of stdin breaks the pipe; its exit says why.
    child.stdin.on('error', () => {})
    child.once('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT'
      finish({ code: null, stdout, stderr: error.message, problem: missing ? 'missing' : null })
    })
    const exited = (code: number | null): void =>
      finish({ code, stdout, stderr, problem: code === 255 ? sshProblem(stderr) : null })
    child.once('close', exited)
    // A process ssh leaves behind, as a ControlPersist master, may hold its output open.
    child.once('exit', (code) => setTimeout(() => exited(code), OUTPUT_WAIT_MS).unref())
    feedStdin(child.stdin, (message) => {
      stderr = keepEnd(stderr, `${message}\n`)
      child.kill()
      finish({ code: 1, stdout, stderr, problem: null })
    })
  })
}

/** What a device sends to `kettu ssh-setup` to be recorded, as pairing would add it. */
export interface SshDevice {
  publicKey: string
  name: string
  kind: string
  platform: string
  model: string
}

/** What `kettu ssh-setup` prints of the host. */
export interface SshHostInfo {
  /** Its X25519 public key, in base64. */
  publicKey: string
  name: string
  platform: Platform
  version: string
  /** The port it takes channels on, on its loopback. */
  port: number
  /** Whether the daemon runs under its installed service; absent from older daemons. */
  service?: boolean
}

export interface SshSetupReport {
  /** `uname -s` and `uname -m`, or null when the machine runs no POSIX shell. */
  system: { os: string; arch: string } | null
  /** The daemon's version, or null when none is installed. */
  version: string | null
  host: SshHostInfo | null
  /** Whether the running daemon runs as a service; false in the foreground, null when unknown. */
  service: boolean | null
  /** How `kettu ssh-setup` exited when it failed. */
  failed: number | null
}

const MARK = 'kettu-ssh'

/**
 * Says the machine's system and the daemon's version, if one is installed, and runs its
 * `kettu ssh-setup`, which records `device` when there is one and prints the host. The link the
 * install script makes is tried first, since a shell started over SSH may not have it on its PATH.
 * Older daemons omit `service` from `ssh-setup`, so their running mode is read from `kettu status`.
 */
export function setupScript(device: SshDevice | null): string {
  const request = quotePosix(JSON.stringify(device ? { device } : {}))
  return [
    `printf '${MARK} system %s %s\\n' "$(uname -s 2>/dev/null)" "$(uname -m 2>/dev/null)"`,
    'kettu=$HOME/.local/bin/kettu',
    `[ -x "$kettu" ] || kettu=$(command -v kettu 2>/dev/null) || kettu=''`,
    'if [ -n "$kettu" ]; then',
    `  printf '${MARK} version %s\\n' "$("$kettu" --version 2>/dev/null | head -n 1)"`,
    `  if host=$("$kettu" ssh-setup ${request}); then`,
    `    printf '${MARK} host %s\\n' "$host"`,
    '    case $host in',
    `      *',"service":true}'* | *',"service":false}'*) ;;`,
    '      *)',
    `        daemon_status=$("$kettu" status 2>/dev/null | sed -n '1p')`,
    '        case $daemon_status in',
    `          *' is running as a service'*) printf '${MARK} service 1\\n' ;;`,
    `          *' is running in the foreground'*) printf '${MARK} service 0\\n' ;;`,
    '        esac',
    '        ;;',
    '    esac',
    '  else',
    `    printf '${MARK} exit %s\\n' "$?"`,
    '  fi',
    'fi',
    '',
  ].join('\n')
}

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/

function parseHostInfo(text: string): SshHostInfo | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const { publicKey, name, platform, version, port, service } = value as Record<string, unknown>
  const isText = (item: unknown): item is string =>
    typeof item === 'string' && item.length > 0 && item.length <= 256
  if (!isText(publicKey) || !isText(name) || !isText(platform) || !isText(version)) return null
  if (!Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65535) return null
  return {
    publicKey,
    name,
    platform: platform as Platform,
    version,
    port: port as number,
    ...(typeof service === 'boolean' ? { service } : {}),
  }
}

/** What the setup script printed. */
export function parseSetupReport(stdout: string): SshSetupReport {
  const report: SshSetupReport = {
    system: null,
    version: null,
    host: null,
    service: null,
    failed: null,
  }
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(`${MARK} `)) continue
    const [, field, ...rest] = line.split(' ')
    const value = rest.join(' ').trim()
    if (field === 'system') {
      const [os = '', arch = ''] = rest
      report.system = { os, arch }
    } else if (field === 'version') {
      report.version = VERSION.test(value) ? value : null
    } else if (field === 'host') {
      report.host = parseHostInfo(value)
      if (report.host?.service !== undefined) report.service = report.host.service
    } else if (field === 'service' && report.service === null) {
      if (value === '1') report.service = true
      else if (value === '0') report.service = false
    } else if (field === 'exit') {
      report.failed = Number.parseInt(value, 10)
    }
  }
  return report
}

/**
 * `uname -s` and `uname -m` the daemon has no package for, as "FreeBSD amd64"; null for Linux and
 * macOS on x64 and arm64, which the install script checks further, as for glibc or Rosetta.
 */
export function unsupportedSystem(system: SshSetupReport['system']): string | null {
  if (!system) return null
  const supported =
    (system.os === 'Linux' || system.os === 'Darwin') &&
    ['x86_64', 'amd64', 'aarch64', 'arm64'].includes(system.arch)
  return supported ? null : `${system.os} ${system.arch}`.trim()
}

/**
 * The release's install script for `version`, which checks the package against `checksums`, the
 * text of the release's checksums as this computer verified it, instead of downloading them. Its
 * output is on one stream so its last lines read in order, and the download place of
 * `KETTU_RELEASES_URL` is passed on when this computer names one.
 */
export function installRun(
  version: string,
  checksums: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { noService?: boolean },
): string {
  const releases = env[RELEASES_ENV]?.trim()
  const extra = options?.noService ? ' --no-service' : ''
  return [
    'exec 2>&1',
    `set -- --version ${quotePosix(version)}${extra}`,
    `${CHECKSUMS_ENV}=${quotePosix(checksums)}`,
    `export ${CHECKSUMS_ENV}`,
    ...(releases ? [`${RELEASES_ENV}=${quotePosix(releases)}`, `export ${RELEASES_ENV}`] : []),
    installScript,
  ].join('\n')
}

/** A verified remote install script together with its signed release checksums text. */
export interface VerifiedInstallPlan {
  script: string
  checksums: string
}

/**
 * Resolves the signed release checksums for `version` and builds the remote `installRun` script,
 * returning both so a local-relay fallback can reuse the verified checksums without re-fetching.
 */
export async function verifiedInstallPlan(
  version: string,
  requests: SignedRequests,
  env: NodeJS.ProcessEnv = process.env,
  options?: { noService?: boolean },
): Promise<VerifiedInstallPlan> {
  const checksums = await signedChecksums(requests, releaseSources(env[RELEASES_ENV]), version)
  return { script: installRun(version, checksums, env, options), checksums }
}

/**
 * `installRun` for `version` with the checksums taken, signed, from the first place that serves
 * them, which are the places the machine downloads the package from. Rejects, saying why, when
 * none does, so nothing runs there on the word of a place alone.
 */
export async function verifiedInstallRun(
  version: string,
  requests: SignedRequests,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const plan = await verifiedInstallPlan(version, requests, env)
  return plan.script
}

const REMOTE_DOWNLOAD_FAILURE_PATTERNS = [
  /kettu install:\s*Could not download\b/i,
  /kettu install:\s*Downloading needs curl or wget\b/i,
  /\bCould not download\s+(?:https?:\/\/|from\s)/i,
  /\bcurl:\s*\((?:6|7|28|35|52|56|60)\)/i,
  /\b(?:SSL_ERROR_SYSCALL|Could not resolve host|Failed to connect to|Connection timed out|Operation timed out|Connection reset by peer|Network is unreachable|No route to host|Temporary failure in name resolution)\b/i,
]

const NON_DOWNLOAD_INSTALL_PATTERNS = [
  /Installed the Kettu daemon/i,
  /Could not set up the service/i,
  /service is not set up/i,
  /cannot run the Kettu daemon/i,
  /needs glibc/i,
  /systems with musl/i,
  /Apple silicon/i,
  /is not the Kettu daemon's/i,
  /links to .+, not to a Kettu daemon/i,
]

/**
 * Whether a failed remote `install.sh` run failed while downloading the package (network, TLS,
 * timeout, or missing `curl`/`wget`) and should automatically fall back to local download + SSH
 * pipe transfer.
 */
export function isRemoteDownloadFailure(run: SshRun): boolean {
  if (run.code === 0 || run.code === null || run.code === 255 || run.problem !== null) {
    return false
  }
  const combined = `${run.stdout}\n${run.stderr}`
  if (NON_DOWNLOAD_INSTALL_PATTERNS.some((pattern) => pattern.test(combined))) return false
  return REMOTE_DOWNLOAD_FAILURE_PATTERNS.some((pattern) => pattern.test(combined))
}

const SAFE_PACKAGE_FILE = /^kettu-daemon-(?:linux|darwin)-(?:x64|arm64)\.tar\.gz$/
const SHA256_HEX = /^[0-9a-f]{64}$/i
const ARCHIVE_MARK = `${MARK} archive `
const CLEANUP_TIMEOUT_MS = 10_000

/**
 * Maps a remote machine's `uname -s` / `uname -m` (and optional macOS Rosetta indicator) to its
 * release archive filename, or null when unsupported.
 */
export function remotePackageFile(
  system: SshSetupReport['system'],
  rosetta = false,
): string | null {
  if (!system) return null
  const platform: NodeJS.Platform | null =
    system.os === 'Linux' ? 'linux' : system.os === 'Darwin' ? 'darwin' : null
  if (!platform) return null
  let arch: string | null = null
  if (system.arch === 'x86_64' || system.arch === 'amd64') {
    arch = platform === 'darwin' && rosetta ? 'arm64' : 'x64'
  } else if (system.arch === 'aarch64' || system.arch === 'arm64') {
    arch = 'arm64'
  }
  if (!arch) return null
  try {
    return daemonPackageFile(platform, arch)
  } catch {
    return null
  }
}

/** Probed remote OS, CPU architecture, and Rosetta translation status. */
export interface ProbedRemoteSystem {
  os: string
  arch: string
  rosetta: boolean
}

/** Script that probes `uname -s`, `uname -m`, and (on macOS) Rosetta translation status. */
export function probeSystemScript(): string {
  return [
    `os=$(uname -s 2>/dev/null || true)`,
    `arch=$(uname -m 2>/dev/null || true)`,
    `rosetta=0`,
    `if [ "$os" = Darwin ]; then`,
    `  if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then rosetta=1; fi`,
    `fi`,
    `printf '${MARK} probe %s %s %s\\n' "$os" "$arch" "$rosetta"`,
    '',
  ].join('\n')
}

/** Parses the output of `probeSystemScript()`. */
export function parseProbedSystem(stdout: string): ProbedRemoteSystem | null {
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(`${MARK} probe `)) continue
    const [os = '', arch = '', rosetta = '0'] = line
      .slice(`${MARK} probe `.length)
      .trim()
      .split(' ')
    if (!os || !arch) return null
    return { os, arch, rosetta: rosetta === '1' }
  }
  return null
}

/** Probes the remote machine's OS, arch, and macOS Rosetta status over SSH. */
export async function probeRemoteSystem(
  program: SshProgram,
  address: SshAddress,
  options: { timeoutMs: number; signal: AbortSignal },
): Promise<ProbedRemoteSystem | null> {
  const run = await runSsh(program, address, probeSystemScript(), options)
  if (!run || run.code !== 0) return null
  return parseProbedSystem(run.stdout)
}

/**
 * Builds the shell-portable remote command that receives a verified daemon tarball on stdin,
 * writes it into a private `0700` temp directory, verifies its SHA-256 on the remote host, and
 * prints its path. Uses no single quotes, backslashes, or `!` inside the outer single-quoted
 * `sh -c` argument so it executes identically under sh, bash, zsh, csh, tcsh, and fish.
 */
export function transferArchiveCommand(fileName: string, expectedSha256: string): string {
  if (!SAFE_PACKAGE_FILE.test(fileName)) {
    throw new Error(`Unsupported daemon archive name: ${fileName}`)
  }
  const expected = expectedSha256.trim().toLowerCase()
  if (!SHA256_HEX.test(expected)) {
    throw new Error(`Invalid SHA-256 digest for ${fileName}`)
  }
  const inner = [
    'set -eu',
    'umask 077',
    'base=${TMPDIR:-/tmp}',
    'd=$(mktemp -d "$base/kettu-ssh-install.XXXXXX")',
    `f="$d/${fileName}"`,
    'cat > "$f" || { rm -rf "$d"; exit 1; }',
    'if command -v sha256sum >/dev/null 2>&1; then set -- $(sha256sum "$f"); got=$1',
    'elif command -v shasum >/dev/null 2>&1; then set -- $(shasum -a 256 "$f"); got=$1',
    'else rm -rf "$d"; echo "kettu install: Checking the download needs sha256sum or shasum" >&2; exit 1',
    'fi',
    `case "$got" in ${expected}) ;; *) rm -rf "$d"; echo "kettu install: Transferred package does not match its checksum" >&2; exit 1 ;; esac`,
    `echo "${ARCHIVE_MARK}$f"`,
  ].join('; ')
  return `sh -c '${inner}'`
}

/** Extracts and validates the remote archive path printed by `transferArchiveCommand()`. */
export function parseTransferredArchive(stdout: string): string | null {
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(ARCHIVE_MARK)) continue
    const value = line.slice(ARCHIVE_MARK.length).trim()
    if (!value || !value.startsWith('/')) return null
    if (/[\r\n\0]/.test(value)) return null
    if (value.split('/').includes('..')) return null
    if (!SAFE_PACKAGE_FILE.test(path.posix.basename(value))) return null
    return value
  }
  return null
}

/**
 * Builds the remote `install.sh` script that installs from an already-transferred local archive
 * (`--local-archive`), running `install.sh` inside a subshell so an outer `EXIT`/`INT`/`TERM` trap
 * always removes the remote temporary directory without colliding with `install.sh`'s own trap.
 */
export function localArchiveInstallRun(
  version: string,
  checksums: string,
  archivePath: string,
  cleanupDir?: string,
  options?: { noService?: boolean },
): string {
  const quotedArchive = quotePosix(archivePath)
  const quotedCleanup = cleanupDir ? quotePosix(cleanupDir) : null
  const extra = options?.noService ? ' --no-service' : ''
  return [
    'exec 2>&1',
    ...(quotedCleanup
      ? [
          `cleanup_relay_dir() { rm -rf -- ${quotedCleanup}; }`,
          'trap cleanup_relay_dir EXIT INT TERM',
        ]
      : []),
    '(',
    `set -- --version ${quotePosix(version)} --local-archive ${quotedArchive}${extra}`,
    `${CHECKSUMS_ENV}=${quotePosix(checksums)}`,
    `export ${CHECKSUMS_ENV}`,
    installScript,
    ')',
    '',
  ].join('\n')
}

export interface RelayInstallOptions {
  program: SshProgram
  address: SshAddress
  version: string
  /** Known remote system from `setupScript`, or null to probe over SSH. */
  system: SshSetupReport['system']
  requests: SignedRequests
  /** Pre-verified signed checksums if already fetched for the direct attempt. */
  checksums?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal: AbortSignal
  log?: (level: 'info' | 'warn', message: string) => void
  /** Local temp parent directory for staged package downloads (tests may inject). */
  tmpDir?: string
}

/**
 * Local-relayed SSH daemon install fallback for air-gapped or restricted-network remote hosts:
 * probes the remote OS/arch (if needed), downloads and SHA-256-verifies the daemon package locally
 * against signed release checksums, streams the archive over SSH into a private temp dir with
 * remote SHA-256 verification, runs `install.sh --local-archive`, and cleans up all temp files.
 */
export async function relayInstallOverSsh(options: RelayInstallOptions): Promise<SshRun | null> {
  const {
    program,
    address,
    version,
    requests,
    env = process.env,
    timeoutMs = INSTALL_TIMEOUT_MS,
    signal,
    log,
    tmpDir,
  } = options
  if (signal.aborted) return null

  const needsProbe =
    !options.system ||
    (options.system.os === 'Darwin' &&
      (options.system.arch === 'x86_64' || options.system.arch === 'amd64'))
  let fileName = needsProbe ? null : remotePackageFile(options.system)
  if (!fileName) {
    const probed = await probeRemoteSystem(program, address, {
      timeoutMs: SETUP_TIMEOUT_MS,
      signal,
    })
    if (signal.aborted) return null
    fileName = probed
      ? remotePackageFile({ os: probed.os, arch: probed.arch }, probed.rosetta)
      : remotePackageFile(options.system)
  }
  if (!fileName) {
    const desc = options.system ? `${options.system.os} ${options.system.arch}`.trim() : 'unknown'
    return {
      code: 1,
      stdout: '',
      stderr: `kettu install: The Kettu daemon has no package for remote system (${desc})\n`,
      problem: null,
    }
  }

  const sources = releaseSources(env[RELEASES_ENV])
  let checksums = options.checksums
  if (!checksums) {
    try {
      checksums = await signedChecksums(requests, sources, version)
    } catch (error) {
      if (signal.aborted) return null
      return {
        code: 1,
        stdout: '',
        stderr: `kettu install: ${(error as Error).message}\n`,
        problem: null,
      }
    }
  }

  const expectedSha256 = checksumForFile(checksums, fileName)
  if (!expectedSha256) {
    return {
      code: 1,
      stdout: '',
      stderr: `kettu install: The signed checksums list no ${fileName}; nothing was installed\n`,
      problem: null,
    }
  }

  log?.(
    'info',
    `Remote download failed; falling back to local download and SSH relay for ${fileName} (v${version})`,
  )

  let downloaded: Awaited<ReturnType<typeof downloadVerifiedPackage>>
  try {
    downloaded = await downloadVerifiedPackage({
      version,
      fileName,
      expectedSha256,
      sources,
      userAgent: requests.userAgent,
      fetch: requests.fetch,
      signal,
      ...(tmpDir ? { tmpDir } : {}),
      onLog: (message) => log?.('info', `Local relay download: ${message}`),
    })
  } catch (error) {
    if (signal.aborted) return null
    return {
      code: 1,
      stdout: '',
      stderr: `kettu install: Local relay download failed: ${(error as Error).message}\n`,
      problem: null,
    }
  }

  let remoteDir: string | null = null
  let remoteCleanedByInstall = false
  try {
    log?.(
      'info',
      `Verified local package ${fileName} (${downloaded.bytes} bytes, sha256 ${downloaded.sha256.slice(0, 12)}...); transferring over SSH`,
    )
    const transferCmd = transferArchiveCommand(fileName, expectedSha256)
    const transfer = await pipeFileOverSsh(program, address, transferCmd, downloaded.filePath, {
      timeoutMs,
      signal,
    })
    if (!transfer) return null
    if (transfer.problem || transfer.code !== 0) return transfer

    const remoteArchive = parseTransferredArchive(transfer.stdout)
    if (!remoteArchive) {
      return {
        code: 1,
        stdout: transfer.stdout,
        stderr:
          transfer.stderr ||
          'kettu install: Could not determine transferred archive path on remote host\n',
        problem: null,
      }
    }
    remoteDir = path.posix.dirname(remoteArchive)

    log?.('info', `Remote package verified over SSH; installing Kettu daemon v${version}`)
    const script = localArchiveInstallRun(version, checksums, remoteArchive, remoteDir)
    const install = await runSsh(program, address, script, { timeoutMs, signal })
    if (install && install.problem === null && install.code !== null && install.code !== 255) {
      remoteCleanedByInstall = true
    }
    if (install?.code === 0) {
      log?.('info', `Local-relayed SSH daemon install succeeded for v${version}`)
    }
    return install
  } finally {
    await rm(downloaded.stageDir, { recursive: true, force: true }).catch(() => {})
    if (remoteDir && !remoteCleanedByInstall) {
      const cleanupController = new AbortController()
      await runSsh(program, address, `rm -rf -- ${quotePosix(remoteDir)}\n`, {
        timeoutMs: CLEANUP_TIMEOUT_MS,
        signal: cleanupController.signal,
      }).catch(() => {})
    }
  }
}

/**
 * The uninstall script, with its output on one stream as the install's, deleting the daemon's data
 * and logs too with `data`.
 */
export function uninstallRun(data: boolean): string {
  return ['exec 2>&1', data ? 'set -- --data' : 'set --', uninstallScript].join('\n')
}

const UNINSTALL_MARK = 'kettu-uninstall'

/** What the uninstall script printed of how it ended. */
export interface UninstallReport {
  /** It ran to its end. */
  done: boolean
  /** The `kettu` it left alone, as the install script did not install it. */
  foreign: string | null
  /** A daemon still ran outside the service, so only the service was removed. */
  running: boolean
}

export function parseUninstallReport(stdout: string): UninstallReport {
  const report: UninstallReport = { done: false, foreign: null, running: false }
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(`${UNINSTALL_MARK} `)) continue
    const [field = '', ...rest] = line.slice(UNINSTALL_MARK.length + 1).split(' ')
    if (field === 'done') report.done = true
    else if (field === 'running') report.running = true
    else if (field === 'foreign') report.foreign = rest.join(' ').slice(0, MAX_FAILURE_DETAIL)
  }
  return report
}

/**
 * Each connection to the daemon through `ssh -W`, one ssh each, and why the last one ended when
 * ssh failed.
 */
export class SshForward {
  private stderr = ''
  private exitCode: number | null = null
  private closed: Promise<void> | null = null

  constructor(
    private readonly program: SshProgram,
    private readonly address: SshAddress,
  ) {}

  /** Why the last ssh failed, or null while it runs or when it said nothing known. */
  problem(): SshProblem | null {
    if (this.exitCode === -1) return 'missing'
    if (this.exitCode === 255) return sshProblem(this.stderr)
    return this.exitCode === null && this.stderr ? sshProblem(this.stderr) : null
  }

  /** The end of what the last ssh said. */
  detail(): string {
    return lastLines(this.stderr)
  }

  /** Waits briefly for ssh's exit and stderr stream to finish closing after a failed dial. */
  async settle(timeoutMs = 500, signal?: AbortSignal): Promise<void> {
    if (!this.closed || signal?.aborted) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref()
        if (signal) {
          onAbort = () => resolve()
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
    clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }

  /** Starts ssh; the transport is its standard input and output, closed once ssh exits. */
  readonly connect = (address: DirectAddress, signal: AbortSignal): Promise<Transport> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      this.stderr = ''
      this.exitCode = null
      let markClosed!: () => void
      this.closed = new Promise<void>((done) => {
        markClosed = done
      })
      const forward = `${address.host}:${address.port}`
      const child = spawn(
        this.program.command,
        [...this.program.args, ...OPTIONS, '-W', forward, ...addressArgs(this.address)],
        {
          env: this.program.env ?? process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      const abort = (): void => {
        child.kill()
        markClosed()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        this.stderr = keepEnd(this.stderr, chunk).slice(-MAX_FAILURE_DETAIL * 4)
      })
      child.once('error', (error: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', abort)
        if (error.code === 'ENOENT') this.exitCode = -1
        markClosed()
        reject(error)
      })
      child.once('exit', (code) => {
        this.exitCode = code
      })
      child.once('close', (code) => {
        if (this.exitCode === null) this.exitCode = code
        markClosed()
      })
      child.once('spawn', () => {
        signal.removeEventListener('abort', abort)
        const stream = Duplex.from({ readable: child.stdout, writable: child.stdin })
        // The transport ends with ssh, whichever side it was that ended the connection.
        child.once('close', () => stream.destroy())
        const transport = streamTransport(stream)
        resolve({
          ...transport,
          close: () => {
            // The end of its input closes the forward; ssh that lingers is stopped.
            transport.close()
            setTimeout(() => child.kill(), CLOSE_GRACE_MS).unref()
          },
        })
      })
    })
}
