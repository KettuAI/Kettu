import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ToolbarItemButton, ToolbarMoreButton } from '@renderer/features/shell/toolbar-buttons'
import {
  activityButtonTone,
  activityItems,
  activitySummaryText,
  countActivityItems,
} from '@renderer/features/sidebar/activity-sessions'
import { ActivityView } from '@renderer/features/sidebar/activity-view'
import { SidebarList } from '@renderer/features/sidebar/app-sidebar'
import { collapsedFolderStatus } from '@renderer/features/sidebar/folder-status'
import { rowStatus } from '@renderer/features/sidebar/row-status'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearSelection } from '@renderer/stores/session-selection'
import {
  activeActivityTree,
  activityBucketVersion,
  projectSessionTree,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSidesStore } from '@renderer/stores/sides'
import { useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const SITE = '/Users/me/code/site'
MotionGlobalConfig.skipAnimations = true

let template: SessionSummary
const initialView = useViewStore.getState()
const initialSides = useSidesStore.getState()

const makeSummary = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  ...template,
  id,
  title: patch.title ?? id,
  updatedAt: patch.updatedAt ?? 2_000,
  lastTurn: patch.lastTurn === undefined ? { reason: 'end_turn', endedAt: 1_900 } : patch.lastTurn,
  ...patch,
})

const setSessions = (...list: SessionSummary[]) =>
  useSessionsStore.setState({
    byId: Object.fromEntries(list.map((summary) => [summary.id, summary])),
  })

async function mountView(ui: React.ReactNode) {
  const guard = mountGuard()
  const result = render(<TooltipProvider>{ui}</TooltipProvider>, guard.rootOptions)
  await settle()
  guard.expectNoCrash('Sidebar Activity & Side-chat UI')
  guard.restore()
  return result
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useHostsStore.setState((s) => ({ status: s.status && { ...s.status, hosts: [] } }))
  useProjectsStore.setState((s) => ({
    projects: s.projects.filter((project) => project.path === SITE),
  }))
  useTasksStore.setState({ summaries: {}, hosts: {} })
  useSidesStore.setState(initialSides, true)
  const finished = useSessionsStore.getState().byId['finished']!
  template = {
    ...finished,
    attention: 'none',
    status: 'ready',
    projectPath: SITE,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinnedAt: null,
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
  clearSelection()
  useViewStore.setState(initialView, true)
  useSidesStore.setState(initialSides, true)
})

function spyAgentRequest() {
  const kettu = window.kettu
  const calls: Array<{ method: string; params: unknown }> = []
  const request = (method: string, params?: unknown) => {
    calls.push({ method, params })
    if (method === 'sessions.markUnread') return Promise.resolve(undefined)
    return kettu.agents.request(method as never, params as never)
  }
  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
  return {
    calls,
    restore: () => Object.defineProperty(window, 'kettu', { value: kettu, configurable: true }),
  }
}

