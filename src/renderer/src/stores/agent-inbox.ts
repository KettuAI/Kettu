// Multi-host Zustand store for non-blocking Agent inbox messages (`agentInbox.*`).
// Fetches open + done messages from the local host and every connected remote host,
// applies live `agentInbox.changed` events, and performs optimistic updates for actions.

import { create } from 'zustand'
import {
  AGENT_INBOX_ARCHIVED_LABEL,
  AGENT_INBOX_DEFAULT_LATER_MS,
  AGENT_INBOX_LIMITS,
  defaultAgentInboxAnswerLabel,
  resolveSubItemAnswerLabel,
  sameAgentInboxSender,
  type AgentInboxAnswer,
  type AgentInboxArchiveReportsParams,
  type AgentInboxItem,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import { cutText } from '@shared/whole-text'
import {
  agentInboxHostKey,
  AgentInboxPageLoad,
  applyAgentInboxArchiveReports,
  applyAgentInboxEvent,
  applyAgentInboxMarkAllRead,
  createEmptyAgentInboxState,
  removeAgentInboxHost,
  rollbackAgentInboxArchiveReports,
  type AgentInboxArchiveHostFailure,
  type AgentInboxArchiveReportsResult,
  type AgentInboxChangedPayload,
  type AgentInboxStoreState,
  type OverviewLoadResult,
} from '@shared/home-inbox'
import { errorCode, errorMessage, hostAt, learnAgentInboxHost } from '@renderer/lib/host'
import { whenIdle } from '@renderer/lib/when-idle'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'

const UNSUPPORTED_RPC_RE = /\bunknown method\b|\bnot implemented\b|\bmethod not found\b/i

function isUnsupportedRemoteInboxRpc(error: unknown, message: string): boolean {
  const code = errorCode(error)
  return code === 'unknown_method' || code === 'not_implemented' || UNSUPPORTED_RPC_RE.test(message)
}

interface HostLoad {
  pages: AgentInboxPageLoad
  done: Promise<OverviewLoadResult>
  /** A launch asked: the finished messages come once the window is idle. */
  paced: boolean
}

/** The load each host is in, which a later one of the host takes over from. */
const loads = new Map<string | null, HostLoad>()
const hostClockBounds = new Map<string | null, number>()
const flushingInboxHosts = new Set<string | null>()
const clockBoundFromNow = (hostNow?: number): number =>
  hostNow === undefined ? -Infinity : hostNow - Date.now()

export const inboxSync = (hostId: string | null): number => hostClockBounds.get(hostId) ?? -Infinity

export const isFlushingInboxLoad = (hostId: string | null): boolean =>
  flushingInboxHosts.has(hostId)

/** Goes on with the finished messages of a launch, which wait for the window to be idle. */
let readOn: (() => void) | null = null
/** Someone looks at the inbox, so nothing of it waits any more. */
let lookedAt = false

interface AgentInboxStore extends AgentInboxStoreState {
  /** Local host completed initial load (even if empty or unsupported). */
  loaded: boolean
  error: string | null
  /** Last load error per remote host id (cleared on success or host close). */
  remoteErrors: Record<string, string>
  /** Hosts that returned `muted` in `agentInbox.list` (support finished reports, mute, remove). */
  supportsV2ByHost: Record<string, boolean>
  /**
   * Reads the messages of the host named, null being this computer; resolves with the last page.
   * With `openRead`, which hears once the open ones are in, the finished ones after them wait for an
   * idle window.
   */
  load(hostId?: string | null, openRead?: () => void): Promise<OverviewLoadResult>
  receive(event: AgentInboxChangedPayload, hostId: string | null): void
  hostClosed(hostId: string): void
  answer(id: string, answer: AgentInboxAnswer, label?: string): Promise<AgentInboxItem>
  markRead(id: string, unread?: boolean): Promise<void>
  markAllRead(): Promise<void>
  later(id: string, until?: number): Promise<AgentInboxItem>
  reopen(id: string): Promise<AgentInboxItem>
  archive(id: string): Promise<AgentInboxItem>
  muteSender(hostId: string | null, sender: AgentInboxSender, muted: boolean): Promise<void>
  removeSender(
    hostId: string | null,
    sender: AgentInboxSender,
    fallbackItemIds?: readonly string[],
  ): Promise<{ undoUntil: number; removedIds: string[]; usedFallback: boolean }>
  restoreSender(hostId: string | null, sender: AgentInboxSender): Promise<void>
  archiveReports(
    options?: AgentInboxArchiveReportsParams & {
      hostId?: string | null
      hostIds?: ReadonlyArray<string | null>
    },
  ): Promise<AgentInboxArchiveReportsResult>
}

export const useAgentInboxStore = create<AgentInboxStore>()((set, get) => ({
  ...createEmptyAgentInboxState(),
  loaded: false,
  error: null,
  remoteErrors: {},
  supportsV2ByHost: {},

  load(hostId = null, openRead) {
    const pages = new AgentInboxPageLoad(hostId)
    const paced = openRead !== undefined
    const load: HostLoad = { pages, done: Promise.resolve({ ok: true }), paced }
    loads.set(hostId, load)
    const taken = () => loads.get(hostId) !== load
    // A later load of the host goes on instead; after the host closed there is none.
    const other = () => loads.get(hostId)?.done ?? { ok: true as const }

    const read = async (): Promise<OverviewLoadResult> => {
      try {
        let cursor: string | undefined
        const hKey = agentInboxHostKey(hostId)
        do {
          const result = await hostAt(hostId, 'agentInbox.list', {
            status: 'all',
            page: AGENT_INBOX_LIMITS.pageItems,
            finished: true,
            ...(cursor !== undefined ? { cursor } : {}),
          })
          if (taken()) return other()
          const previousBound = cursor !== undefined ? inboxSync(hostId) : -Infinity
          hostClockBounds.set(hostId, Math.max(previousBound, clockBoundFromNow(result.now)))
          cursor = result.nextCursor
          for (const item of result.items) learnAgentInboxHost(item.id, hostId)
          // The first page shows at once, and the rest fills in below it.
          flushingInboxHosts.add(hostId)
          try {
            set((state) => {
              const next = pages.page(state, result.items, cursor === undefined)
              const supportsV2 = result.muted !== undefined
              const supportsV2ByHost =
                supportsV2 || !(hKey in state.supportsV2ByHost)
                  ? { ...state.supportsV2ByHost, [hKey]: supportsV2 }
                  : state.supportsV2ByHost
              const mutedByHost =
                result.muted !== undefined
                  ? { ...(next.mutedByHost ?? {}), [hKey]: result.muted }
                  : next.mutedByHost
              if (hostId === null) {
                return { ...next, mutedByHost, supportsV2ByHost, loaded: true, error: null }
              }
              if (!(hostId in state.remoteErrors)) {
                return { ...next, mutedByHost, supportsV2ByHost }
              }
              const remoteErrors = { ...state.remoteErrors }
              delete remoteErrors[hostId]
              return { ...next, mutedByHost, supportsV2ByHost, remoteErrors }
            })
          } finally {
            flushingInboxHosts.delete(hostId)
          }
          // Every page holds the open ones first, so none is left after a finished one.
          if (cursor !== undefined && openRead && result.items.at(-1)?.status === 'done') {
            openRead()
            await idleOrLookedAt()
            if (taken()) return other()
          }
        } while (cursor !== undefined)
      } catch (caught) {
        if (taken()) return other()
        loads.delete(hostId)
        const message = errorMessage(caught)
        // Older remote hosts may not expose `agentInbox.list`; ignore unknown-method errors
        // while propagating real transport or runtime failures.
        if (hostId !== null && isUnsupportedRemoteInboxRpc(caught, message)) {
          set((state) => {
            if (!(hostId in state.remoteErrors)) return state
            const remoteErrors = { ...state.remoteErrors }
            delete remoteErrors[hostId]
            return { ...state, remoteErrors }
          })
          return { ok: true }
        }
        if (hostId === null) {
          set((state) => ({
            ...state,
            loaded: true,
            error: message,
          }))
        } else {
          set((state) => ({
            ...state,
            remoteErrors: { ...state.remoteErrors, [hostId]: message },
          }))
        }
        return { ok: false, error: message }
      }
      loads.delete(hostId)
      return pages.stale ? get().load(hostId) : { ok: true }
    }
    load.done = read()
    return load.done
  },

  receive(event, hostId) {
    loads.get(hostId)?.pages.event(event)
    if (event.item) {
      learnAgentInboxHost(event.item.id, hostId)
    }
    set((state) => applyAgentInboxEvent(state, hostId, event))
  },

  hostClosed(hostId) {
    loads.delete(hostId)
    set((state) => {
      const next = removeAgentInboxHost(state, hostId)
      const hKey = agentInboxHostKey(hostId)
      const supportsV2ByHost = { ...state.supportsV2ByHost }
      delete supportsV2ByHost[hKey]
      if (!(hostId in state.remoteErrors)) return { ...next, supportsV2ByHost }
      const remoteErrors = { ...state.remoteErrors }
      delete remoteErrors[hostId]
      return { ...next, supportsV2ByHost, remoteErrors }
    })
  },

  async answer(id, answer, label) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    const trimmedLabel = label?.trim()
    const wireLabel = trimmedLabel
      ? trimmedLabel.length > AGENT_INBOX_LIMITS.maxLabelChars
        ? `${cutText(trimmedLabel, AGENT_INBOX_LIMITS.maxLabelChars - 1)}…`
        : trimmedLabel
      : undefined
    const isSubstantive = typeof answer === 'object'
    const sessionIsArchived = Boolean(
      prev &&
      (sessionArchived(useSessionsStore.getState().byId, prev.sessionId) ||
        prev.sessionArchived === true),
    )
    if (prev) {
      const at = Date.now()
      let optimistic: AgentInboxItem
      if (typeof answer === 'object' && answer.items && answer.items.length > 0 && prev.items) {
        const answersById = new Map(answer.items.map((entry) => [entry.itemId, entry]))
        const nextItems = prev.items.map((sub) => {
          const entry = answersById.get(sub.id)
          if (!entry) return sub
          const text = entry.text?.trim()
          return {
            ...sub,
            answered: {
              ...(entry.choiceId !== undefined ? { choiceId: entry.choiceId } : {}),
              ...(text ? { text } : {}),
              label: resolveSubItemAnswerLabel(sub, entry),
              at,
            },
          }
        })
        const allAnswered = nextItems.every((sub) => sub.answered !== undefined)
        optimistic = allAnswered
          ? {
              ...prev,
              items: nextItems,
              status: 'done',
              unread: false,
              laterAt: undefined,
              ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
              updatedAt: at,
              done: {
                answer,
                at,
                label: wireLabel ?? defaultAgentInboxAnswerLabel(prev, answer),
                ...(prev.artifacts && prev.artifacts.length > 0
                  ? { artifacts: prev.artifacts }
                  : {}),
              },
            }
          : {
              ...prev,
              items: nextItems,
              unread: false,
              laterAt: undefined,
              ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
              updatedAt: at,
            }
      } else {
        optimistic = {
          ...prev,
          status: 'done',
          unread: false,
          laterAt: undefined,
          ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
          updatedAt: at,
          done: {
            answer,
            at,
            label: wireLabel ?? defaultAgentInboxAnswerLabel(prev, answer),
            ...(prev.artifacts && prev.artifacts.length > 0 ? { artifacts: prev.artifacts } : {}),
          },
        }
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    const callAnswer = () =>
      hostAt(hostId, 'agentInbox.answer', {
        id,
        answer,
        ...(wireLabel ? { label: wireLabel } : {}),
      })
    try {
      let item: AgentInboxItem
      try {
        ;({ item } = await callAnswer())
      } catch (firstErr) {
        const code = errorCode(firstErr)
        const msg = errorMessage(firstErr)
        const sessionMissing =
          prev !== undefined && !useSessionsStore.getState().byId[prev.sessionId]
        const legacyArchivedRefusal =
          isSubstantive &&
          (sessionIsArchived || sessionMissing) &&
          prev !== undefined &&
          code === 'unavailable' &&
          /no longer available/i.test(msg)
        if (!legacyArchivedRefusal) throw firstErr
        // Older host without auto-unarchive in `agentInbox.answer`: restore first, then retry.
        // If unarchive fails (e.g. session was genuinely deleted), surface the original error.
        try {
          await hostAt(hostId, 'sessions.unarchive', { sessionId: prev.sessionId })
        } catch {
          throw firstErr
        }
        ;({ item } = await callAnswer())
      }
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev) {
        set((state) => applyAgentInboxEvent(state, hostId, { item: prev }))
      }
      throw caught
    }
  },

  async markRead(id, unread = false) {
    const prev = get().byId[id]
    if (!prev || prev.unread === unread) return
    const hostId = get().hosts[id] ?? null
    set((state) => applyAgentInboxEvent(state, hostId, { item: { ...prev, unread } }))
    try {
      const { item } = await hostAt(hostId, 'agentInbox.markRead', { id, unread })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
    } catch {
      set((state) => applyAgentInboxEvent(state, hostId, { item: prev }))
    }
  },

  async markAllRead() {
    const snapshot = get()
    const { state: optimistic, affectedHosts } = applyAgentInboxMarkAllRead(snapshot)
    if (affectedHosts.length === 0) return
    set(optimistic)
    const results = await Promise.allSettled(
      affectedHosts.map((hostId) => hostAt(hostId, 'agentInbox.markAllRead', {})),
    )
    const anyFailed = results.some((r) => r.status === 'rejected')
    if (anyFailed) {
      await Promise.allSettled(affectedHosts.map((hostId) => get().load(hostId)))
    }
  },

  async later(id, until) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    const targetUntil = until ?? Date.now() + AGENT_INBOX_DEFAULT_LATER_MS
    if (prev) {
      set((state) =>
        applyAgentInboxEvent(state, hostId, {
          item: {
            ...prev,
            unread: false,
            laterAt: targetUntil,
            updatedAt: Date.now(),
          },
        }),
      )
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.later', {
        id,
        ...(until !== undefined ? { until } : {}),
      })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev) {
        set((state) => applyAgentInboxEvent(state, hostId, { item: prev }))
      }
      throw caught
    }
  },

  async reopen(id) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    const optimistic: AgentInboxItem | null = prev
      ? {
          ...prev,
          status: 'open',
          done: undefined,
          laterAt: undefined,
          updatedAt: Date.now(),
        }
      : null
    if (optimistic) {
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.reopen', { id })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev && optimistic) {
        set((state) =>
          state.byId[id] === optimistic
            ? applyAgentInboxEvent(state, hostId, { item: prev })
            : state,
        )
      }
      throw caught
    }
  },

  async muteSender(hostId, sender, muted) {
    const hKey = agentInboxHostKey(hostId)
    const prevList = get().mutedByHost?.[hKey] ?? []
    const matches = (entry: AgentInboxSender) => sameAgentInboxSender(entry, sender)
    const optimistic = muted
      ? prevList.some(matches)
        ? prevList
        : [...prevList, sender]
      : prevList.filter((entry) => !matches(entry))
    set((state) => ({
      ...state,
      mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: optimistic },
    }))
    try {
      const result = await hostAt(hostId, 'agentInbox.mute', {
        sender,
        muted,
      })
      set((state) => ({
        ...state,
        supportsV2ByHost: { ...state.supportsV2ByHost, [hKey]: true },
        mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: result.muted },
      }))
    } catch (caught) {
      set((state) => ({
        ...state,
        mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: prevList },
      }))
      throw caught
    }
  },

  async removeSender(hostId, sender, fallbackItemIds = []) {
    const hKey = agentInboxHostKey(hostId)
    const supportsV2 = get().supportsV2ByHost[hKey] === true
    if (supportsV2) {
      const snapshot = get()
      const removedItems: AgentInboxItem[] = []
      const byId = { ...snapshot.byId }
      const hosts = { ...snapshot.hosts }
      for (const id of fallbackItemIds) {
        const existing = byId[id]
        if (existing) {
          removedItems.push(existing)
          delete byId[id]
          delete hosts[id]
        }
      }
      set({ byId, hosts })
      try {
        const result = await hostAt(hostId, 'agentInbox.removeSender', { sender })
        if (result.removedIds.length > 0) {
          set((state) => {
            const nextById = { ...state.byId }
            const nextHosts = { ...state.hosts }
            for (const id of result.removedIds) {
              delete nextById[id]
              delete nextHosts[id]
            }
            return { byId: nextById, hosts: nextHosts }
          })
        }
        return {
          undoUntil: result.undoUntil,
          removedIds: result.removedIds,
          usedFallback: false,
        }
      } catch (caught) {
        if (removedItems.length > 0) {
          set((state) => {
            const nextById = { ...state.byId }
            const nextHosts = { ...state.hosts }
            for (const item of removedItems) {
              nextById[item.id] = item
              nextHosts[item.id] = hostId
            }
            return { byId: nextById, hosts: nextHosts }
          })
        }
        const message = errorMessage(caught)
        if (!isUnsupportedRemoteInboxRpc(caught, message)) throw caught
      }
    }
    // Older host without `agentInbox.removeSender`: archive its open messages locally.
    const removedIds: string[] = []
    for (const id of fallbackItemIds) {
      const item = get().byId[id]
      if (!item || item.status !== 'open') continue
      await get().archive(id)
      removedIds.push(id)
    }
    return { undoUntil: Date.now() + 6_000, removedIds, usedFallback: true }
  },

  async restoreSender(hostId, sender) {
    const result = await hostAt(hostId, 'agentInbox.restoreSender', { sender })
    for (const item of result.items) learnAgentInboxHost(item.id, hostId)
    set((state) => {
      let next: AgentInboxStoreState = state
      for (const item of result.items) {
        next = applyAgentInboxEvent(next, hostId, { item })
      }
      return next
    })
  },

  async archive(id) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    if (prev) {
      const at = Date.now()
      const optimistic: AgentInboxItem = {
        ...prev,
        status: 'done',
        unread: false,
        laterAt: undefined,
        updatedAt: at,
        done: {
          answer: 'archive',
          at,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
          ...(prev.artifacts && prev.artifacts.length > 0 ? { artifacts: prev.artifacts } : {}),
        },
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.archive', { id })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev) {
        set((state) => applyAgentInboxEvent(state, hostId, { item: prev }))
      }
      throw caught
    }
  },

  async archiveReports(options = {}) {
    const snapshot = get()
    const {
      state: optimistic,
      affectedHosts,
      changes,
    } = applyAgentInboxArchiveReports(snapshot, {
      autoGeneratedOnly: options.autoGeneratedOnly,
      ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
      ...(options.hostIds !== undefined ? { hostIds: options.hostIds } : {}),
    })
    if (affectedHosts.length === 0) {
      return { status: 'ok', archived: 0, succeededHosts: [], failedHosts: [] }
    }
    set(optimistic)
    const params: AgentInboxArchiveReportsParams =
      options.autoGeneratedOnly !== undefined
        ? { autoGeneratedOnly: options.autoGeneratedOnly }
        : {}
    const results = await Promise.allSettled(
      affectedHosts.map(async (hostId) => hostAt(hostId, 'agentInbox.archiveReports', params)),
    )
    let archived = 0
    const succeededHosts: Array<string | null> = []
    const failedEntries: Array<{ hostId: string | null; error: string }> = []
    results.forEach((result, index) => {
      const hostId = affectedHosts[index]!
      if (result.status === 'fulfilled') {
        archived += result.value.count
        succeededHosts.push(hostId)
      } else {
        failedEntries.push({ hostId, error: errorMessage(result.reason).trim() })
      }
    })
    if (failedEntries.length === 0) {
      return { status: 'ok', archived, succeededHosts, failedHosts: [] }
    }

    const reloadResults = await Promise.allSettled(
      failedEntries.map(async (entry) => get().load(entry.hostId)),
    )
    const failedHostSet = new Set<string | null>(failedEntries.map((entry) => entry.hostId))
    let rolledBackByHost = new Map<string | null, number>()
    set((state) => {
      const rolled = rollbackAgentInboxArchiveReports(state, changes, failedHostSet)
      rolledBackByHost = rolled.rolledBackByHost
      return rolled.state
    })

    const failedHosts: AgentInboxArchiveHostFailure[] = failedEntries.map((entry, index) => {
      const reloadOutcome = reloadResults[index]!
      const reloadFailed = reloadOutcome.status === 'rejected' || !reloadOutcome.value.ok
      return {
        hostId: entry.hostId,
        error: entry.error,
        reloadFailed,
        rolledBackCount: rolledBackByHost.get(entry.hostId) ?? 0,
      }
    })

    return {
      status: succeededHosts.length > 0 ? 'partial' : 'failed',
      archived,
      succeededHosts,
      failedHosts,
    }
  },
}))

