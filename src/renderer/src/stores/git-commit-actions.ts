// Store-coordinated commit actions (local tag, cherry-pick, revert, continue, abort) keeping
// structured host errors intact so the UI can show conflict states and overwritten file lists.

import type {
  GitCommitActionFailure,
  GitCommitActionResult,
  GitOperation,
  GitResumableOperation,
  GitStatus,
} from '@shared/git'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { openGitDialog, receiveGitStatus, useGitStore, type GitOperationKind } from './git'

function bumpGraphRevision(projectPath: string): void {
  useGitStore.setState((s) => ({
    graphRevision: {
      ...s.graphRevision,
      [projectPath]: (s.graphRevision[projectPath] ?? 0) + 1,
    },
  }))
}

function dropKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

const COMMIT_ACTION_REASONS = new Set<GitCommitActionFailure['reason']>([
  'commit-not-found',
  'merge-commit',
  'already-on-branch',
  'branch-exists',
  'tag-exists',
  'would-overwrite',
  'empty',
  'no-commits',
  'no-operation',
  'unsupported-operation',
  'operation-changed',
  'conflicts-remaining',
])

/** Type guard for structured `GitCommitActionFailure` payloads carried in `HostError.data`. */
export function isCommitActionFailure(value: unknown): value is GitCommitActionFailure {
  if (typeof value !== 'object' || value === null) return false
  const data = value as Record<string, unknown>
  return (
    typeof data.reason === 'string' &&
    COMMIT_ACTION_REASONS.has(data.reason as GitCommitActionFailure['reason'])
  )
}

function failureOfError(error: unknown): GitCommitActionFailure | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null
  const data = (error as { data?: unknown }).data
  return isCommitActionFailure(data) ? data : null
}

export type CommitActionCallResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: unknown; busy: boolean; failure: GitCommitActionFailure | null }

async function runTracked<T extends { status: GitStatus }>(
  projectPath: string,
  kind: GitOperationKind,
  work: () => Promise<T>,
  recordFailure = true,
): Promise<CommitActionCallResult<T>> {
  if (useGitStore.getState().running[projectPath]) {
    return {
      ok: false,
      error: new Error(i18n.t('git:failure.busy')),
      busy: true,
      failure: null,
    }
  }
  useGitStore.setState((s) => ({
    running: { ...s.running, [projectPath]: { kind, startedAt: Date.now() } },
    failed: dropKey(s.failed, projectPath),
  }))
  try {
    const result = await work()
    receiveGitStatus(result.status)
    bumpGraphRevision(projectPath)
    return { ok: true, result }
  } catch (error) {
    const busy = errorCode(error) === 'busy'
    const failure = failureOfError(error)
    if (recordFailure) {
      const log = failure?.log ?? errorMessage(error)
      useGitStore.setState((s) => ({
        failed: {
          ...s.failed,
          [projectPath]: {
            kind,
            log,
            busy,
            head: s.status[projectPath]?.head.oid ?? null,
          },
        },
      }))
    }
    return { ok: false, error, busy, failure }
  } finally {
    useGitStore.setState((s) => ({ running: dropKey(s.running, projectPath) }))
  }
}

/** Creates a local lightweight or annotated tag on commit `oid`. */
export function runCreateTag(
  projectPath: string,
  params: { name: string; oid: string; message?: string },
): Promise<CommitActionCallResult<GitOperation>> {
  return runTracked(
    projectPath,
    'createTag',
    () =>
      host('git.createTag', {
        projectPath,
        name: params.name,
        oid: params.oid,
        ...(params.message !== undefined ? { message: params.message } : {}),
      }),
    false,
  )
}

/** Cherry-picks `oid` onto HEAD as a new commit, or stops cleanly on merge conflicts. */
export function runCherryPick(
  projectPath: string,
  oid: string,
): Promise<CommitActionCallResult<GitCommitActionResult>> {
  return runTracked(projectPath, 'cherryPick', () => host('git.cherryPick', { projectPath, oid }))
}

/** Reverts `oid` as a new commit, or stops cleanly on merge conflicts. */
export function runRevert(
  projectPath: string,
  oid: string,
): Promise<CommitActionCallResult<GitCommitActionResult>> {
  return runTracked(projectPath, 'revert', () => host('git.revert', { projectPath, oid }))
}

/** Continues a stopped cherry-pick or revert once conflicts have been resolved. */
export function runContinueOperation(
  projectPath: string,
  kind?: GitResumableOperation,
): Promise<CommitActionCallResult<GitCommitActionResult>> {
  return runTracked(projectPath, 'continueOperation', () =>
    host('git.continueOperation', {
      projectPath,
      ...(kind !== undefined ? { kind } : {}),
    }),
  )
}

/** Aborts a stopped cherry-pick or revert, restoring the working tree state before it began. */
export function runAbortOperation(
  projectPath: string,
  kind?: GitResumableOperation,
): Promise<CommitActionCallResult<GitOperation>> {
  return runTracked(projectPath, 'abortOperation', () =>
    host('git.abortOperation', {
      projectPath,
      ...(kind !== undefined ? { kind } : {}),
    }),
  )
}

