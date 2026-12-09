import type { SessionSummary } from '@shared/agent-host'
import { botChats, type BotChat, type BotView } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { MainView } from '@renderer/stores/view'

/** 套餐限额圆环展示目标：当前视图是否面向某个 Agent，以及具体的目标主机与 Agent ID。 */
export interface ShownAgentTarget {
  hasAgent: boolean
  agent: { hostId: string | null; agentId: AgentId } | null
}

/** 当前 Bot 界面解析出的活跃对话与关联会话定位信息。 */
export interface BotShownChatTarget {
  /** 当前处于激活状态的未归档对话；无未归档对话时为 null。 */
  activeChat: BotChat | null
  /**
   * 应订阅的会话 ID：
   * - 存在 activeChat 时严格使用 activeChat.sessionId（新建空对话为 null，绝不回退 bot.mainSessionId）；
   * - 仅当无 activeChat 时才兜底回退到 bot.mainSessionId。
   */
  sessionId: string | null
  /** 当前活跃对话处于新建空对话（尚未产生 sessionId）时的对话 ID，用于读取 emptyStart 草稿配置。 */
  emptyChatId: string | null
}

/** 解析 Bot 工作台当前激活对话及其对应的会话 ID 或空对话 ID。 */
export function resolveBotShownChat(
  bot: Pick<BotView, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'> | undefined,
  shownChatId: string | null,
): BotShownChatTarget {
  if (!bot) return { activeChat: null, sessionId: null, emptyChatId: null }
  const openChats = botChats(bot).filter((chat) => !chat.archived)
  const activeChat = openChats.find((item) => item.id === shownChatId) ?? openChats[0] ?? null
  if (activeChat) {
    return {
      activeChat,
      sessionId: activeChat.sessionId,
      emptyChatId: activeChat.sessionId === null ? activeChat.id : null,
    }
  }
  return {
    activeChat: null,
    sessionId: bot.mainSessionId ?? null,
    emptyChatId: null,
  }
}

/** 解析当前主视图应订阅的会话 ID（用于读取会话摘要与待生效切号状态）。 */
export function resolveShownSessionId(
  main: MainView,
  botChat: Pick<BotShownChatTarget, 'sessionId'>,
): string | null {
  if (main.kind === 'session') return main.sessionId
  if (main.kind === 'bot') return botChat.sessionId
  return null
}

export interface ResolveShownAgentInput {
  main: MainView
  projectPath: string | null
  bot?: Pick<BotView, 'agentId'>
  /** 当前 Bot 所在主机（已融合 useBotsStore.homes 与 botHost 回退）。 */
  botHostId?: string | null
  /** 当前活跃 Bot 对话的解析结果。 */
  botChat?: Pick<BotShownChatTarget, 'activeChat'>
  /** 当前 Bot 新建空对话在 useBotsStore.emptyStart 中手动选择的 Agent ID。 */
  botEmptyAgentId?: AgentId | null
  /** 目标会话（普通会话或已启动 Bot 对话）的实时摘要。 */
  summary?: Pick<SessionSummary, 'agentId' | 'projectPath'>
  /** 目标会话在 useAgentSwitchStore 中的待生效切换目标 Agent ID。 */
  pendingAgentId?: AgentId | null
}

/**
 * 解析当前主视图（普通会话、Bot 对话、新建会话或其他页面）在左下角 PlanRing 中应展示的目标 Agent。
 *
 * 优先级规则：
 * 1. 普通会话：存在摘要时优先展示待生效切换（pendingAgentId），否则展示会话当前 agentId；
 * 2. Bot 视图：
 *    - 当前处于新建空对话（activeChat 存在且 sessionId === null）时，绝不回退 bot.mainSessionId，
 *      优先展示空对话草稿配置的 botEmptyAgentId，未覆写时回退 bot.agentId；
 *    - 已启动对话（或无 activeChat 回退主对话）存在摘要时优先展示 pendingAgentId 再取 summary.agentId，
 *      摘要未就绪时优先展示 pendingAgentId 再回退 bot.agentId；
 * 3. 新建会话：直接展示所选 agentId 及其目标主机；
 * 4. 其他页面：返回 hasAgent = false，由 PlanRing 保持上次展示的限额卡片。
 */
export function resolveShownAgent(input: ResolveShownAgentInput): ShownAgentTarget {
  const {
    main,
    projectPath,
    bot,
    botHostId = null,
    botChat,
    botEmptyAgentId = null,
    summary,
    pendingAgentId = null,
  } = input

  if (main.kind === 'session') {
    if (!summary) return { hasAgent: true, agent: null }
    return {
      hasAgent: true,
      agent: {
        hostId: hostOfPath(summary.projectPath),
        agentId: pendingAgentId ?? summary.agentId,
      },
    }
  }

  if (main.kind === 'bot') {
    if (!bot) return { hasAgent: true, agent: null }
    if (botChat?.activeChat && botChat.activeChat.sessionId === null) {
      return {
        hasAgent: true,
        agent: {
          hostId: botHostId,
          agentId: botEmptyAgentId ?? bot.agentId,
        },
      }
    }
    if (summary) {
      return {
        hasAgent: true,
        agent: {
          hostId: hostOfPath(summary.projectPath),
          agentId: pendingAgentId ?? summary.agentId,
        },
      }
    }
    return {
      hasAgent: true,
      agent: {
        hostId: botHostId,
        agentId: pendingAgentId ?? bot.agentId,
      },
    }
  }

  if (main.kind === 'new') {
    if (!main.agentId) return { hasAgent: true, agent: null }
    const hostId = main.noProject
      ? (main.hostId ?? null)
      : projectPath
        ? hostOfPath(projectPath)
        : (main.hostId ?? null)
    return { hasAgent: true, agent: { hostId, agentId: main.agentId } }
  }

  return { hasAgent: false, agent: null }
}
