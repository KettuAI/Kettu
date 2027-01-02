// What a Bot's view carries of lists that grow without end, and how a client reads the rest: the
// newest entries come with the view, older ones a page at a time from a cursor.

import {
  botChats,
  type Bot,
  type BotChannelGroupView,
  type BotChat,
  type BotRequest,
  type BotView,
  type BotWebhookDelivery,
} from './bots'

/** Where a list goes on, the newest first: after the entry of this time and id. */
export interface BotPageCursor {
  at: number
  id: string
}

/** How long a list is, and where it goes on past what was sent; null when that was all of it. */
export interface BotPageMark {
  total: number
  before: BotPageCursor | null
}

/** What a view's `chats` leaves out; absent from hosts that send every chat. */
export interface BotChatPage {
  open: BotPageMark
  archived: BotPageMark
  /** Chats that left the Bot lately, for a client that had loaded them. */
  removed: string[]
}

/** Asks for a page of open or archived chats, or for the one of an id or a session. */
export interface BotChatsQuery {
  botId: string
  archived?: boolean
  before?: BotPageCursor | null
  limit?: number
  chatId?: string
  sessionId?: string
}

export interface BotChatsResult {
  chats: BotChat[]
  before: BotPageCursor | null
}

/**
 * Asks for a page of a Bot's requests, the newest first, or for the one of an id with the other
 * attempts of its task, or for those of a session.
 */
export interface BotRequestsQuery {
  botId: string
  before?: BotPageCursor | null
  limit?: number
  requestId?: string
  sessionId?: string
}

export interface BotRequestsResult {
  requests: BotRequest[]
  before: BotPageCursor | null
}

export interface BotWebhookCallsQuery {
  botId: string
  webhookId: string
  before?: BotPageCursor | null
  limit?: number
}

export interface BotWebhookCallsResult {
  calls: BotWebhookDelivery[]
  /** The work those calls started or joined, for what it became. */
  requests: BotRequest[]
  before: BotPageCursor | null
}

export interface BotChannelGroupsQuery {
  botId: string
  channelKey: string
  before?: BotPageCursor | null
  limit?: number
}

export interface BotChannelGroupsResult {
  groups: BotChannelGroupView[]
  /** The latest open chat of each of those groups. */
  chats: BotChat[]
  before: BotPageCursor | null
}

/** The work sessions in projects that stay when their Bot is deleted. */
export interface BotKeptWork {
  sessions: number
  projects: string[]
}

/** Open and archived chats sent with every view, the newest of each. */
export const BOT_VIEW_OPEN_CHATS = 50
export const BOT_VIEW_ARCHIVED_CHATS = 20
/** Webhook calls sent with every view, for each entry and in all. */
export const BOT_VIEW_WEBHOOK_CALLS = 20
export const BOT_VIEW_WEBHOOK_CALLS_ALL = 200
/** Groups of a channel connection sent with every view. */
export const BOT_VIEW_CHANNEL_GROUPS = 100
/**
 * Requests of each Bot sent with the list of Bots, besides those still open; a day that brought
 * more is sent whole up to the second number.
 */
export const BOT_LIST_REQUESTS = 60
export const BOT_LIST_DAY_REQUESTS = 500

/** Maximum number of IDs in one archive or unarchive request. */
export const BOT_REQUEST_ARCHIVE_BATCH_LIMIT = 200
/** The most entries one page holds. */
export const BOT_PAGE_MAX = 100
export const BOT_PAGE_SIZE = 50

export function clampBotPageSize(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return BOT_PAGE_SIZE
  return Math.min(BOT_PAGE_MAX, Math.max(1, Math.floor(limit)))
}

/** Sorts cursors the newest first; the id settles entries of the same time. */
export function compareBotCursors(a: BotPageCursor, b: BotPageCursor): number {
  return b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

const isPast = (cursor: BotPageCursor, before: BotPageCursor): boolean =>
  compareBotCursors(before, cursor) < 0

/** One page of `items` after `before`, and where the next one starts. */
export function botPageOf<T>(
  items: readonly T[],
  cursorOf: (item: T) => BotPageCursor,
  before: BotPageCursor | null | undefined,
  limit: number,
): { items: T[]; before: BotPageCursor | null } {
  const page: { item: T; cursor: BotPageCursor }[] = []
  let more = false
  // Lists mostly grow at their end, so from there each entry finds its place at once.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    const cursor = cursorOf(item)
    if (before && !isPast(cursor, before)) continue
    let at = page.length
    while (at > 0 && compareBotCursors(cursor, page[at - 1]!.cursor) < 0) at--
    if (at < limit) page.splice(at, 0, { item, cursor })
    else more = true
    if (page.length > limit) {
      page.pop()
      more = true
    }
  }
  return {
    items: page.map(({ item }) => item),
    before: more ? (page.at(-1)?.cursor ?? null) : null,
  }
}

export const botChatCursor = (chat: Pick<BotChat, 'id' | 'updatedAt'>): BotPageCursor => ({
  at: chat.updatedAt,
  id: chat.id,
})

