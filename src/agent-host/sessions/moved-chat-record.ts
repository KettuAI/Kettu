// What a chat keeps while its Bot lives on another computer.

import { parseBotChat, type BotChat } from '@shared/bots'

export interface MovedBotChat {
  /** When the Bot left. */
  at: number
  /** When the chat was archived before that; absent for one that was open. */
  archivedAt?: number
  /** The chat as the Bot listed it, which it is again once the Bot is back. */
  chat?: BotChat
  /** It was the Bot's default chat. */
  isDefault?: true
}

export function parseMovedBotChat(value: unknown): MovedBotChat | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  if (typeof o.at !== 'number' || !Number.isFinite(o.at)) return null
  const chat = parseBotChat(o.chat)
  return {
    at: o.at,
    ...(typeof o.archivedAt === 'number' && Number.isFinite(o.archivedAt)
      ? { archivedAt: o.archivedAt }
      : {}),
    ...(chat ? { chat } : {}),
    ...(o.isDefault === true ? { isDefault: true as const } : {}),
  }
}

/** A stored session's `movedChat`. The chat is archived too, also when Kettu stopped in between. */
export function movedChatFields(
  value: unknown,
  archivedAt: unknown,
): { movedChat?: MovedBotChat; archivedAt?: number } {
  const movedChat = parseMovedBotChat(value)
  if (!movedChat) return {}
  return { movedChat, ...(typeof archivedAt === 'number' ? {} : { archivedAt: movedChat.at }) }
}
