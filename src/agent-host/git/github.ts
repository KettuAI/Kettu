// What the GitHub CLI is asked for, and how its JSON maps to Kettu's pull request model.

import type {
  AutoFixFailedCheckLog,
  AutoFixFailureKind,
  AutoFixReviewComment,
  AutoFixReviewEntry,
  AutoFixReviewThread,
} from '@shared/autofix'
import {
  GITHUB_ISSUE_URL,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  GITHUB_STACK_URL,
  githubReferenceOf,
  isRepositoryName,
  type CheckRun,
  type Issue,
  type IssueLabel,
  type IssueState,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestReviewer,
  type PullRequestReviewerVerdict,
  type PullRequestStack,
  type PullRequestStackItem,
  type PullRequestStackState,
  type PullRequestState,
  type RepositoryReferenceItem,
} from '@shared/git'
import { LocalizedError } from '../localized-error'
import type { BranchPullRequest } from './api'

const PULL_REQUEST_FIELDS =
  'number,title,state,isDraft,isCrossRepository,url,headRefName,baseRefName,headRefOid,reviewDecision,reviewRequests,latestReviews,mergeStateStatus,statusCheckRollup,updatedAt,author,createdAt,mergedAt,closedAt,additions,deletions,changedFiles'

/** Arguments of `gh pr view` for the current branch, or for one pull request URL. */
export function viewArgs(url?: string): string[] {
  return ['pr', 'view', ...(url ? [url] : []), '--json', PULL_REQUEST_FIELDS]
}

/** Arguments of `gh pr view` for `head` in the repository `repo` names, as `--repo` takes it. */
export function viewHeadArgs(repo: string, head: string): string[] {
  return ['pr', 'view', `--repo=${repo}`, '--json', PULL_REQUEST_FIELDS, '--', head]
}

/** Arguments of `gh pr list` for the repository `repo` names, as `--repo` takes it. */
export function listArgs(repo: string): string[] {
  return [
    'pr',
    'list',
    `--repo=${repo}`,
    '--state',
    'all',
    '--limit',
    '50',
    '--json',
    'number,title,state,isDraft,url,headRefName,headRepositoryOwner,statusCheckRollup',
  ]
}

export const AUTH_STATUS_ARGS = ['auth', 'status', '--hostname', 'github.com']
export const AUTH_STATUS_JSON_ARGS = [...AUTH_STATUS_ARGS, '--json', 'hosts']
export const AUTH_TOKEN_ARGS = ['auth', 'token', '--hostname', 'github.com', '--no-refresh']

/** Arguments of `gh api` for a user, whose `avatar_url` the pull request card shows. */
export function userArgs(login: string): string[] {
  return ['api', '--hostname', 'github.com', `users/${login}`]
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function pullRequestState(json: Json): PullRequestState {
  switch (text(json.state).toUpperCase()) {
    case 'MERGED':
      return 'merged'
    case 'CLOSED':
      return 'closed'
    default:
      return json.isDraft === true ? 'draft' : 'open'
  }
}

type CheckOutcome = 'passed' | 'failed' | 'pending'

// CheckRun entries carry `status` and `conclusion`; StatusContext entries carry `state`.
function checkOutcome(item: Json): CheckOutcome {
  if (item.__typename === 'StatusContext' || (!('status' in item) && 'state' in item)) {
    switch (text(item.state).toUpperCase()) {
      case 'SUCCESS':
        return 'passed'
      case 'FAILURE':
      case 'ERROR':
        return 'failed'
      default:
        return 'pending'
    }
  }
  if (text(item.status).toUpperCase() !== 'COMPLETED') return 'pending'
  switch (text(item.conclusion).toUpperCase()) {
    case 'SUCCESS':
    case 'NEUTRAL':
    case 'SKIPPED':
      return 'passed'
    case '':
      return 'pending'
    default:
      // FAILURE, TIMED_OUT, CANCELLED, STARTUP_FAILURE, ACTION_REQUIRED, STALE
      return 'failed'
  }
}

const OUTCOME_ORDER: Record<CheckOutcome, number> = { failed: 0, pending: 1, passed: 2 }

function isStatusContext(item: Json): boolean {
  return item.__typename === 'StatusContext' || (!('status' in item) && 'state' in item)
}

// GitHub shows a workflow's check as "workflow / job".
function checkName(item: Json): string {
  if (isStatusContext(item)) return text(item.context) || 'status'
  const name = text(item.name) || 'check'
  const workflow = text(item.workflowName)
  return workflow && workflow !== name ? `${workflow} / ${name}` : name
}

/** `value` when it is an https address without a user name or password in it, else null. */
export function httpsUrl(value: unknown): string | null {
  const url = text(value)
  const parsed = URL.parse(url)
  return parsed?.protocol === 'https:' && !parsed.username && !parsed.password ? url : null
}

// A run that has not started reports 0001-01-01, which is not a time worth showing.
function timeOf(value: unknown): number | null {
  const time = Date.parse(text(value))
  return Number.isNaN(time) || time <= 0 ? null : time
}

function checkSummary(item: Json): string | undefined {
  if (!isStatusContext(item)) return undefined
  const desc = redactSensitiveLog(text(item.description).replace(ANSI_ESCAPE, '')).trim()
  if (!desc) return undefined
  return desc.length > 200 ? `${desc.slice(0, 197)}...` : desc
}

function checkRun(item: Json): CheckRun {
  const summary = checkSummary(item)
  return {
    name: checkName(item),
    outcome: checkOutcome(item),
    url: httpsUrl(isStatusContext(item) ? item.targetUrl : item.detailsUrl),
    startedAt: timeOf(item.startedAt ?? item.createdAt),
    completedAt: timeOf(item.completedAt),
    ...(summary ? { summary } : {}),
  }
}

/** Sums `statusCheckRollup`: any failure fails, else any pending run is pending. */
export function summarizeChecks(rollup: unknown): PullRequest['checks'] {
  const counts: Record<CheckOutcome, number> = { passed: 0, failed: 0, pending: 0 }
  const runs: CheckRun[] = []
  if (Array.isArray(rollup)) {
    for (const item of rollup) {
      if (!isObject(item)) continue
      const run = checkRun(item)
      counts[run.outcome]++
      runs.push(run)
    }
  }
  runs.sort(
    (a, b) =>
      OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome] || a.name.localeCompare(b.name, 'en'),
  )
  let state: PullRequest['checks']['state'] = 'none'
  if (counts.failed > 0) state = 'failing'
  else if (counts.pending > 0) state = 'pending'
  else if (counts.passed > 0) state = 'passing'
  return { state, ...counts, runs }
}

