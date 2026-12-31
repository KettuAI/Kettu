import { ATTACHMENT_LIMIT } from '@shared/attachments'
import type { BotRequest } from '@shared/bots'

export function storedAttachments(
  o: Record<string, unknown>,
): Pick<BotRequest, 'attachmentIds' | 'attachmentsUnavailable'> {
  const ids = o.attachmentIds
  if (o.attachmentsUnavailable === true) return { attachmentsUnavailable: true }
  if (ids === undefined || (Array.isArray(ids) && !ids.length)) return {}
  if (
    !Array.isArray(ids) ||
    ids.length > ATTACHMENT_LIMIT ||
    !ids.every((id) => typeof id === 'string' && id.trim() !== '')
  ) {
    return { attachmentsUnavailable: true }
  }
  return { attachmentIds: ids }
}

/** IDs belong to the old Home Host. Retrying here must not send just the prompt. */
export function withoutLocalAttachments(request: BotRequest | null): BotRequest | null {
  if (request?.attachmentIds?.length) {
    delete request.attachmentIds
    request.attachmentsUnavailable = true
  }
  return request
}
