// Pure workflow step attachment upload, retry, and cleanup helpers shared by `triggerInput` and
// `retriggerStep`. Keeps runtime-agnostic types so tests run cleanly without DOM or Node globals.

import type { HostParams } from './agent-host'
import { ATTACHMENT_BYTES, type GrantedAttachment } from './attachments'
import type { Attachment } from './thread'
import {
  MAX_STEP_INPUT_ATTACHMENTS,
  STEP_INPUT_ATTACHMENT_DATA_CHARS,
  STEP_INPUT_ATTACHMENT_NAME_CHARS,
  type StepInputAttachment,
} from './workflow'

/** Minimal browser `File` subset needed to upload a workflow step attachment. */
export interface StepAttachmentFileLike {
  readonly name: string
  readonly type: string
  readonly size: number
  arrayBuffer(): Promise<ArrayBuffer>
}

/** Local UI draft entry for a step attachment before `triggerInput` / `retriggerStep` succeeds. */
export interface StepAttachmentDraft<F extends StepAttachmentFileLike = StepAttachmentFileLike> {
  id: string
  attachment: StepInputAttachment
  /** Kept until submission succeeds so failed uploads or host switches can retry without re-picking. */
  file?: F
  /** Host that currently holds `attachment.attachmentId` (null = local host). */
  uploadedHostId?: string | null
  /** True when prefilled from a pending round's already-materialized retry attachment. */
  preserved?: boolean
  /** Explicit upload failure message when the file has not yet been uploaded to the target host. */
  error?: string
}

export interface StepAttachmentMessageFormatters {
  emptyFile?(name: string): string
  tooLarge?(name: string, limitMb: number): string
  missingRef?(name: string): string
  uploadFailed?(name: string, reason: string): string
  formatError?(error: unknown): string
}

export interface StepAttachmentUploadDeps<
  F extends StepAttachmentFileLike = StepAttachmentFileLike,
> {
  hostId: string | null
  upload(hostId: string | null, params: HostParams<'attachments.add'>): Promise<Attachment>
  remove?(hostId: string | null, id: string): Promise<void>
  grantFiles?(files: F[]): Promise<(GrantedAttachment | null)[]>
  readBytes?(file: F): Promise<ArrayBuffer>
  readImagePreview?(file: F): Promise<string | undefined>
  messages?: StepAttachmentMessageFormatters
  createDraftId?(): string
}

export interface StepAttachmentBatchResult<
  F extends StepAttachmentFileLike = StepAttachmentFileLike,
> {
  drafts: StepAttachmentDraft<F>[]
  errors: string[]
}

export type StepAttachmentSubmitResult<F extends StepAttachmentFileLike = StepAttachmentFileLike> =
  | { ok: true; attachments: StepInputAttachment[]; drafts: StepAttachmentDraft<F>[] }
  | { ok: false; error: string; drafts: StepAttachmentDraft<F>[] }

const EXTENSION_MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/x-typescript',
  '.tsx': 'text/x-typescript',
  '.ets': 'text/x-typescript',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.swift': 'text/x-swift',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.sql': 'application/sql',
  '.sh': 'application/x-sh',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
}

let draftSeq = 1

function nextDraftId(): string {
  return `step-att-${draftSeq++}`
}

function defaultFormatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim()
  if (typeof error === 'string' && error.trim().length > 0) return error.trim()
  return 'Upload failed'
}

function sanitizeAttachmentName(rawName: string, isImage: boolean): string {
  const cleaned = rawName.replaceAll('\0', '').trim()
  const fallback = isImage ? 'image.png' : 'file'
  return (cleaned || fallback).slice(0, STEP_INPUT_ATTACHMENT_NAME_CHARS)
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot).toLowerCase()
}

/** Resolves a valid non-empty MIME type for `attachments.add`, falling back by file extension. */
export function inferStepAttachmentMimeType(
  file: Pick<StepAttachmentFileLike, 'name' | 'type'>,
): string {
  const explicit = file.type.replaceAll('\0', '').trim()
  if (explicit.length > 0 && explicit.length <= 120) return explicit
  const ext = extensionOf(file.name.trim())
  return (ext && EXTENSION_MIME_TYPES[ext]) || 'application/octet-stream'
}

