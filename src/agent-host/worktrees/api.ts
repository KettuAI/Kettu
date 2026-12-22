// The worktree service's interface, as sessions and the host use it.

import type {
  ProjectWorktreeSettings,
  WorktreeInspection,
  WorktreeKeptRepository,
  WorktreeRepositoryRecord,
} from '@shared/git'
import type { WorktreeRecord } from '../storage'

/** What a new worktree is made from; every path canonical, every name unchecked. */
export interface WorktreeRequest {
  projectPath: string
  /** Primary folder of the owning project when `projectPath` is a secondary folder or sub-repo. */
  projectRoot?: string
  /** The host's chosen folder for worktrees, or null for the folder beside the project. */
  root: string | null
  /** The ref to cut from, as the user or the caller named it; omitted follows the current branch (falling back to the default branch if detached). */
  base?: string
  /** A branch name the user wrote, used as it is once it passes the checks. */
  branch?: string
  /** Explicit source repository roots selected for a multi-repository worktree. */
  repositories?: string[]
  /** All Git repository roots belonging to the project (root, discovered, and added). */
  projectRepositories?: string[]
  /** Relative repository paths explicitly ignored by the project. */
  ignoreRepositories?: string[]
  /** Project default repository selection setting (`'all'` or explicit repository paths). */
  defaultRepositories?: 'all' | string[]
  template: string
  /** The first message's text, for `{slug}`. */
  text: string
  type?: string
  issue?: string
  /** Whether a pull request already uses the branch name, from what the git service knows. */
  takenByPullRequest?: (branch: string) => boolean
}

/** Parameters to add another project repository into an existing task-folder worktree. */
export interface AddRepositoryRequest {
  projectRoot: string
  sessionCwd: string
  record: WorktreeRecord
  repositoryPath: string
  base?: string
}

/**
 * What removing a worktree does to its branch: keeps it, deletes it once merged, or discards it
 * whatever it holds, for a branch Kettu made for work the user threw away.
 */
export type WorktreeBranchRemoval = 'keep' | 'delete' | 'discard'

export interface RemoveWorktreeOptions {
  branch: WorktreeBranchRemoval
  /** What was seen before: anything changed since stops the removal. */
  expected: WorktreeInspection
  /** Checks again, as the last thing before deleting, that nothing in it would be lost. */
  onlySettled?: true
  /** With `onlySettled`: finishes a removal that passed the check and left part of the folder. */
  finishLeftover?: true
  /** Asked once the removal's turn has come, after its checks and right before it deletes. */
  stillWanted?: () => boolean
}

/** Why a worktree still holds work that removing it could lose. */
export type WorktreeUnsettled = 'uncommitted' | 'unpushed' | 'unknown'

/** What in the worktree is not kept anywhere else; null when it can go. */
export function worktreeUnsettled(
  state: WorktreeInspection,
  finishLeftover = false,
): WorktreeUnsettled | null {
  if (state.uncommitted > 0) return 'uncommitted'
  if (state.unlisted && !finishLeftover) return 'unknown'
  if (!state.branchExists) return 'unknown'
  if (state.repositories?.some((entry) => entry.exists && !entry.branchExists)) return 'unknown'
  if (!state.merged || state.unsavedHead) return 'unpushed'
  return null
}

/** Outcome of removing a worktree or task folder. */
export interface RemoveWorktreeResult {
  branchDeleted: boolean
  /** Repositories left behind in a task folder (for example, due to uncommitted changes). */
  kept?: WorktreeKeptRepository[]
}

/** A new worktree's branch to name again, from a slug a model wrote. */
export interface BranchRename {
  projectPath: string
  record: WorktreeRecord
  template: string
  /** Untrusted: only its ASCII letters and digits are kept. */
  slug: string
  type?: string
  issue?: string
  takenByPullRequest?: (branch: string) => boolean
}

export interface SetupRun {
  exitCode: number | null // null when it was stopped or ran out of time
  timedOut: boolean
  /** The last lines of what it wrote, stdout and stderr together. */
  tail: string
}

export interface SetupOptions {
  cwd: string
  projectPath: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Branch name checked out across the worktree or task folder. */
  branch?: string
  /** Worktree repository paths inside the container, injected via KETTU_WORKTREE_REPOSITORIES. */
  repositories?: string[]
  signal?: AbortSignal
  onOutput?: (chunk: string) => void
}

