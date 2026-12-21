// Shared async action guards, keyed single-flight deduplication, one-shot confirm guards, and
// delete confirmation view-state derivation for Settings > Archived rows, archived project cards,
// bulk restore, and delete confirmation.

import { isBotWorkSession, type BotSessionRef, type BotView } from './bots'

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

export interface ArchivedDeleteDialogTarget {
  summary: {
    origin?: string
    bot?: BotSessionRef | null
  }
  title: string
  subSessionCount: number
}

export interface ArchivedDeleteOwningBot<TLive extends { name: string } = BotView> {
  botId: string
  name: string
  live: TLive | undefined
}

export type ArchivedDeleteDialogDescription =
  | { kind: 'one' }
  | { kind: 'oneWithSubs'; count: number }
  | { kind: 'oneBotWork'; bot: string }
  | { kind: 'many' }
  | { kind: 'manyBotWorkSingleBot'; bot: string }
  | { kind: 'manyBotWorkMixed'; count: number; botNames: string[] }

export interface ArchivedDeleteDialogState<
  TEntry extends ArchivedDeleteDialogTarget = ArchivedDeleteDialogTarget,
  TLive extends { name: string } = BotView,
> {
  first: TEntry | null
  several: boolean
  subTotal: number
  botWorkEntries: TEntry[]
  owningBots: ArchivedDeleteOwningBot<TLive>[]
  liveOwningBots: (ArchivedDeleteOwningBot<TLive> & { live: TLive })[]
  singleBotWork: boolean
  singleBotName: string
  description: ArchivedDeleteDialogDescription
}

/** Resolves a Bot's display name from live store state, falling back to snapshot metadata. */
export function resolveArchivedBotName(
  bot: BotSessionRef,
  live: { name: string } | undefined,
): string {
  return live?.name ?? bot.botName ?? (bot.botHandle ? `@${bot.botHandle}` : 'Bot')
}

/**
 * Derives display metadata for Settings > Archived's delete confirmation dialog from `shown`.
 * Safely handles an empty `shown` array while the dialog is closed/unopened so callers never
 * dereference `shown[0]` before targets exist.
 */
export function resolveDeleteArchivedDialogState<
  TEntry extends ArchivedDeleteDialogTarget,
  TLive extends { name: string } = BotView,
>(
  shown: readonly TEntry[],
  botsById: Readonly<Record<string, TLive | undefined>>,
): ArchivedDeleteDialogState<TEntry, TLive> {
  const first = shown[0] ?? null
  const several = shown.length > 1
  const subTotal = shown.reduce((sum, entry) => sum + entry.subSessionCount, 0)
  const botWorkEntries = shown.filter((entry) => isBotWorkSession(entry.summary))

  const owningBots: ArchivedDeleteOwningBot<TLive>[] = []
  const seen = new Set<string>()
  for (const entry of botWorkEntries) {
    const bot = entry.summary.bot
    if (!bot) continue
    const key = bot.botId || bot.botHandle || bot.botName || 'bot'
    if (seen.has(key)) continue
    seen.add(key)
    const live = bot.botId ? botsById[bot.botId] : undefined
    owningBots.push({ botId: bot.botId, name: resolveArchivedBotName(bot, live), live })
  }

  const liveOwningBots = owningBots.filter(
    (item): item is ArchivedDeleteOwningBot<TLive> & { live: TLive } => item.live !== undefined,
  )

  const singleBotWork = shown.length === 1 && first !== null && isBotWorkSession(first.summary)
  const singleBotName = owningBots[0]?.name ?? 'Bot'

  let description: ArchivedDeleteDialogDescription
  if (several) {
    if (botWorkEntries.length === 0) {
      description = { kind: 'many' }
    } else if (botWorkEntries.length === shown.length && owningBots.length === 1) {
      description = { kind: 'manyBotWorkSingleBot', bot: owningBots[0]!.name }
    } else {
      description = {
        kind: 'manyBotWorkMixed',
        count: botWorkEntries.length,
        botNames: owningBots.map((item) => item.name),
      }
    }
  } else if (singleBotWork) {
    description = { kind: 'oneBotWork', bot: singleBotName }
  } else if (subTotal > 0) {
    description = { kind: 'oneWithSubs', count: subTotal }
  } else {
    description = { kind: 'one' }
  }

  return {
    first,
    several,
    subTotal,
    botWorkEntries,
    owningBots,
    liveOwningBots,
    singleBotWork,
    singleBotName,
    description,
  }
}
