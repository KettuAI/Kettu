// Ephemeral UI state for the Inbox view, Request Bar popover, new-message toast,
// and enlarged Decision comparison modal rendered over the session.

import { create } from 'zustand'
import type { AgentId } from '@shared/thread'
import { openOverview, openSession, useViewStore } from '@renderer/stores/view'
import { useSessionsStore } from '@renderer/stores/sessions'

export interface InboxToastPayload {
  itemId: string
  senderKey: string
  hostId: string | null
  senderName: string
  title: string
  agentId?: AgentId
  botId?: string
}

export interface EnlargedDecisionTarget {
  sessionId: string
  entryId: string
}

interface InboxUiStore {
  /** Currently selected sender key in the Inbox list. */
  selectedSenderKey: string | null
  /** In a narrow window (< 760px), whether the user drilled into a sender's message. */
  narrowOpened: boolean
  /** Optimistic replies sent from Inbox keyed by senderKey, paired with the latest item id. */
  sentReplies: Record<string, { itemId: string; texts: string[] }>
  /** Whether the floating Request Bar card popover is open. */
  requestCardOpen: boolean
  /** Currently shown request key inside the Request Bar card popover. */
  activeRequestKey: string | null
  /** Enlarged decision comparison overlay mounted over the session. */
  enlargedDecision: EnlargedDecisionTarget | null
  /** In-app new message toast shown under the title bar when the user is elsewhere. */
  inboxToast: InboxToastPayload | null

  selectSender(senderKey: string | null, options?: { narrowOpen?: boolean }): void
  closeNarrowMessage(): void
  recordReply(senderKey: string, itemId: string, text: string): void
  clearReplies(senderKey: string): void
  openRequestCard(requestKey?: string | null): void
  setActiveRequestKey(requestKey: string | null): void
  closeRequestCard(): void
  toggleRequestCard(firstKey?: string | null): void
  openDecisionCompare(sessionId: string, entryId: string): void
  closeDecisionCompare(): void
  showInboxToast(toast: InboxToastPayload): void
  dismissInboxToast(itemId?: string): void
}

export const useInboxUiStore = create<InboxUiStore>()((set) => ({
  selectedSenderKey: null,
  narrowOpened: false,
  sentReplies: {},
  requestCardOpen: false,
  activeRequestKey: null,
  enlargedDecision: null,
  inboxToast: null,

  selectSender: (senderKey, options) =>
    set((s) => ({
      selectedSenderKey: senderKey,
      narrowOpened: options?.narrowOpen ?? (senderKey !== null ? s.narrowOpened : false),
      inboxToast: senderKey && s.inboxToast?.senderKey === senderKey ? null : s.inboxToast,
    })),

  closeNarrowMessage: () => set({ narrowOpened: false }),

  recordReply: (senderKey, itemId, text) =>
    set((s) => {
      const prev = s.sentReplies[senderKey]
      const texts = prev && prev.itemId === itemId ? [...prev.texts, text] : [text]
      return {
        sentReplies: { ...s.sentReplies, [senderKey]: { itemId, texts } },
      }
    }),

  clearReplies: (senderKey) =>
    set((s) => {
      if (!(senderKey in s.sentReplies)) return s
      const next = { ...s.sentReplies }
      delete next[senderKey]
      return { sentReplies: next }
    }),

  openRequestCard: (requestKey) =>
    set((s) => ({
      requestCardOpen: true,
      activeRequestKey: requestKey !== undefined ? requestKey : s.activeRequestKey,
    })),

  setActiveRequestKey: (activeRequestKey) => set({ activeRequestKey }),

  closeRequestCard: () => set({ requestCardOpen: false }),

  toggleRequestCard: (firstKey) =>
    set((s) =>
      s.requestCardOpen
        ? { requestCardOpen: false }
        : {
            requestCardOpen: true,
            activeRequestKey: s.activeRequestKey ?? firstKey ?? null,
          },
    ),

  openDecisionCompare: (sessionId, entryId) =>
    set({
      enlargedDecision: { sessionId, entryId },
      requestCardOpen: false,
    }),

  closeDecisionCompare: () => set({ enlargedDecision: null }),

  showInboxToast: (inboxToast) => set({ inboxToast }),

  dismissInboxToast: (itemId) =>
    set((s) =>
      itemId === undefined || s.inboxToast?.itemId === itemId ? { inboxToast: null } : s,
    ),
}))

/** Opens Inbox focused on a specific sender (e.g. from the new-message toast). */
export function openInboxSender(senderKey: string): void {
  useInboxUiStore.getState().selectSender(senderKey, { narrowOpen: true })
  useInboxUiStore.getState().dismissInboxToast()
  openOverview()
}

/**
 * Opens a blocking request directly:
 * - When `enlarge` is true (Decision compare), opens the session and overlays the enlarged compare card.
 * - Otherwise opens the Request Bar card popover at that request (or falls back to the session).
 */
export function openInboxRequest(sessionId: string, entryId: string, enlarge = false): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (enlarge) {
    if (summary) {
      const view = useViewStore.getState()
      if (view.main.kind !== 'session' || view.main.sessionId !== sessionId) {
        openSession(sessionId, summary.projectPath)
      }
    }
    useInboxUiStore.getState().openDecisionCompare(sessionId, entryId)
    return
  }
  useInboxUiStore.getState().openRequestCard(`${sessionId}:${entryId}`)
}