function reviewOf(value: unknown): PullRequest['review'] {
  switch (text(value).toUpperCase()) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes_requested'
    case 'REVIEW_REQUIRED':
      return 'review_required'
    default:
      return null
  }
}

function mergeableOf(value: unknown): PullRequest['mergeable'] {
  switch (text(value).toUpperCase()) {
    case 'CLEAN':
    case 'HAS_HOOKS':
    case 'UNSTABLE': // mergeable, with checks that are not required failing
      return 'clean'
    case 'DIRTY':
      return 'conflicting'
    case 'BLOCKED':
    case 'BEHIND':
    case 'DRAFT':
      return 'blocked'
    default:
      return 'unknown'
  }
}

// gh names a GitHub App's bot `app/<slug>`; its user on GitHub is `<slug>[bot]`.
function authorOf(value: unknown): PullRequestAuthor | null {
  if (!isObject(value)) return null
  const app = /^app\/(.+)$/.exec(text(value.login))
  const login = app ? `${app[1]}[bot]` : text(value.login)
  if (!login) return null
  return { login, name: text(value.name) || null, bot: app !== null || value.is_bot === true }
}

const VERDICT_ORDER: Record<PullRequestReviewerVerdict, number> = {
  changes_requested: 0,
  pending: 1,
  approved: 2,
}

function mapReviewers(
  latestReviews: unknown,
  reviewRequests: unknown,
  authorLogin: string | null,
): PullRequestReviewer[] {
  const authorKey = authorLogin?.toLowerCase() ?? null
  const byKey = new Map<string, PullRequestReviewer>()
  const requested = new Set<string>()

  if (Array.isArray(reviewRequests)) {
    for (const item of reviewRequests) {
      if (!isObject(item)) continue
      const typename = text(item.__typename)
      const isTeam =
        typename === 'Team' || (!('login' in item) && ('slug' in item || 'name' in item))
      if (isTeam) {
        const slug = text(item.slug) || text(item.name)
        const name = text(item.name) || slug
        if (!slug) continue
        const key = `team:${slug.toLowerCase()}`
        requested.add(key)
        byKey.set(key, { login: slug, name: name || null, verdict: 'pending', team: true })
        continue
      }
      const user = authorOf(item)
      if (!user) continue
      const key = user.login.toLowerCase()
      if (key === authorKey) continue
      requested.add(key)
      byKey.set(key, { login: user.login, name: user.name, verdict: 'pending' })
    }
  }

  if (Array.isArray(latestReviews)) {
    for (const item of latestReviews) {
      if (!isObject(item)) continue
      const user = authorOf(item.author)
      if (!user) continue
      const key = user.login.toLowerCase()
      if (key === authorKey) continue
      const state = text(item.state).toUpperCase()
      if (state === 'CHANGES_REQUESTED') {
        byKey.set(key, { login: user.login, name: user.name, verdict: 'changes_requested' })
      } else if (state === 'APPROVED') {
        byKey.set(key, {
          login: user.login,
          name: user.name,
          verdict: requested.has(key) ? 'pending' : 'approved',
        })
      } else if (requested.has(key) && !byKey.has(key)) {
        byKey.set(key, { login: user.login, name: user.name, verdict: 'pending' })
      }
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] ||
      (a.name ?? a.login).localeCompare(b.name ?? b.login, 'en'),
  )
}

