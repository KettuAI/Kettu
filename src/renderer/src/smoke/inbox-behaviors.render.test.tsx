// Behavioral regression tests for Inbox:
// - Bot viewed in Inbox reports through `shownBotId` (wide & narrow drill-in)
// - Failed reply rolls back optimistic bubble and restores draft without clobbering new typing
// - Auto-mark-read waits for foreground visibility + focus
// - Hand-offs mark items & session read on open without clearing hand-off status
// - Muted senders show no dot and add nothing to orange hand-off count (even with hand_off/reminder)
// - "Mark as unread" stays on the current sender and holds auto-mark-read until leaving & returning
// - Only genuinely archived items (`isArchivedInboxItem`) hide; "Handled in session" / "Superseded" stay
// - Foreground completion notices are not duplicated by `attention-notices` while requests remain
// - Multi-host remote senders resolve Bot/Routine/Task metadata & route mute/remove/restore/open to host
// - Shared projection avoids redundant rebuilds across consumers and handles 300 messages smoothly
// - `agentInboxSenderKey` (1-arg host signature) vs `inboxSenderHostKey` (host-scoped)

import { useLayoutEffect } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as sharedAgentInbox from '@shared/agent-inbox'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { BotView } from '@shared/bots'
import type { RoutineView } from '@shared/routines'
import type { SessionReminder } from '@shared/session-reminders'
import type { TaskSummary } from '@shared/workflow'
import * as toastMod from '@renderer/components/ui/toast'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { dismissAllAttentionNotices, noticeOf } from '@renderer/app/attention-notices'
import InboxPage from '@renderer/features/inbox/inbox-page'
import OverviewPage from '@renderer/features/overview/overview-page'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'
import { notifyInboxMessageArrived } from '@renderer/features/inbox/inbox-notify'
import { InboxSenderList } from '@renderer/features/inbox/inbox-sidebar-list'
import { inboxUndoQueue, useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import {
  _getInboxBadgeComputeCountForTests,
  buildInboxSenders,
  computeInboxBadge,
  inboxSenderHostKey,
  useInboxBadge,
  useInboxSenders,
} from '@renderer/features/inbox/senders-model'
import { useTimeAsk } from '@renderer/features/reminders/model'
import { applyLanguage } from '@renderer/lib/i18n'
import { botKey, routineKey, sessionKey } from '@renderer/lib/host'
import { setWindowBlurred } from '@renderer/lib/page-visibility'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useRemindersStore } from '@renderer/stores/reminders'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  flushingSessionListHosts,
  listedRemoteSessionHosts,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { openOverview, shownBotId, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const REMOTE_HOST = 'b'.repeat(32)

function makeItem(overrides: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id: overrides.id ?? 'ibx-1',
    sessionId: overrides.sessionId ?? 'running',
    agentId: overrides.agentId ?? 'codex',
    kind: overrides.kind ?? 'report',
    renderKind: overrides.renderKind ?? 'report',
    title: overrides.title ?? 'Ready to review',
    context: overrides.context ?? 'Summary of changes.',
    taskTitle: overrides.taskTitle ?? 'Task title',
    createdAt: overrides.createdAt ?? 1_770_000_200_000,
    updatedAt: overrides.updatedAt ?? 1_770_000_200_000,
    unread: overrides.unread ?? true,
    status: overrides.status ?? 'open',
    ...overrides,
  }
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  inboxUndoQueue.clearForTest()
  useInboxUiStore.setState({
    selectedSenderKey: null,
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
    activeRequestKey: null,
    enlargedDecision: null,
    inboxToast: null,
  })
  useAgentInboxStore.setState({
    byId: {},
    hosts: {},
    mutedByHost: {},
    supportsV2ByHost: { local: true },
    loadedHosts: { local: true },
    loaded: true,
    error: null,
    remoteErrors: {},
  })
  useRemindersStore.setState({ byId: {}, openBySession: {} })
  useTimeAsk.setState({ menu: null, custom: null })
  openOverview()
})

afterEach(() => {
  setWindowBlurred(false)
  for (const h of [...listedRemoteSessionHosts()]) {
    useSessionsStore.getState().setAll([], h, { clearHydrated: true })
  }
  inboxUndoQueue.clearForTest()
  vi.restoreAllMocks()
  cleanup()
})

