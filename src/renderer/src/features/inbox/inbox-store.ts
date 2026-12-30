// Ephemeral UI state for the Inbox view, 6-second delayed commit & Undo queue,
// per-message drafts and sub-item selections, Request Bar popover, new-message toast,
// and enlarged Decision comparison modal rendered over the session.

import { create } from 'zustand'
import type { AgentInboxAnswer, AgentInboxKind, AgentInboxSubItemAnswer } from '@shared/agent-inbox'
import { INBOX_UNDO_MS, InboxUndoQueue } from '@shared/inbox-undo'
import type { AgentId } from '@shared/thread'
import { openOverview, openSession, useViewStore } from '@renderer/stores/view'
import { agentInboxHostKey } from '@shared/home-inbox'
import { rawSessionId } from '@shared/session-keys'
import { rawBotId, rawRoutineId } from '@renderer/lib/host'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'

export interface InboxToastPayload {
  itemId: string
  senderKey: string
  hostId: string | null
  senderName: string
  title: string
  kind?: AgentInboxKind
  hasItems?: boolean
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
  /** True when sending this reply restored an archived session. */
  restored?: boolean
}

export interface InboxSubItemPick {
  choiceId?: string
  text?: string
  label: string
}

export interface InboxUndoBanner {
  commitId: string
  senderKey: string
  label: string
  /** Optional split title + action detail so main-area Undo pills style the action subtly. */
  title?: string
  detail?: string
  kind: 'done' | 'later'
}

export type OptimisticInboxOverlay =
  | {
      kind: 'done'
      itemId: string
      answer: AgentInboxAnswer
      label: string
      at: number
    }
  | {
      kind: 'later'
      itemId: string
      until: number
    }
  | {
      kind: 'partial'
      itemId: string
      answered: Record<string, AgentInboxSubItemAnswer>
      at: number
    }
  | {
      kind: 'reminder_done'
      reminderId: string
      sessionId: string
    }
  | {
      kind: 'reminder_later'
      reminderId: string
      sessionId: string
      until: number
    }

export interface OptimisticInboxCommit {
  commitId: string
  senderKey: string
  overlay: OptimisticInboxOverlay
}

export interface ScheduleInboxCommitInput {
  senderKey: string
  messageKey: string
  bannerLabel: string
  bannerTitle?: string
  bannerDetail?: string
  bannerKind: 'done' | 'later'
  overlay: OptimisticInboxOverlay
  /** Draft text and sub-item picks snapshot to restore if undone or if host commit fails. */
  savedDraft?: string
  savedPicks?: Record<string, InboxSubItemPick>
  /** Optional reply bubble shown immediately while settled (e.g. if user re-opens during undo). */
  replyBubble?: { itemId: string; text: string; expectsWork?: boolean }
  /** Executes the real host mutation after the 6s undo window (or on flush). */
  commit: () => Promise<void>
  /** Called on commit error (after optimistic state, draft, and picks are restored). */
  onError: (error: unknown) => void
}

/** Shared 6-second undo queue; flushes immediately on window close, quit, or reload. */
export const inboxUndoQueue = new InboxUndoQueue<InboxUndoBanner>(INBOX_UNDO_MS)

let replySeq = 0
let commitSeq = 0

