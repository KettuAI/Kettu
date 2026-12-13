import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import {
  countOverviewStatusFilters,
  DEFAULT_OVERVIEW_RECENT_LIMIT,
  isRecentOverviewSessionEligible,
  matchesOverviewStatusFilter,
  OVERVIEW_STATES,
  overviewStatusBucket,
  selectRecentOverviewItems,
} from './overview-sessions'

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/repo/app',
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 100,
    updatedAt: 200,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makeBot(id: string, archivedChatSessionIds: string[] = []): BotView {
  return {
    id,
    name: `Bot ${id}`,
    handle: id,
    description: '',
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
    mainSessionId: `${id}-main`,
    chats: archivedChatSessionIds.map((sessionId, idx) => ({
      id: `chat-${idx}`,
      kind: 'topic',
      title: `Chat ${idx}`,
      sessionId,
      createdAt: 100,
      updatedAt: 200,
      archived: true,
    })),
    roleMarkdown: '',
    roleHash: 'hash',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: 200,
  } as unknown as BotView
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    workflowId: 'wf-1',
    workflowName: 'Release',
    projectPath: '/repo/app',
    status: 'done',
    at: 1,
    steps: [],
    agents: ['claude-code'],
    needsYou: false,
    running: false,
    unread: false,
    error: null,
    createdAt: 100,
    updatedAt: 200,
    archivedAt: null,
    ...overrides,
  } as TaskSummary
}

describe('overview status buckets and counts', () => {
  it('maps every Overview state to its lightweight status filter bucket', () => {
    expect(OVERVIEW_STATES).toEqual(['ready', 'you', 'running', 'waiting', 'stopped', 'recent'])
    expect(overviewStatusBucket('you')).toBe('pending')
    expect(overviewStatusBucket('ready')).toBe('pending')
    expect(overviewStatusBucket('stopped')).toBe('pending')
    expect(overviewStatusBucket('running')).toBe('running')
    expect(overviewStatusBucket('waiting')).toBe('running')
    expect(overviewStatusBucket('recent')).toBe('recent')
  })

  it('matches states against status filters cleanly', () => {
    for (const state of OVERVIEW_STATES) {
      expect(matchesOverviewStatusFilter(state, 'all')).toBe(true)
    }
    expect(matchesOverviewStatusFilter('you', 'pending')).toBe(true)
    expect(matchesOverviewStatusFilter('ready', 'pending')).toBe(true)
    expect(matchesOverviewStatusFilter('stopped', 'pending')).toBe(true)
    expect(matchesOverviewStatusFilter('running', 'pending')).toBe(false)
    expect(matchesOverviewStatusFilter('running', 'running')).toBe(true)
    expect(matchesOverviewStatusFilter('waiting', 'running')).toBe(true)
    expect(matchesOverviewStatusFilter('recent', 'running')).toBe(false)
    expect(matchesOverviewStatusFilter('recent', 'recent')).toBe(true)
    expect(matchesOverviewStatusFilter('ready', 'recent')).toBe(false)
  })

  it('computes disjoint status filter counts that sum to all', () => {
    const counts = countOverviewStatusFilters({
      waitingRequests: 3,
      ready: 2,
      running: 4,
      waitingBackground: 1,
      stopped: 1,
      recentTotal: 14,
    })
    expect(counts).toEqual({
      all: 25,
      pending: 6,
      running: 5,
      recent: 14,
    })
  })
})

