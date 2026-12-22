// Which of a Bot's chats its view carries, and the pages of older ones a client asks for.

import {
  botChatCursor,
  botChatWindow,
  botPageOf,
  clampBotPageSize,
  type BotChatsQuery,
  type BotChatsResult,
} from '@shared/bot-paging'
import { botChats, botChatOfSession, type Bot, type BotView } from '@shared/bots'

/** Changed and removed chats a view names, so a client that had loaded an older one follows. */
const NAMED_MAX = 50

const latestFirst = (ids: readonly string[], known: readonly string[] = []): string[] =>
  [...ids, ...known.filter((id) => !ids.includes(id))].slice(0, NAMED_MAX)

export class BotChatViews {
  private readonly changed = new Map<string, string[]>()
  private readonly removed = new Map<string, string[]>()

  noteChanged(botId: string, chatId: string): void {
    const known = this.changed.get(botId)
    if (known?.[0] !== chatId) this.changed.set(botId, latestFirst([chatId], known))
  }

  noteRemoved(botId: string, chatIds: readonly string[]): void {
    if (chatIds.length === 0) return
    this.removed.set(botId, latestFirst(chatIds, this.removed.get(botId)))
  }

  forget(botId: string): void {
    this.changed.delete(botId)
    this.removed.delete(botId)
  }

  /**
   * The chats of a view: the default one, the newest, those that changed last, and those whose
   * session is in `needed`: running, waiting, marked unread, on a screen, or with work today.
   */
  chatsOf(bot: Bot, needed: ReadonlySet<string>): Pick<BotView, 'chats' | 'chatPage'> {
    // Every chat, with the empty slot a Bot without an open one has: only here are all ids known.
    const all = bot.chats?.length ? botChats(bot) : []
    const first = all[0]
    const changed = new Set(this.changed.get(bot.id))
    const { chats, page } = botChatWindow(
      all,
      (chat) =>
        chat === first ||
        changed.has(chat.id) ||
        (chat.sessionId !== null && needed.has(chat.sessionId)),
      this.removed.get(bot.id),
    )
    return { chats, chatPage: page }
  }

  /** One page of a Bot's open or archived chats, or the one chat that is asked for. */
  page(bot: Bot, query: Omit<BotChatsQuery, 'botId'>): BotChatsResult {
    if (query.chatId !== undefined || query.sessionId !== undefined) {
      const chat =
        query.chatId !== undefined
          ? botChats(bot).find((item) => item.id === query.chatId)
          : botChatOfSession(bot, query.sessionId)
      return { chats: chat ? [chat] : [], before: null }
    }
    const archived = query.archived === true
    const page = botPageOf(
      botChats(bot).filter((chat) => chat.archived === archived),
      botChatCursor,
      query.before,
      clampBotPageSize(query.limit),
    )
    return { chats: page.items, before: page.before }
  }
}
