// Merges the checked out branch's pull request with gh or glab, as the user saw it. Nothing here
// asks for a protection rule to be bypassed, and a merge is never sent twice.

import {
  isPullRequestReadyToMerge,
  type GitLabRepository,
  type MergeBlocker,
  type MergeFailure,
  type MergeMethod,
  type MergeOptions,
  type PullRequest,
} from '@shared/git'
import { HostError } from '../errors'
import { t } from '../i18n'
import { failureText, GH_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import { mapPullRequest, viewArgs } from './github'
import { gitlabEnvForRemote, isProjectOf, mapMergeRequest, parseMergeRequestUrl } from './gitlab'

export const MERGE_TIMEOUT_MS = 60_000
/** The platforms work out whether a request can merge only once asked, so it is asked again. */
export const MERGE_RECHECK_MS = 1_500
const MERGE_RECHECKS = 2

type Json = Record<string, unknown>

/** The pull request to merge, always in the repository `pr` names. */
export interface MergeTarget {
  pr: Pick<PullRequest, 'url' | 'owner' | 'repo' | 'number'>
  /** The branch's remote on GitLab, which tells only the server: the project may be another one. */
  gitlab: GitLabRepository | null
  env: NodeJS.ProcessEnv
}

/** What the user confirmed. */
export interface MergeRequest {
  url: string
  headOid: string
  base: string
  method: MergeMethod
  /** When true, deletes the remote head branch after the merge completes. */
  deleteBranch?: boolean
}

export interface MergeHeadDeletionGuard {
  /** Repository's default branch name when known, so it is never deleted. */
  defaultBranch: string | null
  /** True when branch protection or a deletion ruleset protects the head branch. */
  headProtected: boolean
  /** True when the PR/MR head lives in another repository (fork). */
  crossRepository: boolean
}

export interface MergeSnapshot {
  pr: PullRequest
  options: MergeOptions
  /** Host-side guard for optional post-merge head-branch deletion. */
  deletion?: MergeHeadDeletionGuard
}

/** Refused or failed; `pr` is what the pull request is now, when that was read. */
export type MergeOutcome =
  { ok: true; pr: PullRequest } | { ok: false; error: HostError; pr: PullRequest | null }

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function objectOf(value: unknown): Json {
  return isObject(value) ? value : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function jsonOf(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown
  } catch {
    return null
  }
}

const succeeded = (result: ExecResult): boolean => result.failure === null && result.code === 0

/** The platform's own words for a failure, which gh and glab print as JSON to stdout. */
function reasonOf(result: ExecResult): string {
  const body = objectOf(jsonOf(result.stdout))
  for (const value of [body.message, body.error]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  }
  return failureText(result)
}

function statusOf(result: ExecResult): number | null {
  const match = /\(HTTP (\d{3})\)/.exec(result.stderr)
  return match ? Number(match[1]) : null
}

function mergeError(
  code: HostError['code'],
  message: string,
  data: MergeFailure,
): { ok: false; error: HostError } {
  return { ok: false, error: new HostError(code, message, data) }
}

async function readJson(
  exec: Exec,
  cwd: string,
  file: 'gh' | 'glab',
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<unknown> {
  const result = await exec(file, args, { cwd, timeoutMs: GH_TIMEOUT_MS, ...(env ? { env } : {}) })
  if (!succeeded(result)) throw new HostError('unavailable', reasonOf(result))
  const json = jsonOf(result.stdout)
  if (json === null) {
    throw new HostError(
      'unavailable',
      t(file === 'gh' ? 'git.failure.ghNotJson' : 'git.failure.glabNotJson'),
    )
  }
  return json
}

/** `host/owner/repo!5`, or with `#` on GitHub. */
function requestName(pr: MergeTarget['pr']): string {
  const mr = parseMergeRequestUrl(pr.url)
  const { owner, repo } = mr ?? pr
  return `${URL.parse(pr.url)?.host ?? ''}/${owner}/${repo}${mr ? '!' : '#'}${pr.number}`
}

const isTarget = (pr: PullRequest, target: MergeTarget): boolean =>
  pr.url === target.pr.url && pr.number === target.pr.number

/** Refuses an answer about a request in another repository, on another server or of another number. */
function requireTarget(pr: PullRequest, target: MergeTarget): void {
  if (isTarget(pr, target)) return
  const names = { found: requestName(pr), expected: requestName(target.pr) }
  const data: MergeFailure = { reason: 'stale' }
  throw new HostError('conflict', t('git.merge.otherRequest', names), data)
}

/** What keeps `pr` from merging, going by what every pull request shows. */
function commonBlocker(pr: PullRequest): MergeBlocker | null {
  if (pr.state === 'merged' || pr.state === 'closed') return 'notOpen'
  if (pr.state === 'draft') return 'draft'
  if (pr.mergeable === 'conflicting') return 'conflicts'
  if (pr.checks.state === 'failing') return 'checksFailed'
  if (pr.checks.state === 'pending') return 'checksPending'
  if (pr.review === 'changes_requested') return 'changesRequested'
  if (pr.review === 'review_required') return 'reviewRequired'
  return null
}

/** The blocker left once the platform's own reasons are ruled out. */
function remainingBlocker(pr: PullRequest, methods: readonly MergeMethod[]): MergeBlocker | null {
  if (pr.mergeable === 'blocked') return 'blocked'
  if (pr.checks.unknown) return 'checksUnknown'
  if (!isPullRequestReadyToMerge(pr) || !pr.headOid) return 'unknown'
  return methods.length === 0 ? 'methods' : null
}

function optionsOf(
  pr: PullRequest,
  methods: MergeMethod[],
  preferred: MergeMethod | null,
  blocker: MergeBlocker | null,
): MergeOptions {
  return {
    url: pr.url,
    headOid: pr.headOid ?? null,
    base: pr.base,
    methods,
    defaultMethod: preferred && methods.includes(preferred) ? preferred : (methods[0] ?? null),
    blocker,
  }
}

// GitHub

const MERGE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    viewerPermission viewerDefaultMergeMethod
    pullRequest(number: $number) {
      headRefOid mergeStateStatus isInMergeQueue isMergeQueueEnabled
      headRef {
        branchProtectionRule { id }
        rules(first: 25) { nodes { type } }
      }
      baseRef {
        rules(first: 100) {
          nodes {
            type
            parameters { ... on PullRequestParameters { allowedMergeMethods } }
          }
        }
        branchProtectionRule { requiresLinearHistory }
      }
    }
  }
}`

const GITHUB_WRITERS = new Set(['WRITE', 'MAINTAIN', 'ADMIN'])

function githubMethods(repository: Json, baseRef: Json): MergeMethod[] {
  const rules = objectOf(baseRef.rules).nodes
  let allowed = new Set<string>([
    ...(repository.squashMergeAllowed === true ? ['squash'] : []),
    ...(repository.mergeCommitAllowed === true ? ['merge'] : []),
    ...(repository.rebaseMergeAllowed === true ? ['rebase'] : []),
  ])
  let linear = objectOf(baseRef.branchProtectionRule).requiresLinearHistory === true
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!isObject(rule)) continue
    if (rule.type === 'REQUIRED_LINEAR_HISTORY') linear = true
    const methods = objectOf(rule.parameters).allowedMergeMethods
    if (!Array.isArray(methods)) continue
    const named = new Set(methods.map((method) => text(method).toLowerCase()))
    allowed = new Set([...allowed].filter((method) => named.has(method)))
  }
  if (linear) allowed.delete('merge')
  return (['squash', 'merge', 'rebase'] as const).filter((method) => allowed.has(method))
}

async function readGithub(exec: Exec, cwd: string, target: MergeTarget): Promise<MergeSnapshot> {
  const { owner, repo, number, url } = target.pr
  const [view, answer] = await Promise.all([
    readJson(exec, cwd, 'gh', viewArgs(url)),
    readJson(exec, cwd, 'gh', [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
      `query=${MERGE_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
    ]),
  ])
  const pr = mapPullRequest(view)
  const repository = objectOf(objectOf(objectOf(answer).data).repository)
  const pull = objectOf(repository.pullRequest)
  const methods = githubMethods(repository, objectOf(pull.baseRef))
  const blocker =
    commonBlocker(pr) ??
    (pull.isInMergeQueue === true ? 'queued' : null) ??
    (!GITHUB_WRITERS.has(text(repository.viewerPermission)) ? 'permission' : null) ??
    (pull.isMergeQueueEnabled === true ? 'queue' : null) ??
    (pull.mergeStateStatus === 'BEHIND' ? 'behind' : null) ??
    // Read apart, the two answers may stand on either side of a push.
    (pull.headRefOid !== pr.headOid ? 'unknown' : null) ??
    remainingBlocker(pr, methods)
  const preferred = text(repository.viewerDefaultMergeMethod).toLowerCase() as MergeMethod
  const defaultBranch = text(objectOf(repository.defaultBranchRef).name) || null
  const headRef = isObject(pull.headRef) ? pull.headRef : null
  const headRules = Array.isArray(objectOf(headRef?.rules).nodes)
    ? (objectOf(headRef?.rules).nodes as unknown[])
    : []
  const headProtected =
    headRef !== null &&
    (isObject(headRef.branchProtectionRule) ||
      headRules.some((r) => isObject(r) && text(r.type) === 'DELETION'))
  return {
    pr,
    options: optionsOf(pr, methods, preferred, blocker),
    deletion: { defaultBranch, headProtected, crossRepository: pr.crossRepository === true },
  }
}

