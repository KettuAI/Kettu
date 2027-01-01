// Limits of the attachments a message carries, checked in the composer and again by the host,
// and the rules both use to tell how an attachment is sent.

import { cutText, repairCutText } from './whole-text'
import { utf8ByteLength } from './file-name'
import type { Attachment, UserContent } from './thread'
import { isBrowserNote } from './browser'

/** Attachments in one prompt. */
export const ATTACHMENT_LIMIT = 20

/** Images attached to a single side-chat question or steered follow-up. */
export const SIDE_IMAGE_LIMIT = 10

/** Characters in the passage a side-chat question quotes. */
export const SIDE_QUOTE_CHARS = 16_000

/** 单条消息随 prompt 内联发送的字节上限（含文本、内联小文本与 base64 图片；链接型大文件不计入）。 */
export const PROMPT_BYTES = 20 * 1024 * 1024

/** An attachment's share of `PROMPT_BYTES`: base64 is a third larger than the bytes. */
export function sentBytes(size: number): number {
  return Math.ceil((size * 4) / 3)
}

/** An image larger than this on a side is scaled to fit it before it is sent. */
export const IMAGE_SIDE = 2000

/** An image file larger than this is scaled too: 5 MB once in base64, every model's limit. */
export const IMAGE_BYTES = 3.75 * 1024 * 1024

/** The most bytes the host takes for one attachment it is handed. */
export const ATTACHMENT_BYTES = 20 * 1024 * 1024

/** Thumbnails are displayed up to this many CSS pixels on their longer side. */
export const THUMB_SIDE = 224

/**
 * Thumbnails are generated at 2× display size (448 px on their longer side) so high-DPI screens
 * keep small UI text sharp while CSS layout stays bounded by `THUMB_SIDE`.
 */
export const THUMB_PIXEL_SIDE = THUMB_SIDE * 2

/** Primary WebP quality used when generating image attachment thumbnails. */
export const THUMB_WEBP_QUALITY = 0.9

/** Fallback WebP quality when the primary thumbnail exceeds `THUMB_CHARS`. */
export const THUMB_WEBP_FALLBACK_QUALITY = 0.82

/** A thumbnail's data URL is never longer than this. */
export const THUMB_CHARS = 256 * 1024

/** The image types every model takes as images; others are re-encoded first. */
export const MODEL_IMAGE_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]

/** A text file up to this size goes with its contents, about what an agent's own file read takes. */
export const EMBED_BYTES = 256 * 1024

/** Max raw bytes for inline audio or embedded PDF/video media (~13.3 MB in base64, within PROMPT_BYTES). */
export const MEDIA_EMBED_BYTES = 10 * 1024 * 1024

// Besides text/*, the types the host gives a file it found to be text.
const TEXT_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/x-sh',
  'image/svg+xml',
])

/** Whether the host found a file of this type to be text. */
export function isTextType(mimeType: string | null): boolean {
  return mimeType !== null && (mimeType.startsWith('text/') || TEXT_TYPES.has(mimeType))
}

interface Sendable {
  id?: string
  type: 'image' | 'file' | 'folder' | 'text'
  mimeType: string | null
  size: number | null
  animated?: boolean
  browserNote?: string
}

/** Caption placed immediately before the associated region image in the agent's prompt. */
export function browserRegionCaption(note: string): string {
  return `Note for the following browser region screenshot: ${note}`
}

/** Distinguishes a fallback caption generated for an older host from text typed by the user. */
function browserRegionNotePrefix(attachmentId: string): string {
  return `[Kettu browser region note ${attachmentId}] ${browserRegionCaption('')}`
}

/** Text placed before an image when an older host drops attachment.browserNote. */
export function browserRegionNoteText(attachmentId: string, note: string): string {
  return `${browserRegionNotePrefix(attachmentId)}${note}`
}

/** Decode an older host's adjacent caption and image before displaying or editing a message. */
export function restoreBrowserRegionNotes(content: readonly UserContent[]): readonly UserContent[] {
  let restored: UserContent[] | undefined
  for (let index = 0; index < content.length; index++) {
    const part = content[index]!
    const next = content[index + 1]
    if (
      part.type === 'text' &&
      !part.command &&
      next?.type === 'ref' &&
      next.ref.kind === 'attachment' &&
      next.ref.attachment.type === 'image' &&
      next.ref.attachment.browserNote === undefined
    ) {
      const prefix = browserRegionNotePrefix(next.ref.attachment.id)
      const browserNote = part.text.slice(prefix.length)
      if (part.text.startsWith(prefix) && browserNote && isBrowserNote(browserNote)) {
        restored ??= content.slice(0, index)
        restored.push({
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: { ...next.ref.attachment, browserNote, browserCapture: true },
          },
        })
        index++
        continue
      }
    }
    restored?.push(part)
  }
  return restored ?? content
}

/**
 * Preserve a legacy region note when a host gives an edited message back with fresh attachment
 * IDs. The marker still names the original ID, so bind it to the returned image only when its
 * stable file identity matches the image that originally carried that marker.
 */
