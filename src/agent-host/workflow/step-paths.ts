// The files a step with `allowed_paths` changed, compared with that list. The computer the step runs
// on does this: the task's own for its steps, and a paired one for the sessions it runs for it.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { matchesStepAllowedPath } from '@shared/workflow'
import { isInside, pathKey, samePath } from '../paths'
import type { WorktreeRecord } from '../storage'
import type { TaskGit } from './git'
import type { PathBase } from './model'

export type StepPathsGit = Pick<TaskGit, 'isRepo' | 'snapshot' | 'changedSince'>

export type MultiRepoWorktree = WorktreeRecord & {
  repositories: NonNullable<WorktreeRecord['repositories']>
}

/** 判断 worktree 记录是否为包含子仓库列表的多仓库任务容器。 */
export function isMultiRepoWorktree(
  worktree: WorktreeRecord | null | undefined,
): worktree is MultiRepoWorktree {
  return Boolean(worktree?.repositories && worktree.repositories.length > 0)
}

/** 规范化源仓库路径键，兼容 Windows 盘符与 POSIX 路径比对。 */
export function repoKey(value: string): string {
  const platform: Platform = /^[A-Za-z]:[\\/]/.test(value)
    ? 'win32'
    : (process.platform as Platform)
  return pathKey(value, platform)
}

/** 计算多仓库容器内子仓库的可读前缀，便于区分未提交或冲突文件所属仓库。 */
export function repoLabel(containerPath: string, repoPath: string): string {
  if (repoKey(containerPath) === repoKey(repoPath)) return ''
  const rel = path.relative(containerPath, repoPath).replace(/\\/g, '/')
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel
  return path.basename(repoPath)
}

export function pathPlatformFor(value: string): Platform {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]/.test(value)) return 'win32'
  return process.platform as Platform
}

/** The repositories in the folder a step works in, or the one that folder is part of. */
async function pathRoots(
  git: StepPathsGit,
  folder: string,
  worktree: WorktreeRecord | null,
): Promise<{ cwd: string; prefix: string }[]> {
  if (!isMultiRepoWorktree(worktree)) {
    return (await git.isRepo(folder)) ? [{ cwd: folder, prefix: '' }] : []
  }
  const platform = pathPlatformFor(folder)
  const roots: { cwd: string; prefix: string }[] = []
  for (const { path: repo } of worktree.repositories) {
    if (samePath(repo, folder, platform) || isInside(folder, repo, platform)) {
      roots.push({ cwd: folder, prefix: '' })
    } else if (isInside(repo, folder, platform)) {
      roots.push({ cwd: repo, prefix: repoLabel(folder, repo) })
    }
  }
  return roots
}

/** Records the files as they are before the step works; null outside Git, where nothing can be. */
export async function recordStepFiles(
  git: StepPathsGit,
  folder: string,
  worktree: WorktreeRecord | null,
  signal?: AbortSignal,
): Promise<PathBase[] | null> {
  const roots = await pathRoots(git, folder, worktree)
  if (roots.length === 0) return null
  try {
    return await Promise.all(
      roots.map(async (root) => ({
        ...root,
        tree: await git.snapshot(root.cwd, signal ? { signal } : undefined),
      })),
    )
  } catch (error) {
    throw new Error(
      `Could not record the files to check allowed_paths against: ${(error as Error).message}`,
      { cause: error },
    )
  }
}

/** The files changed since `bases` that no entry of `allowed` covers; `skip` names some to leave out. */
export async function stepFilesOutside(
  git: StepPathsGit,
  bases: readonly PathBase[],
  allowed: readonly string[],
  skip: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const fold = (value: string, cwd: string) =>
    pathPlatformFor(cwd) === 'win32' ? value.toLowerCase() : value
  const prefixes = new Set(bases.map((base) => base.prefix))
  const files: string[] = []
  for (const base of bases) {
    const changed = await git.changedSince(base.cwd, base.tree, signal ? { signal } : undefined)
    for (const name of changed) {
      const file = base.prefix ? `${base.prefix}/${name}` : name
      // A repository inside another shows up there as one entry; its own files are checked.
      if (prefixes.has(file) || skip.has(file)) continue
      const target = fold(file, base.cwd)
      if (!allowed.some((entry) => matchesStepAllowedPath(fold(entry, base.cwd), target))) {
        files.push(file)
      }
    }
  }
  return files
}
