import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChannelView, BotRequest, BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import { aggregateBotNeedsYou } from './bot-needs-you'

const NOW = new Date(2026, 11, 9, 14, 0, 0).getTime()
const YESTERDAY = new Date(2026, 11, 8, 22, 0, 0).getTime()

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-1',
    name: 'Dev',
    handle: 'dev',
    description: 'Dev helper',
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
    createdAt: NOW - 100_000,
    updatedAt: NOW - 50_000,
    mainSessionId: 'chat-main-sess',
    chats: [
      {
        id: 'chat-main',
        kind: 'main',
        title: 'Main chat',
        sessionId: 'chat-main-sess',
        createdAt: NOW - 100_000,
        updatedAt: NOW - 10_000,
        archived: false,
      },
      {
        id: 'chat-2',
        kind: 'chat',
        title: 'Release prep',
        sessionId: 'chat-2-sess',
        createdAt: NOW - 80_000,
        updatedAt: NOW - 5_000,
        archived: false,
      },
      {
        id: 'chat-archived',
        kind: 'chat',
        title: 'Old archived chat',
        sessionId: 'chat-archived-sess',
        createdAt: NOW - 90_000,
        updatedAt: NOW - 85_000,
        archived: true,
      },
    ],
    roleMarkdown: '',
    roleHash: 'hash',
    status: 'needs_you',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: NOW - 5_000,
    channelReplies: [],
    grantAsks: [],
    ...overrides,
  } as BotView
}

function makeRequest(id: string, overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id,
    botId: 'bot-1',
    title: `Task ${id}`,
    prompt: 'Do work',
    status: 'waiting_user',
    source: { kind: 'main', sessionId: 'chat-main-sess' },
    agentId: 'codex',
    model: null,
    targetHostId: null,
    targetHostName: 'This Mac',
    targetPlatform: 'darwin',
    projectPath: '/repo/kettu',
    projectName: 'kettu',
    workspace: false,
    sessionId: `work-${id}`,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    startedAt: NOW - 55_000,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  } as BotRequest
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/bots/bot-1/workspace',
    title: `Session ${id}`,
    status: 'ready',
    createdAt: NOW - 100_000,
    updatedAt: NOW - 10_000,
    parentId: null,
    origin: 'bot_main',
    permissionCount: 0,
    archivedAt: null,
    pinnedAt: null,
    ...overrides,
  } as SessionSummary
}

