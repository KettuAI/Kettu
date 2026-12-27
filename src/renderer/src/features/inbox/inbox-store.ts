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

export interface OptimisticReplyEntry {
  id: string
  text: string
  /** False when the answer settles silently without waking the session. */
  expectsWork?: boolean
}

interface InboxUiStore {
  /** Currently selected sender key in the Inbox list. */
  selectedSenderKey: string | null
  /** In a narrow window (< 760px), whether the user drilled into a sender's message. */
  narrowOpened: boolean
  /** Sender manually marked as unread while staying on its view; cleared upon leaving it. */
  heldUnreadSenderKey: string | null
  /** Optimistic replies sent from Inbox keyed by senderKey, paired with the latest item id. */
  sentReplies: Record<string, { itemId: string; entries: OptimisticReplyEntry[] }>
  /** Unsent reply drafts isolated per senderKey. */
  drafts: Record<string, string>
  /** In-flight send/done state isolated per senderKey. */
  busyBySender: Record<string, boolean>
  /** Whether the floating Request Bar card popover is open. */
  requestCardOpen: boolean
  /** Whether RequestCard is showing a temporary 4-second Undo bar after answering. */
  requestCardHasUndo: boolean
  /** Currently shown request key inside the Request Bar card popover. */
  activeRequestKey: string | null
  /** Enlarged decision comparison overlay mounted over the session. */
  enlargedDecision: EnlargedDecisionTarget | null
  /** In-app new message toast shown under the title bar when the user is elsewhere. */
  inboxToast: InboxToastPayload | null

  selectSender(senderKey: string | null, options?: { narrowOpen?: boolean }): void
  closeNarrowMessage(): void
  holdSenderUnread(senderKey: string | null): void
  recordReply(
    senderKey: string,
    itemId: string,
    text: string,
    options?: { expectsWork?: boolean },
  ): string
  removeReply(senderKey: string, itemId: string, replyId: string): void
  clearReplies(senderKey: string): void
  setDraft(senderKey: string, text: string): void
  restoreDraftIfEmpty(senderKey: string, text: string): void
  setSenderBusy(senderKey: string, busy: boolean): void
  openRequestCard(requestKey?: string | null): void
  setActiveRequestKey(requestKey: string | null): void
  setRequestCardHasUndo(hasUndo: boolean): void
  closeRequestCard(): void
  toggleRequestCard(firstKey?: string | null): void
  openDecisionCompare(sessionId: string, entryId: string): void
  closeDecisionCompare(): void
  showInboxToast(toast: InboxToastPayload): void
  dismissInboxToast(itemId?: string): void
}

let replySeq = 0

export const useInboxUiStore = create<InboxUiStore>()((set) => ({
  selectedSenderKey: null,
  narrowOpened: false,
  heldUnreadSenderKey: null,
  sentReplies: {},
  drafts: {},
  busyBySender: {},
  requestCardOpen: false,
  requestCardHasUndo: false,
  activeRequestKey: null,
  enlargedDecision: null,
  inboxToast: null,

  selectSender: (senderKey, options) =>
    set((s) => ({
      selectedSenderKey: senderKey,
      narrowOpened: options?.narrowOpen ?? (senderKey !== null ? s.narrowOpened : false),
      heldUnreadSenderKey: s.heldUnreadSenderKey === senderKey ? s.heldUnreadSenderKey : null,
      inboxToast: senderKey && s.inboxToast?.senderKey === senderKey ? null : s.inboxToast,
    })),

  closeNarrowMessage: () => set({ narrowOpened: false, heldUnreadSenderKey: null }),

  holdSenderUnread: (heldUnreadSenderKey) => set({ heldUnreadSenderKey }),

  recordReply: (senderKey, itemId, text, options) => {
    const id = `r-${++replySeq}`
    const entry: OptimisticReplyEntry = {
      id,
      text,
      ...(options?.expectsWork === false ? { expectsWork: false } : {}),
    }
    set((s) => {
      const prev = s.sentReplies[senderKey]
      const entries = prev && prev.itemId === itemId ? [...prev.entries, entry] : [entry]
      return {
        sentReplies: { ...s.sentReplies, [senderKey]: { itemId, entries } },
      }
    })
    return id
  },

  removeReply: (senderKey, itemId, replyId) =>
    set((s) => {
      const prev = s.sentReplies[senderKey]
      if (!prev || prev.itemId !== itemId) return s
      const entries = prev.entries.filter((e) => e.id !== replyId)
      const next = { ...s.sentReplies }
      if (entries.length === 0) {
        delete next[senderKey]
      } else {
        next[senderKey] = { itemId, entries }
      }
      return { sentReplies: next }
    }),

  clearReplies: (senderKey) =>
    set((s) => {
      if (!(senderKey in s.sentReplies)) return s
      const next = { ...s.sentReplies }
      delete next[senderKey]
      return { sentReplies: next }
    }),

  setDraft: (senderKey, text) =>
    set((s) => {
      if (text === '') {
        if (!(senderKey in s.drafts)) return s
        const next = { ...s.drafts }
        delete next[senderKey]
        return { drafts: next }
      }
      if (s.drafts[senderKey] === text) return s
      return { drafts: { ...s.drafts, [senderKey]: text } }
    }),

  restoreDraftIfEmpty: (senderKey, text) =>
    set((s) => {
      if (!text || (s.drafts[senderKey] && s.drafts[senderKey]!.length > 0)) return s
      return { drafts: { ...s.drafts, [senderKey]: text } }
    }),

  setSenderBusy: (senderKey, busy) =>
    set((s) => {
      if (!busy) {
        if (!(senderKey in s.busyBySender)) return s
        const next = { ...s.busyBySender }
        delete next[senderKey]
        return { busyBySender: next }
      }
      if (s.busyBySender[senderKey]) return s
      return { busyBySender: { ...s.busyBySender, [senderKey]: true } }
    }),

  openRequestCard: (requestKey) =>
    set((s) => ({
      requestCardOpen: true,
      activeRequestKey: requestKey !== undefined ? requestKey : s.activeRequestKey,
    })),

  setActiveRequestKey: (activeRequestKey) => set({ activeRequestKey }),

  setRequestCardHasUndo: (requestCardHasUndo) => set({ requestCardHasUndo }),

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
