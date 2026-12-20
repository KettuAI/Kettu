// Reaching a local WSL 2 distribution on Windows through `wsl.exe`, mirroring `ssh.ts`:
// short setup/install scripts run via `wsl.exe -d <distro> --cd ~ --exec sh -s`, each encrypted
// channel bridges stdio to the daemon's 127.0.0.1 loopback listener via `kettu bridge <port>`,
// and `WslKeepalive` holds one lightweight hidden `wsl.exe` handle per active distribution so
// Windows WSLService does not idle-stop the distribution when terminals close.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { Duplex, type Writable } from 'node:stream'
import { MAX_FAILURE_DETAIL } from '@shared/remote/hosts'
import type { DirectAddress } from '@shared/remote/protocol'
import type { Transport } from '@shared/remote/transport'
import { quotePosix } from '../agent-host/quote'
import { downloadVerifiedPackage } from '../daemon/package-download'
import { signedChecksums, type SignedRequests } from '../daemon/signed-release'
import { checksumForFile, RELEASES_ENV, releaseSources } from '../daemon/update'
import { CLOSE_GRACE_MS } from './limits'
import {
  INSTALL_TIMEOUT_MS,
  isRemoteDownloadFailure,
  lastLines,
  localArchiveInstallRun,
  parseSetupReport,
  parseTransferredArchive,
  remotePackageFile,
  setupScript,
  SETUP_TIMEOUT_MS,
  transferArchiveCommand,
  type SshDevice,
  type SshSetupReport,
} from './ssh'
import { streamTransport } from './stream-transport'

/** The program run as wsl.exe, and arguments before Kettu's own; tests inject a node fake. */
export interface WslProgram {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

/** Resolves trusted `%SystemRoot%\System32\wsl.exe` on Windows, falling back to `wsl.exe`. */
export function defaultWslProgram(
  env: NodeJS.ProcessEnv = process.env,
  hasFile: (target: string) => boolean = existsSync,
): WslProgram {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows'
  const candidate = path.win32.join(systemRoot, 'System32', 'wsl.exe')
  return { command: hasFile(candidate) ? candidate : 'wsl.exe', args: [] }
}

/** Decodes raw `wsl.exe` output (UTF-16LE with/without BOM, or UTF-8). */
export function decodeWslBuffer(data: Buffer): string {
  if (data.length === 0) return ''
  const hasBom = data.length >= 2 && data[0] === 0xff && data[1] === 0xfe
  const decoded = hasBom || data.includes(0) ? data.toString('utf16le') : data.toString('utf8')
  return decoded
    .replace(/^\uFEFF/, '')
    .replaceAll('\0', '')
    .replace(/\r\n?/g, '\n')
}

export type WslProblem =
  'missing' | 'not_found' | 'uninitialized' | 'unsupported_version' | 'refused'

const WSL_PROBLEMS: [RegExp, WslProblem][] = [
  [
    /WSL_E_DISTRO_NOT_FOUND|0x8004032d|no distribution with the supplied name|没有具有所提供名称的分发/i,
    'not_found',
  ],
  [
    /WslRegisterDistribution|0x80070490|create a default UNIX user|Enter new UNIX username|Installing, this may take a few minutes/i,
    'uninitialized',
  ],
  [/cannot reach 127\.0\.0\.1:|ECONNREFUSED/i, 'refused'],
]

export function wslProblem(output: string): WslProblem | null {
  return WSL_PROBLEMS.find(([pattern]) => pattern.test(output))?.[1] ?? null
}

const MAX_OUTPUT = 256 * 1024
const WSL_MARK = 'kettu-wsl'
const CLEANUP_TIMEOUT_MS = 10_000

const keepEnd = (kept: string, chunk: string): string => {
  const joined = kept + chunk
  return joined.length <= MAX_OUTPUT ? joined : joined.slice(-MAX_OUTPUT)
}

export interface WslRun {
  code: number | null
  stdout: string
  stderr: string
  problem: WslProblem | null
}

/**
 * Kills only the given `wsl.exe` child process tree (never invoking `wsl --shutdown` or
 * `wsl --terminate` so other applications using WSL are unaffected).
 */
export function killWslChildTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  platform: NodeJS.Platform = process.platform,
): void {
  const pid = child.pid
  if (platform === 'win32' && typeof pid === 'number' && pid > 0) {
    const systemRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || 'C:\\Windows'
    const taskkill = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
    execFile(taskkill, ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {
      try {
        child.kill()
      } catch {
        // Already exited.
      }
    })
    return
  }
  try {
    child.kill()
  } catch {
    // Already exited.
  }
}

