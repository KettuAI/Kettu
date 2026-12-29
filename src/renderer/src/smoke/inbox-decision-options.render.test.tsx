// Regression tests for #13471: `post_inbox` with `kind: "hand_off"`, `renderKind: "decision"`,
// and `options` (without `items` or `preview`) must render clickable option buttons with titles,
// summaries, pros/cons, and recommended badge, and wire selection back to `agentInbox.answer`.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as sharedAgentInbox from '@shared/agent-inbox'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import InboxPage from '@renderer/features/inbox/inbox-page'
import { InboxSenderList } from '@renderer/features/inbox/inbox-sidebar-list'
import { inboxUndoQueue, useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useRemindersStore } from '@renderer/stores/reminders'
import { openOverview } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

function makeDecisionHandOff(overrides: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id: overrides.id ?? 'ibx-dec-1',
    sessionId: overrides.sessionId ?? 'running',
    sender: overrides.sender ?? { kind: 'session', id: 'running' },
    agentId: 'codex',
    kind: 'hand_off',
    renderKind: 'decision',
    title: 'Choose release strategy',
    context: 'Both approaches pass CI.\n\nPick the rollout plan you prefer.',
    taskTitle: 'Release decision',
    createdAt: 1_770_000_500_000,
    updatedAt: 1_770_000_500_000,
    unread: true,
    status: 'open',
    link: {
      label: 'Issue #1',
      subtitle: 'Feature request',
      url: 'https://example.com/issue/1',
    },
    facts: [{ label: 'Type', value: 'Enhancement' }],
    options: [
      {
        id: 'opt_a',
        title: 'Plan A',
        summary: 'Ship incrementally behind a flag',
        pros: ['Low rollout risk'],
        cons: ['Requires flag cleanup later'],
        recommended: true,
      },
      {
        id: 'opt_b',
        title: 'Plan B',
        summary: 'Enable directly for all users',
        pros: ['No feature flag overhead'],
        cons: ['Wider blast radius'],
      },
    ],
    ...overrides,
  }
}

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

describe('Inbox hand_off decision options (#13471)', () => {
  it.each(['en', 'zh-CN'] as const)(
    'renders clickable option buttons with recommended badge, summary, pros, and cons (%s)',
    async (locale) => {
      applyLanguage(locale)
      const item = makeDecisionHandOff()
      useAgentInboxStore.setState({
        byId: { [item.id]: item },
        hosts: { [item.id]: null },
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

      const region = document.querySelector('[data-kettu-region="inbox-options"]')
      expect(region).toBeTruthy()

      const optAButton = document.querySelector<HTMLButtonElement>('[data-option-id="opt_a"]')
      const optBButton = document.querySelector<HTMLButtonElement>('[data-option-id="opt_b"]')
      expect(optAButton).toBeTruthy()
      expect(optBButton).toBeTruthy()
      expect(optAButton?.hasAttribute('data-recommended')).toBe(true)
      expect(optBButton?.hasAttribute('data-recommended')).toBe(false)
      expect(optAButton?.textContent).toContain('Plan A')
      expect(optAButton?.textContent).toContain('Ship incrementally behind a flag')
      expect(optAButton?.textContent).toContain('Low rollout risk')
      expect(optAButton?.textContent).toContain('Requires flag cleanup later')
      expect(optBButton?.textContent).toContain('Plan B')
      expect(optBButton?.textContent).toContain('Enable directly for all users')
      expect(optBButton?.textContent).toContain('No feature flag overhead')
      expect(optBButton?.textContent).toContain('Wider blast radius')
    },
  )

  it('sends the selected option (and optional note) back to the originating session via Undo commit', async () => {
    applyLanguage('en')
    const item = makeDecisionHandOff({ unread: false })
    useAgentInboxStore.setState({
      byId: { [item.id]: item },
      hosts: { [item.id]: null },
      loadedHosts: { local: true },
      supportsV2ByHost: { local: true },
      loaded: true,
    })

    const kettuTarget = window.kettu as unknown as Record<string, unknown>
    const hadAgents = Object.prototype.hasOwnProperty.call(kettuTarget, 'agents')
    const prevAgents = kettuTarget['agents']
    kettuTarget['agents'] = {
      request: vi.fn(async () => null),
    }

    try {
      const answerSpy = vi.spyOn(useAgentInboxStore.getState(), 'answer').mockResolvedValue({
        ...item,
        status: 'done',
        done: { answer: { option: 'opt_a', text: 'Go ahead' }, at: Date.now(), label: 'Plan A' },
      })

      render(
        <TooltipProvider>
          <InboxSenderList variant="activity" />
          <InboxPage />
        </TooltipProvider>,
      )
      await settle()

      // Attach an optional note before clicking Plan A.
      const replyInput = screen.getByPlaceholderText('Reply')
      fireEvent.change(replyInput, { target: { value: 'Go ahead' } })

      const optAButton = document.querySelector<HTMLButtonElement>('[data-option-id="opt_a"]')!
      fireEvent.click(optAButton)
      await settle()

      // Delayed 6s Undo banner appears before commit fires; undo restores open state cleanly.
      expect(answerSpy).not.toHaveBeenCalled()
      expect(document.querySelector('[data-kettu-region="inbox-undo"]')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await settle()
      expect(document.querySelector('[data-kettu-region="inbox-undo"]')).toBeNull()
      expect(answerSpy).not.toHaveBeenCalled()

      // Click Plan A again and flush commit.
      const optAButtonAgain = document.querySelector<HTMLButtonElement>('[data-option-id="opt_a"]')
      expect(optAButtonAgain).toBeTruthy()
      fireEvent.click(optAButtonAgain!)
      await settle()

      await act(async () => {
        await useInboxUiStore.getState().flushPendingCommit()
      })
      await settle()

      expect(answerSpy).toHaveBeenCalledTimes(1)
      expect(answerSpy).toHaveBeenCalledWith(
        item.id,
        { option: 'opt_a', text: 'Go ahead' },
        'Plan A',
      )
      expect(
        sharedAgentInbox.shouldNotifySessionOnInboxAnswer(item, {
          option: 'opt_a',
          text: 'Go ahead',
        }),
      ).toBe(true)
      expect(
        sharedAgentInbox.formatAgentInboxFollowUpPrompt(item, {
          option: 'opt_a',
          text: 'Go ahead',
        }),
      ).toContain('"opt_a" (Plan A)')
    } finally {
      if (hadAgents) kettuTarget['agents'] = prevAgents
      else delete kettuTarget['agents']
    }
  })

  it('shows answered decision options as read-only with the chosen option marked', async () => {
    applyLanguage('en')
    const answered = makeDecisionHandOff({
      status: 'done',
      unread: false,
      done: { answer: { option: 'opt_b' }, at: 1_770_000_600_000, label: 'Plan B' },
    })
    useAgentInboxStore.setState({
      byId: { [answered.id]: answered },
      hosts: { [answered.id]: null },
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

    const optAButton = document.querySelector<HTMLButtonElement>('[data-option-id="opt_a"]')!
    const optBButton = document.querySelector<HTMLButtonElement>('[data-option-id="opt_b"]')!
    expect(optAButton.disabled).toBe(true)
    expect(optBButton.disabled).toBe(true)
    expect(optAButton.hasAttribute('data-chosen')).toBe(false)
    expect(optBButton.hasAttribute('data-chosen')).toBe(true)
  })
})