interface InboxUiStore {
  /** Currently selected sender key in the Inbox list. */
  selectedSenderKey: string | null
  /** Currently selected unified Inbox item key (covers blocking requests, tasks, routines, and senders). */
  selectedInboxItemKey: string | null
  /** Whether an Inbox reading view is mounted (tracks visible sender accurately across narrow Back). */
  readingPaneMounted: boolean
  /** Sender key currently visible in the Inbox reading pane (null on narrow list / Overview tab). */
  readingPaneSenderKey: string | null
  /** True right after clearing the last Todo so the main area shows the all-clear state. */
  allClearShown: boolean
  /** In a narrow window (< 760px), whether the user drilled into a sender's message. */
  narrowOpened: boolean
  /** Sender manually marked as unread while staying on its view; cleared upon leaving it. */
  heldUnreadSenderKey: string | null
  /** Sender clicked in New messages; kept in New messages until leaving or Mark all read. */
  heldNewsSenderKey: string | null
  /** Whether the Seen group in the sidebar list is collapsed. */
  seenCollapsed: boolean
  /** Optimistic replies sent from Inbox keyed by senderKey, paired with the item id. */
  sentReplies: Record<string, { itemId: string; entries: OptimisticReplyEntry[] }>
  /** Unsent reply drafts isolated per message key (`item.id` or `sender.key`). */
  drafts: Record<string, string>
  /** Unsent sub-item selections isolated per message key (`item.id`). */
  itemPicks: Record<string, Record<string, InboxSubItemPick>>
  /** Active pending / in-flight 6-second optimistic commits applied in sender projection. */
  optimisticCommits: OptimisticInboxCommit[]
  /** Currently visible bottom-left 6-second Undo banner, if any. */
  undoBanner: InboxUndoBanner | null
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

