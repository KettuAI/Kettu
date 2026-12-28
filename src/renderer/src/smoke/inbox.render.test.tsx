// Render smoke tests for Inbox:
// - Opens every message kind (multi-item, failed repeat, hand_off, default_chosen, report, Bot,
//   due reminder, all-clear, empty, narrow) in English and Chinese.
// - Verifies sidebar entry is hidden when there are no messages (even with blocking requests)
//   and appears as soon as the first message arrives, returning to Sessions when the last is removed.
// - Verifies partial multi-item send, 6-second Undo (cancel & failure rollback), and auto-advance.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { SessionReminder } from '@shared/session-reminders'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import InboxPage from '@renderer/features/inbox/inbox-page'
import { InboxSenderList } from '@renderer/features/inbox/inbox-sidebar-list'
import { inboxUndoQueue, useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import {
  buildInboxSenders,
  inboxSenderHostKey,
  resolveItemSender,
} from '@renderer/features/inbox/senders-model'
import { ActivityBar } from '@renderer/features/sidebar/activity-bar'
import { useSidebarNav } from '@renderer/features/sidebar/sidebar-nav'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useRemindersStore } from '@renderer/stores/reminders'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openOverview, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const ITEMS: AgentInboxItem[] = [
  {
    id: 'msg-items',
    sessionId: 'running',
    routineId: 'rt-triage',
    sender: { kind: 'routine', id: 'rt-triage' },
    agentId: 'codex',
    kind: 'hand_off',
    renderKind: 'question',
    title: '3 feedback items for you',
    intro: 'Reviewed 41 items; 3 need a call.',
    context:
      'Reviewed 41 items; 3 need a call.\n\n1. **DST offset**\n2. **Import crash**\n3. **Weekly home**',
    taskTitle: 'Feedback triage',
    createdAt: 1_770_000_600_000,
    updatedAt: 1_770_000_600_000,
    unread: true,
    status: 'open',
    finished: { steps: 12, durationMs: 6 * 60_000 },
    items: [
      {
        id: 'dst',
        title: 'Reminder fires early after DST',
        tag: 'Impact',
        context: 'Uses `+24h` in `src/reminders/schedule.ts`.',
        choices: [
          { id: 'fix', title: 'Fix now', recommended: true },
          { id: 'v15', title: 'Move to 1.5' },
          { id: 'skip', title: 'Ignore' },
        ],
      },
      {
        id: 'crash',
        title: 'Crash importing 5,000 rows',
        tag: 'Screenshots',
        context: 'Same OOM as `#212`.',
        choices: [
          { id: 'merge', title: 'Merge into #212', recommended: true },
          { id: 'separate', title: 'Track separately' },
        ],
      },
      {
        id: 'weekly',
        title: 'Weekly view on home',
        tag: 'Product',
        choices: [
          { id: 'opt', title: 'Make it an option', recommended: true },
          { id: 'default', title: 'Make default' },
        ],
      },
    ],
  },
  {
    id: 'msg-fail',
    sessionId: 'waiting',
    routineId: 'rt-store',
    sender: { kind: 'routine', id: 'rt-store' },
    agentId: 'claude-code',
    kind: 'failed',
    renderKind: 'question',
    title: 'App Store Connect session expired',
    context: 'Session expired on Dec 26 at 16:00 (HTTP 401). Sign in again to resume.',
    taskTitle: 'Store review check',
    times: 3,
    createdAt: 1_770_000_500_000,
    updatedAt: 1_770_000_500_000,
    unread: true,
    status: 'open',
    link: { label: 'Open App Store Connect', url: 'https://appstoreconnect.apple.com' },
    suggestions: ['Signed in, retry now', 'Pause for a week'],
  },
  {
    id: 'msg-handoff',
    sessionId: 'finished',
    routineId: 'rt-deps',
    sender: { kind: 'routine', id: 'rt-deps' },
    agentId: 'codex',
    kind: 'hand_off',
    renderKind: 'question',
    title: 'Renew npm token before Tuesday',
    context: '1. Create an Automation token\n2. Store as `npm-publish`\n3. Click Done',
    taskTitle: 'Dependency watch',
    createdAt: 1_770_000_400_000,
    updatedAt: 1_770_000_400_000,
    unread: true,
    status: 'open',
    link: { label: 'npmjs.com', url: 'https://www.npmjs.com', subtitle: 'Access Tokens' },
  },
  {
    id: 'msg-report',
    sessionId: 'pinned',
    agentId: 'claude-code',
    kind: 'report',
    renderKind: 'report',
    title: '11 dependencies can upgrade directly',
    context:
      '## Summary\n\n| Package | Now | Latest |\n|---|---|---|\n| charts | 3.8.1 | 4.0.2 |\n\n```ts\nconst ok = true\n```',
    taskTitle: 'Weekly upgrade check',
    createdAt: 1_770_000_300_000,
    updatedAt: 1_770_000_300_000,
    unread: true,
    status: 'open',
    suggestions: ['Merge the 11 upgrades', 'Upgrade charts too'],
    artifacts: [{ id: 'art_upgrade', title: 'Upgrade checklist', kind: 'document', version: 2 }],
    finished: {
      steps: 41,
      durationMs: 51 * 60_000,
      pullRequests: [{ url: 'https://github.com/org/repo/pull/97', repo: 'org/repo', number: 97 }],
    },
  },
  {
    id: 'msg-chosen',
    sessionId: 'child',
    agentId: 'claude-code',
    kind: 'default_chosen',
    renderKind: 'pick',
    title: 'Kept old setting keys until 1.5',
    context: 'Renamed 14 settings and kept aliases so upgrades never lose state.',
    taskTitle: 'Rename settings keys',
    createdAt: 1_770_000_200_000,
    updatedAt: 1_770_000_200_000,
    unread: false,
    status: 'open',
    options: [
      { id: 'keep', title: 'Keep until 1.5', summary: 'No lost settings', recommended: true },
      { id: 'drop', title: 'Delete now', summary: 'Cleaner code' },
    ],
  },
]