/** Maps the JSON of `gh pr view --json ...`; throws when it is not a pull request on github.com. */
export function mapPullRequest(raw: unknown): PullRequest {
  if (!isObject(raw)) throw new LocalizedError({ key: 'git.unexpected.pullRequestObject' })
  const url = text(raw.url)
  const parts = GITHUB_PULL_REQUEST_URL.exec(url)
  if (!parts)
    throw new LocalizedError({
      key: 'git.unexpected.pullRequestUrl',
      params: { url: url || '(none)' },
    })
  const updatedAt = Date.parse(text(raw.updatedAt))
  const author = authorOf(raw.author)
  const reviewers = mapReviewers(raw.latestReviews, raw.reviewRequests, author?.login ?? null)
  return {
    url,
    owner: parts[1]!,
    repo: parts[2]!,
    number: Number(parts[3]),
    title: text(raw.title),
    state: pullRequestState(raw),
    ...(typeof raw.isCrossRepository === 'boolean'
      ? { crossRepository: raw.isCrossRepository }
      : {}),
    head: text(raw.headRefName),
    base: text(raw.baseRefName),
    headOid: text(raw.headRefOid) || null,
    checks: summarizeChecks(raw.statusCheckRollup),
    review: reviewOf(raw.reviewDecision),
    ...(reviewers.length > 0 ? { reviewers } : {}),
    mergeable: mergeableOf(raw.mergeStateStatus),
    updatedAt: Number.isNaN(updatedAt) ? 0 : updatedAt,
    author,
    createdAt: timeOf(raw.createdAt) ?? 0,
    mergedAt: timeOf(raw.mergedAt),
    closedAt: timeOf(raw.closedAt),
    additions: count(raw.additions),
    deletions: count(raw.deletions),
    changedFiles: count(raw.changedFiles),
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

const ISSUE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        url number title state stateReason status { name } createdAt closedAt
        author { __typename login ... on User { name } }
        labels(first: 3) { totalCount nodes { name color } }
        comments { totalCount }
        closedByPullRequestsReferences(first: 1, includeClosedPrs: true) {
          nodes { url number state isDraft }
        }
      }
      ... on PullRequest { url }
    }
  }
}`

/** Arguments of `gh api graphql` for the issue at `url`, which matches GITHUB_ISSUE_URL. */
export function issueArgs(url: string): string[] {
  const parts = GITHUB_ISSUE_URL.exec(url)
  if (!parts) throw new LocalizedError({ key: 'git.notIssueUrl' })
  // -f keeps owner and repo strings even when they look like numbers; -F makes the number an Int.
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${ISSUE_QUERY}`,
    '-f',
    `owner=${parts[1]}`,
    '-f',
    `repo=${parts[2]}`,
    '-F',
    `number=${parts[3]}`,
  ]
}

/** Arguments of `gh api` for where the issue at `url` lives now: REST follows a transfer. */
export function issueLocationArgs(url: string): string[] {
  const parts = GITHUB_ISSUE_URL.exec(url)
  if (!parts) throw new LocalizedError({ key: 'git.notIssueUrl' })
  return [
    'api',
    '--hostname',
    'github.com',
    `repos/${parts[1]}/${parts[2]}/issues/${parts[3]}`,
    '--jq',
    '.html_url',
  ]
}

function graphAuthor(value: unknown): PullRequestAuthor | null {
  if (!isObject(value)) return null
  const bot = value.__typename === 'Bot'
  const login = bot ? `${text(value.login)}[bot]` : text(value.login)
  if (!text(value.login) || !GITHUB_LOGIN.test(login)) return null
  return { login, name: text(value.name) || null, bot }
}

function labelsOf(value: unknown): { labels: IssueLabel[]; labelCount: number } {
  if (!isObject(value)) return { labels: [], labelCount: 0 }
  const labels: IssueLabel[] = []
  for (const node of Array.isArray(value.nodes) ? value.nodes : []) {
    if (!isObject(node) || !text(node.name)) continue
    const color = text(node.color)
    labels.push({ name: text(node.name), color: /^[0-9a-f]{6}$/i.test(color) ? color : '' })
  }
  return { labels, labelCount: Math.max(count(value.totalCount), labels.length) }
}

function closedByOf(value: unknown): Issue['closedBy'] {
  const nodes = isObject(value) && Array.isArray(value.nodes) ? value.nodes : []
  const node: unknown = nodes[0]
  if (!isObject(node) || !GITHUB_PULL_REQUEST_URL.test(text(node.url))) return null
  if (typeof node.number !== 'number') return null
  return { url: text(node.url), number: node.number, state: pullRequestState(node) }
}

