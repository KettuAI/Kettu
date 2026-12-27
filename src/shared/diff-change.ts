// Shared locator and line-splicing primitives for a single contiguous change block in a two-sided
// file diff. Used by single-change revert and partial-file commit so the client and host name and
// verify the exact same change blocks.

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { SplitDiffInput } from './split-diff'

/**
 * Identifies one contiguous change block in a two-sided diff by its 0-based line spans and a
 * SHA-256 content signature of both sides' lines.
 */
export interface DiffChangeRef {
  /** 0-based start line index in the old file (0..oldLineCount). */
  oldStart: number
  /** Number of lines in the old file (0 for a pure addition). */
  oldCount: number
  /** 0-based start line index in the new file (0..newLineCount). */
  newStart: number
  /** Number of lines in the new file (0 for a pure deletion). */
  newCount: number
  /** 64-char lowercase hex SHA-256 over the change's decoded old and new lines. */
  contentHash: string
}

/** Raw-byte SHA-256 versions of both sides of a working-tree diff as seen by the user. */
export interface DiffSideVersions {
  /** SHA-256 hex digest of the old side's raw bytes (null when absent). */
  oldVersion: string | null
  /** SHA-256 hex digest of the new side's raw bytes (null when absent). */
  newVersion: string | null
}

/**
 * Selects a non-empty subset of changes in a single working-tree file for partial commit, amend,
 * or commit message generation, pinned to the exact raw-byte versions the user reviewed.
 */
export interface PartialFileCommit {
  /** Repository-relative path of the file in the working tree. */
  path: string
  /** Previous repository-relative path when the file was renamed, else null. */
  oldPath: string | null
  /** Raw-byte SHA-256 of the old side (`HEAD`), or null for a new/untracked file. */
  oldVersion: string | null
  /** Raw-byte SHA-256 of the working-tree file, or null for a deleted file. */
  newVersion: string | null
  /** Ordered, non-overlapping ticked change blocks to include in the commit. */
  changes: DiffChangeRef[]
}

/** Parameters for `git.commitMessage` with optional per-file partial change selections. */
export interface GitCommitMessageParams {
  projectPath: string
  paths: string[]
  partialFiles?: PartialFileCommit[]
}

/** Parameters for `git.commitChanges` with optional per-file partial change selections. */
export interface GitCommitChangesParams {
  projectPath: string
  message: string
  paths: string[]
  partialFiles?: PartialFileCommit[]
}

/** Parameters for `git.amendCommit` with optional per-file partial change selections. */
export interface GitAmendCommitParams extends GitCommitChangesParams {
  expectedHead: string
}

/** Opaque identifier and post-revert file version returned after reverting one change. */
export interface DiffRevertOutcome {
  /** SHA-256 hex digest of the working-tree file after reverting the change. */
  afterVersion: string
  /** Short-lived host token for undoing this exact revert. */
  undoToken: string
}

/** Version restored on disk after undoing a single-change revert. */
export interface DiffUndoRevertOutcome {
  /** SHA-256 hex digest of the working-tree file restored by the undo. */
  restoredVersion: string
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/
export const UNDO_TOKEN_RE = /^[0-9a-f]{32}$/
/** Maximum partial files accepted in a single commit or commit-message request. */
export const PARTIAL_COMMIT_MAX_FILES = 500
/** Maximum change locators accepted per partial file in a single request. */
export const PARTIAL_COMMIT_MAX_CHANGES_PER_FILE = 10_000
/** Maximum total change locators accepted across all partial files in a single request. */
export const PARTIAL_COMMIT_MAX_TOTAL_CHANGES = 50_000

const UTF8_ENCODER = new TextEncoder()
const HASH_DOMAIN = 'kettu:diff-change:v1\0'

/**
 * Splits decoded text right after every LF (`\n`), keeping `\r\n` or `\n` attached to each line
 * and returning `[]` for the empty string. Matches `@pierre/diffs` `parseDiffFromFile` splitting.
 */
export function splitLinesKeepEol(text: string): string[] {
  if (text.length === 0) return []
  const lines: string[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      lines.push(text.slice(start))
      break
    }
    lines.push(text.slice(start, nl + 1))
    start = nl + 1
  }
  return lines
}

