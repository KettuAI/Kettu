// Idle memory reclaimer for agent-host: once the host has been continuously idle (no active
// requests and no running turns) for `idleMs`, shrinks open SQLite page caches and runs one
// guarded V8 GC pass. Each busy-to-idle transition triggers at most once, and any GC pause over
// `maxGcPauseMs` permanently disables subsequent idle GC runs.

import type { LogFn } from './storage'

export const DEFAULT_IDLE_RECLAIM_MS = 60_000
export const MAX_IDLE_GC_PAUSE_MS = 100

export interface IdleReclaimerOptions {
  /** Continuous idle duration before running reclaim (default 60 s). */
  idleMs?: number
  /** Hard pause ceiling in ms for a single GC run (default 100 ms). */
  maxGcPauseMs?: number
  /** Returns true whenever any RPC request or agent turn is currently active. */
  isBusy(): boolean
  /** Shrinks open SQLite page caches across host workers (safe no-op for closed handles). */
  shrinkDatabases?: () => Promise<void> | void
  /** GC function to invoke; defaults to `globalThis.gc` when `--expose-gc` is enabled. */
  gc?: (() => void) | null
  /** Monotonic clock in ms for measuring GC pause duration. */
  now?: () => number
  log: LogFn
}

export class IdleReclaimer {
  private readonly idleMs: number
  private readonly maxGcPauseMs: number
  private readonly gc: (() => void) | null
  private readonly now: () => number
  private timer: ReturnType<typeof setTimeout> | null = null
  /** True after startup or any observed activity until one idle reclaim has run. */
  private needsReclaim = true
  private running = false
  private gcDisabled = false
  private stopped = false
  private lastGcPauseMs: number | null = null

  constructor(private readonly options: IdleReclaimerOptions) {
    this.idleMs = Math.max(0, options.idleMs ?? DEFAULT_IDLE_RECLAIM_MS)
    this.maxGcPauseMs = Math.max(0, options.maxGcPauseMs ?? MAX_IDLE_GC_PAUSE_MS)
    this.gc =
      options.gc !== undefined
        ? options.gc
        : typeof globalThis.gc === 'function'
          ? () => globalThis.gc!()
          : null
    this.now = options.now ?? (() => performance.now())
  }

  get isGcDisabled(): boolean {
    return this.gcDisabled
  }

  get lastPauseMs(): number | null {
    return this.lastGcPauseMs
  }

  /**
   * Records that host work occurred (or is occurring), cancelling any pending idle timer and
   * arming a fresh busy-to-idle reclaim cycle once the host becomes idle again.
   */
  noteActivity(): void {
    if (this.stopped) return
    this.needsReclaim = true
    this.clearTimer()
    if (!this.running && !this.options.isBusy()) {
      this.armTimer()
    }
  }

  /**
   * Re-evaluates whether the host has settled into idle (e.g. after startup, request completion,
   * or a turn ending) without marking an already-reclaimed idle state dirty again.
   */
  checkIdle(): void {
    if (this.stopped || this.running || !this.needsReclaim) return
    if (this.options.isBusy()) {
      this.clearTimer()
      return
    }
    if (!this.timer) this.armTimer()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private armTimer(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.reclaim()
    }, this.idleMs)
    this.timer.unref?.()
  }

  private async reclaim(): Promise<void> {
    if (this.stopped || this.running || !this.needsReclaim || this.options.isBusy()) return
    this.needsReclaim = false
    this.running = true
    try {
      if (this.options.shrinkDatabases) {
        try {
          await this.options.shrinkDatabases()
        } catch (error) {
          this.options.log('warn', `Idle SQLite cache shrink failed: ${(error as Error).message}`)
        }
      }
      // Abort synchronous GC if activity arrived while waiting for SQLite workers.
      if (this.stopped || this.needsReclaim || this.options.isBusy()) return
      if (this.gcDisabled || !this.gc) return
      const started = this.now()
      try {
        this.gc()
      } catch (error) {
        this.gcDisabled = true
        this.options.log('warn', `Idle GC failed; disabling idle GC: ${(error as Error).message}`)
        return
      }
      const elapsed = Math.max(0, this.now() - started)
      this.lastGcPauseMs = elapsed
      if (elapsed > this.maxGcPauseMs) {
        this.gcDisabled = true
        this.options.log(
          'warn',
          `Idle GC paused for ${Math.round(elapsed)} ms (>${this.maxGcPauseMs} ms); disabling subsequent idle GC`,
        )
      } else {
        this.options.log('info', `Idle memory reclaim completed (GC ${Math.round(elapsed)} ms)`)
      }
    } finally {
      this.running = false
      if (!this.stopped && this.needsReclaim && !this.options.isBusy() && !this.timer) {
        this.armTimer()
      }
    }
  }
}
