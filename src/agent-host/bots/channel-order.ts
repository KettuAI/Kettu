// The order the messages of one channel conversation are worked on: each waits until the one before
// it was handed to its session, so the first of them opens the chat or work the others go on in.

import { BOT_OWNER_ROLE } from '@shared/bot-channel-roles'
import type { ChannelInboundMessage } from './channels/types'

/** How long a message may hold up those behind it, as when its file or its session never comes. */
export const CHANNEL_TURN_MS = 2 * 60_000

/** The owner's own private chat, which always has a session to itself. */
export function isOwnerChat(message: Pick<ChannelInboundMessage, 'isDirect' | 'role'>): boolean {
  return message.isDirect && message.role === BOT_OWNER_ROLE
}

/** Where a shared app's message without a key belongs. */
export function threadOf(
  where: Pick<ChannelInboundMessage, 'channelKey' | 'chatId' | 'threadId'>,
): string {
  return where.threadId ?? `${where.channelKey}:${where.chatId}`
}

/** What a message has in common with all others that go to the same chat or work. */
export function conversationOf(message: ChannelInboundMessage): string {
  const { botId, channelKey, chatId, key } = message
  const place = isOwnerChat(message)
    ? ['owner', chatId]
    : key
      ? ['key', key]
      : message.isDirect || message.connectionId !== null
        ? ['chat', chatId]
        : ['thread', chatId, threadOf(message)]
  return JSON.stringify([botId, channelKey, ...place])
}

/** One message's time in its conversation. */
export interface ChannelTurn {
  /** Whether another message was before it. */
  waited: boolean
  /** Whether its time ran out, so those behind it no longer wait. */
  lapsed(): boolean
}

export class ChannelOrder {
  private readonly last = new Map<string, Promise<void>>()

  /** Runs `work` once what came before it in the conversation is over, failed or ran out of time. */
  async run<T>(conversation: string, work: (turn: ChannelTurn) => Promise<T>): Promise<T> {
    const before = this.last.get(conversation)
    let pass!: () => void
    const over = new Promise<void>((resolve) => (pass = resolve))
    this.last.set(conversation, over)
    await before
    let lapsed = false
    const end = () => {
      if (this.last.get(conversation) === over) this.last.delete(conversation)
      pass()
    }
    const timer = setTimeout(() => {
      lapsed = true
      end()
    }, CHANNEL_TURN_MS)
    timer.unref?.()
    try {
      return await work({ waited: before !== undefined, lapsed: () => lapsed })
    } finally {
      clearTimeout(timer)
      end()
    }
  }
}
