import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import type { BotRequest, BotView } from './bots'
import {
  matchesBotWorkRecordQuery,
  resolveBotRequestSource,
  type BotRequestSourceMessageKey,
  type BotRequestSourceTranslator,
} from './bot-work-source'

const ZH_MESSAGES: Record<BotRequestSourceMessageKey, string> = {
  'chats.main': '主对话',
  'chats.untitled': '新对话',
  'tasks.from.handoff': '{{name}} 交来',
  'tasks.from.handoffAny': '别的 Bot 交来',
  'tasks.from.handoffSession': '「{{title}}」交来',
  'tasks.from.routine': '定时任务',
  'tasks.from.routineNamed': '定时任务「{{name}}」',
  'tasks.from.mention': '被提及',
  'record.sources.channel': '外部渠道',
  'record.sources.routine': '定时任务',
  'record.sources.webhook': 'Webhook',
  'sourceShort.channel': '渠道',
  'sourceShort.webhook': 'Webhook',
}

const translate: BotRequestSourceTranslator = (key, params) => {
  const template = ZH_MESSAGES[key]
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? '')
}

function makeBot(overrides?: Partial<BotView>): BotView {
  return {
    id: 'bot-a',
    name: '青鸾',
    handle: 'qingluan',
    avatar: { kind: 'preset', preset: 'fox' },
    agentId: 'claude-code',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    mainSessionId: 's1',
    defaultChatId: 'main',
    chats: [
      {
        id: 'main',
        kind: 'main',
        sessionId: 's1',
        title: '日常沟通',
        archived: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      {
        id: 'c2',
        kind: 'user',
        sessionId: 's2',
        title: '青松计划',
        archived: false,
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
      },
    ],
    grants: [],
    memoryCount: 0,
    workspacePath: '/tmp/bot-a',
    ...overrides,
  } as BotView
}

function makeRequest(id: string, overrides: Partial<BotRequest>): BotRequest {
  const now = 1_700_000_100_000
  return {
    id,
    botId: 'bot-a',
    title: `Task ${id}`,
    prompt: 'Do the work',
    status: 'delivered',
    targetHostId: null,
    targetHostName: 'This computer',
    projectPath: '/tmp/repo-alpha',
    projectName: 'RepoAlpha',
    agentId: 'claude-code',
    sessionId: `work-${id}`,
    worktree: false,
    branch: null,
    summary: 'Done',
    error: null,
    createdAt: now,
    startedAt: now,
    endedAt: now + 60_000,
    updatedAt: now + 60_000,
    archivedAt: null,
    source: { kind: 'main', sessionId: 's1' },
    ...overrides,
  } as BotRequest
}

describe('bot-work-source (#7173, #7174)', () => {
  it('preserves archived originating Bot chat label and searchability instead of falling back to default chat (#7173)', () => {
    const activeBot = makeBot()
    const archivedBot = makeBot({
      chats: activeBot.chats!.map((chat) =>
        chat.id === 'c2' ? { ...chat, archived: true } : chat,
      ),
    })
    const req = makeRequest('r1', {
      title: '整理纪要',
      projectName: 'DocsRepo',
      source: { kind: 'main', sessionId: 's2' },
    })

    expect(
      resolveBotRequestSource(req, { bot: activeBot }, { translate, variant: 'record' }).label,
    ).toBe('青松计划')
    expect(
      resolveBotRequestSource(req, { bot: archivedBot }, { translate, variant: 'record' }).label,
    ).toBe('青松计划')
    expect(
      resolveBotRequestSource(req, { bot: archivedBot }, { translate, variant: 'detail' }).label,
    ).toBe('青松计划')

    expect(matchesBotWorkRecordQuery(req, '青松计划', { bot: archivedBot }, { translate })).toBe(
      true,
    )
    expect(matchesBotWorkRecordQuery(req, '日常沟通', { bot: archivedBot }, { translate })).toBe(
      false,
    )
  })

  it('matches originating chat names, handing-off Bot names, and normal session handoffs consistently across list, detail, and search (#7174)', () => {
    const botA = makeBot()
    const botShanque = makeBot({
      id: 'bot-shanque',
      name: '山雀',
      handle: 'shanque',
      mainSessionId: 's-shanque-main',
      chats: [
        {
          id: 'main',
          kind: 'main',
          sessionId: 's-shanque-main',
          title: '山雀对话',
          archived: true,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
    })

    const reqFromChat = makeRequest('r-chat', {
      title: '整理纪要',
      projectName: 'AlphaRepo',
      source: { kind: 'main', sessionId: 's2' },
    })
    const reqFromBotViaSession = makeRequest('r-bot-session', {
      title: '生成附录',
      projectName: 'BetaRepo',
      source: { kind: 'handoff', sessionId: 's-shanque-live', handoffId: 'ho-1' },
    })
    const reqFromBotViaArchivedChat = makeRequest('r-bot-archived-chat', {
      title: '补充图表',
      projectName: 'GammaRepo',
      source: { kind: 'handoff', sessionId: 's-shanque-main', handoffId: 'ho-2' },
    })
    const reqFromBotViaWorkRequest = makeRequest('r-bot-work', {
      title: '校对数据',
      projectName: 'DeltaRepo',
      source: { kind: 'handoff', sessionId: 's-shanque-work-99', handoffId: 'ho-3' },
    })
    const reqFromNormalSession = makeRequest('r-normal-session', {
      title: '核对清单',
      projectName: 'EpsilonRepo',
      source: {
        kind: 'handoff',
        sessionId: 's-normal-meeting',
        handoffId: 'ho-4',
        senderLabel: '校对会议',
      },
    })
    const reqFromNormalSessionTitleFallback = makeRequest('r-normal-fallback', {
      title: '整理议程',
      projectName: 'ZetaRepo',
      source: {
        kind: 'handoff',
        sessionId: 's-normal-untitled-handoff',
        handoffId: 'ho-5',
      },
    })
    const reqFromUnknownHandoff = makeRequest('r-unknown-handoff', {
      title: '匿名交接',
      projectName: 'EtaRepo',
      source: { kind: 'handoff', sessionId: 's-gone', handoffId: 'ho-6' },
    })

    const botsById = { [botA.id]: botA, [botShanque.id]: botShanque }
    const sessionsById: Record<string, Pick<SessionSummary, 'id' | 'title' | 'bot'>> = {
      's-shanque-live': {
        id: 's-shanque-live',
        title: 'Live Shanque chat',
        bot: { botId: 'bot-shanque', role: 'main' },
      },
      's-normal-untitled-handoff': {
        id: 's-normal-untitled-handoff',
        title: '产品评审会',
      },
    }
    const requestsById = {
      'shanque-req-99': { botId: 'bot-shanque', sessionId: 's-shanque-work-99' },
    }
    const lookup = { bot: botA, botsById, sessionsById, requestsById }

    for (const variant of ['record', 'detail'] as const) {
      expect(resolveBotRequestSource(reqFromChat, lookup, { translate, variant }).label).toBe(
        '青松计划',
      )
      expect(
        resolveBotRequestSource(reqFromBotViaSession, lookup, { translate, variant }),
      ).toMatchObject({ fromBot: botShanque, label: '山雀 交来' })
      expect(
        resolveBotRequestSource(reqFromBotViaArchivedChat, lookup, { translate, variant }),
      ).toMatchObject({ fromBot: botShanque, label: '山雀 交来' })
      expect(
        resolveBotRequestSource(reqFromBotViaWorkRequest, lookup, { translate, variant }),
      ).toMatchObject({ fromBot: botShanque, label: '山雀 交来' })
      expect(
        resolveBotRequestSource(reqFromNormalSession, lookup, { translate, variant }),
      ).toMatchObject({ fromBot: null, label: '「校对会议」交来' })
      expect(
        resolveBotRequestSource(reqFromNormalSessionTitleFallback, lookup, { translate, variant }),
      ).toMatchObject({ fromBot: null, label: '「产品评审会」交来' })
      expect(
        resolveBotRequestSource(reqFromUnknownHandoff, lookup, { translate, variant }).label,
      ).toBe('别的 Bot 交来')
    }

    const allRequests = [
      reqFromChat,
      reqFromBotViaSession,
      reqFromBotViaArchivedChat,
      reqFromBotViaWorkRequest,
      reqFromNormalSession,
      reqFromNormalSessionTitleFallback,
      reqFromUnknownHandoff,
    ]
    const search = (query: string) =>
      allRequests
        .filter((req) => matchesBotWorkRecordQuery(req, query, lookup, { translate }))
        .map((req) => req.id)

    expect(search('青松计划')).toEqual(['r-chat'])
    expect(search('山雀')).toEqual(['r-bot-session', 'r-bot-archived-chat', 'r-bot-work'])
    expect(search('山雀 交来')).toEqual(['r-bot-session', 'r-bot-archived-chat', 'r-bot-work'])
    expect(search('校对会议')).toEqual(['r-normal-session'])
    expect(search('「校对会议」交来')).toEqual(['r-normal-session'])
    expect(search('产品评审会')).toEqual(['r-normal-fallback'])
    expect(search('整理纪要')).toEqual(['r-chat'])
    expect(search('BetaRepo')).toEqual(['r-bot-session'])
  })

  it('resolves and searches channel, routine, webhook, and mention sources consistently', () => {
    const botA = makeBot()
    const reqChannel = makeRequest('r-ch', {
      title: 'T1',
      projectName: 'P1',
      source: { kind: 'channel', channelTitle: '飞书研发群', senderLabel: '张三' },
    })
    const reqRoutine = makeRequest('r-rt', {
      title: 'T2',
      projectName: 'P2',
      source: { kind: 'routine', routineId: 'rt-1', senderLabel: '旧定时名' },
    })
    const reqWebhook = makeRequest('r-wh', {
      title: 'T3',
      projectName: 'P3',
      source: { kind: 'webhook', webhookId: 'wh-1', senderLabel: 'GitHub Issues' },
    })
    const reqMention = makeRequest('r-mn', {
      title: 'T4',
      projectName: 'P4',
      source: { kind: 'mention', sessionId: 's-mention-1' },
    })

    const lookup = {
      bot: botA,
      routinesById: { 'rt-1': { name: '每日巡检' } },
      sessionsById: { 's-mention-1': { id: 's-mention-1', title: '发布排查' } },
    }

    expect(resolveBotRequestSource(reqChannel, lookup, { translate }).label).toBe(
      '飞书研发群 · 张三',
    )
    expect(resolveBotRequestSource(reqRoutine, lookup, { translate }).label).toBe(
      '定时任务「每日巡检」',
    )
    expect(resolveBotRequestSource(reqWebhook, lookup, { translate }).label).toBe(
      'Webhook · GitHub Issues',
    )
    expect(resolveBotRequestSource(reqMention, lookup, { translate }).label).toBe(
      '被提及 · 发布排查',
    )

    const all = [reqChannel, reqRoutine, reqWebhook, reqMention]
    const search = (query: string) =>
      all
        .filter((req) => matchesBotWorkRecordQuery(req, query, lookup, { translate }))
        .map((req) => req.id)

    expect(search('飞书研发群')).toEqual(['r-ch'])
    expect(search('每日巡检')).toEqual(['r-rt'])
    expect(search('GitHub Issues')).toEqual(['r-wh'])
    expect(search('发布排查')).toEqual(['r-mn'])
  })
})