/**
 * Builds `wsl.exe` arguments that bypass the distribution's default shell via `--exec`.
 * Passing `--` instead of `--exec` hands the command line to the default Linux shell, which
 * re-expands double-quoted `$var` references inside `sh -c "..."` before `/bin/sh` runs.
 */
export function wslExecArgs(
  program: Pick<WslProgram, 'args'>,
  distro: string,
  command: readonly string[],
): string[] {
  return [...program.args, '-d', distro, '--cd', '~', '--exec', ...command]
}

const wslKettuCommand = (subcommand: string): string =>
  `k="$HOME/.local/bin/kettu"; [ -x "$k" ] || k=$(command -v kettu 2>/dev/null || true); [ -n "$k" ] || { echo "kettu: command not found" >&2; exit 127; }; exec "$k" ${subcommand}`

/** Runs a POSIX shell script inside a local WSL distribution via `wsl.exe -d <distro> --cd ~ --exec sh -s`. */
export function runWsl(
  program: WslProgram,
  distro: string,
  script: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<WslRun | null> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve(null)
    const env = { ...(program.env ?? process.env), WSL_UTF8: '1' }
    const child = spawn(program.command, wslExecArgs(program, distro, ['sh', '-s']), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutLen = 0
    let stderrLen = 0
    let settled = false

    const done = (result: WslRun | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      resolve(result)
    }
    const abort = (): void => {
      killWslChildTree(child)
      done(null)
    }
    const timer = setTimeout(() => {
      killWslChildTree(child)
      const stdout = decodeWslBuffer(Buffer.concat(stdoutChunks))
      const stderr = decodeWslBuffer(Buffer.concat(stderrChunks))
      done({
        code: null,
        stdout,
        stderr: stderr || 'Timed out waiting for WSL command',
        problem: wslProblem(`${stdout}\n${stderr}`),
      })
    }, options.timeoutMs)

    options.signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
      stdoutLen += chunk.length
      while (stdoutLen > MAX_OUTPUT && stdoutChunks.length > 1) {
        stdoutLen -= stdoutChunks.shift()!.length
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
      stderrLen += chunk.length
      while (stderrLen > MAX_OUTPUT && stderrChunks.length > 1) {
        stderrLen -= stderrChunks.shift()!.length
      }
    })
    child.stdin.on('error', () => {})
    child.once('error', (error: NodeJS.ErrnoException) =>
      done({
        code: null,
        stdout: '',
        stderr: error.message,
        problem: error.code === 'ENOENT' ? 'missing' : null,
      }),
    )
    child.once('close', (code) => {
      const stdout = decodeWslBuffer(Buffer.concat(stdoutChunks))
      const stderr = decodeWslBuffer(Buffer.concat(stderrChunks))
      done({
        code,
        stdout,
        stderr,
        problem: code === 0 ? null : wslProblem(`${stdout}\n${stderr}`),
      })
    })
    child.stdin.end(script)
  })
}

export interface WslSetupReport extends SshSetupReport {
  /** Whether systemd is active as PID 1 inside the WSL distribution (`/run/systemd/system`). */
  systemd: boolean | null
}

/**
 * Probes system, systemd availability, installed `kettu` version, and runs `kettu ssh-setup`
 * inside a local WSL distribution.
 */
