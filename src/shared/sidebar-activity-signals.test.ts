import { describe, expect, it } from 'vitest'
import { SIDEBAR_PAGES } from './settings'
import {
  aggregateActivitySessionsSignal,
  formatActivityBadgeCount,
  isActivitySessionsMainView,
  resolveActivityPageSignal,
  resolveHiddenPagesBadge,
  resolveLastViewedSessionTarget,
  resolveNewSessionBadge,
  resolveSessionsButtonBadge,
  resolveSessionsClickAction,
  resolveSessionsTooltipState,
  resolveSettingsBadge,
  type ActivityBotSignalView,
  type ActivityPageSignalsInput,
  type ActivitySessionSignalSummary,
} from './sidebar-activity-signals'

const EMPTY_SIGNALS: ActivityPageSignalsInput = {
  overviewWaiting: 0,
  routineSignal: null,
  routineRunningCount: 0,
  marketplaceSignal: null,
  remoteDesktop: { liveCount: 0, pausedCount: 0, agentCount: 0 },
}

describe('sidebar-activity-signals', () => {
  it('formats count pills with 9+ cap above 9', () => {
    expect(formatActivityBadgeCount(0)).toBe('')
    expect(formatActivityBadgeCount(-3)).toBe('')
    expect(formatActivityBadgeCount(1)).toBe('1')
    expect(formatActivityBadgeCount(9)).toBe('9')
    expect(formatActivityBadgeCount(10)).toBe('9+')
    expect(formatActivityBadgeCount(42)).toBe('9+')
  })

  it('maps each page signal to the right corner badge', () => {
    expect(
      resolveActivityPageSignal('overview', { ...EMPTY_SIGNALS, overviewWaiting: 2 })?.badge,
    ).toEqual({ kind: 'count', count: 2, label: '2' })
    expect(
      resolveActivityPageSignal('overview', { ...EMPTY_SIGNALS, overviewWaiting: 12 })?.badge,
    ).toEqual({ kind: 'count', count: 12, label: '9+' })
    expect(
      resolveActivityPageSignal('overview', {
        ...EMPTY_SIGNALS,
        overviewWaiting: 0,
        overviewUnread: 3,
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'blue' })
    expect(
      resolveActivityPageSignal('overview', {
        ...EMPTY_SIGNALS,
        overviewWaiting: 2,
        overviewUnread: 5,
      })?.badge,
    ).toEqual({ kind: 'count', count: 2, label: '2' })

    // Routines priority: waiting > failed > unread; a run alone shows nothing
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'waiting', count: 3 },
        routineRunningCount: 2,
      })?.badge,
    ).toEqual({ kind: 'count', count: 3, label: '3' })
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'failed' },
        routineRunningCount: 1,
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'danger' })
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
      }),
    ).toBeNull()
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'unread' },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'quiet' })

    // Marketplace: attention count vs blue update dot
    expect(
      resolveActivityPageSignal('marketplace', {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'attention', count: 3 },
      })?.badge,
    ).toEqual({ kind: 'count', count: 3, label: '3' })
    expect(
      resolveActivityPageSignal('marketplace', {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'updates', count: 2 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'blue' })

    // Remote Desktop: live green dot > paused hollow ring, whoever controls it
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 2, pausedCount: 1, agentCount: 1 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'green' })
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 2, pausedCount: 1, agentCount: 0 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'green' })
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 0, pausedCount: 1, agentCount: 0 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'ring' })

    // Usage and Artifacts never draw corner badges
    expect(resolveActivityPageSignal('usage', EMPTY_SIGNALS)).toBeNull()
    expect(resolveActivityPageSignal('artifacts', EMPTY_SIGNALS)).toBeNull()
  })

  it('aggregates hidden page signals for the More button by priority and sums waiting counts', () => {
    expect(resolveHiddenPagesBadge([], EMPTY_SIGNALS)).toBeNull()
    expect(resolveHiddenPagesBadge(['usage', 'artifacts'], EMPTY_SIGNALS)).toBeNull()

    // Sums waiting/attention counts across hidden pages (2 + 3 = 5, and caps at 9+).
    expect(
      resolveHiddenPagesBadge(['overview', 'marketplace', 'routines'], {
        ...EMPTY_SIGNALS,
        overviewWaiting: 2,
        marketplaceSignal: { kind: 'attention', count: 3 },
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
      }),
    ).toEqual({ kind: 'count', count: 5, label: '5' })

    expect(
      resolveHiddenPagesBadge(['overview', 'marketplace'], {
        ...EMPTY_SIGNALS,
        overviewWaiting: 6,
        marketplaceSignal: { kind: 'attention', count: 5 },
      }),
    ).toEqual({ kind: 'count', count: 11, label: '9+' })

    // Without waiting counts, error > live > update.
    expect(
      resolveHiddenPagesBadge(['routines', 'marketplace', 'remoteDesktop'], {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'failed' },
        marketplaceSignal: { kind: 'updates', count: 2 },
        remoteDesktop: { liveCount: 1, pausedCount: 0, agentCount: 0 },
      }),
    ).toEqual({ kind: 'dot', tone: 'danger' })

    expect(
      resolveHiddenPagesBadge(['routines', 'marketplace'], {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
        marketplaceSignal: { kind: 'updates', count: 2 },
      }),
    ).toEqual({ kind: 'dot', tone: 'blue' })

    expect(
      resolveHiddenPagesBadge(['marketplace'], {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'updates', count: 1 },
      }),
    ).toEqual({ kind: 'dot', tone: 'blue' })
  })

  it('resolves New session draft dot and Settings update dot', () => {
    expect(resolveNewSessionBadge(false)).toBeNull()
    expect(resolveNewSessionBadge(true)).toEqual({ kind: 'dot', tone: 'quiet' })
    expect(resolveSettingsBadge(false)).toBeNull()
    expect(resolveSettingsBadge(true)).toEqual({ kind: 'dot', tone: 'blue' })
  })

  it('keeps Sessions out of customizable SIDEBAR_PAGES', () => {
    expect((SIDEBAR_PAGES as readonly string[]).includes('sessions')).toBe(false)
  })

  it('lights Sessions only on regular sessions and Bot conversations, never alongside a page or Settings', () => {
    expect(isActivitySessionsMainView({ mainKind: 'session', settingsOpen: false })).toBe(true)
    expect(isActivitySessionsMainView({ mainKind: 'bot', settingsOpen: false })).toBe(true)
    expect(
      isActivitySessionsMainView({
        mainKind: 'bot-edit',
        botEditHasBotId: true,
        settingsOpen: false,
      }),
    ).toBe(true)

    // Mutually exclusive with New session, Settings, routine runs, New Bot, and every page.
    expect(
      isActivitySessionsMainView({
        mainKind: 'session',
        isRoutineRunSession: true,
        settingsOpen: false,
      }),
    ).toBe(false)
    expect(isActivitySessionsMainView({ mainKind: 'session', settingsOpen: true })).toBe(false)
    expect(isActivitySessionsMainView({ mainKind: 'bot', settingsOpen: true })).toBe(false)
    expect(
      isActivitySessionsMainView({
        mainKind: 'bot-edit',
        botEditHasBotId: false,
        settingsOpen: false,
      }),
    ).toBe(false)
    for (const kind of [
      'new',
      'launch',
      'overview',
      'artifacts',
      'artifact',
      'routines',
      'routine',
      'marketplace',
      'usage',
      'remote-desktop-hub',
      'remote-desktop',
      'task',
      'workflow-editor',
    ]) {
      expect(isActivitySessionsMainView({ mainKind: kind, settingsOpen: false })).toBe(false)
    }
  })

  it('resolves all 4 Sessions click cases plus fallback when no valid last session exists', () => {
    const last = { kind: 'session' as const, sessionId: 's1', projectPath: '/repo' }
    const lastBot = { kind: 'bot' as const, botId: 'bot-1' }

    // 1. Main = page/New session, Panel = Open -> go back to last session, panel stays open
    expect(
      resolveSessionsClickAction({
        mainIsSession: false,
        panelCollapsed: false,
        lastSession: last,
      }),
    ).toEqual({ kind: 'open-session', target: last, openPanel: false })

    // 2. Main = page/New session, Panel = Collapsed -> open panel AND go back to last session
    expect(
      resolveSessionsClickAction({
        mainIsSession: false,
        panelCollapsed: true,
        lastSession: lastBot,
      }),
    ).toEqual({ kind: 'open-session', target: lastBot, openPanel: true })

    // 3. Main = session, Panel = Collapsed -> open panel
    expect(
      resolveSessionsClickAction({ mainIsSession: true, panelCollapsed: true, lastSession: last }),
    ).toEqual({ kind: 'toggle-panel', openPanel: true })

    // 4. Main = session, Panel = Open -> collapse panel
    expect(
      resolveSessionsClickAction({ mainIsSession: true, panelCollapsed: false, lastSession: last }),
    ).toEqual({ kind: 'toggle-panel', openPanel: false })

    // Fallback: no valid last session -> only open panel if collapsed; stay put if open
    expect(
      resolveSessionsClickAction({ mainIsSession: false, panelCollapsed: true, lastSession: null }),
    ).toEqual({ kind: 'open-panel-only' })
    expect(
      resolveSessionsClickAction({
        mainIsSession: false,
        panelCollapsed: false,
        lastSession: null,
      }),
    ).toEqual({ kind: 'noop' })
  })

  it('drops deleted, archived, archived-project, or routine last viewed sessions on validation', () => {
    const sessionsById = {
      live: {
        id: 'live',
        archivedAt: null,
        origin: 'user' as const,
        projectPath: '/repo',
        title: 'Fix bug',
        task: null,
        bot: null,
      },
      archived: {
        id: 'archived',
        archivedAt: 1000,
        origin: 'user' as const,
        projectPath: '/repo',
        title: 'Old chat',
        task: null,
        bot: null,
      },
      archivedProj: {
        id: 'archivedProj',
        archivedAt: null,
        origin: 'user' as const,
        projectPath: '/old-repo',
        title: 'Hidden project chat',
        task: null,
        bot: null,
      },
      routineRun: {
        id: 'routineRun',
        archivedAt: null,
        origin: 'routine' as const,
        projectPath: '/repo',
        title: 'Nightly',
        task: null,
        bot: null,
      },
      botMain: {
        id: 'botMain',
        archivedAt: null,
        origin: 'bot_main' as const,
        projectPath: '/bot',
        title: 'Main',
        task: null,
        bot: { botId: 'b1', role: 'main' as const },
      },
    }
    const botsById = { b1: { id: 'b1', name: 'GitHub Issue' } }
    const sessionTitleOf = (s: { title?: string | null }) => s.title ?? 'Untitled'

    expect(
      resolveLastViewedSessionTarget({
        target: { kind: 'session', sessionId: 'live', projectPath: '/repo' },
        sessionsById,
        botsById,
        isSessionProjectArchived: (s) => s.projectPath === '/old-repo',
        sessionTitleOf,
      }),
    ).toEqual({
      target: { kind: 'session', sessionId: 'live', projectPath: '/repo' },
      title: 'Fix bug',
    })

    expect(
      resolveLastViewedSessionTarget({
        target: { kind: 'bot', botId: 'b1' },
        sessionsById,
        botsById,
        sessionTitleOf,
      }),
    ).toEqual({ target: { kind: 'bot', botId: 'b1' }, title: 'GitHub Issue' })

    expect(
      resolveLastViewedSessionTarget({
        target: { kind: 'session', sessionId: 'botMain', projectPath: '/bot' },
        sessionsById,
        botsById,
        sessionTitleOf,
      }),
    ).toEqual({ target: { kind: 'bot', botId: 'b1' }, title: 'GitHub Issue' })

    // Deleted, archived, archived-project, routine run, or deleted Bot all fall back to null.
    for (const target of [
      null,
      { kind: 'session' as const, sessionId: 'deleted', projectPath: '/repo' },
      { kind: 'session' as const, sessionId: 'archived', projectPath: '/repo' },
      { kind: 'session' as const, sessionId: 'archivedProj', projectPath: '/old-repo' },
      { kind: 'session' as const, sessionId: 'routineRun', projectPath: '/repo' },
      { kind: 'bot' as const, botId: 'deleted-bot' },
    ]) {
      expect(
        resolveLastViewedSessionTarget({
          target,
          sessionsById,
          botsById,
          isSessionProjectArchived: (s) => s.projectPath === '/old-repo',
          sessionTitleOf,
        }),
      ).toBeNull()
    }
  })

  it('shows Sessions signal dot only while collapsed with priority: needs you > error > unread', () => {
    const allActive = { waitingCount: 2, hasError: true, hasUnread: true }
    // Hidden while panel is open.
    expect(resolveSessionsButtonBadge(allActive, { collapsed: false })).toBeNull()
    // Priority order while collapsed (dots only, never numeric count pills).
    expect(resolveSessionsButtonBadge(allActive, { collapsed: true })).toEqual({
      kind: 'dot',
      tone: 'fox',
    })
    expect(
      resolveSessionsButtonBadge(
        { waitingCount: 0, hasError: true, hasUnread: true },
        { collapsed: true },
      ),
    ).toEqual({ kind: 'dot', tone: 'danger' })
    expect(
      resolveSessionsButtonBadge(
        { waitingCount: 0, hasError: false, hasUnread: true },
        { collapsed: true },
      ),
    ).toEqual({ kind: 'dot', tone: 'blue' })
    expect(
      resolveSessionsButtonBadge(
        { waitingCount: 0, hasError: false, hasUnread: false },
        { collapsed: true },
      ),
    ).toBeNull()
  })

  it('aggregates Sessions signals across sessions and Bots without double-counting or leaking archived/routine state', () => {
    const makeSession = (
      overrides: Partial<ActivitySessionSignalSummary> & { id: string },
    ): ActivitySessionSignalSummary => ({
      archivedAt: null,
      origin: 'user',
      status: 'ready',
      phase: null,
      attention: 'none',
      permissionCount: 0,
      directPermissionCount: 0,
      stillRunning: null,
      workPending: undefined,
      projectPath: '/repo',
      bot: null,
      ...overrides,
    })
    const makeBot = (
      overrides: Partial<ActivityBotSignalView> & { id: string },
    ): ActivityBotSignalView => ({
      paused: false,
      status: 'idle',
      needsYouCount: 0,
      activeCount: 0,
      unread: false,
      chats: [],
      createdAt: 0,
      defaultChatId: null,
      mainSessionId: null,
      ...overrides,
    })

    // Archived sessions, routine runs, and excluded hosts/projects are ignored.
    expect(
      aggregateActivitySessionsSignal({
        sessions: [
          makeSession({ id: 'arch', archivedAt: 10, permissionCount: 3, attention: 'error' }),
          makeSession({ id: 'rout', origin: 'routine', permissionCount: 2, status: 'running' }),
          makeSession({ id: 'away', projectPath: '/away', permissionCount: 4, status: 'failed' }),
        ],
        bots: [],
        isSessionExcluded: (s) => s.projectPath === '/away',
      }),
    ).toEqual({ waitingCount: 0, hasError: false, hasUnread: false })

    // Bot needsYouCount does not double-count with its bot_main / bot_work sessions.
    expect(
      aggregateActivitySessionsSignal({
        sessions: [
          makeSession({
            id: 'bm1',
            origin: 'bot_main',
            permissionCount: 1,
            attention: 'unread',
            bot: { botId: 'b1', role: 'main' },
          }),
          makeSession({
            id: 'bw1',
            origin: 'bot_work',
            directPermissionCount: 1,
            bot: { botId: 'b1', role: 'work' },
          }),
          makeSession({ id: 'u1', attention: 'unread' }),
        ],
        bots: [makeBot({ id: 'b1', needsYouCount: 1, status: 'needs_you' })],
      }),
    ).toEqual({ waitingCount: 1, hasError: false, hasUnread: true })

    // One folder question counts once, however many sessions above its card show it.
    const folder = (id: string, folderAsk: 'here' | 'below') =>
      makeSession({ id, attention: 'permission', folderAsk })
    const waitingOf = (...sessions: ActivitySessionSignalSummary[]) =>
      aggregateActivitySessionsSignal({ sessions, bots: [] }).waitingCount
    expect(waitingOf(folder('top', 'below'), folder('mid', 'below'), folder('low', 'here'))).toBe(1)
    expect(waitingOf(folder('a', 'here'), folder('b', 'here'))).toBe(2)
    expect(waitingOf(folder('top', 'below'))).toBe(1)
    expect(waitingOf(folder('a', 'here'), makeSession({ id: 'b', permissionCount: 2 }))).toBe(3)

    // Regular session + Bot errors and unread both surface cleanly.
    expect(
      aggregateActivitySessionsSignal({
        sessions: [makeSession({ id: 's-err', status: 'failed' })],
        bots: [makeBot({ id: 'b2', status: 'running', activeCount: 1, unread: true })],
      }),
    ).toEqual({ waitingCount: 0, hasError: true, hasUnread: true })

    // The user's own mark on a Bot's session counts, since the Bot itself is not unread for it.
    const marked = { attention: 'unread', manualUnread: true, bot: { botId: 'b3', role: 'main' } }
    const signal = (mark: Partial<ActivitySessionSignalSummary>) =>
      aggregateActivitySessionsSignal({
        sessions: [makeSession({ id: 'bm3', origin: 'bot_main', ...mark })],
        bots: [makeBot({ id: 'b3' })],
      }).hasUnread
    expect(signal(marked as Partial<ActivitySessionSignalSummary>)).toBe(true)
    expect(signal({ attention: 'unread', bot: { botId: 'b3', role: 'main' } })).toBe(false)
  })

  it('resolves Sessions tooltip variants across collapsed, waiting, elsewhere, and fallback states', () => {
    expect(
      resolveSessionsTooltipState({
        isLit: false,
        panelCollapsed: true,
        waitingCount: 2,
        lastSessionTitle: 'GitHub Issue',
      }),
    ).toEqual({ kind: 'waiting', count: 2 })

    expect(
      resolveSessionsTooltipState({
        isLit: false,
        panelCollapsed: false,
        waitingCount: 0,
        lastSessionTitle: 'GitHub Issue',
      }),
    ).toEqual({ kind: 'back-to', title: 'GitHub Issue' })

    expect(
      resolveSessionsTooltipState({
        isLit: true,
        panelCollapsed: false,
        waitingCount: 0,
        lastSessionTitle: 'GitHub Issue',
      }),
    ).toEqual({ kind: 'hide-list' })

    expect(
      resolveSessionsTooltipState({
        isLit: true,
        panelCollapsed: true,
        waitingCount: 0,
        lastSessionTitle: 'GitHub Issue',
      }),
    ).toEqual({ kind: 'show-list' })

    expect(
      resolveSessionsTooltipState({
        isLit: false,
        panelCollapsed: true,
        waitingCount: 0,
        lastSessionTitle: null,
      }),
    ).toEqual({ kind: 'show-list' })

    expect(
      resolveSessionsTooltipState({
        isLit: false,
        panelCollapsed: false,
        waitingCount: 0,
        lastSessionTitle: null,
      }),
    ).toEqual({ kind: 'label-only' })
  })
})
