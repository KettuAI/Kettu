import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotView } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { onHost } from '@renderer/lib/host-paths'
import { setPendingSwitch, useAgentSwitchStore } from '@renderer/stores/agent-switch'
import { botEmptyStartKey, useBotsStore } from '@renderer/stores/bots'
import type { MainView } from '@renderer/stores/view'
import { resolveBotShownChat, resolveShownAgent, resolveShownSessionId } from './plan-ring-agent'

const REMOTE_HOST_A = '11111111111111111111111111111111'
const REMOTE_HOST_B = '22222222222222222222222222222222'

type TestBot = Pick<
  BotView,
  'id' | 'agentId' | 'model' | 'effort' | 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'
>

type TestSummary = Pick<SessionSummary, 'agentId' | 'projectPath'>

function makeChat(overrides: Partial<BotChat> & Pick<BotChat, 'id'>): BotChat {
  return {
    kind: 'user',
    sessionId: null,
    title: '',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

function makeBot(overrides: Partial<TestBot> = {}): TestBot {
  return {
    id: 'bot-1',
    agentId: 'antigravity',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    mainSessionId: 'sess-main',
    defaultChatId: 'chat-main',
    chats: [
      makeChat({ id: 'chat-main', kind: 'main', sessionId: 'sess-main', updatedAt: 100 }),
      makeChat({ id: 'chat-new', kind: 'user', sessionId: null, updatedAt: 200 }),
    ],
    createdAt: 100,
    ...overrides,
  }
}

function makeSummary(agentId: AgentId, projectPath = '/workspace/demo'): TestSummary {
  return { agentId, projectPath }
}

/** 模拟 useShownAgent() 与真实 Zustand Store（emptyStart、pending）联动求值的辅助函数。 */
function evaluateFromStores(params: {
  main: MainView
  projectPath?: string | null
  bot?: TestBot
  shownChatId?: string | null
  botHostId?: string | null
  sessionsById?: Record<string, TestSummary>
}) {
  const {
    main,
    projectPath = null,
    bot,
    shownChatId = null,
    botHostId = null,
    sessionsById = {},
  } = params
  const botChat = resolveBotShownChat(bot, shownChatId)
  const emptyStartKey =
    main.kind === 'bot' && bot && botChat.emptyChatId
      ? botEmptyStartKey(bot.id, botChat.emptyChatId)
      : null
  const botEmptyAgentId = emptyStartKey
    ? (useBotsStore.getState().emptyStart[emptyStartKey]?.agentId ?? null)
    : null
  const targetSessionId = resolveShownSessionId(main, botChat)
  const summary = targetSessionId ? sessionsById[targetSessionId] : undefined
  const pendingAgentId = targetSessionId
    ? (useAgentSwitchStore.getState().pending[targetSessionId]?.agentId ?? null)
    : null

  return resolveShownAgent({
    main,
    projectPath,
    bot,
    botHostId,
    botChat,
    botEmptyAgentId,
    summary,
    pendingAgentId,
  })
}

describe('plan-ring-agent（左下角套餐限额圆环目标 Agent 解析）', () => {
  beforeEach(() => {
    useBotsStore.setState({ emptyStart: {} })
    useAgentSwitchStore.setState({ pending: {} })
  })

  afterEach(() => {
    useBotsStore.setState({ emptyStart: {} })
    useAgentSwitchStore.setState({ pending: {} })
  })

  describe('Bot 新建空对话同步（不回退 bot.mainSessionId）', () => {
    it('空对话未手动覆写 emptyStart 时回退 bot.agentId，不误读旧主对话账号或主对话待切号', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
      })
      // 旧主对话运行在账号 B，且甚至挂有待切号；切换到新建空对话后均不得泄漏到空对话。
      setPendingSwitch('sess-main', {
        agentId: 'claude-code',
        values: {},
        summarize: false,
      })

      const botChat = resolveBotShownChat(bot, 'chat-new')
      expect(botChat.activeChat?.id).toBe('chat-new')
      expect(botChat.sessionId).toBeNull()
      expect(botChat.emptyChatId).toBe('chat-new')
      expect(resolveShownSessionId({ kind: 'bot', botId: bot.id }, botChat)).toBeNull()

      const shown = evaluateFromStores({
        main: { kind: 'bot', botId: bot.id },
        bot,
        shownChatId: 'chat-new',
        sessionsById: {
          'sess-main': makeSummary('antigravity~account-b'),
        },
      })
      expect(shown).toEqual({
        hasAgent: true,
        agent: { hostId: null, agentId: 'antigravity' },
      })
    })

    it('空对话在 useBotsStore.emptyStart 中手动切号时实时同步目标账号，清空后恢复 bot.agentId', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
      })
      const emptyKey = botEmptyStartKey(bot.id, 'chat-new')
      useBotsStore.getState().setEmptyStart(emptyKey, {
        agentId: 'antigravity~account-b',
        model: 'gemini-4-neon',
        effort: 'high',
        mode: null,
      })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-new',
          botHostId: REMOTE_HOST_A,
          sessionsById: {
            'sess-main': makeSummary('codex', onHost(REMOTE_HOST_A, '/workspace/bot')),
          },
        }),
      ).toEqual({
        hasAgent: true,
        agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity~account-b' },
      })

      // 切回默认配置并清理 emptyStart 后，立即回退到 bot.agentId。
      useBotsStore.getState().clearEmptyStart(emptyKey)
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-new',
          botHostId: REMOTE_HOST_A,
          sessionsById: {
            'sess-main': makeSummary('codex', onHost(REMOTE_HOST_A, '/workspace/bot')),
          },
        }),
      ).toEqual({
        hasAgent: true,
        agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity' },
      })
    })

    it('多个空对话分别在 emptyStart 中切号时互不干扰', () => {
      const bot = makeBot({
        chats: [
          makeChat({ id: 'chat-main', kind: 'main', sessionId: 'sess-main' }),
          makeChat({ id: 'chat-a', kind: 'user', sessionId: null }),
          makeChat({ id: 'chat-b', kind: 'user', sessionId: null }),
        ],
      })
      useBotsStore.getState().setEmptyStart(botEmptyStartKey(bot.id, 'chat-a'), {
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: null,
        mode: null,
      })
      useBotsStore.getState().setEmptyStart(botEmptyStartKey(bot.id, 'chat-b'), {
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
        effort: null,
        mode: null,
      })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-a',
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'codex' } })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-b',
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'claude-code' } })
    })

    it('新建 Bot 的初始空主对话（chats 为空且 mainSessionId 为 null）同样支持 emptyStart 同步', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: null,
        defaultChatId: null,
        chats: [],
      })
      // 无 chats 时 botChats(bot) 会合成 id 为 'main' 的空主对话。
      const mainEmptyKey = botEmptyStartKey(bot.id, 'main')
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: null,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity' } })

      useBotsStore.getState().setEmptyStart(mainEmptyKey, {
        agentId: 'antigravity~account-b',
        model: null,
        effort: null,
        mode: null,
      })
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: null,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity~account-b' } })
    })

    it('防御性保护：即便调用方传入了旧摘要与 pendingAgentId，只要处于空对话也不得使用', () => {
      const bot = makeBot({ agentId: 'antigravity' })
      const emptyChat = makeChat({ id: 'chat-new', kind: 'user', sessionId: null })
      expect(
        resolveShownAgent({
          main: { kind: 'bot', botId: bot.id },
          projectPath: null,
          bot,
          botHostId: null,
          botChat: { activeChat: emptyChat },
          botEmptyAgentId: null,
          summary: makeSummary('antigravity~account-b'),
          pendingAgentId: 'codex',
        }),
      ).toEqual({
        hasAgent: true,
        agent: { hostId: null, agentId: 'antigravity' },
      })
    })
  })

  describe('已有会话（普通会话与已启动 Bot 对话）待切号同步', () => {
    it('普通会话存在 useAgentSwitchStore.pending 时优先展示待切换目标账号，撤销后恢复原账号', () => {
      const sessionsById = {
        'sess-1': makeSummary('antigravity', onHost(REMOTE_HOST_A, '/repo/app')),
      }
      const main: MainView = { kind: 'session', sessionId: 'sess-1' }

      expect(evaluateFromStores({ main, sessionsById })).toEqual({
        hasAgent: true,
        agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity' },
      })

      setPendingSwitch('sess-1', {
        agentId: 'antigravity~account-b',
        values: {},
        summarize: false,
      })
      expect(evaluateFromStores({ main, sessionsById })).toEqual({
        hasAgent: true,
        agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity~account-b' },
      })

      setPendingSwitch('sess-1', null)
      expect(evaluateFromStores({ main, sessionsById })).toEqual({
        hasAgent: true,
        agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity' },
      })
    })

    it('普通会话摘要尚未就绪时返回 hasAgent: true 且 agent: null', () => {
      setPendingSwitch('sess-missing', {
        agentId: 'codex',
        values: {},
        summarize: false,
      })
      expect(
        evaluateFromStores({
          main: { kind: 'session', sessionId: 'sess-missing' },
          sessionsById: {},
        }),
      ).toEqual({ hasAgent: true, agent: null })
    })

    it('已启动 Bot 对话（主对话与子对话）均优先展示各自会话的待生效切换目标', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
        chats: [
          makeChat({ id: 'chat-main', kind: 'main', sessionId: 'sess-main' }),
          makeChat({ id: 'chat-side', kind: 'user', sessionId: 'sess-side' }),
        ],
      })
      const sessionsById = {
        'sess-main': makeSummary('antigravity~account-b'),
        'sess-side': makeSummary('codex'),
      }

      // 未预切号时分别展示各自实时会话账号。
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-main',
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity~account-b' } })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-side',
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'codex' } })

      // 分别为两个已启动对话预切号，应精准对应且互不串扰。
      setPendingSwitch('sess-main', {
        agentId: 'antigravity',
        values: {},
        summarize: true,
      })
      setPendingSwitch('sess-side', {
        agentId: 'claude-code',
        values: {},
        summarize: false,
      })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-main',
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity' } })

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-side',
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'claude-code' } })
    })

    it('已启动非主对话摘要暂未加载时回退到 Bot 配置，不错误借用旧主对话摘要', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
        chats: [
          makeChat({ id: 'chat-main', kind: 'main', sessionId: 'sess-main' }),
          makeChat({ id: 'chat-side', kind: 'user', sessionId: 'sess-side' }),
        ],
      })
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-side',
          botHostId: REMOTE_HOST_B,
          sessionsById: {
            // 仅主对话摘要存在，子对话 sess-side 摘要尚未同步到达。
            'sess-main': makeSummary('antigravity~account-b'),
          },
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: REMOTE_HOST_B, agentId: 'antigravity' } })
    })
  })

  describe('主对话无 activeChat 与其他视图正常展示', () => {
    it('Bot 仅有 mainSessionId 而无显式 chats 列表时正常展示主对话会话及待切号状态', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
        defaultChatId: null,
        chats: [],
      })
      const sessionsById = {
        'sess-main': makeSummary('antigravity~account-b'),
      }

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: null,
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity~account-b' } })

      setPendingSwitch('sess-main', {
        agentId: 'codex',
        values: {},
        summarize: false,
      })
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: null,
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'codex' } })
    })

    it('显式无 activeChat（activeChat === null）回退主对话摘要时仍正常展示实时与待切号 Agent', () => {
      const bot = makeBot({ agentId: 'antigravity', mainSessionId: 'sess-main' })
      expect(
        resolveShownAgent({
          main: { kind: 'bot', botId: bot.id },
          projectPath: null,
          bot,
          botHostId: null,
          botChat: { activeChat: null },
          summary: makeSummary('antigravity~account-b'),
          pendingAgentId: null,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity~account-b' } })

      expect(
        resolveShownAgent({
          main: { kind: 'bot', botId: bot.id },
          projectPath: null,
          bot,
          botHostId: null,
          botChat: { activeChat: null },
          summary: makeSummary('antigravity~account-b'),
          pendingAgentId: 'claude-code',
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'claude-code' } })

      expect(
        resolveShownAgent({
          main: { kind: 'bot', botId: bot.id },
          projectPath: null,
          bot,
          botHostId: REMOTE_HOST_A,
          botChat: { activeChat: null },
          summary: undefined,
          pendingAgentId: null,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: REMOTE_HOST_A, agentId: 'antigravity' } })
    })

    it('shownChatId 指向已归档或不存在对话时回退到默认主对话', () => {
      const bot = makeBot({
        agentId: 'antigravity',
        mainSessionId: 'sess-main',
        chats: [
          makeChat({ id: 'chat-main', kind: 'main', sessionId: 'sess-main' }),
          makeChat({ id: 'chat-archived', kind: 'user', sessionId: null, archived: true }),
        ],
      })
      const sessionsById = {
        'sess-main': makeSummary('antigravity~account-b'),
      }

      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: bot.id },
          bot,
          shownChatId: 'chat-archived',
          sessionsById,
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: null, agentId: 'antigravity~account-b' } })
    })

    it('Bot 尚未加载、新建会话与其他全局页面保持原有解析语义', () => {
      expect(
        evaluateFromStores({
          main: { kind: 'bot', botId: 'missing-bot' },
          bot: undefined,
        }),
      ).toEqual({ hasAgent: true, agent: null })

      expect(
        evaluateFromStores({
          main: { kind: 'new', agentId: 'codex', noProject: false, hostId: REMOTE_HOST_B },
          projectPath: onHost(REMOTE_HOST_A, '/repo/kettu'),
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: REMOTE_HOST_A, agentId: 'codex' } })

      expect(
        evaluateFromStores({
          main: { kind: 'new', agentId: 'codex', noProject: true, hostId: REMOTE_HOST_B },
          projectPath: onHost(REMOTE_HOST_A, '/repo/kettu'),
        }),
      ).toEqual({ hasAgent: true, agent: { hostId: REMOTE_HOST_B, agentId: 'codex' } })

      expect(
        evaluateFromStores({
          main: { kind: 'new', agentId: null, noProject: false },
        }),
      ).toEqual({ hasAgent: true, agent: null })

      expect(
        evaluateFromStores({
          main: { kind: 'usage' },
        }),
      ).toEqual({ hasAgent: false, agent: null })
    })
  })
})
