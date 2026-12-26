// App-level plugin inspection and confirmation queue coordinator. Keeps in-flight inspections and
// staged confirmation plans alive across page navigation while releasing staged tokens when a card
// is closed, a host disconnects or is switched away from, or the window closes.

import { executePluginInspect } from './marketplace-computers'
import { emptyGetQueue, enqueueGets, settleGet, type GetQueue } from './marketplace-get'

export interface PluginInstallWaiting<Plan extends { token: string }, Context> {
  /** Deduplication key for the target host and plugin source. */
  readKey: string
  /** Target host id (`null` for this computer). */
  hostId: string | null
  plan: Plan
  context: Context
  onClose?: () => void
}

export interface PluginInstallSnapshot<Plan extends { token: string }, Context> {
  queue: GetQueue<PluginInstallWaiting<Plan, Context>>
  /** How many cards of the current confirmation batch have been answered. */
  answered: number
  /** True when the head confirmation card should be shown now. */
  presenting: boolean
}

export type PluginWaitingNoticeReason = 'adopted' | 'updated'

export interface PluginInstallCoordinatorDeps<Plan extends { token: string }, Context> {
  /** True when the user is currently looking at a Marketplace view. */
  isInMarketplace: () => boolean
  /** Discards a staged plan token on its target host. */
  discard: (context: Context, token: string) => void
  /** Reports an inspection failure to the user regardless of active page. */
  onError: (error: unknown) => void
  /** Notifies the user that inspected plugin(s) are waiting for confirmation while away. */
  onWaitingAway: (
    entries: readonly PluginInstallWaiting<Plan, Context>[],
    reason: PluginWaitingNoticeReason,
  ) => void
  /** Dismisses any active away-from-Marketplace waiting toast. */
  dismissWaitingToast: () => void
}

export interface PluginInstallStartHooks<Plan extends { token: string }> {
  beginBusy: () => void
  endBusy: () => void
  inspect: () => Promise<Plan>
  onClose?: () => void
}

export interface PluginInstallCoordinator<Plan extends { token: string }, Context> {
  /** Marks the app-level consent host as mounted. */
  mount: () => void
  /** Tears down the app-level host (window close or host unmount) and releases all staged tokens. */
  unmount: () => void
  /** Whether the app-level host is currently mounted. */
  isMounted: () => boolean
  /** Current queue and presentation state (referentially stable until mutated). */
  getSnapshot: () => PluginInstallSnapshot<Plan, Context>
  /** Subscribes to snapshot changes. */
  subscribe: (listener: () => void) => () => void
  /** Inspects a source once per `(host, source)` and queues its confirmation plan. */
  start: (
    readKey: string,
    hostId: string | null,
    context: Context,
    hooks: PluginInstallStartHooks<Plan>,
  ) => Promise<boolean>
  /** Opens the waiting confirmation queue now (e.g. from the away toast's Review button). */
  present: () => void
  /** Reacts to navigation changes: opens queued confirmations once the user returns to Marketplace. */
  onViewChange: () => void
  /** Closes one waiting entry, discarding its staged token unless already settled or in flight. */
  close: (waiting: PluginInstallWaiting<Plan, Context>) => void
  /** Marks an entry's staged token as consumed or explicitly discarded by the consent dialog. */
  markSettled: (waiting: PluginInstallWaiting<Plan, Context>) => void
  /** Marks whether `plugins.install` is currently awaiting the host for this entry. */
  setInFlight: (waiting: PluginInstallWaiting<Plan, Context>, inFlight: boolean) => void
  /** Releases all non-in-flight staged tokens and invalidates in-flight reads for one host. */
  releaseHost: (hostId: string | null) => void
  /** Releases staged tokens and invalidates in-flight reads for every host outside `keepHostIds`. */
  releaseHostsExcept: (keepHostIds: ReadonlySet<string | null>) => void
}

interface ActivePlan<Context> {
  token: string
  hostId: string | null
  context: Context
  settled: boolean
  inFlight: boolean
}

function planKeyOf(hostId: string | null, token: string): string {
  return `${hostId ?? 'local'}:${token}`
}

