// Shared types and validators for lossless host storage scanning and safe cleanup.
// Only regenerable data (rotated logs, caches, stale update installers, derived search index)
// may be cleaned; threads.db conversation history and tool outputs are strictly read-only.

import { BOT_ARCHIVED_WORK_RETENTION_MAX_DAYS, BOT_ARCHIVED_WORK_RETENTION_MIN_DAYS } from './bots'

export const CLEANABLE_STORAGE_CATEGORIES = [
  'rotatedLogs',
  'caches',
  'staleUpdates',
  'searchIndex',
] as const

export type CleanableStorageCategoryId = (typeof CLEANABLE_STORAGE_CATEGORIES)[number]
export type StorageCategoryId = 'threads' | CleanableStorageCategoryId

const CLEANABLE_SET: ReadonlySet<string> = new Set(CLEANABLE_STORAGE_CATEGORIES)

/** Whether `value` names a lossless cleanable storage category (never protected user data). */
export function isCleanableStorageCategoryId(value: unknown): value is CleanableStorageCategoryId {
  return typeof value === 'string' && CLEANABLE_SET.has(value)
}

/**
 * Validates and deduplicates a list of requested cleanable categories.
 * Returns null if `value` is not a non-empty array or contains any unknown or protected id.
 */
export function parseCleanableCategories(value: unknown): CleanableStorageCategoryId[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const out: CleanableStorageCategoryId[] = []
  const seen = new Set<CleanableStorageCategoryId>()
  for (const item of value) {
    if (!isCleanableStorageCategoryId(item)) return null
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export interface StorageCategoryStats {
  id: StorageCategoryId
  /** Total bytes currently occupied on disk for this category. */
  bytes: number
  /** Number of regular files counted in this category. */
  fileCount: number
  /** True for protected user data (threads.db) that is never modified or deleted. */
  protected: boolean
  /** True when this category can be selected for lossless cleanup or rebuild. */
  cleanable: boolean
  /** True when cleanup rebuilds/compacts derived data instead of deleting it to zero bytes. */
  rebuilds?: boolean
  /** Number of obsolete legacy files (such as search-1.db / search-2.db) waiting to be removed. */
  obsoleteFileCount?: number
}

export interface StorageScanResult {
  /** Unix ms timestamp when the scan completed. */
  scannedAt: number
  /** Total bytes across all reported categories (protected + cleanable). */
  totalBytes: number
  /** Bytes currently held across all cleanable categories. */
  cleanableBytes: number
  /** Bytes held by protected data (threads.db). */
  protectedBytes: number
  /** Per-category breakdown in display order. */
  categories: StorageCategoryStats[]
}

export interface StorageCleanItemResult {
  id: CleanableStorageCategoryId
  beforeBytes: number
  afterBytes: number
  /** Net bytes reclaimed on disk (clamped to >= 0). */
  freedBytes: number
  /** Count of files removed during this category's cleanup. */
  removedFiles: number
  /** Count of targeted entries that could not be removed or were skipped as unsafe. */
  failedEntries?: number
  ok: boolean
  error?: string
}

/**
 * Computes the next selected category set after a cleanup pass: clears categories that finished
 * cleanly (`ok: true`) while preserving failed (`ok: false`) and uncleaned selections.
 */
export function nextSelectionAfterClean(
  previous: ReadonlySet<CleanableStorageCategoryId>,
  result: Pick<StorageCleanResult, 'items'>,
): Set<CleanableStorageCategoryId> {
  const succeeded = new Set<CleanableStorageCategoryId>()
  const failed = new Set<CleanableStorageCategoryId>()
  for (const item of result.items) {
    if (item.ok) succeeded.add(item.id)
    else failed.add(item.id)
  }
  const next = new Set<CleanableStorageCategoryId>()
  for (const id of previous) {
    if (!succeeded.has(id)) next.add(id)
  }
  for (const id of failed) {
    next.add(id)
  }
  return next
}

/**
 * Formats a concise detail string summarizing failed categories from a cleanup run, or returns
 * null when every cleaned category succeeded.
 */
export function formatCleanPartialFailureDetail(
  items: readonly StorageCleanItemResult[],
  labelForCategory?: (id: CleanableStorageCategoryId) => string,
): string | null {
  const failed = items.filter((item) => !item.ok)
  if (failed.length === 0) return null
  return failed
    .map((item) => {
      const label = labelForCategory ? labelForCategory(item.id) : item.id
      if (item.error) {
        return item.error.startsWith(`${label}:`) ? item.error : `${label}: ${item.error}`
      }
      if (item.failedEntries && item.failedEntries > 0) {
        const unit = item.failedEntries === 1 ? 'entry' : 'entries'
        return `${label}: ${item.failedEntries} ${unit} could not be removed`
      }
      return label
    })
    .join('; ')
}

/** True when a cleanup pass freed zero bytes only because every category finished cleanly. */
export function isCleanZeroSuccess(
  result: Pick<StorageCleanResult, 'freedBytes' | 'items'>,
): boolean {
  return result.freedBytes === 0 && result.items.every((item) => item.ok)
}

export interface StorageCleanResult {
  cleanedAt: number
  /** Total net bytes reclaimed across cleaned categories. */
  freedBytes: number
  /** Total files removed across cleaned categories. */
  removedFiles: number
  items: StorageCleanItemResult[]
  /** Fresh scan snapshot taken right after cleanup finishes. */
  scan: StorageScanResult
}

export interface ArchivedBotWorkPruneOptions {
  /** Override retention window in days (1-365); omitted uses host setting or default (14 days). */
  retentionDays?: number
}

export interface ArchivedBotWorkPruneSummary {
  /** Effective retention window in days used for this run, or null when retention is disabled. */
  retentionDays: number | null
  /** Root `bot_work` session IDs pruned in this pass. */
  prunedSessionIds: string[]
  /** Total stored threads removed (pruned `bot_work` sessions plus their archived subagents). */
  prunedThreadCount: number
  /** SQLite freelist pages reclaimed from threads.db after pruning. */
  reclaimedPages: number
}

export interface ArchivedBotWorkPruneResult extends ArchivedBotWorkPruneSummary {
  prunedAt: number
  beforeThreadsBytes: number
  afterThreadsBytes: number
  /** Net bytes reclaimed on disk in threads.db (clamped to >= 0). */
  freedBytes: number
  /** Fresh scan snapshot taken right after pruning finishes. */
  scan: StorageScanResult
}

/**
 * Validates an explicit archived `bot_work` retention override in days (integer 1-365).
 * Returns null when `value` is not a valid positive integer in range.
 */
export function parseArchivedBotWorkRetentionDays(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < BOT_ARCHIVED_WORK_RETENTION_MIN_DAYS ||
    value > BOT_ARCHIVED_WORK_RETENTION_MAX_DAYS
  ) {
    return null
  }
  return value
}
