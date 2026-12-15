// A Bot's chat channels as its chats need them: a channel's view and name, and what its channels
// wait on the owner for.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  botChannelConnection,
  channelModeOf,
  type BotChannelGroupView,
  type BotChannelProject,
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
  return useMemo(() => {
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
  }, [bot.id, bot.channelReplies, channels])
}

/** Whether a Bot uses a channel: it has its own bot there, or the channel is on for it. */
export function usesChannel(bot: BotView, channel: BotChannelView): boolean {
  if (bot.channels?.[channel.channelKey]?.enabled) return true
  return channelModeOf(channel) === 'connections' && !!botChannelConnection(channel, bot.id)
}

/**
 * Whether a channel is only the owner's private chat with the Bot's own bot: it takes private
 * chats and has joined no group, so Entries lists it under You rather than outside channels.
 */
export function isPrivateEntry(bot: BotView, channel: BotChannelView): boolean {
  if (channelModeOf(channel) !== 'connections' || !channel.capabilities.direct) return false
  const conn = botChannelConnection(channel, bot.id)
  return !!conn && !(conn.groups ?? []).some((group) => group.state === 'joined')
}

/** Whether the Bot's own bot or app there takes the owner's private chats, groups or not. */
export function takesPrivateChats(bot: BotView, channel: BotChannelView): boolean {
  return (
    channelModeOf(channel) === 'connections' &&
    !!channel.capabilities.direct &&
    !!botChannelConnection(channel, bot.id)
  )
}

export function projectKey(project: BotChannelProject): string {
  return `${project.hostId ?? ''}\n${project.path}`
}

/** The projects the Bot is granted, the entry's own first even when its grant is gone. */
export function grantedProjects(
  bot: BotView,
  current: BotChannelProject | undefined,
): BotChannelProject[] {
  const out: BotChannelProject[] = current ? [current] : []
  for (const grant of bot.grants) {
    if (grant.kind !== 'project') continue
    const project: BotChannelProject = {
      hostId: grant.hostId,
      path: grant.path,
      name: grant.path.split(/[\\/]/).filter(Boolean).pop() ?? grant.path,
    }
    if (!out.some((item) => projectKey(item) === projectKey(project))) out.push(project)
  }
  return out
}
