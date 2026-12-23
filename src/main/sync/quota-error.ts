// What a sync reports when an upload does not fit into the cloud's storage.

import type { SyncPutResult } from '@shared/config-sync'

function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatQuotaExceededError(
  target: string,
  putRes: Extract<SyncPutResult, { ok: false; reason: 'quota_exceeded' }>,
): string {
  const details: string[] = []
  const hasUsed =
    typeof putRes.usedBytes === 'number' &&
    Number.isFinite(putRes.usedBytes) &&
    putRes.usedBytes >= 0
  const hasQuota =
    typeof putRes.quotaBytes === 'number' &&
    Number.isFinite(putRes.quotaBytes) &&
    putRes.quotaBytes >= 0
  if (hasUsed && hasQuota) {
    details.push(`${formatSyncBytes(putRes.usedBytes!)} / ${formatSyncBytes(putRes.quotaBytes!)}`)
  } else if (hasQuota && putRes.quotaBytes! > 0) {
    details.push(`limit ${formatSyncBytes(putRes.quotaBytes!)}`)
  } else if (hasUsed) {
    details.push(`used ${formatSyncBytes(putRes.usedBytes!)}`)
  }
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : ''
  const customMessage =
    typeof putRes.message === 'string' && putRes.message.trim().length > 0
      ? `: ${putRes.message.trim()}`
      : ''
  return `Sync storage quota exceeded while uploading "${target}"${detailSuffix}${customMessage}`
}
