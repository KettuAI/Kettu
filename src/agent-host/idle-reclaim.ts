// Gives the agent host's unused memory back once nothing has used it for a while: the SQLite page
// caches and, in one guarded V8 pass, the garbage. Never while a turn streams or an agent answers.
// What only reads, as windows and paired devices do all day, does not keep the host in use.

import type { LogFn } from './storage'

export const DEFAULT_IDLE_RECLAIM_MS = 60_000
/** What reads alone left behind is taken no sooner than this after the last pass. */
export const READS_RECLAIM_MS = 15 * 60_000
/** A pass that held the host up for longer doubles the wait before the next one. */
export const MAX_IDLE_GC_PAUSE_MS = 100
/** The wait grows no further than this. */
export const MAX_IDLE_RECLAIM_MS = 60 * 60_000

const MB = 1024 * 1024

export interface IdleReclaimerOptions {
  /** How long nothing must have used the host (default 60 s). */
  idleMs?: number
  /** Returns true while a request is open, a turn streams or an agent answers. */
  isBusy(): boolean
  /** Shrinks the databases' page caches and collects in their threads (no-op once closed). */
  shrinkDatabases?: () => Promise<void> | void
  /** GC function to invoke; defaults to `globalThis.gc` when `--expose-gc` is enabled. */
  gc?: (() => void) | null
  /** Monotonic clock in ms. */
  now?: () => number
  log: LogFn
}

export class IdleReclaimer {
  private readonly idleMs: number
  private readonly now: () => number
  private gc: (() => void) | null
  /** How long the host must be idle now: longer after passes that took long. */
  private waitMs: number
  /** When the host was last in use; null once a pass followed. Its start counts as use. */
  private usedAt: number | null
  /** The first read since the last pass. */
  private readAt: number | null = null
  private passedAt = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerAt = 0
  private running = false
  private stopped = false

  constructor(private readonly options: IdleReclaimerOptions) {
    this.idleMs = Math.max(0, options.idleMs ?? DEFAULT_IDLE_RECLAIM_MS)
    this.waitMs = this.idleMs
    this.gc =
      options.gc !== undefined
        ? options.gc
        : typeof globalThis.gc === 'function'
          ? () => globalThis.gc!()
          : null
    this.now = options.now ?? (() => performance.now())
    this.usedAt = this.now()
  }

  /** The host was in use until now, as by a request that changed something or a turn. */
  noteUse(): void {
    this.usedAt = this.now()
    this.arm()
  }

  /** Something only read from the host. */
  noteRead(): void {
    this.readAt ??= this.now()
    this.arm()
  }

  /** Sets the timer for the next pass, when one is due at all. */
  arm(): void {
    if (this.stopped || this.running) return
    const at = this.dueAt()
    // Use only moves the time on: a timer that fires too soon waits for the rest.
    if (at === Number.POSITIVE_INFINITY || (this.timer && this.timerAt <= at)) return
    this.clearTimer()
    this.timerAt = at
    this.timer = setTimeout(() => this.look(), Math.max(0, at - this.now()))
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
  }

  private dueAt(): number {
    if (this.usedAt !== null) return this.usedAt + this.waitMs
    if (this.readAt === null) return Number.POSITIVE_INFINITY
    return Math.max(this.readAt + this.waitMs, this.passedAt + READS_RECLAIM_MS)
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private look(): void {
    this.timer = null
    if (this.options.isBusy()) this.usedAt = this.now()
    if (this.dueAt() > this.now()) this.arm()
    else void this.pass()
  }

  private async pass(): Promise<void> {
    this.usedAt = null
    this.readAt = null
    this.passedAt = this.now()
    this.running = true
    try {
      await this.options.shrinkDatabases?.()
    } catch (error) {
      this.options.log('warn', `Idle SQLite cache shrink failed: ${(error as Error).message}`)
    }
    this.running = false
    if (this.stopped) return
    // The databases took a moment, in which the host may be back in use.
    if (this.options.isBusy()) this.usedAt = this.now()
    if (this.usedAt === null) this.collect()
    this.arm()
  }

  private collect(): void {
    if (!this.gc) return
    const before = process.memoryUsage().heapUsed
    const started = this.now()
    try {
      this.gc()
    } catch (error) {
      this.gc = null
      this.options.log('warn', `Idle GC failed; disabling idle GC: ${(error as Error).message}`)
      return
    }
    const pauseMs = this.now() - started
    const slow = pauseMs > MAX_IDLE_GC_PAUSE_MS
    this.waitMs = slow ? Math.min(this.waitMs * 2, MAX_IDLE_RECLAIM_MS) : this.idleMs
    const after = process.memoryUsage().heapUsed
    this.options.log(
      'info',
      `Idle memory reclaim completed (GC ${Math.round(pauseMs)} ms, heap ${Math.round(before / MB)} to ${Math.round(after / MB)} MB${
        slow ? `; the next waits ${Math.round(this.waitMs / 60_000)} min of idle time` : ''
      })`,
    )
  }
}
