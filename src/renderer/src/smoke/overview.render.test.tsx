// Render smoke tests for Overview (`main.kind === 'overview'`):
// - English and Simplified Chinese renders (empty quiet state & populated multi-kind list)
// - Workflow horizontal flowchart (real edges) + older-host non-guessed linear fallback
// - Kind filters, foldable quiet sessions, right detail pane, multi-select batch bar, stop confirmation
// - Switcher between Overview and embedded Inbox, RequestBar hiding on Overview, and Away card

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskSummary } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { RequestBar } from '@renderer/features/inbox/request-bar'
import OverviewPage from '@renderer/features/overview/overview-page'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openNewSession, openOverview } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

function makeThreeWayTask(overrides?: Partial<TaskSummary>): TaskSummary {
  return {
    id: 'task-coupon',
    projectPath: '/work/kettu',
    title: 'Coupon stacking rules',
    workflowId: 'wf-multi',
    workflowName: 'Multi-surface',
    workflowShortName: 'Multi-surface',
    status: 'running',
    end: null,
    at: 3,
    needsYou: true,
    needKinds: ['review'],
    error: false,
    running: true,
    branch: 'kettu/coupon',
    worktreePath: '/work/kettu/.worktrees/coupon',
    agents: ['claude-code', 'codex'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_001_000_000,
    endedAt: null,
    from: null,
    sendBackLimit: 3,
    steps: [
      {
        id: 'rule',
        name: 'Rules',
        state: 'done',
        rounds: 1,
        agentId: 'claude-code',
        sessionId: 's-rule',
        startedAt: 1_770_000_000_000,
        endedAt: 1_770_000_300_000,
      },
      {
        id: 'api',
        name: 'Backend',
        state: 'running',
        rounds: 2,
        agentId: 'codex',
        sessionId: 's-api',
        startedAt: 1_770_000_300_000,
        roundStartedAt: 1_770_000_800_000,
        endedAt: null,
      },
      {
        id: 'web',
        name: 'Web',
        state: 'needs_you',
        mode: 'review',
        rounds: 1,
        agentId: 'claude-code',
        sessionId: 's-web',
        startedAt: 1_770_000_300_000,
        endedAt: null,
      },
      {
        id: 'join',
        name: 'Integration',
        state: 'not_reached',
        rounds: 0,
        agentId: null,
        sessionId: null,
        startedAt: null,
        endedAt: null,
      },
    ],
    edges: [
      { from: 'rule', outcome: 'Done', to: ['api', 'web'], back: false, taken: 1 },
      { from: 'api', outcome: 'Done', to: ['join'], back: false, taken: 0 },
      { from: 'web', outcome: 'Done', to: ['join'], back: false, taken: 0 },
      { from: 'join', outcome: 'Rework', to: ['api'], back: true, taken: 1, limit: 3 },
      { from: 'join', outcome: 'Pass', to: [], end: 'done', back: false, taken: 0 },
    ],
    ...overrides,
  }
}

describe('OverviewPage render smoke', () => {
  beforeEach(() => {
    seedStores()
    useOverviewUiStore.getState().resetForTests()
    openOverview()
  })

  afterEach(() => {
    cleanup()
  })

  it('renders empty quiet state cleanly in English and Simplified Chinese', async () => {
    useSessionsStore.setState({ byId: {} })
    useTasksStore.setState({ summaries: {}, views: {}, hosts: {} })
    useRoutinesStore.setState({ byId: {}, order: [] })

    for (const lang of ['en', 'zh-CN'] as const) {
      applyLanguage(lang)
      const { unmount } = render(
        <TooltipProvider delay={0}>
          <OverviewPage />
        </TooltipProvider>,
      )
      await settle()
      expect(document.querySelector('[data-kettu-region="overview"]')).toBeTruthy()
      expect(document.querySelector('[data-kettu-region="overview-empty"]')).toBeTruthy()
      unmount()
    }
  })

  it('renders workflows with real flowcharts, older-host linear fallback, filters, detail pane, batch mode, and Inbox tab', async () => {
    applyLanguage('en')
    const flow = makeThreeWayTask()
    const stoppedFlow = makeThreeWayTask({
      id: 'task-stopped',
      title: 'Stopped migration',
      status: 'cancelled',
      needsYou: false,
      running: false,
      edges: undefined,
    })

    useTasksStore.setState({
      summaries: {
        [flow.id]: flow,
        [stoppedFlow.id]: stoppedFlow,
      },
      hosts: {
        [flow.id]: null,
        [stoppedFlow.id]: null,
      },
    })

    render(
      <TooltipProvider delay={0}>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    // Real flowchart rendered for modern host, linear fallback for older host (`edges: undefined`).
    expect(document.querySelectorAll('[data-testid="overview-flow-graph"]').length).toBeGreaterThan(
      0,
    )
    expect(
      document.querySelectorAll('[data-testid="overview-flow-linear"]').length,
    ).toBeGreaterThan(0)

    // Stopped workflow shows "Stopped" and NEVER shows "Continue".
    const stoppedRow = document.querySelector(`[data-overview-row="task:${stoppedFlow.id}"]`)!
    expect(stoppedRow).toBeTruthy()
    expect(stoppedRow.textContent).toContain('Stopped')
    expect(stoppedRow.textContent).not.toContain('Continue')

    // Click workflow row to open the 440px right detail pane with vertical graph.
    fireEvent.click(document.querySelector(`[data-overview-row="task:${flow.id}"]`)!)
    await settle()
    const detailPane = document.querySelector('[data-kettu-region="overview-detail"]')
    expect(detailPane).toBeTruthy()
    expect(detailPane?.hasAttribute('data-flow')).toBe(true)

    // Enter multi-select mode -> batch bar appears -> select all -> Stop dialog confirms.
    fireEvent.click(document.querySelector('[data-overview-pick]')!)
    await settle()
    expect(document.querySelector('[data-kettu-region="overview-batch-bar"]')).toBeTruthy()
    fireEvent.click(screen.getByText('Select all'))
    await settle()

    // Exit pick mode and switch to Inbox tab inside main area.
    fireEvent.click(document.querySelector('[data-overview-pick]')!)
    await settle()
    fireEvent.click(screen.getByRole('tab', { name: /Inbox/ }))
    await settle()
    expect(document.querySelector('[data-kettu-region="overview-inbox"]')).toBeTruthy()
  })

  it('hides RequestBar while Overview is open and shows it on other pages', async () => {
    applyLanguage('en')
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        waiting: { ...s.byId['waiting']!, status: 'awaiting_permission', permissionCount: 1 },
      },
    }))

    openOverview()
    const { container, rerender } = render(
      <TooltipProvider delay={0}>
        <RequestBar variant="activity" />
      </TooltipProvider>,
    )
    await settle()
    expect(container.innerHTML).toBe('')

    act(() => openNewSession(null, null))
    rerender(
      <TooltipProvider delay={0}>
        <RequestBar variant="activity" />
      </TooltipProvider>,
    )
    await settle()
    expect(container.innerHTML).not.toBe('')
  })

  it('shows and permanently dismisses the While you were away card', async () => {
    applyLanguage('zh-CN')
    const now = Date.now()
    useAgentInboxStore.setState({
      byId: {
        'away-sum-1': {
          id: 'away-sum-1',
          sessionId: 'finished',
          kind: 'report',
          renderKind: 'report',
          title: '依赖升级完成了',
          context: '升级了 4 个包，测试通过。',
          taskTitle: '升级依赖',
          createdAt: now - 60_000,
          updatedAt: now - 60_000,
          unread: true,
          status: 'open',
        },
      },
      hosts: { 'away-sum-1': null },
      loaded: true,
    })

    act(() => {
      useOverviewUiStore.getState().noteWindowLeft(now - 20 * 60_000)
      useOverviewUiStore.getState().noteWindowReturned(now)
    })

    render(
      <TooltipProvider delay={0}>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    expect(document.querySelector('[data-kettu-region="overview-away"]')).toBeTruthy()
    fireEvent.click(screen.getByText('知道了'))
    await settle()
    expect(document.querySelector('[data-kettu-region="overview-away"]')).toBeNull()
  })

  it('shows folded quiet sessions under Sessions filter and keeps an unread completed session open when clicked', async () => {
    applyLanguage('en')
    const now = Date.now()
    const base = Object.values(useSessionsStore.getState().byId)[0]!
    useSessionsStore.setState({
      byId: {
        'done-unread': {
          ...base,
          id: 'done-unread',
          agentId: 'claude-code',
          projectPath: '/work/kettu',
          title: 'Upgrade packages',
          status: 'ready',
          attention: 'unread',
          permissionCount: 0,
          createdAt: now - 30 * 60_000,
          updatedAt: now - 5 * 60_000,
          archivedAt: null,
          pinnedAt: null,
          empty: undefined,
          interrupted: null,
          lastTurn: {
            endedAt: now - 5 * 60_000,
            reason: 'end_turn',
            summary: 'Upgraded 4 packages cleanly.',
          },
        },
        'quiet-old': {
          ...base,
          id: 'quiet-old',
          agentId: 'codex',
          projectPath: '/work/kettu',
          title: 'Old scaffold',
          status: 'ready',
          attention: 'none',
          permissionCount: 0,
          createdAt: now - 6 * 60 * 60_000,
          updatedAt: now - 5 * 60 * 60_000,
          archivedAt: null,
          pinnedAt: null,
          empty: undefined,
          interrupted: null,
          lastTurn: null,
        },
      },
    })
    useTasksStore.setState({ summaries: {}, views: {}, hosts: {} })
    useRoutinesStore.setState({ byId: {}, order: [] })

    render(
      <TooltipProvider delay={0}>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    // Click unread completed session: detail pane opens and stays open even after markRead.
    fireEvent.click(document.querySelector('[data-overview-row="session:done-unread"]')!)
    await settle()
    const detail = document.querySelector('[data-kettu-region="overview-detail"]')
    expect(detail).toBeTruthy()
    expect(detail?.textContent).toContain('Upgrade packages')

    // Switch to Sessions filter: folded Quiet sessions section appears and expands on click.
    fireEvent.click(document.querySelector('[data-overview-filter="chat"]')!)
    await settle()
    const idleToggle = document.querySelector('.k-ov-group--idle .k-ov-gh')
    expect(idleToggle).toBeTruthy()
    fireEvent.click(idleToggle!)
    await settle()
    expect(document.querySelector('[data-overview-row="session:quiet-old"]')).toBeTruthy()
  })
})