function githubMergeArgs(target: MergeTarget, request: MergeRequest): string[] {
  const { owner, repo, number } = target.pr
  return [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'PUT',
    `repos/${owner}/${repo}/pulls/${number}/merge`,
    '-f',
    `merge_method=${request.method}`,
    '-f',
    `sha=${request.headOid}`,
  ]
}

function safeHeadBranchSegments(branch: string): string[] | null {
  if (!branch || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) {
    return null
  }
  // eslint-disable-next-line no-control-regex
  if (branch.includes('..') || /[\x00-\x20\x7f\\]/.test(branch)) return null
  const segments = branch.split('/')
  return segments.every((s) => s.length > 0 && s !== '.' && s !== '..') ? segments : null
}

function canDeleteHeadBranch(pr: PullRequest, guard?: MergeHeadDeletionGuard): boolean {
  if (!pr.head || pr.head === pr.base) return false
  if (pr.crossRepository === true || guard?.crossRepository === true) return false
  if (!guard?.defaultBranch || pr.head === guard.defaultBranch) return false
  if (guard.headProtected) return false
  return safeHeadBranchSegments(pr.head) !== null
}

/** Best-effort deletion of this PR's own remote head branch on GitHub after a confirmed merge. */
async function deleteGithubHeadBranch(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  pr: PullRequest,
  guard?: MergeHeadDeletionGuard,
): Promise<void> {
  if (!canDeleteHeadBranch(pr, guard)) return
  const segments = safeHeadBranchSegments(pr.head)
  if (!segments) return
  const { owner, repo } = target.pr
  const refPath = segments.map(encodeURIComponent).join('/')
  await exec(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      '--method',
      'DELETE',
      `repos/${owner}/${repo}/git/refs/heads/${refPath}`,
    ],
    { cwd, timeoutMs: GH_TIMEOUT_MS },
  ).catch(() => {})
}