describe('Activity Completed header decoupling and toolbar unread sync (#12893)', () => {
  it('always shows Mark all read beside the overflow menu when unread and archivable items coexist', async () => {
    const reqSpy = spyAgentRequest()
    try {
      setSessions(
        makeSummary('done-1', { attention: 'unread' }),
        makeSummary('done-2', { attention: 'none' }),
        makeSummary('child-unread', { parentId: 'done-2', attention: 'unread' }),
      )
      act(() => useViewStore.setState({ sidebarView: 'activity' }))

      const { container } = await mountView(
        <>
          <ToolbarItemButton item="activity" side="right" />
          <ActivityView />
        </>,
      )

      const markAllBtn = container.querySelector<HTMLButtonElement>('[data-activity-mark-all-read]')
      const moreBtn = container.querySelector<HTMLButtonElement>('[data-activity-completed-more]')
      const toolbarBtn = container.querySelector<HTMLButtonElement>('[data-sidebar-activity]')
      expect(markAllBtn).not.toBeNull()
      expect(moreBtn).not.toBeNull()
      expect(toolbarBtn?.hasAttribute('data-activity-unread')).toBe(true)
      expect(toolbarBtn?.getAttribute('data-activity-unread-count')).toBe('2')
      expect(toolbarBtn?.getAttribute('aria-description')).toContain('2 unread')

      // Overflow menu carries Select and Archive all while Mark all read stays directly visible.
      fireEvent.click(moreBtn!)
      await settle()
      expect(screen.getByRole('menuitem', { name: 'Select' })).toBeTruthy()
      expect(screen.getByRole('menuitem', { name: 'Archive all completed' })).toBeTruthy()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      await settle()

      // Clicking Mark all read clears unread state (including folded child) without archiving rows.
      fireEvent.click(markAllBtn!)
      await settle()

      expect(reqSpy.calls).toContainEqual({
        method: 'sessions.markUnread',
        params: { sessionId: 'done-1', unread: false },
      })
      expect(reqSpy.calls).toContainEqual({
        method: 'sessions.markUnread',
        params: { sessionId: 'child-unread', unread: false },
      })
      expect(useSessionsStore.getState().byId['done-1']?.attention).toBe('none')
      expect(useSessionsStore.getState().byId['done-1']?.archivedAt).toBeNull()
      expect(useSessionsStore.getState().byId['child-unread']?.attention).toBe('none')
      expect(container.querySelector('[data-activity-mark-all-read]')).toBeNull()
      expect(container.querySelector('[data-activity-completed-more]')).not.toBeNull()
      expect(toolbarBtn?.hasAttribute('data-activity-unread')).toBe(false)
      expect(container.querySelector('[data-activity-dot="completed"]')).toBeNull()
    } finally {
      reqSpy.restore()
    }
  })

  it('unifies toolbar Activity dot with markable unread set and shows child-session source in tooltip', () => {
    const project = useProjectsStore.getState().projects[0]!
    const t = i18n.getFixedT('en', 'sidebar')

    // 1. Active foreground session with non-manual unread is not markable -> no unread dot.
    const shownUnreadById: Record<string, SessionSummary> = {
      active: makeSummary('active', { attention: 'unread' }),
    }
    const shownCounts = countActivityItems(shownUnreadById, {}, [project], {
      activeIds: new Set(['active']),
    })
    expect(shownCounts.unreadCompleted).toBe(0)
    expect(activityButtonTone(shownCounts)).toBeNull()

    // 2. Read parent with only folded sub-sessions unread -> reports exact count + sub-session source.
    const childOnlyById: Record<string, SessionSummary> = {
      parent: makeSummary('parent', { attention: 'none' }),
      sub1: makeSummary('sub1', { parentId: 'parent', attention: 'unread' }),
      sub2: makeSummary('sub2', { parentId: 'parent', attention: 'unread' }),
    }
    const childCounts = countActivityItems(childOnlyById, {}, [project])
    expect(childCounts.unreadCompleted).toBe(2)
    expect(childCounts.unreadCompletedChildOnly).toBe(true)
    expect(activityButtonTone(childCounts)).toBe('completed')
    expect(activitySummaryText(t, childCounts)).toContain('2 unread (sub-sessions)')
  })

  it('marks the toolbar overflow button only for what waits for the user', async () => {
    const { container } = await mountView(<ToolbarMoreButton folded={['activity']} />)
    const dotFor = async (patch: Partial<SessionSummary>) => {
      act(() => setSessions(makeSummary('only', patch)))
      await settle()
      const dot = container.querySelector('[data-activity-dot]')
      return dot?.getAttribute('data-activity-dot') ?? null
    }
    expect(await dotFor({ status: 'running', lastTurn: null })).toBeNull()
    expect(await dotFor({ attention: 'permission' })).toBe('waiting')
    expect(await dotFor({ attention: 'unread' })).toBeNull()
    fireEvent.click(container.querySelector('[data-toolbar-more]')!)
    await settle()
    expect(screen.getByRole('menuitem', { name: /1 unread/ })).toBeTruthy()
    expect(await dotFor({ interrupted: { at: 1_900, reason: 'restart' } })).toBe('interrupted')
  })
})