describe('isRecentOverviewSessionEligible', () => {
  it('accepts idle user, non-empty bot_main, and project-visible completed bot_work sessions', () => {
    expect(isRecentOverviewSessionEligible(makeSession('u1'))).toBe(true)
    expect(isRecentOverviewSessionEligible(makeSession('u2', { scratch: true }))).toBe(true)
    expect(isRecentOverviewSessionEligible(makeSession('bm1', { origin: 'bot_main' }))).toBe(true)
    // Default bot_work is bot_private and hidden from Overview.
    expect(
      isRecentOverviewSessionEligible(
        makeSession('bw-priv', { origin: 'bot_work', status: 'closed' }),
      ),
    ).toBe(false)
    // Project-visible bot_work (explicit or via Bot default) appears in Overview.
    expect(
      isRecentOverviewSessionEligible(
        makeSession('bw1', {
          origin: 'bot_work',
          status: 'closed',
          bot: { botId: 'b1', role: 'work', visibility: 'project' },
        }),
      ),
    ).toBe(true)
    expect(
      isRecentOverviewSessionEligible(
        makeSession('bw2', {
          origin: 'bot_work',
          status: 'closed',
          bot: { botId: 'b1', role: 'work' },
        }),
        { bot: { showWorkInProjects: true } },
      ),
    ).toBe(true)
    expect(
      isRecentOverviewSessionEligible(
        makeSession('bw3', {
          origin: 'bot_work',
          status: 'closed',
          bot: { botId: 'b1', role: 'work', visibility: 'bot_private' },
        }),
        { bot: { showWorkInProjects: true } },
      ),
    ).toBe(false)
  })

  it('rejects archived, prepared, empty bot chats, archived projects, and internal origins', () => {
    expect(isRecentOverviewSessionEligible(makeSession('a1', { archivedAt: 123 }))).toBe(false)
    expect(
      isRecentOverviewSessionEligible(
        makeSession('p1', {
          prepared: { config: [], notices: [], openedAt: 100 } as SessionSummary['prepared'],
        }),
      ),
    ).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('u-arch'), { archivedProject: true })).toBe(
      false,
    )
    expect(
      isRecentOverviewSessionEligible(makeSession('bm-empty', { origin: 'bot_main', empty: true })),
    ).toBe(false)
    expect(
      isRecentOverviewSessionEligible(makeSession('bm-arch', { origin: 'bot_main' }), {
        archivedBotChat: true,
      }),
    ).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('sub1', { origin: 'subagent' }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('rt1', { origin: 'routine' }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('tk1', { origin: 'task' }))).toBe(false)
  })

  it('rejects any active, unread, errored, or approval-waiting session including escalated bot_work', () => {
    expect(isRecentOverviewSessionEligible(makeSession('r1', { status: 'running' }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('r2', { status: 'starting' }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('r3', { status: 'failed' }))).toBe(false)
    expect(
      isRecentOverviewSessionEligible(makeSession('r4', { status: 'awaiting_permission' })),
    ).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('r5', { permissionCount: 1 }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('r6', { attention: 'unread' }))).toBe(false)
    expect(isRecentOverviewSessionEligible(makeSession('r7', { attention: 'error' }))).toBe(false)
    expect(
      isRecentOverviewSessionEligible(
        makeSession('r8', { stillRunning: { commands: 1, subagents: 0, reportsBack: false } }),
      ),
    ).toBe(false)
    // Escalated bot_work waiting on approval after a prior turn must never leak into recent.
    expect(
      isRecentOverviewSessionEligible(
        makeSession('bw-wait', {
          origin: 'bot_work',
          status: 'awaiting_permission',
          permissionCount: 1,
          lastTurn: { reason: 'end_turn', endedAt: 150, workedMs: 5000 },
        }),
      ),
    ).toBe(false)
  })
})