// GitLab

const GITLAB_BLOCKERS: Partial<Record<string, MergeBlocker>> = {
  discussions_not_resolved: 'discussions',
  need_rebase: 'behind',
}

function gitlabProject({ pr }: MergeTarget): string {
  return `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}`
}

function gitlabPath(target: MergeTarget): string {
  return `${gitlabProject(target)}/merge_requests/${target.pr.number}`
}

async function readGitlabRequest(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  gitlab: GitLabRepository,
): Promise<{ raw: Json; pr: PullRequest }> {
  const env = gitlabEnvForRemote(gitlab, target.env)
  const raw = objectOf(await readJson(exec, cwd, 'glab', ['api', gitlabPath(target)], env))
  return { raw, pr: mapMergeRequest(raw, gitlab) }
}

const TRAIN_STATES = new Set(['idle', 'fresh', 'stale', 'merging'])

/** Whether the merge request is on its project's merge train; GitLab answers 404 for one never on it. */
async function isOnMergeTrain(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  gitlab: GitLabRepository,
): Promise<boolean> {
  const path = `${gitlabProject(target)}/merge_trains/merge_requests/${target.pr.number}`
  const env = gitlabEnvForRemote(gitlab, target.env)
  const result = await exec('glab', ['api', path], { cwd, timeoutMs: GH_TIMEOUT_MS, env })
  return succeeded(result) && TRAIN_STATES.has(text(objectOf(jsonOf(result.stdout)).status))
}