function formatUploadFailure(
  name: string,
  reason: string,
  messages?: StepAttachmentMessageFormatters,
): string {
  return messages?.uploadFailed
    ? messages.uploadFailed(name, reason)
    : `Failed to attach "${name}": ${reason}`
}

function normalizeMimeType(value: string | null | undefined, fallback: string): string {
  const cleaned = value?.replaceAll('\0', '').trim() ?? ''
  if (cleaned.length > 0 && cleaned.length <= 120) return cleaned
  return fallback
}

async function tryLocalFileGrant<F extends StepAttachmentFileLike>(
  file: F,
  deps: StepAttachmentUploadDeps<F>,
): Promise<Attachment | null> {
  if (deps.hostId !== null || !deps.grantFiles) return null
  const [grant] = await deps.grantFiles([file])
  if (!grant || grant.kind !== 'file') return null
  return deps.upload(null, { source: { grantId: grant.grantId }, thumb: null })
}

async function uploadOneStepFile<F extends StepAttachmentFileLike>(
  file: F,
  deps: StepAttachmentUploadDeps<F>,
): Promise<StepInputAttachment> {
  const mimeType = inferStepAttachmentMimeType(file)
  const isImage = mimeType.startsWith('image/')
  const name = sanitizeAttachmentName(file.name, isImage)
  const limitMb = Math.round(ATTACHMENT_BYTES / (1024 * 1024))
  let uploaded: Attachment | null

  if (file.size > ATTACHMENT_BYTES) {
    uploaded = await tryLocalFileGrant(file, deps)
    if (!uploaded) {
      const reason = deps.messages?.tooLarge
        ? deps.messages.tooLarge(name, limitMb)
        : `exceeds the ${limitMb} MB upload limit`
      throw new Error(reason)
    }
  } else {
    const bytes = deps.readBytes ? await deps.readBytes(file) : await file.arrayBuffer()
    if (bytes.byteLength === 0) {
      uploaded = await tryLocalFileGrant(file, deps)
      if (!uploaded) {
        const reason = deps.messages?.emptyFile
          ? deps.messages.emptyFile(name)
          : 'file is empty and cannot be uploaded'
        throw new Error(reason)
      }
    } else if (bytes.byteLength > ATTACHMENT_BYTES) {
      uploaded = await tryLocalFileGrant(file, deps)
      if (!uploaded) {
        const reason = deps.messages?.tooLarge
          ? deps.messages.tooLarge(name, limitMb)
          : `exceeds the ${limitMb} MB upload limit`
        throw new Error(reason)
      }
    } else {
      uploaded = await deps.upload(deps.hostId, {
        source: { bytes, mimeType, name },
        thumb: null,
      })
    }
  }

  let dataUrl: string | undefined
  if (isImage && deps.readImagePreview) {
    const preview = await deps.readImagePreview(file).catch(() => undefined)
    if (
      typeof preview === 'string' &&
      preview.startsWith('data:image/') &&
      preview.length <= STEP_INPUT_ATTACHMENT_DATA_CHARS
    ) {
      dataUrl = preview
    }
  }

  return {
    kind: isImage ? 'image' : 'file',
    name,
    mimeType: normalizeMimeType(uploaded.mimeType, mimeType),
    attachmentId: uploaded.id,
    ...(dataUrl ? { dataUrl } : {}),
  }
}

/**
 * Reads and uploads newly selected files onto the target task host via `attachments.add`.
 * Any file whose upload fails is retained as a failed draft carrying its original `File` so the
 * caller can surface an explicit error and preserve user input/attachments for retry.
 */
