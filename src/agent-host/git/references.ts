// Keeps the pull requests and issues a window shows current with tiered cadence:
// active board references refresh within 30s-60s, while non-board references stay heavily cached.

/** How often an open reference pinned on the board is read again when checks are pending or just shown. */
export const BOARD_REFERENCE_PENDING_MS = 30_000
/** How often an open steady-state reference pinned on the board is read again. */
export const BOARD_REFERENCE_REFRESH_MS = 60_000
/** How often a non-board open reference that stays watched is read again (heavy cache tier). */
export const REFERENCE_REFRESH_MS = 5 * 60_000
/** A non-board reference watched again is read at once when its last read is older than this. */
export const REFERENCE_SHOWN_MS = 5 * 60_000
/** The most references one subscriber has watched; the rest are ignored. */
export const MAX_WATCHED_REFERENCES = 60

const TICK_MS = 15_000
const RETRY_BOARD_MS = 30_000
const RETRY_MS = 60_000
const RETRY_MAX_MS = 30 * 60_000

export interface ReferenceWatchDeps {
  now: () => number
  /** When a reference was last read, whether it can still change, and whether checks are pending. */
  cached: (url: string) => { at: number; live: boolean; pending?: boolean } | undefined
  /** Reads a reference; `fresh` bypasses general caching for due board refreshes. */
  read: (url: string, fresh?: boolean) => Promise<unknown>
}

export interface ReferenceWatcher {
  /** Replaces what a subscriber shows; an empty list releases it. */
  watch(subscriberId: string, urls: readonly string[], boardUrls?: readonly string[]): void
  watchers(url: string): string[]
  release(subscriberId: string): void
  stop(): void
}

export function createReferenceWatcher(deps: ReferenceWatchDeps): ReferenceWatcher {
  const subscribers = new Map<string, { all: string[]; board: Set<string> }>()
  const failures = new Map<string, { count: number; retryAt: number }>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let sweeping = false

  function watched(): { all: string[]; board: Set<string> } {
    const board = new Set<string>()
    const seen = new Set<string>()
    for (const entry of subscribers.values()) {
      for (const url of entry.board) board.add(url)
      for (const url of entry.all) seen.add(url)
    }
    // Sweep board-pinned references ahead of heavily-cached background ones.
    const prioritized = [...seen].sort((a, b) => Number(board.has(b)) - Number(board.has(a)))
    return { all: prioritized, board }
  }

  function isDue(
    url: string,
    isBoard: boolean,
    onShown: boolean,
    entry: { at: number; live: boolean; pending?: boolean } | undefined,
  ): boolean {
    const failed = failures.get(url)
    if (failed && deps.now() < failed.retryAt) return false
    if (!entry) return true
    if (!entry.live) return false
    const minAge = isBoard
      ? onShown || entry.pending
        ? BOARD_REFERENCE_PENDING_MS
        : BOARD_REFERENCE_REFRESH_MS
      : onShown
        ? REFERENCE_SHOWN_MS
        : REFERENCE_REFRESH_MS
    return deps.now() - entry.at >= minAge
  }

  function noteFailure(url: string, isBoard: boolean): void {
    const count = (failures.get(url)?.count ?? 0) + 1
    const base = isBoard ? RETRY_BOARD_MS : RETRY_MS
    const delay = Math.min(base * 2 ** (count - 1), RETRY_MAX_MS)
    failures.set(url, { count, retryAt: deps.now() + delay })
  }

  // One read at a time, so a long list never opens many gh processes at once.
  async function sweep(onShown: boolean): Promise<void> {
    if (sweeping) return
    sweeping = true
    try {
      const { all, board } = watched()
      const activeSet = new Set(all)
      for (const url of failures.keys()) if (!activeSet.has(url)) failures.delete(url)
      for (const url of all) {
        if (subscribers.size === 0) break
        const isBoard = board.has(url)
        const cached = deps.cached(url)
        if (!isDue(url, isBoard, onShown, cached)) continue
        try {
          await deps.read(url, isBoard)
          failures.delete(url)
        } catch {
          noteFailure(url, isBoard)
        }
      }
    } finally {
      sweeping = false
    }
  }

  function arm(): void {
    if (timer !== null || subscribers.size === 0) return
    timer = setTimeout(() => {
      timer = null
      void sweep(false).then(arm)
    }, TICK_MS)
    timer.unref()
  }

  function pausePolling(): void {
    if (timer !== null) clearTimeout(timer)
    timer = null
    // 清理已过期的失败退避记录，保留仍在退避期内的项，防止 1->0->1 切换抹除指数退避。
    const now = deps.now()
    for (const [url, entry] of failures) {
      if (now >= entry.retryAt) failures.delete(url)
    }
  }

  function stop(): void {
    subscribers.clear()
    failures.clear()
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  return {
    watch(subscriberId, urls, boardUrls = []) {
      const boardSet = new Set(boardUrls)
      const next = [...new Set([...urls, ...boardUrls])].slice(0, MAX_WATCHED_REFERENCES)
      const cappedBoard = new Set([...boardSet].filter((url) => next.includes(url)))
      if (next.length === 0) subscribers.delete(subscriberId)
      else subscribers.set(subscriberId, { all: next, board: cappedBoard })
      if (subscribers.size === 0) {
        pausePolling()
        return
      }
      arm()
      void sweep(true)
    },
    watchers(url) {
      return [...subscribers].filter(([, entry]) => entry.all.includes(url)).map(([id]) => id)
    },
    release(subscriberId) {
      if (!subscribers.delete(subscriberId)) return
      if (subscribers.size === 0) pausePolling()
    },
    stop,
  }
}