describe('Inbox review fixes (items 2–13)', () => {
  it('item 13 & 8: keeps 1-arg agentInboxSenderKey in shared, inboxSenderHostKey in renderer, and uses isArchivedInboxItem', () => {
    expect(sharedAgentInbox.agentInboxSenderKey({ kind: 'bot', id: 'bot-1' })).toBe('bot:bot-1')
    expect(inboxSenderHostKey(null, { kind: 'bot', id: 'bot-1' })).toBe('local:bot:bot-1')
    expect(inboxSenderHostKey(REMOTE_HOST, { kind: 'bot', id: 'bot-1' })).toBe(
      `${REMOTE_HOST}:bot:bot-1`,
    )

    const archivedByLabel = makeItem({
      id: 'arch-1',
      status: 'done',
      done: { answer: 'archive', at: 2000, label: 'Archived' },
    })
    const archivedByOutcome = makeItem({
      id: 'arch-2',
      status: 'done',
      done: { answer: 'archive', at: 2000, outcome: 'Archived' },
    })
    const handledInSession = makeItem({
      id: 'keep-1',
      status: 'done',
      done: {
        answer: 'archive',
        at: 2000,
        label: 'Handled in session',
        outcome: 'Continued in session',
      },
    })
    const superseded = makeItem({
      id: 'keep-2',
      status: 'done',
      done: {
        answer: 'archive',
        at: 2000,
        label: 'Superseded',
        outcome: 'Superseded by a newer turn',
      },
    })

    expect(sharedAgentInbox.isArchivedInboxItem(archivedByLabel)).toBe(true)
    expect(sharedAgentInbox.isArchivedInboxItem(archivedByOutcome)).toBe(true)
    expect(sharedAgentInbox.isArchivedInboxItem(handledInSession)).toBe(false)
    expect(sharedAgentInbox.isArchivedInboxItem(superseded)).toBe(false)

    const { senders } = buildInboxSenders({
      byId: {
        [archivedByLabel.id]: archivedByLabel,
        [archivedByOutcome.id]: archivedByOutcome,
        [handledInSession.id]: handledInSession,
        [superseded.id]: superseded,
      },
      hosts: {
        [archivedByLabel.id]: null,
        [archivedByOutcome.id]: null,
        [handledInSession.id]: null,
        [superseded.id]: null,
      },
      sessionsById: {},
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: {},
      now: 5_000,
    })

    expect(senders).toHaveLength(1)
    expect(senders[0]!.itemIds.sort()).toEqual(['keep-1', 'keep-2'])
  })

  it('item 6: muted senders show no dot and do not count toward orange hand-off badge (even with hand_off & reminder)', async () => {
    const handOff = makeItem({
      id: 'muted-ho',
      sessionId: 'running',
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Rotate token',
      unread: true,
      sender: { kind: 'session', id: 'running' },
    })
    const reminder: SessionReminder = {
      id: 'rem-muted',
      sessionId: 'running',
      at: 1000,
      note: 'Check logs',
      setAt: 500,
      updatedAt: 1000,
      status: 'due',
      dueAt: 1000,
    }
    const { senders, badge } = buildInboxSenders({
      byId: { [handOff.id]: handOff },
      hosts: { [handOff.id]: null },
      mutedByHost: { local: [{ kind: 'session', id: 'running' }] },
      supportsV2ByHost: { local: true },
      sessionsById: useSessionsStore.getState().byId,
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: { [reminder.id]: reminder },
      now: 5_000,
    })

    expect(senders).toHaveLength(1)
    expect(senders[0]!.isMuted).toBe(true)
    expect(badge).toEqual({ handOffs: 0, unread: 0 })

    useAgentInboxStore.setState({
      byId: { [handOff.id]: handOff },
      hosts: { [handOff.id]: null },
      mutedByHost: { local: [{ kind: 'session', id: 'running' }] },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })
    useRemindersStore.setState({ byId: { [reminder.id]: reminder }, openBySession: {} })

    const { container } = render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
      </TooltipProvider>,
    )
    await settle()
    expect(container.querySelector('.k-ib-dot')).toBeNull()
  })

  it('item 2: reports a Bot shown inside Inbox through shownBotId (wide vs narrow drill-in)', async () => {
    const bot = useBotsStore.getState().byId['release-bot']!
    expect(bot).toBeDefined()
    const botItem = makeItem({
      id: 'bot-msg-1',
      sessionId: bot.mainSessionId ?? 'bot-main-sess',
      botId: bot.id,
      sender: { kind: 'bot', id: bot.id },
      title: 'Nightly sweep is green',
    })
    useAgentInboxStore.setState({
      byId: { [botItem.id]: botItem },
      hosts: { [botItem.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    // Wide window: selecting the Bot in Inbox exposes it via shownBotId.
    let isNarrow = false
    const mqListeners = new Set<(event: MediaQueryListEvent) => void>()
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('759') ? isNarrow : false,
          media: query,
          onchange: null,
          addEventListener: (_: string, fn: (event: MediaQueryListEvent) => void) =>
            mqListeners.add(fn),
          removeEventListener: (_: string, fn: (event: MediaQueryListEvent) => void) =>
            mqListeners.delete(fn),
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => true,
        }) as unknown as MediaQueryList,
    )

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()
    expect(shownBotId(useViewStore.getState())).toBe(bot.id)

    // Narrow window: list view (narrowOpened = false) must NOT report the Bot as shown.
    act(() => {
      isNarrow = true
      useInboxUiStore.setState({ narrowOpened: false })
      const change = { type: 'change', matches: false } as MediaQueryListEvent
      for (const fn of mqListeners) fn(change)
    })
    await settle()
    expect(shownBotId(useViewStore.getState())).toBeNull()

    // Drilling into the Bot on narrow window reports it again.
    act(() => {
      useInboxUiStore.setState({ narrowOpened: true })
    })
    await settle()
    expect(shownBotId(useViewStore.getState())).toBe(bot.id)
  })

  it('item 3: rolls back optimistic reply bubble on failure and restores draft only if input is still empty', async () => {
    const item = makeItem({
      id: 'reply-fail-1',
      sessionId: 'running',
      title: 'Finished refactor',
      unread: false,
    })
    useAgentInboxStore.setState({
      byId: { [item.id]: item },
      hosts: { [item.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    let rejectFirst!: (err: Error) => void
    const answerSpy = vi.spyOn(useAgentInboxStore.getState(), 'answer').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject
        }),
    )

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    const input = screen.getByPlaceholderText('Reply') as HTMLInputElement

    // Case A: user does not type anything new while request is in-flight -> restores failed text.
    fireEvent.change(input, { target: { value: 'Ship it now' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(document.querySelector('.k-ib-mine__bubble')?.textContent).toBe('Ship it now')
    expect(input.value).toBe('')

    await act(async () => {
      rejectFirst(new Error('Network down'))
      await Promise.resolve()
    })
    await settle()
    expect(document.querySelector('.k-ib-mine__bubble')).toBeNull()
    expect(input.value).toBe('Ship it now')

    // Case B: user already started typing something new -> bubble is removed, new text preserved.
    let rejectSecond!: (err: Error) => void
    answerSpy.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSecond = reject
        }),
    )
    fireEvent.change(input, { target: { value: 'First try' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(document.querySelector('.k-ib-mine__bubble')?.textContent).toBe('First try')

    fireEvent.change(input, { target: { value: 'New draft text' } })
    await act(async () => {
      rejectSecond(new Error('Still down'))
      await Promise.resolve()
    })
    await settle()
    expect(document.querySelector('.k-ib-mine__bubble')).toBeNull()
    expect(input.value).toBe('New draft text')
  })

  it('item 4 & 5: auto-mark-read waits for foreground focus, and marks hand-off items & session read on open', async () => {
    const hoItem = makeItem({
      id: 'ho-read-1',
      sessionId: 'running',
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Renew npm token',
      unread: true,
    })
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        running: { ...s.byId['running']!, attention: 'unread' },
      },
    }))
    useAgentInboxStore.setState({
      byId: { [hoItem.id]: hoItem },
      hosts: { [hoItem.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    const markReadSpy = vi
      .spyOn(useAgentInboxStore.getState(), 'markRead')
      .mockResolvedValue(undefined)

    // Window is blurred (not in foreground): must NOT mark read yet.
    let focused = false
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()

    // Window regains focus: now marks even the hand_off item as read.
    focused = true
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle()
    expect(markReadSpy).toHaveBeenCalledWith('ho-read-1', false)
  })

  it('item 7: Mark as unread stays on current sender and holds auto-mark-read until leaving and returning', async () => {
    const itemA = makeItem({
      id: 'm-a',
      sessionId: 'running',
      title: 'First sender',
      createdAt: 2_000,
      unread: false,
    })
    const itemB = makeItem({
      id: 'm-b',
      sessionId: 'finished',
      title: 'Second sender',
      createdAt: 1_000,
      unread: true,
    })
    useAgentInboxStore.setState({
      byId: { [itemA.id]: itemA, [itemB.id]: itemB },
      hosts: { [itemA.id]: null, [itemB.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const markReadSpy = vi
      .spyOn(useAgentInboxStore.getState(), 'markRead')
      .mockImplementation(async (id, unread = false) => {
        useAgentInboxStore.setState((s) => ({
          byId: { ...s.byId, [id]: { ...s.byId[id]!, unread } },
        }))
      })

    const firstKey = inboxSenderHostKey(null, { kind: 'session', id: 'running' })
    const secondKey = inboxSenderHostKey(null, { kind: 'session', id: 'finished' })
    useInboxUiStore.getState().selectSender(firstKey)

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    // Open "..." menu and click "Mark as unread".
    const moreBtn = screen.getByRole('button', { name: 'More' })
    fireEvent.click(moreBtn)
    await settle()
    const markUnreadItem = screen.getByText('Mark as unread')
    fireEvent.click(markUnreadItem)
    await settle()

    // Must stay on First sender (NOT jump to Second sender), and First sender remains unread.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('First sender')
    expect(useAgentInboxStore.getState().byId['m-a']?.unread).toBe(true)
    expect(useAgentInboxStore.getState().byId['m-b']?.unread).toBe(true)

    // Switch to Second sender and back to First sender -> now First sender IS marked read.
    markReadSpy.mockClear()
    expect(useInboxUiStore.getState().selectedSenderKey).toBe(firstKey)

    act(() => useInboxUiStore.getState().selectSender(secondKey))
    await settle()
    act(() => useInboxUiStore.getState().selectSender(firstKey))
    await settle()
    expect(markReadSpy).toHaveBeenCalledWith('m-a', false)
  })

  it('item 7 (single sender): Mark as unread stays unread and does not immediately re-mark read', async () => {
    const onlyItem = makeItem({
      id: 'm-only',
      sessionId: 'running',
      title: 'Solo sender',
      createdAt: 2_000,
      unread: false,
    })
    useAgentInboxStore.setState({
      byId: { [onlyItem.id]: onlyItem },
      hosts: { [onlyItem.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const markReadSpy = vi
      .spyOn(useAgentInboxStore.getState(), 'markRead')
      .mockImplementation(async (id, unread = false) => {
        useAgentInboxStore.setState((s) => ({
          byId: { ...s.byId, [id]: { ...s.byId[id]!, unread } },
        }))
      })

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    markReadSpy.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    await settle()
    fireEvent.click(screen.getByText('Mark as unread'))
    await settle()

    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Solo sender')
    expect(useAgentInboxStore.getState().byId['m-only']?.unread).toBe(true)
    // Must only have called markRead(id, true) and NEVER auto-marked back to false.
    expect(markReadSpy).toHaveBeenCalledTimes(1)
    expect(markReadSpy).toHaveBeenCalledWith('m-only', true)
  })

  it('item 9, 16 & 17: routes auto completions/errors through notice settings with single toast, keeps legacy/non-Inbox notices, and notifies on active hand_off unless muted', () => {
    vi.useFakeTimers()
    try {
      const toastSpy = vi.spyOn(toastMod, 'eventToast').mockReturnValue('toast-1')
      // Start on a different view so neither 'finished' nor Inbox is hiding toasts.
      useViewStore.setState({
        main: { kind: 'new', noProject: false, agentId: null },
        settings: { open: false, section: null, item: null },
      })

      // 1) When notifications.turnEnded is off, main/host does NOT emit noticeOf — only
      //    agentInbox.changed arrives with autoGenerated: true. Neither toast must appear.
      const autoReport = makeItem({
        id: 'auto-rep-1',
        sessionId: 'finished',
        sender: { kind: 'session', id: 'finished' },
        kind: 'report',
        renderKind: 'report',
        title: 'Weekly grid finished',
        autoGenerated: true,
        unread: true,
        status: 'open',
        createdAt: Date.now(),
      })
      useAgentInboxStore.setState({
        byId: { [autoReport.id]: autoReport },
        hosts: { [autoReport.id]: null },
        supportsV2ByHost: { local: true },
        mutedByHost: { local: [] },
        loadedHosts: { local: true },
        loaded: true,
      })
      notifyInboxMessageArrived(autoReport, null)
      expect(useInboxUiStore.getState().inboxToast).toBeNull()
      expect(toastSpy).not.toHaveBeenCalled()

      // 2) When noticeOf arrives AFTER the matching autoGenerated report (turnEnded ON):
      //    shows ONE Inbox toast (clicking Open opens Inbox), NOT eventToast!
      noticeOf({
        kind: 'turn-ended',
        sessionId: 'finished',
        title: 'Weekly grid',
        body: 'Done',
      })
      expect(useInboxUiStore.getState().inboxToast?.itemId).toBe('auto-rep-1')
      expect(toastSpy).not.toHaveBeenCalled()
      useInboxUiStore.getState().dismissInboxToast()

      // 3) Legacy host (supportsV2ByHost[host] === false): turn-ended falls through to original
      //    attention eventToast immediately, never swallowed!
      const LEGACY_HOST = 'legacy-h'
      useAgentInboxStore.setState((s) => ({
        supportsV2ByHost: { ...s.supportsV2ByHost, [LEGACY_HOST]: false },
      }))
      noticeOf({
        kind: 'turn-ended',
        hostId: LEGACY_HOST,
        sessionId: 'leg-s1',
        title: 'Legacy session',
        body: 'Finished',
      })
      expect(toastSpy).toHaveBeenCalledTimes(1)
      expect(useInboxUiStore.getState().inboxToast).toBeNull()
      dismissAllAttentionNotices()
      toastSpy.mockClear()

      // 4) Non-Inbox session (e.g. bot_work) on a v2 host: falls through to original eventToast!
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          'bot-work-1': {
            ...s.byId['finished']!,
            id: 'bot-work-1',
            origin: 'bot_work',
          },
        },
      }))
      noticeOf({
        kind: 'turn-ended',
        sessionId: 'bot-work-1',
        title: 'Bot work',
        body: 'Finished',
      })
      expect(toastSpy).toHaveBeenCalledTimes(1)
      dismissAllAttentionNotices()
      toastSpy.mockClear()

      // 5) Error notice + autoGenerated failed item (BOTH arrival orders) -> ONLY ONE toast!
      //    Order A: noticeOf('error') arrives FIRST, agentInbox.changed arrives 100ms later.
      noticeOf({
        kind: 'error',
        sessionId: 'running',
        title: 'Build failed',
        body: 'Exit code 1',
      })
      expect(toastSpy).not.toHaveBeenCalled()
      expect(useInboxUiStore.getState().inboxToast).toBeNull()

      vi.advanceTimersByTime(100)
      const autoFailA = makeItem({
        id: 'auto-fail-a',
        sessionId: 'running',
        sender: { kind: 'session', id: 'running' },
        kind: 'failed',
        renderKind: 'report',
        title: 'Tests failed with exit code 1',
        autoGenerated: true,
        unread: true,
        status: 'open',
        createdAt: Date.now(),
      })
      useAgentInboxStore.setState((s) => ({
        byId: { ...s.byId, [autoFailA.id]: autoFailA },
        hosts: { ...s.hosts, [autoFailA.id]: null },
      }))
      notifyInboxMessageArrived(autoFailA, null)
      // Upgraded to ONE Inbox toast; advancing past match window must NOT also fire eventToast!
      expect(useInboxUiStore.getState().inboxToast?.itemId).toBe('auto-fail-a')
      vi.advanceTimersByTime(1000)
      expect(toastSpy).not.toHaveBeenCalled()
      useInboxUiStore.getState().dismissInboxToast()

      //    Order B: autoGenerated failed item arrives FIRST, noticeOf('error') arrives second.
      const autoFailB = makeItem({
        id: 'auto-fail-b',
        sessionId: 'finished',
        sender: { kind: 'session', id: 'finished' },
        kind: 'failed',
        renderKind: 'report',
        title: 'Deploy failed',
        autoGenerated: true,
        unread: true,
        status: 'open',
        createdAt: Date.now(),
      })
      useAgentInboxStore.setState((s) => ({
        byId: { ...s.byId, [autoFailB.id]: autoFailB },
        hosts: { ...s.hosts, [autoFailB.id]: null },
      }))
      notifyInboxMessageArrived(autoFailB, null)
      expect(useInboxUiStore.getState().inboxToast).toBeNull()
      noticeOf({
        kind: 'error',
        sessionId: 'finished',
        title: 'Deploy failed',
        body: 'Exit code 2',
      })
      expect(useInboxUiStore.getState().inboxToast?.itemId).toBe('auto-fail-b')
      expect(toastSpy).not.toHaveBeenCalled()
      useInboxUiStore.getState().dismissInboxToast()

      // 6) Active agent-posted hand_off (autoGenerated not true) -> pops Inbox toast directly!
      const activeHandOff = makeItem({
        id: 'ho-active-1',
        sessionId: 'running',
        sender: { kind: 'session', id: 'running' },
        kind: 'hand_off',
        renderKind: 'question',
        title: 'Please rotate the npm token',
        unread: true,
        status: 'open',
        createdAt: Date.now(),
      })
      useAgentInboxStore.setState((s) => ({
        byId: { ...s.byId, [activeHandOff.id]: activeHandOff },
        hosts: { ...s.hosts, [activeHandOff.id]: null },
      }))
      notifyInboxMessageArrived(activeHandOff, null)
      expect(useInboxUiStore.getState().inboxToast?.itemId).toBe('ho-active-1')
      useInboxUiStore.getState().dismissInboxToast()

      // 7) Muted sender -> active hand_off does NOT pop any toast!
      useAgentInboxStore.setState((s) => ({
        mutedByHost: { ...s.mutedByHost, local: [{ kind: 'session', id: 'running' }] },
      }))
      const mutedHandOff = makeItem({
        id: 'ho-muted-1',
        sessionId: 'running',
        sender: { kind: 'session', id: 'running' },
        kind: 'hand_off',
        renderKind: 'question',
        title: 'Should stay quiet',
        unread: true,
        status: 'open',
        createdAt: Date.now(),
      })
      notifyInboxMessageArrived(mutedHandOff, null)
      expect(useInboxUiStore.getState().inboxToast).toBeNull()

      // 8) Blocking permission request still shows an attention toast as before.
      noticeOf({
        kind: 'permission',
        sessionId: 'finished',
        title: 'Push branch',
        body: 'Waiting for approval',
      })
      expect(toastSpy).toHaveBeenCalledTimes(1)
    } finally {
      dismissAllAttentionNotices()
      vi.useRealTimers()
    }
  })

  it('item 10: resolves remote host Bot, Routine, Task metadata and routes actions to the remote host', async () => {
    const remoteBotId = botKey(REMOTE_HOST, 'bot-remote')
    const remoteRoutineId = routineKey(REMOTE_HOST, 'rout-remote')
    const remoteBot: BotView = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: remoteBotId,
      name: 'Remote Argus',
      avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
    }
    const remoteRoutine: RoutineView = {
      id: remoteRoutineId,
      name: 'Remote Nightly',
      enabled: true,
      prompt: 'Check CI',
      projectPath: `${REMOTE_HOST}:/srv/app`,
      agentId: 'codex',
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1000 } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 10,
      createdAt: 1000,
      updatedAt: 2000,
      checkedThrough: 1500,
      state: 'on',
      nextRunAt: null,
      pause: null,
      activeRun: null,
      lastRun: null,
      unseen: { failed: 0, ended: 0 },
      runs: 1,
      sessions: 1,
    }
    const remoteTask: TaskSummary = {
      id: 'task-remote-1',
      title: 'Remote Migration',
      workflowId: 'wf-1',
      workflowName: 'Migrate',
      projectPath: `${REMOTE_HOST}:/srv/app`,
      status: 'done',
      end: 'done',
      at: 3000,
      needsYou: false,
      error: false,
      running: false,
      pinnedAt: null,
      archivedAt: null,
      unread: false,
      createdAt: 1000,
      updatedAt: 3000,
      branch: null,
      worktreePath: null,
      steps: [],
      agents: ['claude-code'],
    }

    const botMsg = makeItem({
      id: 'r-bot',
      sessionId: `${REMOTE_HOST}:s-bot`,
      botId: remoteBotId,
      sender: { kind: 'bot', id: 'bot-remote' },
      taskTitle: 'Fallback Bot',
      createdAt: 3000,
    })
    const routMsg = makeItem({
      id: 'r-rout',
      sessionId: `${REMOTE_HOST}:s-rout`,
      routineId: 'rout-remote',
      sender: { kind: 'routine', id: 'rout-remote' },
      taskTitle: 'Fallback Routine',
      createdAt: 2000,
    })
    const taskMsg = makeItem({
      id: 'r-task',
      sessionId: `${REMOTE_HOST}:s-task`,
      taskId: 'task-remote-1',
      sender: { kind: 'task', id: 'task-remote-1' },
      taskTitle: 'Fallback Task',
      createdAt: 1000,
    })

    const { senders } = buildInboxSenders({
      byId: { [botMsg.id]: botMsg, [routMsg.id]: routMsg, [taskMsg.id]: taskMsg },
      hosts: { [botMsg.id]: REMOTE_HOST, [routMsg.id]: REMOTE_HOST, [taskMsg.id]: REMOTE_HOST },
      supportsV2ByHost: { [REMOTE_HOST]: true },
      sessionsById: {},
      botsById: { [remoteBotId]: remoteBot },
      botRequestsById: {},
      routinesById: { [remoteRoutineId]: remoteRoutine },
      tasksById: { [remoteTask.id]: remoteTask },
      remindersById: {},
      now: 5000,
    })

    const byKind = new Map(senders.map((s) => [s.sender.kind, s]))
    expect(byKind.get('bot')?.name).toBe('Remote Argus')
    expect(byKind.get('bot')?.bot?.avatar).toEqual({
      kind: 'preset',
      preset: 'owl',
      palette: 'indigo',
    })
    expect(byKind.get('routine')?.name).toBe('Remote Nightly')
    expect(byKind.get('routine')?.routine?.id).toBe(remoteRoutineId)
    expect(byKind.get('task')?.name).toBe('Remote Migration')
    expect(byKind.get('task')?.task?.id).toBe('task-remote-1')

    // Verify mute, remove, and restore route to the remote host with raw sender.id.
    const calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = []
    const mockRequest = vi.fn(
      async (hostId: string, method: string, params?: Record<string, unknown>) => {
        calls.push({ hostId, method, params: params ?? {} })
        if (method === 'agentInbox.mute') return { muted: [{ kind: 'routine', id: 'rout-remote' }] }
        if (method === 'agentInbox.removeSender') {
          return { removedIds: ['r-rout'], undoUntil: Date.now() + 5000 }
        }
        if (method === 'agentInbox.restoreSender') return { items: [routMsg] }
        return {}
      },
    )
    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['hosts'] = { request: mockRequest }

    try {
      useAgentInboxStore.setState({
        byId: { [routMsg.id]: routMsg },
        hosts: { [routMsg.id]: REMOTE_HOST },
        mutedByHost: { [REMOTE_HOST]: [] },
        supportsV2ByHost: { [REMOTE_HOST]: true },
        loadedHosts: { local: true, [REMOTE_HOST]: true },
        loaded: true,
      })

      await useAgentInboxStore
        .getState()
        .muteSender(REMOTE_HOST, { kind: 'routine', id: 'rout-remote' }, true)
      await useAgentInboxStore
        .getState()
        .removeSender(REMOTE_HOST, { kind: 'routine', id: 'rout-remote' }, ['r-rout'])
      await useAgentInboxStore
        .getState()
        .restoreSender(REMOTE_HOST, { kind: 'routine', id: 'rout-remote' })

      expect(calls.map((c) => [c.hostId, c.method, c.params])).toEqual([
        [
          REMOTE_HOST,
          'agentInbox.mute',
          { sender: { kind: 'routine', id: 'rout-remote' }, muted: true },
        ],
        [
          REMOTE_HOST,
          'agentInbox.removeSender',
          { sender: { kind: 'routine', id: 'rout-remote' } },
        ],
        [
          REMOTE_HOST,
          'agentInbox.restoreSender',
          { sender: { kind: 'routine', id: 'rout-remote' } },
        ],
      ])

      // Verify clicking "Open session" on the remote routine opens the qualified remote routine id.
      useRoutinesStore.setState((s) => ({
        byId: { ...s.byId, [remoteRoutineId]: remoteRoutine },
      }))
      render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()
      fireEvent.click(screen.getByRole('button', { name: 'Open session' }))
      await settle()
      expect(useViewStore.getState().main).toEqual({
        kind: 'routine',
        routineId: remoteRoutineId,
      })
    } finally {
      delete kettuTarget['hosts']
    }
  })

  it('item 11: shares one memoized projection across consumers for 300 messages', async () => {
    const byId: Record<string, AgentInboxItem> = {}
    const hosts: Record<string, string | null> = {}
    for (let i = 0; i < 300; i++) {
      const id = `m-${i}`
      byId[id] = makeItem({
        id,
        sessionId: `sess-${i % 60}`,
        sender: { kind: 'session', id: `sess-${i % 60}` },
        title: `Message ${i}`,
        createdAt: 1_770_000_000_000 + i * 1000,
        unread: i < 5,
      })
      hosts[id] = null
    }
    useAgentInboxStore.setState({
      byId,
      hosts,
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    const snapshots: unknown[] = []
    function ConsumerA() {
      const { senders } = useInboxSenders()
      snapshots.push(senders)
      return <span data-testid="a">{senders.length}</span>
    }
    function ConsumerB() {
      const { senders } = useInboxSenders()
      snapshots.push(senders)
      return <span data-testid="b">{senders.length}</span>
    }
    function BadgeConsumer() {
      const badge = useInboxBadge()
      return <span data-testid="c">{badge.unread}</span>
    }

    render(
      <>
        <ConsumerA />
        <ConsumerB />
        <BadgeConsumer />
      </>,
    )
    await settle()

    expect(screen.getByTestId('a').textContent).toBe('60')
    expect(screen.getByTestId('b').textContent).toBe('60')
    expect(screen.getByTestId('c').textContent).toBe('5')
    // Both consumers must receive the EXACT same memoized array reference (computed once, shared).
    expect(snapshots[0]).toBe(snapshots[1])
  })

  it('item 14: only shows "You: ..." for real user answers (never archive/auto-settled labels) in Earlier and list previews', async () => {
    const latestHandled = makeItem({
      id: 'm-latest-handled',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Weekly grid finished',
      status: 'done',
      unread: false,
      createdAt: 10_000,
      done: { answer: 'archive', at: 10_100, label: 'Handled in session' },
    })
    const earlierHandled = makeItem({
      id: 'm-old-handled',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Older handled item',
      status: 'done',
      unread: false,
      createdAt: 9_000,
      done: { answer: 'archive', at: 9_100, label: 'Handled in session' },
    })
    const earlierSuperseded = makeItem({
      id: 'm-old-superseded',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Older superseded item',
      status: 'done',
      unread: false,
      createdAt: 8_000,
      done: { answer: 'archive', at: 8_100, label: 'Superseded' },
    })
    const earlierText = makeItem({
      id: 'm-old-text',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Earlier text question',
      status: 'done',
      unread: false,
      createdAt: 7_000,
      done: { answer: { text: 'Ship it' }, at: 7_100 },
    })
    const earlierOption = makeItem({
      id: 'm-old-option',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Earlier pick question',
      status: 'done',
      unread: false,
      createdAt: 6_000,
      options: [
        { id: 'opt-a', title: 'Option A' },
        { id: 'opt-b', title: 'Keep weekly grid' },
      ],
      done: { answer: { option: 'opt-b' }, at: 6_100 },
    })
    const earlierDone = makeItem({
      id: 'm-old-done',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Earlier hand-off',
      status: 'done',
      unread: false,
      createdAt: 5_000,
      done: { answer: 'approve', at: 5_100 },
    })
    const earlierApproved = makeItem({
      id: 'm-old-approved',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'hand_off',
      renderKind: 'approval',
      title: 'Earlier approval',
      status: 'done',
      unread: false,
      createdAt: 4_000,
      done: { answer: 'approve', at: 4_100 },
    })
    const earlierDeclined = makeItem({
      id: 'm-old-declined',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'hand_off',
      renderKind: 'approval',
      title: 'Earlier declined approval',
      status: 'done',
      unread: false,
      createdAt: 3_000,
      done: { answer: 'decline', at: 3_100 },
    })

    // Additional senders to check sidebar row preview text.
    const senderOption = makeItem({
      id: 'm-opt-sender',
      sessionId: 'finished',
      sender: { kind: 'session', id: 'finished' },
      title: 'Pick color',
      status: 'done',
      unread: false,
      createdAt: 9_500,
      options: [{ id: 'opt-b', title: 'Keep weekly grid' }],
      done: { answer: { option: 'opt-b' }, at: 9_600 },
    })
    const senderDeclined = makeItem({
      id: 'm-dec-sender',
      sessionId: 'declined-s',
      sender: { kind: 'session', id: 'declined-s' },
      kind: 'hand_off',
      renderKind: 'approval',
      title: 'Deploy prod',
      status: 'done',
      unread: false,
      createdAt: 9_400,
      done: { answer: 'decline', at: 9_450 },
    })

    useAgentInboxStore.setState({
      byId: {
        [latestHandled.id]: latestHandled,
        [earlierHandled.id]: earlierHandled,
        [earlierSuperseded.id]: earlierSuperseded,
        [earlierText.id]: earlierText,
        [earlierOption.id]: earlierOption,
        [earlierDone.id]: earlierDone,
        [earlierApproved.id]: earlierApproved,
        [earlierDeclined.id]: earlierDeclined,
        [senderOption.id]: senderOption,
        [senderDeclined.id]: senderDeclined,
      },
      hosts: {
        [latestHandled.id]: null,
        [earlierHandled.id]: null,
        [earlierSuperseded.id]: null,
        [earlierText.id]: null,
        [earlierOption.id]: null,
        [earlierDone.id]: null,
        [earlierApproved.id]: null,
        [earlierDeclined.id]: null,
        [senderOption.id]: null,
        [senderDeclined.id]: null,
      },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    // Earlier is collapsed by default; expand it before verifying history entries.
    fireEvent.click(screen.getByRole('button', { name: /earlier/i }))
    await settle()

    // Earlier section: must NOT show auto-settled archive labels as "You: ...".
    expect(screen.queryByText(/You: Handled in session/i)).toBeNull()
    expect(screen.queryByText(/You: Superseded/i)).toBeNull()

    // Earlier section: real user answers ARE shown.
    expect(screen.getByText('You: Ship it')).toBeTruthy()
    expect(screen.getByText('You: Keep weekly grid')).toBeTruthy()
    expect(screen.getByText('You: Done')).toBeTruthy()
    expect(screen.getByText('You: Approved')).toBeTruthy()
    expect(screen.getByText('You: Declined')).toBeTruthy()

    // Sidebar list row for the auto-settled latest item shows the message headline, not "You: ...".
    const firstRow = document.querySelector('[data-inbox-sender="local:session:running"]')
    expect(firstRow?.textContent).toContain('Weekly grid finished')
    expect(firstRow?.textContent).not.toContain('Handled in session')
  })

  it('legacy host (no muted field): hides Mute option, remove falls back to archive, rest works', async () => {
    const LEGACY_HOST = 'legacy-box'
    const legacyItem = makeItem({
      id: 'leg-1',
      sessionId: `${LEGACY_HOST}:s-leg`,
      sender: { kind: 'session', id: 's-leg' },
      title: 'Legacy host report',
      unread: false,
      status: 'open',
      createdAt: 4_000,
    })

    const calls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = []
    const mockRequest = vi.fn(
      async (hostId: string, method: string, params?: Record<string, unknown>) => {
        calls.push({ hostId, method, params: params ?? {} })
        if (method === 'agentInbox.list') {
          // Legacy host omits `muted` in agentInbox.list result.
          return { items: [legacyItem] }
        }
        if (method === 'agentInbox.archive') {
          return {
            item: {
              ...legacyItem,
              status: 'done',
              unread: false,
              done: { answer: 'archive', at: 4_500, label: 'Archived', outcome: 'Archived' },
            },
          }
        }
        if (method === 'agentInbox.reopen') {
          return { item: { ...legacyItem, status: 'open', done: undefined } }
        }
        return {}
      },
    )
    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['hosts'] = { request: mockRequest }

    try {
      await useAgentInboxStore.getState().load(LEGACY_HOST)
      expect(useAgentInboxStore.getState().supportsV2ByHost[LEGACY_HOST]).toBe(false)

      render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // Message displays normally.
      expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Legacy host report')

      // "..." menu hides mute control on legacy hosts, keeps "Mark as unread" and "Remove from Inbox".
      fireEvent.click(screen.getByRole('button', { name: 'More' }))
      await settle()
      expect(screen.queryByText('Mute notifications')).toBeNull()
      expect(screen.getByText('Mark as unread')).toBeTruthy()
      fireEvent.click(screen.getByText('Remove from Inbox'))
      await settle()

      // Fell back to agentInbox.archive (NOT agentInbox.removeSender).
      expect(calls.some((c) => c.method === 'agentInbox.removeSender')).toBe(false)
      expect(calls.some((c) => c.hostId === LEGACY_HOST && c.method === 'agentInbox.archive')).toBe(
        true,
      )
      // Item is now archived and hidden from Inbox.
      expect(
        sharedAgentInbox.isArchivedInboxItem(useAgentInboxStore.getState().byId['leg-1']!),
      ).toBe(true)
    } finally {
      delete kettuTarget['hosts']
    }
  })

  it('item 15: isolates reply drafts and busy state per sender, and restores failed sends to the original sender', async () => {
    const itemA = makeItem({
      id: 'draft-a',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      title: 'Sender A message',
      createdAt: 2_000,
      unread: false,
    })
    const itemB = makeItem({
      id: 'draft-b',
      sessionId: 'finished',
      sender: { kind: 'session', id: 'finished' },
      title: 'Sender B message',
      createdAt: 1_000,
      unread: false,
    })
    useAgentInboxStore.setState({
      byId: { [itemA.id]: itemA, [itemB.id]: itemB },
      hosts: { [itemA.id]: null, [itemB.id]: null },
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    let rejectA!: (err: Error) => void
    vi.spyOn(useAgentInboxStore.getState(), 'answer').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectA = reject
        }),
    )

    const keyA = inboxSenderHostKey(null, { kind: 'session', id: 'running' })
    const keyB = inboxSenderHostKey(null, { kind: 'session', id: 'finished' })

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    // 1) Type in A -> switch to B (input is empty) -> switch back to A (draft preserved).
    let input = screen.getByPlaceholderText('Reply') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Draft for A' } })
    expect(input.value).toBe('Draft for A')

    act(() => useInboxUiStore.getState().selectSender(keyB))
    await settle()
    input = screen.getByPlaceholderText('Reply') as HTMLInputElement
    expect(input.value).toBe('')

    act(() => useInboxUiStore.getState().selectSender(keyA))
    await settle()
    input = screen.getByPlaceholderText('Reply') as HTMLInputElement
    expect(input.value).toBe('Draft for A')

    // 2) Send in A -> while in-flight, switch to B (B is NOT busy, type draft in B) ->
    //    A fails -> failed text restores to A, B is untouched!
    fireEvent.keyDown(input, { key: 'Enter' })
    await settle()
    expect(input.disabled).toBe(true)

    act(() => useInboxUiStore.getState().selectSender(keyB))
    await settle()
    input = screen.getByPlaceholderText('Reply') as HTMLInputElement
    expect(input.disabled).toBe(false)
    fireEvent.change(input, { target: { value: 'Draft for B' } })
    expect(input.value).toBe('Draft for B')

    await act(async () => {
      rejectA(new Error('Send A failed'))
      await Promise.resolve()
    })
    await settle()

    // B's input must still hold B's draft, untouched by A's failure!
    expect((screen.getByPlaceholderText('Reply') as HTMLInputElement).value).toBe('Draft for B')

    // Switching back to A shows A's restored failed text, no optimistic bubble, and not busy.
    act(() => useInboxUiStore.getState().selectSender(keyA))
    await settle()
    input = screen.getByPlaceholderText('Reply') as HTMLInputElement
    expect(input.value).toBe('Draft for A')
    expect(input.disabled).toBe(false)
    expect(document.querySelector('.k-ib-mine__bubble')).toBeNull()
  })

  it('#12951: marking a hand-off Done leaves a separate due reminder in the same chat visible and pending', async () => {
    const handOff = makeItem({
      id: 'ho-proofread',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Proofread',
      context: 'Check the intro copy before publishing.',
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: false,
      status: 'open',
    })
    const dueReminder: SessionReminder = {
      id: 'rem-printer',
      sessionId: 'running',
      at: 2_000,
      dueAt: 2_000,
      note: 'Call the printer',
      setAt: 500,
      updatedAt: 2_000,
      status: 'due',
    }

    const projected = buildInboxSenders({
      byId: { [handOff.id]: handOff },
      hosts: { [handOff.id]: null },
      supportsV2ByHost: { local: true },
      sessionsById: useSessionsStore.getState().byId,
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: { [dueReminder.id]: dueReminder },
      now: 3_000,
    })
    expect(projected.senders).toHaveLength(1)
    expect(projected.senders[0]!.latestAt).toBe(2_000)
    expect(projected.senders[0]!.headline).toBe('Call the printer')
    expect(projected.senders[0]!.hasHandOff).toBe(true)

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const mockRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params: params ?? {} })
      if (method === 'agentInbox.answer') {
        const answer = params?.answer as sharedAgentInbox.AgentInboxAnswer
        const label = typeof params?.label === 'string' ? params.label : undefined
        return {
          item: {
            ...handOff,
            status: 'done',
            unread: false,
            updatedAt: 3_000,
            done: { answer, at: 3_000, label: label ?? 'Done', outcome: 'Sent follow-up' },
          },
        }
      }
      if (method === 'reminders.complete') {
        return {
          reminder: {
            ...dueReminder,
            status: 'done',
            doneAt: 3_100,
            how: params?.how ?? 'done',
            updatedAt: 3_100,
          },
        }
      }
      return {}
    })

    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['agents'] = { request: mockRequest }
    try {
      useAgentInboxStore.setState({
        byId: { [handOff.id]: handOff },
        hosts: { [handOff.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useRemindersStore.setState({
        byId: { [dueReminder.id]: dueReminder },
        openBySession: { [dueReminder.sessionId]: dueReminder },
      })

      render(
        <TooltipProvider>
          <InboxSenderList variant="activity" />
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // Both the message hand-off ("Proofread") and the separate reminder ("Call the printer") are visible.
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Proofread')
      const reminderSection = document.querySelector('[data-kettu-region="inbox-reminder"]')
      expect(reminderSection?.textContent).toContain('Call the printer')
      expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Snooze reminder' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Mark reminder done' })).toBeTruthy()

      // Clicking Done for "Proofread" queues a 6s undo commit for ONLY the hand-off,
      // stays on this sender because the reminder is still pending, and never completes the reminder.
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))
      await settle()
      expect(calls.filter((c) => c.method === 'agentInbox.answer')).toHaveLength(0)

      await act(async () => {
        await useInboxUiStore.getState().flushPendingCommit()
      })
      await settle()

      expect(calls.filter((c) => c.method === 'agentInbox.answer')).toHaveLength(1)
      expect(calls.find((c) => c.method === 'agentInbox.answer')?.params).toMatchObject({
        id: 'ho-proofread',
        answer: 'approve',
      })
      expect(calls.some((c) => c.method === 'reminders.complete')).toBe(false)
      expect(useRemindersStore.getState().byId['rem-printer']?.status).toBe('due')

      // Reminder stays visible & actionable; sidebar keeps the sender in To do showing the pending reminder.
      expect(document.querySelector('[data-kettu-region="inbox-reminder"]')).toBeTruthy()
      const row = document.querySelector('[data-inbox-sender="local:session:running"]')
      expect(row?.textContent).toContain('Call the printer')
      expect(row?.hasAttribute('data-wait')).toBe(true)

      // Now explicitly marking the reminder done completes ONLY the reminder.
      fireEvent.click(screen.getByRole('button', { name: 'Mark reminder done' }))
      await settle()

      expect(calls.filter((c) => c.method === 'reminders.complete')).toHaveLength(1)
      expect(calls.find((c) => c.method === 'reminders.complete')?.params).toEqual({
        sessionId: 'running',
        id: 'rem-printer',
        how: 'done',
      })
      expect(calls.filter((c) => c.method === 'agentInbox.answer')).toHaveLength(1)
      expect(useRemindersStore.getState().byId['rem-printer']?.status).toBe('done')
      expect(document.querySelector('[data-kettu-region="inbox-reminder"]')).toBeNull()
    } finally {
      delete kettuTarget['agents']
    }
  })

  it('#12951: snoozing or completing a reminder first, or replying to an open message, keeps the other action independent', async () => {
    const handOff = makeItem({
      id: 'ho-independent',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Confirm release notes',
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: false,
      status: 'open',
    })
    const dueReminder: SessionReminder = {
      id: 'rem-independent',
      sessionId: 'running',
      at: 2_000,
      dueAt: 2_000,
      note: 'Call the printer',
      setAt: 500,
      updatedAt: 2_000,
      status: 'due',
    }

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const mockRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params: params ?? {} })
      if (method === 'agentInbox.answer') {
        const answer = params?.answer as sharedAgentInbox.AgentInboxAnswer
        return {
          item: {
            ...handOff,
            status: 'done',
            unread: false,
            updatedAt: 3_000,
            done: { answer, at: 3_000, label: 'Replied', outcome: 'Sent follow-up' },
          },
        }
      }
      if (method === 'reminders.complete') {
        return {
          reminder: {
            ...dueReminder,
            status: 'done',
            doneAt: 3_100,
            how: params?.how ?? 'done',
            updatedAt: 3_100,
          },
        }
      }
      return {}
    })

    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['agents'] = { request: mockRequest }
    try {
      useAgentInboxStore.setState({
        byId: { [handOff.id]: handOff },
        hosts: { [handOff.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useRemindersStore.setState({
        byId: { [dueReminder.id]: dueReminder },
        openBySession: { [dueReminder.sessionId]: dueReminder },
      })

      const { unmount } = render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // Clicking Snooze opens the reminder time menu without answering the hand-off.
      fireEvent.click(screen.getByRole('button', { name: 'Snooze reminder' }))
      await settle()
      expect(useTimeAsk.getState().menu).not.toBeNull()
      expect(calls.some((c) => c.method === 'agentInbox.answer')).toBe(false)
      useTimeAsk.setState({ menu: null, custom: null })

      // Replying to the open hand-off queues a 6s commit and must NOT auto-complete the separate due reminder.
      const input = screen.getByPlaceholderText('Reply') as HTMLInputElement
      fireEvent.change(input, { target: { value: 'Looks good to ship' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await act(async () => {
        await useInboxUiStore.getState().flushPendingCommit()
      })
      await settle()
      expect(calls.filter((c) => c.method === 'agentInbox.answer')).toHaveLength(1)
      expect(calls.some((c) => c.method === 'reminders.complete')).toBe(false)
      expect(useRemindersStore.getState().byId['rem-independent']?.status).toBe('due')
      unmount()

      // Fresh mount: completing the reminder FIRST must leave the hand-off open.
      calls.length = 0
      inboxUndoQueue.clearForTest()
      useInboxUiStore.setState({
        sentReplies: {},
        drafts: {},
        optimisticCommits: [],
        undoBanner: null,
        busyBySender: {},
      })
      useAgentInboxStore.setState({
        byId: { [handOff.id]: handOff },
        hosts: { [handOff.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useRemindersStore.setState({
        byId: { [dueReminder.id]: dueReminder },
        openBySession: { [dueReminder.sessionId]: dueReminder },
      })

      render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      fireEvent.click(screen.getByRole('button', { name: 'Mark reminder done' }))
      await settle()
      expect(calls.filter((c) => c.method === 'reminders.complete')).toHaveLength(1)
      expect(calls.some((c) => c.method === 'agentInbox.answer')).toBe(false)
      expect(useAgentInboxStore.getState().byId[handOff.id]?.status).toBe('open')
      expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
    } finally {
      delete kettuTarget['agents']
    }
  })

  it('#12952: replies of 161 and 4,000 characters omit overlong wire labels and succeed while preserving full text', async () => {
    const report161 = makeItem({
      id: 'rep-161',
      sessionId: 'running',
      sender: { kind: 'session', id: 'running' },
      kind: 'report',
      renderKind: 'report',
      title: 'First completion report',
      createdAt: 2_000,
      unread: false,
      status: 'open',
    })
    const report4000 = makeItem({
      id: 'rep-4000',
      sessionId: 'finished',
      sender: { kind: 'session', id: 'finished' },
      kind: 'report',
      renderKind: 'report',
      title: 'Second completion report',
      createdAt: 1_000,
      unread: false,
      status: 'open',
    })

    const captured: Array<{ id: string; answer: unknown; label?: unknown }> = []
    const mockRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'agentInbox.answer') return {}
      const id = String(params?.id ?? '')
      const checked = sharedAgentInbox.validateAgentInboxAnswer(params?.answer)
      if (!checked.ok) throw new Error(checked.error)
      if (params?.label !== undefined) {
        if (
          typeof params.label !== 'string' ||
          params.label.length === 0 ||
          params.label.length > sharedAgentInbox.AGENT_INBOX_LIMITS.maxLabelChars
        ) {
          throw new Error(
            `label must be at most ${sharedAgentInbox.AGENT_INBOX_LIMITS.maxLabelChars} characters`,
          )
        }
      }
      captured.push({ id, answer: checked.value, label: params?.label })
      const current = useAgentInboxStore.getState().byId[id]!
      const label =
        (typeof params?.label === 'string' && params.label.trim()) ||
        sharedAgentInbox.defaultAgentInboxAnswerLabel(current, checked.value)
      return {
        item: {
          ...current,
          status: 'done',
          unread: false,
          updatedAt: Date.now(),
          done: { answer: checked.value, at: Date.now(), label, outcome: 'Sent follow-up' },
        },
      }
    })

    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['agents'] = { request: mockRequest }
    try {
      useAgentInboxStore.setState({
        byId: { [report161.id]: report161, [report4000.id]: report4000 },
        hosts: { [report161.id]: null, [report4000.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })

      render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // 1) 161-character reply passes validation, keeps full text in answer & bubble, and clears draft.
      const reply161 = 'a'.repeat(161)
      let input = screen.getByPlaceholderText('Reply') as HTMLInputElement
      fireEvent.change(input, { target: { value: reply161 } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await settle()

      expect(captured).toHaveLength(1)
      expect(captured[0]).toEqual({
        id: 'rep-161',
        answer: { text: reply161 },
        label: undefined,
      })
      expect(input.value).toBe('')
      expect(document.querySelector('.k-ib-mine__bubble')?.textContent).toBe(reply161)
      expect(
        (useAgentInboxStore.getState().byId['rep-161']?.done?.label ?? '').length,
      ).toBeLessThanOrEqual(sharedAgentInbox.AGENT_INBOX_LIMITS.maxLabelChars)

      // 2) 4,000-character reply (the full supported limit) also succeeds without failing label checks.
      const secondKey = inboxSenderHostKey(null, { kind: 'session', id: 'finished' })
      act(() => useInboxUiStore.getState().selectSender(secondKey))
      await settle()

      const reply4000 = 'b'.repeat(sharedAgentInbox.AGENT_INBOX_LIMITS.maxAnswerTextChars)
      input = screen.getByPlaceholderText('Reply') as HTMLInputElement
      fireEvent.change(input, { target: { value: reply4000 } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await settle()

      expect(captured).toHaveLength(2)
      expect(captured[1]).toEqual({
        id: 'rep-4000',
        answer: { text: reply4000 },
        label: undefined,
      })
      expect(input.value).toBe('')
      expect(document.querySelector('.k-ib-mine__bubble')?.textContent).toBe(reply4000)

      // 3) Defensive store safeguard: an explicit overlong label passed to store.answer is bounded <= 160 chars.
      const extraReport = makeItem({
        id: 'rep-store-bound',
        sessionId: 'running',
        kind: 'report',
        renderKind: 'report',
        status: 'open',
      })
      useAgentInboxStore.setState((s) => ({
        byId: { ...s.byId, [extraReport.id]: extraReport },
        hosts: { ...s.hosts, [extraReport.id]: null },
      }))
      await useAgentInboxStore.getState().answer(extraReport.id, { text: 'short' }, 'z'.repeat(250))
      expect(captured).toHaveLength(3)
      expect(typeof captured[2]!.label).toBe('string')
      expect((captured[2]!.label as string).length).toBeLessThanOrEqual(
        sharedAgentInbox.AGENT_INBOX_LIMITS.maxLabelChars,
      )
    } finally {
      delete kettuTarget['agents']
    }
  })

  it('#12953: keeping a recommended default_chosen option without a note confirms silently, while non-default or typed note still notifies', async () => {
    const makeDefaultChosen = (id: string, sessionId: string, createdAt: number) =>
      makeItem({
        id,
        sessionId,
        sender: { kind: 'session', id: sessionId },
        kind: 'default_chosen',
        renderKind: 'pick',
        title: 'Proceeded with default layout',
        createdAt,
        updatedAt: createdAt,
        unread: false,
        status: 'open',
        options: [
          { id: 'keep', title: 'Keep layout', recommended: true },
          { id: 'change', title: 'Change layout' },
        ],
      })

    const itemKeep = makeDefaultChosen('dc-keep', 'finished', 3_000)
    const itemChange = makeDefaultChosen('dc-change', 'waiting', 2_000)
    const itemKeepWithNote = makeDefaultChosen('dc-note', 'running', 1_000)

    const delivered: Array<{
      id: string
      answer: sharedAgentInbox.AgentInboxAnswer
      label?: string
    }> = []
    const mockRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'agentInbox.answer') return {}
      const id = String(params?.id ?? '')
      const checked = sharedAgentInbox.validateAgentInboxAnswer(params?.answer)
      if (!checked.ok) throw new Error(checked.error)
      const label = typeof params?.label === 'string' ? params.label : undefined
      delivered.push({ id, answer: checked.value, label })
      const current = useAgentInboxStore.getState().byId[id]!
      const notify = sharedAgentInbox.shouldNotifySessionOnInboxAnswer(current, checked.value)
      return {
        item: {
          ...current,
          status: 'done',
          unread: false,
          updatedAt: Date.now(),
          done: {
            answer: checked.value,
            at: Date.now(),
            label: label ?? sharedAgentInbox.defaultAgentInboxAnswerLabel(current, checked.value),
            outcome: notify ? 'Sent follow-up to session' : 'Kept the default',
          },
        },
      }
    })

    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['agents'] = { request: mockRequest }
    try {
      useAgentInboxStore.setState({
        byId: {
          [itemKeep.id]: itemKeep,
          [itemChange.id]: itemChange,
          [itemKeepWithNote.id]: itemKeepWithNote,
        },
        hosts: {
          [itemKeep.id]: null,
          [itemChange.id]: null,
          [itemKeepWithNote.id]: null,
        },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })

      render(
        <TooltipProvider>
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // 1) v2 default_chosen renders side-by-side Chosen/Alternative cards and only offers the
      //    switch chip (no unnecessary "Keep" chip); store contract still confirms keep silently.
      expect(document.querySelector('[data-kettu-region="inbox-chosen"]')?.textContent).toContain(
        'Keep layout',
      )
      expect(document.querySelector('[data-kettu-region="inbox-chosen"]')?.textContent).toContain(
        'Change layout',
      )
      expect(screen.queryByRole('button', { name: 'Keep layout' })).toBeNull()

      await useAgentInboxStore.getState().answer(itemKeep.id, { option: 'keep' }, 'Keep layout')
      await settle()

      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toEqual({
        id: 'dc-keep',
        answer: { option: 'keep' },
        label: 'Keep layout',
      })
      expect(
        sharedAgentInbox.shouldNotifySessionOnInboxAnswer(itemKeep, delivered[0]!.answer),
      ).toBe(false)
      expect(useAgentInboxStore.getState().byId['dc-keep']?.done?.outcome).toBe('Kept the default')

      // 2) Clicking the alternative switch chip with EMPTY reply field sends { option: 'change' }
      //    (NO bogus note), stays in place, and wakes the session.
      const changeKey = inboxSenderHostKey(null, { kind: 'session', id: 'waiting' })
      act(() => useInboxUiStore.getState().selectSender(changeKey))
      await settle()

      fireEvent.click(screen.getByRole('button', { name: 'Switch to "Change layout"' }))
      await settle()

      expect(delivered).toHaveLength(2)
      expect(delivered[1]).toEqual({
        id: 'dc-change',
        answer: { option: 'change' },
        label: 'Switch to "Change layout"',
      })
      expect(
        sharedAgentInbox.shouldNotifySessionOnInboxAnswer(itemChange, delivered[1]!.answer),
      ).toBe(true)
      const changePrompt = sharedAgentInbox.formatAgentInboxFollowUpPrompt(
        itemChange,
        delivered[1]!.answer,
      )
      expect(changePrompt).not.toContain('User note:')
      expect(document.querySelector('.k-ib-mine__bubble')?.textContent).toBe(
        'Switch to "Change layout"',
      )
      expect(document.querySelector('.k-ib-mine__status')).toBeTruthy()

      // 3) Recommended option with a typed note still includes user's note and wakes the session.
      const noteKey = inboxSenderHostKey(null, { kind: 'session', id: 'running' })
      act(() => useInboxUiStore.getState().selectSender(noteKey))
      await settle()

      const input = screen.getByPlaceholderText('Reply') as HTMLInputElement
      fireEvent.change(input, { target: { value: 'Increase card spacing' } })
      fireEvent.click(screen.getByRole('button', { name: 'Switch to "Change layout"' }))
      await settle()

      expect(delivered).toHaveLength(3)
      expect(delivered[2]).toEqual({
        id: 'dc-note',
        answer: { option: 'change', text: 'Increase card spacing' },
        label: 'Switch to "Change layout"',
      })
      expect(
        sharedAgentInbox.shouldNotifySessionOnInboxAnswer(itemKeepWithNote, delivered[2]!.answer),
      ).toBe(true)
      const notePrompt = sharedAgentInbox.formatAgentInboxFollowUpPrompt(
        itemKeepWithNote,
        delivered[2]!.answer,
      )
      expect(notePrompt).toContain('User note: Increase card spacing')
    } finally {
      delete kettuTarget['agents']
    }
  })

  it('useInboxBadge ignores unrelated session and routine updates without recomputing or re-rendering', async () => {
    const item = makeItem({
      id: 'badge-ho-1',
      sessionId: 'running',
      kind: 'hand_off',
      renderKind: 'question',
      unread: true,
    })
    useAgentInboxStore.setState({
      byId: { [item.id]: item },
      hosts: { [item.id]: null },
      mutedByHost: {},
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })

    let renders = 0
    function BadgeOnly() {
      renders += 1
      const badge = useInboxBadge()
      return <span data-testid="badge-counts">{`${badge.handOffs}:${badge.unread}`}</span>
    }

    render(<BadgeOnly />)
    await settle()
    expect(screen.getByTestId('badge-counts').textContent).toBe('1:0')

    const rendersAfterMount = renders
    const computesAfterMount = _getInboxBadgeComputeCountForTests()

    // Simulate 30 streaming ticks on an unrelated session and a watched session's non-badge fields.
    const existingSessions = useSessionsStore.getState().byId
    const baseRunning = existingSessions['running']!
    const baseWaiting = existingSessions['waiting']!
    act(() => {
      for (let i = 0; i < 30; i++) {
        useSessionsStore.setState({
          byId: {
            ...useSessionsStore.getState().byId,
            waiting: { ...baseWaiting, title: `Streaming tick ${i}`, updatedAt: i + 1 },
            running: { ...baseRunning, title: `Active title ${i}`, updatedAt: i + 1 },
          },
        })
      }
      useRoutinesStore.setState({
        byId: {
          'routine-unrelated': {
            id: 'routine-unrelated',
            name: 'Nightly',
          } as RoutineView,
        },
      })
    })
    await settle()

    expect(renders).toBe(rendersAfterMount)
    expect(_getInboxBadgeComputeCountForTests()).toBe(computesAfterMount)
    expect(screen.getByTestId('badge-counts').textContent).toBe('1:0')

    // Archiving the referenced session immediately updates the badge.
    act(() => {
      useSessionsStore.setState({
        byId: {
          ...useSessionsStore.getState().byId,
          running: { ...baseRunning, archivedAt: Date.now() },
        },
      })
    })
    await settle()
    expect(screen.getByTestId('badge-counts').textContent).toBe('0:0')

    // Parity check between computeInboxBadge and buildInboxSenders across mixed items.
    const parityInput = {
      byId: {
        a: makeItem({ id: 'a', sessionId: 'waiting', kind: 'hand_off', unread: true }),
        b: makeItem({ id: 'b', sessionId: 'other', kind: 'report', unread: true }),
        c: makeItem({
          id: 'c',
          sessionId: 'muted-s',
          kind: 'hand_off',
          unread: true,
          sender: { kind: 'session', id: 'muted-s' },
        }),
      },
      hosts: { a: null, b: null, c: null },
      mutedByHost: { local: [{ kind: 'session' as const, id: 'muted-s' }] },
      sessionsById: useSessionsStore.getState().byId,
      botsById: useBotsStore.getState().byId,
      botRequestsById: useBotsStore.getState().requestsById,
      routinesById: useRoutinesStore.getState().byId,
      tasksById: {},
      remindersById: {},
      now: Date.now(),
    }
    expect(computeInboxBadge(parityInput).badge).toEqual(buildInboxSenders(parityInput).badge)
  })

  it('#14146: mounted Inbox does not auto-read background Bot arrivals until user interacts inside Inbox', async () => {
    const bot = useBotsStore.getState().byId['release-bot']!
    const mainId = bot.mainSessionId ?? 'bot-main-14146'
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        [mainId]: {
          ...s.byId['finished']!,
          id: mainId,
          origin: 'bot_main',
          bot: { botId: bot.id, botName: bot.name, role: 'main' },
          attention: 'none',
        },
      },
    }))
    useAgentInboxStore.setState({
      byId: {},
      hosts: {},
      supportsV2ByHost: { local: true, 'remote-1': true },
      loadedHosts: { local: true, 'remote-1': true },
      loaded: true,
    })
    useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const markReadSpy = vi
      .spyOn(useAgentInboxStore.getState(), 'markRead')
      .mockImplementation(async (id, unread = false) => {
        useAgentInboxStore.setState((s) => ({
          byId: {
            ...s.byId,
            [id]: { ...s.byId[id]!, unread, updatedAt: s.byId[id]!.updatedAt + 10 },
          },
        }))
      })

    const { container } = render(
      <TooltipProvider>
        <InboxPage embedded />
      </TooltipProvider>,
    )
    await settle()

    // Bot turn finishes in background and emits an asynchronous completion report while Inbox is mounted.
    const arrived = makeItem({
      id: 'bot-bg-report-1',
      sessionId: mainId,
      botId: bot.id,
      sender: { kind: 'bot', id: bot.id },
      kind: 'report',
      renderKind: 'report',
      title: 'Deployment verification finished',
      unread: true,
    })
    act(() => {
      useBotsStore.setState((s) => ({
        byId: { ...s.byId, [bot.id]: { ...bot, unread: true } },
      }))
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [mainId]: { ...s.byId[mainId]!, attention: 'unread' },
        },
      }))
      useAgentInboxStore.setState((s) => ({
        ...s,
        byId: { [arrived.id]: arrived },
        hosts: { [arrived.id]: null },
      }))
    })
    await settle()

    // Must not clear Bot/session unread or expose inboxBotId before user interacts with Inbox.
    expect(markReadSpy).not.toHaveBeenCalled()
    expect(useSessionsStore.getState().byId[mainId]?.attention).toBe('unread')
    expect(useViewStore.getState().inboxBotId).toBeNull()

    // Clicking inside the sidebar Activity panel, pressing Shift/unrelated keys on body,
    // typing 'r' or ArrowDown in an unrelated input outside Inbox, or disconnecting an unrelated
    // remote host must NOT trigger Inbox auto-read.
    const fakeActivity = document.createElement('div')
    fakeActivity.setAttribute('data-sidebar-activity-view', '')
    const outsideInput = document.createElement('input')
    const fakeMenu = document.createElement('div')
    fakeMenu.setAttribute('role', 'menu')
    const menuItem = document.createElement('button')
    fakeMenu.append(menuItem)
    const fakeDialog = document.createElement('div')
    fakeDialog.setAttribute('role', 'dialog')
    const customControl = document.createElement('button')
    customControl.addEventListener('keydown', (e) => e.preventDefault())
    document.body.append(fakeActivity, outsideInput, fakeMenu, fakeDialog, customControl)
    fireEvent.pointerDown(fakeActivity)
    fireEvent.keyDown(document.body, { key: 'Shift' })
    fireEvent.keyDown(document.body, { key: 'x' })
    fireEvent.keyDown(outsideInput, { key: 'r' })
    fireEvent.keyDown(outsideInput, { key: 'ArrowDown' })
    fireEvent.keyDown(menuItem, { key: 'ArrowDown' })
    fireEvent.keyDown(fakeDialog, { key: 'r' })
    fireEvent.keyDown(customControl, { key: 'ArrowDown' })
    act(() => useAgentInboxStore.getState().hostClosed('remote-1'))
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()
    expect(useViewStore.getState().inboxBotId).toBeNull()
    fakeActivity.remove()
    outsideInput.remove()
    fakeMenu.remove()
    fakeDialog.remove()
    customControl.remove()

    const sheet = container.querySelector('.k-ib-sheet')!
    // Clicking a portaled menu/dialog inside the Inbox sheet or sending an IME composition key
    // (`keyCode: 229`) must NOT acknowledge background arrivals.
    const innerMenu = document.createElement('div')
    innerMenu.setAttribute('role', 'menu')
    const innerMenuBtn = document.createElement('button')
    innerMenu.append(innerMenuBtn)
    sheet.append(innerMenu)
    fireEvent.pointerDown(innerMenuBtn)
    fireEvent.click(innerMenuBtn)
    fireEvent.keyDown(document.body, { key: 'r', keyCode: 229 })
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()
    expect(useViewStore.getState().inboxBotId).toBeNull()
    innerMenu.remove()

    // First click directly into an unfocused visible Inbox window (`isWindowUnfocused() === true`
    // and `document.hasFocus() === false` when capture-phase `pointerdown` fires, before focus
    // settles) acknowledges and marks the item + session read once focus settles, without needing
    // a second click.
    setWindowBlurred(true)
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    fireEvent.pointerDown(sheet)
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()
    act(() => {
      focusSpy.mockReturnValue(true)
      setWindowBlurred(false)
      window.dispatchEvent(new Event('focus'))
    })
    await settle()
    expect(useViewStore.getState().inboxBotId).toBe(bot.id)
    expect(markReadSpy).toHaveBeenCalledWith('bot-bg-report-1', false)

    // Reposting new unread content under the same item ID in the background stays unread
    // until another explicit Inbox interaction (such as ArrowDown navigation).
    markReadSpy.mockClear()
    act(() => {
      useAgentInboxStore.setState((s) => ({
        ...s,
        byId: {
          ...s.byId,
          [arrived.id]: {
            ...arrived,
            title: 'Deployment verification updated',
            unread: true,
            updatedAt: arrived.updatedAt + 5_000,
          },
        },
      }))
    })
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()
    expect(useViewStore.getState().inboxBotId).toBeNull()

    // Seed a quiet local twin Bot report before acknowledging via ArrowDown so `local-twin-1` is in
    // `ack.items` while `twin-bot` itself is NOT in `ack.bots` (since `unread: false`).
    const twinId = 'twin-bot'
    const twinMainId = 'twin-main'
    const localTwinReport = makeItem({
      id: 'local-twin-1',
      sessionId: twinMainId,
      botId: twinId,
      sender: { kind: 'bot', id: twinId },
      kind: 'report',
      renderKind: 'report',
      title: 'Local twin prior report',
      unread: false,
      createdAt: 1_500,
      updatedAt: 1_500,
    })
    act(() => {
      useBotsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [twinId]: {
            ...bot,
            id: twinId,
            name: 'Twin Bot',
            mainSessionId: twinMainId,
            unread: false,
          },
        },
      }))
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [twinMainId]: {
            ...s.byId[mainId]!,
            id: twinMainId,
            bot: { botId: twinId, botName: 'Twin Bot', role: 'main' },
            attention: 'none',
          },
        },
      }))
      useAgentInboxStore.setState((s) => ({
        ...s,
        byId: { ...s.byId, [localTwinReport.id]: localTwinReport },
        hosts: { ...s.hosts, [localTwinReport.id]: null },
      }))
    })

    fireEvent.keyDown(document.body, { key: 'r' })
    await settle()
    expect(markReadSpy).toHaveBeenCalledWith('bot-bg-report-1', false)
    expect(useViewStore.getState().inboxBotId).toBe(bot.id)

    // Pre-mount report from a remote host whose Bot/session and Inbox list finish loading after mount
    // seeds both the report revision and its unread host-scoped sender IDs (without aliasing raw IDs),
    // while read senders seeded on host load stay unacknowledged for later unread transitions.
    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['hosts'] = { request: vi.fn(async () => ({})) }
    try {
      markReadSpy.mockClear()
      const remoteTwinBotId = botKey(REMOTE_HOST, twinId)
      const remoteMainId = sessionKey(REMOTE_HOST, 'ops-main')
      const remoteReadBotId = botKey(REMOTE_HOST, 'quiet-bot')
      const remoteReadMainId = sessionKey(REMOTE_HOST, 'quiet-main')
      const preMountRemote = makeItem({
        id: 'remote-pre-1',
        sessionId: 'ops-main',
        botId: undefined,
        sender: { kind: 'bot', id: twinId },
        kind: 'report',
        renderKind: 'report',
        title: 'Pre-existing remote report',
        unread: true,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      const preMountReadRemote = makeItem({
        id: 'remote-pre-read-1',
        sessionId: 'quiet-main',
        botId: undefined,
        sender: { kind: 'bot', id: 'quiet-bot' },
        kind: 'report',
        renderKind: 'report',
        title: 'Previously read remote report',
        unread: false,
        createdAt: 900,
        updatedAt: 900,
      })
      kettuTarget['hosts'] = {
        request: vi.fn(async (h: string, method: string) => {
          if (h === REMOTE_HOST && method === 'agentInbox.list') {
            return { items: [preMountRemote, preMountReadRemote], muted: [], now: Date.now() }
          }
          if (method === 'agentInbox.markRead') {
            return { item: { ...preMountRemote, sessionId: remoteMainId, unread: false } }
          }
          return {}
        }),
      }
      act(() => {
        // Flip local `twinId` unread in background right before `REMOTE_HOST` loads; remote Bot
        // sharing raw `twinId` must NOT acknowledge the local `twinId` Bot.
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [twinId]: { ...s.byId[twinId]!, unread: true },
            [remoteTwinBotId]: {
              ...bot,
              id: remoteTwinBotId,
              mainSessionId: remoteMainId,
              unread: true,
            },
            [remoteReadBotId]: {
              ...bot,
              id: remoteReadBotId,
              mainSessionId: remoteReadMainId,
              unread: false,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST]: true },
        }))
        useSessionsStore.getState().setAll(
          [
            {
              ...useSessionsStore.getState().byId[mainId]!,
              id: remoteMainId,
              bot: { botId: twinId, botName: 'Remote Twin Bot', role: 'main' },
              attention: 'unread',
            },
            {
              ...useSessionsStore.getState().byId[mainId]!,
              id: remoteReadMainId,
              bot: { botId: 'quiet-bot', botName: 'Quiet Bot', role: 'main' },
              attention: 'none',
            },
          ],
          REMOTE_HOST,
        )
      })
      await act(async () => {
        await useAgentInboxStore.getState().load(REMOTE_HOST)
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST, { kind: 'bot', id: twinId }))
      })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('remote-pre-1', false)
      expect(useViewStore.getState().inboxBotId).toBe(remoteTwinBotId)
      expect(useSessionsStore.getState().byId[remoteMainId]?.attention).toBe('none')

      // Selecting the local `twinId` Bot (which turned unread in background) must NOT expose
      // `inboxBotId`, proving remote host load did not leak raw `twinId` into `ack.bots`.
      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(null, { kind: 'bot', id: twinId }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      // Select the seeded read remote Bot: test session-only unread transition separately from Bot transition.
      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST, { kind: 'bot', id: 'quiet-bot' }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(remoteReadBotId)

      act(() => {
        useSessionsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [remoteReadMainId]: { ...s.byId[remoteReadMainId]!, attention: 'unread' },
          },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()
      expect(useSessionsStore.getState().byId[remoteReadMainId]?.attention).toBe('unread')

      act(() => {
        useSessionsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [remoteReadMainId]: { ...s.byId[remoteReadMainId]!, attention: 'none' },
          },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(remoteReadBotId)

      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [remoteReadBotId]: { ...s.byId[remoteReadBotId]!, unread: true },
          },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      // Once an acknowledged unread session/Bot clears to read, its acknowledgement expires so a
      // subsequent unread transition (without a report revision change) stays unacknowledged.
      act(() => {
        useBotsStore.setState((s) => ({
          byId: { ...s.byId, [remoteTwinBotId]: { ...s.byId[remoteTwinBotId]!, unread: false } },
        }))
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST, { kind: 'bot', id: twinId }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(remoteTwinBotId)

      act(() => {
        useSessionsStore.setState((s) => ({
          byId: { ...s.byId, [remoteMainId]: { ...s.byId[remoteMainId]!, attention: 'unread' } },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()
      expect(useSessionsStore.getState().byId[remoteMainId]?.attention).toBe('unread')

      act(() => {
        useSessionsStore.setState((s) => ({
          byId: { ...s.byId, [remoteMainId]: { ...s.byId[remoteMainId]!, attention: 'none' } },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(remoteTwinBotId)

      act(() => {
        useBotsStore.setState((s) => ({
          byId: { ...s.byId, [remoteTwinBotId]: { ...s.byId[remoteTwinBotId]!, unread: true } },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      // Reverse load order (Inbox list finishes BEFORE Bot list hydrates): initial unread state from
      // `bots.list` is acknowledged, whereas a live `bot.changed` event arriving before `bots.list`
      // stays unacknowledged.
      markReadSpy.mockClear()
      const REMOTE_HOST_2 = 'c'.repeat(32)
      const remote2BotId = botKey(REMOTE_HOST_2, 'late-bot')
      const remote2MainId = sessionKey(REMOTE_HOST_2, 'late-main')
      const remote2LiveBotId = botKey(REMOTE_HOST_2, 'live-bot')
      const remote2LiveMainId = sessionKey(REMOTE_HOST_2, 'live-main')
      const preMountRemote2 = makeItem({
        id: 'remote2-pre-1',
        sessionId: 'late-main',
        botId: undefined,
        sender: { kind: 'bot', id: 'late-bot' },
        kind: 'report',
        renderKind: 'report',
        title: 'Inbox-first remote report',
        unread: true,
        createdAt: 800,
        updatedAt: 800,
      })
      const preMountRemote2Live = makeItem({
        id: 'remote2-live-1',
        sessionId: 'live-main',
        botId: undefined,
        sender: { kind: 'bot', id: 'live-bot' },
        kind: 'report',
        renderKind: 'report',
        title: 'Prior report before live bot turn',
        unread: false,
        createdAt: 700,
        updatedAt: 700,
      })
      const liveSkewedRemote2 = makeItem({
        id: 'remote2-skew-live-1',
        sessionId: sessionKey(REMOTE_HOST_2, 'skew-main'),
        botId: undefined,
        sender: { kind: 'bot', id: 'skew-bot' },
        kind: 'report',
        renderKind: 'report',
        title: 'Live report from clock-behind remote host',
        unread: true,
        createdAt: 100,
        updatedAt: 100,
      })
      kettuTarget['hosts'] = {
        request: vi.fn(async (h: string, method: string) => {
          if (h === REMOTE_HOST_2 && method === 'agentInbox.list') {
            return {
              items: [
                preMountRemote2,
                preMountRemote2Live,
                { ...liveSkewedRemote2, sessionId: 'skew-main' },
              ],
              muted: [],
              now: Date.now(),
            }
          }
          if (method === 'agentInbox.markRead') {
            return { item: { ...preMountRemote2, sessionId: remote2MainId, unread: false } }
          }
          return {}
        }),
      }
      act(() => {
        // Live event arriving before `REMOTE_HOST_2` Inbox load completes (even with a remote clock
        // timestamp behind the renderer) must NOT be treated as pre-mount state.
        useAgentInboxStore.getState().receive({ item: liveSkewedRemote2 }, REMOTE_HOST_2)
      })
      act(() => {
        useSessionsStore.getState().setAll(
          [
            {
              ...useSessionsStore.getState().byId[mainId]!,
              id: remote2MainId,
              bot: { botId: 'late-bot', botName: 'Late Bot', role: 'main' },
              attention: 'unread',
            },
            {
              ...useSessionsStore.getState().byId[mainId]!,
              id: remote2LiveMainId,
              bot: { botId: 'live-bot', botName: 'Live Bot', role: 'main' },
              attention: 'none',
            },
          ],
          REMOTE_HOST_2,
        )
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_2, { kind: 'bot', id: 'skew-bot' }))
      })
      await act(async () => {
        await useAgentInboxStore.getState().load(REMOTE_HOST_2)
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('remote2-skew-live-1', false)

      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_2, { kind: 'bot', id: 'live-bot' }))
      })
      await settle()

      // Live `bot.changed` (`receiveBot`) arriving BEFORE `bots.list` (`loadedHosts[REMOTE_HOST_2]` unset)
      // must NOT be acknowledged now or after `bots.list` completes.
      act(() => {
        useBotsStore.getState().receiveBot(
          {
            ...bot,
            id: 'live-bot',
            name: 'Live Bot',
            mainSessionId: 'live-main',
            unread: true,
          },
          REMOTE_HOST_2,
        )
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [remote2BotId]: {
              ...bot,
              id: remote2BotId,
              mainSessionId: remote2MainId,
              unread: true,
            },
            [remote2LiveBotId]: {
              ...bot,
              id: remote2LiveBotId,
              mainSessionId: remote2LiveMainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST_2]: true },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_2, { kind: 'bot', id: 'late-bot' }))
      })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('remote2-pre-1', false)
      expect(useViewStore.getState().inboxBotId).toBe(remote2BotId)
      expect(useSessionsStore.getState().byId[remote2MainId]?.attention).toBe('none')

      // Remount before local `sessions.list` completes (`loaded === false`): a live `session.summary`
      // (`upsert`) arriving before `setAll` stays unacknowledged, whereas `setAll`'s initial unread
      // session is acknowledged.
      cleanup()
      const baseSession = useSessionsStore.getState().byId[mainId]!
      const preListReport = makeItem({
        id: 'local-pre-list-1',
        sessionId: 'sess-from-list',
        sender: { kind: 'session', id: 'sess-from-list' },
        unread: false,
        createdAt: 600,
        updatedAt: 600,
      })
      const preLiveReport = makeItem({
        id: 'local-pre-live-1',
        sessionId: 'sess-from-live',
        sender: { kind: 'session', id: 'sess-from-live' },
        unread: false,
        createdAt: 500,
        updatedAt: 500,
      })
      useSessionsStore.setState({ byId: {}, loaded: false, error: null })
      useAgentInboxStore.setState({
        byId: { [preListReport.id]: preListReport, [preLiveReport.id]: preLiveReport },
        hosts: { [preListReport.id]: null, [preLiveReport.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(null, { kind: 'session', id: 'sess-from-live' }))

      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()

      const liveSess = {
        ...baseSession,
        id: 'sess-from-live',
        origin: 'user' as const,
        bot: undefined,
        attention: 'unread' as const,
      }
      const listSess = {
        ...baseSession,
        id: 'sess-from-list',
        origin: 'user' as const,
        bot: undefined,
        attention: 'unread' as const,
      }
      act(() => {
        useSessionsStore.getState().upsert(liveSess)
      })
      await settle()
      expect(useSessionsStore.getState().byId['sess-from-live']?.attention).toBe('unread')

      act(() => {
        useSessionsStore.getState().setAll([listSess, liveSess], null)
      })
      await settle()
      expect(useSessionsStore.getState().byId['sess-from-live']?.attention).toBe('unread')

      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(null, { kind: 'session', id: 'sess-from-list' }))
      })
      await settle()
      expect(useSessionsStore.getState().byId['sess-from-list']?.attention).toBe('none')

      // Remote live `upsert` arriving right before `setAll(..., hostId)` flushes (same turn, before
      // any macrotask timer) stays unacknowledged, and later reconnect `setAll` does not re-seed.
      const REMOTE_HOST_3 = 'd'.repeat(32)
      const r3LiveId = sessionKey(REMOTE_HOST_3, 'r3-live')
      const r3ListId = sessionKey(REMOTE_HOST_3, 'r3-list')
      const r3LiveReport = makeItem({
        id: 'r3-live-rep',
        sessionId: r3LiveId,
        sender: { kind: 'session', id: 'r3-live' },
        unread: false,
        createdAt: 450,
        updatedAt: 450,
      })
      const r3ListReport = makeItem({
        id: 'r3-list-rep',
        sessionId: r3ListId,
        sender: { kind: 'session', id: 'r3-list' },
        unread: false,
        createdAt: 460,
        updatedAt: 460,
      })
      cleanup()
      useAgentInboxStore.setState({
        byId: { [r3LiveReport.id]: r3LiveReport, [r3ListReport.id]: r3ListReport },
        hosts: { [r3LiveReport.id]: REMOTE_HOST_3, [r3ListReport.id]: REMOTE_HOST_3 },
        supportsV2ByHost: { [REMOTE_HOST_3]: true },
        loadedHosts: { [REMOTE_HOST_3]: true },
        loaded: true,
      })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(REMOTE_HOST_3, { kind: 'session', id: 'r3-live' }))
      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()

      const r3LiveSess = { ...liveSess, id: r3LiveId }
      const r3ListSess = { ...listSess, id: r3ListId }
      act(() => {
        useSessionsStore.getState().upsert(r3LiveSess)
        useSessionsStore.getState().setAll([r3ListSess, r3LiveSess], REMOTE_HOST_3)
      })
      await settle()
      expect(useSessionsStore.getState().byId[r3LiveId]?.attention).toBe('unread')

      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_3, { kind: 'session', id: 'r3-list' }))
      })
      await settle()
      expect(useSessionsStore.getState().byId[r3ListId]?.attention).toBe('none')

      // Subsequent unread update + reconnect `setAll` on already-loaded `REMOTE_HOST_3` stays unread.
      act(() => {
        useSessionsStore.getState().setAll([{ ...r3ListSess, attention: 'unread' }], REMOTE_HOST_3)
      })
      await settle()
      expect(useSessionsStore.getState().byId[r3ListId]?.attention).toBe('unread')

      // Mark-read-only update on an initially acknowledged report before initial `bots.list`
      // hydration must NOT classify the report as a live arrival, preserving Bot acknowledgement.
      cleanup()
      markReadSpy.mockClear()
      const lateHydrateBotId = 'late-hydrate-bot'
      const lateHydrateReport = makeItem({
        id: 'bot-before-hydrate-1',
        sessionId: 'late-hydrate-main',
        botId: lateHydrateBotId,
        sender: { kind: 'bot', id: lateHydrateBotId },
        kind: 'report',
        renderKind: 'report',
        title: 'Pre-mount report read before Bot hydration',
        unread: true,
        createdAt: 400,
        updatedAt: 400,
      })
      useBotsStore.setState({ byId: {}, loaded: false, loadedHosts: {} })
      useSessionsStore.setState({ byId: {}, loaded: true, error: null })
      useAgentInboxStore.setState({
        byId: { [lateHydrateReport.id]: lateHydrateReport },
        hosts: { [lateHydrateReport.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(null, { kind: 'bot', id: lateHydrateBotId }))
      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('bot-before-hydrate-1', false)

      act(() => {
        useBotsStore.setState({
          byId: {
            [lateHydrateBotId]: {
              ...bot,
              id: lateHydrateBotId,
              name: 'Late Hydrate Bot',
              mainSessionId: 'late-hydrate-main',
              unread: true,
            },
          },
          loaded: true,
          loadedHosts: { '': true },
        })
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(lateHydrateBotId)

      // Disconnected remote host (with skewed clock) connecting AFTER Inbox mounts: reports created
      // after Inbox opened stay unread (and revoke sender session/Bot auto-ack even alongside an
      // older pre-mount report on that sender) until user action, whereas senders with only
      // pre-mount reports are acknowledged.
      markReadSpy.mockClear()
      const REMOTE_HOST_4 = 'e'.repeat(32)
      const SKEW_MS = 3_600_000
      const r4PostBotRaw = 'r4-post-bot'
      const r4PreBotRaw = 'r4-pre-bot'
      const r4PostBotId = botKey(REMOTE_HOST_4, r4PostBotRaw)
      const r4PreBotId = botKey(REMOTE_HOST_4, r4PreBotRaw)
      const r4PostMainId = sessionKey(REMOTE_HOST_4, 'r4-post-main')
      const r4PreMainId = sessionKey(REMOTE_HOST_4, 'r4-pre-main')
      const postMountHostAt = Date.now() + SKEW_MS + 50
      const preMountHostAt = Date.now() + SKEW_MS - 60_000
      const r4OlderOnPostSender = makeItem({
        id: 'r4-post-older-1',
        sessionId: 'r4-post-main',
        botId: r4PostBotRaw,
        sender: { kind: 'bot', id: r4PostBotRaw },
        title: 'Older pre-mount report on post-mount sender',
        unread: false,
        createdAt: preMountHostAt,
        updatedAt: preMountHostAt,
      })
      const r4PostMountReport = makeItem({
        id: 'r4-post-new-1',
        sessionId: 'r4-post-main',
        botId: r4PostBotRaw,
        sender: { kind: 'bot', id: r4PostBotRaw },
        title: 'Report created while remote host was disconnected after Inbox opened',
        unread: true,
        createdAt: postMountHostAt,
        updatedAt: postMountHostAt,
      })
      const r4PreMountReport = makeItem({
        id: 'r4-pre-only-1',
        sessionId: 'r4-pre-main',
        botId: r4PreBotRaw,
        sender: { kind: 'bot', id: r4PreBotRaw },
        title: 'Report created before Inbox opened while offline',
        unread: true,
        createdAt: preMountHostAt,
        updatedAt: preMountHostAt,
      })
      kettuTarget['hosts'] = {
        request: vi.fn(async (h: string, method: string) => {
          if (h === REMOTE_HOST_4 && method === 'agentInbox.list') {
            return {
              items: [r4PostMountReport, r4OlderOnPostSender, r4PreMountReport],
              muted: [],
              now: Date.now() + SKEW_MS + 100,
            }
          }
          if (method === 'agentInbox.markRead') {
            return { item: { ...r4PreMountReport, unread: false } }
          }
          return {}
        }),
      }
      act(() => {
        useViewStore.setState({ inboxBotId: null })
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_4, { kind: 'bot', id: r4PostBotRaw }))
        useSessionsStore.getState().setAll(
          [
            {
              ...baseSession,
              id: r4PostMainId,
              bot: { botId: r4PostBotRaw, botName: 'R4 Post Bot', role: 'main' },
              attention: 'unread',
            },
            {
              ...baseSession,
              id: r4PreMainId,
              bot: { botId: r4PreBotRaw, botName: 'R4 Pre Bot', role: 'main' },
              attention: 'unread',
            },
          ],
          REMOTE_HOST_4,
        )
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [r4PostBotId]: {
              ...bot,
              id: r4PostBotId,
              name: 'R4 Post Bot',
              mainSessionId: r4PostMainId,
              unread: true,
            },
            [r4PreBotId]: {
              ...bot,
              id: r4PreBotId,
              name: 'R4 Pre Bot',
              mainSessionId: r4PreMainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST_4]: true },
        }))
      })
      await act(async () => {
        await useAgentInboxStore.getState().load(REMOTE_HOST_4)
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('r4-post-new-1', false)
      expect(useAgentInboxStore.getState().byId['r4-post-new-1']?.unread).toBe(true)
      expect(useSessionsStore.getState().byId[r4PostMainId]?.attention).toBe('unread')
      expect(useViewStore.getState().inboxBotId).toBeNull()

      // Pre-mount report from the same newly connected remote host IS acknowledged.
      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_4, { kind: 'bot', id: r4PreBotRaw }))
      })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('r4-pre-only-1', false)
      expect(useSessionsStore.getState().byId[r4PreMainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(r4PreBotId)

      // Returning to the post-mount sender via store state still keeps it unread until active input,
      // and unrelated sidebar resets (usage / routines / artifacts) must NOT acknowledge it.
      act(() => {
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_4, { kind: 'bot', id: r4PostBotRaw }))
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('r4-post-new-1', false)
      expect(useViewStore.getState().inboxBotId).toBeNull()

      act(() => {
        useViewStore.setState((s) => ({
          sidebarResetSeq: {
            ...s.sidebarResetSeq,
            usage: s.sidebarResetSeq.usage + 1,
            routines: s.sidebarResetSeq.routines + 1,
            artifacts: s.sidebarResetSeq.artifacts + 1,
          },
        }))
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('r4-post-new-1', false)
      expect(useAgentInboxStore.getState().byId['r4-post-new-1']?.unread).toBe(true)
      expect(useViewStore.getState().inboxBotId).toBeNull()

      fireEvent.keyDown(document.body, { key: 'r' })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('r4-post-new-1', false)
      expect(useSessionsStore.getState().byId[r4PostMainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(r4PostBotId)

      // Same-ID report reposted after opening render but before passive `useEffect` subscribes,
      // followed by window focus without Inbox input, stays unread until user acts in Inbox.
      cleanup()
      markReadSpy.mockClear()
      const mountGapBotId = 'mount-gap-bot'
      const mountGapMainId = 'mount-gap-main'
      const openingReport = makeItem({
        id: 'mount-gap-rep-1',
        sessionId: mountGapMainId,
        botId: mountGapBotId,
        sender: { kind: 'bot', id: mountGapBotId },
        title: 'Initial already-read report at opening render',
        unread: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      useBotsStore.setState({
        byId: {
          [mountGapBotId]: {
            ...bot,
            id: mountGapBotId,
            name: 'Mount Gap Bot',
            mainSessionId: mountGapMainId,
            unread: false,
          },
        },
        loaded: true,
        loadedHosts: { '': true },
      })
      useSessionsStore.setState({
        byId: {
          [mountGapMainId]: {
            ...baseSession,
            id: mountGapMainId,
            bot: { botId: mountGapBotId, botName: 'Mount Gap Bot', role: 'main' },
            attention: 'none',
          },
        },
        loaded: true,
        error: null,
      })
      useAgentInboxStore.setState({
        byId: { [openingReport.id]: openingReport },
        hosts: { [openingReport.id]: null },
        supportsV2ByHost: { local: true },
        loadedHosts: { local: true },
        loaded: true,
      })
      useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(null, { kind: 'bot', id: mountGapBotId }))
      function RepostBeforePassiveEffect() {
        useLayoutEffect(() => {
          useAgentInboxStore.getState().receive(
            {
              item: {
                ...openingReport,
                title: 'Same-ID repost before passive effect subscribed',
                unread: true,
                times: 2,
                updatedAt: 2_000,
              },
            },
            null,
          )
        }, [])
        return null
      }
      render(
        <TooltipProvider>
          <InboxPage embedded />
          <RepostBeforePassiveEffect />
        </TooltipProvider>,
      )
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('mount-gap-rep-1', false)
      expect(useViewStore.getState().inboxBotId).toBeNull()

      act(() => {
        window.dispatchEvent(new Event('blur'))
        window.dispatchEvent(new Event('focus'))
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('mount-gap-rep-1', false)
      expect(useAgentInboxStore.getState().byId['mount-gap-rep-1']?.unread).toBe(true)
      expect(useViewStore.getState().inboxBotId).toBeNull()

      fireEvent.keyDown(document.body, { key: 'r' })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('mount-gap-rep-1', false)
      expect(useViewStore.getState().inboxBotId).toBe(mountGapBotId)

      // Older remote host omitting `now` in `agentInbox.list` with a clock behind the renderer:
      // unknown clock offset must NOT fall back to 0, so its unread report stays unacknowledged
      // (even though `updatedAt < t0`) until the user actively interacts inside Inbox.
      markReadSpy.mockClear()
      const REMOTE_HOST_5 = 'f'.repeat(32)
      const r5BotRaw = 'r5-behind-bot'
      const r5BotId = botKey(REMOTE_HOST_5, r5BotRaw)
      const r5MainId = sessionKey(REMOTE_HOST_5, 'r5-behind-main')
      const clockBehindAt = Date.now() - 3_600_000
      const r5NoNowReport = makeItem({
        id: 'r5-no-now-behind-1',
        sessionId: 'r5-behind-main',
        botId: r5BotRaw,
        sender: { kind: 'bot', id: r5BotRaw },
        title: 'Post-mount report from older clock-behind remote host without now',
        unread: true,
        createdAt: clockBehindAt,
        updatedAt: clockBehindAt,
      })
      kettuTarget['hosts'] = {
        request: vi.fn(async (h: string, method: string) => {
          if (h === REMOTE_HOST_5 && method === 'agentInbox.list') {
            return { items: [r5NoNowReport], muted: [] }
          }
          if (method === 'agentInbox.markRead') {
            return { item: { ...r5NoNowReport, sessionId: r5MainId, unread: false } }
          }
          return {}
        }),
      }
      act(() => {
        useViewStore.setState({ inboxBotId: null })
        useSessionsStore.getState().setAll(
          [
            {
              ...baseSession,
              id: r5MainId,
              bot: { botId: r5BotRaw, botName: 'R5 Behind Bot', role: 'main' },
              attention: 'unread',
            },
          ],
          REMOTE_HOST_5,
        )
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [r5BotId]: {
              ...bot,
              id: r5BotId,
              name: 'R5 Behind Bot',
              mainSessionId: r5MainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST_5]: true },
        }))
      })
      await act(async () => {
        await useAgentInboxStore.getState().load(REMOTE_HOST_5)
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(REMOTE_HOST_5, { kind: 'bot', id: r5BotRaw }))
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalledWith('r5-no-now-behind-1', false)
      expect(useAgentInboxStore.getState().byId['r5-no-now-behind-1']?.unread).toBe(true)
      expect(useSessionsStore.getState().byId[r5MainId]?.attention).toBe('unread')
      expect(useViewStore.getState().inboxBotId).toBeNull()

      fireEvent.keyDown(document.body, { key: 'r' })
      await settle()
      expect(markReadSpy).toHaveBeenCalledWith('r5-no-now-behind-1', false)
      expect(useSessionsStore.getState().byId[r5MainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(r5BotId)

      // Conservative causal cutoff:
      // 1. Pre-mount in-flight `load` keeps a same-millisecond tie (`updatedAt === t0`) unread
      //    while acknowledging a strictly earlier report (`updatedAt === t0 - 1`).
      // 2. Multi-page `agentInbox.list` tightens the causal lower bound across pages (`-1000 ms` on
      //    page 1 -> `-10 ms` on page 2) so `t0 - 100 ms` is proven pre-mount while `t0 - 5 ms`
      //    (inside the 10 ms response-delay uncertainty window) stays conservatively unread.
      cleanup()
      markReadSpy.mockClear()
      const REMOTE_HOST_6 = '1'.repeat(32)
      const r6TieBotRaw = 'r6-tie-bot'
      const r6PreBotRaw = 'r6-pre-bot'
      const r6AmbBotRaw = 'r6-amb-bot'
      const r6PreBotId = botKey(REMOTE_HOST_6, r6PreBotRaw)
      const r6TieMainId = sessionKey(REMOTE_HOST_6, 'r6-tie-main')
      const r6PreMainId = sessionKey(REMOTE_HOST_6, 'r6-pre-main')
      const r6AmbMainId = sessionKey(REMOTE_HOST_6, 'r6-amb-main')
      const T_OPEN = 5_000_000
      let fakeClock = T_OPEN - 20
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeClock)
      let resolvePage1!: (v: unknown) => void
      let resolvePage2!: (v: unknown) => void
      const r6TieReport = makeItem({
        id: 'r6-tie-1',
        sessionId: 'r6-tie-main',
        botId: r6TieBotRaw,
        sender: { kind: 'bot', id: r6TieBotRaw },
        title: 'Created in same millisecond just after mount before port registration',
        unread: true,
        createdAt: T_OPEN,
        updatedAt: T_OPEN,
      })
      const r6ProvenPreReport = makeItem({
        id: 'r6-proven-pre-1',
        sessionId: 'r6-pre-main',
        botId: r6PreBotRaw,
        sender: { kind: 'bot', id: r6PreBotRaw },
        title: 'Created 100 ms before mount, proven pre-mount once page 2 tightens bound',
        unread: true,
        createdAt: T_OPEN - 100,
        updatedAt: T_OPEN - 100,
      })
      const r6AmbiguousReport = makeItem({
        id: 'r6-ambiguous-1',
        sessionId: 'r6-amb-main',
        botId: r6AmbBotRaw,
        sender: { kind: 'bot', id: r6AmbBotRaw },
        title: 'Within 10 ms response-delay uncertainty window (not proven pre-mount)',
        unread: true,
        createdAt: T_OPEN - 5,
        updatedAt: T_OPEN - 5,
      })
      try {
        kettuTarget['hosts'] = {
          request: vi.fn((h: string, method: string, params?: { cursor?: string }) => {
            if (h === REMOTE_HOST_6 && method === 'agentInbox.list') {
              if (!params?.cursor) {
                return new Promise((res) => {
                  resolvePage1 = res
                })
              }
              return new Promise((res) => {
                resolvePage2 = res
              })
            }
            if (method === 'agentInbox.markRead') {
              return Promise.resolve({
                item: { ...r6ProvenPreReport, sessionId: r6PreMainId, unread: false },
              })
            }
            return Promise.resolve({})
          }),
        }
        // Start `load(REMOTE_HOST_6)` BEFORE Inbox mounts (`T_OPEN - 20`).
        const pendingLoad = useAgentInboxStore.getState().load(REMOTE_HOST_6)
        fakeClock = T_OPEN
        useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
        useSessionsStore.getState().setAll(
          [
            {
              ...baseSession,
              id: r6TieMainId,
              bot: { botId: r6TieBotRaw, botName: 'R6 Tie Bot', role: 'main' },
              attention: 'unread',
            },
            {
              ...baseSession,
              id: r6PreMainId,
              bot: { botId: r6PreBotRaw, botName: 'R6 Pre Bot', role: 'main' },
              attention: 'unread',
            },
            {
              ...baseSession,
              id: r6AmbMainId,
              bot: { botId: r6AmbBotRaw, botName: 'R6 Amb Bot', role: 'main' },
              attention: 'unread',
            },
          ],
          REMOTE_HOST_6,
        )
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [botKey(REMOTE_HOST_6, r6TieBotRaw)]: {
              ...bot,
              id: botKey(REMOTE_HOST_6, r6TieBotRaw),
              name: 'R6 Tie Bot',
              mainSessionId: r6TieMainId,
              unread: true,
            },
            [r6PreBotId]: {
              ...bot,
              id: r6PreBotId,
              name: 'R6 Pre Bot',
              mainSessionId: r6PreMainId,
              unread: true,
            },
            [botKey(REMOTE_HOST_6, r6AmbBotRaw)]: {
              ...bot,
              id: botKey(REMOTE_HOST_6, r6AmbBotRaw),
              name: 'R6 Amb Bot',
              mainSessionId: r6AmbMainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST_6]: true },
        }))
        render(
          <TooltipProvider>
            <InboxPage embedded />
          </TooltipProvider>,
        )
        await settle()

        // Page 1 sampled on host at `T_OPEN + 100`, arrives at `T_OPEN + 1100` (1000 ms lag -> bound -1000).
        await act(async () => {
          fakeClock = T_OPEN + 1_100
          resolvePage1({
            items: [r6TieReport, r6ProvenPreReport],
            nextCursor: 'open:2:r6',
            muted: [],
            now: T_OPEN + 100,
          })
          await Promise.resolve()
          await Promise.resolve()
        })
        // Page 2 sampled on host at `T_OPEN + 1110`, arrives at `T_OPEN + 1120` (10 ms lag -> bound -10).
        await act(async () => {
          fakeClock = T_OPEN + 1_120
          resolvePage2({
            items: [r6AmbiguousReport],
            muted: [],
            now: T_OPEN + 1_110,
          })
          await pendingLoad
          useInboxUiStore
            .getState()
            .selectSender(inboxSenderHostKey(REMOTE_HOST_6, { kind: 'bot', id: r6TieBotRaw }))
        })
        await settle()
        // Same-millisecond tie (`T_OPEN`) stays unread even though `load` started before mount.
        expect(markReadSpy).not.toHaveBeenCalledWith('r6-tie-1', false)
        expect(useViewStore.getState().inboxBotId).toBeNull()

        // Ambiguous report (`T_OPEN - 5`, inside 10 ms uncertainty window) stays unread.
        act(() => {
          useInboxUiStore
            .getState()
            .selectSender(inboxSenderHostKey(REMOTE_HOST_6, { kind: 'bot', id: r6AmbBotRaw }))
        })
        await settle()
        expect(markReadSpy).not.toHaveBeenCalledWith('r6-ambiguous-1', false)
        expect(useViewStore.getState().inboxBotId).toBeNull()

        // Proven pre-mount report (`T_OPEN - 100 < T_OPEN - 10`) IS acknowledged.
        act(() => {
          useInboxUiStore
            .getState()
            .selectSender(inboxSenderHostKey(REMOTE_HOST_6, { kind: 'bot', id: r6PreBotRaw }))
        })
        await settle()
        expect(markReadSpy).toHaveBeenCalledWith('r6-proven-pre-1', false)
        expect(useViewStore.getState().inboxBotId).toBe(r6PreBotId)
      } finally {
        nowSpy.mockRestore()
      }

      // Same-ID host removal and re-add while Inbox stays mounted: once a host has hydrated Bots,
      // clearing `loadedHosts[hostId]` on host removal and re-adding under the same ID must NOT
      // reseed acknowledgement from an unchanged opening report.
      cleanup()
      markReadSpy.mockClear()
      const REMOTE_HOST_7 = '2'.repeat(32)
      const r7BotRaw = 'r7-return-bot'
      const r7BotId = botKey(REMOTE_HOST_7, r7BotRaw)
      const r7MainId = sessionKey(REMOTE_HOST_7, 'r7-return-main')
      const r7UnchangedReport = makeItem({
        id: 'r7-unchanged-1',
        sessionId: r7MainId,
        botId: r7BotId,
        sender: { kind: 'bot', id: r7BotRaw },
        title: 'Unchanged report from host removed and re-added under same ID',
        unread: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      useBotsStore.setState({
        byId: {
          [r7BotId]: {
            ...bot,
            id: r7BotId,
            name: 'R7 Return Bot',
            mainSessionId: r7MainId,
            unread: false,
          },
        },
        loaded: true,
        loadedHosts: { '': true, [REMOTE_HOST_7]: true },
      })
      useSessionsStore.setState({
        byId: {
          [r7MainId]: {
            ...baseSession,
            id: r7MainId,
            bot: { botId: r7BotRaw, botName: 'R7 Return Bot', role: 'main' },
            attention: 'none',
          },
        },
        loaded: true,
        error: null,
      })
      useAgentInboxStore.setState({
        byId: { [r7UnchangedReport.id]: r7UnchangedReport },
        hosts: { [r7UnchangedReport.id]: REMOTE_HOST_7 },
        supportsV2ByHost: { local: true, [REMOTE_HOST_7]: true },
        loadedHosts: { local: true, [REMOTE_HOST_7]: true },
        loaded: true,
      })
      useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(REMOTE_HOST_7, { kind: 'bot', id: r7BotRaw }))
      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(r7BotId)

      // Host is removed (clearing its Bot readiness) and then returns under the same ID with
      // `unread: true` alongside the unchanged report: must NOT become eligible for `inboxBotId`.
      act(() => {
        useBotsStore.setState((s) => {
          const nextById = { ...s.byId }
          delete nextById[r7BotId]
          const nextLoaded = { ...s.loadedHosts }
          delete nextLoaded[REMOTE_HOST_7]
          return { byId: nextById, loadedHosts: nextLoaded }
        })
      })
      await settle()
      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [r7BotId]: {
              ...bot,
              id: r7BotId,
              name: 'R7 Return Bot',
              mainSessionId: r7MainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [REMOTE_HOST_7]: true },
        }))
      })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBeNull()

      fireEvent.keyDown(document.body, { key: 'r' })
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(r7BotId)

      // OverviewInboxView repost sequence: after Overview marks a report and session read,
      // reposting under the same ID and interacting inside Overview Inbox without switching
      // senders marks the report and session read again (one attempt per acknowledgement, without
      // retrying failed requests indefinitely).
      cleanup()
      markReadSpy.mockClear()
      const ovBotId = 'ov-repost-bot'
      const ovMainId = 'ov-repost-main'
      const ovReport = makeItem({
        id: 'ov-repost-1',
        sessionId: ovMainId,
        botId: ovBotId,
        sender: { kind: 'bot', id: ovBotId },
        title: 'Initial Overview report',
        unread: true,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      useOverviewUiStore.setState({ tab: 'inbox' })
      useBotsStore.setState({
        byId: {
          [ovBotId]: {
            ...bot,
            id: ovBotId,
            name: 'Overview Repost Bot',
            mainSessionId: ovMainId,
            unread: true,
          },
        },
        loaded: true,
        loadedHosts: { '': true },
      })
      useSessionsStore.setState({
        byId: {
          [ovMainId]: {
            ...baseSession,
            id: ovMainId,
            bot: { botId: ovBotId, botName: 'Overview Repost Bot', role: 'main' },
            attention: 'unread',
          },
        },
        loaded: true,
        error: null,
      })
      const OTHER_HYDRATE_HOST = '3'.repeat(32)
      const otherBotRaw = 'other-hydrate-bot'
      const otherBotId = botKey(OTHER_HYDRATE_HOST, otherBotRaw)
      const otherMainId = sessionKey(OTHER_HYDRATE_HOST, 'other-hydrate-main')
      const otherOpeningReport = makeItem({
        id: 'ov-other-opening-1',
        sessionId: otherMainId,
        botId: otherBotId,
        sender: { kind: 'bot', id: otherBotRaw },
        title: 'Unrelated sender awaiting initial Bot hydration',
        unread: false,
        createdAt: 900,
        updatedAt: 900,
      })
      useAgentInboxStore.setState({
        byId: { [ovReport.id]: ovReport, [otherOpeningReport.id]: otherOpeningReport },
        hosts: { [ovReport.id]: null, [otherOpeningReport.id]: OTHER_HYDRATE_HOST },
        supportsV2ByHost: { local: true, [OTHER_HYDRATE_HOST]: true },
        loadedHosts: { local: true, [OTHER_HYDRATE_HOST]: true },
        loaded: true,
      })
      useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
      const ovSenderKey = inboxSenderHostKey(null, { kind: 'bot', id: ovBotId })
      useInboxUiStore.getState().selectInboxItem(`inbox:${ovSenderKey}`, { senderKey: ovSenderKey })
      render(
        <TooltipProvider>
          <OverviewPage />
        </TooltipProvider>,
      )
      await settle()
      expect(markReadSpy).toHaveBeenCalledTimes(1)
      expect(markReadSpy).toHaveBeenCalledWith('ov-repost-1', false)
      expect(useSessionsStore.getState().byId[ovMainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(ovBotId)

      // Repost under the same ID + new unread session episode while staying on the same sender.
      markReadSpy.mockClear()
      act(() => {
        useBotsStore.setState((s) => ({
          byId: { ...s.byId, [ovBotId]: { ...s.byId[ovBotId]!, unread: true } },
        }))
        useSessionsStore.setState((s) => ({
          byId: { ...s.byId, [ovMainId]: { ...s.byId[ovMainId]!, attention: 'unread' } },
        }))
        useAgentInboxStore.getState().receive(
          {
            item: {
              ...ovReport,
              title: 'Reposted Overview report under same ID',
              unread: true,
              times: 2,
              updatedAt: 2_000,
            },
          },
          null,
        )
      })
      await settle()
      expect(markReadSpy).not.toHaveBeenCalled()
      expect(useSessionsStore.getState().byId[ovMainId]?.attention).toBe('unread')
      expect(useViewStore.getState().inboxBotId).toBeNull()

      // Interact with Overview Inbox without switching senders; simulate a failing `markRead`
      // rollback first to confirm it attempts once and does not loop or retry on blur/focus.
      markReadSpy.mockImplementationOnce(async () => {
        // Optimistic markRead rolled back to `unread: true` at the same acknowledged revision.
      })
      const ovTwoPane = document.querySelector('.k-oi-two')!
      fireEvent.pointerDown(ovTwoPane)
      await settle()
      expect(markReadSpy).toHaveBeenCalledTimes(1)
      expect(markReadSpy).toHaveBeenCalledWith('ov-repost-1', false)
      expect(useSessionsStore.getState().byId[ovMainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(ovBotId)

      act(() => {
        window.dispatchEvent(new Event('blur'))
        window.dispatchEvent(new Event('focus'))
      })
      await settle()
      expect(markReadSpy).toHaveBeenCalledTimes(1)

      // Initial Bot hydration for an unrelated sender B (`OTHER_HYDRATE_HOST`) must NOT advance
      // sender A's retry token or repeat sender A's failed `markRead`.
      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [otherBotId]: {
              ...bot,
              id: otherBotId,
              name: 'Other Hydrate Bot',
              mainSessionId: otherMainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [OTHER_HYDRATE_HOST]: true },
        }))
      })
      await settle()
      expect(markReadSpy).toHaveBeenCalledTimes(1)

      // Another interaction inside Overview Inbox grants one fresh attempt and marks it read.
      fireEvent.pointerDown(ovTwoPane)
      await settle()
      expect(markReadSpy).toHaveBeenCalledTimes(2)
      expect(useAgentInboxStore.getState().byId['ov-repost-1']?.unread).toBe(false)

      // First page of each `load(hostId)` resets the host's clock-offset bound instead of retaining
      // an earlier load's bound across a disconnect + backward host-clock correction.
      cleanup()
      markReadSpy.mockClear()
      const REMOTE_HOST_8 = '4'.repeat(32)
      const r8BotRaw = 'r8-clock-step-bot'
      const r8BotId = botKey(REMOTE_HOST_8, r8BotRaw)
      const r8MainId = sessionKey(REMOTE_HOST_8, 'r8-clock-step-main')
      let r8Clock = 10_000
      const nowSpy2 = vi.spyOn(Date, 'now').mockImplementation(() => r8Clock)
      try {
        // 1. Earlier load records offset `0` (`now: 10_000` at renderer `10_000`), then disconnects.
        kettuTarget['hosts'] = {
          request: vi.fn(async (h: string, method: string) => {
            if (h === REMOTE_HOST_8 && method === 'agentInbox.list') {
              return { items: [], muted: [], now: 10_000 }
            }
            return {}
          }),
        }
        await useAgentInboxStore.getState().load(REMOTE_HOST_8)
        useAgentInboxStore.getState().hostClosed(REMOTE_HOST_8)

        // 2. Host clock steps backward by 1,000 ms. Inbox opens at renderer time `10_000`.
        useBotsStore.setState({
          byId: {
            [r8BotId]: {
              ...bot,
              id: r8BotId,
              name: 'R8 Clock Step Bot',
              mainSessionId: r8MainId,
              unread: true,
            },
          },
          loaded: true,
          loadedHosts: { '': true, [REMOTE_HOST_8]: true },
        })
        useSessionsStore.setState({
          byId: {
            [r8MainId]: {
              ...baseSession,
              id: r8MainId,
              bot: { botId: r8BotRaw, botName: 'R8 Clock Step Bot', role: 'main' },
              attention: 'unread',
            },
          },
          loaded: true,
          error: null,
        })
        useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
        render(
          <TooltipProvider>
            <InboxPage embedded />
          </TooltipProvider>,
        )
        await settle()

        // 3. Report created AFTER opening (renderer `10_100`, stepped-back host timestamp `9_100`);
        //    next `agentInbox.list` samples host `10_000` and arrives at renderer `11_000` (fresh bound `-1_000`).
        const r8PostOpenSteppedReport = makeItem({
          id: 'r8-stepped-post-1',
          sessionId: 'r8-clock-step-main',
          botId: r8BotRaw,
          sender: { kind: 'bot', id: r8BotRaw },
          title: 'Post-open report after backward host clock correction',
          unread: true,
          createdAt: 9_100,
          updatedAt: 9_100,
        })
        kettuTarget['hosts'] = {
          request: vi.fn(async (h: string, method: string) => {
            if (h === REMOTE_HOST_8 && method === 'agentInbox.list') {
              r8Clock = 11_000
              return { items: [r8PostOpenSteppedReport], muted: [], now: 10_000 }
            }
            return {}
          }),
        }
        await act(async () => {
          await useAgentInboxStore.getState().load(REMOTE_HOST_8)
          useInboxUiStore
            .getState()
            .selectSender(inboxSenderHostKey(REMOTE_HOST_8, { kind: 'bot', id: r8BotRaw }))
        })
        await settle()
        expect(markReadSpy).not.toHaveBeenCalledWith('r8-stepped-post-1', false)
        expect(useAgentInboxStore.getState().byId['r8-stepped-post-1']?.unread).toBe(true)
        expect(useViewStore.getState().inboxBotId).toBeNull()
      } finally {
        nowSpy2.mockRestore()
      }
    } finally {
      delete kettuTarget['hosts']
    }
  })

  it('#14146: guards multi-item live batches, full disconnect/reconnect, setAll try/finally, and streaming hot-path', async () => {
    const bot = useBotsStore.getState().byId['release-bot']!
    const baseSession = useSessionsStore.getState().byId['finished']!
    const mainA = 'batch-main-a'
    const mainB = 'batch-main-b'
    const botAId = 'batch-bot-a'
    const botBId = 'batch-bot-b'
    useBotsStore.setState({
      byId: {
        [botAId]: { ...bot, id: botAId, name: 'Batch Bot A', mainSessionId: mainA, unread: false },
        [botBId]: { ...bot, id: botBId, name: 'Batch Bot B', mainSessionId: mainB, unread: false },
      },
      loaded: true,
      loadedHosts: { '': true },
    })
    useSessionsStore.setState({
      byId: {
        [mainA]: {
          ...baseSession,
          id: mainA,
          origin: 'bot_main',
          bot: { botId: botAId, botName: 'Batch Bot A', role: 'main' },
          attention: 'none',
        },
        [mainB]: {
          ...baseSession,
          id: mainB,
          origin: 'bot_main',
          bot: { botId: botBId, botName: 'Batch Bot B', role: 'main' },
          attention: 'none',
        },
      },
      loaded: true,
      error: null,
    })
    useAgentInboxStore.setState({
      byId: {},
      hosts: {},
      supportsV2ByHost: { local: true },
      loadedHosts: { local: true },
      loaded: true,
    })
    useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const markReadSpy = vi
      .spyOn(useAgentInboxStore.getState(), 'markRead')
      .mockImplementation(async (id, unread = false) => {
        useAgentInboxStore.setState((s) => ({
          byId: { ...s.byId, [id]: { ...s.byId[id]!, unread } },
        }))
      })

    render(
      <TooltipProvider>
        <InboxPage embedded />
      </TooltipProvider>,
    )
    await settle()

    // 1. Multi-item live batch update sharing a tick with `supportsV2ByHost` keeps ALL arrived items unread.
    const batch1 = makeItem({
      id: 'batch-live-1',
      sessionId: mainA,
      botId: botAId,
      sender: { kind: 'bot', id: botAId },
      title: 'Batch arrival 1',
      unread: true,
    })
    const batch2 = makeItem({
      id: 'batch-live-2',
      sessionId: mainB,
      botId: botBId,
      sender: { kind: 'bot', id: botBId },
      title: 'Batch arrival 2',
      unread: true,
    })
    act(() => {
      useAgentInboxStore.setState((s) => ({
        ...s,
        byId: { [batch1.id]: batch1, [batch2.id]: batch2 },
        hosts: { [batch1.id]: null, [batch2.id]: null },
        supportsV2ByHost: { ...s.supportsV2ByHost, 'extra-host': true },
      }))
    })
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()
    act(() => {
      useInboxUiStore.getState().selectSender(inboxSenderHostKey(null, { kind: 'bot', id: botBId }))
    })
    await settle()
    expect(markReadSpy).not.toHaveBeenCalled()

    // 2. Streaming `upsert` ticks that do not alter `attention === 'unread'` do NOT invoke `useBotsStore.getState`.
    const botsGetStateSpy = vi.spyOn(useBotsStore, 'getState')
    botsGetStateSpy.mockClear()
    act(() => {
      useSessionsStore.getState().upsert({
        ...useSessionsStore.getState().byId[mainA]!,
        updatedAt: Date.now() + 100,
      })
    })
    expect(botsGetStateSpy).not.toHaveBeenCalled()
    botsGetStateSpy.mockRestore()

    // 3. Exception safety: a throwing subscriber during `setAll` never leaves `flushingSessionListHosts` stuck.
    const ERR_HOST = '8'.repeat(32)
    let throwOnce = true
    const unsubThrow = useSessionsStore.subscribe(() => {
      if (throwOnce) {
        throwOnce = false
        throw new Error('subscriber boom')
      }
    })
    try {
      useSessionsStore
        .getState()
        .setAll([{ ...baseSession, id: sessionKey(ERR_HOST, 'err-s1') }], ERR_HOST)
      expect(() =>
        useSessionsStore.getState().upsert(useSessionsStore.getState().byId[mainA]!),
      ).toThrow('subscriber boom')
      expect(flushingSessionListHosts().size).toBe(0)
    } finally {
      unsubThrow()
      useSessionsStore.getState().setAll([], ERR_HOST, { clearHydrated: true })
    }

    // 4. Full remote disconnect (`clearHydrated: true` + `loadedHosts` clear + `hostClosed`) and reconnect
    //    never re-seeds unread sessions or Bots that completed turns while disconnected.
    cleanup()
    markReadSpy.mockClear()
    const RECONN_HOST = '9'.repeat(32)
    const rcBotRaw = 'rc-bot'
    const rcBotId = botKey(RECONN_HOST, rcBotRaw)
    const rcMainId = sessionKey(RECONN_HOST, 'rc-main')
    const rcPriorReport = makeItem({
      id: 'rc-prior-1',
      sessionId: 'rc-main',
      botId: rcBotRaw,
      sender: { kind: 'bot', id: rcBotRaw },
      title: 'Already-read report before disconnect',
      unread: false,
      createdAt: 1_000,
      updatedAt: 1_000,
    })
    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    kettuTarget['hosts'] = {
      request: vi.fn(async (h: string, method: string) => {
        if (h === RECONN_HOST && method === 'agentInbox.list') {
          return { items: [rcPriorReport], muted: [], now: Date.now() }
        }
        return {}
      }),
    }
    try {
      useSessionsStore.getState().setAll(
        [
          {
            ...baseSession,
            id: rcMainId,
            origin: 'bot_main',
            bot: { botId: rcBotRaw, botName: 'RC Bot', role: 'main' },
            attention: 'none',
          },
        ],
        RECONN_HOST,
      )
      useBotsStore.setState({
        byId: {
          [rcBotId]: {
            ...bot,
            id: rcBotId,
            name: 'RC Bot',
            mainSessionId: rcMainId,
            unread: false,
          },
        },
        loaded: true,
        loadedHosts: { '': true, [RECONN_HOST]: true },
      })
      await useAgentInboxStore.getState().load(RECONN_HOST)
      useViewStore.setState({ main: { kind: 'overview' }, inboxBotId: null })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(RECONN_HOST, { kind: 'bot', id: rcBotRaw }))

      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()
      expect(useViewStore.getState().inboxBotId).toBe(rcBotId)

      // Remote host disconnects (`clearHydrated: true`, `loadedHosts` cleared, `hostClosed`).
      act(() => {
        useSessionsStore.getState().setAll([], RECONN_HOST, { clearHydrated: true })
        useBotsStore.setState((s) => {
          const nextById = { ...s.byId }
          delete nextById[rcBotId]
          const nextLoaded = { ...s.loadedHosts }
          delete nextLoaded[RECONN_HOST]
          return { byId: nextById, loadedHosts: nextLoaded }
        })
        useAgentInboxStore.getState().hostClosed(RECONN_HOST)
      })
      await settle()

      // Remote host reconnects after Bot finished an offline turn (`unread: true`, `attention: 'unread'`).
      await act(async () => {
        useSessionsStore.getState().setAll(
          [
            {
              ...baseSession,
              id: rcMainId,
              origin: 'bot_main',
              bot: { botId: rcBotRaw, botName: 'RC Bot', role: 'main' },
              attention: 'unread',
            },
          ],
          RECONN_HOST,
        )
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            [rcBotId]: {
              ...bot,
              id: rcBotId,
              name: 'RC Bot',
              mainSessionId: rcMainId,
              unread: true,
            },
          },
          loadedHosts: { ...s.loadedHosts, [RECONN_HOST]: true },
        }))
        await useAgentInboxStore.getState().load(RECONN_HOST)
        useInboxUiStore
          .getState()
          .selectSender(inboxSenderHostKey(RECONN_HOST, { kind: 'bot', id: rcBotRaw }))
      })
      await settle()

      expect(useSessionsStore.getState().byId[rcMainId]?.attention).toBe('unread')
      expect(useViewStore.getState().inboxBotId).toBeNull()

      fireEvent.keyDown(document.body, { key: 'r' })
      await settle()
      expect(useSessionsStore.getState().byId[rcMainId]?.attention).toBe('none')
      expect(useViewStore.getState().inboxBotId).toBe(rcBotId)

      // 5. Empty first remote `setAll([], host)` records completed first-list hydration even when no
      //    session rows change, so a later refresh publishing unread attention stays unread.
      cleanup()
      markReadSpy.mockClear()
      const EMPTY_FIRST_HOST = '7'.repeat(32)
      const efMainId = sessionKey(EMPTY_FIRST_HOST, 'ef-main')
      const efAckReport = makeItem({
        id: 'ef-ack-1',
        sessionId: efMainId,
        sender: { kind: 'session', id: 'ef-main' },
        title: 'Pre-mount report on host whose initial session list is empty',
        unread: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      useAgentInboxStore.setState({
        byId: { [efAckReport.id]: efAckReport },
        hosts: { [efAckReport.id]: EMPTY_FIRST_HOST },
        supportsV2ByHost: { local: true, [EMPTY_FIRST_HOST]: true },
        loadedHosts: { local: true, [EMPTY_FIRST_HOST]: true },
        loaded: true,
      })
      useInboxUiStore
        .getState()
        .selectSender(inboxSenderHostKey(EMPTY_FIRST_HOST, { kind: 'session', id: 'ef-main' }))
      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()

      // First `setAll` for `EMPTY_FIRST_HOST` is empty (`byId` unchanged).
      act(() => {
        useSessionsStore.getState().setAll([], EMPTY_FIRST_HOST)
      })
      await settle()

      // Later refresh publishes `efMainId` with `attention: 'unread'`: must NOT be treated as initial hydration.
      act(() => {
        useSessionsStore.getState().setAll(
          [
            {
              ...baseSession,
              id: efMainId,
              origin: 'user',
              bot: undefined,
              attention: 'unread',
            },
          ],
          EMPTY_FIRST_HOST,
        )
      })
      await settle()
      expect(useSessionsStore.getState().byId[efMainId]?.attention).toBe('unread')

      // 6. An unrelated live remote `upsert` before Inbox mounts (before that host's first `setAll`
      //    completes) does NOT mark the host hydrated early, so another pre-existing unread session
      //    supplied when the first `setAll` finishes remains eligible for acknowledgement.
      cleanup()
      markReadSpy.mockClear()
      const EARLY_UPSERT_HOST = '6'.repeat(32)
      const euUnrelatedLiveId = sessionKey(EARLY_UPSERT_HOST, 'eu-unrelated-live')
      const euInitialUnreadId = sessionKey(EARLY_UPSERT_HOST, 'eu-initial-unread')
      const euPreReport = makeItem({
        id: 'eu-pre-1',
        sessionId: euInitialUnreadId,
        sender: { kind: 'session', id: 'eu-initial-unread' },
        title:
          'Pre-existing report whose session arrives in first list after unrelated live upsert',
        unread: false,
        createdAt: 1_000,
        updatedAt: 1_000,
      })
      // Unrelated live session exists in `byId` BEFORE mount, while `setAll(..., EARLY_UPSERT_HOST)` has not run yet.
      useSessionsStore.getState().upsert({
        ...baseSession,
        id: euUnrelatedLiveId,
        origin: 'user',
        bot: undefined,
        attention: 'none',
      })
      useAgentInboxStore.setState({
        byId: { [euPreReport.id]: euPreReport },
        hosts: { [euPreReport.id]: EARLY_UPSERT_HOST },
        supportsV2ByHost: { local: true, [EARLY_UPSERT_HOST]: true },
        loadedHosts: { local: true, [EARLY_UPSERT_HOST]: true },
        loaded: true,
      })
      useInboxUiStore
        .getState()
        .selectSender(
          inboxSenderHostKey(EARLY_UPSERT_HOST, { kind: 'session', id: 'eu-initial-unread' }),
        )
      render(
        <TooltipProvider>
          <InboxPage embedded />
        </TooltipProvider>,
      )
      await settle()

      // First `sessions.list` (`setAll`) for `EARLY_UPSERT_HOST` completes with `euInitialUnreadId` unread.
      act(() => {
        useSessionsStore.getState().setAll(
          [
            useSessionsStore.getState().byId[euUnrelatedLiveId]!,
            {
              ...baseSession,
              id: euInitialUnreadId,
              origin: 'user',
              bot: undefined,
              attention: 'unread',
            },
          ],
          EARLY_UPSERT_HOST,
        )
      })
      await settle()
      expect(useSessionsStore.getState().byId[euInitialUnreadId]?.attention).toBe('none')
    } finally {
      delete kettuTarget['hosts']
    }
  })
})
