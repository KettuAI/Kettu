// What a pull request's tab shows beyond its conversation: the files it changes, the review threads
// on their lines, and the checks and workflow runs of its latest commit. Read-only, for any pull
// request on github.com, with the address's parts checked and passed as variables or path parts of
// digits and names alone.

import { GITHUB_LOGIN, isRepositoryName, type ChangeStatus } from '@shared/git'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import {
  MAX_REFERENCE_NUMBER,
  MAX_REFERENCE_PATCH_CHARS,
  REFERENCE_PULL_CHECKS,
  REFERENCE_WORKFLOW_RUNS,
  type ReferenceCheck,
  type ReferenceCheckPhase,
  type ReferenceChecksState,
  type ReferencePullChecks,
  type ReferencePullFile,
} from '@shared/git-thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import { httpsUrl, summarizeChecks } from './github'

/** A pull request the user asked about, checked part by part. */
export interface PullTarget {
  owner: string
  repo: string
  number: number
}

/** Files GitHub lists on a page. */
export const PULL_FILES_PAGE = 100

export type Json = Record<string, unknown>

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function timeOf(value: unknown): number | null {
  const time = Date.parse(text(value))
  return Number.isNaN(time) || time <= 0 ? null : time
}

/** Refuses an owner, repository or number that could not name a GitHub issue or pull request. */
export function assertPull(target: PullTarget): void {
  if (
    !GITHUB_LOGIN.test(target.owner) ||
    !isRepositoryName(target.repo) ||
    !Number.isSafeInteger(target.number) ||
    target.number < 1 ||
    target.number > MAX_REFERENCE_NUMBER
  ) {
    throw new HostError('invalid_params', t('git.notIssueUrl'))
  }
}

/** Arguments of `gh api` for one page of the files a pull request changes. */
export function pullFilesArgs(target: PullTarget, page: number): string[] {
  assertPull(target)
  if (!Number.isSafeInteger(page) || page < 1 || page > 30) {
    throw new HostError('invalid_params', 'page is out of range')
  }
  return [
    'api',
    '--hostname',
    'github.com',
    `repos/${target.owner}/${target.repo}/pulls/${target.number}/files?per_page=${PULL_FILES_PAGE}&page=${page}`,
  ]
}

// A commit's full or SHA-256 object name, the only thing that goes into a workflow runs address.
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Arguments of `gh api` for the workflow runs of a pull request's head commit, which list a run
 * that waits for approval and so has no checks yet.
 */
export function workflowRunsArgs(target: PullTarget, headOid: string): string[] {
  assertPull(target)
  if (!COMMIT.test(headOid)) throw new HostError('invalid_params', 'headOid is not a commit')
  return [
    'api',
    '--hostname',
    'github.com',
    `repos/${target.owner}/${target.repo}/actions/runs?head_sha=${headOid}&per_page=${REFERENCE_WORKFLOW_RUNS}`,
  ]
}

const CHECKS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: ${REFERENCE_PULL_CHECKS}) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion startedAt completedAt detailsUrl
                    checkSuite { workflowRun { databaseId workflow { name } } }
                  }
                  ... on StatusContext { context state targetUrl createdAt description }
                }
              }
            }
          }
        }
      }
    }
  }
}`

/** Arguments of `gh api graphql` for `query` about the issue or pull request `target` names. */
export function graphqlArgs(query: string, target: PullTarget): string[] {
  assertPull(target)
  // -f keeps owner and repo strings even when they look like numbers; -F makes the number an Int.
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${query}`,
    '-f',
    `owner=${target.owner}`,
    '-f',
    `repo=${target.repo}`,
    '-F',
    `number=${target.number}`,
  ]
}

/** Arguments of `gh api graphql` for the checks of a pull request's latest commit. */
export function pullChecksArgs(target: PullTarget): string[] {
  return graphqlArgs(CHECKS_QUERY, target)
}

function statusOf(value: string): ChangeStatus {
  switch (value.toLowerCase()) {
    case 'added':
      return 'added'
    case 'removed':
      return 'deleted'
    case 'renamed':
      return 'renamed'
    case 'copied':
      return 'copied'
    default:
      return 'modified'
  }
}