  selectSender(
    senderKey: string | null,
    options?: { narrowOpen?: boolean; holdInNews?: boolean; showAllClear?: boolean },
  ): void
  selectInboxItem(
    itemKey: string | null,
    options?: {
      senderKey?: string | null
      narrowOpen?: boolean
      holdInNews?: boolean
      showAllClear?: boolean
    },
  ): void
  setReadingPaneState(mounted: boolean, senderKey: string | null): void
  closeNarrowMessage(): void
  holdSenderUnread(senderKey: string | null): void
  clearHeldNews(): void
  toggleSeenCollapsed(): void
  recordReply(
    senderKey: string,
    itemId: string,
    text: string,
    options?: { expectsWork?: boolean; restored?: boolean },
  ): string
  removeReply(senderKey: string, itemId: string, replyId: string): void
  clearReplies(senderKey: string): void
  setDraft(messageKey: string, text: string): void
  restoreDraftIfEmpty(messageKey: string, text: string): void
  setItemPick(messageKey: string, subItemId: string, pick: InboxSubItemPick | null): void
  restoreItemPicksIfEmpty(messageKey: string, picks: Record<string, InboxSubItemPick>): void
  clearItemPicks(messageKey: string): void
  scheduleCommit(input: ScheduleInboxCommitInput): string
  undoPendingCommit(): boolean
  flushPendingCommit(): Promise<void>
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

export const useInboxUiStore = create<InboxUiStore>()((set, get) => ({
  selectedSenderKey: null,
  selectedInboxItemKey: null,
  readingPaneMounted: false,
  readingPaneSenderKey: null,
  allClearShown: false,
  narrowOpened: false,
  heldUnreadSenderKey: null,
  heldNewsSenderKey: null,
  seenCollapsed: false,
  sentReplies: {},
  drafts: {},
  itemPicks: {},
  optimisticCommits: [],
  undoBanner: null,
  busyBySender: {},
  requestCardOpen: false,
  requestCardHasUndo: false,
  activeRequestKey: null,
  enlargedDecision: null,
  inboxToast: null,

  selectSender: (senderKey, options) =>
    set((s) => {
      const nextHeldNews =
        options?.holdInNews === true && senderKey
          ? senderKey
          : senderKey === s.heldNewsSenderKey
            ? s.heldNewsSenderKey
            : null
      return {
        selectedSenderKey: senderKey,
        selectedInboxItemKey: null,
        allClearShown:
          options?.showAllClear !== undefined
            ? options.showAllClear
            : senderKey !== null
              ? false
              : s.allClearShown,
        narrowOpened: options?.narrowOpen ?? (senderKey !== null ? s.narrowOpened : false),
        heldUnreadSenderKey: s.heldUnreadSenderKey === senderKey ? s.heldUnreadSenderKey : null,
        heldNewsSenderKey: nextHeldNews,
        inboxToast: senderKey && s.inboxToast?.senderKey === senderKey ? null : s.inboxToast,
      }
    }),

  selectInboxItem: (itemKey, options) =>
    set((s) => {
      const senderKey = options?.senderKey ?? null
      const nextHeldNews =
        options?.holdInNews === true && senderKey
          ? senderKey
          : senderKey && senderKey === s.heldNewsSenderKey
            ? s.heldNewsSenderKey
            : null
      return {
        selectedInboxItemKey: itemKey,
        selectedSenderKey: senderKey,
        allClearShown:
          options?.showAllClear !== undefined
            ? options.showAllClear
            : itemKey !== null
              ? false
              : s.allClearShown,
        narrowOpened: options?.narrowOpen ?? (itemKey !== null ? s.narrowOpened : false),
        heldUnreadSenderKey:
          senderKey && s.heldUnreadSenderKey === senderKey ? s.heldUnreadSenderKey : null,
        heldNewsSenderKey: nextHeldNews,
        inboxToast: senderKey && s.inboxToast?.senderKey === senderKey ? null : s.inboxToast,
      }
    }),

  setReadingPaneState: (readingPaneMounted, readingPaneSenderKey) =>
    set((s) =>
      s.readingPaneMounted === readingPaneMounted && s.readingPaneSenderKey === readingPaneSenderKey
        ? s
        : { readingPaneMounted, readingPaneSenderKey },
    ),

  closeNarrowMessage: () =>
    set({
      narrowOpened: false,
      readingPaneSenderKey: null,
      heldUnreadSenderKey: null,
      heldNewsSenderKey: null,
    }),

  holdSenderUnread: (heldUnreadSenderKey) => set({ heldUnreadSenderKey }),

  clearHeldNews: () => set({ heldNewsSenderKey: null }),

  toggleSeenCollapsed: () => set((s) => ({ seenCollapsed: !s.seenCollapsed })),

  recordReply: (senderKey, itemId, text, options) => {
    const id = `r-${++replySeq}`
    const entry: OptimisticReplyEntry = {
      id,
      text,
      ...(options?.expectsWork === false ? { expectsWork: false } : {}),
      ...(options?.restored === true ? { restored: true } : {}),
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

  setDraft: (messageKey, text) =>
    set((s) => {
      if (text === '') {
        if (!(messageKey in s.drafts)) return s
        const next = { ...s.drafts }
        delete next[messageKey]
        return { drafts: next }
      }
      if (s.drafts[messageKey] === text) return s
      return { drafts: { ...s.drafts, [messageKey]: text } }
    }),

  restoreDraftIfEmpty: (messageKey, text) =>
    set((s) => {
      if (!text || (s.drafts[messageKey] && s.drafts[messageKey]!.length > 0)) return s
      return { drafts: { ...s.drafts, [messageKey]: text } }
    }),

  setItemPick: (messageKey, subItemId, pick) =>
    set((s) => {
      const prevMap = s.itemPicks[messageKey] ?? {}
      if (pick === null) {
        if (!(subItemId in prevMap)) return s
        const nextMap = { ...prevMap }
        delete nextMap[subItemId]
        const nextAll = { ...s.itemPicks }
        if (Object.keys(nextMap).length === 0) delete nextAll[messageKey]
        else nextAll[messageKey] = nextMap
        return { itemPicks: nextAll }
      }
      return {
        itemPicks: {
          ...s.itemPicks,
          [messageKey]: { ...prevMap, [subItemId]: pick },
        },
      }
    }),

  restoreItemPicksIfEmpty: (messageKey, picks) =>
    set((s) => {
      if (Object.keys(picks).length === 0) return s
      const existing = s.itemPicks[messageKey] ?? {}
      const merged = { ...picks, ...existing }
      return { itemPicks: { ...s.itemPicks, [messageKey]: merged } }
    }),

  clearItemPicks: (messageKey) =>
    set((s) => {
      if (!(messageKey in s.itemPicks)) return s
      const next = { ...s.itemPicks }
      delete next[messageKey]
      return { itemPicks: next }
    }),

  scheduleCommit: (input) => {
    const commitId = `c-${++commitSeq}`
    const {
      senderKey,
      messageKey,
      bannerLabel,
      bannerTitle,
      bannerDetail,
      bannerKind,
      overlay,
      savedDraft,
      savedPicks,
      replyBubble,
      commit,
      onError,
    } = input

    const replyId = replyBubble
      ? get().recordReply(senderKey, replyBubble.itemId, replyBubble.text, {
          expectsWork: replyBubble.expectsWork,
        })
      : null

    const removeOverlay = () => {
      set((s) => ({
        optimisticCommits: s.optimisticCommits.filter((entry) => entry.commitId !== commitId),
      }))
    }

    const restoreInputs = () => {
      if (replyBubble && replyId) {
        get().removeReply(senderKey, replyBubble.itemId, replyId)
      }
      if (savedDraft) {
        get().restoreDraftIfEmpty(messageKey, savedDraft)
      }
      if (savedPicks && Object.keys(savedPicks).length > 0) {
        get().restoreItemPicksIfEmpty(messageKey, savedPicks)
      }
    }

    set((s) => ({
      optimisticCommits: [...s.optimisticCommits, { commitId, senderKey, overlay }],
    }))

    inboxUndoQueue.schedule({
      id: commitId,
      meta: {
        commitId,
        senderKey,
        label: bannerLabel,
        ...(bannerTitle ? { title: bannerTitle } : {}),
        ...(bannerDetail ? { detail: bannerDetail } : {}),
        kind: bannerKind,
      },
      commit,
      onCommitted: () => {
        removeOverlay()
      },
      onUndo: () => {
        removeOverlay()
        restoreInputs()
        get().selectSender(senderKey, { narrowOpen: true, showAllClear: false })
      },
      onError: (error) => {
        removeOverlay()
        restoreInputs()
        onError(error)
      },
    })

    return commitId
  },

  undoPendingCommit: () => inboxUndoQueue.undo(),

  flushPendingCommit: () => inboxUndoQueue.flushNow(),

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

inboxUndoQueue.subscribe((banner) => {
  useInboxUiStore.setState({ undoBanner: banner })
})

inboxUndoQueue.subscribeWork((pending) => {
  if (typeof window !== 'undefined') {
    window.kettu?.app?.setPendingFlush?.(pending)
  }
})

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const flushOnUnload = () => {
    void inboxUndoQueue.flushNow()
  }
  window.addEventListener('beforeunload', flushOnUnload)
  window.addEventListener('pagehide', flushOnUnload)
  window.kettu?.app?.onBeforeQuitFlush?.(() => inboxUndoQueue.flushNow())
}

/** Opens Inbox focused on a specific sender (e.g. from the new-message toast). */
export function openInboxSender(senderKey: string): void {
  useOverviewUiStore.getState().setTab('inbox')
  useInboxUiStore.getState().selectSender(senderKey, { narrowOpen: true, showAllClear: false })
  useInboxUiStore.getState().dismissInboxToast()
  openOverview()
}

/** Opens Inbox directly to a specific Inbox item (e.g. clicking an auto-archive notification). */
export function openInboxItem(
  itemId: string,
  hostId: string | null = null,
  sessionId?: string,
): void {
  const { byId, hosts } = useAgentInboxStore.getState()
  const item = byId[itemId]
  if (item) {
    const itemHostId = hosts[item.id] ?? hostId
    // Match resolveItemSender priority (sender > bot > routine > task > session) without a cycle.
    let sender = item.sender
    if (!sender && item.botId) sender = { kind: 'bot', id: rawBotId(item.botId) }
    if (!sender && item.routineId) sender = { kind: 'routine', id: rawRoutineId(item.routineId) }
    if (!sender && item.taskId) sender = { kind: 'task', id: item.taskId }
    sender ??= { kind: 'session', id: rawSessionId(item.sessionId) }
    const senderKey = `${agentInboxHostKey(itemHostId)}:${sender.kind}:${sender.id}`
    openInboxSender(senderKey)
    return
  }
  if (sessionId) {
    const senderKey = `${agentInboxHostKey(hostId)}:session:${rawSessionId(sessionId)}`
    openInboxSender(senderKey)
    return
  }
  useOverviewUiStore.getState().setTab('inbox')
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
