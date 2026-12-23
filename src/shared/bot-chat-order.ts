// The order of a Bot's chats, the same in the sidebar and in the strip on its page, and what each
// device keeps of the sidebar's lists of them.

/** The order the user dragged a Bot's chats into. */
export interface BotChatOrder {
  ids: string[]
  /** When the newest chat known then was created: a chat created after it is new. */
  newest: number
}

export interface BotChatLists {
  /** The Bots that list every chat, not only the first few. */
  all: Record<string, boolean>
  /** A Bot without one lists its chats by activity. */
  order: Record<string, BotChatOrder>
}

interface OrderedChat {
  id: string
  createdAt: number
}

/**
 * The main chat, then the others by activity. In an order of the user's they stay where they were
 * put: chats started since follow the main chat, and older ones that were not loaded then go last.
 */
export function orderBotChats<T extends OrderedChat>(
  chats: readonly T[],
  mainId: string | null,
  order: BotChatOrder | undefined,
  activityAt: (chat: T) => number,
): T[] {
  const lead = chats.filter((chat) => chat.id === mainId)
  const others = chats.filter((chat) => chat.id !== mainId)
  const byActivity = (a: T, b: T) => activityAt(b) - activityAt(a)
  if (!order) return [...lead, ...others.sort(byActivity)]
  const places = new Map(order.ids.map((id, index) => [id, index]))
  const placed = others.filter((chat) => places.has(chat.id))
  const unplaced = others.filter((chat) => !places.has(chat.id))
  return [
    ...lead,
    ...unplaced
      .filter((chat) => chat.createdAt > order.newest)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)),
    ...placed.sort((a, b) => places.get(a.id)! - places.get(b.id)!),
    ...unplaced.filter((chat) => chat.createdAt <= order.newest).sort(byActivity),
  ]
}

/** The order after `id` was dropped on `target`'s place in the chats as listed. */
export function moveBotChat<T extends OrderedChat>(
  listed: readonly T[],
  id: string,
  target: string,
  before: BotChatOrder | undefined,
): BotChatOrder | undefined {
  const ids = listed.map((chat) => chat.id)
  const from = ids.indexOf(id)
  const to = ids.indexOf(target)
  if (from < 0 || to < 0 || from === to) return before
  ids.splice(to, 0, ...ids.splice(from, 1))
  // One archived meanwhile keeps its place behind the chat it followed, for when it is restored.
  const here = new Set(ids)
  before?.ids.forEach((gone, index) => {
    if (here.has(gone)) return
    const after = before.ids[index - 1]
    ids.splice(after === undefined ? 0 : ids.indexOf(after) + 1, 0, gone)
  })
  const newest = Math.max(before?.newest ?? 0, ...listed.map((chat) => chat.createdAt))
  return { ids, newest }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function parseBotChatLists(value: unknown): BotChatLists {
  const lists: BotChatLists = { all: {}, order: {} }
  if (!isRecord(value)) return lists
  if (isRecord(value['all'])) {
    for (const [botId, all] of Object.entries(value['all']))
      if (all === true) lists.all[botId] = true
  }
  if (isRecord(value['order'])) {
    for (const [botId, order] of Object.entries(value['order'])) {
      if (!isRecord(order) || !Array.isArray(order['ids'])) continue
      const newest = order['newest']
      lists.order[botId] = {
        ids: order['ids'].filter((id): id is string => typeof id === 'string'),
        newest: typeof newest === 'number' && Number.isFinite(newest) ? newest : 0,
      }
    }
  }
  return lists
}

/** The lists without those of the Bots `gone` names; the same object when there are none. */
export function pruneBotChatLists(
  lists: BotChatLists,
  gone: (botId: string) => boolean,
): BotChatLists {
  if (![...Object.keys(lists.all), ...Object.keys(lists.order)].some(gone)) return lists
  const keep = <T>(map: Record<string, T>) =>
    Object.fromEntries(Object.entries(map).filter(([botId]) => !gone(botId)))
  return { all: keep(lists.all), order: keep(lists.order) }
}
