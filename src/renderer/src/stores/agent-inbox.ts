// Multi-host Zustand store for non-blocking Agent inbox messages (`agentInbox.*`).
// Fetches open + done messages from the local host and every connected remote host,
// applies live `agentInbox.changed` events, and performs optimistic updates for actions.

import { create } from 'zustand'
import {
  AGENT_INBOX_DEFAULT_LATER_MS,
  AGENT_INBOX_LIMITS,
  defaultAgentInboxAnswerLabel,
  type AgentInboxAnswer,
  type AgentInboxArchiveReportsParams,
  type AgentInboxItem,
} from '@shared/agent-inbox'
import {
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

const UNSUPPORTED_RPC_RE = /\bunknown method\b|\bnot implemented\b|\bmethod not found\b/i

function isUnsupportedRemoteInboxRpc(error: unknown, message: string): boolean {
  const code = errorCode(error)
  return code === 'unknown_method' || code === 'not_implemented' || UNSUPPORTED_RPC_RE.test(message)
}

interface HostLoad {
  pages: AgentInboxPageLoad
  done: Promise<OverviewLoadResult>
}

/** The load each host is in, which a later one of the host takes over from. */
const loads = new Map<string | null, HostLoad>()

interface AgentInboxStore extends AgentInboxStoreState {
  /** Local host completed initial load (even if empty or unsupported). */
  loaded: boolean
  error: string | null
  /** Last load error per remote host id (cleared on success or host close). */
  remoteErrors: Record<string, string>
  load(hostId?: string | null): Promise<OverviewLoadResult>
  receive(event: AgentInboxChangedPayload, hostId: string | null): void
  hostClosed(hostId: string): void
  answer(id: string, answer: AgentInboxAnswer, label?: string): Promise<AgentInboxItem>
  markRead(id: string, unread?: boolean): Promise<void>
  markAllRead(): Promise<void>
  later(id: string, until?: number): Promise<AgentInboxItem>
  reopen(id: string): Promise<AgentInboxItem>
  archive(id: string): Promise<AgentInboxItem>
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

  load(hostId = null) {
    const pages = new AgentInboxPageLoad(hostId)
    const load: HostLoad = { pages, done: Promise.resolve({ ok: true }) }
    loads.set(hostId, load)
    const taken = () => loads.get(hostId) !== load
    // A later load of the host goes on instead; after the host closed there is none.
    const other = () => loads.get(hostId)?.done ?? { ok: true as const }

    const read = async (): Promise<OverviewLoadResult> => {
      try {
        let cursor: string | undefined
        do {
          const result = await hostAt(hostId, 'agentInbox.list', {
            status: 'all',
            page: AGENT_INBOX_LIMITS.pageItems,
            ...(cursor !== undefined ? { cursor } : {}),
          })
          if (taken()) return other()
          cursor = result.nextCursor
          for (const item of result.items) learnAgentInboxHost(item.id, hostId)
          // The first page shows at once, and the rest fills in below it.
          set((state) => {
            const next = pages.page(state, result.items, cursor === undefined)
            if (hostId === null) return { ...next, loaded: true, error: null }
            if (!(hostId in state.remoteErrors)) return next
            const remoteErrors = { ...state.remoteErrors }
            delete remoteErrors[hostId]
            return { ...next, remoteErrors }
          })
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
      if (!(hostId in state.remoteErrors)) return next
      const remoteErrors = { ...state.remoteErrors }
      delete remoteErrors[hostId]
      return { ...next, remoteErrors }
    })
  },

  async answer(id, answer, label) {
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
          answer,
          at,
          label: label?.trim() || defaultAgentInboxAnswerLabel(prev, answer),
          ...(prev.artifacts && prev.artifacts.length > 0 ? { artifacts: prev.artifacts } : {}),
        },
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.answer', {
        id,
        answer,
        ...(label ? { label } : {}),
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
          label: 'Archived',
          outcome: 'Archived',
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

/** A connection to another host opened: read its non-blocking inbox messages. */
export function agentInboxHostOpened(hostId: string): void {
  void useAgentInboxStore.getState().load(hostId)
}

/** The connection to another host ended: drop its cached inbox messages. */
export function agentInboxHostClosed(hostId: string): void {
  useAgentInboxStore.getState().hostClosed(hostId)
}
