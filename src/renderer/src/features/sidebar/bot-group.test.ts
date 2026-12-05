import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  DEFAULT_BOT_CHANNEL_CONFIG,
  type BotChannelView,
  type BotChat,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import {
  BOT_CHANNEL_RECONNECT_GRACE_MS,
  reconcileBotChannelGrace,
  type BotChannelGraceMap,
} from '@renderer/stores/bots'
import type { SessionNode } from '@renderer/stores/sessions'
import { SEARCH_ACTIONS } from '../search/search-model'
import { botSidebarIndicator, botSidebarSubtitle, connectedChannelLabels } from './bot-group-model'
import {
  botIdleSummary,
  botLastActivityAt,
  botRowLine,
  botScopeSummary,
  botStatus,
  botUnreadState,
  formatBotModelShort,
  readBotSidebarDensity,
  sortBotSidebarChats,
} from './bot-row-line'

function sampleBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot_1',
    name: 'Dev Manager',
    handle: 'dev-manager',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    limits: { maxConcurrent: 3, maxDaily: 50, timeLimitMinutes: 60, maxUnattendedRounds: 10 },
    paused: false,
    mainSessionId: null,
    createdAt: 0,
    updatedAt: 0,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function sampleChannel(overrides: Partial<BotChannelView> = {}): BotChannelView {
  return {
    channelKey: 'plugin:tg:telegram',
    pluginId: 'tg',
    pluginName: 'telegram-bot',
    pluginTitle: 'Telegram Bot',
    pluginIcon: null,
    channelId: 'telegram',
    title: { en: 'Telegram' },
    shortLabel: 'TG',
    capabilities: { direct: true, group: true, pairing: true, replyModes: ['summary'] },
    howToAsk: '@{{handle}} ...',
    missingRequiredSettings: [],
    config: { ...DEFAULT_BOT_CHANNEL_CONFIG, enabled: true, defaultBotId: 'bot_1' },
    state: 'connected',
    detail: '@demo_bot',
    connectedAt: 1_000,
    pairingCode: null,
    ...overrides,
  }
}

const mockT = ((key: string, options?: Record<string, unknown>): string => {
  if (options && 'count' in options) return `${key}:${String(options.count)}`
  return key
}) as unknown as TFunction<'bots'>

describe('Bot sidebar helpers', () => {
  it('exposes newBot in the global Cmd+K search action list', () => {
    expect(SEARCH_ACTIONS).toContain('newBot')
  })

  it('derives the sidebar subtitle by priority across paused, needs_you, offline, working, and idle states', () => {
    expect(
      botSidebarSubtitle(sampleBot({ paused: true, needsYouCount: 2 }), ['TG'], mockT),
    ).toEqual({
      text: 'status.paused',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ needsYouCount: 2 }), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subNeedsYou:2 · Feishu',
      tone: 'attention',
    })
    expect(botSidebarSubtitle(sampleBot({ pendingHostCount: 3 }), [], mockT)).toEqual({
      text: 'sidebar.pendingHost:3',
      tone: 'warning',
    })
    expect(
      botSidebarSubtitle(sampleBot({ activeCount: 2 }), ['Feishu', 'TG', 'GH'], mockT),
    ).toEqual({
      text: 'sidebar.subWorking:2 · Feishu / TG',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ status: 'running' }), [], mockT)).toEqual({
      text: 'status.running',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subReady · Feishu',
      tone: 'muted',
    })
    expect(
      botSidebarSubtitle(sampleBot({ description: 'Coordinates cross-project work' }), [], mockT),
    ).toEqual({
      text: 'Coordinates cross-project work',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), [], mockT)).toEqual({
      text: 'sidebar.subReady · @dev-manager',
      tone: 'muted',
    })
  })
})

