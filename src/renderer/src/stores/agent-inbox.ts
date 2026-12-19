// Multi-host Zustand store for non-blocking Agent inbox messages (`agentInbox.*`).
// Fetches open + done messages from the local host and every connected remote host,
// applies live `agentInbox.changed` events, and performs optimistic updates for actions.

import { create } from 'zustand'
import {
  AGENT_INBOX_DEFAULT_LATER_MS,
  defaultAgentInboxAnswerLabel,
  type AgentInboxAnswer,
  type AgentInboxArchiveReportsParams,
  type AgentInboxItem,
} from '@shared/agent-inbox'
import {
  applyAgentInboxArchiveReports,
  applyAgentInboxEvent,
  applyAgentInboxList,
  applyAgentInboxMarkAllRead,
  createEmptyAgentInboxState,
  removeAgentInboxHost,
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
    options?: AgentInboxArchiveReportsParams & { hostId?: string | null },
  ): Promise<number>
}

export const useAgentInboxStore = create<AgentInboxStore>()((set, get) => ({
  ...createEmptyAgentInboxState(),
  loaded: false,
  error: null,
  remoteErrors: {},

  async load(hostId = null) {
    try {
      const result = await hostAt(hostId, 'agentInbox.list', { status: 'all' })
      for (const item of result.items) {
        learnAgentInboxHost(item.id, hostId)
      }
      set((state) => {
        const next = applyAgentInboxList(state, hostId, result.items)
        if (hostId === null) {
          return { ...next, loaded: true, error: null }
        }
        if (!(hostId in state.remoteErrors)) return next
        const remoteErrors = { ...state.remoteErrors }
        delete remoteErrors[hostId]
        return { ...next, remoteErrors }
      })
      return { ok: true }
    } catch (caught) {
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
  },

  receive(event, hostId) {
    if (event.item) {
      learnAgentInboxHost(event.item.id, hostId)
    }
    set((state) => applyAgentInboxEvent(state, hostId, event))
  },

  hostClosed(hostId) {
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
    const { state: optimistic, affectedHosts } = applyAgentInboxArchiveReports(snapshot, {
      autoGeneratedOnly: options.autoGeneratedOnly,
      ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
    })
    if (affectedHosts.length === 0) return 0
    set(optimistic)
    const params: AgentInboxArchiveReportsParams =
      options.autoGeneratedOnly !== undefined
        ? { autoGeneratedOnly: options.autoGeneratedOnly }
        : {}
    const results = await Promise.allSettled(
      affectedHosts.map((hostId) => hostAt(hostId, 'agentInbox.archiveReports', params)),
    )
    let archived = 0
    const failedHosts: Array<string | null> = []
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        archived += result.value.count
      } else {
        failedHosts.push(affectedHosts[index]!)
      }
    })
    if (failedHosts.length > 0) {
      await Promise.allSettled(failedHosts.map((hostId) => get().load(hostId)))
    }
    return archived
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
