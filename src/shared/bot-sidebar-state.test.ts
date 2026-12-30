import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import {
  collectBotWorkflowTasks,
  countVisibleRunningBotChats,
  resolveBotLiveSidebarState,
  resolveBotPanelStatus,
  resolveBotRowRunningHeader,
  resolveBotTasksEmptyState,
  resolveBotWorkingHost,
  shouldShowBotsSectionRunningBadge,
} from './bot-sidebar-state'
import enBotsLocale from './locales/en/bots.json'
import zhBotsLocale from './locales/zh-CN/bots.json'

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-pm',
    name: 'PM Bot',
    handle: 'pm',
    description: 'Project manager',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    },
    paused: false,
    createdAt: 100,
    updatedAt: 200,
    mainSessionId: 'main-s1',
    chats: [
      {
        id: 'c1',
        kind: 'main',
        title: 'Main',
        sessionId: 'main-s1',
        createdAt: 100,
        updatedAt: 200,
        archived: false,
      },
    ],
    roleMarkdown: '',
    roleHash: 'h',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: 200,
    ...overrides,
  } as BotView
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/repo/app',
    title: id,
    status: 'ready',
    createdAt: 100,
    updatedAt: 200,
    parentId: null,
    origin: 'bot_main',
    permissionCount: 0,
    archivedAt: null,
    pinnedAt: null,
    ...overrides,
  } as SessionSummary
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    workflowId: 'wf-1',
    workflowName: 'Release',
    projectPath: '/repo/app',
    status: 'running',
    at: 1,
    steps: [],
    agents: ['codex'],
    needsYou: false,
    running: true,
    unread: false,
    createdAt: 100,
    updatedAt: 200,
    pinnedAt: null,
    archivedAt: null,
    from: { sessionId: 'main-s1' },
    ...overrides,
  } as unknown as TaskSummary
}

