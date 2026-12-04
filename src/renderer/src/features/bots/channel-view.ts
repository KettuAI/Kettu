// A Bot's chat channels as its chats need them: a channel's view and name, and what its channels
// wait on the owner for.

import { useTranslation } from 'react-i18next'
import {
  botChannelConnection,
  type BotChannelGroupView,
  type BotChannelReplyWait,
  type BotChannelView,
  type BotView,
} from '@shared/bots'
import { pluginText } from '@shared/plugins'
import { useBotChannels } from './bot-page-model'

/** The channel `channelKey` as the Bot's home host lists it; undefined while it is not listed. */
export function useChannelView(
  botId: string | undefined,
  channelKey: string | undefined,
): BotChannelView | undefined {
  const channels = useBotChannels(botId ?? '')
  return channelKey ? channels.find((item) => item.channelKey === channelKey) : undefined
}

/** A channel's name in the interface language. */
export function useChannelName(channel: BotChannelView | undefined, fallback = ''): string {
  const { i18n } = useTranslation()
  return channel ? pluginText(channel.title, channel.pluginTitle, i18n.language) : fallback
}

export interface ChannelWaits {
  /** Group replies kept for the owner to send, newest first. */
  replies: { reply: BotChannelReplyWait; channel: BotChannelView | undefined }[]
  /** Groups asking to let the Bot in. */
  asking: { channel: BotChannelView; group: BotChannelGroupView }[]
}

/** What a Bot's channels wait on the owner for. */
export function useChannelWaits(bot: BotView): ChannelWaits {
  const channels = useBotChannels(bot.id)
  const byKey = new Map(channels.map((channel) => [channel.channelKey, channel]))
  return {
    replies: [...(bot.channelReplies ?? [])]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((reply) => ({ reply, channel: byKey.get(reply.channelKey) })),
    asking: channels.flatMap((channel) =>
      (botChannelConnection(channel, bot.id)?.groups ?? [])
        .filter((group) => group.state === 'asking')
        .map((group) => ({ channel, group })),
    ),
  }
}
