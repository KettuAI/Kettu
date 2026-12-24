// Pull/merge request merge, check-failure, and changed-file operations for GitService.

import type {
  CheckRunFailure,
  GitStatus,
  MergeFailure,
  MergeOptions,
  PullRequest,
  PullRequestFiles,
} from '@shared/git'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { Exec } from './exec'
import { mergePullRequest, readMergeSnapshot, type MergeRequest, type MergeTarget } from './merge'
import { readCheckFailures, readPullRequestFiles } from './pull-request-details'
import { committedBranch } from './service-helpers'

export interface PullRequestActionDeps {
  exec: Exec
  env: NodeJS.ProcessEnv | undefined
  recheckMs: number | undefined
  currentPullRequest: (projectPath: string) => Promise<PullRequest | null>
  statusOf: (projectPath: string) => GitStatus | null
  knownStatusOf: (projectPath: string) => Promise<GitStatus | null>
  requireGh: () => Promise<void>
  showMergeState: (projectPath: string, branch: string, pr: PullRequest) => void
  onMerged: (projectPath: string, pr: PullRequest) => void
  track: <T>(promise: Promise<T>) => Promise<T>
}

export interface PullRequestActions {
  mergeOptions: (projectPath: string, url: string) => Promise<MergeOptions>
  mergePullRequest: (projectPath: string, request: MergeRequest) => Promise<PullRequest>
  checkFailures: (projectPath: string, url: string) => Promise<CheckRunFailure[]>
  pullRequestFiles: (projectPath: string, url: string) => Promise<PullRequestFiles>
}

function sameMerge(a: MergeRequest, b: MergeRequest): boolean {
  return (
    a.headOid === b.headOid &&
    a.base === b.base &&
    a.method === b.method &&
    Boolean(a.deleteBranch) === Boolean(b.deleteBranch)
  )
}

export function createPullRequestActions(deps: PullRequestActionDeps): PullRequestActions {
  const merges = new Map<string, { request: MergeRequest; result: Promise<PullRequest> }>()

  /** The checked out branch's pull request, which must be the one at `url`. */
  async function mergeTarget(
    projectPath: string,
    url: string,
  ): Promise<{ branch: string; cwd: string; target: MergeTarget; pr: PullRequest }> {
    const pr = await deps.currentPullRequest(projectPath)
    const status = deps.statusOf(projectPath)
    const branch = committedBranch(status)
    const gitlab = pr?.provider === 'gitlab' ? (status?.remote?.gitlab ?? null) : null
    if (
      !pr ||
      pr.url !== url ||
      !status?.repo ||
      branch === null ||
      (pr.provider === 'gitlab' && !gitlab)
    ) {
      const data: MergeFailure = { reason: 'stale' }
      throw new HostError('conflict', t('git.merge.stale'), data)
    }
    if (!gitlab) await deps.requireGh()
    return { branch, cwd: status.repo.root, target: { pr, gitlab, env: deps.env ?? {} }, pr }
  }

  async function runMerge(projectPath: string, request: MergeRequest): Promise<PullRequest> {
    const { branch, cwd, target } = await mergeTarget(projectPath, request.url)
    const outcome = await mergePullRequest(deps.exec, cwd, target, request, deps.recheckMs)
    if (outcome.pr) deps.showMergeState(projectPath, branch, outcome.pr)
    if (!outcome.ok) throw outcome.error
    deps.onMerged(projectPath, outcome.pr)
    return outcome.pr
  }

  return {
    async mergeOptions(projectPath, url) {
      const { branch, cwd, target } = await mergeTarget(projectPath, url)
      const { pr, options } = await readMergeSnapshot(deps.exec, cwd, target, deps.recheckMs)
      deps.showMergeState(projectPath, branch, pr)
      return options
    },

    mergePullRequest(projectPath, request) {
      const running = merges.get(request.url)
      if (running) {
        return sameMerge(running.request, request)
          ? running.result
          : Promise.reject(new HostError('busy', t('git.merge.running')))
      }
      const result = deps.track(runMerge(projectPath, request)).finally(() => {
        merges.delete(request.url)
      })
      merges.set(request.url, { request, result })
      return result
    },

    async checkFailures(projectPath, url) {
      const { cwd, target, pr } = await mergeTarget(projectPath, url)
      return readCheckFailures(deps.exec, cwd, pr, target.gitlab, target.env)
    },

    async pullRequestFiles(projectPath, url) {
      const { cwd, target, pr } = await mergeTarget(projectPath, url)
      const status = await deps.knownStatusOf(projectPath)
      if (!status) return { baseOid: null, headOid: null, files: [] }
      return readPullRequestFiles(deps.exec, cwd, pr, status, target.gitlab, target.env)
    },
  }
}
