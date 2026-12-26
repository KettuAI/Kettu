// Render smoke test for the Inbox page and sidebar sender list:
// opens cleanly with messages and without messages, in English and Chinese.

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { SessionReminder } from '@shared/session-reminders'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import InboxPage from '@renderer/features/inbox/inbox-page'
import { InboxSenderList } from '@renderer/features/inbox/inbox-sidebar-list'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { buildInboxSenders, resolveItemSender } from '@renderer/features/inbox/senders-model'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { seedStores, settle } from './fixtures'

const ITEMS: AgentInboxItem[] = [
  {
    id: 'msg-report',
    sessionId: 'running',
    agentId: 'codex',
    kind: 'report',
    renderKind: 'report',
    title: 'The grid follows your week setting',
    context: 'Weeks without entries stay as empty rows, so the columns no longer jump.',
    taskTitle: 'Weekly habit grid view',
    createdAt: 1_770_000_200_000,
    updatedAt: 1_770_000_200_000,
    unread: true,
    status: 'open',
    suggestions: ['Merge it', 'Show me the phone version'],
    finished: {
      steps: 41,
      durationMs: 38 * 60_000,
      pullRequests: [
        { url: 'https://github.com/org/repo/pull/208', repo: 'org/repo', number: 208 },
      ],
    },
  },
  {
    id: 'msg-handoff',
    sessionId: 'waiting',
    agentId: 'claude-code',
    kind: 'hand_off',
    renderKind: 'question',
    title: 'Renew the npm token before Tuesday',
    context: 'Put the new one in the keychain under the same name.',
    taskTitle: 'Dependency watch',
    createdAt: 1_770_000_100_000,
    updatedAt: 1_770_000_100_000,
    unread: true,
    status: 'open',
    link: { label: 'npmjs.com', url: 'https://www.npmjs.com', subtitle: 'Access tokens' },
  },
]

beforeEach(() => {
  seedStores()
  useInboxUiStore.setState({
    selectedSenderKey: null,
    narrowOpened: false,
    sentReplies: {},
    requestCardOpen: false,
    activeRequestKey: null,
    enlargedDecision: null,
    inboxToast: null,
  })
})

afterEach(() => {
  cleanup()
  useAgentInboxStore.setState({ byId: {}, hosts: {}, loadedHosts: {}, loaded: false })
})

describe.each(['en', 'zh-CN'] as const)('Inbox (%s)', (locale) => {
  it('renders empty state without errors', async () => {
    applyLanguage(locale)
    useAgentInboxStore.setState({ byId: {}, hosts: {}, loadedHosts: { local: true }, loaded: true })
    render(
      <TooltipProvider>
        <InboxSenderList variant="activity" />
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()
    expect(document.querySelector('[data-kettu-region="inbox-empty"]')).toBeTruthy()
  })

  it('renders sender list and message view with items without errors', async () => {
    applyLanguage(locale)
    useAgentInboxStore.setState({
      byId: Object.fromEntries(ITEMS.map((i) => [i.id, i])),
      hosts: Object.fromEntries(ITEMS.map((i) => [i.id, null])),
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
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain(
      'The grid follows your week setting',
    )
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

  it('separates hand-offs from unread and suppresses unread dots for muted senders', () => {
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

  it('surfaces due session reminders as hand-offs and resolves explicit sender identity', () => {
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