/**
 * Maps the answer to ISSUE_QUERY for `url`. A pull request under `/issues/` comes back as its
 * `/pull/` URL, which the caller reads as a pull request; anything else throws.
 */
export function mapIssue(raw: unknown, url: string): Issue | { pullRequestUrl: string } {
  const parts = GITHUB_ISSUE_URL.exec(url)
  if (!parts || !isRepositoryName(parts[2]!)) throw new LocalizedError({ key: 'git.notIssueUrl' })
  const data = isObject(raw) && isObject(raw.data) ? raw.data : null
  const repository = data && isObject(data.repository) ? data.repository : null
  const item =
    repository && isObject(repository.issueOrPullRequest) ? repository.issueOrPullRequest : null
  if (!item) throw new LocalizedError({ key: 'git.noIssue' })
  if (item.__typename === 'PullRequest') {
    const pull = `https://github.com/${parts[1]}/${parts[2]}/pull/${parts[3]}`
    return { pullRequestUrl: pull }
  }
  if (item.__typename !== 'Issue') throw new LocalizedError({ key: 'git.unexpected.issue' })
  const closed = text(item.state).toUpperCase() === 'CLOSED'
  const reason = text(item.stateReason).toUpperCase()
  const stateReason =
    reason === 'COMPLETED'
      ? 'completed'
      : reason === 'NOT_PLANNED'
        ? 'not_planned'
        : reason === 'DUPLICATE'
          ? 'duplicate'
          : reason === 'REOPENED'
            ? 'reopened'
            : null
  const planningStatus = isObject(item.status) ? text(item.status.name) || null : null
  return {
    url,
    owner: parts[1]!,
    repo: parts[2]!,
    number: Number(parts[3]),
    title: text(item.title),
    state: !closed
      ? 'open'
      : reason === 'NOT_PLANNED' || reason === 'DUPLICATE'
        ? 'not_planned'
        : 'completed',
    stateReason,
    planningStatus,
    author: graphAuthor(item.author),
    ...labelsOf(item.labels),
    comments: isObject(item.comments) ? count(item.comments.totalCount) : 0,
    createdAt: timeOf(item.createdAt) ?? 0,
    closedAt: closed ? timeOf(item.closedAt) : null,
    closedBy: closed ? closedByOf(item.closedByPullRequestsReferences) : null,
  }
}

/** The `avatar_url` of `gh api users/<login>`, only when GitHub's avatar host serves it. */
export function mapAvatarUrl(raw: unknown): string | null {
  const url = isObject(raw) ? text(raw.avatar_url) : ''
  return url.startsWith('https://avatars.githubusercontent.com/') ? url : null
}

// GitHub's Stacked Pull Requests REST preview requires this API version header.
export const GITHUB_STACKS_API_VERSION = '2026-03-10'

/** Arguments of `gh api` for the pull request stack at `url`, which matches GITHUB_STACK_URL. */
export function stackArgs(url: string): string[] {
  const parts = GITHUB_STACK_URL.exec(url)
  const number = parts ? Number(parts[3]) : NaN
  if (
    !parts ||
    !isRepositoryName(parts[2]!) ||
    !GITHUB_LOGIN.test(parts[1]!) ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new LocalizedError({ key: 'git.notStackUrl' })
  }
  return [
    'api',
    '--hostname',
    'github.com',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    `X-GitHub-Api-Version: ${GITHUB_STACKS_API_VERSION}`,
    `repos/${parts[1]}/${parts[2]}/stacks/${number}`,
  ]
}

function restPullRequestState(item: Json): PullRequestState {
  if (item.merged === true || timeOf(item.merged_at ?? item.mergedAt) !== null) return 'merged'
  switch (text(item.state).toUpperCase()) {
    case 'MERGED':
      return 'merged'
    case 'CLOSED':
      return 'closed'
    default:
      return item.draft === true || item.isDraft === true ? 'draft' : 'open'
  }
}

function stackPullRequestItem(
  raw: unknown,
  owner: string,
  repo: string,
): PullRequestStackItem | null {
  if (!isObject(raw)) return null
  const number = typeof raw.number === 'number' ? raw.number : NaN
  if (!Number.isSafeInteger(number) || number < 1) return null
  const candidateUrl = text(raw.html_url) || text(raw.url)
  const url = GITHUB_PULL_REQUEST_URL.test(candidateUrl)
    ? candidateUrl
    : `https://github.com/${owner}/${repo}/pull/${number}`
  const head = isObject(raw.head)
    ? text(raw.head.ref).trim() || null
    : text(raw.headRefName).trim() || null
  const title = text(raw.title).trim() || null
  return { number, url, state: restPullRequestState(raw), head, title }
}

