// What a channel plugin sends of a message, read into the fields the channel manager works with.

import { BOT_OWNER_ROLE, type BotTurnAccess } from '@shared/bot-channel-roles'
import { BOT_CHAT_TITLE_CHARS } from '@shared/bots'
import { startsWithPromptHeader, stripPromptHeaders } from '@shared/prompt-headers'
import { cutText } from '@shared/whole-text'
import { inboundMarks, type ChannelInboundMarks } from './roles'
import {
  CHANNEL_INBOUND_FILE_MAX_BYTES,
  CHANNEL_INBOUND_MAX_FILES,
  CHANNEL_INBOUND_MAX_TEXT_CHARS,
  type ChannelInboundFile,
  type ChannelQuotedMessage,
} from './types'

/** Where a `/stop` came from: the chat on a Bot's own connection, or a shared app's thread. */
export interface ChannelCommandPlace {
  channelKey: string
  chatId: string
  threadId: string | null
  isDirect: boolean
  /** Whether it is the owner's own private chat. */
  direct: boolean
  key?: string
}

export interface InboundFields extends ChannelInboundMarks {
  /** What its sender may do, once that is known. */
  access?: BotTurnAccess
  dedupId: string
  chatId: string
  senderId: string
  senderLabel: string
  text: string
  isDirect: boolean
  threadId: string | null
  messageId: string | null
  deliveryId: string | null
  externalUrl: string | null
  scope: string | null
  chatTitle: string | null
  quoted: ChannelQuotedMessage | null
  /** Files sent with it; never kept with a mention waiting for the owner. */
  files?: ChannelInboundFile[]
  /** True when incoming text exceeded `CHANNEL_INBOUND_MAX_TEXT_CHARS` and was cut. */
  textTruncated?: boolean
  /** Count of incoming files dropped during parsing (over limit, too large, empty, or invalid). */
  droppedFiles?: number
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function shortString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? cutText(value.trim(), max) : null
}

const PRIVATE_TITLE_SCAN_CHARS = 2_000
const TITLE_BREAKS = /[\s\p{Cc}]+/gu
// Direction marks and overrides, zero-width characters but the joiner emoji need, lone surrogates.
const TITLE_HIDDEN = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\p{Cs}]/gu

/**
 * The title a plugin gives a private chat, as one line safe to show: whole characters only, up to
 * the length a chat's title keeps; null when nothing readable is left.
 */
export function privateChatTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const line = stripPromptHeaders(value.slice(0, PRIVATE_TITLE_SCAN_CHARS))
    .replace(TITLE_HIDDEN, '')
    .replace(TITLE_BREAKS, ' ')
    .trim()
  if (startsWithPromptHeader(line)) return null
  let title = ''
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
    line,
  )) {
    if (title.length + segment.length > BOT_CHAT_TITLE_CHARS) break
    title += segment
  }
  title = title.trimEnd()
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(title) ? title : null
}

export function parseQuotedMessage(raw: unknown): ChannelQuotedMessage | null {
  if (!isRecord(raw)) return null
  const authorLabel = shortString(raw.authorLabel, 120)
  const text = typeof raw.text === 'string' ? cutText(raw.text.trim(), 4000) : ''
  return authorLabel && text ? { authorLabel, text } : null
}

/** A message to keep without the files sent with it. */
export function withoutFiles(m: InboundFields): InboundFields {
  const rest = { ...m }
  delete rest.files
  delete rest.droppedFiles
  return rest
}

export function parseInboundText(raw: unknown): { text: string; truncated: boolean } {
  if (typeof raw !== 'string') return { text: '', truncated: false }
  const text = cutText(raw, CHANNEL_INBOUND_MAX_TEXT_CHARS)
  return { text, truncated: text.length < raw.length }
}

/** A file's bytes as a plugin sent them in base64; null when it is not base64 or too large. */
function base64File(raw: unknown): Uint8Array | null {
  // Base64 of the largest file allowed, and nothing that is not base64.
  if (typeof raw !== 'string' || raw.length > Math.ceil(CHANNEL_INBOUND_FILE_MAX_BYTES / 3) * 4) {
    return null
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null
  return new Uint8Array(Buffer.from(raw, 'base64'))
}

export interface ParsedInboundFiles {
  files: ChannelInboundFile[]
  dropped: number
}

/**
 * The files a plugin sent with a message: as base64, or as the bytes the plugin API took for the
 * handles of what the plugin downloaded. Ones that cannot be read or are too large are counted as
 * dropped, and at most `CHANNEL_INBOUND_MAX_FILES` are taken.
 */
export function parseInboundFiles(raw: unknown): ParsedInboundFiles {
  if (!Array.isArray(raw)) return { files: [], dropped: 0 }
  const files: ChannelInboundFile[] = []
  let dropped = 0
  for (let i = 0; i < raw.length; i++) {
    if (files.length >= CHANNEL_INBOUND_MAX_FILES) {
      dropped += raw.length - i
      break
    }
    const item = raw[i]
    if (!isRecord(item)) {
      dropped++
      continue
    }
    const name = shortString(item.name, 200)
    const bytes = item.bytes instanceof Uint8Array ? item.bytes : base64File(item.base64)
    if (
      !name ||
      !bytes ||
      bytes.byteLength === 0 ||
      bytes.byteLength > CHANNEL_INBOUND_FILE_MAX_BYTES
    ) {
      dropped++
      continue
    }
    const mimeType = shortString(item.mimeType, 128)
    files.push(mimeType ? { name, bytes, mimeType } : { name, bytes })
  }
  return { files, dropped }
}

/** A group mention kept while the owner is asked; null when it cannot be read. */
export function parseAsk(raw: unknown): InboundFields | null {
  if (!isRecord(raw)) return null
  const dedupId = shortString(raw.dedupId, 200)
  const chatId = shortString(raw.chatId, 200)
  const senderId = shortString(raw.senderId, 200)
  const senderLabel = shortString(raw.senderLabel, 120)
  if (!dedupId || !chatId || !senderId || !senderLabel || typeof raw.text !== 'string') return null
  const parsedText = parseInboundText(raw.text)
  const textTruncated = raw.textTruncated === true || parsedText.truncated
  return {
    dedupId,
    chatId,
    senderId,
    senderLabel,
    text: parsedText.text,
    ...(textTruncated ? { textTruncated: true } : {}),
    isDirect: false,
    threadId: shortString(raw.threadId, 200),
    messageId: shortString(raw.messageId, 200),
    deliveryId: shortString(raw.deliveryId, 200),
    externalUrl: shortString(raw.externalUrl, 500),
    scope: shortString(raw.scope, 200),
    chatTitle: shortString(raw.chatTitle, 200),
    quoted: parseQuotedMessage(raw.quoted),
    ...inboundMarks({ key: raw.key, keyTitle: raw.keyTitle, role: raw.role ?? BOT_OWNER_ROLE }),
  }
}
