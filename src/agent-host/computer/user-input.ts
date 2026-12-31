// Platform helper for measuring time since the last real user keyboard/mouse input.
// Used by ComputerUse pause-on-use checks so programmatic foreground switches (such as
// SetForegroundWindow on Windows) do not falsely trigger user takeover when the user is idle.

import {
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type ExecFileOptions,
  type SpawnOptions,
} from 'node:child_process'
import { win32 } from 'node:path'
import type { Platform } from '@shared/platform'
import { powerShellScriptArgs } from '@shared/windows-shell'

/** Maximum time to wait for an OS user-input idle probe before failing open. */
export const USER_IDLE_PROBE_MS = 4_000
/** Maximum time to wait for the persistent Windows PowerShell worker to compile Add-Type once. */
export const WINDOWS_WORKER_WARMUP_MS = 10_000
/** Idle lifetime before the warm Windows PowerShell probe worker exits on its own. */
export const WINDOWS_WORKER_IDLE_MS = 60_000
const MAX_BUFFER_BYTES = 64 * 1024

const WINDOWS_LAST_INPUT_TYPE_DEF = [
  "$ProgressPreference = 'SilentlyContinue'",
  "$src = @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class KettuLastInputProbe {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  private struct LASTINPUTINFO {',
  '    public uint cbSize;',
  '    public uint dwTime;',
  '  }',
  '  [DllImport("user32.dll")]',
  '  private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '  [DllImport("kernel32.dll")]',
  '  private static extern uint GetTickCount();',
  '  public static long IdleMs() {',
  '    LASTINPUTINFO info = new LASTINPUTINFO();',
  '    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));',
  '    if (!GetLastInputInfo(ref info)) return -1;',
  '    uint now = GetTickCount();',
  '    return (long)unchecked(now - info.dwTime);',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -Language CSharp',
]

const WINDOWS_LAST_INPUT_SCRIPT = [
  ...WINDOWS_LAST_INPUT_TYPE_DEF,
  '[Console]::WriteLine([KettuLastInputProbe]::IdleMs())',
].join('\n')

const WINDOWS_LAST_INPUT_WORKER_SCRIPT = [
  ...WINDOWS_LAST_INPUT_TYPE_DEF,
  "[Console]::WriteLine('READY')",
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  "  if ($line -eq 'q') { break }",
  '  [Console]::WriteLine([KettuLastInputProbe]::IdleMs())',
  '}',
].join('\n')

export type UserIdleExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>

export type UserIdleSpawn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface ReadUserIdleOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Override for `process.platform` when testing cross-platform guards. */
  hostPlatform?: NodeJS.Platform
  execFile?: UserIdleExecFile
  /** Override for the persistent Windows PowerShell worker (tests). */
  windowsWorker?: WindowsIdleWorker
}

interface PendingLine {
  resolve: (line: string | null) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Persistent Windows PowerShell worker that compiles the `GetLastInputInfo` P/Invoke shim once
 * and answers subsequent idle probes over stdin/stdout in milliseconds instead of spawning csc.exe
 * on every focus change.
 */
export class WindowsIdleWorker {
  private child: ChildProcess | null = null
  private ready = false
  private buffer = ''
  private queue: Promise<unknown> = Promise.resolve()
  private waiter: PendingLine | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly spawnFn: UserIdleSpawn = nodeSpawn,
    private readonly idleMs = WINDOWS_WORKER_IDLE_MS,
  ) {}

  async query(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<number | null> {
    const task = this.queue.then(() => this.runQuery(env, timeoutMs))
    this.queue = task.catch(() => {})
    return task
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const waiter = this.waiter
    this.waiter = null
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    const child = this.child
    this.child = null
    this.ready = false
    this.buffer = ''
    if (!child) return
    try {
      child.stdin?.end('q\n')
    } catch {
      // Ignore write errors on closing stdin.
    }
    try {
      child.kill()
    } catch {
      // Ignore already exited worker.
    }
  }

  private async runQuery(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<number | null> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    try {
      if (!this.child || this.child.killed || this.child.exitCode !== null) {
        const started = await this.start(env, Math.max(timeoutMs, WINDOWS_WORKER_WARMUP_MS))
        if (!started) return null
      }
      const child = this.child
      if (!child || !this.ready || !child.stdin || child.stdin.destroyed) {
        this.dispose()
        return null
      }
      const linePromise = this.nextLine(timeoutMs)
      child.stdin.write('\n')
      const line = await linePromise
      if (line === null) {
        this.dispose()
        return null
      }
      this.armIdle()
      return parseWindowsIdleMs(line)
    } catch {
      this.dispose()
      return null
    }
  }

  private async start(env: NodeJS.ProcessEnv, warmupMs: number): Promise<boolean> {
    this.dispose()
    const child = this.spawnFn(
      resolveWindowsPowerShellPath(env),
      powerShellScriptArgs(WINDOWS_LAST_INPUT_WORKER_SCRIPT),
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env,
      },
    )
    child.unref?.()
    if (!child.stdin || !child.stdout) {
      try {
        child.kill()
      } catch {
        // Ignore cleanup failure.
      }
      return false
    }
    this.child = child
    this.ready = false
    this.buffer = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.buffer += chunk
      this.flushLine()
    })
    const onDown = () => {
      if (this.child === child) this.dispose()
    }
    child.stdin.on('error', onDown)
    child.once('exit', onDown)
    child.once('error', onDown)

    const readyLine = await this.nextLine(warmupMs)
    if (readyLine?.trim() !== 'READY' || this.child !== child) {
      this.dispose()
      return false
    }
    this.ready = true
    return true
  }

  private nextLine(timeoutMs: number): Promise<string | null> {
    const existing = this.takeBufferedLine()
    if (existing !== null) return Promise.resolve(existing)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter?.resolve === resolve) this.waiter = null
        resolve(null)
      }, timeoutMs)
      timer.unref?.()
      this.waiter = { resolve, timer }
    })
  }

  private takeBufferedLine(): string | null {
    while (true) {
      const idx = this.buffer.indexOf('\n')
      if (idx === -1) return null
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line.length > 0) return line
    }
  }

  private flushLine(): void {
    if (!this.waiter) return
    const line = this.takeBufferedLine()
    if (line === null) return
    const waiter = this.waiter
    this.waiter = null
    clearTimeout(waiter.timer)
    waiter.resolve(line)
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.dispose(), this.idleMs)
    this.idleTimer.unref?.()
  }
}

