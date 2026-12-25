// Bounded, coalesced missing-folder existence checks for Projects so remounted external drives
// recover automatically on demand without hanging on stalled mounts or stacking duplicate probes.

/** Default timeout for each folder existence probe so hung mounts never block recovery. */
export const MISSING_FOLDER_STAT_TIMEOUT_MS = 2_000

export type FolderProbeResult = 'exists' | 'missing' | 'timeout'

/**
 * Probes whether `folder` is an accessible directory with a hard timeout so stalled network
 * mounts or remounting external volumes cannot hang the agent host.
 */
export async function probeDirectoryWithTimeout(
  folder: string,
  check: (value: string) => Promise<boolean>,
  timeoutMs = MISSING_FOLDER_STAT_TIMEOUT_MS,
): Promise<FolderProbeResult> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const probe = Promise.resolve()
    .then(() => check(folder))
    .then(
      (ok): FolderProbeResult => (ok ? 'exists' : 'missing'),
      (): FolderProbeResult => 'missing',
    )
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return probe
  const timeout = new Promise<FolderProbeResult>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([probe, timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export interface MissingCheckEntry<RecordT> {
  record: RecordT
  folder: string
  key: string
}

export interface MissingFolderRefreshOptions {
  /** When true, only probes folders currently marked missing; skips everything when none are. */
  onlyMissing: boolean
  /** Optional subset of folder keys to inspect; null inspects all matching entries. */
  targetKeys?: ReadonlySet<string> | null
  /** Whether to invoke `onChanged` when any folder's missing state flips. */
  notify: boolean
}

interface PendingRefresh {
  onlyMissing: boolean
  targetKeys: Set<string> | null
  notify: boolean
}

export interface MissingFolderRefresherDeps<RecordT> {
  entries(): MissingCheckEntry<RecordT>[]
  isMissing(key: string): boolean
  setMissing(key: string, missing: boolean): void
  isDirectory(folder: string): Promise<boolean>
  timeoutMs: number
  onChanged(): void
  onRecovered?(records: readonly RecordT[]): void
}

/**
 * Coalesces overlapping missing-folder refreshes so bursts of focus, wake, or click triggers never
 * pile up duplicate `stat` waves while still ensuring any target requested mid-flight is checked.
 */
export class MissingFolderRefresher<RecordT> {
  private active: Promise<void> | null = null
  private pending: PendingRefresh | null = null
  private pendingPromise: Promise<void> | null = null
  private resolvePending: (() => void) | null = null

  constructor(private readonly deps: MissingFolderRefresherDeps<RecordT>) {}

  /** Whether any entry (or any entry in `targetKeys`) is currently marked missing. */
  hasMissing(targetKeys?: ReadonlySet<string> | null): boolean {
    for (const entry of this.deps.entries()) {
      if (targetKeys && !targetKeys.has(entry.key)) continue
      if (this.deps.isMissing(entry.key)) return true
    }
    return false
  }

  /** Runs a bounded check, coalescing concurrent callers instead of stacking overlapping passes. */
  run(options: MissingFolderRefreshOptions): Promise<void> {
    if (options.onlyMissing && !this.hasMissing(options.targetKeys)) {
      return Promise.resolve()
    }
    if (!this.active) {
      return this.start(options)
    }
    this.mergePending(options)
    if (!this.pendingPromise) {
      this.pendingPromise = new Promise<void>((resolve) => {
        this.resolvePending = resolve
      })
    }
    return this.pendingPromise
  }

  private mergePending(options: MissingFolderRefreshOptions): void {
    const incomingTargets = options.targetKeys ? new Set(options.targetKeys) : null
    if (!this.pending) {
      this.pending = {
        onlyMissing: options.onlyMissing,
        targetKeys: incomingTargets,
        notify: options.notify,
      }
      return
    }
    this.pending.onlyMissing = this.pending.onlyMissing && options.onlyMissing
    this.pending.notify = this.pending.notify || options.notify
    if (this.pending.targetKeys === null || incomingTargets === null) {
      this.pending.targetKeys = null
    } else {
      for (const key of incomingTargets) this.pending.targetKeys.add(key)
    }
  }

  private start(initial: MissingFolderRefreshOptions): Promise<void> {
    const firstPass = this.executePass(initial)
    const loop = (async () => {
      try {
        await firstPass
        while (this.pending) {
          const next = this.pending
          const done = this.resolvePending
          this.pending = null
          this.pendingPromise = null
          this.resolvePending = null
          try {
            await this.executePass(next)
          } finally {
            done?.()
          }
        }
      } finally {
        this.active = null
      }
    })()
    this.active = loop
    return firstPass
  }

  private async executePass(options: MissingFolderRefreshOptions): Promise<void> {
    const candidates = this.deps.entries().filter((entry) => {
      if (options.targetKeys && !options.targetKeys.has(entry.key)) return false
      if (options.onlyMissing && !this.deps.isMissing(entry.key)) return false
      return true
    })
    if (candidates.length === 0) return

    let changed = false
    const recovered = new Set<RecordT>()
    await Promise.all(
      candidates.map(async (entry) => {
        const result = await probeDirectoryWithTimeout(
          entry.folder,
          this.deps.isDirectory,
          this.deps.timeoutMs,
        )
        if (result === 'timeout') return
        const nowMissing = result === 'missing'
        const wasMissing = this.deps.isMissing(entry.key)
        if (wasMissing !== nowMissing) {
          this.deps.setMissing(entry.key, nowMissing)
          changed = true
          if (wasMissing && !nowMissing) recovered.add(entry.record)
        }
      }),
    )
    if (changed && options.notify) this.deps.onChanged()
    if (recovered.size > 0) this.deps.onRecovered?.([...recovered])
  }
}
