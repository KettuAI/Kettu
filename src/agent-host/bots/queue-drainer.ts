// Serializes queued-work drains across Bots so waking multiple Bots never races past the
// host-wide concurrency cap, while coalescing re-entrant drain requests into one follow-up pass.

export const DEFAULT_DRAIN_BASE_BACKOFF_MS = 1_000
export const DEFAULT_DRAIN_MAX_BACKOFF_MS = 60_000
export const DEFAULT_DRAIN_MAX_AUTO_RETRIES = 5

export interface BotQueueDrainerOptions {
  /** Called when a drain pass throws, instead of aborting other Bots' pending drains. */
  onError?: (error: unknown, botIds: ReadonlySet<string>) => void
  /** Clock source in milliseconds (injectable for tests). */
  now?: () => number
  /** Initial per-Bot backoff after a failed pass. */
  baseBackoffMs?: number
  /** Upper bound for per-Bot exponential backoff. */
  maxBackoffMs?: number
  /** Max automatic backed-off retries per failure streak before waiting for a new trigger. */
  maxAutoRetries?: number
}

export function queuedBotIds(
  requests: Iterable<{ botId: string; status: string; waitsFor?: string }>,
  options?: { include?: Iterable<string>; waitsFor?: string },
): Set<string> {
  const botIds = new Set<string>(options?.include ?? [])
  const waitsFor = options?.waitsFor
  for (const request of requests) {
    if (request.status !== 'queued') continue
    if (waitsFor === undefined || request.waitsFor === waitsFor) botIds.add(request.botId)
  }
  return botIds
}

export class BotQueueDrainer {
  private active: Promise<void> | null = null
  private readonly pending = new Set<string>()
  private readonly isolated: string[] = []
  private readonly deferred = new Set<string>()
  private readonly backoff = new Map<string, { failures: number; nextAt: number }>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimerAt = 0
  private readonly now: () => number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly maxAutoRetries: number
  private readonly onError?: (error: unknown, botIds: ReadonlySet<string>) => void

  constructor(
    private readonly runPass: (botIds: ReadonlySet<string>) => Promise<void>,
    private readonly onIdle: () => void,
    private readonly isDisposed: () => boolean,
    options: BotQueueDrainerOptions = {},
  ) {
    this.onError = options.onError
    this.now = options.now ?? (() => Date.now())
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_DRAIN_BASE_BACKOFF_MS)
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_DRAIN_MAX_BACKOFF_MS,
    )
    this.maxAutoRetries = Math.max(0, options.maxAutoRetries ?? DEFAULT_DRAIN_MAX_AUTO_RETRIES)
  }

  drain(botIds: Iterable<string>): Promise<void> {
    if (this.isDisposed()) return Promise.resolve()
    const now = this.now()
    for (const id of botIds) {
      const state = this.backoff.get(id)
      if (state && now < state.nextAt) {
        this.deferred.add(id)
      } else {
        this.pending.add(id)
        this.deferred.delete(id)
      }
    }
    this.armRetryTimer()
    if (this.active) return this.active
    if (this.pending.size === 0 && this.isolated.length === 0) return Promise.resolve()
    let finish!: () => void
    const pass = new Promise<void>((resolve) => {
      finish = resolve
    })
    // Publish `active` synchronously before invoking `runPass` so any re-entrant `drain()` call
    // during `runPass`'s synchronous prefix coalesces into this pass instead of starting a second one.
    this.active = pass
    void (async () => {
      try {
        while (!this.isDisposed()) {
          const batch = this.takeNextBatch()
          if (!batch) break
          try {
            await this.runPass(batch)
            for (const id of batch) {
              this.backoff.delete(id)
              this.deferred.delete(id)
            }
          } catch (error) {
            this.reportError(error, batch)
            if (batch.size > 1) {
              // Isolate each Bot in the failed batch so healthy Bots still run immediately and
              // only the failing Bot(s) enter backoff.
              for (const id of batch) {
                if (!this.isolated.includes(id)) this.isolated.push(id)
              }
            } else {
              const [failedId] = batch
              if (failedId !== undefined) this.recordFailure(failedId)
            }
          }
        }
      } finally {
        this.active = null
        if (this.isDisposed()) {
          this.clear()
        } else {
          this.armRetryTimer()
          try {
            this.onIdle()
          } catch (error) {
            this.reportError(error, new Set())
          }
        }
        finish()
      }
    })()
    return pass
  }

  clear(): void {
    this.pending.clear()
    this.isolated.length = 0
    this.deferred.clear()
    this.backoff.clear()
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
      this.retryTimerAt = 0
    }
  }

  private takeNextBatch(): Set<string> | null {
    const now = this.now()
    while (this.isolated.length > 0) {
      const id = this.isolated.shift()!
      this.pending.delete(id)
      const state = this.backoff.get(id)
      if (state && now < state.nextAt) {
        this.deferred.add(id)
        continue
      }
      return new Set([id])
    }
    if (this.pending.size === 0) return null
    const ready = new Set<string>()
    for (const id of this.pending) {
      const state = this.backoff.get(id)
      if (state && now < state.nextAt) {
        this.deferred.add(id)
      } else {
        ready.add(id)
      }
    }
    this.pending.clear()
    return ready.size > 0 ? ready : null
  }

  private recordFailure(botId: string): void {
    const requeuedDuringPass = this.pending.delete(botId)
    const prev = this.backoff.get(botId)
    const failures = (prev?.failures ?? 0) + 1
    const delay = Math.min(this.baseBackoffMs * 2 ** (failures - 1), this.maxBackoffMs)
    this.backoff.set(botId, { failures, nextAt: this.now() + delay })
    if (failures <= this.maxAutoRetries || requeuedDuringPass) {
      this.deferred.add(botId)
    }
  }

  private reportError(error: unknown, batch: ReadonlySet<string>): void {
    try {
      this.onError?.(error, batch)
    } catch {
      // Never let error logging disrupt remaining pending drains or onIdle.
    }
  }

  private armRetryTimer(): void {
    if (this.isDisposed() || this.deferred.size === 0) {
      if (this.retryTimer !== null) {
        clearTimeout(this.retryTimer)
        this.retryTimer = null
        this.retryTimerAt = 0
      }
      return
    }
    const now = this.now()
    let soonest = Infinity
    for (const id of this.deferred) {
      const at = this.backoff.get(id)?.nextAt ?? now
      if (at < soonest) soonest = at
    }
    if (!Number.isFinite(soonest)) return
    if (this.retryTimer !== null && this.retryTimerAt <= soonest) return
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimerAt = soonest
    const delay = Math.min(Math.max(0, soonest - now), 2 ** 31 - 1)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.retryTimerAt = 0
      if (this.isDisposed()) {
        this.clear()
        return
      }
      const currentNow = this.now()
      const due: string[] = []
      for (const id of [...this.deferred]) {
        const state = this.backoff.get(id)
        if (!state || currentNow >= state.nextAt) {
          this.deferred.delete(id)
          due.push(id)
        }
      }
      if (due.length > 0) void this.drain(due)
      this.armRetryTimer()
    }, delay)
    this.retryTimer.unref?.()
  }
}
