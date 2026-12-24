// Host execution bridge for the unified branch switcher: runs switches, remote checkouts,
// stash-and-switch recovery, and new-worktree branch creation while returning structured outcomes
// that the switcher renders in place without opening dialogs on top of a popover.

import type { ChangedFile, GitStatus } from '@shared/git'
import {
  isSwitchBranchFailure,
  type SwitchBranchFailure,
  type SwitchOverwriteFile,
} from '@shared/git-switch'
import { errorMessage, host } from '@renderer/lib/host'
import { runGitOperation, useGitStore } from '@renderer/stores/git'
import { failureOf, lastLine, parseConflictFiles } from '../sync'

export interface SwitchRequestTarget {
  branch: string
  create: boolean
  /** Set when checking out a remote-only branch (creates a local tracking branch). */
  remote?: string
  remoteBranch?: string
  /** When `create` is true, whether uncommitted changes move with the new branch. */
  bringChanges?: boolean
  /** When `create` is true, whether to create the branch inside a fresh linked worktree. */
  newWorktree?: boolean
}

export type SwitchExecutionOutcome =
  | { kind: 'switched'; branch: string; created: boolean; stashed: boolean }
  | {
      kind: 'worktreeCreated'
      branch: string
      worktreePath: string
      stashApplyFailed?: string
      stashRef?: string | null
    }
  | {
      kind: 'overwrite'
      branch: string
      files: SwitchOverwriteFile[]
      hasUntracked: boolean
    }
  | { kind: 'usedByWorktree'; branch: string; worktree: string }
  | { kind: 'stashedThenFailed'; branch: string; stashRef: string | null; detail: string }
  | { kind: 'failed'; detail: string }

const WORKTREE_USED_RE = /'([^']+)' is already (?:used by worktree|checked out) at '([^']+)'/i

async function enrichLegacyOverwriteFiles(
  projectPath: string,
  log: string,
): Promise<{ files: SwitchOverwriteFile[]; hasUntracked: boolean }> {
  const paths = parseConflictFiles(log)
  const mentionsUntracked = /untracked working tree files/i.test(log)
  const changes: ChangedFile[] = await host('git.changes', { projectPath }).catch(() => [])
  const byPath = new Map(changes.map((file) => [file.path, file]))
  const files: SwitchOverwriteFile[] = paths.map((filePath) => {
    const match = byPath.get(filePath)
    if (match) {
      return {
        path: filePath,
        status: match.status,
        insertions: match.insertions,
        deletions: match.deletions,
        untracked: match.status === 'untracked',
      }
    }
    return {
      path: filePath,
      status: mentionsUntracked ? 'untracked' : 'modified',
      insertions: null,
      deletions: null,
      untracked: mentionsUntracked,
    }
  })
  return {
    files,
    hasUntracked: mentionsUntracked || files.some((file) => file.untracked),
  }
}

function fromStructuredFailure(failure: SwitchBranchFailure): SwitchExecutionOutcome {
  switch (failure.reason) {
    case 'localChanges':
      return {
        kind: 'overwrite',
        branch: failure.branch,
        files: failure.files,
        hasUntracked: failure.hasUntracked,
      }
    case 'usedByWorktree':
      return {
        kind: 'usedByWorktree',
        branch: failure.branch,
        worktree: failure.worktree,
      }
    case 'stashedThenFailed':
      return {
        kind: 'stashedThenFailed',
        branch: failure.branch,
        stashRef: failure.stashRef,
        detail: lastLine(failure.detail) || failure.detail,
      }
    case 'invalidBranchName':
      return { kind: 'failed', detail: failure.branch }
  }
}

function errorDataOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'data' in error
    ? (error as { data?: unknown }).data
    : undefined
}

async function classifyFailure(
  projectPath: string,
  branch: string,
  error: unknown,
  fallbackLog?: string,
): Promise<SwitchExecutionOutcome> {
  const structured = errorDataOf(error)
  if (isSwitchBranchFailure(structured)) {
    return fromStructuredFailure(structured)
  }
  const log = fallbackLog ?? errorMessage(error)
  if (failureOf(log) === 'localChanges') {
    const enriched = await enrichLegacyOverwriteFiles(projectPath, log)
    if (enriched.files.length > 0) {
      return {
        kind: 'overwrite',
        branch,
        files: enriched.files,
        hasUntracked: enriched.hasUntracked,
      }
    }
  }
  const used = WORKTREE_USED_RE.exec(log)
  if (used) {
    return { kind: 'usedByWorktree', branch: used[1]!, worktree: used[2]! }
  }
  return { kind: 'failed', detail: lastLine(log) || log }
}

/**
 * Executes a branch switch or creation without opening any external dialogs.
 * Step 2 extends this to pass `remote`, `bringChanges`, `stash`, and `newWorktree` directly to
 * the updated host RPCs once #11085 merges into `dev`.
 */
export async function performBranchSwitch(
  status: GitStatus,
  target: SwitchRequestTarget,
  options?: { stashFirst?: boolean; includeUntracked?: boolean },
): Promise<SwitchExecutionOutcome> {
  const { projectPath, changes } = status
  const hasChanges = changes.staged + changes.unstaged + changes.untracked > 0
  const hasUntracked = changes.untracked > 0
  const shouldStash =
    options?.stashFirst === true || (target.create && target.bringChanges === false && hasChanges)

  let stashed = false
  if (shouldStash) {
    const includeUntracked = options?.includeUntracked ?? hasUntracked
    const pushed = await runGitOperation(projectPath, {
      kind: 'stashPush',
      ...(includeUntracked ? { includeUntracked: true } : {}),
    })
    if (!pushed) {
      const log = useGitStore.getState().failed[projectPath]?.log ?? ''
      return { kind: 'failed', detail: lastLine(log) || log }
    }
    stashed = true
  }

  try {
    const done = await runGitOperation(projectPath, {
      kind: 'switch',
      branch: target.branch,
      create: target.create,
    })
    if (done) {
      return { kind: 'switched', branch: target.branch, created: target.create, stashed }
    }
    const failed = useGitStore.getState().failed[projectPath]
    const log = failed?.log ?? ''
    if (stashed) {
      return {
        kind: 'stashedThenFailed',
        branch: target.branch,
        stashRef: 'stash@{0}',
        detail: lastLine(log) || log,
      }
    }
    return classifyFailure(projectPath, target.branch, new Error(log), log)
  } catch (error) {
    if (stashed) {
      const structured = errorDataOf(error)
      if (isSwitchBranchFailure(structured)) return fromStructuredFailure(structured)
      const detail = errorMessage(error)
      return {
        kind: 'stashedThenFailed',
        branch: target.branch,
        stashRef: 'stash@{0}',
        detail: lastLine(detail) || detail,
      }
    }
    return classifyFailure(projectPath, target.branch, error)
  }
}
