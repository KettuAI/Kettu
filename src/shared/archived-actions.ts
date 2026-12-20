// Shared async action guards, keyed single-flight deduplication, and one-shot confirm guards for
// Settings > Archived rows, archived project cards, bulk restore, and delete confirmation.

/** Async or sync callback accepted by archived row and project card action triggers. */
export type ArchivedAsyncAction = () => Promise<void> | void

export interface RunArchivedActionOptions {
  /** Optional pre-flight check evaluated synchronously before marking the action pending. */
  canRun?: () => boolean
  /**
   * Optional error handler invoked after resetting pending state when `action` throws or rejects.
   * When omitted, errors are re-thrown to the caller after pending resets to `false`.
   */
  onError?: (error: unknown) => void
}

export interface ArchivedActionGuard {
  /** Synchronous read of whether an action invocation is currently in flight. */
  isPending(): boolean
  /** Subscribes to pending-state transitions (`false -> true -> false`) for `useSyncExternalStore`. */
  subscribe(listener: () => void): () => void
  /**
   * Executes `action` when idle and permitted by `canRun`.
   * Marks pending synchronously before calling `action`, awaits any returned Promise, and always
   * resets pending to `false` before resolving, invoking `onError`, or re-throwing.
   * Returns `true` when the action ran and resolved, or `false` when skipped or handled via `onError`.
   */
  run(action: ArchivedAsyncAction, options?: RunArchivedActionOptions): Promise<boolean>
}

/**
 * Creates a single-trigger async action guard that pairs an immediate synchronous re-entry lock
 * with reactive `isPending` / `subscribe` notifications so rapid double-clicks before React
 * re-renders cannot submit duplicate requests.
 */
export function createArchivedActionGuard(): ArchivedActionGuard {
  let pending = false
  const listeners = new Set<() => void>()

  const setPending = (next: boolean): void => {
    if (pending === next) return
    pending = next
    for (const listener of listeners) listener()
  }

  const run = async (
    action: ArchivedAsyncAction,
    options?: RunArchivedActionOptions,
  ): Promise<boolean> => {
    if (pending) return false
    if (options?.canRun && !options.canRun()) return false
    setPending(true)
    let caught: { error: unknown } | null = null
    try {
      await action()
    } catch (error) {
      caught = { error }
    } finally {
      setPending(false)
    }
    if (caught !== null) {
      if (options?.onError) {
        options.onError(caught.error)
        return false
      }
      throw caught.error
    }
    return true
  }

  return {
    isPending: () => pending,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    run,
  }
}

export interface KeyedSingleFlight<K> {
  /** Whether an operation for `key` is currently in flight. */
  has(key: K): boolean
  /**
   * Runs `task` for `key`, or returns the already in-flight Promise when `key` is active.
   * Clears `key` before the returned Promise settles so subsequent retries run fresh.
   */
  run<T>(key: K, task: () => Promise<T>): Promise<T>
}

/**
 * Deduplicates concurrent async operations sharing the same key (for example a session id or
 * project path) while allowing all callers to await the full duration of the active Promise.
 */
export function createKeyedSingleFlight<K>(): KeyedSingleFlight<K> {
  const inFlight = new Map<K, Promise<unknown>>()

  return {
    has: (key) => inFlight.has(key),
    run: <T>(key: K, task: () => Promise<T>): Promise<T> => {
      const existing = inFlight.get(key)
      if (existing) return existing as Promise<T>
      let promise: Promise<T>
      try {
        promise = Promise.resolve(task())
      } catch (error) {
        return Promise.reject(error)
      }
      const tracked = promise.finally(() => {
        if (inFlight.get(key) === tracked) {
          inFlight.delete(key)
        }
      })
      inFlight.set(key, tracked)
      return tracked
    },
  }
}

export interface RunArchivedRestoreParams<K> {
  key: K
  run: () => Promise<void>
  restoreFlight?: KeyedSingleFlight<K>
  rpcFlight?: KeyedSingleFlight<K>
  onRestored?: () => void
  onError: (error: unknown) => void
}

/**
 * Orchestrates a single archived session or project restore with optional single-flight
 * deduplication at both the outer restore flow (preventing duplicate toasts/side effects) and the
 * inner RPC level (preventing duplicate host requests across single and bulk restore flows).
 */
export function runArchivedRestore<K>(params: RunArchivedRestoreParams<K>): Promise<void> {
  const execute = async (): Promise<void> => {
    try {
      await (params.rpcFlight ? params.rpcFlight.run(params.key, params.run) : params.run())
      params.onRestored?.()
    } catch (error) {
      params.onError(error)
    }
  }

  return params.restoreFlight ? params.restoreFlight.run(params.key, execute) : execute()
}

export interface ConfirmOnceGuard<T extends object> {
  /** Claims `target` once; returns false when `target` is null or was already confirmed. */
  claim(target: T | null): target is T
  /** Resets the claimed target once the dialog finishes closing. */
  reset(): void
}

/**
 * Ensures an open confirmation dialog target can only be confirmed once, blocking rapid
 * double-clicks before close commits as well as clicks during exit transitions.
 */
export function createConfirmOnceGuard<T extends object>(): ConfirmOnceGuard<T> {
  let claimed: T | null = null
  return {
    claim: (target): target is T => {
      if (target === null || claimed === target) return false
      claimed = target
      return true
    },
    reset: () => {
      claimed = null
    },
  }
}
