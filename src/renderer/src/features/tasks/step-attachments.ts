// Uploads browser File selections to the task's target host via `attachments.add`, keeping
// failed drafts retryable so `triggerInput` and `retriggerStep` never degrade to hollow filenames.

import {
  ensureStepAttachmentsUploaded as ensureSharedStepAttachmentsUploaded,
  removeUploadedStepAttachment,
  uploadStepAttachments,
  type StepAttachmentBatchResult,
  type StepAttachmentDraft as SharedStepAttachmentDraft,
  type StepAttachmentMessageFormatters,
  type StepAttachmentSubmitResult,
  type StepAttachmentUploadDeps,
} from '@shared/workflow-step-attachments'
import { STEP_INPUT_ATTACHMENT_DATA_CHARS } from '@shared/workflow'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { tooOldForTask } from '@renderer/lib/older-host'

export type StepAttachmentDraft = SharedStepAttachmentDraft<File>

export interface StepAttachmentOptions {
  hostId: string | null
}

function readBytesWithFallback(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer()
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result)
      else reject(new Error('Could not read file bytes'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file bytes'))
    reader.readAsArrayBuffer(file)
  })
}

function readImagePreview(file: File): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : undefined
      resolve(result && result.length <= STEP_INPUT_ATTACHMENT_DATA_CHARS ? result : undefined)
    }
    reader.onerror = () => resolve(undefined)
    reader.readAsDataURL(file)
  })
}

const messages: StepAttachmentMessageFormatters = {
  emptyFile: () => i18n.t('tasks:workbench.inputAttachEmpty'),
  tooLarge: (_name, limit) => i18n.t('tasks:workbench.inputAttachTooLarge', { limit }),
  missingRef: () => i18n.t('tasks:workbench.inputAttachMissingRef'),
  uploadFailed: (name, reason) =>
    i18n.t('tasks:workbench.inputAttachUploadFailed', { name, reason }),
  formatError: (reason) => errorMessage(tooOldForTask(reason)),
}

function makeDeps(hostId: string | null): StepAttachmentUploadDeps<File> {
  return {
    hostId,
    upload: (targetHostId, params) => hostAt(targetHostId, 'attachments.add', params),
    remove: (targetHostId, id) => hostAt(targetHostId, 'attachments.remove', { id }),
    grantFiles: (files) =>
      window.kettu?.attachments?.fromFiles
        ? window.kettu.attachments.fromFiles(files)
        : Promise.resolve(files.map(() => null)),
    readBytes: readBytesWithFallback,
    readImagePreview,
    messages,
  }
}

export function readStepAttachments(
  files: FileList | File[],
  existingCount = 0,
  options: StepAttachmentOptions = { hostId: null },
): Promise<StepAttachmentBatchResult<File>> {
  return uploadStepAttachments(Array.from(files), existingCount, makeDeps(options.hostId))
}

export function ensureStepAttachmentsUploaded(
  drafts: readonly StepAttachmentDraft[],
  options: StepAttachmentOptions = { hostId: null },
): Promise<StepAttachmentSubmitResult<File>> {
  return ensureSharedStepAttachmentsUploaded(drafts, makeDeps(options.hostId))
}

export function removeStepAttachment(
  draft: StepAttachmentDraft,
  options: StepAttachmentOptions = { hostId: null },
): Promise<void> {
  return removeUploadedStepAttachment(
    draft,
    (targetHostId, id) => hostAt(targetHostId, 'attachments.remove', { id }),
    options.hostId,
  )
}
