// Mutual on-disk pointer verification for linked Git worktrees: confirms that `<worktree>/.git`
// and `<commonDir>/worktrees/<id>/gitdir` are regular non-symlink files pointing directly at each
// other under the repository's worktrees metadata directory.

import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { samePath } from '../paths'

import type { ListedWorktree } from './stale-entries'

export interface MutualWorktreeLinkDeps {
  platform: Platform
  canonical: (value: string) => Promise<string>
  parseDotGitPointer: (content: string) => string | null
  resolveGitPath: (baseDir: string, rawPath: string, platform: Platform) => string
  listWorktrees: (repoPath: string) => Promise<ListedWorktree[]>
}

/** Verifies worktree list membership and (when backed by real fs) mutual on-disk pointers. */
export async function matchRegisteredLinkedWorktree(
  listed: ListedWorktree[],
  toplevel: string,
  gitDir: string,
  commonDir: string,
  verifyOnDisk: boolean,
  deps: MutualWorktreeLinkDeps,
): Promise<
  | { kind: 'ok'; mainEntry: ListedWorktree; matched: ListedWorktree }
  | { kind: 'not_linked_worktree' }
  | { kind: 'invalid'; reason: string }
> {
  if (listed.length === 0) {
    return {
      kind: 'invalid',
      reason: 'Git did not report any registered worktrees for this repository.',
    }
  }
  const mainEntry = listed[0]!
  const matched = listed.slice(1).find((entry) => samePath(entry.path, toplevel, deps.platform))
  if (!matched) {
    if (samePath(mainEntry.path, toplevel, deps.platform)) return { kind: 'not_linked_worktree' }
    return {
      kind: 'invalid',
      reason: 'This folder is not registered as an active linked worktree in its main repository.',
    }
  }
  if (matched.prunable) {
    return { kind: 'invalid', reason: 'This linked worktree is marked prunable in Git metadata.' }
  }
  if (verifyOnDisk) {
    const mutual = await verifyMutualWorktreeLinks(toplevel, gitDir, commonDir, deps)
    if (!mutual.ok) return { kind: 'invalid', reason: mutual.reason }
    if (!mainEntry.bare) {
      const mainListed = await deps.listWorktrees(mainEntry.path).catch(() => null)
      const mainMatched = mainListed
        ?.slice(1)
        .find((entry) => samePath(entry.path, toplevel, deps.platform))
      if (!mainMatched || mainMatched.prunable) {
        return {
          kind: 'invalid',
          reason:
            'This folder is not registered as an active linked worktree in its main repository.',
        }
      }
    }
  }
  return { kind: 'ok', mainEntry, matched }
}

/**
 * Verifies that `worktreePath`, `worktreePath/.git`, `gitDir`, and `gitDir/gitdir` are real
 * non-symlink filesystem entries whose pointers reference each other directly.
 */
export async function verifyMutualWorktreeLinks(
  worktreePath: string,
  gitDir: string,
  commonDir: string,
  deps: MutualWorktreeLinkDeps,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { platform, canonical, parseDotGitPointer, resolveGitPath } = deps
  const p = platform === 'win32' ? path.win32 : path.posix

  let wtInfo
  try {
    wtInfo = await lstat(worktreePath)
  } catch {
    return { ok: false, reason: 'The linked worktree directory does not exist.' }
  }
  if (!wtInfo.isDirectory() || wtInfo.isSymbolicLink()) {
    return { ok: false, reason: 'The linked worktree path must be a real directory.' }
  }

  const dotGit = p.join(worktreePath, '.git')
  let dotGitInfo
  try {
    dotGitInfo = await lstat(dotGit)
  } catch {
    return { ok: false, reason: 'The linked worktree is missing its .git pointer file.' }
  }
  if (!dotGitInfo.isFile() || dotGitInfo.isSymbolicLink()) {
    return { ok: false, reason: 'The linked worktree .git entry must be a regular file.' }
  }

  const forwardRaw = await readFile(dotGit, 'utf8').catch(() => '')
  const forwardPointer = parseDotGitPointer(forwardRaw)
  if (forwardPointer === null) {
    return { ok: false, reason: 'The linked worktree .git file has no valid gitdir pointer.' }
  }
  const forwardResolved = resolveGitPath(worktreePath, forwardPointer, platform)
  let forwardDirInfo
  try {
    forwardDirInfo = await lstat(forwardResolved)
  } catch {
    return { ok: false, reason: 'The linked worktree gitdir target does not exist.' }
  }
  if (!forwardDirInfo.isDirectory() || forwardDirInfo.isSymbolicLink()) {
    return { ok: false, reason: 'The linked worktree gitdir target must be a real directory.' }
  }
  const forwardCanonical = await canonical(forwardResolved).catch(() => null)
  if (forwardCanonical === null || !samePath(forwardCanonical, gitDir, platform)) {
    return { ok: false, reason: 'The linked worktree .git pointer does not match its gitdir.' }
  }
  if (!samePath(p.dirname(gitDir), p.join(commonDir, 'worktrees'), platform)) {
    return {
      ok: false,
      reason: 'The linked worktree gitdir is not registered under the repository worktrees folder.',
    }
  }

  const backFile = p.join(gitDir, 'gitdir')
  let backFileInfo
  try {
    backFileInfo = await lstat(backFile)
  } catch {
    return { ok: false, reason: 'The repository worktree metadata is missing its gitdir file.' }
  }
  if (!backFileInfo.isFile() || backFileInfo.isSymbolicLink()) {
    return { ok: false, reason: 'The repository worktree gitdir entry must be a regular file.' }
  }
  const backRaw = (await readFile(backFile, 'utf8').catch(() => ''))
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/, 1)[0]
    ?.trim()
  if (!backRaw) {
    return { ok: false, reason: 'The repository worktree gitdir file is empty.' }
  }
  const backResolved = resolveGitPath(gitDir, backRaw, platform)
  let backTargetInfo
  try {
    backTargetInfo = await lstat(backResolved)
  } catch {
    return { ok: false, reason: 'The repository worktree gitdir target does not exist.' }
  }
  if (!backTargetInfo.isFile() || backTargetInfo.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'The repository worktree gitdir target must be a regular .git file.',
    }
  }
  const backCanonical = await canonical(backResolved).catch(() => null)
  const dotGitCanonical = await canonical(dotGit).catch(() => null)
  if (
    backCanonical === null ||
    dotGitCanonical === null ||
    !samePath(backCanonical, dotGitCanonical, platform)
  ) {
    return {
      ok: false,
      reason: 'The repository worktree metadata does not point back to this worktree.',
    }
  }

  return { ok: true }
}