// A path GitHub gave, as a relative path with no control characters, or null.
function pathOf(value: unknown): string | null {
  const path = text(value)
  // eslint-disable-next-line no-control-regex
  if (!path || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) return null
  if (path.startsWith('/') || path.split('/').includes('..')) return null
  return path
}

/** Maps one page of `pulls/{n}/files`; anything that is not a file is skipped. */
export function mapPullFiles(raw: unknown): ReferencePullFile[] {
  if (!Array.isArray(raw)) throw new HostError('git_error', t('git.failure.ghNotJson'))
  const files: ReferencePullFile[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const path = pathOf(item.filename)
    if (!path) continue
    const patch = text(item.patch).replace(/\0/g, '')
    files.push({
      path,
      oldPath: pathOf(item.previous_filename),
      status: statusOf(text(item.status)),
      additions: countOf(item.additions),
      deletions: countOf(item.deletions),
      patch: patch && patch.length <= MAX_REFERENCE_PATCH_CHARS ? patch : null,
      sha: /^[0-9a-f]{40,64}$/.test(text(item.sha)) ? text(item.sha) : null,
    })
  }
  return files
}

/**
 * Review threads as the tab shows them: answered from it where GitHub lets the viewer, never
 * resolved or reopened. A host before replies sends every thread with none allowed.
 */
export function replyOnlyThreads(
  threads: readonly PullRequestDiscussionThread[],
): PullRequestDiscussionThread[] {
  return threads.map((thread) => ({ ...thread, canResolve: false, canUnresolve: false }))
}

const PHASE_ORDER: Record<ReferenceCheckPhase, number> = {
  failed: 0,
  approval: 1,
  running: 2,
  queued: 3,
  passed: 4,
  skipped: 5,
}

// Where a check run or a status stands, from GraphQL's upper-case words.
function checkPhase(item: Json): ReferenceCheckPhase {
  if (item.__typename === 'StatusContext') {
    switch (text(item.state).toUpperCase()) {
      case 'SUCCESS':
        return 'passed'
      case 'FAILURE':
      case 'ERROR':
        return 'failed'
      default:
        return 'running'
    }
  }
  return runPhase(text(item.status), text(item.conclusion))
}

// GraphQL's check runs and REST's workflow runs share these words, in upper and lower case.
function runPhase(rawStatus: string, rawConclusion: string): ReferenceCheckPhase {
  const status = rawStatus.toUpperCase()
  const conclusion = rawConclusion.toUpperCase()
  if (conclusion === 'ACTION_REQUIRED' || status === 'ACTION_REQUIRED' || status === 'WAITING') {
    return 'approval'
  }
  if (status === 'IN_PROGRESS') return 'running'
  if (status === 'QUEUED' || status === 'REQUESTED' || status === 'PENDING') return 'queued'
  if (status !== 'COMPLETED') return 'running'
  switch (conclusion) {
    case 'SUCCESS':
    case 'NEUTRAL':
      return 'passed'
    case 'SKIPPED':
      return 'skipped'
    case '':
      return 'running'
    default:
      // FAILURE, TIMED_OUT, CANCELLED, STARTUP_FAILURE, STALE
      return 'failed'
  }
}

function sortChecks(runs: ReferenceCheck[]): ReferenceCheck[] {
  return runs.sort(
    (a, b) => PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase] || a.name.localeCompare(b.name, 'en'),
  )
}

/** How a commit's checks sum up: any failure fails, else anything unfinished is pending. */
export function checksStateOfRuns(runs: readonly ReferenceCheck[]): ReferenceChecksState {
  if (runs.length === 0) return 'none'
  if (runs.some((run) => run.phase === 'failed')) return 'failing'
  if (
    runs.some(
      (run) => run.phase === 'approval' || run.phase === 'running' || run.phase === 'queued',
    )
  )
    return 'pending'
  return 'passing'
}

