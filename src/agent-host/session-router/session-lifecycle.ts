// Per-session lifecycle serialization and in-flight load cancellation for SessionRouter.
// Same-session load/resume/close/delete operations run in arrival order while distinct sessions
// stay independent; a close or delete immediately cancels earlier in-flight or queued loads so
// startup work aborts without blocking close.

export interface PendingLoad<TChild> {
  readonly aborted: Promise<never>
  readonly cancelled: boolean
  trackChild(child: TChild): void
  throwIfCancelled(): void
}

interface LoadEntry<TChild> extends PendingLoad<TChild> {
  readonly children: Set<TChild>
  cancel(reason: string): TChild[]
}

interface SessionSlot<TChild> {
  tail: Promise<void>
  readonly loads: Set<LoadEntry<TChild>>
}

/** Races `promise` against an abort signal while suppressing late rejections from `promise`. */
export function raceAbort<T>(promise: Promise<T>, aborted: Promise<never>): Promise<T> {
  promise.catch(() => {})
  return Promise.race([promise, aborted])
}

export class SessionLifecycleQueue<TChild> {
  private readonly slots = new Map<string, SessionSlot<TChild>>()

  private slotOf(sessionId: string): SessionSlot<TChild> {
    let slot = this.slots.get(sessionId)
    if (!slot) {
      slot = { tail: Promise.resolve(), loads: new Set() }
      this.slots.set(sessionId, slot)
    }
    return slot
  }

  private prune(sessionId: string, slot: SessionSlot<TChild>, tail: Promise<void>): void {
    if (this.slots.get(sessionId) === slot && slot.tail === tail && slot.loads.size === 0) {
      this.slots.delete(sessionId)
    }
  }

  /** Serializes a lifecycle task for `sessionId` without blocking other sessions. */
  enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const slot = this.slotOf(sessionId)
    const run = slot.tail.then(task, task)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    slot.tail = settled
    void settled.then(() => this.prune(sessionId, slot, settled))
    return run
  }

  /**
   * Registers an in-flight/queued load for `sessionId` synchronously on arrival and runs `task`
   * in that session's queue so a later close or delete can cancel it immediately.
   */
  enqueueLoad(
    sessionId: string,
    task: (load: PendingLoad<TChild>) => Promise<void>,
  ): Promise<void> {
    const slot = this.slotOf(sessionId)
    let cancelled = false
    let cancelReason: string | null = null
    let rejectAbort!: (error: Error) => void
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject
    })
    aborted.catch(() => {})
    const entry: LoadEntry<TChild> = {
      children: new Set<TChild>(),
      aborted,
      get cancelled() {
        return cancelled
      },
      trackChild(child: TChild) {
        this.children.add(child)
      },
      throwIfCancelled() {
        if (cancelled) throw new Error(cancelReason ?? 'Session load cancelled')
      },
      cancel(reason: string) {
        if (cancelled) return []
        cancelled = true
        cancelReason = reason
        const tracked = [...this.children]
        rejectAbort(new Error(reason))
        return tracked
      },
    }
    slot.loads.add(entry)
    return this.enqueue(sessionId, async () => {
      try {
        await task(entry)
      } finally {
        slot.loads.delete(entry)
      }
    })
  }

  /**
   * Cancels every pending or active load registered so far for `sessionId` and returns all
   * child handles they have already touched so the caller can retire or await their exit.
   */
  cancelLoads(sessionId: string, reason: string): TChild[] {
    const slot = this.slots.get(sessionId)
    if (!slot || slot.loads.size === 0) return []
    const children: TChild[] = []
    for (const load of [...slot.loads]) {
      slot.loads.delete(load)
      children.push(...load.cancel(reason))
    }
    return children
  }

  /** Cancels all pending or active loads across every session (e.g. during router shutdown). */
  cancelAll(reason: string): TChild[] {
    const children: TChild[] = []
    for (const sessionId of [...this.slots.keys()]) {
      children.push(...this.cancelLoads(sessionId, reason))
    }
    return children
  }
}
