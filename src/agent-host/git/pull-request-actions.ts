// Pull/merge request merge, check-failure, changed-file, and discussion operations for GitService.

import type {
  CheckRunFailure,
  GitStatus,
  MergeFailure,
  MergeOptions,
  PullRequest,
  PullRequestFiles,
} from '@shared/git'
import type {
  PullRequestDiscussionComment,
  PullRequestDiscussions,
  ReplyPullRequestDiscussionRequest,
  ResolvePullRequestDiscussionRequest,
} from '@shared/git-discussions'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { Exec } from './exec'
import { mergePullRequest, readMergeSnapshot, type MergeRequest, type MergeTarget } from './merge'
import { readCheckFailures, readPullRequestFiles } from './pull-request-details'
import {
  readPullRequestDiscussions,
  replyToPullRequestDiscussion,
  resolvePullRequestDiscussion,
} from './pull-request-discussions'
import { committedBranch } from './service-helpers'

const MAX_KNOWN_DISCUSSION_URLS = 24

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
  pullRequestDiscussions: (projectPath: string, url: string) => Promise<PullRequestDiscussions>
  replyPullRequestDiscussion: (
    projectPath: string,
    request: ReplyPullRequestDiscussionRequest,
  ) => Promise<PullRequestDiscussionComment>
  resolvePullRequestDiscussion: (
    projectPath: string,
    request: ResolvePullRequestDiscussionRequest,
  ) => Promise<{ id: string; resolved: boolean }>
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
  // Maps PR/MR URL to the thread IDs observed on that PR/MR so writes cannot target another PR's
  // global GraphQL node ID.
  const knownThreadIds = new Map<string, Set<string>>()

  function recordThreads(url: string, discussions: PullRequestDiscussions): void {
    knownThreadIds.delete(url)
    knownThreadIds.set(url, new Set(discussions.threads.map((thread) => thread.id)))
    while (knownThreadIds.size > MAX_KNOWN_DISCUSSION_URLS) {
      const oldest = knownThreadIds.keys().next().value
      if (oldest === undefined) break
      knownThreadIds.delete(oldest)
    }
  }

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

  async function requireThreadOf(
    cwd: string,
    target: MergeTarget,
    pr: PullRequest,
    threadId: string,
  ): Promise<void> {
    if (knownThreadIds.get(pr.url)?.has(threadId)) return
    const discussions = await readPullRequestDiscussions(
      deps.exec,
      cwd,
      pr,
      target.gitlab,
      target.env,
    )
    recordThreads(pr.url, discussions)
    if (!knownThreadIds.get(pr.url)?.has(threadId)) {
      throw new HostError('conflict', t('git.discussions.notFound'))
    }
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

    async pullRequestDiscussions(projectPath, url) {
      const { cwd, target, pr } = await mergeTarget(projectPath, url)
      const discussions = await readPullRequestDiscussions(
        deps.exec,
        cwd,
        pr,
        target.gitlab,
        target.env,
      )
      recordThreads(pr.url, discussions)
      return discussions
    },

    async replyPullRequestDiscussion(projectPath, request) {
      const { cwd, target, pr } = await mergeTarget(projectPath, request.url)
      await requireThreadOf(cwd, target, pr, request.threadId)
      return replyToPullRequestDiscussion(
        deps.exec,
        cwd,
        pr,
        target.gitlab,
        target.env,
        request.threadId,
        request.body,
      )
    },

    async resolvePullRequestDiscussion(projectPath, request) {
      const { cwd, target, pr } = await mergeTarget(projectPath, request.url)
      await requireThreadOf(cwd, target, pr, request.threadId)
      return resolvePullRequestDiscussion(
        deps.exec,
        cwd,
        pr,
        target.gitlab,
        target.env,
        request.threadId,
        request.resolved,
      )
    },
  }
}
