// A Bot's chats across a move to another computer and back.

import {
  botChats,
  botDefaultChat,
  isBotDefaultCandidate,
  type Bot,
  type BotChat,
} from '@shared/bots'
import type { KeptBotChat } from '../sessions/moved-bot-chats'
import { makeId } from './chat-text'

/** A Bot's main chat alone, blank, as it starts on another computer. */
export function blankMainChat(bot: Bot): BotChat[] {
  return botChats({ ...bot, mainSessionId: null })
    .filter((chat) => chat.kind === 'main')
    .slice(0, 1)
    .map(({ id, kind, createdAt, updatedAt, level }) => ({
      id,
      kind,
      sessionId: null,
      title: '',
      archived: false,
      createdAt,
      updatedAt,
      ...(level ? { level } : {}),
    }))
}

/** `bot` with the chats kept for it here, as they were when it left. */
export function withReturnedChats(bot: Bot, kept: readonly KeptBotChat[]): Bot {
  const back = kept.flatMap(({ chat, sessionId }) => (chat ? [{ ...chat, sessionId }] : []))
  if (back.length === 0) return bot
  const sessionIds = new Set(back.map((chat) => chat.sessionId))
  const opens = back.some((chat) => isBotDefaultCandidate(chat))
  const own = (bot.chats ?? []).filter((chat) =>
    chat.sessionId === null
      ? !(opens && chat.kind === 'main' && !chat.archived)
      : !sessionIds.has(chat.sessionId),
  )
  const ids = new Set(own.map((chat) => chat.id))
  let hasMain = own.some((chat) => chat.kind === 'main')
  const chats: BotChat[] = [...own]
  for (const chat of back) {
    const id = ids.has(chat.id) ? makeId('chat') : chat.id
    ids.add(id)
    chats.push({ ...chat, id, kind: chat.kind === 'main' && hasMain ? 'user' : chat.kind })
    if (chat.kind === 'main') hasMain = true
  }
  const next: Bot = { ...bot, chats }
  // A chat it already has open here stays its default one.
  if (!own.some((chat) => !chat.archived && chat.sessionId === bot.mainSessionId)) {
    const wasDefault = kept.find((item) => item.isDefault)?.sessionId
    const chat = chats.find((item) => item.sessionId !== null && item.sessionId === wasDefault)
    next.mainSessionId = chat && isBotDefaultCandidate(chat) ? chat.sessionId : null
    delete next.defaultChatId
  }
  const def = botDefaultChat(next)
  next.mainSessionId = def?.sessionId ?? null
  if (def && chats.some((chat) => chat.id === def.id)) next.defaultChatId = def.id
  else delete next.defaultChatId
  return next
}
