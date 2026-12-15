// Shared symlink canonicalization helpers for permission boundary evaluation.
//
// Resolves filesystem paths via `realpath` with a bounded ancestor walk for non-existent tail
// segments (such as files about to be created), while failing closed (`null`) on dangling
// symlinks, symlink loops, or unresolvable filesystem errors.

import { lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

const MAX_ANCESTOR_DEPTH = 256

function stripTrailingSeparators(target: string, isWin: boolean): string {
  const pathApi = isWin ? path.win32 : path.posix
  const root = pathApi.parse(target).root
  let trimmed = target
  while (
    trimmed.length > root.length &&
    (trimmed.endsWith('/') || (isWin && trimmed.endsWith('\\')))
  ) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed
}

/**
 * Resolves symlinks asynchronously for `target`, falling back to the nearest existing ancestor
 * when the tail does not exist yet (for example a new file created by a write tool). Returns
 * `null` on dangling symlinks, symlink loops, or other unresolvable filesystem errors so callers
 * fail closed.
 *
 * Preserves `..` segments before querying `realpath` so paths traversing through a symlinked
 * directory (for example `<cwd>/dirlink/../outside.txt`) resolve via the kernel instead of
 * collapsing lexically.
 */
export async function realpathWithMissingTail(
  target: string,
  platform: Platform = process.platform as Platform,
): Promise<string | null> {
  if (target === '' || target.includes('\0')) return null
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const nativeTarget = isWin ? target.replace(/\//g, '\\') : target
  if (isWin !== (process.platform === 'win32')) {
    return pathApi.resolve(nativeTarget)
  }
  let current = pathApi.isAbsolute(nativeTarget)
    ? stripTrailingSeparators(nativeTarget, isWin)
    : pathApi.resolve(nativeTarget)
  const tail: string[] = []
  // Guard against malformed or cyclic parent chains.
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    try {
      const resolved = await realpath(current)
      return tail.length > 0 ? pathApi.join(resolved, ...tail.reverse()) : resolved
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        const info = await lstat(current).catch(() => null)
        if (info?.isSymbolicLink()) return null
      } else if (code !== 'ENOTDIR') {
        return null
      }
      const parent = pathApi.dirname(current)
      if (parent === current) return null
      tail.push(pathApi.basename(current))
      current = parent
    }
  }
  return null
}

/**
 * Synchronous counterpart to `realpathWithMissingTail` for synchronous policy evaluators.
 * Skips host filesystem calls when evaluating a foreign OS family (for example `win32` fixtures
 * tested on POSIX), and returns `null` when a target is not absolute on the active OS or cannot
 * be resolved cleanly (dangling symlink, symlink loop, or filesystem error).
 */
export function realpathWithMissingTailSync(
  target: string,
  platform: Platform = process.platform as Platform,
): string | null {
  if (target === '' || target.includes('\0')) return null
  const isWin = platform === 'win32'
  const pathApi = isWin ? path.win32 : path.posix
  const nativeTarget = isWin ? target.replace(/\//g, '\\') : target
  if (isWin !== (process.platform === 'win32')) {
    return pathApi.normalize(nativeTarget)
  }
  if (!pathApi.isAbsolute(nativeTarget)) {
    return null
  }
  let current = stripTrailingSeparators(nativeTarget, isWin)
  const tail: string[] = []
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    try {
      const resolved = realpathSync.native(current)
      return tail.length > 0 ? pathApi.join(resolved, ...tail.reverse()) : resolved
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        try {
          if (lstatSync(current).isSymbolicLink()) return null
        } catch {
          // Path segment genuinely does not exist; walk up to the nearest existing ancestor.
        }
      } else if (code !== 'ENOTDIR') {
        return null
      }
      const parent = pathApi.dirname(current)
      if (parent === current) return null
      tail.push(pathApi.basename(current))
      current = parent
    }
  }
  return null
}