export function wslSetupScript(device: SshDevice | null): string {
  return [
    'cd "$HOME" 2>/dev/null || true',
    `if [ -d /run/systemd/system ]; then printf '${WSL_MARK} systemd 1\\n'; else printf '${WSL_MARK} systemd 0\\n'; fi`,
    setupScript(device),
  ].join('\n')
}

export function parseWslSetupReport(stdout: string): WslSetupReport {
  const base = parseSetupReport(stdout)
  let systemd: boolean | null = null
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    if (!line.startsWith(`${WSL_MARK} `)) continue
    const [, field, value = ''] = line.split(' ')
    if (field === 'systemd') {
      if (value.trim() === '1') systemd = true
      else if (value.trim() === '0') systemd = false
    }
  }
  return { ...base, systemd }
}

/** Attempts to start an already-installed `kettu.service` user unit inside a systemd WSL distro. */
export function startSystemdServiceScript(): string {
  return [
    'cd "$HOME" 2>/dev/null || true',
    'uid=$(id -u 2>/dev/null || true)',
    'if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -n "$uid" ] && [ -d "/run/user/$uid" ]; then',
    '  export XDG_RUNTIME_DIR="/run/user/$uid"',
    'fi',
    'if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then',
    '  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"',
    'fi',
    'if command -v systemctl >/dev/null 2>&1; then',
    '  systemctl --user start kettu.service 2>/dev/null || true',
    'fi',
    '',
  ].join('\n')
}

/** Whether a failed WSL `install.sh` failed on unsupported libc/arch/system. */
export function isWslUnsupportedInstallOutput(output: string): boolean {
  return /needs glibc|systems with musl|has no package for|cannot run the Kettu daemon/i.test(
    output,
  )
}

function pipeFileToWsl(
  program: WslProgram,
  distro: string,
  command: string,
  filePath: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<WslRun | null> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve(null)
    const env = { ...(program.env ?? process.env), WSL_UTF8: '1' }
    const child = spawn(program.command, wslExecArgs(program, distro, ['sh', '-c', command]), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let source: ReturnType<typeof createReadStream> | null = null

    const done = (result: WslRun | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      source?.destroy()
      resolve(result)
    }
    const abort = (): void => {
      source?.destroy()
      killWslChildTree(child)
      done(null)
    }
    const timer = setTimeout(() => {
      source?.destroy()
      killWslChildTree(child)
      const stdout = decodeWslBuffer(Buffer.concat(stdoutChunks))
      const stderr = decodeWslBuffer(Buffer.concat(stderrChunks))
      done({
        code: null,
        stdout,
        stderr: stderr || 'Timed out transferring package into WSL',
        problem: wslProblem(`${stdout}\n${stderr}`),
      })
    }, options.timeoutMs)

    options.signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.stdin.on('error', () => {})
    child.once('error', (error: NodeJS.ErrnoException) =>
      done({
        code: null,
        stdout: '',
        stderr: error.message,
        problem: error.code === 'ENOENT' ? 'missing' : null,
      }),
    )
    child.once('close', (code) => {
      const stdout = decodeWslBuffer(Buffer.concat(stdoutChunks))
      const stderr = decodeWslBuffer(Buffer.concat(stderrChunks))
      done({
        code,
        stdout,
        stderr,
        problem: code === 0 ? null : wslProblem(`${stdout}\n${stderr}`),
      })
    })

    source = createReadStream(filePath)
    source.on('error', (error) => {
      killWslChildTree(child)
      done({ code: 1, stdout: '', stderr: error.message, problem: null })
    })
    source.pipe(child.stdin as Writable)
  })
}

export interface RelayWslInstallOptions {
  program: WslProgram
  distro: string
  version: string
  system: SshSetupReport['system']
  noService?: boolean
  requests: SignedRequests
  checksums?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal: AbortSignal
  log?: (level: 'info' | 'warn', message: string) => void
  tmpDir?: string
}

/**
 * Fallback installer for WSL distributions whose Linux network cannot directly download packages
 * (for example, Windows-only proxy setups): downloads & SHA-256-verifies on Windows, streams the
 * archive via `wsl.exe` stdin, and runs `install.sh --local-archive`.
 */