function stackStateOf(
  raw: Json,
  pullRequests: readonly PullRequestStackItem[],
): PullRequestStackState {
  const state = text(raw.state).toLowerCase()
  if (state === 'closed') return 'closed'
  if (state === 'open') return 'open'
  if (typeof raw.open === 'boolean') return raw.open ? 'open' : 'closed'
  if (
    pullRequests.length > 0 &&
    pullRequests.every((item) => item.state === 'merged' || item.state === 'closed')
  ) {
    return 'closed'
  }
  return 'open'
}

/**
 * Maps the JSON of `GET /repos/{owner}/{repo}/stacks/{stack_number}`. Optional preview fields
 * degrade to `null` rather than throwing, while non-stack payloads throw so the caller falls back.
 */
export function mapPullRequestStack(raw: unknown, url: string): PullRequestStack {
  const parts = GITHUB_STACK_URL.exec(url)
  const number = parts ? Number(parts[3]) : NaN
  if (
    !parts ||
    !isRepositoryName(parts[2]!) ||
    !GITHUB_LOGIN.test(parts[1]!) ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new LocalizedError({ key: 'git.notStackUrl' })
  }
  if (!isObject(raw)) throw new LocalizedError({ key: 'git.unexpected.stack' })
  if (
    'pull_requests' in raw &&
    raw.pull_requests !== undefined &&
    raw.pull_requests !== null &&
    !Array.isArray(raw.pull_requests)
  ) {
    throw new LocalizedError({ key: 'git.unexpected.stack' })
  }
  const hasStackShape =
    Array.isArray(raw.pull_requests) ||
    typeof raw.open === 'boolean' ||
    typeof raw.state === 'string' ||
    isObject(raw.base)
  if (!hasStackShape) throw new LocalizedError({ key: 'git.unexpected.stack' })

  const owner = parts[1]!
  const repo = parts[2]!
  const pullRequests: PullRequestStackItem[] = []
  const seen = new Set<number>()
  if (Array.isArray(raw.pull_requests)) {
    for (const entry of raw.pull_requests) {
      const item = stackPullRequestItem(entry, owner, repo)
      if (!item || seen.has(item.number)) continue
      seen.add(item.number)
      pullRequests.push(item)
    }
  }
  const base = isObject(raw.base)
    ? text(raw.base.ref).trim() || null
    : typeof raw.base === 'string'
      ? raw.base.trim() || null
      : null
  const title = text(raw.title).trim() || text(raw.name).trim() || null
  return {
    url,
    owner,
    repo,
    number,
    title,
    state: stackStateOf(raw, pullRequests),
    base,
    pullRequests,
    createdAt: timeOf(raw.created_at ?? raw.createdAt),
    updatedAt: timeOf(raw.updated_at ?? raw.updatedAt),
  }
}

/** A listed pull request with its head: the branch, and the account whose repository has it. */
export interface PullRequestHead {
  branch: string
  /** Empty when the head repository is gone. */
  owner: string
  pullRequest: BranchPullRequest
}

/** Maps the JSON of `gh pr list`, newest first. */
export function mapPullRequestHeads(raw: unknown): PullRequestHead[] {
  if (!Array.isArray(raw)) throw new LocalizedError({ key: 'git.unexpected.pullRequestList' })
  const heads: PullRequestHead[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const branch = text(item.headRefName)
    const url = text(item.url)
    const number = typeof item.number === 'number' ? item.number : NaN
    if (!branch || !url || Number.isNaN(number)) continue
    const owner = isObject(item.headRepositoryOwner) ? text(item.headRepositoryOwner.login) : ''
    const state = pullRequestState(item)
    const failing = state === 'open' && summarizeChecks(item.statusCheckRollup).state === 'failing'
    heads.push({ branch, owner, pullRequest: { number, state, url, failing } })
  }
  return heads
}

/** How long a live session/board waits before polling its branch PR again. */
export function nextPollDelayMs(pr: PullRequest | null): number {
  return pr?.checks.state === 'pending' ? 30_000 : 60_000
}

const RECENT_REFERENCES_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    issues(first: 25, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { __typename number title url state stateReason updatedAt }
    }
    pullRequests(first: 25, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { __typename number title url state isDraft updatedAt }
    }
  }
}`

const SEARCH_TEXT_REFERENCES_QUERY = `query($searchQuery: String!) {
  search(query: $searchQuery, type: ISSUE, first: 25) {
    nodes {
      __typename
      ... on Issue { number title url state stateReason updatedAt }
      ... on PullRequest { number title url state isDraft updatedAt }
    }
  }
}`

const SEARCH_NUMBER_REFERENCES_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $searchQuery: String!) {
  repository(owner: $owner, name: $repo) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { number title url state stateReason updatedAt }
      ... on PullRequest { number title url state isDraft updatedAt }
    }
  }
  search(query: $searchQuery, type: ISSUE, first: 20) {
    nodes {
      __typename
      ... on Issue { number title url state stateReason updatedAt }
      ... on PullRequest { number title url state isDraft updatedAt }
    }
  }
}`

const REFERENCE_QUERY_MAX = 100

