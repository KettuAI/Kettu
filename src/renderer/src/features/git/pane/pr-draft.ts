import { useEffect } from 'react'
import {
  defaultBranchPendingWork,
  isSamePullRequestBranch,
  isSameRepoDefaultBranch,
  type DefaultBranchPendingWork,
  type GitStatus,
} from '@shared/git'
import {
  pullRequestDraftBranch,
  pullRequestDraftTarget,
  pullRequestFormKey,
  pullRequestFormOf,
  requestPullRequestDraft,
  useGitStore,
  type PullRequestForm,
} from '@renderer/stores/git'
import { normalizeRepoPathKey } from '@renderer/stores/project-repos'
import { pushTargetOf } from '../sync'

/** Pins the Create PR form instance while the default-branch guide switches to its created branch. */
export interface PullRequestGuideLock {
  projectKey: string
  fromBranch: string
  targetBranch: string
}

/** True while `status` remains on the same repository and one of the guide's two branches. */
export function isPullRequestGuideLockActive(
  status: Pick<GitStatus, 'projectPath' | 'head' | 'push'>,
  guideLock: PullRequestGuideLock | null,
): boolean {
  if (!guideLock) return false
  if (guideLock.projectKey !== normalizeRepoPathKey(status.projectPath)) return false
  const branchScope = pullRequestDraftBranch(status)
  return branchScope === guideLock.fromBranch || branchScope === guideLock.targetBranch
}

/**
 * Computes the React instance key for `CreatePullRequestForm`.
 * Scoped by host-qualified repository path and head branch so branch switches remount cleanly,
 * while staying stable across the default-branch guide's own `fromBranch -> targetBranch` switch.
 */
export function resolveCreatePullRequestFormKey(
  status: Pick<GitStatus, 'projectPath' | 'head' | 'push'>,
  guideLock: PullRequestGuideLock | null,
): string {
  const branchScope = pullRequestDraftBranch(status)
  const pinned = isPullRequestGuideLockActive(status, guideLock)
  return pullRequestFormKey(status.projectPath, pinned ? guideLock!.fromBranch : branchScope)
}

export interface PullRequestDraftState {
  branchScope: string
  headBranch: string
  base: string
  sameBranch: boolean
  pending: DefaultBranchPendingWork
  canGuideDefault: boolean
  showGuide: boolean
  draftTarget: string
  drafted: boolean
  form: PullRequestForm
}

/**
 * Subscribes to the branch-scoped Create PR form state and triggers automatic PR drafting
 * once per `(project/host, headBranch, base)` combination while the form is active.
 */
export function usePullRequestDraft(
  status: GitStatus,
  guideActive: boolean,
): PullRequestDraftState {
  const { projectPath } = status
  const target = pushTargetOf(status)
  const headBranch = target?.branch ?? status.head.branch ?? ''
  const branchScope = pullRequestDraftBranch(status)
  const form = useGitStore((s) => pullRequestFormOf(s, projectPath, branchScope))
  const base = form.base ?? status.defaultBranch ?? ''
  const sameBranch = isSamePullRequestBranch(status, base, headBranch)
  const onSameRepoDefault = isSameRepoDefaultBranch(status)
  const pending = defaultBranchPendingWork(status)
  const canGuideDefault =
    sameBranch &&
    onSameRepoDefault &&
    !pending.hasConflicts &&
    !pending.hasOperation &&
    (pending.committableCount > 0 || pending.aheadCount > 0)
  const showGuide = canGuideDefault || guideActive
  const trimmedBase = base.trim()
  const draftTarget = pullRequestDraftTarget(branchScope, trimmedBase)

  // Once for each (head, base) pair the user looks at; skip while source === base or guided prep runs.
  useEffect(() => {
    if (showGuide || sameBranch || branchScope === '' || trimmedBase === '') return
    void requestPullRequestDraft(projectPath, branchScope, trimmedBase)
  }, [projectPath, branchScope, trimmedBase, sameBranch, showGuide])

  const drafted =
    !sameBranch &&
    branchScope !== '' &&
    trimmedBase !== '' &&
    form.draftedFor === draftTarget &&
    !form.drafting &&
    form.draftError === null

  return {
    branchScope,
    headBranch,
    base,
    sameBranch,
    pending,
    canGuideDefault,
    showGuide,
    draftTarget,
    drafted,
    form,
  }
}
