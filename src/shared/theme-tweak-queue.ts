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