describe('selectRecentOverviewItems', () => {
  it('merges recent sessions and finished read tasks ordered newest first', () => {
    const byId: Record<string, SessionSummary> = {
      s1: makeSession('s1', { updatedAt: 1000 }),
      s2: makeSession('s2', { updatedAt: 3000 }),
      s3: makeSession('s3', { updatedAt: 2000, status: 'running' }),
    }
    const tasks: Record<string, TaskSummary> = {
      t1: makeTask('t1', { updatedAt: 2500, status: 'done', unread: false }),
      t2: makeTask('t2', { updatedAt: 4000, status: 'done', unread: true }),
      t3: makeTask('t3', { updatedAt: 5000, status: 'running' }),
    }

    const result = selectRecentOverviewItems(byId, tasks)
    expect(result.total).toBe(3)
    expect(result.hasMore).toBe(false)
    expect(result.items.map((item) => item.id)).toEqual(['session:s2', 'task:t1', 'session:s1'])
  })

  it('excludes active subtrees, nested children, archived ancestors, archived bot chats, and archived projects', () => {
    const bot = makeBot('bot-1', ['bm-archived'])
    const byId: Record<string, SessionSummary> = {
      // Idle parent with a running child must stay in active work, not recent.
      'parent-active': makeSession('parent-active', { updatedAt: 5000 }),
      'child-running': makeSession('child-running', {
        parentId: 'parent-active',
        status: 'running',
        updatedAt: 5100,
      }),
      // Idle parent with an idle child: only parent is listed at top level.
      'parent-idle': makeSession('parent-idle', { updatedAt: 4000 }),
      'child-idle': makeSession('child-idle', { parentId: 'parent-idle', updatedAt: 4100 }),
      // Child of an archived parent must not surface.
      'parent-archived': makeSession('parent-archived', { archivedAt: 100, updatedAt: 3000 }),
      'child-of-archived': makeSession('child-of-archived', {
        parentId: 'parent-archived',
        updatedAt: 3100,
      }),
      // Archived bot chat must be excluded; active non-empty bot chat stays eligible.
      'bm-archived': makeSession('bm-archived', {
        origin: 'bot_main',
        bot: { botId: 'bot-1', botName: 'Bot 1', role: 'main' },
        updatedAt: 3500,
      }),
      'bm-live': makeSession('bm-live', {
        origin: 'bot_main',
        bot: { botId: 'bot-1', botName: 'Bot 1', role: 'main' },
        updatedAt: 2500,
      }),
      // Session in archived project is filtered out.
      'archived-proj': makeSession('archived-proj', {
        projectPath: '/repo/old',
        updatedAt: 6000,
      }),
      // Explicitly excluded session (e.g. already surfaced in activeRows).
      'already-active': makeSession('already-active', { updatedAt: 7000 }),
    }
    const tasks: Record<string, TaskSummary> = {
      'task-archived-proj': makeTask('task-archived-proj', {
        projectPath: '/repo/old',
        updatedAt: 6500,
      }),
      'task-excluded': makeTask('task-excluded', { updatedAt: 7500 }),
    }

    const result = selectRecentOverviewItems(byId, tasks, {
      excludeSessionIds: new Set(['already-active']),
      excludeTaskIds: new Set(['task-excluded']),
      bots: { 'bot-1': bot },
      isArchivedProject: (summary) => summary.projectPath === '/repo/old',
      isArchivedTaskProject: (projectPath) => projectPath === '/repo/old',
    })

    expect(result.items.map((item) => item.id)).toEqual(['session:parent-idle', 'session:bm-live'])
    expect(result.total).toBe(2)
  })

  it('caps returned items to limit and reports accurate total and hasMore', () => {
    const byId: Record<string, SessionSummary> = {}
    for (let i = 1; i <= DEFAULT_OVERVIEW_RECENT_LIMIT + 5; i++) {
      byId[`s-${i}`] = makeSession(`s-${i}`, { updatedAt: i * 100 })
    }

    const firstPage = selectRecentOverviewItems(byId, {})
    expect(firstPage.items).toHaveLength(DEFAULT_OVERVIEW_RECENT_LIMIT)
    expect(firstPage.total).toBe(DEFAULT_OVERVIEW_RECENT_LIMIT + 5)
    expect(firstPage.hasMore).toBe(true)
    expect(firstPage.items[0]!.id).toBe(`session:s-${DEFAULT_OVERVIEW_RECENT_LIMIT + 5}`)

    const expanded = selectRecentOverviewItems(
      byId,
      {},
      { limit: DEFAULT_OVERVIEW_RECENT_LIMIT * 2 },
    )
    expect(expanded.items).toHaveLength(DEFAULT_OVERVIEW_RECENT_LIMIT + 5)
    expect(expanded.hasMore).toBe(false)
  })
})
