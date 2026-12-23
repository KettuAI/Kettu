// Pure helpers for handing off a regular session composer draft via `@Bot`:
// - converts `file://` URIs using the attachment host's platform (Windows vs POSIX) so remote
//   paths match the session workspace without leading-slash or separator misalignment;
// - partitions attachments into workspace path references and carried attachment blocks (images,
//   long pasted text, and byte-backed files without a disk URI);
// - builds bounded `bots.handoff` requests and orchestrates cross-host staging and cleanup.

import { resolveProjectRelativeAttachmentPath } from './composer-restore'
import type { HandoffWorkspaceResource } from './mention-menu'
import { mayHaveArrived } from './pending-send'
import type { Platform } from './platform'
import type { Attachment, UserContent } from './thread'
import { cutText } from './whole-text'

/** Maximum character length accepted by the `bots.handoff` `text` summary field. */
export const BOT_HANDOFF_TEXT_LIMIT = 4_096

export interface HandoffDraftAttachment {
  name: string
  attachment: Attachment
  /** Host currently storing `attachment.id`, or `null` for the local host. */
  hostId: string | null
  /** OS platform of `hostId`, used to decode `file://` URIs and compare workspace roots. */
  platform: Platform
}

export interface HandoffCarriedAttachment {
  attachment: Attachment
  sourceHostId: string | null
  /** True when the attachment lives on a different host than the target Bot and must be re-staged. */
  needsStage: boolean
}

export interface HandoffOriginalAttachment {
  attachment: Attachment
  sourceHostId: string | null
}

export interface BotHandoffAttachmentPlan {
  /** Workspace file/folder/disk-image references formatted into the handoff text. */
  resources: HandoffWorkspaceResource[]
  /** Byte-backed attachments (images, long pasted text, URI-less files) sent in `content`. */
  carried: HandoffCarriedAttachment[]
  /**
   * Original host attachment records not directly consumed by the target Bot's host, which must
   * be removed after a successful handoff so draft records do not leak.
   */
  releaseOnSuccess: HandoffOriginalAttachment[]
}

export interface BotHandoffPayload {
  botId: string
  sessionId: string
  text: string
  content?: UserContent[]
  contextSummary?: string
}

/**
 * Decodes a `file://` URI into a native path on `platform` without a trailing separator (except
 * root paths such as `/` or `C:\`), or returns `null` when `uri` is not a valid `file:` URI.
 */