function idleOrLookedAt(): Promise<void> {
  if (lookedAt) return Promise.resolve()
  return new Promise((resolve) => {
    readOn = resolve
    whenIdle(resolve)
  })
}

/** Reads this computer's messages at launch: `open` ends with the open ones, `whole` with all. */
export function loadInboxAtLaunch(): { open: Promise<unknown>; whole: Promise<unknown> } {
  let openRead = (): void => {}
  const read = new Promise<void>((resolve) => (openRead = resolve))
  const whole = useAgentInboxStore.getState().load(null, openRead)
  return { open: Promise.race([read, whole]), whole }
}

/** The user went to the inbox: what a launch left for later is read now. */
export function readWholeInbox(): void {
  lookedAt = true
  readOn?.()
}

/**
 * Whether an event's message was in the inbox before: it is listed, or it is older than others and
 * on a page a launch has yet to read.
 */
export function knownInboxItem(item: AgentInboxItem, hostId: string | null): boolean {
  const { byId, hosts } = useAgentInboxStore.getState()
  if (byId[item.id]) return true
  if (!loads.get(hostId)?.paced) return false
  return Object.values(byId).some(
    (listed) => hosts[listed.id] === hostId && listed.createdAt > item.createdAt,
  )
}

/** A connection to another host opened: read its non-blocking inbox messages. */
export function agentInboxHostOpened(hostId: string): void {
  void useAgentInboxStore.getState().load(hostId)
}

/** The connection to another host ended: drop its cached inbox messages. */
export function agentInboxHostClosed(hostId: string): void {
  useAgentInboxStore.getState().hostClosed(hostId)
}