/**
 * Strips control characters, quotes, and qualifier colons from a user query before embedding it
 * inside GitHub's search syntax, keeping words safe and scoped to `repo:owner/repo`.
 */
export function sanitizeReferenceSearchTerms(query: string): string {
  let cleaned = ''
  for (const ch of query.slice(0, REFERENCE_QUERY_MAX)) {
    const code = ch.charCodeAt(0)
    cleaned += code <= 0x1f || code === 0x7f || ch === '"' || ch === '\\' || ch === ':' ? ' ' : ch
  }
  return cleaned
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean)
    .map((term) => `"${term}"`)
    .join(' ')
}

function assertRepo(owner: string, repo: string): void {
  if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
    throw new LocalizedError({ key: 'git.notRepositoryName', params: { name: `${owner}/${repo}` } })
  }
}

/** Arguments of `gh api graphql` to list recently updated issues and PRs of `owner/repo`. */
export function recentReferencesArgs(owner: string, repo: string): string[] {
  assertRepo(owner, repo)
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${RECENT_REFERENCES_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
  ]
}

/**
 * Arguments of `gh api graphql` to search issues and PRs of `owner/repo` by number or title.
 * Pure positive integers also perform an exact `issueOrPullRequest(number:)` lookup so older
 * numbers outside the recent window resolve reliably.
 */
export function searchReferencesArgs(owner: string, repo: string, query: string): string[] {
  assertRepo(owner, repo)
  const trimmed = query.trim().slice(0, REFERENCE_QUERY_MAX)
  if (!trimmed) return recentReferencesArgs(owner, repo)
  const sanitized = sanitizeReferenceSearchTerms(trimmed)
  if (!sanitized) return recentReferencesArgs(owner, repo)
  const searchQuery = `repo:${owner}/${repo} ${sanitized} in:title`
  if (/^[1-9]\d{0,8}$/.test(trimmed)) {
    const number = Number(trimmed)
    return [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
      `query=${SEARCH_NUMBER_REFERENCES_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
      '-f',
      `searchQuery=${searchQuery}`,
    ]
  }
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${SEARCH_TEXT_REFERENCES_QUERY}`,
    '-f',
    `searchQuery=${searchQuery}`,
  ]
}

function graphIssueState(node: Json): IssueState {
  const closed = text(node.state).toUpperCase() === 'CLOSED'
  if (!closed) return 'open'
  const reason = text(node.stateReason).toUpperCase()
  return reason === 'NOT_PLANNED' || reason === 'DUPLICATE' ? 'not_planned' : 'completed'
}

function mapReferenceNode(
  raw: unknown,
  owner: string,
  repo: string,
): RepositoryReferenceItem | null {
  if (!isObject(raw)) return null
  const url = text(raw.url)
  const parsed = githubReferenceOf(url)
  if (!parsed || parsed.kind === 'stack') return null
  if (
    parsed.owner.toLowerCase() !== owner.toLowerCase() ||
    parsed.repo.toLowerCase() !== repo.toLowerCase()
  ) {
    return null
  }
  const title = text(raw.title).trim()
  if (!title) return null
  const updatedAt = timeOf(raw.updatedAt) ?? 0
  const typename = text(raw.__typename)
  if (typename === 'PullRequest' || (typename === '' && parsed.kind === 'pull')) {
    return {
      kind: 'pull',
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
      title,
      url: parsed.url,
      state: pullRequestState(raw),
      updatedAt,
    }
  }
  if (typename === 'Issue' || (typename === '' && parsed.kind === 'issue')) {
    return {
      kind: 'issue',
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
      title,
      url: parsed.url,
      state: graphIssueState(raw),
      updatedAt,
    }
  }
  return null
}

/**
 * Maps a `recentReferencesArgs` or `searchReferencesArgs` GraphQL payload into deduplicated,
 * repository-scoped issue and pull request items, ordered newest updated first.
 */
export function mapRepositoryReferences(
  raw: unknown,
  owner: string,
  repo: string,
): RepositoryReferenceItem[] {
  if (!isObject(raw) || !isObject(raw.data)) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestList' })
  }
  const data = raw.data
  const nodes: unknown[] = []
  if (isObject(data.repository)) {
    const repository = data.repository
    if (repository.issueOrPullRequest) nodes.push(repository.issueOrPullRequest)
    if (isObject(repository.issues) && Array.isArray(repository.issues.nodes)) {
      nodes.push(...repository.issues.nodes)
    }
    if (isObject(repository.pullRequests) && Array.isArray(repository.pullRequests.nodes)) {
      nodes.push(...repository.pullRequests.nodes)
    }
  }
  if (isObject(data.search) && Array.isArray(data.search.nodes)) {
    nodes.push(...data.search.nodes)
  }
  const byNumber = new Map<number, RepositoryReferenceItem>()
  for (const node of nodes) {
    const item = mapReferenceNode(node, owner, repo)
    if (!item || byNumber.has(item.number)) continue
    byNumber.set(item.number, item)
  }
  return [...byNumber.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
}

const ACTIONS_RUN_ID_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/|$|\?)/
const ACTIONS_JOB_ID_URL =
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:actions\/runs\/\d+\/job|runs)\/(\d+)(?:\/|$|\?)/
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g')
const FAILED_LOG_MAX_LINES = 80
const FAILED_LOG_MAX_CHARS = 4000
const REVIEW_BODY_MAX_CHARS = 1500