describe('bot sidebar channel reconnect grace (#3475)', () => {
  const botWithDesc = sampleBot({
    description: 'Coordinates cross-project work',
    channels: {
      'plugin:tg:telegram': { enabled: true },
    },
  })

  it('keeps the channel subtitle stable across connected -> brief reconnect -> connected without flickering to description', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const reconnecting = [sampleChannel({ state: 'reconnecting', detail: 'timeout' })]

    let grace: BotChannelGraceMap = {}
    grace = reconcileBotChannelGrace(grace, connected, 10_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, connected, grace, 10_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Brief poll timeout drops the channel to reconnecting for 22s (within 30s grace).
    grace = reconcileBotChannelGrace(grace, reconnecting, 12_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, grace, 12_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Still within grace 22s after dropping.
    grace = reconcileBotChannelGrace(grace, reconnecting, 34_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, grace, 34_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Recovers back to connected -> stays calm with zero flicker to description.
    grace = reconcileBotChannelGrace(grace, connected, 35_000)
    expect(grace['plugin:tg:telegram']).toEqual({ status: 'connected' })
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, connected, grace, 35_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })
  })

  it('preserves the original grace deadline across reconnecting -> connecting retries and falls back once expired', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const reconnecting = [sampleChannel({ state: 'reconnecting' })]
    const connecting = [sampleChannel({ state: 'connecting' })]

    let grace: BotChannelGraceMap = reconcileBotChannelGrace({}, connected, 1_000)
    // Enters grace at t = 10_000 -> expires at 10_000 + BOT_CHANNEL_RECONNECT_GRACE_MS.
    grace = reconcileBotChannelGrace(grace, reconnecting, 10_000)
    const deadline = 10_000 + BOT_CHANNEL_RECONNECT_GRACE_MS
    expect(grace['plugin:tg:telegram']).toEqual({ status: 'reconnecting', graceUntil: deadline })

    // WebSocket retry switches to `connecting` halfway through; deadline must NOT extend.
    const nextGrace = reconcileBotChannelGrace(grace, connecting, 25_000)
    expect(nextGrace).toBe(grace)
    expect(connectedChannelLabels(botWithDesc, connecting, nextGrace, 25_000)).toEqual(['TG'])

    // Once the grace deadline is reached without recovery, fall back to the Bot description.
    const expiredGrace = reconcileBotChannelGrace(nextGrace, reconnecting, deadline)
    expect(expiredGrace['plugin:tg:telegram']).toBeUndefined()
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, expiredGrace, deadline),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })

    // Further reconnect attempts after expiry do not re-enter grace.
    const laterGrace = reconcileBotChannelGrace(expiredGrace, reconnecting, deadline + 5_000)
    expect(laterGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, reconnecting, laterGrace, deadline + 5_000)).toEqual(
      [],
    )
  })

  it('falls back immediately on error, off, disabled channel, missing settings, or Bot unbind', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const baseGrace = reconcileBotChannelGrace({}, connected, 10_000)

    const errored = [sampleChannel({ state: 'error', detail: 'Invalid bot token' })]
    const errorGrace = reconcileBotChannelGrace(baseGrace, errored, 11_000)
    expect(errorGrace['plugin:tg:telegram']).toBeUndefined()
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, errored, errorGrace, 11_000),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })

    const turnedOff = [
      sampleChannel({ state: 'off', config: { ...DEFAULT_BOT_CHANNEL_CONFIG, enabled: false } }),
    ]
    const offGrace = reconcileBotChannelGrace(baseGrace, turnedOff, 11_000)
    expect(offGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, turnedOff, offGrace, 11_000)).toEqual([])

    const missingSettings = [
      sampleChannel({ state: 'reconnecting', missingRequiredSettings: ['botToken'] }),
    ]
    const missingGrace = reconcileBotChannelGrace(baseGrace, missingSettings, 11_000)
    expect(missingGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, missingSettings, missingGrace, 11_000)).toEqual([])

    // Unbinding the channel from this Bot removes its label immediately even while in grace.
    const reconnecting = [sampleChannel({ state: 'reconnecting' })]
    const inGrace = reconcileBotChannelGrace(baseGrace, reconnecting, 11_000)
    const unboundBot = sampleBot({
      description: 'Coordinates cross-project work',
      channels: { 'plugin:tg:telegram': { enabled: false } },
    })
    expect(
      botSidebarSubtitle(
        unboundBot,
        connectedChannelLabels(unboundBot, reconnecting, inGrace, 11_000),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })
  })

  it('does not treat a never-connected channel as active while connecting or reconnecting', () => {
    const initialConnecting = [sampleChannel({ state: 'connecting', connectedAt: null })]
    const grace1 = reconcileBotChannelGrace({}, initialConnecting, 1_000)
    expect(grace1['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, initialConnecting, grace1, 1_000)).toEqual([])

    const initialReconnecting = [sampleChannel({ state: 'reconnecting', connectedAt: null })]
    const grace2 = reconcileBotChannelGrace(grace1, initialReconnecting, 2_000)
    expect(grace2['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, initialReconnecting, grace2, 2_000)).toEqual([])
  })

  it('keeps other healthy channels visible when one bound channel drops out of grace', () => {
    const multiBot = sampleBot({
      description: 'Coordinates cross-project work',
      channels: {
        'plugin:fs:feishu': { enabled: true },
        'plugin:tg:telegram': { enabled: true },
      },
    })
    const feishu = sampleChannel({
      channelKey: 'plugin:fs:feishu',
      pluginId: 'fs',
      channelId: 'feishu',
      shortLabel: 'Feishu',
      state: 'connected',
    })
    const tgConnected = sampleChannel({ state: 'connected' })
    const tgReconnecting = sampleChannel({ state: 'reconnecting' })

    let grace = reconcileBotChannelGrace({}, [feishu, tgConnected], 10_000)
    grace = reconcileBotChannelGrace(grace, [feishu, tgReconnecting], 12_000)
    expect(
      botSidebarSubtitle(
        multiBot,
        connectedChannelLabels(multiBot, [feishu, tgReconnecting], grace, 12_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · Feishu / TG', tone: 'muted' })

    // After TG's grace expires, Feishu remains shown calmly.
    const expiredAt = 12_000 + BOT_CHANNEL_RECONNECT_GRACE_MS
    grace = reconcileBotChannelGrace(grace, [feishu, tgReconnecting], expiredAt)
    expect(
      botSidebarSubtitle(
        multiBot,
        connectedChannelLabels(multiBot, [feishu, tgReconnecting], grace, expiredAt),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · Feishu', tone: 'muted' })
  })
})

describe('bot sidebar unread indicator and priority (#3473)', () => {
  it('orders indicator priority as needs_you > running/active work > unread > pending_host > idle', () => {
    // needsYou wins over running, activeCount, unread, and pendingHost.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'needs_you',
          needsYouCount: 2,
          activeCount: 1,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'needs_you', count: 2 })

    // Running main turn wins over unread and pendingHost.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'running',
          activeCount: 0,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'running', activeCount: 0 })

    // Active dispatched work wins over unread even if status lags behind.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          activeCount: 2,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'running', activeCount: 2 })

    // Unseen completed work (main reply or dispatched task) shows unread when not actively viewing.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          pendingHostCount: 1,
          unread: true,
        }),
        { active: false },
      ),
    ).toEqual({ kind: 'unread' })

    // Actively viewing the Bot suppresses the unread dot and falls through cleanly.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          unread: true,
        }),
        { active: true },
      ),
    ).toEqual({ kind: 'idle' })

    // Pending offline host shows when not needs_you, running, or unread.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          pendingHostCount: 3,
          unread: false,
        }),
      ),
    ).toEqual({ kind: 'pending_host', count: 3 })

    // Calm idle state shows no indicator.
    expect(botSidebarIndicator(sampleBot())).toEqual({ kind: 'idle' })
  })

  it('prefers waitingTitle over the work session title on the Bot needs-you sidebar line (#3901)', () => {
    const bot = sampleBot({ id: 'bot_1', status: 'needs_you', needsYouCount: 1 })
    const waitingReq: BotRequest = {
      id: 'req_1',
      botId: 'bot_1',
      source: { kind: 'main' },
      title: 'Deploy checkout service',
      waitingTitle: 'Approve production push',
      prompt: 'Deploy',
      targetHostId: null,
      targetHostName: 'Mac',
      targetPlatform: 'darwin',
      projectPath: '/repo/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      branch: null,
      worktree: false,
      dedupKey: null,
      scope: { level: 'commands', web: true },
      sessionId: 'work_1',
      status: 'waiting_user',
      summary: null,
      error: null,
      createdAt: 1_000,
      updatedAt: 2_000,
      startedAt: 1_000,
      endedAt: null,
      archivedAt: null,
    }
    expect(botRowLine(bot, [waitingReq])).toEqual({
      kind: 'needs',
      title: 'Approve production push',
    })
    expect(botRowLine(bot, [{ ...waitingReq, waitingTitle: null }])).toEqual({
      kind: 'needs',
      title: 'Deploy checkout service',
    })
  })
})

function sampleSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess_1',
    agentId: 'claude-code',
    projectPath: '/repo/app',
    scratch: false,
    title: 'Main chat',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentId: null,
    origin: 'bot_main',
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

function sampleChat(overrides: Partial<BotChat> = {}): BotChat {
  return {
    id: 'chat_main',
    kind: 'main',
    title: 'Main chat',
    sessionId: 'sess_main',
    archived: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  }
}

describe('Bot 侧边栏方案 A 卡片模型与未读彻底消除', () => {
  it('即使存在未点开的 bot_work 历史未读会话，也不再将侧边栏 Bot 蓝点锁死', () => {
    const bot = sampleBot({ id: 'bot_1', unread: false })
    const unreadWorkNode: SessionNode = {
      summary: sampleSession({
        id: 'work_1',
        origin: 'bot_work',
        attention: 'unread',
      }),
      children: [],
      subagents: [],
      own: { permissionCount: 0, running: false },
      permissionCount: 0,
      running: false,
    }
    const viewingUnread = botUnreadState(bot, [sampleChat()], {}, true)
    expect(viewingUnread.hasUnread).toBe(false)
    expect(botStatus(bot, [unreadWorkNode], viewingUnread, false).unread).toBe(false)

    // 即使不在查看该 Bot，只要 Bot 自身和开放对话都已读，bot_work 也不会制造幽灵蓝点。
    const awayUnread = botUnreadState(bot, [sampleChat()], {}, false)
    expect(awayUnread.hasUnread).toBe(false)
    expect(botStatus(bot, [unreadWorkNode], awayUnread, false).unread).toBe(false)
  })

  it('精确追踪多对话未读，并在离开后聚合、查看时抑制卡片蓝点', () => {
    const chats = [
      sampleChat({ id: 'c_main', sessionId: 's_main', updatedAt: 1_000 }),
      sampleChat({
        id: 'c_new',
        kind: 'user',
        title: 'New chat',
        sessionId: 's_new',
        updatedAt: 3_000,
      }),
    ]
    const byId: Record<string, SessionSummary> = {
      s_main: sampleSession({ id: 's_main', attention: 'none', updatedAt: 1_000 }),
      s_new: sampleSession({ id: 's_new', attention: 'unread', updatedAt: 5_000 }),
    }
    const notViewing = botUnreadState(sampleBot({ unread: false }), chats, byId, false)
    expect(notViewing.hasUnread).toBe(true)
    expect(notViewing.latestUnreadChatId).toBe('c_new')
    expect([...notViewing.unreadChatIds]).toEqual(['c_new'])

    // 正在查看该 Bot 时卡片本身不滞留蓝点，但仍保留未读对话集合供展开子列表精确标点。
    const whileViewing = botUnreadState(sampleBot({ unread: true }), chats, byId, true)
    expect(whileViewing.hasUnread).toBe(false)
    expect([...whileViewing.unreadChatIds]).toEqual(['c_new'])
  })

  it('空闲摘要优先展示最新回复摘要，其次完成任务、职责首句、私密标记与 handle 兜底', () => {
    const chat = sampleChat({ sessionId: 's_main', updatedAt: 5_000 })
    const withReply = botIdleSummary(
      sampleBot({ description: '负责发布' }),
      [chat],
      {
        s_main: sampleSession({
          id: 's_main',
          lastTurn: { reason: 'end_turn', endedAt: 6_000, summary: '  测试用 Bot\n已创建完成  ' },
        }),
      },
      [],
    )
    expect(withReply).toEqual({ kind: 'preview', text: '测试用 Bot 已创建完成' })

    const withRole = botIdleSummary(
      sampleBot({ roleMarkdown: '# 职责\n负责端到端回归测试。详细说明' }),
      [sampleChat({ sessionId: null })],
      {},
      [],
    )
    expect(withRole).toEqual({ kind: 'role', text: '职责' })

    const withDesc = botIdleSummary(
      sampleBot({ description: '负责日常巡检' }),
      [sampleChat({ sessionId: null })],
      {},
      [],
    )
    expect(withDesc).toEqual({ kind: 'role', text: '负责日常巡检' })

    const empty = botIdleSummary(
      sampleBot({ handle: 'test', description: '', roleMarkdown: '' }),
      [],
      {},
      [],
    )
    expect(empty).toEqual({ kind: 'empty', handle: 'test' })
  })

  it('正确计算最近活动时间、排序对话、缩短模型名、归类授权范围与校验密度档位', () => {
    const chats = [
      sampleChat({ id: 'c_old', kind: 'user', sessionId: 's_old', updatedAt: 200 }),
      sampleChat({ id: 'c_default', kind: 'main', sessionId: 's_def', updatedAt: 150 }),
      sampleChat({ id: 'c_new', kind: 'user', sessionId: 's_new', updatedAt: 900 }),
    ]
    const bot = sampleBot({
      id: 'b1',
      defaultChatId: 'c_default',
      chats,
      createdAt: 100,
      grants: [
        { kind: 'project', hostId: null, path: '/a', level: 'write' },
        { kind: 'folder', hostId: null, path: '/b', level: 'read' },
      ],
    })
    const byId: Record<string, SessionSummary> = {
      s_new: sampleSession({
        id: 's_new',
        updatedAt: 1_200,
        lastTurn: { reason: 'end_turn', endedAt: 1_500 },
      }),
    }

    expect(botLastActivityAt(bot, chats, byId, [])).toBe(1_500)
    expect(sortBotSidebarChats(bot, chats, byId).map((c) => c.id)).toEqual([
      'c_default',
      'c_new',
      'c_old',
    ])

    expect(
      formatBotModelShort('claude-code', 'claude-opus-4-6', 'Claude Code', [
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6 (1M context)' },
      ]),
    ).toBe('Opus 4.6')
    expect(formatBotModelShort('codex', 'openai/gpt-5.4', 'Codex', [])).toBe('gpt-5.4')
    expect(formatBotModelShort('claude-code', null, 'Claude Code', [])).toBe('Claude Code')

    expect(botScopeSummary(bot)).toEqual({ kind: 'projects', count: 2 })
    expect(
      botScopeSummary(
        sampleBot({
          grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
        }),
      ),
    ).toEqual({ kind: 'hosts', count: 1 })
    expect(botScopeSummary(sampleBot({ grants: [] }))).toEqual({ kind: 'workspace' })

    expect(readBotSidebarDensity('compact')).toBe('compact')
    expect(readBotSidebarDensity('detailed')).toBe('detailed')
    expect(readBotSidebarDensity('unknown')).toBe('comfortable')
  })
})
