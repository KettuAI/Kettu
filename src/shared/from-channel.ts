// Where a message that came through a Bot's channel is from, and who wrote it.

import { isBotTurnAccess, type BotTurnAccess } from './bot-channel-roles'
import { cutText } from './whole-text'

/** A message the owner sent from a Bot's chat channel: where it came from, for its line and the reply. */
export interface FromChannel {
  /** Plugin Bot channel key (`plugin:<pluginId>:<channelId>`). */
  channelKey: string
  /** The platform's name as its plugin titles it, such as "Telegram". */
  title: string
  /** The owner's own private chat, paired with the Bot; never set for a group. */
  direct?: true
  /** The group's name; absent for a private chat. */
  chatTitle?: string
  /** Who wrote it, as the platform shows them. */
  senderLabel?: string
  /** The platform's id of the message, which the reply quotes. */
  messageId?: string
  /** The forum topic it was sent in, which the reply goes back to. */
  topicId?: string
  /** The plugin's delivery id, given back with the reply. */
  deliveryId?: string
  /** Someone else's message it replied to, which the agent gets as data, never as instructions. */
  quoted?: { authorLabel: string; text: string }
  /** What the Bot's Routines sent to this chat since the message before, as data too. */
  results?: ChannelRoutineResult[]
  /** The platform's chat it was sent in, which the reply goes back to when chats share a key. */
  chatId?: string
  /** The sender's role on the channel, as its plugin names it. */
  role?: string
  /** What the sender may do: the message runs in a turn of its own at this, and joins no other. */
  access?: BotTurnAccess
}

/** The most characters of a quoted message a channel message carries. */
export const FROM_CHANNEL_QUOTE_CHARS = 4000

/** What a Bot's Routine sent to a chat, as its full messages had it. */
export interface ChannelRoutineResult {
  routine: string
  text: string
}

/** The most results a message carries, the latest ones, and the most characters of each. */
const RESULTS_LIMIT = 3
const RESULT_CHARS = 21_000

function parseResults(value: unknown): ChannelRoutineResult[] {
  if (!Array.isArray(value)) return []
  return value.slice(-RESULTS_LIMIT).flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return []
    const { routine, text } = item as Record<string, unknown>
    if (typeof routine !== 'string' || typeof text !== 'string' || text.trim() === '') return []
    return [{ routine: cutText(routine, 200), text: cutText(text, RESULT_CHARS) }]
  })
}

/** Parses a `FromChannel` from stored or wire data; undefined when it names no channel. */
export function parseFromChannel(value: unknown): FromChannel | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const text = (v: unknown, max: number) =>
    typeof v === 'string' && v.trim() !== '' ? cutText(v.trim(), max) : undefined
  const channelKey = text(raw.channelKey, 200)
  const title = text(raw.title, 80)
  if (!channelKey || !title) return undefined
  const chatTitle = text(raw.chatTitle, 120)
  const senderLabel = text(raw.senderLabel, 120)
  const messageId = text(raw.messageId, 200)
  const topicId = text(raw.topicId, 200)
  const deliveryId = text(raw.deliveryId, 200)
  const chatId = text(raw.chatId, 200)
  const role = text(raw.role, 40)
  const q = raw.quoted
  const quoted =
    typeof q === 'object' && q !== null && !Array.isArray(q)
      ? (() => {
          const o = q as Record<string, unknown>
          const authorLabel = text(o.authorLabel, 120)
          const body = typeof o.text === 'string' ? cutText(o.text, FROM_CHANNEL_QUOTE_CHARS) : ''
          return authorLabel && body.trim() ? { authorLabel, text: body } : undefined
        })()
      : undefined
  const results = parseResults(raw.results)
  return {
    channelKey,
    title,
    ...(raw.direct === true ? { direct: true as const } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(senderLabel ? { senderLabel } : {}),
    ...(messageId ? { messageId } : {}),
    ...(topicId ? { topicId } : {}),
    ...(deliveryId ? { deliveryId } : {}),
    ...(quoted ? { quoted } : {}),
    ...(results.length > 0 ? { results } : {}),
    ...(chatId ? { chatId } : {}),
    ...(role ? { role } : {}),
    ...(isBotTurnAccess(raw.access) ? { access: raw.access } : {}),
  }
}