/**
 * Computes a collision-free SHA-256 hex digest over the old and new line slices of one change.
 * Independent of line numbers so unchanged hunks keep a stable key across edits elsewhere.
 */
export function hashDiffChange(oldLines: readonly string[], newLines: readonly string[]): string {
  const parts: string[] = [HASH_DOMAIN, `o:${oldLines.length}\0`]
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i]!
    parts.push(`${line.length}:`, line, '\0')
  }
  parts.push(`n:${newLines.length}\0`)
  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i]!
    parts.push(`${line.length}:`, line, '\0')
  }
  return bytesToHex(sha256(UTF8_ENCODER.encode(parts.join(''))))
}

/**
 * Extracts ordered `DiffChangeRef` entries from a non-partial diff (`FileDiffMetadata` or
 * `SplitDiffInput`). Returns `[]` for partial patches where full-file line slices are absent.
 */
export function extractDiffChangeRefs(input: SplitDiffInput): DiffChangeRef[] {
  if (input.isPartial) return []
  const refs: DiffChangeRef[] = []
  for (const hunk of input.hunks) {
    for (const block of hunk.hunkContent) {
      if (block.type !== 'change') continue
      if (block.deletions === 0 && block.additions === 0) continue
      const oldStart = Math.max(0, block.deletionLineIndex)
      const oldCount = block.deletions
      const newStart = Math.max(0, block.additionLineIndex)
      const newCount = block.additions
      const oldSlice = input.oldLines.slice(oldStart, oldStart + oldCount)
      const newSlice = input.newLines.slice(newStart, newStart + newCount)
      refs.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        contentHash: hashDiffChange(oldSlice, newSlice),
      })
    }
  }
  return refs
}

/** Structural runtime check for a single `DiffChangeRef`. */
export function isValidDiffChangeRef(value: unknown): value is DiffChangeRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  const { oldStart, oldCount, newStart, newCount, contentHash } = rec
  if (
    typeof oldStart !== 'number' ||
    typeof oldCount !== 'number' ||
    typeof newStart !== 'number' ||
    typeof newCount !== 'number' ||
    typeof contentHash !== 'string'
  ) {
    return false
  }
  if (
    !Number.isSafeInteger(oldStart) ||
    !Number.isSafeInteger(oldCount) ||
    !Number.isSafeInteger(newStart) ||
    !Number.isSafeInteger(newCount)
  ) {
    return false
  }
  if (oldStart < 0 || oldCount < 0 || newStart < 0 || newCount < 0) return false
  if (oldCount === 0 && newCount === 0) return false
  return SHA256_HEX_RE.test(contentHash)
}

/**
 * Verifies that every change in `changes` lies within `oldLines` and `newLines`, is in non-
 * overlapping ascending order on both sides, has distinct old/new slices, and matches its
 * `contentHash`.
 */
export function validateChangesAgainstLines(
  oldLines: readonly string[],
  newLines: readonly string[],
  changes: readonly DiffChangeRef[],
): boolean {
  let prevOldEnd = 0
  let prevNewEnd = 0
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i]!
    if (!isValidDiffChangeRef(ch)) return false
    const oldEnd = ch.oldStart + ch.oldCount
    const newEnd = ch.newStart + ch.newCount
    if (oldEnd > oldLines.length || newEnd > newLines.length) return false
    if (i > 0 && (ch.oldStart < prevOldEnd || ch.newStart < prevNewEnd)) return false
    // Guard against degenerate adjacent zero-length changes at the exact same spot.
    if (i > 0 && ch.oldStart === prevOldEnd && ch.newStart === prevNewEnd) return false

    const oldSlice = oldLines.slice(ch.oldStart, oldEnd)
    const newSlice = newLines.slice(ch.newStart, newEnd)
    if (
      oldSlice.length === newSlice.length &&
      oldSlice.every((line, idx) => line === newSlice[idx])
    ) {
      return false
    }
    if (hashDiffChange(oldSlice, newSlice) !== ch.contentHash) return false
    prevOldEnd = oldEnd
    prevNewEnd = newEnd
  }
  return true
}