export function restoreRewoundBrowserRegionNotes(
  content: readonly UserContent[],
  original: readonly UserContent[],
): readonly UserContent[] {
  const sources = restoreBrowserRegionNotes(original).flatMap((part) => {
    if (part.type !== 'ref' || part.ref.kind !== 'attachment') return []
    const { attachment } = part.ref
    return attachment.type === 'image' && attachment.browserNote !== undefined
      ? [[attachment.id, attachment, attachment.browserNote] as const]
      : []
  })
  if (sources.length === 0) return content
  let restored: UserContent[] | undefined
  for (let index = 0; index < content.length; index++) {
    const part = content[index]!
    const next = content[index + 1]
    if (
      part.type !== 'text' ||
      part.command ||
      next?.type !== 'ref' ||
      next.ref.kind !== 'attachment' ||
      next.ref.attachment.type !== 'image' ||
      next.ref.attachment.browserNote !== undefined
    ) {
      restored?.push(part)
      continue
    }
    const returnedAttachment = next.ref.attachment
    const matchIndex = sources.findIndex(
      ([id, originalAttachment, note]) =>
        part.text === browserRegionNoteText(id, note) &&
        returnedAttachment.name === originalAttachment.name &&
        returnedAttachment.mimeType === originalAttachment.mimeType &&
        returnedAttachment.size === originalAttachment.size &&
        (!originalAttachment.blob ||
          !returnedAttachment.blob ||
          returnedAttachment.blob === originalAttachment.blob),
    )
    if (matchIndex < 0) {
      restored?.push(part)
      continue
    }
    const match = sources.splice(matchIndex, 1)[0]!
    restored ??= content.slice(0, index)
    restored.push({
      type: 'ref',
      ref: {
        kind: 'attachment',
        attachment: {
          ...returnedAttachment,
          browserNote: match[2],
          browserCapture: true,
        },
      },
    })
    index++
  }
  return restored ?? content
}

/** Preserve the note on the wire even when an older host strips attachment metadata. */
export function attachmentPromptParts(
  attachment: Attachment,
  supportsBrowserNotes: boolean,
): UserContent[] {
  const note = attachment.browserNote?.trim() ? attachment.browserNote : undefined
  const legacyAttachment = { ...attachment }
  delete legacyAttachment.browserNote
  delete legacyAttachment.browserCapture
  if (supportsBrowserNotes) {
    if (note === attachment.browserNote) {
      return [{ type: 'ref', ref: { kind: 'attachment', attachment } }]
    }
    const cleanAttachment = { ...attachment }
    if (note === undefined) delete cleanAttachment.browserNote
    else cleanAttachment.browserNote = note
    return [{ type: 'ref', ref: { kind: 'attachment', attachment: cleanAttachment } }]
  }
  if (!note) {
    return [{ type: 'ref', ref: { kind: 'attachment', attachment: legacyAttachment } }]
  }
  return [
    { type: 'text', text: browserRegionNoteText(attachment.id, note) },
    { type: 'ref', ref: { kind: 'attachment', attachment: legacyAttachment } },
  ]
}

/** Whether a file goes with its contents to an agent that takes embedded context. */
export function embedsText(attachment: Sendable): boolean {
  return (
    attachment.type === 'file' &&
    isTextType(attachment.mimeType) &&
    attachment.size !== null &&
    attachment.size <= EMBED_BYTES
  )
}

/** 单个附件计入 `PROMPT_BYTES` 的体积：图片按 base64 计，仅不超过内联阈值的文本计入，走文件链接的附件记为 0。 */
export function promptShare(attachment: Sendable, legacyBrowserNote = false): number {
  if (attachment.type === 'image') {
    const note = attachment.browserNote?.trim() ? attachment.browserNote : undefined
    const caption = note
      ? utf8ByteLength(
          legacyBrowserNote && attachment.id
            ? browserRegionNoteText(attachment.id, note)
            : browserRegionCaption(note),
        )
      : 0
    return (attachment.animated ? 0 : sentBytes(attachment.size ?? 0)) + caption
  }
  if (attachment.type === 'text') {
    return attachment.size !== null && attachment.size <= EMBED_BYTES ? attachment.size : 0
  }
  return embedsText(attachment) ? (attachment.size ?? 0) : 0
}

/** A paste longer than this, in characters, becomes a pasted text attachment. */
export const PASTED_TEXT_CHARS = 10_000

const PREVIEW_LINES = 3

// Far wider than a tile shows, so the thumb stays small whatever the text's lines are.
const PREVIEW_LINE_CHARS = 120

const TEXT_THUMB = /^data:text\/plain;charset=utf-8;lines=(\d+),(.*)$/s

/** A text's lines, not counting the empty one after a final line break. */
export function lineCount(text: string): number {
  if (text === '') return 0
  const breaks = text.match(/\r\n|\r|\n/g)?.length ?? 0
  return /[\r\n]$/.test(text) ? breaks : breaks + 1
}

/**
 * A pasted text's thumb: its first three lines and its line count as a text/plain data URL, so a
 * restored draft and the thread show its tile without reading its bytes.
 */
export function textThumb(text: string): string {
  const lines = text
    .split(/\r\n|\r|\n/, PREVIEW_LINES)
    .map((line) => repairCutText(cutText(line, PREVIEW_LINE_CHARS)))
  return `data:text/plain;charset=utf-8;lines=${lineCount(text)},${encodeURIComponent(lines.join('\n'))}`
}

/** What a pasted text's thumb holds, or null when it is not one. */
export function readTextThumb(thumb: string | null): { lines: string[]; count: number } | null {
  const match = thumb ? TEXT_THUMB.exec(thumb) : null
  if (!match) return null
  try {
    return { lines: decodeURIComponent(match[2]!).split('\n'), count: Number(match[1]) }
  } catch {
    return null
  }
}

/** A file or folder main granted the host for one attachment, as the renderer knows it. */
export interface GrantedAttachment {
  grantId: string
  name: string
  kind: 'file' | 'folder'
  /** A file's bytes when it was granted; null for a folder. */
  size: number | null
}

/** What main hands the host: the path behind a grant, which the renderer never sees. */
export interface AttachmentGrant {
  grantId: string
  path: string
  kind: 'file' | 'folder'
}