describe('bot sidebar live working state & workflow attribution (#3981)', () => {
  it('flips to working immediately on optimistic pending send before bots.changed arrives', () => {
    const bot = makeBot({ status: 'idle', mainSessionId: null, chats: [] })
    const live = resolveBotLiveSidebarState({
      bot,
      openChats: [],
      chatSummaries: {},
      workSummaries: [],
      hasPendingSend: true,
      away: false,
    })

    expect(live.isLiveWorking).toBe(true)
    expect(live.liveWorkingCount).toBe(1)
    expect(live.effectiveStatus).toBe('running')
  })

  it('counts a chat as running while work its turn left behind goes on (#10150)', () => {
    const bot = makeBot()
    const live = (changes: Partial<SessionSummary>) =>
      resolveBotLiveSidebarState({
        bot,
        openChats: bot.chats!,
        chatSummaries: { 'main-s1': makeSummary('main-s1', changes) },
        workSummaries: [],
        hasPendingSend: false,
        away: false,
      })
    const agents = live({ stillRunning: { commands: 0, subagents: 2, reportsBack: true } })
    expect([agents.isLiveWorking, agents.liveWorkingCount, agents.liveForegroundCount]).toEqual([
      true,
      1,
      0,
    ])
    expect(live({ workPending: true }).effectiveStatus).toBe('running')
    expect(live({ status: 'running' }).liveForegroundCount).toBe(1)
    // A timer set for later keeps no Bot busy.
    const timer = live({
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
    })
    expect(timer.isLiveWorking).toBe(false)
  })

  it('flips to working immediately when an open Bot chat session is running or starting', () => {
    const bot = makeBot({ status: 'idle' })
    const openChats: BotChat[] = bot.chats!
    const live = resolveBotLiveSidebarState({
      bot,
      openChats,
      chatSummaries: {
        'main-s1': makeSummary('main-s1', { status: 'running' }),
      },
      workSummaries: [],
      hasPendingSend: false,
      away: false,
    })

    expect(live.isLiveWorking).toBe(true)
    expect(live.liveWorkingCount).toBe(1)
    expect(live.effectiveStatus).toBe('running')
  })

  it('reflects running and needs-you Bot-owned workflow tasks immediately', () => {
    const bot = makeBot({ status: 'idle' })
    const runningTask = makeTask('t-run', { title: 'Ship v0.1.61', needsYou: false })
    const waitingTask = makeTask('t-wait', { title: 'Approve deploy', needsYou: true })

    const runState = resolveBotLiveSidebarState({
      bot,
      openChats: bot.chats!,
      chatSummaries: {},
      workSummaries: [],
      workflowTasks: [runningTask],
      hasPendingSend: false,
      away: false,
    })
    expect(runState.isLiveWorking).toBe(true)
    expect(runState.singleWorkflowTitle).toBe('Ship v0.1.61')
    expect(runState.effectiveStatus).toBe('running')

    const waitState = resolveBotLiveSidebarState({
      bot,
      openChats: bot.chats!,
      chatSummaries: {},
      workSummaries: [],
      workflowTasks: [waitingTask],
      hasPendingSend: false,
      away: false,
    })
    expect(waitState.liveWaitingCount).toBe(1)
    expect(waitState.waitingWorkflowTitle).toBe('Approve deploy')
    expect(waitState.effectiveStatus).toBe('needs_you')

    const heldTask = makeTask('t-held', {
      title: 'Paused deploy',
      status: 'running',
      running: false,
      needsYou: false,
    })
    const heldState = resolveBotLiveSidebarState({
      bot,
      openChats: bot.chats!,
      chatSummaries: {},
      workSummaries: [],
      workflowTasks: [heldTask],
      hasPendingSend: false,
      away: false,
    })
    expect(heldState.isLiveWorking).toBe(false)
    expect(heldState.liveWorkingCount).toBe(0)
    expect(heldState.liveWaitingCount).toBe(0)
    expect(heldState.effectiveStatus).toBe('idle')
  })

  it('collects running workflow tasks started by any Bot chat or work request', () => {
    const bot = makeBot()
    const requests = [{ id: 'r1', botId: 'bot-pm', sessionId: 'work-s1' } as BotRequest]
    const summaries: Record<string, TaskSummary> = {
      t1: makeTask('t1', { from: { sessionId: 'main-s1' } }),
      t2: makeTask('t2', { from: { sessionId: 'work-s1' } }),
      t3: makeTask('t3', { from: { sessionId: 'user-session' } }),
      t4: makeTask('t4', { from: { sessionId: 'main-s1' }, status: 'done' }),
    }
    const found = collectBotWorkflowTasks(bot, requests, summaries)
    expect(found.map((t) => t.id).sort()).toEqual(['t1', 't2'])
  })

  it('shows the Bots section header running badge only when collapsed with active runs (#4940)', () => {
    expect(shouldShowBotsSectionRunningBadge({ open: true, runningCount: 0 })).toBe(false)
    expect(shouldShowBotsSectionRunningBadge({ open: true, runningCount: 1 })).toBe(false)
    expect(shouldShowBotsSectionRunningBadge({ open: true, runningCount: 4 })).toBe(false)

    expect(shouldShowBotsSectionRunningBadge({ open: false, runningCount: 1 })).toBe(true)
    expect(shouldShowBotsSectionRunningBadge({ open: false, runningCount: 3 })).toBe(true)

    expect(shouldShowBotsSectionRunningBadge({ open: false, runningCount: 0 })).toBe(false)
    expect(shouldShowBotsSectionRunningBadge({ open: false, runningCount: -1 })).toBe(false)
    expect(shouldShowBotsSectionRunningBadge({ open: false, runningCount: Number.NaN })).toBe(false)
    expect(
      shouldShowBotsSectionRunningBadge({ open: false, runningCount: Number.POSITIVE_INFINITY }),
    ).toBe(false)
  })
})