const STATE_ORDER: Record<ReferenceChecksState, number> = {
  failing: 0,
  pending: 1,
  passing: 2,
  none: 3,
}

function worse(a: ReferenceChecksState, b: ReferenceChecksState): ReferenceChecksState {
  return STATE_ORDER[a] <= STATE_ORDER[b] ? a : b
}

/**
 * The checks of a pull request's head commit, and the workflow runs their jobs belong to, each with
 * the worst phase among its jobs listed.
 */
export interface ReadChecks {
  checks: ReferencePullChecks
  runIds: ReadonlyMap<number, ReferenceCheckPhase>
}

/** Maps the answer to the checks query. */
export function readPullChecks(raw: unknown): ReadChecks {
  if (isObject(raw) && Array.isArray(raw.errors) && raw.errors.length > 0) {
    const first: unknown = raw.errors[0]
    const message = (isObject(first) && text(first.message).trim()) || t('git.failure.ghNotJson')
    throw new HostError('git_error', message.slice(0, 500), { reason: 'unreadable' })
  }
  const data = isObject(raw) && isObject(raw.data) ? raw.data : null
  const repository = data && isObject(data.repository) ? data.repository : null
  const pull = repository && isObject(repository.pullRequest) ? repository.pullRequest : null
  if (!pull) throw new HostError('git_error', t('git.noIssue'), { reason: 'unreadable' })
  const commits = isObject(pull.commits) && Array.isArray(pull.commits.nodes) ? pull.commits : null
  const node: unknown = commits ? (commits.nodes as unknown[]).at(-1) : null
  const commit = isObject(node) && isObject(node.commit) ? node.commit : null
  const rollup = commit && isObject(commit.statusCheckRollup) ? commit.statusCheckRollup : null
  const contexts = rollup && isObject(rollup.contexts) ? rollup.contexts : null
  const nodes = contexts && Array.isArray(contexts.nodes) ? contexts.nodes : []
  const info = contexts && isObject(contexts.pageInfo) ? contexts.pageInfo : null
  const runs: ReferenceCheck[] = []
  const runIds = new Map<number, ReferenceCheckPhase>()
  for (const each of nodes) {
    if (!isObject(each)) continue
    // The check's workflow, as `gh pr view` names it, so a run reads "workflow / job".
    const suite = isObject(each.checkSuite) ? each.checkSuite : null
    const run = suite && isObject(suite.workflowRun) ? suite.workflowRun : null
    const workflow = run && isObject(run.workflow) ? text(run.workflow.name) : ''
    const named = workflow ? { ...each, workflowName: workflow } : each
    // The shared reading of a check gives its name, link, times and a status's description.
    const read = summarizeChecks([named]).runs[0]
    if (!read) continue
    // The job's own name, with its workflow's kept apart for the view to set before it.
    const prefix = `${workflow} / `
    const phase = checkPhase(each)
    const runId = run && Number.isSafeInteger(run.databaseId) ? (run.databaseId as number) : null
    if (runId !== null) {
      const before = runIds.get(runId)
      if (before === undefined || PHASE_ORDER[phase] < PHASE_ORDER[before]) {
        runIds.set(runId, phase)
      }
    }
    runs.push({
      name: workflow && read.name.startsWith(prefix) ? read.name.slice(prefix.length) : read.name,
      phase,
      workflow: workflow || null,
      url: read.url,
      startedAt: read.startedAt,
      completedAt: read.completedAt,
      ...(read.summary ? { summary: read.summary } : {}),
      ...(runId !== null ? { runId } : {}),
    })
  }
  const oid = text(pull.headRefOid)
  sortChecks(runs)
  // GitHub's own sum covers the checks past the first page too.
  const state = worse(checksStateOf(rollup?.state), checksStateOfRuns(runs))
  const checks: ReferencePullChecks = {
    headOid: COMMIT.test(oid) ? oid : null,
    state,
    runs,
    truncated: info?.hasNextPage === true,
  }
  return { checks, runIds }
}

/** Maps the answer to the checks query, without the runs its jobs belong to. */
export function mapPullChecks(raw: unknown): ReferencePullChecks {
  return readPullChecks(raw).checks
}

