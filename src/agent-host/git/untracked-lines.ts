// Safe, bounded line counting for untracked working-tree text files so status totals and per-file
// change lists agree on newly created files without stalling large repositories.

import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { GIT_CHANGES_LIMIT } from '@shared/git'
import type { Platform } from '@shared/platform'
import { pathKey } from '../paths'

/** Do not count untracked file lines once more than this many untracked files exist. */
export const UNTRACKED_LINE_COUNT_LIMIT = GIT_CHANGES_LIMIT

/** Skip individual untracked files larger than 1 MiB (matches DIFF_SIDE_LIMIT). */
export const UNTRACKED_LINE_COUNT_MAX_BYTES = 1024 * 1024

/** Leading bytes inspected for NUL, matching git's binary sniff window. */
const BINARY_SNIFF_BYTES = 8_000

/** Bounded read concurrency so counting untracked files cannot saturate libuv's threadpool. */
const LINE_COUNT_CONCURRENCY = 16

const PLATFORM = process.platform as Platform

export interface UntrackedLineCacheEntry {
  size: number
  mtimeMs: number
  lines: number | null
}

export interface CountUntrackedLinesOptions {
  /** Optional per-repository cache keyed by repo-relative path, updated and pruned in place. */
  cache?: Map<string, UntrackedLineCacheEntry>
  /** Override max untracked file count before skipping all counting (used in tests). */
  limit?: number
  /** Override max single-file byte size before skipping that file (used in tests). */
  maxBytes?: number
}

function within(root: string, candidate: string): boolean {
  const rootKey = pathKey(root, PLATFORM)
  const key = pathKey(candidate, PLATFORM)
  return key === rootKey || key.startsWith(rootKey.endsWith(sep) ? rootKey : rootKey + sep)
}

function insideRepoRoot(repoRoot: string, relPath: string): string | null {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0') || relPath.endsWith('/')) {
    return null
  }
  const full = resolve(repoRoot, relPath)
  const rel = relative(repoRoot, full)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    return null
  }
  return full
}

/**
 * Counts text lines in `bytes`, matching `git diff --numstat` for new files:
 * - Empty buffer -> 0
 * - NUL byte in leading 8,000 bytes -> null (binary)
 * - Otherwise number of `\n` bytes, plus 1 when the last byte is not `\n`.
 */
export function countTextBufferLines(bytes: Uint8Array): number | null {
  if (bytes.length === 0) return 0
  const sniffLen = Math.min(bytes.length, BINARY_SNIFF_BYTES)
  for (let i = 0; i < sniffLen; i++) {
    if (bytes[i] === 0) return null
  }
  let lines = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) lines += 1
  }
  if (bytes[bytes.length - 1] !== 0x0a) lines += 1
  return lines
}

async function readFileLineCount(
  filePath: string,
  expectedSize: number,
  maxBytes: number,
): Promise<number | null> {
  if (expectedSize === 0) return 0
  if (expectedSize > maxBytes) return null
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    // Re-check file type and size on the opened fd so a concurrent swap or growth cannot escape bounds.
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxBytes) return null
    if (stat.size === 0) return 0
    const cap = maxBytes + 1
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, cap))
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) return null
    }
    return countTextBufferLines(buf.subarray(0, total))
  } finally {
    await handle.close()
  }
}

/**
 * Counts added lines for each untracked repo-relative path inside `repoRoot`.
 * Never throws; returns an empty map when `paths.length` exceeds `limit`, and `null` for any
 * binary, >1 MiB, non-regular, unreadable, or symlink-escaping path.
 */
export async function countUntrackedFileLines(
  repoRoot: string,
  paths: readonly string[],
  options?: CountUntrackedLinesOptions,
): Promise<Map<string, number | null>> {
  const limit = options?.limit ?? UNTRACKED_LINE_COUNT_LIMIT
  const maxBytes = options?.maxBytes ?? UNTRACKED_LINE_COUNT_MAX_BYTES
  const cache = options?.cache
  const results = new Map<string, number | null>()

  if (paths.length === 0 || paths.length > limit) {
    cache?.clear()
    return results
  }

  let realRoot: string
  try {
    realRoot = await realpath(repoRoot)
  } catch {
    cache?.clear()
    return results
  }

  const dirChecks = new Map<string, Promise<string | null>>()
  const resolveSafeDir = (dir: string): Promise<string | null> => {
    let pending = dirChecks.get(dir)
    if (!pending) {
      pending = realpath(dir).then(
        (resolved) => (within(realRoot, resolved) ? resolved : null),
        () => null,
      )
      dirChecks.set(dir, pending)
    }
    return pending
  }

  const seen = cache ? new Set<string>(paths) : null
  let nextIndex = 0
  const workers = Math.min(LINE_COUNT_CONCURRENCY, paths.length)

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIndex < paths.length) {
        const relPath = paths[nextIndex++]!
        const full = insideRepoRoot(repoRoot, relPath)
        if (full === null) {
          results.set(relPath, null)
          continue
        }
        const safeDir = await resolveSafeDir(dirname(full))
        if (safeDir === null) {
          results.set(relPath, null)
          continue
        }
        const target = join(safeDir, basename(full))
        let info
        try {
          info = await lstat(target)
        } catch {
          results.set(relPath, null)
          continue
        }
        if (!info.isFile()) {
          results.set(relPath, null)
          continue
        }
        if (info.size > maxBytes) {
          cache?.set(relPath, { size: info.size, mtimeMs: info.mtimeMs, lines: null })
          results.set(relPath, null)
          continue
        }
        const cached = cache?.get(relPath)
        if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
          results.set(relPath, cached.lines)
          continue
        }
        let lines: number | null
        try {
          lines = await readFileLineCount(target, info.size, maxBytes)
        } catch {
          lines = null
        }
        cache?.set(relPath, { size: info.size, mtimeMs: info.mtimeMs, lines })
        results.set(relPath, lines)
      }
    }),
  )

  if (cache && seen) {
    for (const key of cache.keys()) {
      if (!seen.has(key)) cache.delete(key)
    }
  }

  return results
}