export function fileUriToHostPath(uri: string, platform: Platform): string | null {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  let decoded: string
  try {
    decoded = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  if (platform === 'win32') {
    const isUnc = url.hostname.length > 0 && url.hostname.toLowerCase() !== 'localhost'
    const nativePath = isUnc
      ? `\\\\${url.hostname}${decoded.replace(/\//g, '\\')}`
      : decoded.replace(/^\/([a-z]:)/i, '$1').replace(/\//g, '\\')
    return nativePath.length > 3 ? nativePath.replace(/\\+$/, '') : nativePath
  }
  return decoded.length > 1 ? decoded.replace(/\/+$/, '') : decoded
}

/**
 * Converts a disk attachment's `file://` URI into a display path for `@Bot` handoff resources:
 * workspace-relative with forward slashes when inside `workspaceFolder`, otherwise the normalized
 * path on `platform` (preserving Windows UNC syntax and avoiding leading `/C:/...` on Windows).
 */
export function formatHandoffResourcePath(
  uri: string | null,
  fallbackName: string,
  workspaceFolder: string | null,
  platform: Platform,
): string {
  const rawPath = uri ? fileUriToHostPath(uri, platform) : null
  if (!rawPath) return fallbackName
  if (workspaceFolder) {
    const rel = resolveProjectRelativeAttachmentPath(rawPath, workspaceFolder, platform)
    if (rel) return rel
  }
  if (platform === 'win32') {
    return rawPath.startsWith('\\\\') ? rawPath : rawPath.replace(/\\/g, '/')
  }
  return rawPath
}

/**
 * Splits ready composer attachments for a `@Bot` handoff into workspace path references, carried
 * attachment blocks, and unconsumed source records to release once the handoff succeeds.
 */
export function planBotHandoffAttachments({
  attachments,
  workspaceFolder,
  botHostId,
}: {
  attachments: readonly HandoffDraftAttachment[]
  workspaceFolder: string | null
  botHostId: string | null
}): BotHandoffAttachmentPlan {
  const resources: HandoffWorkspaceResource[] = []
  const carried: HandoffCarriedAttachment[] = []
  const releaseOnSuccess: HandoffOriginalAttachment[] = []

  for (const item of attachments) {
    const { attachment, hostId: sourceHostId, platform } = item
    const hasUri = typeof attachment.uri === 'string' && attachment.uri.length > 0

    if (attachment.type === 'folder') {
      resources.push({
        path: formatHandoffResourcePath(attachment.uri, item.name, workspaceFolder, platform),
        folder: true,
      })
      releaseOnSuccess.push({ attachment, sourceHostId })
      continue
    }

    if (attachment.type === 'file' && hasUri) {
      resources.push({
        path: formatHandoffResourcePath(attachment.uri, item.name, workspaceFolder, platform),
        folder: false,
      })
      releaseOnSuccess.push({ attachment, sourceHostId })
      continue
    }

    // Images (clipboard screenshots or disk images), long pasted texts, and URI-less uploaded
    // files (such as web uploads or oversized pasted texts) must travel in `content` so the Bot
    // receives their actual bytes/text instead of dropping them.
    if (attachment.type === 'image' && hasUri) {
      resources.push({
        path: formatHandoffResourcePath(attachment.uri, item.name, workspaceFolder, platform),
        folder: false,
      })
    }
    const needsStage = sourceHostId !== botHostId
    carried.push({ attachment, sourceHostId, needsStage })
    if (needsStage) {
      releaseOnSuccess.push({ attachment, sourceHostId })
    }
  }

  return { resources, carried, releaseOnSuccess }
}

/**
 * Builds the `bots.handoff` RPC request payload. Uses `content` whenever carried attachments are
 * present or the full text exceeds the 4,096-character `text` summary limit; omits `content` for
 * short text-only handoffs to preserve minimal wire payloads.
 */
export function buildBotHandoffRequest({
  botId,
  sessionId,
  text,
  carriedAttachments,
  contextSummary,
}: {
  botId: string
  sessionId: string
  text: string
  carriedAttachments: readonly Attachment[]
  contextSummary?: string
}): BotHandoffPayload {
  const trimmed = text.trim()
  const needsContent = carriedAttachments.length > 0 || text.length > BOT_HANDOFF_TEXT_LIMIT
  if (!needsContent) {
    return {
      botId,
      sessionId,
      text,
      ...(contextSummary ? { contextSummary } : {}),
    }
  }
  const content: UserContent[] = [
    ...(trimmed ? [{ type: 'text' as const, text }] : []),
    ...carriedAttachments.map((attachment) => ({
      type: 'ref' as const,
      ref: { kind: 'attachment' as const, attachment },
    })),
  ]
  return {
    botId,
    sessionId,
    text: trimmed ? cutText(trimmed, BOT_HANDOFF_TEXT_LIMIT) : '',
    content,
    ...(contextSummary ? { contextSummary } : {}),
  }
}

export interface ExecuteBotHandoffDeps<TResult> {
  plan: BotHandoffAttachmentPlan
  botHostId: string | null
  buildRequest: (carriedAttachments: readonly Attachment[]) => BotHandoffPayload
  readAttachment: (
    hostId: string | null,
    id: string,
  ) => Promise<{ mimeType: string; bytes: ArrayBuffer }>
  addAttachment: (
    hostId: string | null,
    params: {
      source: { bytes: ArrayBuffer; mimeType: string; name: string }
      thumb: string | null
    },
  ) => Promise<Attachment>
  removeAttachment: (hostId: string | null, id: string) => Promise<void>
  sendHandoff: (payload: BotHandoffPayload) => Promise<TResult>
  releaseOriginals: (items: readonly HandoffOriginalAttachment[]) => void
}

function defaultCarriedMimeType(attachment: Attachment): string {
  if (attachment.mimeType) return attachment.mimeType
  if (attachment.type === 'text') return 'text/plain'
  if (attachment.type === 'image') return 'image/png'
  return 'application/octet-stream'
}

function carriedImageThumb(attachment: Attachment): string | null {
  return attachment.type === 'image' && attachment.thumb?.startsWith('data:image/')
    ? attachment.thumb
    : null
}

/**
 * Stages any cross-host carried attachments onto the target Bot's host, dispatches `bots.handoff`,
 * releases unconsumed original draft records on success, and rolls back newly staged records on
 * failure so the caller can safely restore the composer draft. A hand-off that got no answer may
 * have arrived, so what was staged for it stays.
 */
export async function executeBotHandoff<TResult>({
  plan,
  botHostId,
  buildRequest,
  readAttachment,
  addAttachment,
  removeAttachment,
  sendHandoff,
  releaseOriginals,
}: ExecuteBotHandoffDeps<TResult>): Promise<TResult> {
  const stagedOnBotHome: Attachment[] = []
  const carriedAttachments: Attachment[] = []
  let sending = false
  try {
    for (const item of plan.carried) {
      if (!item.needsStage) {
        carriedAttachments.push(item.attachment)
        continue
      }
      const data = await readAttachment(item.sourceHostId, item.attachment.id)
      const staged = await addAttachment(botHostId, {
        source: {
          bytes: data.bytes,
          mimeType: data.mimeType || defaultCarriedMimeType(item.attachment),
          name: item.attachment.name,
        },
        thumb: carriedImageThumb(item.attachment),
      })
      stagedOnBotHome.push(staged)
      carriedAttachments.push(staged)
    }
    sending = true
    const result = await sendHandoff(buildRequest(carriedAttachments))
    if (plan.releaseOnSuccess.length > 0) {
      releaseOriginals(plan.releaseOnSuccess)
    }
    return result
  } catch (error) {
    for (const staged of sending && mayHaveArrived(error) ? [] : stagedOnBotHome) {
      void removeAttachment(botHostId, staged.id).catch(() => {})
    }
    throw error
  }
}
