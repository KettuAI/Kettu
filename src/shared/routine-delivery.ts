// Where a Bot's Routine sends what each run found: one chat of that Bot's, which only the owner
// picks on the Routine's page. It is no field of a draft or an update, so nothing that makes or
// changes a Routine by those can set it.

import { hostIsSince } from './project-menu'

/** First host version that sends a run's result to a chat. */
export const ROUTINE_DELIVERY_SINCE = '0.1.99'

export function hostSendsRoutineResults(version: string | null | undefined): boolean {
  return hostIsSince(version, ROUTINE_DELIVERY_SINCE)
}

/** The chat itself: the owner's private chat with the Bot, or a group the Bot is in. */
export interface RoutineChat {
  botId: string
  channelKey: string
  chatId: string
}

/** The chat with its names as they were when the owner picked it. */
export interface RoutineDelivery extends RoutineChat {
  /** The owner's private chat rather than a group. */
  direct: boolean
  /** The platform's name, such as "Feishu". */
  channelTitle: string
  /** The group's name, or whom the private chat is with; null when not known. */
  chatTitle: string | null
}

/** Why a chat takes no result: its channel only answers messages, or wants one of its issues named. */
export type RoutineChatBlock = 'reply_only' | 'needs_thread'

/** A chat of the Bot's that cannot be picked. */
export interface BlockedRoutineChat extends RoutineDelivery {
  why: RoutineChatBlock
  /** The channel's plugin, when a newer version of it can send there. */
  updatePluginId?: string
}

/** The chats of a Bot, those its Routines can send to and the others. */
export interface RoutineChats {
  targets: RoutineDelivery[]
  /** Absent from hosts before 0.1.106, which list all of them as targets. */
  blocked?: BlockedRoutineChat[]
}

/** What became of a run's result: sent, sent in part, not sent, or its chat is no longer there. */
export type RunDeliveryState = 'sent' | 'partial' | 'failed' | 'gone'

/** A run's record of it. */
export interface RunDelivery extends Pick<
  RoutineDelivery,
  'direct' | 'channelTitle' | 'chatTitle'
> {
  state: RunDeliveryState
  /** Why it was not sent, or not all of it, in the channel's words. */
  error?: string
  at: number
}

const TEXT_CHARS = 300

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= TEXT_CHARS
    ? value
    : null
}

/** Reads a stored delivery; null when it names no chat, which sends nothing anywhere. */
export function parseRoutineDelivery(value: unknown): RoutineDelivery | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const botId = text(raw.botId)
  const channelKey = text(raw.channelKey)
  const chatId = text(raw.chatId)
  if (!botId || !channelKey || !chatId) return null
  return {
    botId,
    channelKey,
    chatId,
    direct: raw.direct === true,
    channelTitle: text(raw.channelTitle) ?? channelKey,
    chatTitle: text(raw.chatTitle),
  }
}

/** The same as the field of a stored routine, absent when it names no chat. */
export function storedDelivery(value: unknown): { deliverTo?: RoutineDelivery } {
  const deliverTo = parseRoutineDelivery(value)
  return deliverTo ? { deliverTo } : {}
}

/** Whether both name one chat. */
export function sameRoutineChat(a: RoutineChat, b: RoutineChat): boolean {
  return a.botId === b.botId && a.channelKey === b.channelKey && a.chatId === b.chatId
}
