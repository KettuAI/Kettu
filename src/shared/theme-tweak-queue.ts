// Single-flight debounced save queue that coalesces rapid edits (such as dragging color or range
// inputs) without letting an earlier completion defeat an active debounce timer or letting
// concurrent flushes resolve before the latest payload finishes persisting.

export interface CoalescedSaveQueueOptions<T> {
  /** Persists one coalesced snapshot; returns true on success and false on recoverable failure. */
  save: (payload: T) => Promise<boolean>
  /** Merges a newly queued payload with an unsent pending payload (e.g. preserving fields). */
  merge?: (previous: T, next: T) => T
  /** Notifies callers when the in-flight saving state flips between idle and active. */
  onSavingChange?: (saving: boolean) => void
  /** Timer hooks (defaults to global setTimeout/clearTimeout; injectable for deterministic tests). */
  schedule?: (callback: () => void, delayMs: number) => unknown
  cancel?: (handle: unknown) => void
}

export class CoalescedSaveQueue<T> {
  private readonly save: (payload: T) => Promise<boolean>
  private readonly merge?: (previous: T, next: T) => T
  private readonly onSavingChange?: (saving: boolean) => void
  private readonly scheduleTimer: (callback: () => void, delayMs: number) => unknown
  private readonly cancelTimer: (handle: unknown) => void

  private timer: unknown = null
  private pending: T | null = null
  private inFlightPayload: T | null = null
  private inFlightPromise: Promise<boolean> | null = null
  private drainReady = false
  private generation = 0

  constructor(options: CoalescedSaveQueueOptions<T>) {
    this.save = options.save
    this.merge = options.merge
    this.onSavingChange = options.onSavingChange
    this.scheduleTimer = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.cancelTimer =
      options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** Latest unsent pending payload, or the currently in-flight payload if nothing newer is queued. */
  latest(): T | null {
    return this.pending ?? this.inFlightPayload
  }

  /** Whether a newer payload is waiting to be persisted after any current request. */
  hasPending(): boolean {
    return this.pending !== null
  }

  /** Whether a persistence request is currently in flight. */
  isSaving(): boolean {
    return this.inFlightPromise !== null
  }

  /** Schedules `payload` after `delayMs`, replacing any previous unsent snapshot and timer. */
  schedule(payload: T, delayMs: number): void {
    this.pending = this.pending !== null && this.merge ? this.merge(this.pending, payload) : payload
    this.clearTimer()
    // Reset drain readiness so an in-flight completion waits for this fresh debounce window.
    this.drainReady = false
    this.timer = this.scheduleTimer(() => {
      this.timer = null
      this.drainReady = true
      void this.startDrain()
    }, delayMs)
  }

  /**
   * Cancels any debounce timer and persists immediately. When a save is already in flight, awaits
   * the active drain until this latest snapshot has also finished saving.
   */
  flush(payload?: T): Promise<boolean> {
    if (payload !== undefined) {
      this.pending =
        this.pending !== null && this.merge ? this.merge(this.pending, payload) : payload
    }
    this.clearTimer()
    this.drainReady = true
    return this.startDrain()
  }

  /** Drops any pending timer and unsent payload (for example, before a full reset). */
  cancel(): void {
    this.generation += 1
    this.clearTimer()
    this.pending = null
    this.inFlightPayload = null
    this.drainReady = false
  }

  private clearTimer(): void {
    if (this.timer === null) return
    this.cancelTimer(this.timer)
    this.timer = null
  }

  private startDrain(): Promise<boolean> {
    if (this.inFlightPromise !== null) return this.inFlightPromise
    if (this.pending === null || !this.drainReady) return Promise.resolve(true)
    const promise = this.drain()
    this.inFlightPromise = promise
    return promise
  }

  private async drain(): Promise<boolean> {
    this.onSavingChange?.(true)
    let lastOk = true
    try {
      while (this.pending !== null && this.drainReady) {
        const next = this.pending
        this.pending = null
        this.inFlightPayload = next
        const startGen = this.generation
        let ok = false
        try {
          ok = await this.save(next)
        } catch {
          ok = false
        }
        // Only update the drain result if this request was not superseded by cancel().
        if (this.generation === startGen) {
          lastOk = ok
        } else {
          lastOk = true
        }
      }
    } finally {
      this.inFlightPayload = null
      this.inFlightPromise = null
      this.onSavingChange?.(false)
    }
    return lastOk
  }
}

export interface FrameCoalescerOptions<T> {
  /** Invoked at most once per animation frame with the most recent scheduled value. */
  commit: (value: T) => void
  /** Frame scheduler hook (defaults to global requestAnimationFrame / microtask fallback). */
  requestFrame?: (callback: () => void) => unknown
  /** Frame cancellation hook (defaults to global cancelAnimationFrame). */
  cancelFrame?: (handle: unknown) => void
}

interface AnimationFrameHost {
  requestAnimationFrame?: (callback: () => void) => number
  cancelAnimationFrame?: (handle: number) => void
}

/**
 * Coalesces high-frequency continuous UI edits (color pickers, range sliders) to at most one
 * commit per animation frame while supporting synchronous immediate commits for discrete controls.
 */
export class FrameCoalescer<T> {
  private readonly commit: (value: T) => void
  private readonly requestFrame: (callback: () => void) => unknown
  private readonly cancelFrame: (handle: unknown) => void
  private handle: unknown = null
  private hasValue = false
  private pendingValue: T | undefined = undefined

  constructor(options: FrameCoalescerOptions<T>) {
    this.commit = options.commit
    const frameHost = globalThis as unknown as AnimationFrameHost
    this.requestFrame =
      options.requestFrame ??
      ((callback) =>
        typeof frameHost.requestAnimationFrame === 'function'
          ? frameHost.requestAnimationFrame(callback)
          : setTimeout(callback, 16))
    this.cancelFrame =
      options.cancelFrame ??
      ((handle) => {
        if (typeof frameHost.cancelAnimationFrame === 'function') {
          frameHost.cancelAnimationFrame(handle as number)
        } else {
          clearTimeout(handle as ReturnType<typeof setTimeout>)
        }
      })
  }

  /** Queues `value` for the next animation frame, replacing any earlier unrendered frame value. */
  schedule(value: T): void {
    this.pendingValue = value
    this.hasValue = true
    if (this.handle !== null) return
    this.handle = this.requestFrame(() => {
      this.handle = null
      if (!this.hasValue) return
      const next = this.pendingValue as T
      this.hasValue = false
      this.pendingValue = undefined
      this.commit(next)
    })
  }

  /** Cancels any pending frame and commits `value` (or the pending value) synchronously. */
  flush(value?: T): void {
    this.cancelHandle()
    if (value !== undefined) {
      this.hasValue = false
      this.pendingValue = undefined
      this.commit(value)
      return
    }
    if (!this.hasValue) return
    const next = this.pendingValue as T
    this.hasValue = false
    this.pendingValue = undefined
    this.commit(next)
  }

  /** Drops any pending frame update without invoking `commit`. */
  cancel(): void {
    this.cancelHandle()
    this.hasValue = false
    this.pendingValue = undefined
  }

  private cancelHandle(): void {
    if (this.handle === null) return
    const current = this.handle
    this.handle = null
    this.cancelFrame(current)
  }
}