export async function relayInstallOverWsl(options: RelayWslInstallOptions): Promise<WslRun | null> {
  const {
    program,
    distro,
    version,
    requests,
    noService,
    env = process.env,
    timeoutMs = INSTALL_TIMEOUT_MS,
    signal,
    log,
    tmpDir,
  } = options
  if (signal.aborted) return null

  const fileName = remotePackageFile(options.system)
  if (!fileName) {
    const desc = options.system ? `${options.system.os} ${options.system.arch}`.trim() : 'unknown'
    return {
      code: 1,
      stdout: '',
      stderr: `kettu install: The Kettu daemon has no package for WSL system (${desc})\n`,
      problem: null,
    }
  }

  const sources = releaseSources(env[RELEASES_ENV])
  let checksums = options.checksums
  if (!checksums) {
    try {
      checksums = await signedChecksums(requests, sources, version)
    } catch (error) {
      return signal.aborted
        ? null
        : { code: 1, stdout: '', stderr: (error as Error).message, problem: null }
    }
  }
  const expectedSha256 = checksumForFile(checksums, fileName)
  if (!expectedSha256) {
    return {
      code: 1,
      stdout: '',
      stderr: `kettu install: Signed checksums do not list ${fileName}\n`,
      problem: null,
    }
  }

  let downloaded: Awaited<ReturnType<typeof downloadVerifiedPackage>> | null = null
  let remoteDir: string | null = null
  try {
    log?.('info', `WSL direct download failed; relaying verified ${fileName} from Windows`)
    downloaded = await downloadVerifiedPackage({
      version,
      fileName,
      expectedSha256,
      sources,
      userAgent: requests.userAgent,
      fetch: requests.fetch,
      signal,
      ...(tmpDir ? { tmpDir } : {}),
    })
    if (signal.aborted) return null

    // `transferArchiveCommand` wraps `sh -c '...'`, strip outer wrapper since pipeFileToWsl runs `sh -c`.
    const wrapped = transferArchiveCommand(fileName, expectedSha256)
    const inner =
      wrapped.startsWith("sh -c '") && wrapped.endsWith("'") ? wrapped.slice(7, -1) : wrapped
    const transfer = await pipeFileToWsl(program, distro, inner, downloaded.filePath, {
      timeoutMs,
      signal,
    })
    if (!transfer) return null
    if (transfer.code !== 0) return transfer

    const remoteArchive = parseTransferredArchive(transfer.stdout)
    if (!remoteArchive) {
      return {
        code: 1,
        stdout: transfer.stdout,
        stderr: transfer.stderr || 'kettu install: Could not confirm transferred archive in WSL\n',
        problem: null,
      }
    }
    remoteDir = path.posix.dirname(remoteArchive)
    const script = localArchiveInstallRun(version, checksums, remoteArchive, remoteDir, {
      noService,
    })
    const result = await runWsl(program, distro, script, { timeoutMs, signal })
    remoteDir = null
    return result
  } catch (error) {
    if (signal.aborted) return null
    return { code: 1, stdout: '', stderr: (error as Error).message, problem: null }
  } finally {
    if (downloaded) {
      await rm(downloaded.stageDir, { recursive: true, force: true }).catch(() => {})
    }
    if (remoteDir) {
      await runWsl(program, distro, `rm -rf -- ${quotePosix(remoteDir)}\n`, {
        timeoutMs: CLEANUP_TIMEOUT_MS,
      }).catch(() => {})
    }
  }
}

export function isWslDownloadFailure(run: WslRun): boolean {
  return isRemoteDownloadFailure({
    code: run.code,
    stdout: run.stdout,
    stderr: run.stderr,
    problem: null,
  })
}

export type WslPidListener = (pid: number, alive: boolean) => void

/**
 * Each encrypted channel to a local WSL 2 daemon via `wsl.exe -d <distro> --cd ~ --exec sh -c "... bridge <port>"`.
 * Direct twin of `SshForward`, speaking the same 2-byte length-prefixed `streamTransport`.
 */
