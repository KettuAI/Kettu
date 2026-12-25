// Coordinates a single idle sleep blocker across all reasons that need the computer to stay
// awake while idle or locked (running routines, Bot work and remote access).
// Holding one shared assertion prevents independent features from releasing each other's lock.
//
// On Linux native Ozone Wayland, Chromium's `prevent-app-suspension` power save blocker also
// requests Wayland's `zwp_idle_inhibit_manager_v1` lock, which inhibits screen blanking and wakes
// manually powered-off displays when locks churn. There we bypass Electron's `powerSaveBlocker`
// and hold a `sleep`-only systemd-logind inhibitor (`systemd-inhibit --what=sleep`) instead.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { RemotePreventSleep } from '@shared/settings'
import type { Logger } from './log'

export interface PowerSaveBackend {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
  isStarted?(id: number): boolean
  /** Subscribes to unexpected loss of an active blocker id. Returns an unsubscribe function. */
  onLost?(listener: (id: number) => void): () => void
  /** Whether the backend permanently lacks a usable inhibitor binary and should not be retried. */
  isUnavailable?(): boolean
}

export type SleepInhibitorSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface WaylandOzoneCheckOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Value of Chromium's `--ozone-platform` switch, if provided. */
  ozonePlatform?: string | null
  /** Value of Chromium's `--ozone-platform-hint` switch, if provided. */
  ozonePlatformHint?: string | null
}

export interface LinuxSleepInhibitorOptions {
  spawn?: SleepInhibitorSpawn
  /** Candidate inhibitor binaries tried in order when a binary is missing (`ENOENT`). */
  commands?: readonly string[]
  /** Human-readable lock owner recorded in `systemd-inhibit --list`. */
  who?: string
  /** Human-readable lock reason recorded in `systemd-inhibit --list`. */
  why?: string
  log?: Pick<Logger, 'warn'>
}

export interface CreatePowerSaveBackendOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  ozonePlatform?: string | null
  ozonePlatformHint?: string | null
  electronBackend: PowerSaveBackend
  spawn?: SleepInhibitorSpawn
  commands?: readonly string[]
  log?: Pick<Logger, 'warn'>
}

export interface IdleSleepBlockerOptions {
  backend: PowerSaveBackend
  routinesWorking?: boolean
  botWorkWorking?: boolean
  remoteEnabled?: boolean
  remotePreventSleep?: RemotePreventSleep
  onBattery?: boolean
  /** Retry delays (ms) after an unexpected loss; the last entry repeats until a stable hold. */
  retryBackoffMs?: readonly number[]
}

export const LINUX_SLEEP_INHIBITOR_COMMANDS = [
  'systemd-inhibit',
  '/usr/bin/systemd-inhibit',
  '/bin/systemd-inhibit',
  'elogind-inhibit',
] as const

const DEFAULT_INHIBITOR_WHO = 'Kettu'
const DEFAULT_INHIBITOR_WHY = 'Prevent system sleep while Kettu tasks or remote access are active'
const MAX_STDERR_BYTES = 512
const DEFAULT_RETRY_BACKOFF_MS = [5_000, 30_000, 300_000] as const
const STABLE_INHIBITOR_MS = 60_000

/**
 * Whether the Electron process is running under Linux native Ozone Wayland rather than X11 or
 * XWayland (`--ozone-platform=x11`).
 */
