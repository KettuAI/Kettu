// How the sidebar lists each Bot's chats: the first few or all of them, and the order the user
// dragged them into. Kept on this device, like the Bots' own order.

import { create } from 'zustand'
import {
  moveBotChat,
  parseBotChatLists,
  pruneBotChatLists,
  type BotChatLists,
} from '@shared/bot-chat-order'
import type { BotChat } from '@shared/bots'
import { readJson, writeJson } from '@renderer/lib/storage'

const KEY = 'kettu.botChatLists'

export const useBotChatListStore = create<BotChatLists>(() =>
  parseBotChatLists(readJson<unknown>(KEY, null)),
)

useBotChatListStore.subscribe(({ all, order }) => writeJson(KEY, { all, order }))

export function showAllBotChats(botId: string, shown: boolean): void {
  useBotChatListStore.setState(({ all }) => {
    const next = { ...all }
    if (shown) next[botId] = true
    else delete next[botId]
    return { all: next }
  })
}

/** Moves a chat to the place `target` has among `listed`, which fixes the order of them all. */
export function moveListedBotChat(
  botId: string,
  listed: readonly BotChat[],
  id: string,
  target: string,
): void {
  useBotChatListStore.setState(({ order }) => {
    const moved = moveBotChat(listed, id, target, order[botId])
    return moved ? { order: { ...order, [botId]: moved } } : {}
  })
}

/** Lets a Bot's chats go by activity again. */
export function sortBotChatsByActivity(botId: string): void {
  useBotChatListStore.setState(({ order }) => {
    const next = { ...order }
    delete next[botId]
    return { order: next }
  })
}

/** Forgets the lists of the Bots `gone` names. */
export function forgetBotChatLists(gone: (botId: string) => boolean): void {
  useBotChatListStore.setState((lists) => pruneBotChatLists(lists, gone))
}
