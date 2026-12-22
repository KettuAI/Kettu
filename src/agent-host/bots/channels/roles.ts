// Who wrote a channel message and what that lets it do: the owner by pairing, anyone else by the role
// their plugin names, at what the Bot's owner chose for it.

import {
  BOT_CHANNEL_KEY_CHARS,
  BOT_OTHER_ROLE,
  BOT_OWNER_ROLE,
  botRoleAccess,
  parseBotChannelRoles,
  type BotRoleAccess,
  type PluginBotChannelRole,
} from '@shared/bot-channel-roles'
import { botGrantHold, type Bot } from '@shared/bots'

/** As long as the title of a session that a key names. */
const KEY_TITLE_CHARS = 120

export interface ChannelSender {
  role: string
  access: BotRoleAccess
}

/** What a plugin says of a message beside its text: its session's key and its sender's role. */
export interface ChannelInboundMarks {
  key?: string
  keyTitle?: string
  /** As the plugin names it, until the sender is known; from then on the role in effect. */
  role?: string
}

function line(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return text ? text.slice(0, max) : undefined
}

export function inboundMarks(raw: Record<string, unknown>): ChannelInboundMarks {
  // A key is compared, never shown: one that is too long would join two conversations if cut.
  const key = typeof raw.key === 'string' ? raw.key.trim() : ''
  const keyTitle = line(raw.keyTitle, KEY_TITLE_CHARS)
  const role = line(raw.role, 40)
  if (key.length > BOT_CHANNEL_KEY_CHARS) {
    throw new Error(`key must be at most ${BOT_CHANNEL_KEY_CHARS} characters`)
  }
  return {
    ...(key ? { key } : {}),
    ...(keyTitle ? { keyTitle } : {}),
    ...(role ? { role } : {}),
  }
}

/** Roles a running connection reports in place of its manifest's; undefined when it reports none. */
export function reportedRoles(raw: unknown): PluginBotChannelRole[] | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsed = parseBotChannelRoles(raw)
  if (!parsed.ok) throw new Error(`roles${parsed.field} is not valid`)
  return parsed.roles
}

/** Those a connection kept; ones that cannot be read any more are reported again by its plugin. */
export function storedRoles(raw: unknown): PluginBotChannelRole[] | undefined {
  try {
    return reportedRoles(raw)
  } catch {
    return undefined
  }
}

export function withRoles(roles: PluginBotChannelRole[] | undefined): {
  roles?: PluginBotChannelRole[]
} {
  return roles ? { roles } : {}
}

/**
 * The sender of a message to `bot`. With pairing only a paired account is the owner, whatever the
 * plugin says. Without it, the plugin says who the owner is; one from before roles names nobody, and
 * its messages are the owner's, as they always were.
 */
export function channelSender(params: {
  bot: Pick<Bot, 'channels' | 'grantHolds'>
  channelKey: string
  chatId: string
  roles: readonly PluginBotChannelRole[]
  pairing: boolean
  paired: boolean
  claimed: string | undefined
}): ChannelSender {
  const { bot, channelKey, claimed, pairing } = params
  const role = !pairing
    ? (claimed ?? (params.roles.length > 1 ? BOT_OTHER_ROLE : BOT_OWNER_ROLE))
    : params.paired
      ? BOT_OWNER_ROLE
      : claimed && claimed !== BOT_OWNER_ROLE
        ? claimed
        : BOT_OTHER_ROLE
  return { role, access: accessOfRole({ ...params, bot, channelKey, role }) }
}

/** What the owner lets someone with `role` do in a chat now. */
export function accessOfRole(params: {
  bot: Pick<Bot, 'channels' | 'grantHolds'>
  channelKey: string
  chatId: string
  roles: readonly PluginBotChannelRole[]
  pairing: boolean
  role: string
}): BotRoleAccess {
  const { bot, channelKey } = params
  const binding = bot.channels?.[channelKey]
  const access = botRoleAccess({
    roles: params.roles,
    role: params.role,
    settings: binding,
    chatId: params.chatId,
    ownerBefore: binding?.maxLevel === 'full' ? 'act' : 'ask',
    tookEveryone: !params.pairing,
  })
  const held = botGrantHold(bot, { kind: 'channel', channelKey }) !== undefined
  return access === 'act' && held ? 'ask' : access
}