async function readGitlab(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  gitlab: GitLabRepository,
): Promise<MergeSnapshot> {
  const env = gitlabEnvForRemote(gitlab, target.env)
  const [{ raw, pr }, answer] = await Promise.all([
    readGitlabRequest(exec, cwd, target, gitlab),
    readJson(exec, cwd, 'glab', ['api', gitlabProject(target)], env),
  ])
  const project = objectOf(answer)
  // A project merges one way, with or without squashing first; `ff` leaves no merge commit.
  const own: MergeMethod = project.merge_method === 'ff' ? 'rebase' : 'merge'
  const squash = text(project.squash_option)
  const methods: MergeMethod[] =
    squash === 'never' ? [own] : squash === 'always' ? ['squash'] : ['squash', own]
  const squashes = (raw.squash_on_merge ?? raw.squash) === true
  const trains = project.merge_trains_enabled === true
  const common = commonBlocker(pr)
  const queued = common === null && trains && (await isOnMergeTrain(exec, cwd, target, gitlab))
  const blocker =
    common ??
    (queued ? 'queued' : null) ??
    GITLAB_BLOCKERS[text(raw.detailed_merge_status)] ??
    (objectOf(raw.user).can_merge === false ? 'permission' : null) ??
    (trains ? 'queue' : null) ??
    remainingBlocker(pr, methods)
  const defaultBranch = text(project.default_branch) || null
  const [sourceProjectId, targetProjectId] = [raw.source_project_id, raw.target_project_id]
  const crossRepository =
    pr.crossRepository === true ||
    !isProjectOf(gitlab, pr) ||
    (typeof sourceProjectId === 'number' &&
      typeof targetProjectId === 'number' &&
      sourceProjectId !== targetProjectId)
  return {
    pr,
    options: optionsOf(pr, methods, squashes ? 'squash' : own, blocker),
    deletion: { defaultBranch, headProtected: false, crossRepository },
  }
}

/** Confirms on GitLab that the MR's source branch is neither default nor protected before deletion. */
async function canDeleteGitlabHeadBranch(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  gitlab: GitLabRepository,
  pr: PullRequest,
  guard?: MergeHeadDeletionGuard,
): Promise<boolean> {
  if (!canDeleteHeadBranch(pr, guard)) return false
  const env = gitlabEnvForRemote(gitlab, target.env)
  const branchPath = `${gitlabProject(target)}/repository/branches/${encodeURIComponent(pr.head)}`
  const res = await exec('glab', ['api', branchPath], { cwd, timeoutMs: GH_TIMEOUT_MS, env })
  if (!succeeded(res)) return false
  const branch = objectOf(jsonOf(res.stdout))
  return branch.protected === false && branch.default !== true
}

function gitlabMergeArgs(
  target: MergeTarget,
  request: MergeRequest,
  deleteBranch: boolean | undefined,
): string[] {
  // The source branch is left to the merge request's own setting when unnamed.
  return [
    'api',
    '--method',
    'PUT',
    `${gitlabPath(target)}/merge`,
    '-f',
    `sha=${request.headOid}`,
    '-F',
    `squash=${request.method === 'squash'}`,
    ...(deleteBranch !== undefined ? ['-F', `should_remove_source_branch=${deleteBranch}`] : []),
  ]
}

// Both

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The pull request and how it can merge, read now; throws a HostError when it cannot be read. */
export async function readMergeSnapshot(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  recheckMs = MERGE_RECHECK_MS,
): Promise<MergeSnapshot> {
  const read = async (): Promise<MergeSnapshot> => {
    const found = target.gitlab
      ? await readGitlab(exec, cwd, target, target.gitlab)
      : await readGithub(exec, cwd, target)
    requireTarget(found.pr, target)
    return found
  }
  let snapshot = await read()
  for (let i = 0; i < MERGE_RECHECKS && snapshot.options.blocker === 'unknown'; i++) {
    await delay(recheckMs)
    snapshot = await read()
  }
  return snapshot
}

