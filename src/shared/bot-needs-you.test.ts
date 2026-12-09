import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChannelView, BotRequest, BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import {
  aggregateBotNeedsYou,
  collectDismissibleRequestIds,
  isDismissibleNeedsYouRequest,
} from './bot-needs-you'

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

describe('aggregateBotNeedsYou (#4325)', () => {
  it('aggregates every Needs you source and strictly marks only failed & approval_timeout as dismissible', () => {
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
      makeRequest('archived-failed', {
        status: 'failed',
        endedAt: NOW - 5_000,
        archivedAt: NOW - 1_000,
      }),
      makeRequest('superseded-failed', {
        status: 'failed',
        endedAt: NOW - 5_000,
        supersededBy: 'retry-2',
      }),
      makeRequest('other-bot-req', {
        botId: 'bot-2',
        status: 'failed',
        endedAt: NOW - 5_000,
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
      now: NOW,
    })

    const kinds = result.items.map((item) => item.kind)
    expect(kinds).toContain('request_waiting_user')
    expect(kinds).toContain('request_delivery')
    expect(kinds).toContain('grant_ask')
    expect(kinds).toContain('channel_reply')
    expect(kinds).toContain('channel_group')
    expect(kinds).toContain('chat_waiting')
    expect(kinds).toContain('workflow_needs_you')
    expect(kinds).toContain('request_approval_timeout')
    expect(kinds).toContain('request_failed')

    // Excluded items: failed-yesterday, delivery-merged, archived-failed, superseded-failed,
    // other-bot-req, joined group, archived chat, running/done workflows.
    expect(result.total).toBe(9)
    expect(result.actionableCount).toBe(7)
    expect(result.dismissibleCount).toBe(2)

    // Safety guarantee: ONLY failed-today and timeout-1 are dismissible.
    expect(result.dismissibleRequestIds.sort()).toEqual(['failed-today', 'timeout-1'])
    expect(collectDismissibleRequestIds(result.items).sort()).toEqual(['failed-today', 'timeout-1'])

    // Actionable items always appear before dismissible reminders.
    const firstDismissibleIdx = result.items.findIndex((i) => i.dismissible)
    expect(firstDismissibleIdx).toBe(result.actionableCount)
    expect(result.items.slice(0, firstDismissibleIdx).every((i) => !i.dismissible)).toBe(true)
    expect(result.items.slice(firstDismissibleIdx).every((i) => i.dismissible)).toBe(true)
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

    const result = aggregateBotNeedsYou({ bot, requests, sessionsById, now: NOW })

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

  it('validates isDismissibleNeedsYouRequest boundary conditions', () => {
    expect(
      isDismissibleNeedsYouRequest(makeRequest('a', { status: 'failed', endedAt: NOW }), NOW),
    ).toBe(true)
    expect(
      isDismissibleNeedsYouRequest(
        makeRequest('b', { status: 'approval_timeout', endedAt: YESTERDAY }),
        NOW,
      ),
    ).toBe(true)
    expect(
      isDismissibleNeedsYouRequest(
        makeRequest('c', { status: 'failed', endedAt: YESTERDAY, updatedAt: YESTERDAY }),
        NOW,
      ),
    ).toBe(false)
    expect(isDismissibleNeedsYouRequest(makeRequest('d', { status: 'waiting_user' }), NOW)).toBe(
      false,
    )
    expect(
      isDismissibleNeedsYouRequest(
        makeRequest('e', { status: 'failed', endedAt: NOW, archivedAt: NOW }),
        NOW,
      ),
    ).toBe(false)
    expect(
      isDismissibleNeedsYouRequest(
        makeRequest('f', { status: 'failed', endedAt: NOW, supersededBy: 'next' }),
        NOW,
      ),
    ).toBe(false)
  })
})
