import { botChatOfSession, botChats } from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { useBotsStore } from '@renderer/stores/bots'
import { revealMessage } from '@renderer/stores/reveal'
import { openBot } from '@renderer/stores/view'

/** Selects the unarchived chat owning `sessionId` inside `botId` when present. */
export function selectBotChatSession(botId: string, sessionId: string | null): void {
  const state = useBotsStore.getState()
  const bot = state.byId[botId]
  if (!bot) return
  const chat = botChatOfSession(bot, sessionId)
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
  const target = shown?.sessionId ?? bot?.mainSessionId ?? sessionId ?? null
  if (target && entryId) {
    revealMessage({ sessionId: target, entryId, pos: null })
    requestAnimationFrame(() => emitAppEvent({ kind: 'reveal-entry', sessionId: target, entryId }))
  }
}