export class WslForward {
  private stderr = ''
  private exitCode: number | null = null

  constructor(
    private readonly program: WslProgram,
    private readonly distro: string,
    private readonly onPid?: WslPidListener,
  ) {}

  problem(): WslProblem | null {
    if (this.exitCode === -1) return 'missing'
    if (this.stderr) return wslProblem(this.stderr)
    return null
  }

  detail(): string {
    return lastLines(this.stderr)
  }

  readonly connect = (address: DirectAddress, signal: AbortSignal): Promise<Transport> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      this.stderr = ''
      this.exitCode = null
      const bridgeCmd = wslKettuCommand(`bridge ${address.port}`)
      const env = { ...(this.program.env ?? process.env), WSL_UTF8: '1' }
      const child = spawn(
        this.program.command,
        wslExecArgs(this.program, this.distro, ['sh', '-c', bridgeCmd]),
        {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      let trackedPid: number | null = null
      const untrack = (): void => {
        if (trackedPid !== null) {
          this.onPid?.(trackedPid, false)
          trackedPid = null
        }
      }
      const abort = (): void => {
        killWslChildTree(child)
        untrack()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      child.stderr.on('data', (chunk: Buffer) => {
        this.stderr = keepEnd(this.stderr, decodeWslBuffer(chunk)).slice(-MAX_FAILURE_DETAIL * 4)
      })
      child.once('error', (error: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', abort)
        untrack()
        if (error.code === 'ENOENT') this.exitCode = -1
        reject(error)
      })
      child.once('exit', (code) => {
        this.exitCode = code
        untrack()
      })
      child.once('spawn', () => {
        signal.removeEventListener('abort', abort)
        if (typeof child.pid === 'number' && child.pid > 0) {
          trackedPid = child.pid
          this.onPid?.(trackedPid, true)
        }
        const stream = Duplex.from({ readable: child.stdout, writable: child.stdin })
        child.once('close', () => stream.destroy())
        const transport = streamTransport(stream)
        resolve({
          ...transport,
          close: () => {
            transport.close()
            setTimeout(() => {
              killWslChildTree(child)
              untrack()
            }, CLOSE_GRACE_MS).unref()
          },
        })
      })
    })
}

export const WSL_CIRCUIT_WINDOW_MS = 30_000
export const WSL_CIRCUIT_MAX_EXITS = 3
export const WSL_KEEPALIVE_STOP_TIMEOUT_MS = 5_000

export interface WslKeepaliveOptions {
  program: WslProgram
  distro: string
  /** True when the distribution has no systemd and Kettu directly supervises `kettu run`. */
  managedRun: boolean
  onPid?: WslPidListener
  /** Called once when the keepalive exits unexpectedly (not via `stop()`). */
  onUnexpectedExit?: (code: number | null, circuitTripped: boolean) => void
  now?: () => number
  platform?: NodeJS.Platform
}

interface WslKeepaliveHandle {
  readonly child: ChildProcess
  trackedPid: number | null
  stoppedIntentionally: boolean
  readonly exited: Promise<void>
  readonly markExited: () => void
}

/**
 * Maintains one lightweight hidden `wsl.exe` handle for an active local WSL 2 distribution:
 * - With systemd: `--exec /bin/sleep infinity` (prevents WSLService idle shutdown when terminals close).
 * - Without systemd (`managedRun`): `--exec sh -c "... exec \"$k\" run"` (supervises the daemon and keeps WSL alive).
 *
 * Stopping only kills this instance's own child process tree -- never `wsl --shutdown` / `--terminate`.
 * Includes an external-termination circuit breaker (3 unexpected exits within 30s).
 */
export class WslKeepalive {
  private current: WslKeepaliveHandle | null = null
  /** Every spawned handle that has not yet emitted `exit` or `error` (including stopped ones). */
  private readonly live = new Set<WslKeepaliveHandle>()
  private unexpectedExits: number[] = []
  private managedRun: boolean