/** Extracts the numeric GitHub Actions workflow run ID from a check run URL, if any. */
export function extractRunIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const match = ACTIONS_RUN_ID_URL.exec(url.trim())
  return match?.[1] ?? null
}

/** Extracts the numeric GitHub Actions job/check-run ID from a check run URL, if any. */
export function extractJobIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const match = ACTIONS_JOB_ID_URL.exec(url.trim())
  return match?.[1] ?? null
}

/** Arguments of `gh run view <runId> --log-failed` for a repository workflow run. */
export function logFailedArgs(owner: string, repo: string, runId: string): string[] {
  assertRepo(owner, repo)
  if (!/^\d+$/.test(runId)) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
  return ['run', 'view', runId, '--repo', `${owner}/${repo}`, '--log-failed']
}

/** Arguments of `gh run view --job <jobId> --log-failed` for a single failed job. */
export function jobLogFailedArgs(owner: string, repo: string, jobId: string): string[] {
  assertRepo(owner, repo)
  if (!/^\d+$/.test(jobId)) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
  return ['run', 'view', '--job', jobId, '--repo', `${owner}/${repo}`, '--log-failed']
}

/** Arguments of `gh api` for a check run's annotations. */
export function checkRunAnnotationsArgs(owner: string, repo: string, jobId: string): string[] {
  assertRepo(owner, repo)
  if (!/^\d+$/.test(jobId)) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
  return [
    'api',
    '--hostname',
    'github.com',
    `repos/${owner}/${repo}/check-runs/${jobId}/annotations?per_page=10`,
  ]
}

/** Arguments of `gh api` listing changed files of a pull request (fallback when git objects are absent). */
export function pullRequestFilesArgs(owner: string, repo: string, number: number): string[] {
  assertRepo(owner, repo)
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
  return [
    'api',
    '--hostname',
    'github.com',
    `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`,
  ]
}

/** Classifies a failed CI check from its check name and log excerpt. */
export function classifyCheckFailure(name: string, log: string): AutoFixFailureKind {
  const target = `${name}\n${log}`
  if (/\b(typecheck|type-check|tsc\b|ts\d{4}\b|error TS\d+|type error)/i.test(target)) {
    return 'typecheck'
  }
  if (/\b(eslint|prettier|stylelint|oxlint|biome|lint(?:ing)?)\b/i.test(target)) {
    return 'lint'
  }
  if (
    /\b(vitest|jest|pytest|mocha|ava|playwright|cypress|assertionerror|test(?:s)? failed)\b/i.test(
      target,
    ) ||
    /\bFAIL\s+\S+/.test(target)
  ) {
    return 'test'
  }
  if (/\b(build|vite|webpack|rollup|esbuild|compile|electron-builder)\b/i.test(target)) {
    return 'build'
  }
  return 'unknown'
}