/**
 * Produces the line array obtained by reverting one change from `newLines` back to `oldLines`.
 * Generic over line element type so the same splice works on decoded `string[]` and raw `Uint8Array[]`.
 */
export function revertChangeInLines<T>(
  oldLines: readonly T[],
  newLines: readonly T[],
  change: Pick<DiffChangeRef, 'oldStart' | 'oldCount' | 'newStart' | 'newCount'>,
): T[] {
  return [
    ...newLines.slice(0, change.newStart),
    ...oldLines.slice(change.oldStart, change.oldStart + change.oldCount),
    ...newLines.slice(change.newStart + change.newCount),
  ]
}

/**
 * Produces the line array obtained by starting from `oldLines` and applying only the selected
 * `changes` (sorted ascending, non-overlapping) from `newLines`. Shared by partial-file commits.
 */
export function applyChangesInLines<T>(
  oldLines: readonly T[],
  newLines: readonly T[],
  changes: readonly Pick<DiffChangeRef, 'oldStart' | 'oldCount' | 'newStart' | 'newCount'>[],
): T[] {
  const out: T[] = []
  let oldCursor = 0
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i]!
    for (let j = oldCursor; j < ch.oldStart; j++) out.push(oldLines[j]!)
    for (let j = ch.newStart; j < ch.newStart + ch.newCount; j++) out.push(newLines[j]!)
    oldCursor = ch.oldStart + ch.oldCount
  }
  for (let j = oldCursor; j < oldLines.length; j++) out.push(oldLines[j]!)
  return out
}

/**
 * Assigns each change a stable occurrence key (`${contentHash}:${occurrence}`) so identical
 * changes in the same file remain distinguishable and keep their selection state across edits.
 */
export function diffChangeIdentityKeys(
  changes: readonly Pick<DiffChangeRef, 'contentHash'>[],
): string[] {
  const counts = new Map<string, number>()
  return changes.map((ch) => {
    const seen = counts.get(ch.contentHash) ?? 0
    counts.set(ch.contentHash, seen + 1)
    return `${ch.contentHash}:${seen}`
  })
}

function parseDiffChangeIdentityKey(
  key: string,
): { contentHash: string; occurrence: number } | null {
  const sep = key.lastIndexOf(':')
  if (sep <= 0 || sep >= key.length - 1) return null
  const contentHash = key.slice(0, sep)
  const occurrence = Number(key.slice(sep + 1))
  if (!Number.isSafeInteger(occurrence) || occurrence < 0) return null
  return { contentHash, occurrence }
}

/**
 * Shifts previously excluded occurrence keys after one specific change (`removedKey`) is removed
 * by a single-change revert, so later identical edits keep their excluded state.
 */
export function shiftExcludedKeysAfterRemoval(
  excludedKeys: readonly string[],
  removedKey: string,
): string[] {
  const removed = parseDiffChangeIdentityKey(removedKey)
  if (!removed || excludedKeys.length === 0) return [...excludedKeys]
  const out: string[] = []
  for (let i = 0; i < excludedKeys.length; i++) {
    const key = excludedKeys[i]!
    const parsed = parseDiffChangeIdentityKey(key)
    if (!parsed || parsed.contentHash !== removed.contentHash) {
      out.push(key)
      continue
    }
    if (parsed.occurrence === removed.occurrence) continue
    if (parsed.occurrence > removed.occurrence) {
      out.push(`${parsed.contentHash}:${parsed.occurrence - 1}`)
    } else {
      out.push(key)
    }
  }
  return out
}

/**
 * Shifts current excluded occurrence keys back up when a reverted change (`restoredKey`) is
 * re-inserted by Undo, keeping later identical edits aligned with their pre-revert occurrence.
 */
