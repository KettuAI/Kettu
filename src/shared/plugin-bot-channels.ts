// Bot channel declarations for Kettu plugins (format 1). A plugin with the `bots.bridge`
// permission may declare one or more bidirectional Bot channels under `extensions["sh.kettu"].botChannels`.
// A chat channel that declares `connection` gives each Bot its own bot or app: its credentials are
// kept per Bot in the home computer's key store and every message belongs to the Bot whose
// connection received it. A shared app (GitHub) keeps one connection for every Bot and routes by
// @handle. Kettu enforces 6-digit /pair owner binding, 24h deduplication and client-only approval,
// and delivers outbound replies, proactive sends and alerts back to the plugin via
// `botChannel.reply` and `botChannel.send`.

import type { PluginBotChannelRole } from './bot-channel-roles'
import type { PluginSetting, PluginTexts } from './plugins'

/** Reply modes a Bot channel binding may declare or select. */
export const BOT_CHANNEL_REPLY_MODES = [
  'review_first',
  'auto',
  'kettu_only',
  'summary',
  'full',
] as const
export type BotChannelReplyMode = (typeof BOT_CHANNEL_REPLY_MODES)[number]

export function isBotChannelReplyMode(value: unknown): value is BotChannelReplyMode {
  return (BOT_CHANNEL_REPLY_MODES as readonly unknown[]).includes(value)
}

/**
 * How a group chat's reply goes back: kept for the owner to send, sent at once, or kept in Kettu.
 * A private chat's reply is always sent, since only the owner sees it.
 */
export const BOT_CHANNEL_REPLY_SENDS = ['review_first', 'auto', 'kettu_only'] as const
export type BotChannelReplySend = (typeof BOT_CHANNEL_REPLY_SENDS)[number]

export function isBotChannelReplySend(value: unknown): value is BotChannelReplySend {
  return (BOT_CHANNEL_REPLY_SENDS as readonly unknown[]).includes(value)
}

/** How much of a reply goes back: a short summary or the whole of it. */
export const BOT_CHANNEL_REPLY_LENGTHS = ['summary', 'full'] as const
export type BotChannelReplyLength = (typeof BOT_CHANNEL_REPLY_LENGTHS)[number]

export function isBotChannelReplyLength(value: unknown): value is BotChannelReplyLength {
  return (BOT_CHANNEL_REPLY_LENGTHS as readonly unknown[]).includes(value)
}

/** Valid channel ID inside a plugin manifest (`botChannels[].id`). */
export const PLUGIN_BOT_CHANNEL_ID = /^[a-z][a-z0-9-]{0,39}$/

/** Activation trigger prefix waking a plugin for a declared Bot channel. */
export const PLUGIN_BOT_CHANNEL_TRIGGER = 'botChannel:'

export function botChannelTrigger(channelId: string): string {
  return `${PLUGIN_BOT_CHANNEL_TRIGGER}${channelId}`
}

/** Global channel key addressing a plugin-provided Bot channel across host and clients. */
export function botChannelKey(pluginId: string, channelId: string): string {
  return `plugin:${pluginId}:${channelId}`
}

/** Parses a `plugin:<pluginId>:<channelId>` channel key; null if malformed. */
export function parseBotChannelKey(key: string): { pluginId: string; channelId: string } | null {
  if (!key.startsWith('plugin:')) return null
  const rest = key.slice('plugin:'.length)
  const colon = rest.indexOf(':')
  if (colon < 1) return null
  const pluginId = rest.slice(0, colon)
  const channelId = rest.slice(colon + 1)
  if (!pluginId || !PLUGIN_BOT_CHANNEL_ID.test(channelId)) return null
  return { pluginId, channelId }
}

/** Limits enforced when validating `botChannels` in a plugin manifest. */
export const PLUGIN_BOT_CHANNEL_LIMITS = {
  channels: 8,
  title: 80,
  description: 300,
  shortLabel: 8,
  howToAsk: 120,
  connectionFields: 8,
  noun: 40,
  help: 300,
} as const

/** Capability flags declared by a plugin Bot channel. */
export interface PluginBotChannelCapabilities {
  /** Supports the owner's private chat with the bot, held in one of the Bot's chats. */
  direct?: boolean
  /** Supports mentions in groups, each group held in one of the Bot's chats. */
  group?: boolean
  /** Uses Kettu's built-in 6-digit `/pair` owner binding flow. */
  pairing?: boolean
  /** Reply modes offered for per-Bot overrides on this channel. */
  replyModes?: BotChannelReplyMode[]
  /** Supports per-Bot routing scopes such as repository lists (`owner/repo`). */
  scopes?: boolean
  /** One app shared by every Bot (GitHub), routed by `@handle`; chat channels declare `connection`. */
  sharedApp?: boolean
  /** Supports host-initiated proactive outbound push via `botChannel.send`. */
  proactiveSend?: boolean
  /** Sends the files of `botChannel.reply` and `botChannel.send` with `network.upload`. */
  outboundFiles?: boolean
}