export const botRequestCursor = (request: Pick<BotRequest, 'id' | 'createdAt'>): BotPageCursor => ({
  at: request.createdAt,
  id: request.id,
})

/**
 * The chats a view carries, in the Bot's order: the newest open and archived ones, and every chat
 * `keep` names whatever its age.
 */
export function botChatWindow(
  chats: readonly BotChat[],
  keep: (chat: BotChat) => boolean,
  removed: readonly string[] = [],
): { chats: BotChat[]; page: BotChatPage } {
  const open: BotChat[] = []
  const archived: BotChat[] = []
  for (const chat of chats) (chat.archived ? archived : open).push(chat)
  const newestOpen = botPageOf(open, botChatCursor, null, BOT_VIEW_OPEN_CHATS)
  const newestArchived = botPageOf(archived, botChatCursor, null, BOT_VIEW_ARCHIVED_CHATS)
  const kept = new Set([...newestOpen.items, ...newestArchived.items])
  return {
    chats: chats.filter((chat) => kept.has(chat) || keep(chat)),
    page: {
      open: { total: open.length, before: newestOpen.before },
      archived: { total: archived.length, before: newestArchived.before },
      removed: [...removed],
    },
  }
}

/** The further of two marks, unless entries between them were never loaded. */
function furtherMark(
  loaded: readonly BotChat[],
  prev: BotPageMark,
  next: BotPageMark,
): BotPageCursor | null {
  if (!next.before) return null
  if (prev.before && !isPast(prev.before, next.before)) return next.before
  const start = next.before
  return loaded.some((chat) => !isPast(botChatCursor(chat), start)) ? prev.before : next.before
}

/** Chats in the order a Bot keeps them, the oldest first after the default one. */
function inBotOrder(chats: readonly BotChat[]): BotChat[] {
  const [first, ...rest] = chats
  return first ? [first, ...rest.sort((a, b) => a.createdAt - b.createdAt)] : []
}

/** Whether a view without `chat` leaves it out for its age, rather than for being gone. */
export function isBotChatLeftOut(chat: BotChat, view: Pick<BotView, 'chatPage'>): boolean {
  const page = view.chatPage
  if (!page || page.removed.includes(chat.id)) return false
  const { before } = chat.archived ? page.archived : page.open
  return before !== null && isPast(botChatCursor(chat), before)
}

/**
 * A Bot's new view with the older chats a client had loaded kept in it. A chat the view would
 * have carried and does not is gone, and so is one it names as removed.
 */
export function mergeBotChatPages(prev: BotView | undefined, next: BotView): BotView {
  const page = next.chatPage
  if (!page || !prev?.chatPage || !prev.chats || !next.chats) return next
  const { chats, chatPage: loaded } = prev
  const sent = new Set(next.chats.map((chat) => chat.id))
  const older = chats.filter((chat) => !sent.has(chat.id) && isBotChatLeftOut(chat, next))
  const markOf = (list: 'open' | 'archived'): BotPageMark => ({
    total: page[list].total,
    before: furtherMark(
      chats.filter((chat) => chat.archived === (list === 'archived')),
      loaded[list],
      page[list],
    ),
  })
  return {
    ...next,
    chats: older.length > 0 ? inBotOrder([...next.chats, ...older]) : next.chats,
    chatPage: { ...page, open: markOf('open'), archived: markOf('archived') },
  }
}

/**
 * `bot` with chats a host answered with. `end` is set for a page: the list it is of, and the
 * cursor it was asked from, which moves on unless the view started over meanwhile.
 */
export function addBotChats(
  bot: BotView,
  result: BotChatsResult,
  end?: { list: 'open' | 'archived'; from: BotPageCursor },
): BotView {
  const answered = new Map(result.chats.map((chat) => [chat.id, chat]))
  const known = (bot.chats ?? []).map((chat) => {
    const answer = answered.get(chat.id)
    answered.delete(chat.id)
    return answer ?? chat
  })
  const chats = answered.size > 0 ? inBotOrder([...known, ...answered.values()]) : known
  const page = bot.chatPage
  const before = end && page?.[end.list].before
  if (!end || !page || !before || compareBotCursors(before, end.from) !== 0) {
    return { ...bot, chats }
  }
  return {
    ...bot,
    chats,
    chatPage: { ...page, [end.list]: { total: page[end.list].total, before: result.before } },
  }
}

/** Whether `bot` has chats this client has not loaded. */
export function botHasMoreChats(
  bot: Pick<BotView, 'chatPage'> | undefined,
  list?: 'open' | 'archived',
): boolean {
  const page = bot?.chatPage
  if (!page) return false
  if (list) return page[list].before !== null
  return page.open.before !== null || page.archived.before !== null
}

/** How many chats a Bot has, loaded or not. */
export function botChatCount(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'> &
    Pick<BotView, 'chatPage'>,
  list: 'open' | 'archived',
): number {
  return (
    bot.chatPage?.[list].total ??
    botChats(bot).filter((chat) => chat.archived === (list === 'archived')).length
  )
}
