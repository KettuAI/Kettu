// The ways a pull request is merged: their names, and the one last chosen for each repository.

import { isMergeRequest, MERGE_METHODS, type MergeMethod, type PullRequest } from '@shared/git'
import { i18n } from '@renderer/lib/i18n'
import { readJson, writeJson } from '@renderer/lib/storage'

const CHOICES_KEY = 'git-merge-methods'
const DELETE_BRANCH_KEY = 'git-merge-delete-branch'
const MAX_REPOSITORIES = 200

type MethodName = MergeMethod | 'fastForward'

/** GitLab's merge without a merge commit is a fast-forward. */
function nameOf(pr: PullRequest, method: MergeMethod): MethodName {
  return method === 'rebase' && isMergeRequest(pr) ? 'fastForward' : method
}

export function mergeMethodText(pr: PullRequest, method: MergeMethod): string {
  return i18n.t(`git:merge.method.${nameOf(pr, method)}`)
}

export function mergeMethodNote(pr: PullRequest, method: MergeMethod): string {
  return i18n.t(`git:merge.methodNote.${nameOf(pr, method)}`)
}

function choices(): [string, MergeMethod][] {
  const saved = readJson<unknown>(CHOICES_KEY, [])
  if (!Array.isArray(saved)) return []
  return saved.filter(
    (entry): entry is [string, MergeMethod] =>
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      MERGE_METHODS.includes(entry[1] as MergeMethod),
  )
}

function repositoryOf(pr: PullRequest): string {
  const origin = URL.parse(pr.url)?.origin ?? ''
  return `${origin}/${pr.owner}/${pr.repo}`.toLowerCase()
}

export function savedMergeMethod(pr: PullRequest): MergeMethod | null {
  const repository = repositoryOf(pr)
  return choices().find(([key]) => key === repository)?.[1] ?? null
}

export function saveMergeMethod(pr: PullRequest, method: MergeMethod): void {
  const repository = repositoryOf(pr)
  const others = choices().filter(([key]) => key !== repository)
  writeJson(CHOICES_KEY, [[repository, method], ...others].slice(0, MAX_REPOSITORIES))
}

function deleteChoices(): [string, boolean][] {
  const saved = readJson<unknown>(DELETE_BRANCH_KEY, [])
  if (!Array.isArray(saved)) return []
  return saved.filter(
    (entry): entry is [string, boolean] =>
      Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'boolean',
  )
}

/** Whether the user last chose to delete the branch after merging in this repository. */
export function savedDeleteBranch(pr: PullRequest): boolean {
  const repository = repositoryOf(pr)
  return deleteChoices().find(([key]) => key === repository)?.[1] ?? false
}

export function saveDeleteBranch(pr: PullRequest, deleteBranch: boolean): void {
  const repository = repositoryOf(pr)
  const others = deleteChoices().filter(([key]) => key !== repository)
  writeJson(DELETE_BRANCH_KEY, [[repository, deleteBranch], ...others].slice(0, MAX_REPOSITORIES))
}
