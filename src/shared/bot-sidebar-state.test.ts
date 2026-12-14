import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import {
  collectBotWorkflowTasks,
  resolveBotLiveSidebarState,
  resolveBotPanelStatus,
  resolveBotTasksEmptyState,
  resolveTaskBotOwner,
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

  it('resolves Bot owner for Bot-created Workflow tasks from session, chat, or request', () => {
    const bot = makeBot()
    const botsById = { [bot.id]: bot }
    const sessionsById = {
      'work-s9': makeSummary('work-s9', {
        origin: 'bot_work',
        bot: { botId: 'bot-pm', botName: 'PM Bot', role: 'work' },
      }),
    }
    const requestsById = {
      r1: { id: 'r1', botId: 'bot-pm', sessionId: 'work-unloaded' } as BotRequest,
    }

    expect(
      resolveTaskBotOwner({ from: { sessionId: 'work-s9' } }, sessionsById, botsById, requestsById),
    ).toEqual({ botId: 'bot-pm', botName: 'PM Bot' })

    expect(resolveTaskBotOwner({ from: { sessionId: 'main-s1' } }, {}, botsById, {})).toEqual({
      botId: 'bot-pm',
      botName: 'PM Bot',
    })

    expect(
      resolveTaskBotOwner({ from: { sessionId: 'work-unloaded' } }, {}, botsById, requestsById),
    ).toEqual({ botId: 'bot-pm', botName: 'PM Bot' })

    expect(
      resolveTaskBotOwner(
        { from: { sessionId: 'regular-user-session' } },
        {},
        botsById,
        requestsById,
      ),
    ).toBeNull()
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
})