describe('Side-chat status propagation in sidebar, collapsed projects, and Activity (#12214)', () => {
  it('surfaces side-chat approval > running > unread in the trailing slot with bubble source indicator', async () => {
    const main = makeSummary('main-1', { title: 'Main work', lastTurn: null })
    const sideRunning = makeSummary('side-1', {
      parentId: 'main-1',
      status: 'running',
      phase: 'working',
      side: { of: 'main-1', access: 'read', readAt: 1_500 },
    })
    setSessions(main, sideRunning)

    const { container } = await mountView(<SidebarList />)
    const row = () =>
      container.querySelector<HTMLElement>('[data-sidebar-row][data-session-id="main-1"]')!

    // Main idle + side chat running -> fox-orange 9-dot TurnDots + subtle inline side-chat bubble.
    expect(row().querySelector('[data-side-status-origin="running"]')).not.toBeNull()
    expect(row().querySelector('[data-side-chat-source]')).not.toBeNull()
    expect(row().querySelector('[data-turn-dots]')).not.toBeNull()
    expect(row().querySelector('[data-side-status-origin]')?.getAttribute('title')).toBe(
      'Side chat running',
    )

    // Incremental side update: side chat finishes unread -> blue unread dot + side-chat bubble.
    const prevVer = activityBucketVersion(useSessionsStore.getState().byId)
    act(() => {
      useSessionsStore.getState().upsert({
        ...sideRunning,
        status: 'ready',
        phase: undefined,
        attention: 'unread',
        updatedAt: 3_000,
      })
    })
    await settle()
    expect(activityBucketVersion(useSessionsStore.getState().byId)).toBeGreaterThan(prevVer)
    expect(row().querySelector('[data-side-status-origin="unread"]')).not.toBeNull()
    expect(row().querySelector('[data-status="unread"]')).not.toBeNull()
    expect(row().querySelector('[data-side-status-origin]')?.getAttribute('title')).toBe(
      'Unread reply in side chat',
    )

    // Priority check: main running + side chat awaiting approval -> approval dot + side-chat bubble.
    act(() => {
      useSessionsStore.getState().upsertMany([
        { ...main, status: 'running', phase: 'working' },
        {
          ...sideRunning,
          status: 'awaiting_permission',
          attention: 'permission',
          permissionCount: 1,
          updatedAt: 4_000,
        },
      ])
    })
    await settle()
    expect(row().querySelector('[data-side-status-origin="waiting"]')).not.toBeNull()
    expect(row().querySelector('[data-status="waiting"]')).not.toBeNull()

    // Main running + side chat only unread -> main running wins, no side-chat bubble shown.
    act(() => {
      useSessionsStore.getState().upsert({
        ...sideRunning,
        status: 'ready',
        phase: undefined,
        attention: 'unread',
        permissionCount: 0,
        updatedAt: 5_000,
      })
    })
    await settle()
    expect(row().querySelector('[data-side-status-origin]')).toBeNull()
    expect(row().querySelector('[data-turn-dots]')).not.toBeNull()
  })

  it('aggregates side-chat status into collapsed project folders and the Activity view', async () => {
    const project = useProjectsStore.getState().projects[0]!
    const main = makeSummary('main-2', { title: 'Parser refactor', lastTurn: null })
    const side = makeSummary('side-2', {
      parentId: 'main-2',
      status: 'running',
      phase: 'working',
      side: { of: 'main-2', access: 'read', readAt: 1_500 },
    })
    setSessions(main, side)

    // Collapsed project folder reflects side-chat running state.
    const tree = projectSessionTree(useSessionsStore.getState().byId, project, [project])
    const folder = collapsedFolderStatus(tree, { collapsed: true })
    expect(folder?.kind).toBe('running')
    expect(folder?.counts.running).toBe(1)
    expect(rowStatus(tree[0]!, false)).toMatchObject({ running: true, sideOrigin: 'running' })

    // Activity view lists the idle main session under Running due to its active side chat.
    expect(activeActivityTree(useSessionsStore.getState().byId).map((n) => n.summary.id)).toEqual([
      'main-2',
    ])
    act(() => useViewStore.setState({ sidebarView: 'activity' }))
    const { container } = await mountView(<ActivityView />)
    const runningSection = container.querySelector('[data-activity-section="running"]')
    expect(runningSection?.querySelector('[data-session-id="main-2"]')).not.toBeNull()
    expect(runningSection?.querySelector('[data-side-status-origin="running"]')).not.toBeNull()

    // When the side chat finishes unread and is not open, it moves to Completed and can be marked read.
    act(() => {
      useSessionsStore.getState().upsert({
        ...side,
        status: 'ready',
        phase: undefined,
        attention: 'unread',
        updatedAt: 3_500,
      })
    })
    await settle()
    const completedSection = container.querySelector('[data-activity-section="completed"]')
    expect(completedSection?.querySelector('[data-session-id="main-2"]')).not.toBeNull()
    expect(completedSection?.querySelector('[data-side-status-origin="unread"]')).not.toBeNull()
    expect(container.querySelector('[data-activity-mark-all-read]')).not.toBeNull()

    // Opening that side chat in front clears its unread count from toolbar Activity counts.
    act(() => {
      useViewStore.setState({ main: { kind: 'session', sessionId: 'main-2' } as never })
      useSidesStore.setState((s) => ({
        bySession: {
          ...s.bySession,
          'main-2': {
            floats: ['side-2'],
            pending: [],
            away: null,
            front: {},
            free: {},
            zOrder: ['side-2'],
            setup: null,
            cannotAskHome: null,
            digesting: [],
          },
        },
      }))
    })
    const countsWhileViewingSide = countActivityItems(
      useSessionsStore.getState().byId,
      {},
      [project],
      { activeIds: new Set(['main-2', 'side-2']) },
    )
    expect(countsWhileViewingSide.unreadCompleted).toBe(0)
  })

  it('#14147: clicking an unread completed bot_main row clears its unread dot and count while keeping the row in Completed', async () => {
    const spy = spyAgentRequest()
    try {
      const baseBot = Object.values(useBotsStore.getState().byId)[0]!
      const releaseBot = {
        ...baseBot,
        id: 'release-bot',
        name: 'Release Bot',
        mainSessionId: 'bot-main-done',
        unread: true,
        chats: [
          {
            id: 'chat-main',
            kind: 'main' as const,
            sessionId: 'bot-main-done',
            title: 'Deploy checks completed',
            createdAt: 1_000,
            updatedAt: 2_000,
            archived: false,
          },
        ],
      }
      useBotsStore.setState((s) => ({
        byId: { ...s.byId, 'release-bot': releaseBot },
      }))
      const botMain = makeSummary('bot-main-done', {
        title: 'Deploy checks completed',
        origin: 'bot_main',
        attention: 'unread',
        bot: { botId: 'release-bot', botName: 'Release Bot', role: 'main' },
      })
      const emptyManualBot = makeSummary('bot-empty-manual', {
        title: 'Empty manual unread Bot chat',
        origin: 'bot_main',
        empty: true,
        attention: 'unread',
        manualUnread: true,
        bot: { botId: 'release-bot', botName: 'Release Bot', role: 'main' },
      })
      setSessions(botMain, emptyManualBot)
      act(() =>
        useViewStore.setState({
          sidebarView: 'activity',
          sidebarCollapsed: false,
          main: { kind: 'launch' },
        }),
      )

      const { container, unmount } = await mountView(
        <>
          <ToolbarItemButton item="activity" side="left" />
          <ActivityView />
        </>,
      )

      const row = (id = 'bot-main-done') =>
        container.querySelector<HTMLElement>(
          `[data-activity-section="completed"] [data-session-id="${id}"]`,
        )
      expect(row()).not.toBeNull()
      expect(row()!.querySelector('[data-status="unread"]')).not.toBeNull()
      expect(
        container
          .querySelector('[data-toolbar-item="activity"]')
          ?.getAttribute('data-activity-unread-count'),
      ).toBe('2')

      // Click the unread Bot row in Activity › Completed.
      const rowButton = row()!.querySelector<HTMLElement>('button[data-sidebar-row]') ?? row()!
      fireEvent.click(rowButton)
      await settle()

      // Unread dot and toolbar unread count update immediately, while the row stays in Completed.
      expect(spy.calls).toContainEqual({
        method: 'sessions.markUnread',
        params: { sessionId: 'bot-main-done', unread: false },
      })
      expect(useSessionsStore.getState().byId['bot-main-done']?.attention).toBe('none')
      expect(row()).not.toBeNull()
      expect(row()!.querySelector('[data-status="unread"]')).toBeNull()
      expect(
        container
          .querySelector('[data-toolbar-item="activity"]')
          ?.getAttribute('data-activity-unread-count'),
      ).toBe('1')

      // Clicking a manually-unread empty bot_main row also keeps it retained in Completed for this visit.
      const emptyBtn =
        row('bot-empty-manual')!.querySelector<HTMLElement>('button[data-sidebar-row]') ??
        row('bot-empty-manual')!
      fireEvent.click(emptyBtn)
      await settle()
      expect(
        container
          .querySelector('[data-toolbar-item="activity"]')
          ?.hasAttribute('data-activity-unread'),
      ).toBe(false)
      expect(row('bot-empty-manual')).not.toBeNull()

      // Archiving the Bot chat removes the retained bot_main row immediately; unarchiving restores it during the visit.
      act(() => {
        useBotsStore.setState((s) => ({
          byId: {
            ...s.byId,
            'release-bot': {
              ...releaseBot,
              chats: [{ ...releaseBot.chats[0]!, archived: true }],
            },
          },
        }))
      })
      await settle()
      expect(row()).toBeNull()
      act(() => {
        useBotsStore.setState((s) => ({
          byId: { ...s.byId, 'release-bot': releaseBot },
        }))
      })
      await settle()
      expect(row()).not.toBeNull()

      // Starting a new turn moves the retained Bot row back to Running.
      act(() => {
        useSessionsStore.getState().upsert({
          ...useSessionsStore.getState().byId['bot-main-done']!,
          status: 'running',
          phase: 'working',
        })
      })
      await settle()
      expect(row()).toBeNull()
      expect(
        container.querySelector(
          '[data-activity-section="running"] [data-session-id="bot-main-done"]',
        ),
      ).not.toBeNull()

      // Collapsing the sidebar resets visited retention after the turn finishes in front.
      act(() => {
        useSessionsStore.getState().upsert({
          ...useSessionsStore.getState().byId['bot-main-done']!,
          status: 'ready',
          phase: undefined,
          attention: 'none',
        })
        useViewStore.setState({ sidebarCollapsed: true, sidebarPeek: null, sidebarDrawer: false })
      })
      await settle()
      act(() => useViewStore.setState({ sidebarCollapsed: false }))
      await settle()
      expect(row()).toBeNull()
      expect(row('bot-empty-manual')).toBeNull()

      // Unmounting ActivityView (switching sidebar tab) also resets visited retention on remount.
      act(() => {
        useViewStore.setState({ main: { kind: 'launch' } })
        useSessionsStore.getState().upsert({
          ...useSessionsStore.getState().byId['bot-main-done']!,
          attention: 'unread',
        })
      })
      await settle()
      fireEvent.click(row()!.querySelector<HTMLElement>('button[data-sidebar-row]') ?? row()!)
      await settle()
      expect(row()).not.toBeNull()
      unmount()
      const remounted = await mountView(<ActivityView />)
      expect(
        remounted.container.querySelector(
          '[data-activity-section="completed"] [data-session-id="bot-main-done"]',
        ),
      ).toBeNull()
      remounted.unmount()

      // Direct unit checks on `activityItems`: cycle safety (`A -> B -> A` and self-cycle `C -> C`),
      // legacy `origin: undefined` root compatibility, and `SessionNode` reference reuse across calls.
      const cycA = makeSummary('cyc-a', { origin: 'bot_main', parentId: 'cyc-b', createdAt: 10 })
      const cycB = makeSummary('cyc-b', { origin: 'bot_main', parentId: 'cyc-a', createdAt: 20 })
      const cycSelf = makeSummary('cyc-self', {
        origin: undefined as unknown as SessionSummary['origin'],
        empty: true,
        parentId: 'cyc-self',
      })
      const cycleMap = { 'cyc-a': cycA, 'cyc-b': cycB, 'cyc-self': cycSelf }
      const project = useProjectsStore.getState().projects[0]!
      const visitedSet = new Set(['cyc-a', 'cyc-self'])
      const pass1 = activityItems(cycleMap, {}, [project], { visitedIds: visitedSet })
      const pass2 = activityItems(cycleMap, {}, [project], { visitedIds: visitedSet })
      expect(pass1.map((i) => i.id).sort()).toEqual(['cyc-a', 'cyc-self'])
      const node1 = (pass1.find((i) => i.id === 'cyc-a') as { node: unknown }).node
      const node2 = (pass2.find((i) => i.id === 'cyc-a') as { node: unknown }).node
      expect(node1).toBe(node2)

      // Finished subagents under a visited Bot chat stay in `node.subagents` only (never duplicated in
      // `node.children`), while non-subagent sub-sessions spawned under a subagent surface in `children`.
      const botRoot = makeSummary('vis-bot-root', { origin: 'bot_main', createdAt: 10 })
      const finishedSub = makeSummary('vis-sub', {
        origin: 'subagent',
        parentId: 'vis-bot-root',
        createdAt: 20,
      })
      const subChild = makeSummary('vis-sub-child', {
        origin: 'user',
        empty: true,
        parentId: 'vis-sub',
        createdAt: 30,
      })
      const subTreeMap = {
        'vis-bot-root': botRoot,
        'vis-sub': finishedSub,
        'vis-sub-child': subChild,
      }
      const subRes = activityItems(subTreeMap, {}, [project], {
        visitedIds: new Set(['vis-bot-root']),
      })
      const visRootItem = subRes.find((i) => i.id === 'vis-bot-root')
      expect(visRootItem?.kind).toBe('session')
      if (visRootItem?.kind === 'session') {
        expect(visRootItem.node.subagents.map((s) => s.id)).toEqual(['vis-sub'])
        expect(visRootItem.node.children.map((c) => c.summary.id)).toEqual(['vis-sub-child'])
      }
    } finally {
      spy.restore()
    }
  })
})