/**
 * Adds the workflow runs of the head commit whose jobs the checks do not show: one waiting for a
 * maintainer's approval, which starts no job until then, one whose jobs have not started, and one
 * that failed before any job ran. The newest run of each workflow and event counts, as GitHub lists
 * them newest first.
 */
export function withWorkflowRuns(read: ReadChecks, raw: unknown): ReferencePullChecks {
  const { checks, runIds } = read
  const list = isObject(raw) && Array.isArray(raw.workflow_runs) ? raw.workflow_runs : null
  if (!list) return { ...checks, workflowsUnread: true }
  const page = list.slice(0, REFERENCE_WORKFLOW_RUNS)
  // What tells two runs of one workflow apart, by run id, for every run read, whatever its state.
  const facts = new Map<number, { event?: string; runNumber?: number }>()
  for (const item of page) {
    if (!isObject(item) || !Number.isSafeInteger(item.id)) continue
    facts.set(item.id as number, runFacts(item))
  }
  const seen = new Set<string>()
  const added: ReferenceCheck[] = []
  for (const item of page) {
    if (!isObject(item) || !Number.isSafeInteger(item.id)) continue
    const name = text(item.name).trim().slice(0, 200)
    if (!name) continue
    const workflow = Number.isSafeInteger(item.workflow_id) ? `id:${item.workflow_id}` : name
    const key = `${workflow}\0${text(item.event)}`
    if (seen.has(key)) continue
    seen.add(key)
    const phase = runPhase(text(item.status), text(item.conclusion))
    if (phase === 'passed' || phase === 'skipped') continue
    // A run whose jobs listed already say as much, or worse, shows there; one still running whose
    // listed jobs all passed shows as the run, since jobs of it are yet to come.
    const jobs = runIds.get(item.id as number)
    if (jobs !== undefined && PHASE_ORDER[jobs] <= PHASE_ORDER[phase]) continue
    added.push({
      name,
      phase,
      workflow: name,
      url: httpsUrl(item.html_url),
      startedAt: timeOf(item.run_started_at) ?? timeOf(item.created_at),
      completedAt: phase === 'failed' ? timeOf(item.updated_at) : null,
      run: true,
      runId: item.id as number,
      ...facts.get(item.id as number),
    })
  }
  // GitHub counts every run of the commit; more than one page of them leaves some unread.
  const count = (raw as Json).total_count
  const total = typeof count === 'number' ? count : list.length
  const more = total > REFERENCE_WORKFLOW_RUNS ? { workflowsTruncated: true } : null
  // The jobs listed learn their run's event and number too, passed ones included.
  let told = false
  const jobs = checks.runs.map((job) => {
    const known = job.runId !== undefined ? facts.get(job.runId) : undefined
    if (!known || (known.event === undefined && known.runNumber === undefined)) return job
    told = true
    return { ...job, ...known }
  })
  const listed = told ? { runs: jobs } : null
  if (added.length === 0) return more || listed ? { ...checks, ...more, ...listed } : checks
  const runs = sortChecks([...jobs, ...added])
  return { ...checks, ...more, runs, state: worse(checks.state, checksStateOfRuns(added)) }
}

/** A run's event and number, as the REST list gives them, each only when it is plain. */
function runFacts(item: Json): { event?: string; runNumber?: number } {
  const event = text(item.event).trim()
  const number = item.run_number
  return {
    ...(/^[a-z_]{1,64}$/.test(event) ? { event } : {}),
    ...(Number.isSafeInteger(number) && (number as number) > 0
      ? { runNumber: number as number }
      : {}),
  }
}

/** How GitHub sums a commit's checks, from `statusCheckRollup.state`. */
export function checksStateOf(value: unknown): ReferenceChecksState {
  switch (text(value).toUpperCase()) {
    case 'SUCCESS':
      return 'passing'
    case 'FAILURE':
    case 'ERROR':
      return 'failing'
    case 'PENDING':
    case 'EXPECTED':
      return 'pending'
    default:
      return 'none'
  }
}