describe('bot parent row running summary while sub-chats expand (#5507)', () => {
  const makeChat = (id: string, sessionId: string | null, archived = false): BotChat => ({
    id,
    kind: id === 'c1' ? 'main' : 'user',
    title: id,
    sessionId,
    createdAt: 100,
    updatedAt: 200,
    archived,
  })

  it('hides relative time and keeps the nine-dot running indicator while sub-chats are collapsed', () => {
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: false,
        running: true,
        totalRunningCount: 2,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: true,
      hideTimeText: true,
      suppressRunningIndicator: false,
    })
  })

  it('suppresses duplicate parent running dots and time text when expanded sub-chats cover all runs', () => {
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: true,
        totalRunningCount: 2,
        visibleRunningChatCount: 2,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: true,
      suppressRunningIndicator: true,
    })

    // Defensive: visible running chats exceeding total still suppresses without negative counts
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: true,
        totalRunningCount: 1,
        visibleRunningChatCount: 2,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: true,
      suppressRunningIndicator: true,
    })
  })

  it('keeps the parent running nine-dot indicator for folded chats, background bot_work, or workflows', () => {
    // 2 visible running chats + 1 folded running chat beyond MAX_EXPANDED_CHATS (or background bot_work / workflow)
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: true,
        totalRunningCount: 3,
        visibleRunningChatCount: 2,
      }),
    ).toEqual({
      hasUnshownRunning: true,
      hideTimeText: true,
      suppressRunningIndicator: false,
    })

    // Background bot_work running while all visible sub-chats are idle
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: true,
        totalRunningCount: 2,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: true,
      hideTimeText: true,
      suppressRunningIndicator: false,
    })

    // Hidden run counted in totalRunningCount even before status.running flips
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: false,
        totalRunningCount: 1,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: true,
      hideTimeText: true,
      suppressRunningIndicator: false,
    })
  })

  it('keeps relative timestamps for idle, paused, offline, and invalid inputs without running dots', () => {
    // Idle collapsed bot
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: false,
        running: false,
        totalRunningCount: 0,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    })

    // Idle expanded bot
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: false,
        totalRunningCount: 0,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    })

    // Paused bot with a finishing background job still keeps paused state + relative time
    expect(
      resolveBotRowRunningHeader({
        away: false,
        paused: true,
        showSubchats: false,
        running: false,
        totalRunningCount: 1,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    })

    // Offline host
    expect(
      resolveBotRowRunningHeader({
        away: true,
        showSubchats: true,
        running: true,
        totalRunningCount: 2,
        visibleRunningChatCount: 0,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    })

    // Invalid numeric inputs
    expect(
      resolveBotRowRunningHeader({
        away: false,
        showSubchats: true,
        running: false,
        totalRunningCount: Number.NaN,
        visibleRunningChatCount: -1,
      }),
    ).toEqual({
      hasUnshownRunning: false,
      hideTimeText: false,
      suppressRunningIndicator: false,
    })
  })

  it('counts visible running sub-chats accurately including folded chats and optimistic sends', () => {
    const c1 = makeChat('c1', 's1')
    const c2 = makeChat('c2', 's2')
    const c3 = makeChat('c3', 's3')
    const openChats = [c1, c2, c3]
    const visibleChats = [c1, c2]

    // c1 running (visible), c2 awaiting permission (not counted as running), c3 running (folded)
    expect(
      countVisibleRunningBotChats({
        openChats,
        visibleChats,
        chatSummaries: {
          s1: makeSummary('s1', { status: 'running' }),
          s2: makeSummary('s2', { status: 'awaiting_permission', permissionCount: 1 }),
          s3: makeSummary('s3', { status: 'running' }),
        },
        defaultChatId: 'c1',
        pendingMain: false,
        away: false,
      }),
    ).toBe(1)

    // Optimistic pending send on a visible chat counts only when no open chat is live-running yet
    expect(
      countVisibleRunningBotChats({
        openChats,
        visibleChats,
        chatSummaries: {
          s1: makeSummary('s1', { status: 'ready' }),
          s2: makeSummary('s2', { status: 'ready' }),
        },
        defaultChatId: 'c1',
        pendingMain: true,
        away: false,
      }),
    ).toBe(1)

    // If a folded chat is live-running, pending send on a visible chat does not subtract the folded run
    expect(
      countVisibleRunningBotChats({
        openChats,
        visibleChats,
        chatSummaries: {
          s1: makeSummary('s1', { status: 'ready' }),
          s3: makeSummary('s3', { status: 'running' }),
        },
        defaultChatId: 'c1',
        pendingMain: true,
        away: false,
      }),
    ).toBe(0)

    // Away host always reports 0
    expect(
      countVisibleRunningBotChats({
        openChats,
        visibleChats,
        chatSummaries: {
          s1: makeSummary('s1', { status: 'running' }),
        },
        defaultChatId: 'c1',
        pendingMain: true,
        away: true,
      }),
    ).toBe(0)
  })
})

