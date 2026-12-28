// Worktree path mapping and file relocation helpers for workflow tasks.

import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { isInside, pathKey, samePath } from '../paths'
import type { WorktreeRecord } from '../storage'
import { isMultiRepoWorktree, pathPlatformFor, repoKey, repoLabel } from './step-paths'

/** Returns the effective working directory for a worktree, matching `workDir`. */
export function worktreeWorkDir(worktree: WorktreeRecord): string {
  return worktree.cwd ?? worktree.path
}

/** Builds a stable cache key for out-of-lock worktree prechecks (including multi-repo children). */
export function worktreeKey(worktree: WorktreeRecord): string {
  if (!isMultiRepoWorktree(worktree)) return worktree.path
  return `${worktree.path}\0${worktree.repositories.map((entry) => entry.path).join('\0')}`
}

export function scopeRepoPath(containerPath: string, repoPath: string, file: string): string {
  const prefix = repoLabel(containerPath, repoPath)
  return prefix ? `${prefix}/${file}` : file
}

/** Lists repository worktree targets to merge repo-by-repo between `source` and `into`. */
export function mergeTargetsFor(
  into: WorktreeRecord,
  source: WorktreeRecord,
): { path: string; label: string }[] {
  if (!isMultiRepoWorktree(into)) return [{ path: into.path, label: '' }]
  const sourceRepos = isMultiRepoWorktree(source)
    ? new Set(source.repositories.map((entry) => repoKey(entry.repo)))
    : null
  return into.repositories
    .filter((entry) => sourceRepos === null || sourceRepos.has(repoKey(entry.repo)))
    .map((entry) => ({ path: entry.path, label: repoLabel(into.path, entry.path) }))
}

export interface WorktreePathMapping {
  from: string
  to: string | null
  fromKey: string
  platform: Platform
}

function pathApiFor(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * Pairs roots of a merged source worktree with their counterparts in the retained target worktree,
 * ordered deepest-first so nested or same-basename repositories resolve unambiguously by repo identity.
 */
export function worktreePathMappings(
  source: WorktreeRecord,
  target: WorktreeRecord,
): WorktreePathMapping[] {
  const out: WorktreePathMapping[] = []
  const seenFrom = new Set<string>()
  const push = (from: string, to: string | null) => {
    if (!from) return
    const platform = pathPlatformFor(from)
    const fromKey = pathKey(from, platform)
    if (seenFrom.has(fromKey)) return
    if (to !== null && fromKey === pathKey(to, platform)) return
    seenFrom.add(fromKey)
    out.push({ from, to, fromKey, platform })
  }

  if (isMultiRepoWorktree(source)) {
    const targetByRepo = isMultiRepoWorktree(target)
      ? new Map(target.repositories.map((entry) => [repoKey(entry.repo), entry.path]))
      : new Map<string, string>()
    for (const entry of source.repositories) {
      push(entry.path, targetByRepo.get(repoKey(entry.repo)) ?? null)
    }
  }
  if (source.cwd && target.cwd) {
    push(source.cwd, target.cwd)
  }
  push(source.path, target.path)

  out.sort((a, b) => b.fromKey.length - a.fromKey.length)
  return out
}

function mapUnderRoot(
  filePath: string,
  fromRoot: string,
  toRoot: string,
  platform: Platform,
): string | null {
  const p = pathApiFor(platform)
  const resolvedFile = p.resolve(filePath)
  const resolvedFrom = p.resolve(fromRoot)
  if (samePath(resolvedFile, resolvedFrom, platform)) return p.resolve(toRoot)
  if (!isInside(resolvedFile, resolvedFrom, platform)) return null
  const rel = p.relative(resolvedFrom, resolvedFile)
  if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return null
  return p.join(p.resolve(toRoot), rel)
}

function matchWorktreeMapping(
  filePath: string,
  mappings: readonly WorktreePathMapping[],
): { matched: true; path: string | null } | { matched: false } {
  const filePlatform = pathPlatformFor(filePath)
  for (const mapping of mappings) {
    if (filePlatform !== mapping.platform) continue
    const p = pathApiFor(mapping.platform)
    const resolvedFile = p.resolve(filePath)
    const resolvedFrom = p.resolve(mapping.from)
    if (
      !samePath(resolvedFile, resolvedFrom, mapping.platform) &&
      !isInside(resolvedFile, resolvedFrom, mapping.platform)
    ) {
      continue
    }
    if (mapping.to === null) return { matched: true, path: null }
    return {
      matched: true,
      path: mapUnderRoot(resolvedFile, resolvedFrom, mapping.to, mapping.platform),
    }
  }
  return { matched: false }
}

export function worktreeRootsOf(worktree: WorktreeRecord): WorktreePathMapping[] {
  const out: WorktreePathMapping[] = []
  const seen = new Set<string>()
  const push = (root: string) => {
    if (!root) return
    const platform = pathPlatformFor(root)
    const fromKey = pathKey(root, platform)
    if (seen.has(fromKey)) return
    seen.add(fromKey)
    out.push({ from: root, to: null, fromKey, platform })
  }
  if (isMultiRepoWorktree(worktree)) {
    for (const entry of worktree.repositories) push(entry.path)
  }
  if (worktree.cwd) push(worktree.cwd)
  push(worktree.path)
  return out
}

export async function resolveRealMappings(
  mappings: readonly WorktreePathMapping[],
): Promise<WorktreePathMapping[]> {
  const resolved: WorktreePathMapping[] = await Promise.all(
    mappings.map(async (mapping) => {
      if (mapping.platform !== process.platform) return mapping
      const realFrom = await realpath(mapping.from).catch(() => mapping.from)
      return {
        ...mapping,
        from: realFrom,
        fromKey: pathKey(realFrom, mapping.platform),
      }
    }),
  )
  resolved.sort((a, b) => b.fromKey.length - a.fromKey.length)
  return resolved
}

export async function relocateWorktreeFile(
  filePath: string,
  mappings: readonly WorktreePathMapping[],
  otherRoots: readonly WorktreePathMapping[],
  getRealMappings: () => Promise<WorktreePathMapping[]>,
): Promise<string | null> {
  const direct = matchWorktreeMapping(filePath, mappings)
  if (direct.matched) return direct.path

  // Skip filesystem realpath I/O for files that already reside lexically in another lane's worktree.
  if (otherRoots.length > 0 && matchWorktreeMapping(filePath, otherRoots).matched) {
    return null
  }

  if (pathPlatformFor(filePath) !== process.platform) return null
  const realFile = await realpath(filePath).catch(() => null)
  if (!realFile) return null

  const realMappings = await getRealMappings()
  const resolved = matchWorktreeMapping(realFile, realMappings)
  return resolved.matched ? resolved.path : null
}
