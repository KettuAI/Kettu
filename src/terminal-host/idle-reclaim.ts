// Guarded V8 external-entity reclamation and PTY listener cleanup for terminal-host (#13187).
//
// In Electron utility processes with a small JS heap (often 3-5 MB in terminal-host), V8's minor
// GC (Scavenge) never sweeps the V8 Sandbox ExternalEntityTable. Native wrappers from node-pty,
// MessagePortMain, child_process, and libuv handles can accumulate until ExternalEntityTable hits
// OOM even while heapUsed stays tiny. Running a bounded major GC (`--expose-gc`) after idle or
// sustained native handle churn reclaims dead external table entries safely.

export const TERMINAL_IDLE_RECLAIM_MS = 30_000
export const TERMINAL_CHURN_RECLAIM_MIN_INTERVAL_MS = 60_000
export const TERMINAL_CHURN_THRESHOLD = 16
export const MAX_TERMINAL_GC_PAUSE_MS = 100

export interface DisposableListener {
  dispose(): void
}

export interface PendingPtyTeardown {
  done: Promise<void>
  forceKillPty: () => void
}

/** Waits for pending Windows process-tree teardowns up to `timeoutMs`, then force-kills any stragglers. */
export async function awaitPendingPtyTeardowns(
  pendingTeardowns: Set<PendingPtyTeardown>,
  timeoutMs: number,
  warn?: (message: string) => void,
): Promise<void> {
  if (pendingTeardowns.size === 0) return
  const limitMs = Math.max(0, timeoutMs)
  let timedOut = false
  let timer: NodeJS.Timeout | null = null
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, limitMs)
    timer.unref?.()
  })
  try {
    while (!timedOut && pendingTeardowns.size > 0) {
      const snapshot = [...pendingTeardowns]
      const allDone = Promise.all(snapshot.map((entry) => entry.done)).then(() => undefined)
      await Promise.race([allDone, timeoutPromise])
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (timedOut && pendingTeardowns.size > 0) {
    const remaining = [...pendingTeardowns]
    pendingTeardowns.clear()
    warn?.(
      `Timed out waiting ${limitMs} ms for ${remaining.length} Windows process tree teardown(s); forcing pty.kill()`,
    )
    for (const entry of remaining) {
      entry.forceKillPty()
    }
  }
}

/** Tracks node-pty event disposables per terminal so native listeners never leak on exit/stop. */
export class PtyListenerTracker<K extends object> {
  private readonly byKey = new WeakMap<K, DisposableListener[]>()

  attach(key: K, listeners: DisposableListener[]): void {
    this.dispose(key)
    this.byKey.set(key, listeners)
  }

  dispose(key: K): void {
    const list = this.byKey.get(key)
    if (!list) return
    this.byKey.delete(key)
    for (const listener of list) {
      try {
        listener.dispose()
      } catch {
        // Ignore teardown errors from an already-closed PTY wrapper.
      }
    }
  }
}

export interface TerminalHostReclaimerOptions {
  /** Idle delay before running a guarded GC sweep (default 30 s). */
  idleMs?: number
  /** Minimum interval between churn-triggered sweeps while terminals remain open (default 60 s). */
  minChurnIntervalMs?: number
  /** External churn units required to schedule a sweep while active (default 16). */
  churnThreshold?: number
  /** Hard GC pause ceiling in ms; exceeding it disables subsequent manual GC (default 100 ms). */
  maxGcPauseMs?: number
  /** GC function to invoke; defaults to `globalThis.gc` when `--expose-gc` is enabled. */
  gc?: (() => void) | null
  now?: () => number
  warn?: (message: string) => void
}

export class TerminalHostReclaimer {
  private readonly idleMs: number
  private readonly minChurnIntervalMs: number
  private readonly churnThreshold: number
  private readonly maxGcPauseMs: number
  private readonly gc: (() => void) | null
  private readonly now: () => number
  private timer: ReturnType<typeof setTimeout> | null = null
  private churn = 0
  private lastGcAt = Number.NEGATIVE_INFINITY
  private gcDisabled = false
  private stopped = false
  private gcRuns = 0

  constructor(private readonly options: TerminalHostReclaimerOptions = {}) {
    this.idleMs = Math.max(0, options.idleMs ?? TERMINAL_IDLE_RECLAIM_MS)
    this.minChurnIntervalMs = Math.max(
      0,
      options.minChurnIntervalMs ?? TERMINAL_CHURN_RECLAIM_MIN_INTERVAL_MS,
    )
    this.churnThreshold = Math.max(1, options.churnThreshold ?? TERMINAL_CHURN_THRESHOLD)
    this.maxGcPauseMs = Math.max(0, options.maxGcPauseMs ?? MAX_TERMINAL_GC_PAUSE_MS)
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

  get runs(): number {
    return this.gcRuns
  }

  /** Records native wrapper churn (port closes, PTY exits/spawns, Windows process polls). */
  noteChurn(weight = 1): void {
    if (this.stopped || this.gcDisabled || !this.gc || weight <= 0) return
    this.churn += weight
    if (this.churn >= this.churnThreshold) {
      const elapsed = this.now() - this.lastGcAt
      const delay = elapsed >= this.minChurnIntervalMs ? 0 : this.minChurnIntervalMs - elapsed
      this.arm(delay)
      return
    }
    this.arm(this.idleMs)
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

  private arm(delayMs: number): void {
    if (this.stopped || this.gcDisabled || !this.gc) return
    if (this.timer && delayMs > 0) return
    this.clearTimer()
    this.timer = setTimeout(
      () => {
        this.timer = null
        this.runGc()
      },
      Math.max(0, delayMs),
    )
    this.timer.unref?.()
  }

  private runGc(): void {
    if (this.stopped || this.gcDisabled || !this.gc || this.churn === 0) return
    this.churn = 0
    const started = this.now()
    try {
      this.gc()
    } catch (error) {
      this.gcDisabled = true
      this.options.warn?.(`Terminal host GC failed; disabling idle GC: ${(error as Error).message}`)
      return
    }
    const elapsed = Math.max(0, this.now() - started)
    this.lastGcAt = this.now()
    this.gcRuns += 1
    if (elapsed > this.maxGcPauseMs) {
      this.gcDisabled = true
      this.options.warn?.(
        `Terminal host GC paused for ${Math.round(elapsed)} ms (>${this.maxGcPauseMs} ms); disabling subsequent idle GC`,
      )
    }
  }
}
