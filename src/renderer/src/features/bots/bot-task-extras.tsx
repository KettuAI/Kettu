import type { ReactNode } from 'react'
import { botChats, type BotView } from '@shared/bots'
import { useChannelWaits } from './channel-view'
import { handoffTaskRows } from './bot-handoff-tasks'
import { GroupRow, ReplyRow } from './channel-waits'

/** A group of the Tasks view another feature can add rows to. */
export type BotTaskExtraGroup = 'you' | 'running' | 'queued' | 'host'

/**
 * A row another feature adds to a Bot's Tasks view, beside the rows of its work requests, such as
 * a card in one of its chats that waits for the user.
 */
export interface BotTaskExtra {
  key: string
  group: BotTaskExtraGroup
  /** When it came in; rows of a group are sorted by it with the requests'. */
  at: number
  /** The chat it belongs to, for the chat filter; null when it belongs to none. */
  chatSessionId: string | null
  node: ReactNode
}

/**
 * Every row other features add to `bot`'s Tasks view. A feature with rows of its own calls its
 * hook here, once per render, and appends what it returns.
 */
export function useBotTaskExtras(bot: BotView): BotTaskExtra[] {
  const waits = useChannelWaits(bot)
  const handoffs = handoffTaskRows(bot)
  const chats = botChats(bot)
  return [
    ...handoffs,
    ...waits.replies.map(({ reply, channel }) => ({
      key: `channel-reply:${reply.id}`,
      group: 'you' as const,
      at: reply.createdAt,
      chatSessionId: chats.find((chat) => chat.id === reply.chatId)?.sessionId ?? reply.sessionId,
      node: <ReplyRow key={reply.id} bot={bot} reply={reply} channel={channel} />,
    })),
    ...waits.asking.map(({ channel, group }) => ({
      key: `channel-ask:${channel.channelKey}:${group.chatId}`,
      group: 'you' as const,
      at: group.ask?.at ?? group.at,
      chatSessionId: null,
      node: (
        <GroupRow
          key={`${channel.channelKey}:${group.chatId}`}
          bot={bot}
          channel={channel}
          group={group}
        />
      ),
    })),
  ]
}