let sharedWindowsWorker: WindowsIdleWorker | null = null

/** Stops and clears the shared persistent Windows idle probe worker (for cleanup and tests). */
export function disposeWindowsIdleWorker(): void {
  sharedWindowsWorker?.dispose()
  sharedWindowsWorker = null
}

/** Returns the Windows PowerShell persistent worker script (exported for testing). */
export function buildWindowsLastInputWorkerScript(): string {
  return WINDOWS_LAST_INPUT_WORKER_SCRIPT
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

function readEnvInsensitive(env: NodeJS.ProcessEnv, name: string): string | null {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return null
}

/** Built-in Windows PowerShell executable path derived from SystemRoot/windir. */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root =
    readEnvInsensitive(env, 'SystemRoot') ?? readEnvInsensitive(env, 'windir') ?? 'C:\\Windows'
  return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Returns the Windows PowerShell GetLastInputInfo probe script (exported for testing). */
export function buildWindowsLastInputScript(): string {
  return WINDOWS_LAST_INPUT_SCRIPT
}

/** Parses non-negative millisecond output from the Windows GetLastInputInfo probe. */
export function parseWindowsIdleMs(stdout: string): number | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last || !/^\d+$/.test(last)) return null
  const ms = Number(last)
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

/** Parses `HIDIdleTime` (nanoseconds) from `ioreg -r -c IOHIDSystem -d 1` into milliseconds. */
export function parseMacHidIdleMs(stdout: string): number | null {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout)
  if (!match) return null
  try {
    const ms = Number(BigInt(match[1]!) / 1_000_000n)
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
  } catch {
    return null
  }
}

/** Parses non-negative millisecond output from `xprintidle`. */
export function parseLinuxIdleMs(stdout: string): number | null {
  const trimmed = stdout.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const ms = Number(trimmed)
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

/**
 * Reads milliseconds elapsed since the last real user keyboard/mouse input on this host.
 * Returns null when probing is unsupported, unavailable, or fails so callers can fail open.
 */
export async function readUserIdleMs(
  platform: Platform = process.platform as Platform,
  options: ReadUserIdleOptions = {},
): Promise<number | null> {
  const hostPlatform = options.hostPlatform ?? process.platform
  if (!options.execFile && !options.windowsWorker && hostPlatform !== platform) return null

  const env = options.env ?? process.env
  const timeout = options.timeoutMs ?? USER_IDLE_PROBE_MS
  const execFileFn = options.execFile ?? defaultExecFile

  try {
    if (platform === 'win32') {
      if (!options.execFile) {
        const worker = options.windowsWorker ?? (sharedWindowsWorker ??= new WindowsIdleWorker())
        const fast = await worker.query(env, timeout)
        if (fast !== null) return fast
        if (options.windowsWorker) return null
      }
      const { stdout } = await execFileFn(
        resolveWindowsPowerShellPath(env),
        powerShellScriptArgs(WINDOWS_LAST_INPUT_SCRIPT),
        { timeout, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES },
      )
      return parseWindowsIdleMs(stdout)
    }

    if (platform === 'darwin') {
      const { stdout } = await execFileFn(
        '/usr/sbin/ioreg',
        ['-r', '-c', 'IOHIDSystem', '-d', '1'],
        {
          timeout,
          maxBuffer: MAX_BUFFER_BYTES,
        },
      )
      return parseMacHidIdleMs(stdout)
    }

    if (platform === 'linux') {
      // xprintidle only observes X11 events; on Wayland it can report stale idle times under
      // XWayland even while the user actively interacts with native Wayland windows.
      const isWayland = env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY)
      if (isWayland || !env.DISPLAY) return null
      const { stdout } = await execFileFn('xprintidle', [], {
        timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        env,
      })
      return parseLinuxIdleMs(stdout)
    }
  } catch {
    return null
  }

  return null
}