describe('bot right-panel status & empty-card consistency (#5879)', () => {
  it('distinguishes chat-only replies from active background work sessions in the header', () => {
    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: false,
        status: 'running',
        workingTotal: 0,
        totalWaiting: 0,
      }),
    ).toBe('replying')

    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: false,
        status: 'running',
        workingTotal: 2,
        totalWaiting: 0,
      }),
    ).toBe('working_on')

    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: false,
        status: 'idle',
        workingTotal: 0,
        totalWaiting: 1,
      }),
    ).toBe('waiting')

    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: false,
        status: 'idle',
        workingTotal: 0,
        totalWaiting: 0,
      }),
    ).toBe('idle')

    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: false,
        status: 'idle',
        workingTotal: 0,
        totalWaiting: 0,
        scheduledCount: 1,
      }),
    ).toBe('scheduled')

    expect(
      resolveBotPanelStatus({
        offline: true,
        paused: false,
        status: 'running',
        workingTotal: 0,
        totalWaiting: 0,
      }),
    ).toBe('offline')

    expect(
      resolveBotPanelStatus({
        offline: false,
        paused: true,
        status: 'running',
        workingTotal: 0,
        totalWaiting: 0,
      }),
    ).toBe('paused')
  })

  it('switches the Tasks empty card to a replying state when chat is running with no work sessions', () => {
    expect(
      resolveBotTasksEmptyState({
        isIdle: true,
        notDoneCount: 0,
        offline: false,
        paused: false,
        status: 'running',
      }),
    ).toBe('replying')

    expect(
      resolveBotTasksEmptyState({
        isIdle: true,
        notDoneCount: 0,
        offline: false,
        paused: false,
        status: 'idle',
      }),
    ).toBe('idle')

    expect(
      resolveBotTasksEmptyState({
        isIdle: true,
        notDoneCount: 0,
        offline: true,
        paused: false,
        status: 'running',
      }),
    ).toBe('idle')

    expect(
      resolveBotTasksEmptyState({
        isIdle: true,
        notDoneCount: 0,
        offline: false,
        paused: true,
        status: 'running',
      }),
    ).toBe('idle')

    expect(
      resolveBotTasksEmptyState({
        isIdle: true,
        notDoneCount: 2,
        offline: false,
        paused: false,
        status: 'running',
      }),
    ).toBe('none')

    expect(
      resolveBotTasksEmptyState({
        isIdle: false,
        notDoneCount: 0,
        offline: false,
        paused: false,
        status: 'running',
      }),
    ).toBe('none')
  })

  it('defines matching replying header and empty-card copy across locales', () => {
    for (const locale of [enBotsLocale, zhBotsLocale]) {
      expect(locale.profile.replying.trim().length).toBeGreaterThan(0)
      expect(locale.profile.replyingEmptyTitle.trim().length).toBeGreaterThan(0)
      expect(locale.profile.replyingEmptyHint).toContain('{{name}}')
    }
    expect(zhBotsLocale.profile.replying).not.toBe(zhBotsLocale.profile.working)
    expect(enBotsLocale.profile.replying).not.toBe(enBotsLocale.profile.working)
  })

  it('unifies Open session copy and defines compact 2A quick-action labels across locales (#6349)', () => {
    for (const locale of [enBotsLocale, zhBotsLocale]) {
      expect(locale.work.openSession).toBe(locale.tasks.openSession)
      expect(locale.delivery.openSession).toBe(locale.tasks.openSession)
      expect(locale.tasks.detailShort.trim().length).toBeGreaterThan(0)
      expect(locale.tasks.stopShort.trim().length).toBeGreaterThan(0)
      expect(locale.tasks.removeShort.trim().length).toBeGreaterThan(0)
      expect(locale.tasks.removeFromList.trim().length).toBeGreaterThan(0)
      expect(locale.tasks.queuedAt).toContain('{{position}}')
    }
    expect(zhBotsLocale.tasks.openSession).toBe('打开会话')
    expect(enBotsLocale.tasks.openSession).toBe('Open session')
  })
})

describe('resolveBotWorkingHost', () => {
  const req = (
    targetHostId: string | null,
    targetHostName: string,
    targetPlatform: 'darwin' | 'linux' | 'win32' = 'darwin',
  ) => ({ targetHostId, targetHostName, targetPlatform })

  it('hides the host chip when a Bot runs tasks on its own home host', () => {
    expect(resolveBotWorkingHost([], null)).toBeNull()
    expect(resolveBotWorkingHost([req(null, 'This Mac')], null)).toBeNull()
    expect(
      resolveBotWorkingHost(
        [req('host-remote', 'Mac Mini'), req('host-remote', 'Mac Mini')],
        'host-remote',
      ),
    ).toBeNull()
  })

  it('shows the target host chip only when all active tasks run on one other host', () => {
    expect(
      resolveBotWorkingHost([req('host-remote', 'Mac Mini'), req('host-remote', 'Mac Mini')], null),
    ).toEqual({ hostId: 'host-remote', name: 'Mac Mini', platform: 'darwin' })

    expect(
      resolveBotWorkingHost([req(null, 'Studio Mac'), req(null, 'Studio Mac')], 'host-remote'),
    ).toEqual({ hostId: null, name: 'Studio Mac', platform: 'darwin' })

    expect(resolveBotWorkingHost([req('host-linux', 'DevBox', 'linux')], 'host-remote')).toEqual({
      hostId: 'host-linux',
      name: 'DevBox',
      platform: 'linux',
    })
  })

  it('hides the host chip when active tasks span multiple hosts', () => {
    expect(
      resolveBotWorkingHost(
        [req('host-remote', 'Mac Mini'), req('host-linux', 'DevBox', 'linux')],
        'host-remote',
      ),
    ).toBeNull()
    expect(
      resolveBotWorkingHost(
        [req(null, 'Studio Mac'), req('host-linux', 'DevBox', 'linux')],
        'host-remote',
      ),
    ).toBeNull()
  })
})
