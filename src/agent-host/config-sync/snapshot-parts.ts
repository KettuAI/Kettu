// Reads the parts of a config sync snapshot side by side, each with a limit of its own. A part that
// fails or takes too long is only left out and named as unavailable, so the sync neither waits for
// it nor takes what it holds for deleted.

import type { SyncUnavailableScope } from '@shared/config-sync-bridge'

/** Below the time the main process waits for the whole snapshot, so the other parts still arrive. */
const PART_BUDGET_MS = 10_000
/** A snapshot slower than this logs how long each of its parts took. */
const SLOW_SNAPSHOT_MS = 2_000

export interface SnapshotPartsOptions {
  budgetMs?: number | undefined
  log?: ((level: 'info' | 'warn', message: string) => void) | undefined
}

export class SnapshotParts {
  readonly unavailable: SyncUnavailableScope[] = []
  readonly warnings: string[] = []
  private readonly startedAt = performance.now()
  private readonly budgetMs: number
  private readonly times: string[] = []

  /** `stuck` outlives a snapshot: the parts whose earlier read ran out of time and still goes on. */
  constructor(
    private readonly stuck: Set<string>,
    private readonly options: SnapshotPartsOptions = {},
  ) {
    this.budgetMs = options.budgetMs ?? PART_BUDGET_MS
  }

  /** Leaves a part out without reading it. */
  skip(scope: SyncUnavailableScope): void {
    this.unavailable.push(scope)
  }

  /**
   * What `read` gives, or null when the part is left out. Every part has until the same moment,
   * also one that waited for another; `signal` tells a read that nobody waits for it any more.
   */
  async read<T>(
    scope: SyncUnavailableScope,
    name: string,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    // Starting it again would only pile up reads of a disk that does not answer.
    if (this.stuck.has(scope)) {
      return this.leaveOut(scope, `Reading ${name} for sync still has not finished; skipped it`)
    }
    const startedAt = performance.now()
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<'late'>((resolve) => {
      timer = setTimeout(
        () => resolve('late'),
        Math.max(0, this.budgetMs - (startedAt - this.startedAt)),
      )
    })
    const reading = Promise.resolve()
      .then(() => read(abort.signal))
      .then((value) => ({ value }))
    try {
      const result = await Promise.race([reading, timedOut])
      if (result !== 'late') return result.value
      abort.abort()
      this.stuck.add(scope)
      const settled = (): void => void this.stuck.delete(scope)
      reading.then(settled, settled)
      return this.leaveOut(
        scope,
        `Reading ${name} for sync took over ${this.budgetMs} ms; skipped it`,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return this.leaveOut(scope, `Failed to read ${name} for sync: ${message}`)
    } finally {
      clearTimeout(timer)
      this.times.push(`${name} ${Math.round(performance.now() - startedAt)}`)
    }
  }

  /** Logs the time of each part when the snapshot was slow. */
  report(): void {
    const took = Math.round(performance.now() - this.startedAt)
    if (took < SLOW_SNAPSHOT_MS) return
    this.options.log?.(
      'info',
      `The config sync snapshot took ${took} ms: ${this.times.join(', ')} ms`,
    )
  }

  private leaveOut(scope: SyncUnavailableScope, message: string): null {
    this.unavailable.push(scope)
    this.warnings.push(message)
    this.options.log?.('warn', message)
    return null
  }
}
