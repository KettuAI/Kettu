// The git of a branch's worktree, which may hold several repositories: what is not committed there,
// whether a merge is unfinished, and merging another branch into it.

import type { WorktreeRecord } from '../storage'
import type { MergeResult, TaskGit } from './git'
import { isMultiRepoWorktree, repoLabel } from './step-paths'
import { mergeTargetsFor, scopeRepoPath } from './worktree-paths'

const MAX_UNCOMMITTED_LISTED = 50

/** Checks uncommitted changes across all real git repos in a worktree; surfaces git status errors instead of swallowing them. */
export async function worktreeUncommitted(
  git: TaskGit,
  worktree: WorktreeRecord,
  signal?: AbortSignal,
): Promise<{ left: string[]; error: string | null }> {
  const opts = signal ? { signal } : undefined
  if (!isMultiRepoWorktree(worktree)) {
    try {
      return { left: await git.uncommitted(worktree.path, opts), error: null }
    } catch (error) {
      return { left: [], error: (error as Error).message || 'git status failed' }
    }
  }
  const left: string[] = []
  for (const entry of worktree.repositories) {
    if (signal?.aborted) {
      return { left: [], error: 'The command was aborted' }
    }
    let files: string[]
    try {
      files = await git.uncommitted(entry.path, opts)
    } catch (error) {
      const prefix = repoLabel(worktree.path, entry.path)
      const detail = (error as Error).message || 'git status failed'
      return { left: [], error: prefix ? `${prefix}: ${detail}` : detail }
    }
    for (const file of files) {
      left.push(scopeRepoPath(worktree.path, entry.path, file))
      if (left.length >= MAX_UNCOMMITTED_LISTED) return { left, error: null }
    }
  }
  return { left, error: null }
}

/** Checks whether any real git repo in a worktree has an unfinished merge and lists remaining conflicts. */
export async function worktreeMergeState(
  git: TaskGit,
  worktree: WorktreeRecord,
  signal?: AbortSignal,
): Promise<{ merging: boolean; conflicts: string[] }> {
  const opts = signal ? { signal } : undefined
  if (!isMultiRepoWorktree(worktree)) {
    const merging = await git.merging(worktree.path, opts)
    if (signal?.aborted) return { merging, conflicts: [] }
    const conflicts = merging ? await git.conflicts(worktree.path, opts) : []
    return { merging, conflicts }
  }
  let merging = false
  const conflicts: string[] = []
  for (const entry of worktree.repositories) {
    if (signal?.aborted) return { merging, conflicts }
    if (!(await git.merging(entry.path, opts))) continue
    merging = true
    if (signal?.aborted) return { merging, conflicts }
    const found = await git.conflicts(entry.path, opts)
    for (const file of found) {
      conflicts.push(scopeRepoPath(worktree.path, entry.path, file))
    }
  }
  return { merging, conflicts }
}

/** Merges the source lane's branch repo by repo into the target worktree. */
export async function mergeWorktreeBranch(
  git: TaskGit,
  into: WorktreeRecord,
  source: WorktreeRecord,
  message: string,
  signal?: AbortSignal,
): Promise<MergeResult> {
  const opts = signal ? { signal } : undefined
  const targets = mergeTargetsFor(into, source)
  const branch = source.branch
  for (let i = 0; i < targets.length; i++) {
    if (signal?.aborted) {
      return { merged: false, conflicts: [], error: 'The command was aborted' }
    }
    const target = targets[i]!
    if (await git.contains(target.path, branch, opts)) continue
    if (signal?.aborted) {
      return { merged: false, conflicts: [], error: 'The command was aborted' }
    }
    const result = await git.merge(target.path, branch, message, opts)
    if (!result.merged) {
      const prefix = target.label
      return {
        merged: false,
        conflicts: prefix ? result.conflicts.map((file) => `${prefix}/${file}`) : result.conflicts,
        error: result.error !== null && prefix ? `${prefix}: ${result.error}` : result.error,
      }
    }
  }
  return { merged: true, conflicts: [], error: null }
}

/** Gives up every unfinished merge in a worktree, which leaves its files as they were before. */
export async function abortWorktreeMerge(git: TaskGit, worktree: WorktreeRecord): Promise<void> {
  const repositories = isMultiRepoWorktree(worktree) ? worktree.repositories : [worktree]
  for (const { path } of repositories) if (await git.merging(path)) await git.abortMerge(path)
}