async function readAgain(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
): Promise<PullRequest | null> {
  try {
    const pr = target.gitlab
      ? (await readGitlabRequest(exec, cwd, target, target.gitlab)).pr
      : mapPullRequest(await readJson(exec, cwd, 'gh', viewArgs(target.pr.url)))
    return isTarget(pr, target) ? pr : null
  } catch {
    return null
  }
}

function failedMerge(result: ExecResult): { ok: false; error: HostError } {
  const status = statusOf(result)
  const reason = reasonOf(result)
  // Both platforms answer this when the head is no longer the commit the merge names.
  if (status === 409) return mergeError('conflict', t('git.merge.newCommits'), { reason: 'stale' })
  // GitLab answers 401 to a signed-in account that may not merge.
  if (status === 401 || status === 403 || status === 404) {
    return mergeError('git_error', t('git.merge.permission', { reason }), { reason: 'permission' })
  }
  if (status !== null && status >= 400 && status < 500) {
    return mergeError('git_error', reason, { reason: 'rejected' })
  }
  return mergeError('git_error', t('git.merge.unconfirmed'), { reason: 'unconfirmed' })
}

/** Merges the target if it is still what `request` names and nothing blocks it. */
export async function mergePullRequest(
  exec: Exec,
  cwd: string,
  target: MergeTarget,
  request: MergeRequest,
  recheckMs = MERGE_RECHECK_MS,
): Promise<MergeOutcome> {
  const { pr, options, deletion } = await readMergeSnapshot(exec, cwd, target, recheckMs)
  if (pr.state === 'merged' && pr.url === request.url) return { ok: true, pr }
  if (pr.url === request.url && pr.headOid && pr.headOid !== request.headOid) {
    return { ...mergeError('conflict', t('git.merge.newCommits'), { reason: 'stale' }), pr }
  }
  if (pr.url !== request.url || pr.headOid !== request.headOid || pr.base !== request.base) {
    return { ...mergeError('conflict', t('git.merge.stale'), { reason: 'stale' }), pr }
  }
  if (options.blocker) {
    const data: MergeFailure = { reason: 'blocked', blocker: options.blocker }
    return { ...mergeError('conflict', t('git.merge.blocked'), data), pr }
  }
  if (!options.methods.includes(request.method)) {
    return { ...mergeError('conflict', t('git.merge.method'), { reason: 'method' }), pr }
  }

  let gitlabDelete: boolean | undefined = request.deleteBranch
  if (target.gitlab && request.deleteBranch === true) {
    gitlabDelete = await canDeleteGitlabHeadBranch(exec, cwd, target, target.gitlab, pr, deletion)
  }

  const result = target.gitlab
    ? await exec('glab', gitlabMergeArgs(target, request, gitlabDelete), {
        cwd,
        timeoutMs: MERGE_TIMEOUT_MS,
        env: gitlabEnvForRemote(target.gitlab, target.env),
      })
    : await exec('gh', githubMergeArgs(target, request), { cwd, timeoutMs: MERGE_TIMEOUT_MS })
  const body = objectOf(jsonOf(result.stdout))
  if (succeeded(result) && (body.merged === true || body.state === 'merged')) {
    if (!target.gitlab && request.deleteBranch === true) {
      await deleteGithubHeadBranch(exec, cwd, target, pr, deletion)
    }
    return { ok: true, pr: { ...pr, state: 'merged', mergedAt: Date.now() } }
  }
  // It may have merged all the same, so the platform is asked and the merge is not sent again.
  const after = await readAgain(exec, cwd, target)
  if (after?.state === 'merged') {
    if (!target.gitlab && request.deleteBranch === true) {
      await deleteGithubHeadBranch(exec, cwd, target, pr, deletion)
    }
    return { ok: true, pr: after }
  }
  return { ...failedMerge(result), pr: after }
}