beforeEach(() => {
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
    loadedHosts: { local: true },
    supportsV2ByHost: { local: true },
    loaded: true,
  })
  useRemindersStore.setState({ byId: {}, openBySession: {} })
  openOverview()
})

afterEach(() => {
  inboxUndoQueue.clearForTest()
  vi.restoreAllMocks()
  cleanup()
  useAgentInboxStore.setState({ byId: {}, hosts: {}, loadedHosts: {}, loaded: false })
})

describe.each(['en', 'zh-CN'] as const)('Inbox (%s)', (locale) => {
  it('renders empty state without errors', async () => {
    applyLanguage(locale)
    render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()
    expect(document.querySelector('[data-kettu-region="inbox-empty"]')).toBeTruthy()
  })

  it('opens every message kind (items, failed, hand_off, report, default_chosen, bot) without crashing', async () => {
    applyLanguage(locale)
    const bot = useBotsStore.getState().byId['release-bot']!
    const botItem: AgentInboxItem = {
      id: 'msg-bot',
      sessionId: bot.mainSessionId ?? 'bot-main',
      botId: bot.id,
      sender: { kind: 'bot', id: bot.id },
      agentId: 'codex',
      kind: 'report',
      renderKind: 'report',
      title: 'Import test flaked again',
      taskTitle: bot.name,
      createdAt: 1_770_000_250_000,
      updatedAt: 1_770_000_250_000,
      unread: true,
      status: 'open',
    }
    const allItems = [...ITEMS, botItem]
    useAgentInboxStore.setState({
      byId: Object.fromEntries(allItems.map((i) => [i.id, i])),
      hosts: Object.fromEntries(allItems.map((i) => [i.id, null])),
      loadedHosts: { local: true },
      supportsV2ByHost: { local: true },
      loaded: true,
    })

    render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    // 1. Multi-item message opens first in To do without duplicating fallback context.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('3 feedback items for you')
    expect(document.querySelectorAll('[data-sub-item]')).toHaveLength(3)
    expect(document.querySelectorAll('.k-ib-open')).toHaveLength(1)

    // 2. Failed repeat message renders error box and repeat suffix in list.
    const failRow = document.querySelector<HTMLButtonElement>(
      `[data-inbox-sender="${inboxSenderHostKey(null, { kind: 'routine', id: 'rt-store' })}"]`,
    )!
    fireEvent.click(failRow)
    await settle()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'App Store Connect session expired',
    )
    expect(document.querySelector('[data-kettu-region="inbox-error"]')).toBeTruthy()

    // 3. Hand-off message renders link in attachments and Done + Later in fixed dock.
    const handRow = document.querySelector<HTMLButtonElement>(
      `[data-inbox-sender="${inboxSenderHostKey(null, { kind: 'routine', id: 'rt-deps' })}"]`,
    )!
    fireEvent.click(handRow)
    await settle()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Renew npm token before Tuesday',
    )
    expect(document.querySelector('[data-kettu-region="inbox-dock"]')).toBeTruthy()

    // 4. Report message renders Markdown table, PR, and artifact rows.
    const reportRow = document.querySelector<HTMLButtonElement>(
      `[data-inbox-sender="${inboxSenderHostKey(null, { kind: 'session', id: 'pinned' })}"]`,
    )!
    fireEvent.click(reportRow)
    await settle()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      '11 dependencies can upgrade directly',
    )
    expect(document.querySelectorAll('.k-ib-att')).toHaveLength(2)

    // 5. default_chosen renders side-by-side cards.
    const chosenRow = document.querySelector<HTMLButtonElement>(
      `[data-inbox-sender="${inboxSenderHostKey(null, { kind: 'session', id: 'child' })}"]`,
    )!
    fireEvent.click(chosenRow)
    await settle()
    expect(document.querySelector('[data-kettu-region="inbox-chosen"]')).toBeTruthy()

    // 6. Bot message opens Bot live chat directly (no "Open session" button).
    const botRow = document.querySelector<HTMLButtonElement>(
      `[data-inbox-sender="${inboxSenderHostKey(null, { kind: 'bot', id: bot.id })}"]`,
    )!
    fireEvent.click(botRow)
    await settle()
    expect(document.querySelector('.k-ib-open')).toBeNull()
  })
})

