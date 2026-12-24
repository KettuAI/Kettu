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
