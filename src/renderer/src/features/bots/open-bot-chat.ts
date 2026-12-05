import { botChatOfSession, botChats } from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'

/**
 * Opens a Bot's page on the chat whose session is `sessionId` (the main chat when it is not one
 * of its open chats) and, given an entry, scrolls to it there.
 */
export function openBotChat(
  botId: string,
  sessionId: string | null,
  entryId: string | null = null,
): void {
  const state = useBotsStore.getState()
  const bot = state.byId[botId]
  const chat = bot ? botChatOfSession(bot, sessionId) : null
  const shown = chat && !chat.archived ? chat : null
  if (bot) state.showChat(botId, (shown ?? botChats(bot)[0]!).id)
  openBot(botId)
  const target = shown?.sessionId ?? bot?.mainSessionId ?? null
  if (target && entryId) {
    requestAnimationFrame(() => emitAppEvent({ kind: 'reveal-entry', sessionId: target, entryId }))
  }
}