/** Masks tokens, private keys, Authorization headers, embedded URL credentials, JWTs, and env secrets in CI logs. */
export function redactSensitiveLog(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[REDACTED_PRIVATE_KEY]',
    )
    .replace(/(Authorization:\s*(?:Bearer|Basic|token|Digest|OAuth)\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/((?:PRIVATE-TOKEN|JOB-TOKEN|X-Auth-Token):\s*)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/((?:https?|git|ssh):\/\/[^/\s:@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgl(?:pat|rt|dt|cbt|ft|soat|as)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .replace(
      /(\b(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY|CLIENT_SECRET)\s*[=:]\s*)(?:"[^"\n]+"|'[^'\n]+'|[^\s\n]+)/gi,
      '$1[REDACTED]',
    )
}

function truncateTail(text: string, maxLines: number, maxChars: number): string {
  const lines = text.split(/\r?\n/)
  const sliced = lines.slice(-maxLines).join('\n').trim()
  if (sliced.length <= maxChars) return sliced
  return sliced.slice(sliced.length - maxChars).trimStart()
}

function extractFailureSummary(name: string, kind: AutoFixFailureKind, excerpt: string): string {
  const lines = excerpt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    if (/\b(error|failed|fatal|exception|fail|ts\d{4})\b/i.test(line)) {
      return line.length > 160 ? `${line.slice(0, 157)}...` : line
    }
  }
  const tail = lines.at(-1)
  if (tail) return tail.length > 160 ? `${tail.slice(0, 157)}...` : tail
  return `${name}: ${kind} failed`
}

/** Sanitizes, redacts, tails, and classifies raw `gh run view --log-failed` output. */
export function parseFailedRunLog(
  name: string,
  url: string | null,
  runId: string | null,
  rawLog: string,
): AutoFixFailedCheckLog {
  const cleaned = redactSensitiveLog(rawLog.replace(ANSI_ESCAPE, ''))
  const logExcerpt = truncateTail(cleaned, FAILED_LOG_MAX_LINES, FAILED_LOG_MAX_CHARS)
  const kind = classifyCheckFailure(name, logExcerpt)
  const summary = extractFailureSummary(name, kind, logExcerpt)
  return { name, url, runId, kind, summary, logExcerpt }
}

const REVIEW_CONTEXT_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      isCrossRepository
      headRefOid
      reviews(last: 10) {
        nodes {
          id
          state
          body
          submittedAt
          authorAssociation
          author { login }
        }
      }
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          startLine
          comments(last: 10) {
            nodes {
              id
              body
              createdAt
              authorAssociation
              author { login }
            }
          }
        }
      }
      comments(last: 15) {
        nodes {
          id
          body
          createdAt
          authorAssociation
          author { login }
        }
      }
    }
  }
}`

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

function isTrustedAuthorAssociation(node: Json): boolean {
  const assoc = text(node.authorAssociation)
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc)
}

/** Arguments of `gh api graphql` to fetch PR head OID, reviews, unresolved threads, and comments. */
export function reviewContextArgs(owner: string, repo: string, number: number): string[] {
  assertRepo(owner, repo)
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${REVIEW_CONTEXT_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ]
}

function clipBody(raw: unknown): string {
  const body = redactSensitiveLog(text(raw).trim())
  if (body.length <= REVIEW_BODY_MAX_CHARS) return body
  return `${body.slice(0, REVIEW_BODY_MAX_CHARS - 3)}...`
}

function mapCommentNode(node: unknown): AutoFixReviewComment | null {
  if (!isObject(node) || !isTrustedAuthorAssociation(node)) return null
  const id = text(node.id)
  if (!id) return null
  const body = clipBody(node.body)
  if (!body) return null
  const author = isObject(node.author) ? text(node.author.login) || null : null
  return {
    id,
    author,
    body,
    createdAt: timeOf(node.createdAt),
  }
}

function nodeArray(container: unknown): unknown[] {
  return isObject(container) && Array.isArray(container.nodes) ? container.nodes : []
}

/** Maps a `reviewContextArgs` GraphQL response into latest reviews and unresolved review threads. */
export function mapPullRequestReviewContext(raw: unknown): {
  isCrossRepository: boolean
  headOid: string | null
  latestReviews: AutoFixReviewEntry[]
  reviewThreads: AutoFixReviewThread[]
  issueComments: AutoFixReviewComment[]
} {
  if (!isObject(raw) || !isObject(raw.data) || !isObject(raw.data.repository)) {
    return {
      isCrossRepository: false,
      headOid: null,
      latestReviews: [],
      reviewThreads: [],
      issueComments: [],
    }
  }
  const pr = raw.data.repository.pullRequest
  if (!isObject(pr)) {
    return {
      isCrossRepository: false,
      headOid: null,
      latestReviews: [],
      reviewThreads: [],
      issueComments: [],
    }
  }
  const isCrossRepository = pr.isCrossRepository === true
  const headOid = text(pr.headRefOid) || null
  const latestReviews: AutoFixReviewEntry[] = []
  for (const node of nodeArray(pr.reviews)) {
    if (!isObject(node)) continue
    if (!isTrustedAuthorAssociation(node)) continue
    const id = text(node.id)
    const state = text(node.state)
    const body = clipBody(node.body)
    if (!id || (!body && state !== 'CHANGES_REQUESTED')) continue
    const author = isObject(node.author) ? text(node.author.login) || null : null
    latestReviews.push({
      id,
      author,
      state,
      body,
      submittedAt: timeOf(node.submittedAt),
    })
  }
  const reviewThreads: AutoFixReviewThread[] = []
  for (const node of nodeArray(pr.reviewThreads)) {
    if (!isObject(node) || node.isResolved === true) continue
    const id = text(node.id)
    if (!id) continue
    const comments = nodeArray(node.comments)
      .map(mapCommentNode)
      .filter((comment): comment is AutoFixReviewComment => comment !== null)
    if (comments.length === 0) continue
    reviewThreads.push({
      id,
      path: text(node.path) || null,
      line: typeof node.line === 'number' ? node.line : null,
      startLine: typeof node.startLine === 'number' ? node.startLine : null,
      isOutdated: node.isOutdated === true,
      comments,
    })
  }
  const issueComments = nodeArray(pr.comments)
    .map(mapCommentNode)
    .filter((comment): comment is AutoFixReviewComment => comment !== null)

  return { isCrossRepository, headOid, latestReviews, reviewThreads, issueComments }
}