export interface CopyResult {
  copied: string[]
  skipped: { path: string; reason: string }[]
}

/** 经真实 Git 元数据校验目标目录是否为有效 linked worktree 的结果。 */
export type LinkedWorktreeResolution =
  | { kind: 'not_linked_worktree' }
  | { kind: 'invalid'; reason: string }
  | {
      kind: 'linked_worktree'
      /** 主工作树根目录（bare 仓时为 bare 仓根目录），已规范化。 */
      mainRepoPath: string
      /** 该 linked worktree 的根目录，已规范化。 */
      worktreePath: string
      /** 请求校验的目标目录规范化路径（等于 worktreePath 或其内部子目录）。 */
      requestedPath: string
      /** 当前检出的本地分支名；处于 detached HEAD 时为 null。 */
      branch: string | null
      /** 当前 worktree 的 HEAD 提交 SHA；未出生分支时为 null。 */
      headOid: string | null
      /** 推断的基线分支名（如默认分支或 HEAD）。 */
      base: string
      /** 推断的基线提交 SHA（优先 merge-base，其次默认基线或 headOid）。 */
      baseOid: string | null
      /** 主仓是否为 bare 仓库。 */
      bareMain: boolean
    }

/** Optional project context for recreating a multi-repo task-folder worktree. */
export interface RecreateWorktreeOptions {
  /** Primary folder of the owning project when `projectPath` is a secondary folder or sub-repo. */
  projectRoot?: string
  /** All Git repository roots belonging to the project so non-repo entries exclude unselected repos. */
  projectRepositories?: string[]
}

export interface WorktreeGit {
  /** Where worktrees go for a project: `root`, or beside it, or `~/.kettu/worktrees`. */
  rootFor(projectPath: string, root: string | null): Promise<string>
  /**
   * Resolves the repository's default branch ref (preferring the primary remote's `HEAD`, then
   * `main`, then `master`, falling back to `HEAD`), or `null` outside a committed Git repository.
   */
  defaultBase(projectPath: string): Promise<string | null>
  /** 经真实 Git 元数据校验目标目录是否为有效 linked worktree 及其所属主仓。 */
  resolveLinkedWorktree(targetPath: string): Promise<LinkedWorktreeResolution>
  /** Creates the branch and the worktree; rejects with `invalid_params` on a bad name or base. */
  create(request: WorktreeRequest): Promise<WorktreeRecord>
  /**
   * Renames the branch to the template filled with the slug, or the first of `-2`, `-3`, ... that
   * is free, only while nothing has used it yet: it is still at the commit it was cut from and
   * checked out in the worktree, with no upstream, on no remote and with no pull request. Resolves
   * to the new name, or null when the branch keeps its own; the folder keeps its name.
   */
  renameBranch(request: BranchRename): Promise<string | null>
  /** Copies the project's local files that `.worktreeinclude` and `extra` name. */
  copyLocalFiles(projectPath: string, worktreePath: string, extra: string[]): Promise<CopyResult>
  runSetup(command: string, options: SetupOptions): Promise<SetupRun>
  inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection>
  /**
   * Removes the worktree, and its branch when asked and safe. Rejects with `conflict` when the
   * worktree no longer matches `expected`, and never forces a dirty worktree away.
   */
  remove(
    projectPath: string,
    record: WorktreeRecord,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult>
  /** Adds another source repository to an existing task-folder worktree on the same branch. */
  addRepository(request: AddRepositoryRequest): Promise<WorktreeRepositoryRecord>
  /** Puts the worktree back at its path from its branch, after pruning git's stale entry. */
  recreate(
    projectPath: string,
    record: WorktreeRecord,
    options?: RecreateWorktreeOptions,
  ): Promise<void>
  /** Drops git's entries for worktrees whose folders are gone. */
  prune(projectPath: string, record?: WorktreeRecord): Promise<void>
  /** Verifies that the worktree folder(s) on disk retain valid linked `.git` metadata. */
  isIntact?(record: WorktreeRecord): Promise<boolean>
}

export type {
  ProjectWorktreeSettings,
  WorktreeInspection,
  WorktreeKeptRepository,
  WorktreeRepositoryRecord,
}
