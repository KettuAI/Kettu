// How a Bot's chats in this window follow the views its host sends, which carry only some of them.

import { isBotChatLeftOut } from '@shared/bot-paging'
import { botChats, type BotView } from '@shared/bots'

/**
 * A view from a fresh list, which starts a Bot's chats over, with the chat its page shows kept
 * when the view only leaves it out for its age.
 */
export function keepShownBotChat(
  prev: BotView | undefined,
  next: BotView,
  shownId: string | undefined,
): BotView {
  if (!shownId || !next.chats || next.chats.some((chat) => chat.id === shownId)) return next
  const shown = prev?.chats?.find((chat) => chat.id === shownId)
  return shown && isBotChatLeftOut(shown, next) ? { ...next, chats: [...next.chats, shown] } : next
}

/** The chat a Bot's page shows once the picked one was archived or left: the first open one. */
export function shownBotChatAfter(bot: BotView, shownId: string): string | undefined {
  const chats = botChats(bot)
  const open = chats.filter((chat) => !chat.archived)
  if (open.some((chat) => chat.id === shownId)) return shownId
  return (open[0] ?? chats[0])?.id
}

/** A Bot's chats before its view changed, without the unsent ones the new view leaves out. */
export function botChatsBefore(prev: BotView, next: BotView): BotView['chats'] {
  const sent = new Set(next.chats?.map((chat) => chat.id))
  return botChats(prev).filter(
    (chat) => chat.sessionId !== null || sent.has(chat.id) || !isBotChatLeftOut(chat, next),
  )
}
