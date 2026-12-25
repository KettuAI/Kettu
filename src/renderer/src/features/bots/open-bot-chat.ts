import type { SessionSummary } from '@shared/agent-host'
import { botHasMoreChats } from '@shared/bot-paging'
import { botChatOfSession, botChats } from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { backTo } from '@renderer/app/history'
import { botKey, hostOfBotKey } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { ensureBotChat } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { revealMessage } from '@renderer/stores/reveal'
import { openBot, openSession } from '@renderer/stores/view'

/**
 * Selects the unarchived chat owning `sessionId` inside `botId` when present. A chat the Bot's view
 * leaves out is selected once it is loaded, unless another one was picked meanwhile.
 */
export function selectBotChatSession(botId: string, sessionId: string | null): void {
  const state = useBotsStore.getState()
  const bot = state.byId[botId]
  if (!bot) return
  const chat = botChatOfSession(bot, sessionId)
  if (!chat && sessionId && botHasMoreChats(bot)) {
    const picked = state.chatShown[botId]
    const select = () => {
      const now = useBotsStore.getState()
      const found = now.byId[botId] && botChatOfSession(now.byId[botId], sessionId)
      if (found && !found.archived && now.chatShown[botId] === picked) now.showChat(botId, found.id)
    }
    void ensureBotChat(botId, { sessionId }).then(select, () => {})
    return
  }
  const shown = chat && !chat.archived ? chat : null
  state.showChat(botId, (shown ?? botChats(bot)[0]!).id)
}

/**
 * 打开指定 Bot 页面并切换到 `sessionId` 对应的对话（若不存在或已归档则回落到默认对话）；
 * 传入 `entryId` 时同步登记定位目标并在下一帧触发滚动高亮，兼容页面懒加载或刚挂载场景。
 */
export function openBotChat(
  botId: string,
  sessionId: string | null,
  entryId: string | null = null,
  options?: { replace?: boolean },
): void {
  const state = useBotsStore.getState()
  const bot = state.byId[botId]
  const chat = bot ? botChatOfSession(bot, sessionId) : null
  const shown = chat && !chat.archived ? chat : null
  selectBotChatSession(botId, sessionId)
  openBot(botId, options)
  const loading = !chat && bot && botHasMoreChats(bot) ? sessionId : null
  const target = shown?.sessionId ?? loading ?? bot?.mainSessionId ?? sessionId ?? null
  if (target && entryId) {
    revealMessage({ sessionId: target, entryId, pos: null })
    requestAnimationFrame(() => emitAppEvent({ kind: 'reveal-entry', sessionId: target, entryId }))
  }
}

type SessionHome = Pick<SessionSummary, 'id' | 'projectPath' | 'origin' | 'archivedAt' | 'bot'>

/** The Bot whose workbench shows this session: an unarchived chat with the Bot itself. */
export function botOfChatSession(
  session: Pick<SessionHome, 'origin' | 'archivedAt' | 'bot' | 'projectPath'>,
): string | null {
  if (session.origin !== 'bot_main' || session.archivedAt || !session.bot?.botId) return null
  if (hostOfBotKey(session.bot.botId) !== null) return session.bot.botId
  const sessionHostId = hostOfPath(session.projectPath)
  if (sessionHostId !== null && session.bot.homeHostId == null) {
    return botKey(sessionHostId, session.bot.botId)
  }
  return session.bot.botId
}

/** Opens a session where it lives: a Bot's chat in the Bot's workbench, any other as a session. */
export function openSessionHome(session: SessionHome): void {
  const botId = botOfChatSession(session)
  if (botId) openBotChat(botId, session.id)
  else openSession(session.id, session.projectPath)
}

/** Goes back to a session where it lives, as a step back when that is where the step before leads. */
export function backToSession(session: SessionHome): void {
  const botId = botOfChatSession(session)
  if (!botId) {
    backTo({ kind: 'session', sessionId: session.id }, () => openSessionHome(session))
    return
  }
  backTo({ kind: 'bot', botId }, () => openSessionHome(session))
  // The step back shows the Bot on whichever chat it showed last.
  selectBotChatSession(botId, session.id)
}
