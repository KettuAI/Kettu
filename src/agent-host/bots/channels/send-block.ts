// What stands in the way of a message a Bot sends to a chat of its own accord, known before it is
// tried, and the thread of a group such a message goes to.

import type { BotChat } from '@shared/bots'
import type { RoutineChatBlock } from '@shared/routine-delivery'
import type { InstalledBotChannel } from '../../plugins/service'
import type { ChannelPairedTarget } from './types'

export interface SendBlock {
  /** Why no message of the Bot's own can go there; absent when one can. */
  cannotSend?: RoutineChatBlock
  /** The channel's plugin, when a newer version of it can send there. */
  updatePluginId?: string
}

/** What stands in the way for a chat of `item`, or in the way without a `threadId`. */
export function sendBlock(
  item: InstalledBotChannel | undefined,
  { isDirect, threadId }: Pick<ChannelPairedTarget, 'isDirect' | 'threadId'>,
): SendBlock {
  if (!item) return {}
  if (item.channel.capabilities?.proactiveSend !== true) {
    return {
      cannotSend: 'reply_only',
      ...(item.updateSends ? { updatePluginId: item.pluginId } : {}),
    }
  }
  // A repository takes a message only on one of its issues.
  if (item.channel.capabilities.scopes && !isDirect && !threadId) {
    return { cannotSend: 'needs_thread' }
  }
  return {}
}

/**
 * The thread a group's messages go on in when none was named. Where each thread is a chat of its
 * own, or a repository's issue, there is none: any of them would be a guess.
 */
export function ownThread(
  item: InstalledBotChannel,
  chatId: string,
  chats: readonly BotChat[],
): string | null {
  if (item.channel.capabilities?.scopes) return null
  const chat = chats.find(
    ({ channel }) =>
      channel?.channelKey === item.channelKey && channel.chatId === chatId && !channel.key,
  )
  return chat?.channel?.topicId ?? null
}

/** The fields that tell a Bot whether it can send to a target. */
export function sendFields(target: ChannelPairedTarget): string[] {
  const { proactiveSend, cannotSend, updatePluginId } = target
  return [
    ...(proactiveSend !== null ? [`proactiveSend=${proactiveSend}`] : []),
    ...(cannotSend === 'reply_only'
      ? [
          `cannotSend=this channel can only answer messages${
            updatePluginId ? '; an update of its plugin can send' : ''
          }`,
        ]
      : []),
    ...(cannotSend === 'needs_thread' ? ['cannotSend=needs the threadId of an issue'] : []),
  ]
}
