// Delayed-commit queue for Inbox actions with a 6-second Undo window:
// - Holds the pending reply/done/snooze for 6 seconds before invoking the host.
// - Undoing cancels the timer so nothing is ever sent to the session.
// - Scheduling a second action flushes the previous one immediately in FIFO order.
// - Flushing on window close / quit / reload runs at most once even if multiple lifecycle events fire.

export const INBOX_UNDO_MS = 6_000

export interface PendingInboxAction<TMeta = unknown> {
  id: string
  meta: TMeta
  /** Executes the real host mutation once. */
  commit: () => Promise<void>
  /** Restores UI state (message back in Todo, draft and picks kept) when commit rejects. */
  onError: (error: unknown) => void
  /** Restores UI state without ever contacting the host when undone in time. */
  onUndo: () => void
  /** Clears optimistic overlay once the host confirms the commit. */
  onCommitted?: () => void
}

interface InternalEntry<TMeta> extends PendingInboxAction<TMeta> {
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

export class InboxUndoQueue<TMeta = unknown> {
  private active: InternalEntry<TMeta> | null = null
  private inFlight = 0
  private tail: Promise<void> = Promise.resolve()
  private lastHasPendingWork = false
  private readonly listeners = new Set<(meta: TMeta | null) => void>()
  private readonly workListeners = new Set<(pending: boolean) => void>()

  constructor(private readonly delayMs = INBOX_UNDO_MS) {}

  get current(): TMeta | null {
    return this.active ? this.active.meta : null
  }

  /** True while an action is armed for undo or its host commit is still in flight. */
  get hasPendingWork(): boolean {
    return this.active !== null || this.inFlight > 0
  }

  subscribe(listener: (meta: TMeta | null) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeWork(listener: (pending: boolean) => void): () => void {
    this.workListeners.add(listener)
    return () => {
      this.workListeners.delete(listener)
    }
  }

  /**
   * Arms a new pending action for `delayMs`. Any previously armed action is immediately flushed
   * first so its host mutation lands in order before the new one can commit.
   */
  schedule(action: PendingInboxAction<TMeta>): void {
    if (this.active && !this.active.settled) {
      this.commitEntry(this.active)
    }
    const entry: InternalEntry<TMeta> = {
      ...action,
      timer: null,
      settled: false,
    }
    this.active = entry
    entry.timer = setTimeout(() => {
      this.commitEntry(entry)
    }, this.delayMs)
    this.notify()
    this.notifyWork()
  }

  /** Cancels the currently armed action before it commits. Returns true if an action was undone. */
  undo(): boolean {
    const entry = this.active
    if (!entry || entry.settled) return false
    entry.settled = true
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    this.active = null
    this.notify()
    this.notifyWork()
    entry.onUndo()
    return true
  }

  /**
   * Immediately commits any armed action (at most once) and returns a promise settling when all
   * queued commits finish. Safe to invoke redundantly from both `beforeunload` and `pagehide`.
   */
  flushNow(): Promise<void> {
    if (this.active && !this.active.settled) {
      this.commitEntry(this.active)
    }
    return this.tail
  }

  /** Resets queue state in tests without running callbacks. */
  clearForTest(): void {
    if (this.active?.timer != null) {
      clearTimeout(this.active.timer)
    }
    this.active = null
    this.inFlight = 0
    this.tail = Promise.resolve()
    this.notify()
    this.notifyWork()
  }

  private commitEntry(entry: InternalEntry<TMeta>): void {
    if (entry.settled) return
    entry.settled = true
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    // Increment inFlight before clearing active so `hasPendingWork` never dips to false mid-handoff.
    const startImmediately = this.inFlight === 0
    this.inFlight += 1
    if (this.active === entry) {
      this.active = null
      this.notify()
    }
    this.notifyWork()
    const run = async (): Promise<void> => {
      try {
        await entry.commit()
        entry.onCommitted?.()
      } catch (error) {
        entry.onError(error)
      } finally {
        this.inFlight -= 1
        this.notifyWork()
      }
    }
    // Start synchronously when no prior commit is in flight so `beforeunload`/`pagehide`
    // flushes dispatch their IPC request before the renderer tears down.
    if (startImmediately) {
      this.tail = run()
    } else {
      this.tail = this.tail.then(run)
    }
  }

  private notify(): void {
    const meta = this.current
    for (const listener of this.listeners) listener(meta)
  }

  private notifyWork(): void {
    const next = this.hasPendingWork
    if (next === this.lastHasPendingWork) return
    this.lastHasPendingWork = next
    for (const listener of this.workListeners) listener(next)
  }
}
