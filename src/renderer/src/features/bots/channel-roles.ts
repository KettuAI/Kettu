// Who may call a Bot on a channel, as its settings and its chats show it: the roles in effect, what
// each may do, and one line that sums them up.

import { useTranslation } from 'react-i18next'
import {
  BOT_OWNER_ROLE,
  botChannelRoles,
  botRoleAccess,
  type BotRoleAccess,
  type BotRolePatch,
  type PluginBotChannelRole,
} from '@shared/bot-channel-roles'
import {
  botChannelCeiling,
  botChannelConnection,
  botGrantHold,
  type BotChannelView,
  type BotChatChannel,
  type BotView,
} from '@shared/bots'
import { pluginText } from '@shared/plugins'
import { useBotChannels } from './bot-page-model'

export interface EntryRoles {
  /** The owner first. */
  roles: PluginBotChannelRole[]
  /** An update raised the entry and the user has not confirmed it, so nobody acts without asking. */
  held: boolean
  /** The plugin names no roles and passes on whatever comes, which counts as the owner's. */
  tellsNobodyApart: boolean
  /** What a role may do, in a group when given its chat id. */
  accessOf: (role: string, chatId?: string | null) => BotRoleAccess
}

/** A Bot's roles on a channel; null from a host that predates them. */
export function entryRolesOf(bot: BotView, channel: BotChannelView): EntryRoles | null {
  if (!channel.roles) return null
  const { channelKey } = channel
  const roles = botChannelRoles(channel, botChannelConnection(channel, bot.id)?.roles)
  const settings = bot.channels?.[channelKey]
  const tookEveryone = channel.capabilities.pairing === false
  const held = botGrantHold(bot, { kind: 'channel', channelKey }) !== undefined
  return {
    roles,
    held,
    tellsNobodyApart: tookEveryone && roles.length === 1,
    accessOf: (role, chatId) => {
      const access = botRoleAccess({
        roles,
        role,
        settings,
        chatId,
        ownerBefore: settings?.maxLevel === 'full' ? 'act' : 'ask',
        tookEveryone,
      })
      return held && access === 'act' ? 'ask' : access
    },
  }
}

/**
 * The change that sets some roles. The first choice on an entry from before roles ends the rule that
 * a channel without pairing answers everyone, so what the others have now is saved with it.
 */
export function roleChange(
  bot: BotView,
  channel: BotChannelView,
  entry: EntryRoles,
  access: Record<string, BotRoleAccess>,
): BotRolePatch {
  if (bot.channels?.[channel.channelKey]?.access || channel.capabilities.pairing !== false) {
    return { access }
  }
  const kept = entry.roles
    .filter((role) => role.id !== BOT_OWNER_ROLE)
    .map((role) => [role.id, entry.accessOf(role.id)])
  return { access: { ...Object.fromEntries(kept), ...access } }
}

/** Whether a group has a choice of its own for any role the channel has now. */
export function hasOwnAccess(
  bot: BotView,
  channelKey: string,
  entry: EntryRoles,
  chatId: string,
): boolean {
  const own = bot.channels?.[channelKey]?.chatAccess?.[chatId]
  return !!own && entry.roles.some((role) => Object.hasOwn(own, role.id))
}

/** The most roles a summary names; past it, they are counted. */
const SUMMARY_ROLES = 3

export function useRoleWords() {
  const { t, i18n } = useTranslation('bots')
  const title = (role: PluginBotChannelRole): string =>
    pluginText(
      role.title ?? {},
      t(role.id === BOT_OWNER_ROLE ? 'channel.who.owner' : 'channel.who.other'),
      i18n.language,
    )
  return {
    title,
    description: (role: PluginBotChannelRole): string =>
      pluginText(role.description ?? {}, '', i18n.language),
    /** Who may call it and how far each goes, in one line. */
    summary: (entry: EntryRoles, chatId?: string | null): string => {
      const pair = (role: PluginBotChannelRole) =>
        t('channel.who.pair', {
          role: title(role),
          access: t(`channel.access.${entry.accessOf(role.id, chatId)}`),
        })
      const [owner, ...rest] = entry.roles
      const others = rest.filter((role) => entry.accessOf(role.id, chatId) !== 'ignore')
      const named = others.length < SUMMARY_ROLES ? others : []
      return [
        ...(owner ? [pair(owner)] : []),
        ...named.map(pair),
        ...(named.length < others.length
          ? [t('channel.who.moreRoles', { count: others.length })]
          : []),
      ].join(' · ')
    },
  }
}

/** The line under a channel's chat in the list of a Bot's chats. */
export function useChannelChatHint(bot: BotView): (chat: BotChatChannel) => string {
  const { t, i18n } = useTranslation('bots')
  const { summary } = useRoleWords()
  const channels = useBotChannels(bot.id)
  return ({ channelKey, chatId }) => {
    const view = channels.find((item) => item.channelKey === channelKey)
    const channel = view ? pluginText(view.title, view.pluginTitle, i18n.language) : ''
    const entry = view && entryRolesOf(bot, view)
    if (entry) return t('chats.channelHint', { channel, who: summary(entry, chatId) })
    const ceiling = botChannelCeiling(bot, channelKey)
    return t('chats.channelGroupHint', {
      channel,
      level: ceiling === 'full' ? t('grants.levels.full') : t(`manage.channelMax.${ceiling}`),
    })
  }
}