export function createPluginInstallCoordinator<Plan extends { token: string }, Context>(
  deps: PluginInstallCoordinatorDeps<Plan, Context>,
): PluginInstallCoordinator<Plan, Context> {
  type Waiting = PluginInstallWaiting<Plan, Context>

  let mounted = false
  let queue: GetQueue<Waiting> = emptyGetQueue()
  let answered = 0
  let presenting = false
  let globalEpoch = 0
  const hostEpochs = new Map<string | null, number>()
  const reading = new Map<string, string | null>()
  const activePlans = new Map<string, ActivePlan<Context>>()
  const listeners = new Set<() => void>()
  let snapshot: PluginInstallSnapshot<Plan, Context> = { queue, answered, presenting }

  const epochOf = (hostId: string | null): number => hostEpochs.get(hostId) ?? 0

  const emit = (): void => {
    snapshot = { queue, answered, presenting }
    for (const listener of listeners) listener()
  }

  const discardActive = (active: ActivePlan<Context>): void => {
    if (active.settled || active.inFlight) return
    active.settled = true
    deps.discard(active.context, active.token)
  }

  const releaseMatching = (matches: (hostId: string | null) => boolean): void => {
    const removed: Waiting[] = []
    const kept: Waiting[] = []
    for (const entry of queue.entries) {
      if (!matches(entry.hostId)) {
        kept.push(entry)
        continue
      }
      const key = planKeyOf(entry.hostId, entry.plan.token)
      const active = activePlans.get(key)
      if (active?.inFlight) {
        kept.push(entry)
        continue
      }
      if (active) discardActive(active)
      activePlans.delete(key)
      removed.push(entry)
    }

    // Also clean any orphan activePlans not in queue.entries (defensive).
    for (const [key, active] of activePlans) {
      if (!matches(active.hostId) || active.inFlight) continue
      const stillQueued = kept.some((entry) => planKeyOf(entry.hostId, entry.plan.token) === key)
      if (!stillQueued) {
        discardActive(active)
        activePlans.delete(key)
      }
    }

    if (removed.length === 0) return

    queue = kept.length === 0 ? emptyGetQueue() : { entries: kept }
    if (queue.entries.length === 0) {
      answered = 0
      presenting = false
      deps.dismissWaitingToast()
    } else if (!presenting) {
      deps.onWaitingAway(queue.entries, 'updated')
    }
    emit()
    for (const entry of removed) entry.onClose?.()
  }

  const present = (): void => {
    if (queue.entries.length === 0) return
    deps.dismissWaitingToast()
    if (!presenting) {
      presenting = true
      emit()
    }
  }

  return {
    mount() {
      mounted = true
    },

    unmount() {
      mounted = false
      globalEpoch += 1
      deps.dismissWaitingToast()
      releaseMatching(() => true)
    },

    isMounted() {
      return mounted
    },

    getSnapshot() {
      return snapshot
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async start(readKey, hostId, context, hooks) {
      if (!mounted) return false
      if (queue.entries.some((entry) => entry.readKey === readKey)) {
        if (!presenting && deps.isInMarketplace()) present()
        return false
      }
      const startedGlobal = globalEpoch
      const startedHost = epochOf(hostId)
      return executePluginInspect(readKey, {
        isMounted: () => mounted,
        beginRead: (id) => {
          if (reading.has(id) || queue.entries.some((entry) => entry.readKey === id)) {
            return false
          }
          reading.set(id, hostId)
          hooks.beginBusy()
          return true
        },
        endRead: (id) => {
          reading.delete(id)
          hooks.endBusy()
        },
        inspect: hooks.inspect,
        adopt: (plan) => {
          if (!mounted || globalEpoch !== startedGlobal || epochOf(hostId) !== startedHost) {
            return false
          }
          if (queue.entries.some((entry) => entry.readKey === readKey)) {
            return false
          }
          const key = planKeyOf(hostId, plan.token)
          if (activePlans.has(key)) return false
          const waiting: Waiting = {
            readKey,
            hostId,
            plan,
            context,
            onClose: hooks.onClose,
          }
          activePlans.set(key, {
            token: plan.token,
            hostId,
            context,
            settled: false,
            inFlight: false,
          })
          queue = enqueueGets(queue, [waiting], (entry) =>
            planKeyOf(entry.hostId, entry.plan.token),
          )
          if (presenting) {
            // Append behind the confirmation card currently on screen.
          } else if (deps.isInMarketplace()) {
            presenting = true
            deps.dismissWaitingToast()
          } else {
            deps.onWaitingAway(queue.entries, 'adopted')
          }
          emit()
          return true
        },
        discard: (token) => deps.discard(context, token),
        onError: (error) => {
          if (mounted) deps.onError(error)
        },
      })
    },

    present,

    onViewChange() {
      if (queue.entries.length > 0 && !presenting && deps.isInMarketplace()) {
        present()
      }
    },

    close(waiting) {
      const key = planKeyOf(waiting.hostId, waiting.plan.token)
      const active = activePlans.get(key)
      if (active) discardActive(active)
      activePlans.delete(key)
      const next = settleGet(queue, waiting)
      if (next === queue) return
      queue = next
      if (queue.entries.length === 0) {
        answered = 0
        presenting = false
        deps.dismissWaitingToast()
      } else {
        answered += 1
        if (!presenting) deps.onWaitingAway(queue.entries, 'updated')
      }
      emit()
      waiting.onClose?.()
    },

    markSettled(waiting) {
      const active = activePlans.get(planKeyOf(waiting.hostId, waiting.plan.token))
      if (active) active.settled = true
    },

    setInFlight(waiting, inFlight) {
      const active = activePlans.get(planKeyOf(waiting.hostId, waiting.plan.token))
      if (active) active.inFlight = inFlight
    },

    releaseHost(hostId) {
      hostEpochs.set(hostId, epochOf(hostId) + 1)
      releaseMatching((candidate) => candidate === hostId)
    },

    releaseHostsExcept(keepHostIds) {
      const tracked = new Set<string | null>()
      for (const hostId of reading.values()) tracked.add(hostId)
      for (const entry of queue.entries) tracked.add(entry.hostId)
      for (const active of activePlans.values()) tracked.add(active.hostId)
      for (const hostId of tracked) {
        if (!keepHostIds.has(hostId)) {
          hostEpochs.set(hostId, epochOf(hostId) + 1)
        }
      }
      releaseMatching((candidate) => !keepHostIds.has(candidate))
    },
  }
}