function makeChannel(
  groups: Array<{ chatId: string; title: string; state: 'asking' | 'joined' }>,
): BotChannelView {
  return {
    channelKey: 'telegram',
    pluginId: 'plugin-telegram',
    pluginTitle: 'Telegram',
    title: { en: 'Telegram' },
    shortLabel: 'TG',
    mode: 'connections',
    capabilities: { direct: true, group: true },
    state: 'connected',
    config: { enabled: true },
    missingRequiredSettings: [],
    connections: [
      {
        botId: 'bot-1',
        state: 'connected',
        active: true,
        groups: groups.map((g, i) => ({
          chatId: g.chatId,
          title: g.title,
          state: g.state,
          at: NOW - 15_000 + i * 1_000,
          ask:
            g.state === 'asking'
              ? { text: 'Can Dev join?', at: NOW - 12_000 + i * 1_000 }
              : undefined,
        })),
      },
    ],
  } as unknown as BotChannelView
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Workflow ${id}`,
    workflowId: 'wf-1',
    workflowName: 'Ship PR',
    projectPath: '/repo/kettu',
    status: 'running',
    at: 1,
    steps: [
      {
        id: 's1',
        name: 'Review',
        state: 'needs_you',
        rounds: 1,
        startedAt: NOW - 20_000,
        sessionId: 'step-1',
        agentId: 'codex',
      },
    ],
    agents: ['codex'],
    needsYou: true,
    running: false,
    unread: false,
    createdAt: NOW - 40_000,
    updatedAt: NOW - 5_000,
    pinnedAt: null,
    archivedAt: null,
    from: { sessionId: 'chat-main-sess' },
    ...overrides,
  } as unknown as TaskSummary
}

describe('aggregateBotNeedsYou', () => {
  it('aggregates active actionable Needs you sources and excludes failed and approval_timeout requests', () => {
    const bot = makeBot({
      channelReplies: [
        {
          id: 'reply-1',
          chatId: 'chat-2',
          sessionId: 'chat-2-sess',
          entryId: 'entry-reply-1',
          channelKey: 'telegram',
          chatTitle: 'Ops group',
          createdAt: NOW - 25_000,
        },
      ],
      grantAsks: [
        {
          entryId: 'grant-1',
          sessionId: 'work-other',
          hostName: 'This Mac',
          projectName: 'website',
          level: 'write',
          expiresAt: NOW + 600_000,
        },
      ],
    })

    const requests: BotRequest[] = [
      makeRequest('waiting-1', { status: 'waiting_user', waitingUserSince: NOW - 50_000 }),
      makeRequest('timeout-1', {
        status: 'approval_timeout',
        releasedAt: NOW - 40_000,
        endedAt: YESTERDAY,
      }),
      makeRequest('failed-today', { status: 'failed', endedAt: NOW - 10_000 }),
      makeRequest('failed-yesterday', {
        status: 'failed',
        endedAt: YESTERDAY,
        updatedAt: YESTERDAY,
      }),
      makeRequest('delivery-waits', {
        status: 'delivered',
        endedAt: NOW - 20_000,
        delivery: {
          summary: 'Ready to deliver',
          rule: null,
          base: 'dev',
          checks: [],
          checksMs: null,
          steps: [],
          added: 10,
          removed: 2,
          files: 1,
          reportedAt: NOW - 20_000,
        },
      }),
      makeRequest('delivery-merged', {
        status: 'delivered',
        endedAt: NOW - 15_000,
        delivery: {
          summary: 'Merged PR',
          rule: 'merge',
          choice: 'merge',
          base: 'dev',
          checks: [],
          checksMs: null,
          steps: [{ kind: 'merge', state: 'done' }],
          added: 10,
          removed: 2,
          files: 1,
          reportedAt: NOW - 15_000,
        },
      }),
      makeRequest('archived-waiting', {
        status: 'waiting_user',
        archivedAt: NOW - 1_000,
      }),
      makeRequest('superseded-waiting', {
        status: 'waiting_user',
        supersededBy: 'retry-2',
      }),
      makeRequest('other-bot-req', {
        botId: 'bot-2',
        status: 'waiting_user',
      }),
    ]

    const channels = [
      makeChannel([
        { chatId: 'grp-1', title: 'Frontend Team', state: 'asking' },
        { chatId: 'grp-2', title: 'Joined Group', state: 'joined' },
      ]),
    ]

    const sessionsById: Record<string, SessionSummary> = {
      'chat-main-sess': makeSummary('chat-main-sess', {
        status: 'awaiting_permission',
        permissionCount: 1,
      }),
      'chat-archived-sess': makeSummary('chat-archived-sess', {
        status: 'awaiting_permission',
        permissionCount: 1,
      }),
    }

    const workflowTasks = [
      makeTask('wf-needs', { needsYou: true }),
      makeTask('wf-running', { needsYou: false }),
      makeTask('wf-done', { status: 'done', needsYou: true }),
    ]

    const result = aggregateBotNeedsYou({
      bot,
      requests,
      channels,
      sessionsById,
      workflowTasks,
    })

    const kinds = result.items.map((item) => item.kind)
    expect(kinds).toEqual([
      'request_waiting_user',
      'channel_reply',
      'request_delivery',
      'channel_group',
      'chat_waiting',
      'workflow_needs_you',
      'grant_ask',
    ])

    // Excluded items: failed-today, failed-yesterday, timeout-1, delivery-merged, archived/superseded,
    // other-bot-req, joined group, archived chat, running/done workflows.
    expect(result.total).toBe(7)
    for (let i = 1; i < result.items.length; i++) {
      expect(result.items[i]!.at).toBeGreaterThanOrEqual(result.items[i - 1]!.at)
    }
  })

  it('avoids duplicating chat_waiting when a chat only waits on an itemized grant_ask or escalated request', () => {
    const bot = makeBot({
      grantAsks: [
        {
          entryId: 'grant-main',
          sessionId: 'chat-main-sess',
          hostName: 'This Mac',
          projectName: 'kettu',
          level: 'read',
          expiresAt: NOW + 300_000,
        },
      ],
    })
    const sessionsById: Record<string, SessionSummary> = {
      'chat-main-sess': makeSummary('chat-main-sess', {
        status: 'awaiting_permission',
        permissionCount: 1,
      }),
      'chat-2-sess': makeSummary('chat-2-sess', {
        status: 'awaiting_permission',
        permissionCount: 2,
      }),
    }
    const requests = [
      makeRequest('esc-1', {
        status: 'waiting_user',
        escalatedSessionId: 'chat-2-sess',
        escalatedEntryId: 'esc-entry-1',
      }),
    ]

    const result = aggregateBotNeedsYou({ bot, requests, sessionsById })

    // chat-main-sess has permissionCount=1 covered by grant-main -> no duplicate chat_waiting.
    expect(
      result.items.some((i) => i.kind === 'chat_waiting' && i.sessionId === 'chat-main-sess'),
    ).toBe(false)
    // chat-2-sess has permissionCount=2, only 1 covered by esc-1 -> still surfaces chat_waiting with remaining count 1.
    const chat2 = result.items.find(
      (i) => i.kind === 'chat_waiting' && i.sessionId === 'chat-2-sess',
    )
    expect(chat2).toBeDefined()
    expect(chat2?.kind === 'chat_waiting' ? chat2.waitingCount : 0).toBe(1)
  })

  it('returns empty Needs you when only failed or approval_timeout requests exist without open chat cards', () => {
    const bot = makeBot()
    const requests = [
      makeRequest('failed-1', { status: 'failed', endedAt: NOW - 1_000 }),
      makeRequest('timeout-1', {
        status: 'approval_timeout',
        releasedAt: NOW - 2_000,
        escalatedSessionId: 'chat-main-sess',
      }),
    ]
    const sessionsById: Record<string, SessionSummary> = {
      'chat-main-sess': makeSummary('chat-main-sess', {
        status: 'ready',
        permissionCount: 0,
      }),
    }

    const withoutOpenCard = aggregateBotNeedsYou({ bot, requests, sessionsById })
    expect(withoutOpenCard.items).toEqual([])
    expect(withoutOpenCard.total).toBe(0)

    // If the timed-out card is still open in the chat, chat_waiting keeps that live card reachable.
    const withOpenCard = aggregateBotNeedsYou({
      bot,
      requests,
      sessionsById: {
        'chat-main-sess': makeSummary('chat-main-sess', {
          status: 'awaiting_permission',
          permissionCount: 1,
        }),
      },
    })
    expect(withOpenCard.items.map((item) => item.kind)).toEqual(['chat_waiting'])
    expect(withOpenCard.total).toBe(1)
  })
})
