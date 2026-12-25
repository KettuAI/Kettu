// Shared types for plugin-provided bidirectional Bot channels.

import type { BotTurnAccess } from '@shared/bot-channel-roles'
import type { BotChannelReplyMode, PluginBotChannelCapabilities } from '@shared/plugin-bot-channels'
import type { RoutineChatBlock } from '@shared/routine-delivery'
import type { AuditedFiles } from './outbound'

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

/** How many files one channel message brings, how large each may be, and max text length. */
export const CHANNEL_INBOUND_MAX_FILES = 5
export const CHANNEL_INBOUND_FILE_MAX_BYTES = 10 * 1024 * 1024
export const CHANNEL_INBOUND_MAX_TEXT_CHARS = 16_000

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
  /** The platform's thread the reply goes back to (topic, root_id, issue/PR number), if any. */
  threadId: string | null
  /** Original message or comment ID used for threaded replies. */
  messageId: string | null
  /** Platform delivery/callback ID echoed back to the plugin on reply. */
  deliveryId: string | null
  /** Immutable platform sender ID (never display name). */
  senderId: string
  /** Human-readable display label (UI only; never used for authorization). */
  senderLabel: string
  /** The sender's role there: `owner`, or what the plugin names it. */
  role: string
  /** What the owner lets that role do; a message of a role without an answer never gets here. */
  access: BotTurnAccess
  /** The session the message belongs in, when the plugin names one; also one for several chats. */
  key?: string
  /** What to call that session when it opens. */
  keyTitle?: string
  /** True in a private chat, the owner's or someone else's; false for group mentions. */
  isDirect: boolean
  /** The user's text; on a shared app, with the leading `@handle` / `/handle` stripped. */
  text: string
  /**
   * The group's name, for a group message. For a private one, only the title its chat is opened
   * with: outside text, never a sign of a group and never given to the agent.
   */
  chatTitle?: string | null
  /** The message this one replied to, when someone else wrote it. */
  quoted?: ChannelQuotedMessage | null
  /** Optional external URL linking back to the issue, PR, or chat thread. */
  externalUrl?: string | null
  /** Optional platform scope identifier (such as `owner/repo`) for project matching. */
  scope?: string | null
  /** Files sent with the message, not yet kept anywhere. */
  files?: ChannelInboundFile[]
  /** True when the incoming message text was cut at `CHANNEL_INBOUND_MAX_TEXT_CHARS`. */
  textTruncated?: boolean
  /** Number of incoming attachments dropped before saving (count, size, or unreadable payload). */
  droppedFiles?: number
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

/** Verified paired or allowlisted outbound target on a plugin Bot channel. */
export interface ChannelPairedTarget {
  botId: string
  channelKey: string
  channelId: string
  channelTitle: string
  channelShortLabel: string
  connectionId: string | null
  /** Display label of the Bot's own bot or app on this channel, when known. */
  sendAs: string | null
  chatId: string
  /** Recorded forum topic or thread ID for this chat, when known. */
  threadId: string | null
  /** Human-readable group title or paired owner label, when known. */
  chatTitle: string | null
  /** The platform's id of the person a direct chat is with, when known. */
  peerId?: string
  /** True for a paired owner direct chat; false for an allowlisted/joined group chat. */
  isDirect: boolean
  /** Whether the underlying channel or Bot connection is currently running. */
  active: boolean
  /**
   * Explicit manifest capability flag: `true` advertises `botChannel.send`, `false` explicitly
   * opts out, `null` leaves support unspecified until probed on send.
   */
  proactiveSend: boolean | null
  /** Why no message of the Bot's own can go there; absent when one can. */
  cannotSend?: RoutineChatBlock
  /** The channel's plugin, when a newer version of it can send there. */
  updatePluginId?: string
  /** Whether the channel's plugin sends the files of a message. */
  outboundFiles?: boolean
}

/** Proactive outbound message payload sent to a channel plugin via `botChannel.send`. */
export interface ChannelOutboundPayload {
  title?: string
  body: string
  meta?: string
}

/** Machine-readable failure codes for proactive outbound channel delivery. */
export type ChannelSendErrorCode =
  | 'unsupported'
  | 'not_installed'
  | 'needs_update'
  | 'not_connected'
  | 'not_paired'
  | 'target_not_allowed'
  | 'private_bot'
  | 'paused'
  | 'rate_limited'
  | 'invalid'
  | 'plugin_error'
  | 'delivery_failed'

/** Structured delivery outcome for a proactive outbound `botChannel.send` attempt. */
export interface ChannelSendResult {
  ok: boolean
  /** Platform-assigned message ID when `ok` is true and reported by the plugin. */
  messageId: string | null
  /** True when the installed channel plugin does not implement `botChannel.send`. */
  unsupported?: boolean
  /** Machine-readable error code when `ok` is false. */
  code?: ChannelSendErrorCode
  /** Human-readable failure reason when `ok` is false. */
  error?: string
  /** Seconds until the rate limit window allows another send, when `code === 'rate_limited'`. */
  retryAfterSeconds?: number
  /** Verified target metadata resolved by the host, when available. */
  target?: ChannelPairedTarget
  /** Unique audit entry identifier recorded for this outbound attempt. */
  auditId?: string
}

/** Bounded secret-free audit record kept for every proactive outbound push attempt. */
export interface ChannelOutboundAuditEntry {
  id: string
  at: number
  botId: string
  channelKey: string
  chatId: string
  threadId: string | null
  isDirect: boolean | null
  callerSessionId: string | null
  titlePreview?: string
  bodyPreview: string
  bodyChars: number
  /** How many files were to go with it, and those that could. */
  files?: AuditedFiles
  ok: boolean
  messageId: string | null
  code?: ChannelSendErrorCode
  error?: string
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
