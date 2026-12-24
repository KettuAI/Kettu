// Store-coordinated branch switching and new-worktree branch creation helpers that keep raw
// `HostError` payloads (including structured `SwitchBranchFailure` data) intact for the UI.

import type { GitOperation } from '@shared/git'
import type { CreateBranchWorktreeResult } from '@shared/git-switch'
import { errorCode, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { bumpStashRevision, receiveGitStatus, useGitStore, type GitOperationRequest } from './git'

function dropKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * Runs a branch switch or creation through the Git store while preserving the raw `HostError`
 * (including structured `data` payloads for overwrite conflicts, worktree collisions, and
 * post-stash failures).
 */
export async function runBranchSwitch(
  projectPath: string,
  request: Extract<GitOperationRequest, { kind: 'switch' }>,
): Promise<{ ok: true; result: GitOperation } | { ok: false; error: unknown; busy: boolean }> {
  if (useGitStore.getState().running[projectPath]) {
    return { ok: false, error: new Error(i18n.t('git:failure.busy')), busy: true }
  }
  const touchesStash = request.stash === true || (request.create && request.bringChanges === false)
  useGitStore.setState((s) => ({
    running: { ...s.running, [projectPath]: { kind: 'switch', startedAt: Date.now() } },
    failed: dropKey(s.failed, projectPath),
  }))
  try {
    const result = await host('git.switchBranch', {
      projectPath,
      branch: request.branch,
      create: request.create,
      ...(request.remote !== undefined ? { remote: request.remote } : {}),
      ...(request.remoteBranch !== undefined ? { remoteBranch: request.remoteBranch } : {}),
      ...(request.stash !== undefined ? { stash: request.stash } : {}),
      ...(request.includeUntracked !== undefined
        ? { includeUntracked: request.includeUntracked }
        : {}),
      ...(request.stashMessage !== undefined ? { stashMessage: request.stashMessage } : {}),
      ...(request.bringChanges !== undefined ? { bringChanges: request.bringChanges } : {}),
    })
    receiveGitStatus(result.status)
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error, busy: errorCode(error) === 'busy' }
  } finally {
    useGitStore.setState((s) => ({ running: dropKey(s.running, projectPath) }))
    if (touchesStash) bumpStashRevision(projectPath)
  }
}

/** Creates a new branch in a fresh linked worktree while tracking operation state in the Git store. */
export async function runCreateBranchWorktree(
  projectPath: string,
  request: { branch: string; from?: string; bringChanges?: boolean; stashMessage?: string },
): Promise<
  { ok: true; result: CreateBranchWorktreeResult } | { ok: false; error: unknown; busy: boolean }
> {
  if (useGitStore.getState().running[projectPath]) {
    return { ok: false, error: new Error(i18n.t('git:failure.busy')), busy: true }
  }
  const touchesStash = request.bringChanges === true
  useGitStore.setState((s) => ({
    running: { ...s.running, [projectPath]: { kind: 'switch', startedAt: Date.now() } },
    failed: dropKey(s.failed, projectPath),
  }))
  try {
    const result = await host('git.createBranchWorktree', {
      projectPath,
      branch: request.branch,
      ...(request.from !== undefined ? { from: request.from } : {}),
      ...(request.bringChanges !== undefined ? { bringChanges: request.bringChanges } : {}),
      ...(request.stashMessage !== undefined ? { stashMessage: request.stashMessage } : {}),
    })
    receiveGitStatus(result.status)
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error, busy: errorCode(error) === 'busy' }
  } finally {
    useGitStore.setState((s) => ({ running: dropKey(s.running, projectPath) }))
    if (touchesStash) bumpStashRevision(projectPath)
  }
}

/** Creates a local branch at commit `from` through the Git store while keeping raw `HostError` data. */
export async function runCreateBranchFromCommit(
  projectPath: string,
  request: { branch: string; from: string; checkout?: boolean },
): Promise<{ ok: true; result: GitOperation } | { ok: false; error: unknown; busy: boolean }> {
  if (useGitStore.getState().running[projectPath]) {
    return { ok: false, error: new Error(i18n.t('git:failure.busy')), busy: true }
  }
  useGitStore.setState((s) => ({
    running: { ...s.running, [projectPath]: { kind: 'switch', startedAt: Date.now() } },
    failed: dropKey(s.failed, projectPath),
  }))
  try {
    const result = await host('git.createBranch', {
      projectPath,
      branch: request.branch,
      from: request.from,
      ...(request.checkout !== undefined ? { checkout: request.checkout } : {}),
    })
    receiveGitStatus(result.status)
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error, busy: errorCode(error) === 'busy' }
  } finally {
    useGitStore.setState((s) => ({ running: dropKey(s.running, projectPath) }))
  }
}