export function shiftExcludedKeysAfterRestore(
  excludedKeys: readonly string[],
  restoredKey: string,
): string[] {
  const restored = parseDiffChangeIdentityKey(restoredKey)
  if (!restored || excludedKeys.length === 0) return [...excludedKeys]
  const out: string[] = []
  for (let i = 0; i < excludedKeys.length; i++) {
    const key = excludedKeys[i]!
    const parsed = parseDiffChangeIdentityKey(key)
    if (!parsed || parsed.contentHash !== restored.contentHash) {
      out.push(key)
      continue
    }
    if (parsed.occurrence >= restored.occurrence) {
      out.push(`${parsed.contentHash}:${parsed.occurrence + 1}`)
    } else {
      out.push(key)
    }
  }
  return out
}

export type ReconciledChangeSelection =
  { kind: 'all' } | { kind: 'none' } | { kind: 'partial'; excludedKeys: string[] }

export interface ReconcileExcludedChangesOptions {
  /**
   * Occurrence key of one specific change removed by a single-change revert so later identical
   * edits shift down before matching `nextKeys`.
   */
  removedKey?: string | null
}

/**
 * Reconciles previously unticked change keys against a freshly parsed diff of the same file.
 * Changes whose content-hash occurrence key is still present stay unticked; new or modified
 * changes start ticked. When `options.removedKey` names a reverted change, later identical
 * occurrences shift down first. When no unticked changes remain, returns `'all'`; when every
 * remaining change is unticked (and at least one change exists), returns `'none'`.
 */
export function reconcileExcludedChanges(
  nextKeys: readonly string[],
  prevExcludedKeys: readonly string[],
  options?: ReconcileExcludedChangesOptions,
): ReconciledChangeSelection {
  if (nextKeys.length === 0 || prevExcludedKeys.length === 0) return { kind: 'all' }
  const effectivePrev = options?.removedKey
    ? shiftExcludedKeysAfterRemoval(prevExcludedKeys, options.removedKey)
    : prevExcludedKeys
  if (effectivePrev.length === 0) return { kind: 'all' }
  const prev = new Set(effectivePrev)
  const kept = nextKeys.filter((key) => prev.has(key))
  if (kept.length === 0) return { kind: 'all' }
  if (kept.length >= nextKeys.length) return { kind: 'none' }
  return { kind: 'partial', excludedKeys: kept }
}

/**
 * Merges a restored change's pre-revert exclusion state into the file's current excluded keys
 * after undoing a single-change revert, preserving intervening toggles on all other changes.
 */
export function mergeRestoredChangeSelection(
  restoredKeys: readonly string[],
  currentExcludedKeys: readonly string[],
  restoredKey: string,
  restoredExcluded: boolean,
  currentWhollyExcluded = false,
): ReconciledChangeSelection {
  if (restoredKeys.length === 0) return { kind: 'all' }
  if (restoredKeys.length === 1) {
    return restoredExcluded && restoredKeys[0] === restoredKey ? { kind: 'none' } : { kind: 'all' }
  }
  let excluded: Set<string>
  if (currentWhollyExcluded) {
    excluded = new Set(restoredKeys)
    if (!restoredExcluded) excluded.delete(restoredKey)
  } else {
    excluded = new Set(shiftExcludedKeysAfterRestore(currentExcludedKeys, restoredKey))
    if (restoredExcluded) excluded.add(restoredKey)
    else excluded.delete(restoredKey)
  }
  const kept = restoredKeys.filter((key) => excluded.has(key))
  if (kept.length === 0) return { kind: 'all' }
  if (kept.length >= restoredKeys.length) return { kind: 'none' }
  return { kind: 'partial', excludedKeys: kept }
}

/**
 * Returns the ordered subset of `changes` whose occurrence key is not in `excludedKeys`.
 */
export function selectIncludedChanges(
  changes: readonly DiffChangeRef[],
  keys: readonly string[],
  excludedKeys: readonly string[],
): DiffChangeRef[] {
  if (excludedKeys.length === 0) return [...changes]
  const excluded = new Set(excludedKeys)
  const out: DiffChangeRef[] = []
  for (let i = 0; i < changes.length; i++) {
    if (!excluded.has(keys[i]!)) out.push(changes[i]!)
  }
  return out
}
