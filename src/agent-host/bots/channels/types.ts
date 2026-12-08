// Shared types for plugin-provided bidirectional Bot channels.

import type { BotChannelReplyMode, PluginBotChannelCapabilities } from '@shared/plugin-bot-channels'

/** A message the sender replied to, carried as data marked with its author, never as instructions. */
export interface ChannelQuotedMessage {
  authorLabel: string
  text: string
}

/** A file sent with a channel message, which Kettu keeps in the Bot's space. */
export interface ChannelInboundFile {
  name: string
  bytes: Uint8Array
  /** 可选附件 MIME 类型，用于原名无扩展名时补齐文件后缀。 */
  mimeType?: string | null
}

/** How many files one channel message brings, and how large each may be. */
export const CHANNEL_INBOUND_MAX_FILES = 5
export const CHANNEL_INBOUND_FILE_MAX_BYTES = 10 * 1024 * 1024

/** Normalized inbound message routed from a Bot channel plugin to a resolved local Bot. */
export interface ChannelInboundMessage {
  botId: string
  /** Global plugin channel key: `plugin:<pluginId>:<channelId>`. */
  channelKey: string
  /** The Bot's own connection that received it; null on a shared app such as GitHub. */
  connectionId: string | null
  /** Localized display title of the originating channel plugin. */
  channelTitle: string
  /** Short badge label (e.g. TG, FS, GH, WS). */
  channelShortLabel: string
  /** Capabilities declared by this channel plugin. */
  capabilities: PluginBotChannelCapabilities
  /** Unique platform delivery/message identifier used for 24h idempotent deduplication. */
  dedupId: string
  /** Chat room, direct conversation, or repository identifier. */
  chatId: string
  /** Isolated thread key (topic, root_id, issue/PR number); null for direct owner DM. */
  threadId: string | null
  /** Original message or comment ID used for threaded replies. */
  messageId: string | null
  /** Platform delivery/callback ID echoed back to the plugin on reply. */
  deliveryId: string | null
  /** Immutable platform sender ID (never display name). */
  senderId: string
  /** Human-readable display label (UI only; never used for authorization). */
  senderLabel: string
  /** True for private owner DM; false for group mentions or webhook events. */
  isDirect: boolean
  /** The user's text; on a shared app, with the leading `@handle` / `/handle` stripped. */
  text: string
  /** The group's name, for a group message. */
  chatTitle?: string | null
  /** The message this one replied to, when someone else wrote it. */
  quoted?: ChannelQuotedMessage | null
  /** Optional external URL linking back to the issue, PR, or chat thread. */
  externalUrl?: string | null
  /** Optional platform scope identifier (such as `owner/repo`) for project matching. */
  scope?: string | null
  /** Files sent with the message, not yet kept anywhere. */
  files?: ChannelInboundFile[]
}

/** Reply target pointing back to the originating plugin Bot channel conversation. */
export interface ChannelReplyTarget {
  botId: string
  channelKey: string
  chatId: string
  threadId?: string | null
  messageId?: string | null
  deliveryId?: string | null
  replyMode?: BotChannelReplyMode
}

/** Structured outbound reply payload sent back to a channel plugin via `botChannel.reply`. */
export interface ChannelReplyPayload {
  title?: string
  body: string
  status?: 'accepted' | 'running' | 'waiting_user' | 'done' | 'failed'
  meta?: string
}

/** Parses built-in control commands (`/pair 123456`, `/status`, `/stop`, `/new`) from external messages. */
export function parseChannelCommand(
  text: string,
): { kind: 'pair'; code: string } | { kind: 'status' } | { kind: 'stop' } | { kind: 'new' } | null {
  const trimmed = text.trim()
  const pair = trimmed.match(/^\/pair(?:@[a-z0-9_]+)?\s+(\d{6})$/i)
  if (pair) return { kind: 'pair', code: pair[1]! }
  if (/^\/status(?:@[a-z0-9_]+)?$/i.test(trimmed)) return { kind: 'status' }
  if (/^\/stop(?:@[a-z0-9_]+)?$/i.test(trimmed)) return { kind: 'stop' }
  if (/^\/new(?:@[a-z0-9_]+)?$/i.test(trimmed)) return { kind: 'new' }
  return null
}

/** Parses a leading `@handle` or `/handle` mention used on external messaging channels. */
export function parseExternalHandleMention(text: string): { handle: string; body: string } | null {
  const trimmed = text.trim()
  const match = trimmed.match(/^[@/]([a-z0-9][a-z0-9_-]{0,31})(?:\s+([\s\S]*))?$/i)
  if (!match) return null
  return {
    handle: match[1]!.toLowerCase(),
    body: (match[2] ?? '').trim(),
  }
}
