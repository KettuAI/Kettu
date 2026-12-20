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
  ok: boolean
  error?: string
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
