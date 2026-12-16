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
} from '@shared/home-inbox'
import { errorMessage, hostAt, learnAgentInboxHost } from '@renderer/lib/host'

interface AgentInboxStore extends AgentInboxStoreState {
  /** Local host completed initial load (even if empty or unsupported). */
  loaded: boolean
  error: string | null
  load(hostId?: string | null): Promise<void>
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

  async load(hostId = null) {
    try {
      const result = await hostAt(hostId, 'agentInbox.list', { status: 'all' })
      for (const item of result.items) {
        learnAgentInboxHost(item.id, hostId)
      }
      set((state) => {
        const next = applyAgentInboxList(state, hostId, result.items)
        return hostId === null ? { ...next, loaded: true, error: null } : next
      })
    } catch (caught) {
      // Older remote hosts may not expose `agentInbox.list`; fail quietly for remotes.
      if (hostId === null) {
        set((state) => ({
          ...state,
          loaded: true,
          error: errorMessage(caught),
        }))
      }
    }
  },

  receive(event, hostId) {
    if (event.item) {
      learnAgentInboxHost(event.item.id, hostId)
    }
    set((state) => applyAgentInboxEvent(state, hostId, event))
  },

  hostClosed(hostId) {
    set((state) => removeAgentInboxHost(state, hostId))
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
    if (prev) {
      const optimistic: AgentInboxItem = {
        ...prev,
        status: 'open',
        done: undefined,
        laterAt: undefined,
        updatedAt: Date.now(),
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.reopen', { id })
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
