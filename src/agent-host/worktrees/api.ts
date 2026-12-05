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
  /** The ref to cut from, as the user or the caller named it; omitted cuts from the default branch. */
  base?: string
  /** A branch name the user wrote, used as it is once it passes the checks. */
  branch?: string
  /** Explicit source repository roots selected for a multi-repository worktree. */
  repositories?: string[]
  /** All Git repository roots belonging to the project (root, discovered, and added). */
  projectRepositories?: string[]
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

export interface WorktreeGit {
  /** Where worktrees go for a project: `root`, or beside it, or `~/.kettu/worktrees`. */
  rootFor(projectPath: string, root: string | null): Promise<string>
  /**
   * Resolves the repository's default branch ref (preferring the primary remote's `HEAD`, then
   * `main`, then `master`, falling back to `HEAD`), or `null` outside a committed Git repository.
   */
  defaultBase(projectPath: string): Promise<string | null>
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
    options: { branch: WorktreeBranchRemoval; expected: WorktreeInspection },
  ): Promise<RemoveWorktreeResult>
  /** Adds another source repository to an existing task-folder worktree on the same branch. */
  addRepository(request: AddRepositoryRequest): Promise<WorktreeRepositoryRecord>
  /** Puts the worktree back at its path from its branch, after pruning git's stale entry. */
  recreate(projectPath: string, record: WorktreeRecord): Promise<void>
  /** Drops git's entries for worktrees whose folders are gone. */
  prune(projectPath: string, record?: WorktreeRecord): Promise<void>
}

export type {
  ProjectWorktreeSettings,
  WorktreeInspection,
  WorktreeKeptRepository,
  WorktreeRepositoryRecord,
}