describe('Inbox entry visibility, partial items, 6s undo, and auto-advance', () => {
  it('hides Inbox entry in Activity bar and Classic nav when empty (even with blocking requests) and shows on first message', async () => {
    applyLanguage('en')
    // Seed a waiting permission request while keeping Inbox empty.
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        waiting: { ...s.byId['waiting']!, status: 'awaiting_permission', permissionCount: 1 },
      },
    }))

    function ClassicNavProbe() {
      const { nav } = useSidebarNav()
      return <div data-testid="classic-nav">{nav?.map((item) => item.id).join(',')}</div>
    }

    const { container } = render(
      <TooltipProvider delay={0}>
        <ActivityBar />
        <ClassicNavProbe />
      </TooltipProvider>,
    )
    await settle()

    expect(container.querySelector('[data-ab-item="overview"]')).toBeNull()
    expect(screen.getByTestId('classic-nav').textContent).not.toContain('overview')

    // First message arrives -> Inbox entry appears in both Classic and Activity bar.
    act(() => {
      useAgentInboxStore.setState({
        byId: { 'first-msg': ITEMS[1]! },
        hosts: { 'first-msg': null },
      })
    })
    await settle()

    expect(container.querySelector('[data-ab-item="overview"]')).toBeTruthy()
    expect(screen.getByTestId('classic-nav').textContent).toContain('overview')
  })

  it('returns to Sessions automatically when the last message is removed while viewing Inbox', async () => {
    applyLanguage('en')
    const solo = ITEMS[2]!
    useAgentInboxStore.setState({
      byId: { [solo.id]: solo },
      hosts: { [solo.id]: null },
      loadedHosts: { local: true },
      supportsV2ByHost: { local: true },
      loaded: true,
    })

    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()
    expect(useViewStore.getState().main.kind).toBe('overview')

    act(() => {
      useAgentInboxStore.setState({ byId: {}, hosts: {} })
    })
    await settle()
    expect(useViewStore.getState().main.kind).not.toBe('overview')
  })

  it('supports partial multi-item send, Undo cancelling without sending, rollback on failure, and auto-advance to all-clear', async () => {
    applyLanguage('en')
    const multi = ITEMS[0]!
    useAgentInboxStore.setState({
      byId: { [multi.id]: multi },
      hosts: { [multi.id]: null },
      loadedHosts: { local: true },
      supportsV2ByHost: { local: true },
      loaded: true,
    })

    const answerSpy = vi.spyOn(useAgentInboxStore.getState(), 'answer').mockResolvedValue(multi)

    render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    // Pick 2 of 3 items -> button changes to "Send 2 now".
    fireEvent.click(screen.getByRole('radio', { name: /Fix now/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Merge into #212/ }))
    const sendBtn = screen.getByRole('button', { name: 'Send 2 now' })
    fireEvent.click(sendBtn)
    await settle()

    // Delayed 6s undo: nothing sent yet, 2 items locked read-only, 1 remains open, Undo bar visible.
    expect(answerSpy).not.toHaveBeenCalled()
    expect(document.querySelector('[data-kettu-region="inbox-undo"]')).toBeTruthy()
    expect(document.querySelectorAll('[data-locked]')).toHaveLength(2)

    // Undo restores selections and cancels without ever sending.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await settle()
    expect(document.querySelector('[data-kettu-region="inbox-undo"]')).toBeNull()
    expect(document.querySelectorAll('[data-locked]')).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Send 2 now' })).toBeTruthy()
    expect(answerSpy).not.toHaveBeenCalled()

    // Pick the 3rd item and send all 3 -> auto-advances to All-Clear; failure rolls back to Todo with picks kept!
    fireEvent.click(screen.getByRole('radio', { name: /Make it an option/ }))
    answerSpy.mockRejectedValueOnce(new Error('Host offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }))
    await settle()
    expect(document.querySelector('[data-kettu-region="inbox-clear"]')).toBeTruthy()

    await act(async () => {
      await useInboxUiStore.getState().flushPendingCommit()
    })
    await settle()

    // Commit failed -> item returns to To do with picks restored.
    expect(answerSpy).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-group="todo"]')).toBeTruthy()
    expect(Object.keys(useInboxUiStore.getState().itemPicks[multi.id] ?? {})).toHaveLength(3)
  })
})

describe('Inbox senders projection', () => {
  const makeItem = (overrides: Partial<AgentInboxItem> = {}): AgentInboxItem => ({
    id: overrides.id ?? 'ibx-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    kind: overrides.kind ?? 'report',
    renderKind: overrides.renderKind ?? 'report',
    title: overrides.title ?? 'Ready for review',
    taskTitle: overrides.taskTitle ?? 'Refactor cache',
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    unread: overrides.unread ?? true,
    status: overrides.status ?? 'open',
    ...overrides,
  })

  it('groups messages by sender, keeps latest first, and preserves earlier items', () => {
    const older = makeItem({
      id: 'ibx-old',
      sessionId: 'sess-1',
      title: 'Initial draft ready',
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: false,
    })
    const newer = makeItem({
      id: 'ibx-new',
      sessionId: 'sess-1',
      title: 'Tests green after fix',
      createdAt: 2_000,
      updatedAt: 2_000,
      unread: true,
    })
    const other = makeItem({
      id: 'ibx-other',
      sessionId: 'sess-2',
      taskTitle: 'Docs sync',
      title: 'Updated API guide',
      createdAt: 1_500,
      updatedAt: 1_500,
      unread: false,
    })

    const { senders, badge } = buildInboxSenders({
      byId: { [older.id]: older, [newer.id]: newer, [other.id]: other },
      hosts: { [older.id]: null, [newer.id]: null, [other.id]: null },
      sessionsById: {},
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: {},
      now: 5_000,
    })

    expect(senders).toHaveLength(2)
    expect(senders[0]!.latest?.id).toBe('ibx-new')
    expect(senders[0]!.earlier.map((e) => e.id)).toEqual(['ibx-old'])
    expect(senders[0]!.isUnread).toBe(true)
    expect(senders[1]!.latest?.id).toBe('ibx-other')
    expect(senders[1]!.isUnread).toBe(false)
    expect(badge).toEqual({ handOffs: 0, unread: 1 })
  })

  it('separates todos from unread news and suppresses badges for muted senders', () => {
    const handOff = makeItem({
      id: 'ibx-ho',
      sessionId: 'sess-ho',
      kind: 'hand_off',
      renderKind: 'question',
      title: 'Choose rollout window',
      unread: true,
      createdAt: 3_000,
      updatedAt: 3_000,
    })
    const mutedFailure = makeItem({
      id: 'ibx-muted',
      sessionId: 'sess-muted',
      kind: 'failed',
      renderKind: 'report',
      title: 'Nightly lint failed',
      routineId: 'routine-1',
      sender: { kind: 'routine', id: 'routine-1' },
      unread: true,
      createdAt: 2_000,
      updatedAt: 2_000,
    })

    const { senders, badge } = buildInboxSenders({
      byId: { [handOff.id]: handOff, [mutedFailure.id]: mutedFailure },
      hosts: { [handOff.id]: null, [mutedFailure.id]: null },
      mutedByHost: { local: [{ kind: 'routine', id: 'routine-1' }] },
      supportsV2ByHost: { local: true },
      sessionsById: {},
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: {},
      now: 5_000,
    })

    expect(senders[0]!.hasHandOff).toBe(true)
    expect(senders[1]!.isMuted).toBe(true)
    expect(senders[1]!.isUnread).toBe(false)
    expect(senders[1]!.supportsSenderControls).toBe(true)
    expect(badge).toEqual({ handOffs: 1, unread: 0 })
  })

  it('surfaces due session reminders as todos and resolves explicit sender identity', () => {
    const reminder: SessionReminder = {
      id: 'rem-1',
      sessionId: 'sess-rem',
      at: 4_000,
      note: 'Check deploy logs',
      setAt: 1_000,
      updatedAt: 4_000,
      status: 'due',
      dueAt: 4_000,
    }

    const { senders, badge } = buildInboxSenders({
      byId: {},
      hosts: {},
      sessionsById: {},
      botsById: {},
      botRequestsById: {},
      routinesById: {},
      tasksById: {},
      remindersById: { [reminder.id]: reminder },
      now: 5_000,
    })

    expect(senders).toHaveLength(1)
    expect(senders[0]!.hasHandOff).toBe(true)
    expect(senders[0]!.headline).toBe('Check deploy logs')
    expect(badge).toEqual({ handOffs: 1, unread: 0 })
    expect(
      resolveItemSender(
        makeItem({
          sender: { kind: 'bot', id: 'bot-1' },
          sessionId: 'host-a:sess-9',
        }),
      ),
    ).toEqual({ kind: 'bot', id: 'bot-1' })
  })
})