function showFailureToast(
  projectPath: string,
  error: unknown,
  busy: boolean,
  failure: GitCommitActionFailure | null,
): void {
  if (busy) {
    toast(i18n.t('git:failure.busy'), undefined, { tone: 'warning' })
    return
  }
  const message = errorMessage(error)
  const hasLog = !!failure?.log || message.includes('\n')
  toast(
    message.split('\n')[0] || message,
    hasLog
      ? {
          label: i18n.t('git:failure.showLog'),
          onClick: () => openGitDialog(projectPath, { kind: 'log' }),
        }
      : undefined,
    { tone: 'warning' },
  )
}

/** Runs cherry-pick from the UI, switching to Changes on conflicts or listing overwritten files. */
export async function executeCherryPick(
  status: GitStatus,
  commit: { oid: string; shortOid: string },
  options?: { onConflict?: () => void },
): Promise<boolean> {
  const res = await runCherryPick(status.projectPath, commit.oid)
  if (res.ok) {
    if (res.result.conflicted) {
      options?.onConflict?.()
      toast(
        i18n.t('git:result.cherryPickConflict', { count: res.result.conflicts.length }),
        undefined,
        {
          tone: 'warning',
        },
      )
      return false
    }
    const branch = res.result.status.head.branch ?? status.head.branch ?? commit.shortOid
    toast(i18n.t('git:result.cherryPicked', { oid: commit.shortOid, branch }), undefined, {
      tone: 'success',
    })
    return true
  }
  if (
    res.failure?.reason === 'would-overwrite' &&
    res.failure.files &&
    res.failure.files.length > 0
  ) {
    openGitDialog(status.projectPath, {
      kind: 'commitOverwrite',
      operation: 'cherryPick',
      shortOid: commit.shortOid,
      files: res.failure.files,
      log: res.failure.log ?? errorMessage(res.error),
    })
    return false
  }
  showFailureToast(status.projectPath, res.error, res.busy, res.failure)
  return false
}

/** Runs revert from the UI, switching to Changes on conflicts or listing overwritten files. */
export async function executeRevert(
  status: GitStatus,
  commit: { oid: string; shortOid: string },
  options?: { onConflict?: () => void },
): Promise<boolean> {
  const res = await runRevert(status.projectPath, commit.oid)
  if (res.ok) {
    if (res.result.conflicted) {
      options?.onConflict?.()
      toast(
        i18n.t('git:result.revertConflict', { count: res.result.conflicts.length }),
        undefined,
        {
          tone: 'warning',
        },
      )
      return false
    }
    toast(i18n.t('git:result.reverted', { oid: commit.shortOid }), undefined, {
      tone: 'success',
    })
    return true
  }
  if (
    res.failure?.reason === 'would-overwrite' &&
    res.failure.files &&
    res.failure.files.length > 0
  ) {
    openGitDialog(status.projectPath, {
      kind: 'commitOverwrite',
      operation: 'revert',
      shortOid: commit.shortOid,
      files: res.failure.files,
      log: res.failure.log ?? errorMessage(res.error),
    })
    return false
  }
  showFailureToast(status.projectPath, res.error, res.busy, res.failure)
  return false
}

/** Continues an in-progress cherry-pick or revert from the UI. */
export async function executeContinueOperation(
  status: GitStatus,
  kind: GitResumableOperation,
): Promise<boolean> {
  const res = await runContinueOperation(status.projectPath, kind)
  if (res.ok) {
    if (res.result.conflicted) {
      toast(
        i18n.t(
          kind === 'cherry-pick' ? 'git:result.cherryPickConflict' : 'git:result.revertConflict',
          { count: res.result.conflicts.length },
        ),
        undefined,
        { tone: 'warning' },
      )
      return false
    }
    toast(
      i18n.t(
        kind === 'cherry-pick' ? 'git:result.cherryPickContinued' : 'git:result.revertContinued',
      ),
      undefined,
      { tone: 'success' },
    )
    return true
  }
  showFailureToast(status.projectPath, res.error, res.busy, res.failure)
  return false
}

/** Aborts an in-progress cherry-pick or revert from the UI, restoring the prior state. */
export async function executeAbortOperation(
  status: GitStatus,
  kind: GitResumableOperation,
): Promise<boolean> {
  const res = await runAbortOperation(status.projectPath, kind)
  if (res.ok) {
    toast(
      i18n.t(kind === 'cherry-pick' ? 'git:result.cherryPickAborted' : 'git:result.revertAborted'),
      undefined,
      { tone: 'success' },
    )
    return true
  }
  if (
    res.failure?.reason === 'would-overwrite' &&
    res.failure.files &&
    res.failure.files.length > 0
  ) {
    openGitDialog(status.projectPath, {
      kind: 'commitOverwrite',
      operation: 'abortOperation',
      files: res.failure.files,
      log: res.failure.log ?? errorMessage(res.error),
    })
    return false
  }
  showFailureToast(status.projectPath, res.error, res.busy, res.failure)
  return false
}
