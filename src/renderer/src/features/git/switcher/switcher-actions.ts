// Host execution bridge for the unified branch switcher: runs local switches, remote-tracking
// checkouts, stash-and-switch recovery, and new-worktree branch creation while returning structured
// outcomes rendered in place without opening dialogs on top of a popover.

import type { ChangedFile, GitCommitActionFailure, GitStatus } from '@shared/git'
import {
  isSwitchBranchFailure,
  type SwitchBranchFailure,
  type SwitchOverwriteFile,
} from '@shared/git-switch'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { runGitOperation, useGitStore } from '@renderer/stores/git'
import {
  runBranchSwitch,
  runCreateBranchFromCommit,
  runCreateBranchWorktree,
} from '@renderer/stores/git-switch'
import { failureOf, lastLine, parseConflictFiles } from '../sync'

export interface SwitchRequestTarget {
  branch: string
  create: boolean
  /** Optional commit id to cut the new branch from (when creating from History). */
  from?: string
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

async function enrichOverwritePaths(
  projectPath: string,
  paths: readonly string[],
  mentionsUntracked: boolean,
): Promise<{ files: SwitchOverwriteFile[]; hasUntracked: boolean }> {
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

async function enrichLegacyOverwriteFiles(
  projectPath: string,
  log: string,
): Promise<{ files: SwitchOverwriteFile[]; hasUntracked: boolean }> {
  const paths = parseConflictFiles(log)
  const mentionsUntracked = /untracked working tree files/i.test(log)
  return enrichOverwritePaths(projectPath, paths, mentionsUntracked)
}

function isCommitActionOverwrite(
  value: unknown,
): value is GitCommitActionFailure & { reason: 'would-overwrite'; files: string[] } {
  if (typeof value !== 'object' || value === null) return false
  const data = value as Record<string, unknown>
  return (
    data.reason === 'would-overwrite' &&
    Array.isArray(data.files) &&
    data.files.every((file) => typeof file === 'string')
  )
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
): Promise<SwitchExecutionOutcome> {
  const structured = errorDataOf(error)
  if (isSwitchBranchFailure(structured)) {
    return fromStructuredFailure(structured)
  }
  if (isCommitActionOverwrite(structured) && structured.files.length > 0) {
    const mentionsUntracked = /untracked working tree files/i.test(structured.log ?? '')
    const enriched = await enrichOverwritePaths(projectPath, structured.files, mentionsUntracked)
    return {
      kind: 'overwrite',
      branch,
      files: enriched.files,
      hasUntracked: enriched.hasUntracked,
    }
  }
  const log = errorMessage(error)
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
 * Executes a branch switch, remote-tracking checkout, stash-and-switch recovery, or new-worktree
 * branch creation without opening dialogs on top of the popover.
 */
export async function performBranchSwitch(
  status: GitStatus,
  target: SwitchRequestTarget,
  options?: { stashFirst?: boolean; includeUntracked?: boolean },
): Promise<SwitchExecutionOutcome> {
  const { projectPath, changes } = status
  const hasChanges = changes.staged + changes.unstaged + changes.untracked > 0
  const hasUntracked = changes.untracked > 0

  if (target.create && target.newWorktree) {
    const res = await runCreateBranchWorktree(projectPath, {
      branch: target.branch,
      ...(target.from !== undefined ? { from: target.from } : {}),
      bringChanges: target.bringChanges === true && hasChanges,
    })
    if (res.ok) {
      return {
        kind: 'worktreeCreated',
        branch: res.result.worktree.branch,
        worktreePath: res.result.worktree.path,
        ...(res.result.stashApplyFailed !== undefined
          ? { stashApplyFailed: res.result.stashApplyFailed }
          : {}),
        ...(res.result.stashRef !== undefined ? { stashRef: res.result.stashRef } : {}),
      }
    }
    return classifyFailure(projectPath, target.branch, res.error)
  }

  const stashFirst = options?.stashFirst === true
  const willStash = stashFirst || (target.create && target.bringChanges === false && hasChanges)
  const includeUntracked = options?.includeUntracked ?? hasUntracked

  if (target.create && target.from !== undefined) {
    if (willStash) {
      const stashed = await runGitOperation(projectPath, {
        kind: 'stashPush',
        ...(includeUntracked ? { includeUntracked: true } : {}),
      })
      if (!stashed) {
        const log = useGitStore.getState().failed[projectPath]?.log ?? ''
        return { kind: 'failed', detail: lastLine(log) || log }
      }
    }
    const created = await runCreateBranchFromCommit(projectPath, {
      branch: target.branch,
      from: target.from,
    })
    if (created.ok) {
      return {
        kind: 'switched',
        branch: target.branch,
        created: true,
        stashed: willStash,
      }
    }
    if (willStash) {
      const detail = errorMessage(created.error)
      return {
        kind: 'stashedThenFailed',
        branch: target.branch,
        stashRef: 'stash@{0}',
        detail: lastLine(detail) || detail,
      }
    }
    return classifyFailure(projectPath, target.branch, created.error)
  }

  const res = await runBranchSwitch(projectPath, {
    kind: 'switch',
    branch: target.branch,
    create: target.create,
    ...(target.remote !== undefined ? { remote: target.remote } : {}),
    ...(target.remoteBranch !== undefined ? { remoteBranch: target.remoteBranch } : {}),
    ...(stashFirst ? { stash: true } : {}),
    ...(willStash && includeUntracked ? { includeUntracked: true } : {}),
    ...(target.create && target.bringChanges !== undefined
      ? { bringChanges: target.bringChanges }
      : {}),
  })

  if (res.ok) {
    return {
      kind: 'switched',
      branch: target.branch,
      created: target.create,
      stashed: willStash,
    }
  }

  // Fallback for older hosts that reject the new optional fields on `git.switchBranch`.
  if (
    !res.busy &&
    errorCode(res.error) === 'invalid_params' &&
    target.remote === undefined &&
    willStash
  ) {
    const pushed = await runGitOperation(projectPath, {
      kind: 'stashPush',
      ...(includeUntracked ? { includeUntracked: true } : {}),
    })
    if (!pushed) {
      const log = useGitStore.getState().failed[projectPath]?.log ?? ''
      return { kind: 'failed', detail: lastLine(log) || log }
    }
    const retry = await runBranchSwitch(projectPath, {
      kind: 'switch',
      branch: target.branch,
      create: target.create,
    })
    if (retry.ok) {
      return { kind: 'switched', branch: target.branch, created: target.create, stashed: true }
    }
    const detail = errorMessage(retry.error)
    return {
      kind: 'stashedThenFailed',
      branch: target.branch,
      stashRef: 'stash@{0}',
      detail: lastLine(detail) || detail,
    }
  }

  return classifyFailure(projectPath, target.branch, res.error)
}