/** Field types a connection credential may take; a switch is not a credential. */
export const PLUGIN_BOT_CONNECTION_FIELD_TYPES = ['string', 'select', 'secret', 'url'] as const

/**
 * Whose sender ids a channel's owners are: `platform` when an account has one id on every bot of
 * the platform (Telegram), so an owner paired once is known to the user's other Bots' bots;
 * `connection` when each bot or app sees its own ids (Feishu), so each is paired on its own.
 */
export type BotChannelOwnerIdentity = 'platform' | 'connection'

/** Per-Bot connection a chat channel declares: what each Bot's own bot or app needs. */
export interface PluginBotChannelConnectionDecl {
  /** What the platform calls the thing each Bot gets, such as "bot" or "app". */
  noun?: PluginTexts
  /** One line on how to make one for a Bot, shown under its credentials. */
  help?: PluginTexts
  /** The credentials, kept in the home computer's key store whatever their type. */
  fields: PluginSetting[]
  ownerIdentity: BotChannelOwnerIdentity
}

/**
 * How a declared channel runs: `connections` gives each Bot its own bot or app; `shared` is one
 * app for every Bot routed by handle; `legacy` is a chat channel from a plugin version that predates
 * connections, which is not started until the plugin is updated.
 */
export type BotChannelMode = 'connections' | 'shared' | 'legacy'

export function botChannelMode(
  decl: Pick<PluginBotChannelDecl, 'connection' | 'capabilities'>,
): BotChannelMode {
  if (decl.connection) return 'connections'
  const caps = decl.capabilities ?? {}
  if (caps.sharedApp === true) return 'shared'
  // Shared apps declared before the flag existed never talk to the owner in a private chat.
  if (caps.direct !== true && caps.pairing === false) return 'shared'
  return 'legacy'
}

/** A Bot channel connection id: one per Bot and channel, also the key of its credentials. */
export const BOT_CHANNEL_CONNECTION_ID = /^bcc_[A-Za-z0-9_-]{8,64}$/

/** Manifest declaration for a single bidirectional Bot channel provided by a plugin. */
export interface PluginBotChannelDecl {
  id: string
  title: PluginTexts
  description?: PluginTexts
  /** Short badge text rendered on Bot header pills and cards (e.g. TG, FS, GH). */
  shortLabel?: string
  capabilities?: PluginBotChannelCapabilities
  /** Template illustrating how to address a Bot on this platform, e.g. `@{{handle}} ...`. */
  howToAsk?: string
  /** Present on chat channels that give each Bot its own bot or app. */
  connection?: PluginBotChannelConnectionDecl
  /** Who can be on this platform and what each may do unless the owner decides otherwise. */
  roles?: PluginBotChannelRole[]
  /** Whether an answer to someone whose changes wait is shown to the owner first; true when absent. */
  replyReview?: boolean
}

/** Events delivered between agent-host and Bot channel plugin scripts. */
export const PLUGIN_BOT_CHANNEL_EVENTS = {
  start: 'botChannel.start',
  stop: 'botChannel.stop',
  reply: 'botChannel.reply',
  send: 'botChannel.send',
  test: 'botChannel.test',
} as const

/** Events delivered for host-managed plugin WebSocket connections. */
export const PLUGIN_WS_EVENTS = {
  open: 'network.ws.open',
  message: 'network.ws.message',
  close: 'network.ws.close',
  error: 'network.ws.error',
} as const

/**
 * WebSocket caps the agent host enforces. A plugin holds `baseSockets`, which stops a script that
 * opens them in a loop, and one more for each Bot channel connection it runs, so for a channel the
 * base ones are what a reconnect may use before the dropped socket is gone.
 */
export const PLUGIN_WS_LIMITS = {
  baseSockets: 4,
  maxFrameBytes: 256 * 1024,
} as const

/** Normalizes a user-configured endpoint URL to a canonical origin (`http(s)://host[:port]`). */
export function customUrlOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = URL.parse(trimmed)
  if (!parsed) return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'wss:' &&
    parsed.protocol !== 'ws:'
  ) {
    return null
  }
  if (!parsed.hostname) return null
  const scheme =
    parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol
  const defaultPort = scheme === 'https:' ? '443' : '80'
  const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : ''
  return `${scheme}//${parsed.hostname.toLowerCase()}${port}`
}