export function usesWaylandOzone(options: WaylandOzoneCheckOptions = {}): boolean {
  const platform = options.platform ?? process.platform
  if (platform !== 'linux') return false
  const env = options.env ?? process.env

  const explicitPlatform = options.ozonePlatform?.trim().toLowerCase()
  if (explicitPlatform) {
    return explicitPlatform === 'wayland'
  }

  const hint = (
    options.ozonePlatformHint?.trim() ||
    env.ELECTRON_OZONE_PLATFORM_HINT?.trim() ||
    ''
  ).toLowerCase()
  if (hint === 'x11') return false
  if (hint === 'wayland') return true
  if (hint && hint !== 'auto') return false

  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase()
  if (sessionType === 'wayland') return true
  if (sessionType === 'x11') return false
  return Boolean(env.WAYLAND_DISPLAY?.trim())
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function terminateChild(child: ChildProcess): void {
  try {
    child.stdin?.end()
  } catch {
    // Ignore stream close errors during shutdown.
  }
  try {
    if (child.exitCode == null && child.signalCode == null && !child.killed) {
      child.kill('SIGTERM')
    }
  } catch {
    // Ignore ESRCH or already-exited child errors.
  }
}

interface ActiveInhibitor {
  id: number
  child: ChildProcess | null
  spawned: boolean
  stopped: boolean
}

/**
 * Linux `sleep`-only power save backend backed by `systemd-inhibit --what=sleep --mode=block`.
 *
 * Wraps `cat` with a piped stdin so closing stdin on `stop()` (or on unexpected parent crash)
 * sends EOF to `cat`, which exits immediately and causes `systemd-inhibit` to close its logind
 * inhibitor file descriptor without leaving orphan locks.
 *
 * Never acquires an `idle` lock and never falls back to Electron's `powerSaveBlocker` on Wayland,
 * ensuring screen blanking and manually powered-off displays stay undisturbed.
 */
export class LinuxSleepInhibitorBackend implements PowerSaveBackend {
  private readonly spawnFn: SleepInhibitorSpawn
  private readonly commands: readonly string[]
  private readonly who: string
  private readonly why: string
  private readonly log?: Pick<Logger, 'warn'>
  private readonly active = new Map<number, ActiveInhibitor>()
  private readonly lostListeners = new Set<(id: number) => void>()
  private nextId = 1
  private resolvedCommandIndex: number | null = null
  private binariesUnavailable = false
  private warnedUnavailable = false
  private warnedFailure = false

  constructor(options: LinuxSleepInhibitorOptions = {}) {
    this.spawnFn = options.spawn ?? nodeSpawn
    this.commands = options.commands ?? LINUX_SLEEP_INHIBITOR_COMMANDS
    this.who = options.who ?? DEFAULT_INHIBITOR_WHO
    this.why = options.why ?? DEFAULT_INHIBITOR_WHY
    this.log = options.log
  }

  start(type: 'prevent-app-suspension' = 'prevent-app-suspension'): number {
    if (type !== 'prevent-app-suspension') {
      throw new Error(`Unsupported Linux sleep inhibitor type: ${String(type)}`)
    }
    const id = this.nextId++
    if (this.binariesUnavailable || this.commands.length === 0) {
      return id
    }
    const entry: ActiveInhibitor = { id, child: null, spawned: false, stopped: false }
    this.active.set(id, entry)
    this.spawnCandidate(entry, this.resolvedCommandIndex ?? 0)
    return id
  }

  stop(id: number): void {
    const entry = this.active.get(id)
    if (!entry) return
    entry.stopped = true
    this.active.delete(id)
    if (entry.spawned) {
      this.warnedFailure = false
    }
    const child = entry.child
    entry.child = null
    if (child) {
      terminateChild(child)
    }
  }

  isStarted(id: number): boolean {
    const entry = this.active.get(id)
    return entry !== undefined && !entry.stopped
  }

  onLost(listener: (id: number) => void): () => void {
    this.lostListeners.add(listener)
    return () => {
      this.lostListeners.delete(listener)
    }
  }

  isUnavailable(): boolean {
    return this.binariesUnavailable || this.commands.length === 0
  }

  private notifyLost(id: number): void {
    for (const listener of [...this.lostListeners]) {
      listener(id)
    }
  }

  private buildArgs(): readonly string[] {
    return ['--what=sleep', `--who=${this.who}`, `--why=${this.why}`, '--mode=block', 'cat']
  }

  private warnFailureOnce(message: string, error?: unknown): void {
    if (this.warnedFailure) return
    this.warnedFailure = true
    this.log?.warn(
      error === undefined
        ? message
        : `${message}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  private spawnCandidate(entry: ActiveInhibitor, index: number): void {
    if (entry.stopped || this.active.get(entry.id) !== entry) return
    const command = this.commands[index]
    if (!command) {
      this.active.delete(entry.id)
      this.binariesUnavailable = true
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true
        this.log?.warn(
          'Linux sleep inhibitor unavailable (systemd-inhibit/elogind-inhibit not found); skipping Electron powerSaveBlocker on Wayland to avoid screen idle inhibition',
        )
      }
      this.notifyLost(entry.id)
      return
    }

    let child: ChildProcess
    try {
      child = this.spawnFn(command, this.buildArgs(), {
        stdio: ['pipe', 'ignore', 'pipe'],
      })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        if (this.resolvedCommandIndex !== null) {
          this.resolvedCommandIndex = null
          this.spawnCandidate(entry, index === 0 ? 1 : 0)
          return
        }
        this.spawnCandidate(entry, index + 1)
        return
      }
      this.active.delete(entry.id)
      this.warnFailureOnce(`Failed to spawn ${command}`, error)
      this.notifyLost(entry.id)
      return
    }

    entry.child = child
    child.unref?.()
    child.stdin?.on('error', () => {
      // Ignore EPIPE if the inhibitor exits before stop() closes stdin.
    })
    child.stderr?.on('error', () => {
      // Ignore stderr stream errors during shutdown.
    })

    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_STDERR_BYTES) return
      stderr += String(chunk).slice(0, MAX_STDERR_BYTES - stderr.length)
    })

    let handledError = false

    child.once('spawn', () => {
      if (entry.stopped || entry.child !== child) {
        terminateChild(child)
        return
      }
      entry.spawned = true
      this.resolvedCommandIndex = index
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (handledError) return
      handledError = true
      if (entry.child === child) entry.child = null
      if (entry.stopped || this.active.get(entry.id) !== entry) return

      if (errorCodeOf(error) === 'ENOENT') {
        if (this.resolvedCommandIndex !== null) {
          this.resolvedCommandIndex = null
          this.spawnCandidate(entry, index === 0 ? 1 : 0)
          return
        }
        this.spawnCandidate(entry, index + 1)
        return
      }

      this.active.delete(entry.id)
      this.warnFailureOnce(`Failed to start ${command}`, error)
      this.notifyLost(entry.id)
    })

    child.once('exit', (code, signal) => {
      if (entry.child === child) entry.child = null
      if (handledError || entry.stopped || this.active.get(entry.id) !== entry) return
      this.active.delete(entry.id)
      const detail = stderr.trim()
      if (code !== 0 || signal !== null) {
        this.warnFailureOnce(
          `${command} exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ''}`,
        )
      }
      this.notifyLost(entry.id)
    })
  }
}

/**
 * Selects the `prevent-app-suspension` backend for the current platform and display session:
 * - Linux native Ozone Wayland: `LinuxSleepInhibitorBackend` (`systemd-inhibit --what=sleep`) so
 *   running Bot/Routine tasks or remote access never acquires Wayland `zwp_idle_inhibit_manager_v1`.
 * - macOS, Windows, and Linux X11/XWayland: Electron's native `powerSaveBlocker`.
 */
export function createPowerSaveBackend(options: CreatePowerSaveBackendOptions): PowerSaveBackend {
  if (
    usesWaylandOzone({
      platform: options.platform,
      env: options.env,
      ozonePlatform: options.ozonePlatform,
      ozonePlatformHint: options.ozonePlatformHint,
    })
  ) {
    return new LinuxSleepInhibitorBackend({
      spawn: options.spawn,
      commands: options.commands,
      log: options.log,
    })
  }
  return options.electronBackend
}

/**
 * Manages a single `prevent-app-suspension` assertion shared by running routines, Bot work and
 * remote access.
 *
 * Remote access holds the assertion only when `remoteEnabled` is true and either:
 * - `remotePreventSleep === 'always'`, or
 * - `remotePreventSleep === 'ac'` and the computer is not running on battery power.
 *
 * Turning off remote access, switching to battery in `'ac'` mode, or disposing on app quit
 * releases the assertion once no other reason still needs it.
 */
export class IdleSleepBlocker {
  private readonly backend: PowerSaveBackend
  private readonly retryBackoffMs: readonly number[]
  private readonly unsubscribeLost: (() => void) | null
  private blocker: number | null = null
  private blockerStartedAt: number | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveFailures = 0
  private routinesWorking: boolean
  private botWorkWorking: boolean
  private remoteEnabled: boolean
  private remotePreventSleep: RemotePreventSleep
  private onBattery: boolean
  private disposed = false

  constructor(options: IdleSleepBlockerOptions) {
    this.backend = options.backend
    this.retryBackoffMs =
      options.retryBackoffMs && options.retryBackoffMs.length > 0
        ? options.retryBackoffMs
        : DEFAULT_RETRY_BACKOFF_MS
    this.routinesWorking = options.routinesWorking ?? false
    this.botWorkWorking = options.botWorkWorking ?? false
    this.remoteEnabled = options.remoteEnabled ?? false
    this.remotePreventSleep = options.remotePreventSleep ?? 'off'
    this.onBattery = options.onBattery ?? false
    this.unsubscribeLost = this.backend.onLost?.((id) => this.handleBackendLost(id)) ?? null
    this.reconcile()
  }

  /** Whether the shared power save blocker assertion is currently held. */
  isBlocking(): boolean {
    if (this.blocker === null) return false
    return !this.backend.isStarted || this.backend.isStarted(this.blocker)
  }

  setRoutinesWorking(working: boolean): void {
    const unchanged = this.routinesWorking === working
    this.routinesWorking = working
    if (unchanged && this.isBlocking()) return
    this.reconcile()
  }

  setBotWorkWorking(working: boolean): void {
    const unchanged = this.botWorkWorking === working
    this.botWorkWorking = working
    if (unchanged && this.isBlocking()) return
    this.reconcile()
  }

  setRemote(enabled: boolean, mode: RemotePreventSleep): void {
    const unchanged = this.remoteEnabled === enabled && this.remotePreventSleep === mode
    this.remoteEnabled = enabled
    this.remotePreventSleep = mode
    if (unchanged && this.isBlocking()) return
    this.reconcile()
  }

  setOnBattery(onBattery: boolean): void {
    const unchanged = this.onBattery === onBattery
    this.onBattery = onBattery
    if (unchanged && this.isBlocking()) return
    this.reconcile()
  }

  /** Releases any held assertion and prevents future updates from reacquiring it during quit. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeLost?.()
    this.release()
  }

  private remoteNeedsAwake(): boolean {
    if (!this.remoteEnabled) return false
    if (this.remotePreventSleep === 'always') return true
    if (this.remotePreventSleep === 'ac') return !this.onBattery
    return false
  }

  private shouldBlock(): boolean {
    return (
      !this.disposed && (this.routinesWorking || this.botWorkWorking || this.remoteNeedsAwake())
    )
  }

  private reconcile(): void {
    if (!this.shouldBlock()) {
      this.release()
      return
    }
    if (this.blocker !== null && this.backend.isStarted && !this.backend.isStarted(this.blocker)) {
      this.blocker = null
      this.blockerStartedAt = null
    }
    if (this.blocker !== null || this.retryTimer !== null || this.backend.isUnavailable?.()) {
      return
    }
    this.acquire()
  }

  private acquire(): void {
    this.clearRetryTimer()
    let id: number
    try {
      id = this.backend.start('prevent-app-suspension')
    } catch {
      this.blocker = null
      this.blockerStartedAt = null
      if (!this.backend.isUnavailable?.()) {
        this.scheduleRetry()
      }
      return
    }
    if (this.backend.isStarted && !this.backend.isStarted(id)) {
      this.blocker = null
      this.blockerStartedAt = null
      if (!this.backend.isUnavailable?.()) {
        this.scheduleRetry()
      }
      return
    }
    this.blocker = id
    this.blockerStartedAt = Date.now()
  }

  private handleBackendLost(id: number): void {
    if (this.disposed || this.blocker !== id) return
    const startedAt = this.blockerStartedAt
    this.blocker = null
    this.blockerStartedAt = null
    if (this.backend.isUnavailable?.() || !this.shouldBlock()) {
      this.clearRetryTimer()
      return
    }
    if (startedAt !== null && Date.now() - startedAt >= STABLE_INHIBITOR_MS) {
      this.consecutiveFailures = 0
    }
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== null || this.backend.isUnavailable?.()) return
    const index = Math.min(this.consecutiveFailures, this.retryBackoffMs.length - 1)
    const delayMs = this.retryBackoffMs[index]!
    this.consecutiveFailures += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.shouldBlock() || this.blocker !== null || this.backend.isUnavailable?.()) return
      this.acquire()
    }, delayMs)
    this.retryTimer.unref?.()
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private release(): void {
    this.clearRetryTimer()
    this.consecutiveFailures = 0
    if (this.blocker === null) return
    const id = this.blocker
    this.blocker = null
    this.blockerStartedAt = null
    try {
      if (!this.backend.isStarted || this.backend.isStarted(id)) {
        this.backend.stop(id)
      }
    } catch {
      // Ignore power-save release failures during teardown.
    }
  }
}