export async function uploadStepAttachments<F extends StepAttachmentFileLike>(
  files: readonly F[],
  existingCount: number,
  deps: StepAttachmentUploadDeps<F>,
): Promise<StepAttachmentBatchResult<F>> {
  const remaining = Math.max(0, MAX_STEP_INPUT_ATTACHMENTS - existingCount)
  const list = files.slice(0, remaining)
  const drafts: StepAttachmentDraft<F>[] = []
  const errors: string[] = []
  const makeId = deps.createDraftId ?? nextDraftId
  const formatError = deps.messages?.formatError ?? defaultFormatError

  for (const file of list) {
    const mimeType = inferStepAttachmentMimeType(file)
    const isImage = mimeType.startsWith('image/')
    const name = sanitizeAttachmentName(file.name, isImage)
    try {
      const attachment = await uploadOneStepFile(file, deps)
      drafts.push({
        id: makeId(),
        attachment,
        file,
        uploadedHostId: deps.hostId,
      })
    } catch (reason) {
      const message = formatUploadFailure(name, formatError(reason), deps.messages)
      errors.push(message)
      drafts.push({
        id: makeId(),
        attachment: {
          kind: isImage ? 'image' : 'file',
          name,
          mimeType,
        },
        file,
        error: message,
      })
    }
  }

  return { drafts, errors }
}

/**
 * Ensures every draft attachment is uploaded to `deps.hostId` before submitting `triggerInput` or
 * `retriggerStep`. Retries failed/un-uploaded drafts (or re-uploads if the target host changed),
 * preserves already-uploaded drafts, and refuses submission rather than degrading to hollow names.
 */
export async function ensureStepAttachmentsUploaded<F extends StepAttachmentFileLike>(
  drafts: readonly StepAttachmentDraft<F>[],
  deps: StepAttachmentUploadDeps<F>,
): Promise<StepAttachmentSubmitResult<F>> {
  const nextDrafts: StepAttachmentDraft<F>[] = []
  const errors: string[] = []
  const formatError = deps.messages?.formatError ?? defaultFormatError

  for (const draft of drafts) {
    if (draft.preserved && !draft.error) {
      nextDrafts.push(draft)
      continue
    }
    const readyOnHost =
      !draft.error &&
      Boolean(draft.attachment.attachmentId) &&
      (draft.uploadedHostId ?? null) === deps.hostId
    if (readyOnHost) {
      nextDrafts.push(draft)
      continue
    }
    const hasLegacyPathOnly =
      !draft.error &&
      !draft.file &&
      !draft.attachment.attachmentId &&
      Boolean(draft.attachment.path) &&
      deps.hostId === null
    if (hasLegacyPathOnly) {
      nextDrafts.push(draft)
      continue
    }
    if (!draft.file) {
      const reason = deps.messages?.missingRef
        ? deps.messages.missingRef(draft.attachment.name)
        : 'attachment was not uploaded; retry or remove it'
      const message = formatUploadFailure(draft.attachment.name, reason, deps.messages)
      errors.push(message)
      nextDrafts.push({ ...draft, error: message })
      continue
    }

    const staleId =
      draft.attachment.attachmentId && draft.uploadedHostId !== deps.hostId
        ? { id: draft.attachment.attachmentId, hostId: draft.uploadedHostId ?? null }
        : null
    try {
      const uploaded = await uploadOneStepFile(draft.file, deps)
      if (staleId && deps.remove) {
        void deps.remove(staleId.hostId, staleId.id).catch(() => {})
      }
      nextDrafts.push({
        id: draft.id,
        attachment: uploaded,
        file: draft.file,
        uploadedHostId: deps.hostId,
      })
    } catch (reason) {
      const message = formatUploadFailure(draft.attachment.name, formatError(reason), deps.messages)
      errors.push(message)
      nextDrafts.push({
        ...draft,
        attachment: {
          kind: draft.attachment.kind,
          name: draft.attachment.name,
          ...(draft.attachment.mimeType ? { mimeType: draft.attachment.mimeType } : {}),
        },
        uploadedHostId: undefined,
        error: message,
      })
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join(' · '), drafts: nextDrafts }
  }

  return {
    ok: true,
    attachments: nextDrafts.map((draft) => draft.attachment),
    drafts: nextDrafts,
  }
}

/** Best-effort removes an unsubmitted host attachment record when the user clears a draft chip. */
export async function removeUploadedStepAttachment<F extends StepAttachmentFileLike>(
  draft: StepAttachmentDraft<F>,
  remove: (hostId: string | null, id: string) => Promise<void>,
  fallbackHostId: string | null = null,
): Promise<void> {
  if (draft.preserved) return
  const id = draft.attachment.attachmentId
  if (!id) return
  const targetHostId = draft.uploadedHostId !== undefined ? draft.uploadedHostId : fallbackHostId
  await remove(targetHostId, id).catch(() => {})
}