  constructor(private readonly options: WslKeepaliveOptions) {
    this.managedRun = options.managedRun
  }

  get active(): boolean {
    return this.current !== null && !this.current.stoppedIntentionally
  }

  get isManagedRun(): boolean {
    return this.managedRun
  }

  get hasLiveChildren(): boolean {
    return this.live.size > 0
  }

  setManagedRun(managedRun: boolean): void {
    if (this.managedRun === managedRun) return
    const wasActive = this.active
    this.managedRun = managedRun
    if (wasActive) {
      this.stop()
      this.ensure()
    }
  }

  /** Clears circuit-breaker history (called on explicit user wake or OS resume). */
  resetCircuit(): void {
    this.unexpectedExits = []
  }

  /** Ensures the keepalive handle is spawned and running. */
  ensure(): void {
    if (this.current) return
    const { program, distro } = this.options
    const args = this.managedRun
      ? wslExecArgs(program, distro, ['sh', '-c', wslKettuCommand('run')])
      : wslExecArgs(program, distro, ['/bin/sleep', 'infinity'])

    const child = spawn(program.command, args, {
      env: { ...(program.env ?? process.env), WSL_UTF8: '1' },
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    })
    child.stdin?.on('error', () => {})

    let resolveExited!: () => void
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve
    })
    const handle: WslKeepaliveHandle = {
      child,
      trackedPid: null,
      stoppedIntentionally: false,
      exited,
      markExited: resolveExited,
    }
    this.current = handle
    this.live.add(handle)

    const untrack = (): void => {
      if (handle.trackedPid !== null) {
        const pid = handle.trackedPid
        handle.trackedPid = null
        this.options.onPid?.(pid, false)
      }
    }

    const settle = (): void => {
      if (this.current === handle) this.current = null
      this.live.delete(handle)
      untrack()
      handle.markExited()
    }

    child.once('spawn', () => {
      if (this.current !== handle || handle.stoppedIntentionally) {
        killWslChildTree(child, this.options.platform)
        return
      }
      if (typeof child.pid === 'number' && child.pid > 0) {
        handle.trackedPid = child.pid
        this.options.onPid?.(child.pid, true)
      }
    })

    child.once('error', () => {
      settle()
    })

    child.once('exit', (code) => {
      settle()
      if (handle.stoppedIntentionally) return
      const now = (this.options.now ?? Date.now)()
      this.unexpectedExits = this.unexpectedExits.filter((ts) => now - ts <= WSL_CIRCUIT_WINDOW_MS)
      this.unexpectedExits.push(now)
      const tripped = this.unexpectedExits.length >= WSL_CIRCUIT_MAX_EXITS
      this.options.onUnexpectedExit?.(code, tripped)
    })
  }

  /** Releases ONLY Kettu's own `wsl.exe` keepalive process tree; never shuts down WSL. */
  stop(): void {
    const handle = this.current
    this.current = null
    if (!handle) return
    handle.stoppedIntentionally = true
    try {
      handle.child.stdin?.end()
    } catch {
      // Ignore closed pipe.
    }
    killWslChildTree(handle.child, this.options.platform)
  }

  /**
   * Stops the active keepalive handle (if any) and waits for all live child processes owned by
   * this instance to exit, bounded by `timeoutMs` so callers never hang.
   */
  async stopAndWait(timeoutMs: number = WSL_KEEPALIVE_STOP_TIMEOUT_MS): Promise<void> {
    this.stop()
    const pending = [...this.live].map((handle) => handle.exited)
    if (pending.length === 0 || timeoutMs <= 0) return
    const waitAll = Promise.all(pending).then(() => undefined)
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        waitAll,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** Resolves once every currently live child handle has emitted `exit` or `error`. */
  waitForLiveExits(): Promise<void> {
    const pending = [...this.live].map((handle) => handle.exited)
    return pending.length === 0 ? Promise.resolve() : Promise.all(pending).then(() => undefined)
  }
}

export { SETUP_TIMEOUT_MS, INSTALL_TIMEOUT_MS }
