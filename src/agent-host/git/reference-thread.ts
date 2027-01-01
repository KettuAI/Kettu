// A github.com issue's or pull request's conversation, read and commented on through the user's
// own `gh`. Reading goes through GraphQL with the address's parts as variables; a comment goes to
// REST with its body on stdin, so nothing the user typed ever lands on a command line.

import { homedir } from 'node:os'
import { debuglog } from 'node:util'
import {
  GH_TOKEN_VARIABLES,
  GITHUB_LOGIN,
  githubReferenceOf,
  type GitTools,
  type IssueLabel,
  type IssueState,
  type PullRequestState,
  type ReferenceErrorKind,
} from '@shared/git'
import {
  MAX_REFERENCE_BODY_CHARS,
  MAX_REFERENCE_NUMBER,
  REFERENCE_CURSOR,
  REFERENCE_PULL_FILES,
  REFERENCE_PULL_REVIEWERS,
  REFERENCE_THREAD_PAGE,
  REFERENCE_THREAD_REVIEWS,
  type ReferencePullChecks,
  type ReferencePullFile,
  type ReferencePullFiles,
  type ReferencePullThreads,
  type ReferenceReviewer,
  type ReferenceReviewerVerdict,
  type ReferenceReviewState,
  type ReferencePullSummary,
  type ReferenceThread,
  type ReferenceThreadAuthor,
  type ReferenceThreadItem,
  type ReferenceThreadPage,
} from '@shared/git-thread'
import type { PullRequestDiscussionComment } from '@shared/git-discussions'
import { HostError } from '../errors'
import { t } from '../i18n'
import { failureText, type Exec, type ExecResult } from './exec'
import {
  classifyGraphQlReferencePayload,
  classifyReferenceFailure,
  execReferenceWithRetry,
  referenceFailure,
} from './gh'
import { issueLocationArgs, redactSensitiveLog } from './github'
import {
  githubDiscussionsArgs,
  mapGithubDiscussions,
  mapGithubReplyResult,
} from './pull-request-discussions'
import {
  assertPull,
  checksStateOf,
  countOf,
  graphqlArgs,
  isObject,
  text,
  timeOf,
  type Json,
  mapPullFiles,
  PULL_FILES_PAGE,
  pullChecksArgs,
  readPullChecks,
  pullFilesArgs,
  replyOnlyThreads,
  withWorkflowRuns,
  type PullTarget,
  workflowRunsArgs,
} from './reference-pull'

/** An issue or pull request the user asked about, checked part by part. */
export interface ThreadTarget {
  kind: 'issue' | 'pull'
  owner: string
  repo: string
  number: number
  url: string
}

const THREAD_CACHE_MS = 30_000
const THREAD_CACHE_SIZE = 24
// A pull request's files and checks, kept for fewer tabs since a diff is large.
const PULL_CACHE_SIZE = 8
// A page of 100 files whose patches GitHub may make long.
const PULL_FILES_MAX_BUFFER = 32 * 1024 * 1024
// A page of 50 comments of 64 KiB each, with room for the JSON around them.
const THREAD_MAX_BUFFER = 8 * 1024 * 1024
// A write is never retried: a timeout may already have posted it. Its wait for gh and its run
// together stay well inside the window's request timeout, so the window hears how it ended.
const COMMENT_TIMEOUT_MS = 30_000
const COMMENT_QUEUE_MS = 30_000
// A refresh looks at gh's account again at most this often.
const ACCOUNT_CHECK_MS = 30_000
// Prints the token gh keeps for the account that follows, without refreshing it: a refresh cut
// short by the timeout could leave gh's stored sign-in half written.
const ACCOUNT_TOKEN_ARGS = ['auth', 'token', '--hostname', 'github.com', '--no-refresh', '--user']
const TOKEN_TIMEOUT_MS = 10_000
const TOKEN_QUEUE_MS = 15_000
// A comment's look at gh, its token and its run all end by this long after it was asked for, well
// inside the window's 120 s request timeout, so the window always hears how it ended.
const COMMENT_BUDGET_MS = 90_000
// The least wait for a turn worth starting a command with; with less left it never starts.
const MIN_QUEUE_MS = 5_000
// A token is one run of printable characters; anything else is not taken for one.
const TOKEN = /^[\x21-\x7e]{1,1024}$/
// A reply's look, as the account it goes up as, at the thread it answers.
const CHECK_TIMEOUT_MS = 15_000
const CHECK_QUEUE_MS = 15_000
const AVATAR_PREFIX = 'https://avatars.githubusercontent.com/'
const GITHUB_PREFIX = 'https://github.com/'

function clip(value: unknown): string {
  const cleaned = text(value).replace(/\0/g, '')
  return cleaned.length <= MAX_REFERENCE_BODY_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_REFERENCE_BODY_CHARS - 1)}…`
}

/**
 * The issue or pull request `url` names, with its number in plain digits, or null for anything
 * else, a stack included.
 */
export function threadTargetOf(url: string): ThreadTarget | null {
  const ref = githubReferenceOf(url)
  if (!ref || ref.kind === 'stack' || ref.number > MAX_REFERENCE_NUMBER) return null
  const { kind, owner, repo, number } = ref
  const path = kind === 'pull' ? 'pull' : 'issues'
  return { kind, owner, repo, number, url: `${GITHUB_PREFIX}${owner}/${repo}/${path}/${number}` }
}

/** One key for every spelling of a target's address. */
export function threadKey(target: ThreadTarget): string {
  return `${target.owner}/${target.repo}#${target.number}`.toLowerCase()
}

const AUTHOR = `author { __typename login avatarUrl ... on User { name } }`
const COMMENT = `id body createdAt updatedAt url isMinimized ${AUTHOR}`

const THREAD_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        url title body issueState: state stateReason createdAt updatedAt locked ${AUTHOR}
        labels(first: 20) { nodes { name color } }
        comments(last: ${REFERENCE_THREAD_PAGE}) {
          totalCount pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} }
        }
      }
      ... on PullRequest {
        url title body pullState: state isDraft createdAt updatedAt locked ${AUTHOR}
        additions deletions changedFiles baseRefName headRefName isCrossRepository
        headRepositoryOwner { login }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviewRequests(first: ${REFERENCE_PULL_REVIEWERS}) {
          nodes {
            requestedReviewer {
              __typename
              ... on User { login avatarUrl name }
              ... on Bot { login avatarUrl }
              ... on Mannequin { login avatarUrl }
              ... on Team { slug teamName: name }
            }
          }
        }
        latestReviews(first: ${REFERENCE_PULL_REVIEWERS}) { nodes { state ${AUTHOR} } }
        labels(first: 20) { nodes { name color } }
        comments(last: ${REFERENCE_THREAD_PAGE}) {
          totalCount pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} }
        }
        reviews(last: ${REFERENCE_THREAD_REVIEWS}, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
          nodes { id state body submittedAt url isMinimized comments { totalCount } ${AUTHOR} }
        }
      }
    }
  }
}`

const PAGE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $repo) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        comments(last: ${REFERENCE_THREAD_PAGE}, before: $before) {
          pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} }
        }
      }
      ... on PullRequest {
        comments(last: ${REFERENCE_THREAD_PAGE}, before: $before) {
          pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} }
        }
      }
    }
  }
}`

/** Arguments of `gh api graphql` for the description and the latest comments. */
export function threadArgs(target: ThreadTarget): string[] {
  return graphqlArgs(THREAD_QUERY, target)
}

/** Arguments of `gh api graphql` for the comments ahead of the cursor `before`. */
export function threadPageArgs(target: ThreadTarget, before: string): string[] {
  if (!REFERENCE_CURSOR.test(before))
    throw new HostError('invalid_params', 'before is not a cursor')
  return [...graphqlArgs(PAGE_QUERY, target), '-f', `before=${before}`]
}

/** Arguments of `gh api` posting a comment, whose `{ "body": ... }` goes to its stdin. */
export function commentArgs(target: ThreadTarget): string[] {
  assertPull(target)
  // Pull requests take their conversation's comments at the issue of their number.
  return [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'POST',
    `repos/${target.owner}/${target.repo}/issues/${target.number}/comments`,
    '--input',
    '-',
  ]
}

/** What goes to the stdin of `commentArgs`. */
export function commentInput(body: string): string {
  return JSON.stringify({ body })
}

/** Arguments of `gh api graphql` whose query and variables all go to its stdin. */
export const GRAPHQL_INPUT_ARGS: readonly string[] = [
  'api',
  'graphql',
  '--hostname',
  'github.com',
  '--method',
  'POST',
  '--input',
  '-',
]

const THREAD_CHECK_QUERY = `query($id: ID!) {
  viewer { login }
  node(id: $id) {
    __typename
    ... on PullRequestReviewThread {
      viewerCanReply
      pullRequest { number repository { name owner { login } } }
    }
  }
}`

const THREAD_REPLY_MUTATION = `mutation($id: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) {
    comment { id body createdAt updatedAt url ${AUTHOR} }
  }
}`

/** What goes to the stdin of `GRAPHQL_INPUT_ARGS` to look at a review thread before a reply. */
export function threadCheckInput(threadId: string): string {
  return JSON.stringify({ query: THREAD_CHECK_QUERY, variables: { id: threadId } })
}

/** What goes to the stdin of `GRAPHQL_INPUT_ARGS` to reply to a review thread. */
export function threadReplyInput(threadId: string, body: string): string {
  return JSON.stringify({ query: THREAD_REPLY_MUTATION, variables: { id: threadId, body } })
}

/**
 * Whether the answer to the thread check lets `account` reply to the thread on `target`: the
 * token is that account's (`account` else), and the thread is a review thread of exactly that pull
 * request that GitHub says it may answer (`elsewhere` else, a missing field included).
 */
export function threadCheckVerdict(
  raw: unknown,
  target: ThreadTarget,
  account: string,
): 'ok' | 'account' | 'elsewhere' {
  const data = isObject(raw) && isObject(raw.data) ? raw.data : null
  const viewer = data && isObject(data.viewer) ? text(data.viewer.login) : ''
  if (viewer.toLowerCase() !== account.toLowerCase()) return 'account'
  const node = data && isObject(data.node) ? data.node : null
  if (!node || node.__typename !== 'PullRequestReviewThread' || node.viewerCanReply !== true) {
    return 'elsewhere'
  }
  const pull = isObject(node.pullRequest) ? node.pullRequest : null
  const repository = pull && isObject(pull.repository) ? pull.repository : null
  const owner = repository && isObject(repository.owner) ? text(repository.owner.login) : ''
  const same =
    pull?.number === target.number &&
    owner.toLowerCase() === target.owner.toLowerCase() &&
    text(repository?.name).toLowerCase() === target.repo.toLowerCase()
  return same ? 'ok' : 'elsewhere'
}

function authorOf(value: unknown): ReferenceThreadAuthor | null {
  if (!isObject(value)) return null
  const raw = text(value.login)
  if (!raw) return null
  const bot = value.__typename === 'Bot' || value.type === 'Bot'
  const login = bot && !raw.endsWith('[bot]') ? `${raw}[bot]` : raw
  if (!GITHUB_LOGIN.test(login)) return null
  const avatar = text(value.avatarUrl) || text(value.avatar_url)
  return {
    login,
    name: text(value.name) || null,
    bot,
    ...(avatar.startsWith(AVATAR_PREFIX) ? { avatarUrl: avatar } : {}),
  }
}

function githubUrl(value: unknown): string | null {
  const url = text(value)
  const parsed = URL.parse(url)
  return url.startsWith(GITHUB_PREFIX) && parsed?.hostname === 'github.com' && !parsed.username
    ? url
    : null
}

function commentOf(raw: unknown): ReferenceThreadItem | null {
  if (!isObject(raw)) return null
  const id = text(raw.id) || text(raw.node_id)
  if (!id) return null
  const updatedAt = timeOf(raw.updatedAt ?? raw.updated_at)
  return {
    kind: 'comment',
    id,
    author: authorOf(raw.author ?? raw.user),
    body: clip(raw.body),
    createdAt: timeOf(raw.createdAt ?? raw.created_at) ?? 0,
    ...(updatedAt !== null ? { updatedAt } : {}),
    // REST's `url` is its API address; its page is `html_url`.
    url: githubUrl(raw.html_url) ?? githubUrl(raw.url),
    ...(raw.isMinimized === true ? { minimized: true } : {}),
  }
}

const REVIEW_STATE: Record<string, ReferenceReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
}

function reviewOf(raw: unknown): ReferenceThreadItem | null {
  if (!isObject(raw)) return null
  const id = text(raw.id)
  const reviewState = REVIEW_STATE[text(raw.state).toUpperCase()]
  const createdAt = timeOf(raw.submittedAt)
  if (!id || !reviewState || createdAt === null) return null
  const body = clip(raw.body)
  const lines = isObject(raw.comments) ? raw.comments.totalCount : 0
  const lineComments = typeof lines === 'number' && lines > 0 ? lines : 0
  return {
    kind: 'review',
    id,
    author: authorOf(raw.author),
    body,
    createdAt,
    url: githubUrl(raw.url),
    reviewState,
    ...(lineComments > 0 ? { lineComments } : {}),
    ...(raw.isMinimized === true ? { minimized: true } : {}),
  }
}

function labelsOf(value: unknown): IssueLabel[] {
  const nodes = isObject(value) && Array.isArray(value.nodes) ? value.nodes : []
  const labels: IssueLabel[] = []
  for (const node of nodes) {
    if (!isObject(node) || !text(node.name)) continue
    const color = text(node.color)
    labels.push({ name: text(node.name), color: /^[0-9a-f]{6}$/i.test(color) ? color : '' })
  }
  return labels
}

function pageOf(value: unknown): ReferenceThreadPage & { total: number } {
  const box = isObject(value) ? value : {}
  const info = isObject(box.pageInfo) ? box.pageInfo : {}
  const nodes = Array.isArray(box.nodes) ? box.nodes : []
  const items = nodes.map(commentOf).filter((item): item is ReferenceThreadItem => item !== null)
  const cursor = text(info.startCursor)
  const older = info.hasPreviousPage === true && REFERENCE_CURSOR.test(cursor) ? cursor : null
  const total = typeof box.totalCount === 'number' && box.totalCount >= 0 ? box.totalCount : 0
  return { items, olderCursor: older, total: Math.max(total, items.length) }
}

function issueStateOf(item: Json): IssueState {
  if (text(item.issueState).toUpperCase() !== 'CLOSED') return 'open'
  const reason = text(item.stateReason).toUpperCase()
  return reason === 'NOT_PLANNED' || reason === 'DUPLICATE' ? 'not_planned' : 'completed'
}

function pullStateOf(item: Json): PullRequestState {
  switch (text(item.pullState).toUpperCase()) {
    case 'MERGED':
      return 'merged'
    case 'CLOSED':
      return 'closed'
    default:
      return item.isDraft === true ? 'draft' : 'open'
  }
}

const VERDICT_ORDER: Record<ReferenceReviewerVerdict, number> = {
  changes_requested: 0,
  pending: 1,
  approved: 2,
  commented: 3,
}

const REVIEWER_VERDICT: Record<string, ReferenceReviewerVerdict> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
}

function nodesOf(value: unknown): unknown[] {
  return isObject(value) && Array.isArray(value.nodes) ? value.nodes : []
}

/**
 * Who reviews a pull request: those asked, who stay pending until they answer again, and what each
 * other reviewer's latest review said. The author's own reviews are left out.
 */
function reviewersOf(item: Json, author: ReferenceThreadAuthor | null): ReferenceReviewer[] {
  const own = author?.login.toLowerCase() ?? null
  const byKey = new Map<string, ReferenceReviewer>()
  for (const node of nodesOf(item.reviewRequests)) {
    const asked = isObject(node) && isObject(node.requestedReviewer) ? node.requestedReviewer : null
    if (!asked) continue
    if (asked.__typename === 'Team') {
      const slug = text(asked.slug)
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(slug)) continue
      byKey.set(`team:${slug.toLowerCase()}`, {
        login: slug,
        name: text(asked.teamName) || null,
        verdict: 'pending',
        team: true,
      })
      continue
    }
    const user = authorOf(asked)
    if (!user || user.login.toLowerCase() === own) continue
    byKey.set(user.login.toLowerCase(), { ...reviewerOf(user), verdict: 'pending' })
  }
  for (const node of nodesOf(item.latestReviews)) {
    if (!isObject(node)) continue
    const verdict = REVIEWER_VERDICT[text(node.state).toUpperCase()]
    const user = authorOf(node.author)
    if (!verdict || !user) continue
    const key = user.login.toLowerCase()
    // Asked again after reviewing, they are waited on.
    if (key === own || byKey.has(key)) continue
    byKey.set(key, { ...reviewerOf(user), verdict })
  }
  return [...byKey.values()]
    .sort(
      (a, b) =>
        VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] ||
        (a.name ?? a.login).localeCompare(b.name ?? b.login, 'en'),
    )
    .slice(0, REFERENCE_PULL_REVIEWERS)
}

function reviewerOf(user: ReferenceThreadAuthor): Omit<ReferenceReviewer, 'verdict'> {
  return {
    login: user.login,
    name: user.name,
    ...(user.bot ? { bot: true } : {}),
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
  }
}

function pullSummaryOf(item: Json, author: ReferenceThreadAuthor | null): ReferencePullSummary {
  const node: unknown = nodesOf(item.commits).at(-1)
  const commit = isObject(node) && isObject(node.commit) ? node.commit : null
  const rollup = commit && isObject(commit.statusCheckRollup) ? commit.statusCheckRollup : null
  const owner = isObject(item.headRepositoryOwner) ? text(item.headRepositoryOwner.login) : ''
  return {
    base: text(item.baseRefName),
    head: text(item.headRefName),
    headOwner: item.isCrossRepository === true && GITHUB_LOGIN.test(owner) ? owner : null,
    additions: countOf(item.additions),
    deletions: countOf(item.deletions),
    changedFiles: countOf(item.changedFiles),
    checks: checksStateOf(rollup?.state),
    reviewers: reviewersOf(item, author),
  }
}

function firstError(raw: unknown): string | null {
  if (!isObject(raw) || !Array.isArray(raw.errors) || raw.errors.length === 0) return null
  const first: unknown = raw.errors[0]
  return (isObject(first) && text(first.message).trim()) || t('git.failure.ghNotJson')
}

// Data that came with errors may lack a part, which would read as no comments.
function itemOf(raw: unknown): Json | null {
  const error = firstError(raw)
  if (error !== null) {
    throw new HostError('git_error', redactSensitiveLog(error).slice(0, 500), {
      reason: 'unreadable',
    })
  }
  const data = isObject(raw) && isObject(raw.data) ? raw.data : null
  const repository = data && isObject(data.repository) ? data.repository : null
  return repository && isObject(repository.issueOrPullRequest)
    ? repository.issueOrPullRequest
    : null
}

/**
 * Maps the answer to the thread query for `target`. An issue's number that turns out to be a pull
 * request is read as the pull request; the answer's own address wins only when it names the same
 * repository and number, so a reply can never point the tab somewhere else.
 */
export function mapThread(raw: unknown, target: ThreadTarget): ReferenceThread {
  const item = itemOf(raw)
  if (!item) throw new HostError('git_error', t('git.noIssue'), { reason: 'unreadable' })
  const pull = item.__typename === 'PullRequest'
  if (!pull && item.__typename !== 'Issue') {
    throw new HostError('git_error', t('git.unexpected.issue'), { reason: 'unreadable' })
  }
  // A pull request's address never shows an issue; an issue's may show a pull request.
  if (!pull && target.kind === 'pull') {
    throw new HostError('git_error', t('git.unexpected.issue'), { reason: 'unreadable' })
  }
  const kind = pull ? 'pull' : 'issue'
  const answered = threadTargetOf(text(item.url))
  const same =
    answered?.kind === kind &&
    answered.number === target.number &&
    answered.owner.toLowerCase() === target.owner.toLowerCase() &&
    answered.repo.toLowerCase() === target.repo.toLowerCase()
  const url = same
    ? answered.url
    : `${GITHUB_PREFIX}${target.owner}/${target.repo}/${pull ? 'pull' : 'issues'}/${target.number}`
  const comments = pageOf(item.comments)
  const reviews =
    pull && isObject(item.reviews) && Array.isArray(item.reviews.nodes)
      ? item.reviews.nodes.map(reviewOf).filter((r): r is ReferenceThreadItem => r !== null)
      : []
  // Every review read is kept; the comments read ahead of these later fall into place by time.
  const items = [...comments.items, ...reviews].sort((a, b) => a.createdAt - b.createdAt)
  const author = authorOf(item.author)
  return {
    url,
    kind,
    owner: same ? answered.owner : target.owner,
    repo: same ? answered.repo : target.repo,
    number: target.number,
    title: text(item.title),
    body: clip(item.body),
    author,
    ...(pull
      ? { pullState: pullStateOf(item), pull: pullSummaryOf(item, author) }
      : { issueState: issueStateOf(item) }),
    labels: labelsOf(item.labels),
    createdAt: timeOf(item.createdAt) ?? 0,
    updatedAt: timeOf(item.updatedAt) ?? 0,
    locked: item.locked === true,
    commentCount: comments.total,
    items,
    olderCursor: comments.olderCursor,
  }
}

/** Maps the answer to the page query. */
export function mapThreadPage(raw: unknown): ReferenceThreadPage {
  const item = itemOf(raw)
  if (!item) throw new HostError('git_error', t('git.noIssue'), { reason: 'unreadable' })
  const { items, olderCursor } = pageOf(item.comments)
  return { items, olderCursor }
}

function parse(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown
  } catch {
    return undefined
  }
}

export interface ReferenceThreadDeps {
  exec: Exec
  now: () => number
  getTools: (fresh?: boolean) => Promise<GitTools>
  markGhMissing: () => void
  markGhSignedOut: () => void
  /**
   * Looks for gh again, as after installing it, signing in or switching accounts; `own` never joins
   * a look begun earlier. `confirmed` is false when gh's answer was cut short, as by a timeout, and
   * the account is only the one last known.
   */
  confirmTools: (own?: boolean) => Promise<{ tools: GitTools; confirmed: boolean }>
  /** Whether the account last known was confirmed by gh, not kept over a look cut short. */
  toolsConfirmed: () => boolean
  /** The tokens of the environment gh signs in with, which no account switch changes. */
  envTokens: () => string[]
  /**
   * Whether Node logs this process's child processes, options and environment included; Node's
   * own test of NODE_DEBUG when not given.
   */
  logsChildren?: () => boolean
  /** A comment went up, so what the reference's card counts is out of date. */
  onCommented: (target: ThreadTarget) => Promise<unknown> | undefined
}

export interface ReferenceThreads {
  thread: (url: string, fresh?: boolean) => Promise<ReferenceThread>
  page: (url: string, before: string) => Promise<ReferenceThreadPage>
  /** A pull request's changed files. */
  pullFiles: (url: string, fresh?: boolean) => Promise<ReferencePullFiles>
  /** The review threads on a pull request's lines. */
  pullThreads: (url: string, fresh?: boolean) => Promise<ReferencePullThreads>
  /** The checks and waiting workflow runs of a pull request's latest commit. */
  pullChecks: (url: string, fresh?: boolean) => Promise<ReferencePullChecks>
  /** Posts a comment as `account`, the gh account the window knows, or not at all. */
  comment: (url: string, body: string, account: string) => Promise<ReferenceThreadItem>
  /**
   * Replies to a review thread of the pull request at `url` as `account`, once that account has
   * seen the thread is on exactly that pull request and that it may answer it. Never resolves or
   * reopens one.
   */
  reply: (
    url: string,
    threadId: string,
    body: string,
    account: string,
  ) => Promise<PullRequestDiscussionComment>
  /** Forgets every conversation read, as when the account gh uses may have changed. */
  clear: () => void
}

/** The tokens in `env` gh takes over any account it stores, and no account switch changes. */
export function ghEnvTokens(env: Readonly<Record<string, string | undefined>>): string[] {
  return GH_TOKEN_VARIABLES.map((name) => (env[name] ?? '').trim()).filter((token) => token !== '')
}

/** Node's own test of NODE_DEBUG, wildcards included, as its child process logging makes it. */
function nodeLogsChildren(): boolean {
  return debuglog('child_process').enabled
}

/** The git service's methods for a reference's conversation, each run as `track` keeps count. */
export function threadMethods(
  threads: ReferenceThreads,
  track: <T>(promise: Promise<T>) => Promise<T>,
) {
  return {
    referenceThread: (url: string, fresh?: boolean) => track(threads.thread(url, fresh)),
    referenceThreadPage: (url: string, before: string) => track(threads.page(url, before)),
    referencePullFiles: (url: string, fresh?: boolean) => track(threads.pullFiles(url, fresh)),
    referencePullThreads: (url: string, fresh?: boolean) => track(threads.pullThreads(url, fresh)),
    referencePullChecks: (url: string, fresh?: boolean) => track(threads.pullChecks(url, fresh)),
    commentOnReference: (url: string, body: string, account: string) =>
      track(threads.comment(url, body, account)),
    replyToReferenceThread: (url: string, threadId: string, body: string, account: string) =>
      track(threads.reply(url, threadId, body, account)),
  }
}

/**
 * The answer GitHub gave a failed command, such as "Issue is locked", else gh's own words, with each
 * of `secrets` replaced whole before any of it is cut.
 */
function ghMessage(result: ExecResult, secrets: readonly string[] = []): string {
  const json = parse(result.stdout.trim())
  let message = isObject(json) ? text(json.message).trim() : ''
  message ||= failureText(result)
  for (const secret of secrets) message = message.split(secret).join('[redacted]')
  return redactSensitiveLog(message).slice(0, 500)
}

/** A write's runs of gh, all as one account and inside one budget. */
interface BoundGh {
  run: (
    args: readonly string[],
    stdin: string,
    timeoutMs: number,
    queueMs: number,
  ) => Promise<ExecResult>
  /** What gh said about a failed run, with no token it was given in it. */
  said: (result: ExecResult) => string
  /** Whether a run that never started was stopped by the account changing. */
  changed: (result: ExecResult) => boolean
}

function isNotFound(error: unknown): boolean {
  return error instanceof HostError && error.code === 'not_found'
}

/** Keeps `value` as the newest of `map`, letting the oldest go past `limit`. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function createReferenceThreads(deps: ReferenceThreadDeps): ReferenceThreads {
  const cache = new Map<string, { at: number; value: ReferenceThread }>()
  const loads = new Map<string, { generation: number; promise: Promise<ReferenceThread> }>()
  // Bumped by a comment, so a read that started before it never fills the cache after it.
  const generations = new Map<string, number>()
  const generationOf = (key: string) => generations.get(key) ?? 0
  // The addresses a transferred issue was read at, by where it lives now.
  const aliases = new Map<string, Set<string>>()
  // A pull request's files and checks, by its key and the part read.
  const pullCache = new Map<string, { at: number; value: unknown }>()
  const pullLoads = new Map<string, Promise<unknown>>()
  // Bumped by `clear`, so a read that started before it never fills the cache after it, nor
  // answers with what another account could see.
  let cleared = 0
  // Comments on their way, stopped by `clear` while they wait their turn.
  const writing = new Set<AbortController>()
  let accountCheckedAt = -Infinity

  function accountChanged(writing = false): HostError {
    const message = writing ? t('git.thread.accountChanged') : t('git.accountChanged')
    return new HostError('unavailable', message, { reason: 'account-changed' })
  }

  function accountUnconfirmed(): HostError {
    return new HostError('unavailable', t('git.thread.accountUnconfirmed'), {
      reason: 'account-unconfirmed',
    })
  }

  // Nothing went up, and nothing will: each of these stops a comment before gh posts it.
  function notSent(key: 'accountUnpinned' | 'debugLogging' | 'tooSlow'): HostError {
    return new HostError('git_error', t(`git.thread.${key}`), { reason: 'refused' })
  }

  /** `promise`, or a refusal once `ms` has passed without it. */
  async function inTime<T>(promise: Promise<T>, ms: number): Promise<T> {
    if (ms <= 0) throw notSent('tooSlow')
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(notSent('tooSlow')), ms)
    })
    try {
      return await Promise.race([promise, late])
    } finally {
      clearTimeout(timer)
    }
  }

  // An answer read under an account gh no longer uses is never given.
  function sameAccount(epoch: number): void {
    if (epoch !== cleared) throw accountChanged()
  }

  function invalidate(key: string): void {
    for (const each of [key, ...(aliases.get(key) ?? [])]) {
      generations.set(each, generationOf(each) + 1)
      cache.delete(each)
    }
  }

  // Issues and pull requests share one number, so the cache does too; a pull request's address
  // still never shows an issue.
  function checked(value: ReferenceThread, target: ThreadTarget): ReferenceThread {
    if (target.kind === 'pull' && value.kind !== 'pull') {
      throw new HostError('git_error', t('git.unexpected.issue'), { reason: 'unreadable' })
    }
    return value
  }

  function fail(kind: ReferenceErrorKind, message: string, target: ThreadTarget): never {
    if (kind === 'gh-missing') {
      deps.markGhMissing()
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (kind === 'gh-signed-out') {
      deps.markGhSignedOut()
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    if (kind === 'not-found') {
      const text = t('git.referenceNotFound', { number: String(target.number) })
      throw new HostError('not_found', text, { reason: 'not-found' })
    }
    if (kind === 'network') throw new HostError('unavailable', message, { reason: 'network' })
    throw new HostError('git_error', message, { reason: 'unreadable' })
  }

  /**
   * Waits for gh to be signed in, and for a look at its account already under way. A refresh
   * (`again`) looks again when gh was not ready, its account unconfirmed or the last look old,
   * since gh may be there, signed in or switched to another account by now; `own` looks again
   * whatever, with a look of its own. `confirmed` says whether gh confirmed the account.
   */
  async function requireGh(
    again = false,
    own = false,
  ): Promise<{ tools: GitTools; confirmed: boolean }> {
    let tools = await deps.getTools()
    let confirmed = deps.toolsConfirmed()
    const old = deps.now() - accountCheckedAt >= ACCOUNT_CHECK_MS
    if (own || (again && (tools.gh.state !== 'ready' || !confirmed || old))) {
      ;({ tools, confirmed } = await deps.confirmTools(own))
      // A look cut short confirms nothing, so the next refresh looks again.
      if (confirmed) accountCheckedAt = deps.now()
    }
    if (tools.gh.state === 'not-installed') {
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (tools.gh.state === 'signed-out') {
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    return { tools, confirmed }
  }

  /**
   * The token gh keeps for `account`, which makes a command act as that account whichever one gh
   * has active, or null when gh has none for it, as an older gh or a token from the environment.
   */
  async function tokenOf(
    account: string,
    signal: AbortSignal,
    left: number,
  ): Promise<string | null> {
    const queue = Math.min(TOKEN_QUEUE_MS, left - TOKEN_TIMEOUT_MS)
    if (queue < MIN_QUEUE_MS) throw notSent('tooSlow')
    const result = await deps.exec('gh', [...ACCOUNT_TOKEN_ARGS, account], {
      cwd: homedir(),
      timeoutMs: TOKEN_TIMEOUT_MS,
      queueTimeoutMs: queue,
      // It ends in time to leave the comment's run its own share of what is left.
      deadlineMs: Date.now() + left,
      signal,
    })
    if (result.failure === 'not-found') {
      deps.markGhMissing()
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    const token = result.stdout.trim()
    return result.failure === null && result.code === 0 && TOKEN.test(token) ? token : null
  }

  function unconfirmed(): HostError {
    return new HostError('unavailable', t('git.thread.unconfirmed'), { reason: 'unconfirmed' })
  }

  function replyRefused(): HostError {
    return new HostError('forbidden', t('git.thread.replyRefused'), { reason: 'refused' })
  }

  /**
   * Runs `write` with gh bound to `account`: the account gh has active, confirmed by a look begun
   * after the write was asked for, and only when that is the account the window knew, never one gh
   * merely stores. Each run of it goes as that account, by its own token or the environment's,
   * inside one budget that leaves `later` for the runs after the token, and stops when `clear`
   * says the account changed.
   */
  async function asAccount<T>(
    account: string,
    later: number,
    write: (gh: BoundGh) => Promise<T>,
  ): Promise<T> {
    const deadline = deps.now() + COMMENT_BUDGET_MS
    const left = () => deadline - deps.now()
    const epoch = cleared
    const stop = new AbortController()
    writing.add(stop)
    try {
      const after = TOKEN_TIMEOUT_MS + MIN_QUEUE_MS + later
      const { tools, confirmed } = await inTime(requireGh(false, true), left() - after)
      if (!confirmed) throw accountUnconfirmed()
      if (tools.gh.account !== account) throw accountChanged(true)
      // Then it is bound to that account, so a switch while it waits its turn changes nothing.
      // A token from the environment already binds it, since gh takes that over any switch.
      let token: string | null = null
      if (deps.envTokens().length === 0) {
        // Node's own child process logging would print the token handed to gh.
        if ((deps.logsChildren ?? nodeLogsChildren)()) throw notSent('debugLogging')
        token = await tokenOf(account, stop.signal, left() - later)
        // An older gh keeps no token per account, so nothing would hold it to this one.
        if (token === null) throw notSent('accountUnpinned')
      }
      // What gh said never carries a token it signed in with, whatever form it took.
      const secrets = token !== null ? [token] : deps.envTokens()
      const env = token !== null ? { env: { GH_TOKEN: token } } : {}
      const changed = () => stop.signal.aborted || epoch !== cleared
      return await write({
        async run(args, stdin, timeoutMs, queueMs) {
          if (changed()) throw accountChanged(true)
          const queue = Math.min(queueMs, left() - timeoutMs)
          if (queue < MIN_QUEUE_MS) throw notSent('tooSlow')
          return deps.exec('gh', [...args], {
            cwd: homedir(),
            timeoutMs,
            queueTimeoutMs: queue,
            // Its wait counts too, and it never starts short of a whole run.
            deadlineMs: Date.now() + left(),
            stdin,
            signal: stop.signal,
            ...env,
          })
        },
        said: (result) => ghMessage(result, secrets),
        // The account changed while it waited its turn, so gh never ran as the one meant.
        changed: (result) => result.durationMs === undefined && changed(),
      })
    } finally {
      writing.delete(stop)
    }
  }

  /** Throws unless a write's run of gh went through, saying whether it may have gone up. */
  function settle(result: ExecResult, gh: BoundGh, target: ThreadTarget): void {
    if (gh.changed(result)) throw accountChanged(true)
    if (result.failure === 'not-found') fail('gh-missing', '', target)
    // Only a run has a duration; a command that timed out waiting for its turn never ran.
    const ran = result.durationMs !== undefined
    if (
      result.failure === 'spawn' ||
      result.failure === 'cwd-missing' ||
      (result.failure !== null && !ran)
    ) {
      // gh never ran, so nothing went up.
      throw new HostError('git_error', t('git.thread.failed', { reason: gh.said(result) }), {
        reason: 'refused',
      })
    }
    // gh ran and was stopped: the write may have gone up before it was.
    if (result.failure !== null) throw unconfirmed()
    if (result.code !== 0) {
      const kind = classifyReferenceFailure(result)
      if (kind === 'gh-missing' || kind === 'gh-signed-out' || kind === 'not-found') {
        fail(kind, '', target)
      }
      // A dropped connection may have lost GitHub's answer after the write went up.
      if (kind === 'network') throw unconfirmed()
      throw new HostError('git_error', t('git.thread.failed', { reason: gh.said(result) }), {
        reason: 'refused',
      })
    }
  }

  async function query(
    args: string[],
    target: ThreadTarget,
    maxBuffer = THREAD_MAX_BUFFER,
  ): Promise<unknown> {
    const result = await execReferenceWithRetry(deps.exec, args, homedir(), { maxBuffer })
    if (result.failure !== null || result.code !== 0) {
      const failed = referenceFailure(result)
      if (!failed.ok) fail(failed.kind, redactSensitiveLog(failed.message), target)
    }
    const json = parse(result.stdout)
    if (json === undefined) fail('unreadable', t('git.failure.ghNotJson'), target)
    const kind = classifyGraphQlReferencePayload(json)
    if (kind === 'gh-signed-out' || kind === 'not-found') fail(kind, '', target)
    return json
  }

  // The head commit's workflow runs, or undefined when they can't be read, as without access to
  // the repository's Actions: the checks still show what they can, and the sign-in stays as it is.
  async function readWorkflowRuns(target: PullTarget, headOid: string): Promise<unknown> {
    const args = workflowRunsArgs(target, headOid)
    const result = await execReferenceWithRetry(deps.exec, args, homedir(), {
      maxBuffer: THREAD_MAX_BUFFER,
    }).catch(() => null)
    if (!result || result.failure !== null || result.code !== 0) return undefined
    return parse(result.stdout)
  }

  async function read(target: ThreadTarget): Promise<ReferenceThread> {
    try {
      return mapThread(await query(threadArgs(target), target), target)
    } catch (error) {
      if (target.kind !== 'issue' || !isNotFound(error)) throw error
      // GraphQL does not follow a transfer, but REST redirects the old address to the new one.
      const location = await execReferenceWithRetry(
        deps.exec,
        issueLocationArgs(target.url),
        homedir(),
      )
      const moved = location.code === 0 ? threadTargetOf(location.stdout.trim()) : null
      if (!moved || threadKey(moved) === threadKey(target)) throw error
      return mapThread(await query(threadArgs(moved), moved), moved)
    }
  }

  function targetOf(url: string): ThreadTarget {
    const target = threadTargetOf(url)
    if (!target) throw new HostError('invalid_params', t('git.notIssueUrl'))
    return target
  }

  function pullTargetOf(url: string): ThreadTarget {
    const target = targetOf(url)
    if (target.kind !== 'pull') throw new HostError('invalid_params', t('git.notIssueUrl'))
    return target
  }

  // One read at a time per pull request and part, kept briefly; a refresh reads again.
  async function pullRead<T>(key: string, fresh: boolean, read: () => Promise<T>): Promise<T> {
    const { confirmed } = await requireGh(fresh)
    const epoch = cleared
    const cached = pullCache.get(key)
    if (!fresh && confirmed && cached && deps.now() - cached.at < THREAD_CACHE_MS) {
      return cached.value as T
    }
    const running = pullLoads.get(key) as Promise<T> | undefined
    if (running && !fresh) {
      const value = await running
      sameAccount(epoch)
      return value
    }
    const run = async () => {
      const value = await read()
      // Only the newest read writes: an older one, or one from before a clear, ends unseen.
      if (confirmed && epoch === cleared && pullLoads.get(key) === promise) {
        remember(pullCache, key, { at: deps.now(), value }, PULL_CACHE_SIZE)
      }
      return value
    }
    const promise = run().finally(() => {
      if (pullLoads.get(key) === promise) pullLoads.delete(key)
    })
    pullLoads.set(key, promise)
    const value = await promise
    sameAccount(epoch)
    return value
  }

  async function readFiles(target: ThreadTarget): Promise<{
    files: ReferencePullFile[]
    truncated: boolean
  }> {
    const files: ReferencePullFile[] = []
    for (let page = 1; files.length < REFERENCE_PULL_FILES; page++) {
      const raw = await query(pullFilesArgs(target, page), target, PULL_FILES_MAX_BUFFER)
      const read = mapPullFiles(raw)
      files.push(...read)
      const full = Array.isArray(raw) && raw.length >= PULL_FILES_PAGE
      if (!full) return { files, truncated: false }
    }
    return { files, truncated: true }
  }

  return {
    async thread(url, fresh = false) {
      const target = targetOf(url)
      const key = threadKey(target)
      // What was read is kept for an account gh confirmed, never one only last known.
      const { confirmed } = await requireGh(fresh)
      const epoch = cleared
      const generation = generationOf(key)
      const cached = cache.get(key)
      if (!fresh && confirmed && cached && deps.now() - cached.at < THREAD_CACHE_MS) {
        return checked(cached.value, target)
      }
      const running = loads.get(key)
      let promise: Promise<ReferenceThread>
      if (running && running.generation === generation) {
        promise = running.promise
      } else {
        const load = (async () => {
          const value = await read(target)
          const now = threadTargetOf(value.url)
          const nowKey = now ? threadKey(now) : key
          if (nowKey !== key) aliases.set(nowKey, (aliases.get(nowKey) ?? new Set()).add(key))
          // Only a read under an account gh confirmed is kept for others to be answered from.
          if (confirmed && generationOf(key) === generation) {
            remember(cache, key, { at: deps.now(), value }, THREAD_CACHE_SIZE)
          }
          return value
        })().finally(() => {
          if (loads.get(key)?.promise === load) loads.delete(key)
        })
        loads.set(key, { generation, promise: load })
        promise = load
      }
      const value = await promise
      sameAccount(epoch)
      return checked(value, target)
    },

    async page(url, before) {
      const target = targetOf(url)
      const args = threadPageArgs(target, before)
      await requireGh()
      const epoch = cleared
      const page = mapThreadPage(await query(args, target))
      sameAccount(epoch)
      return page
    },

    async pullFiles(url, fresh = false) {
      const target = pullTargetOf(url)
      return pullRead(`${threadKey(target)}\0files`, fresh, () => readFiles(target))
    },

    async pullThreads(url, fresh = false) {
      const target = pullTargetOf(url)
      return pullRead(`${threadKey(target)}\0threads`, fresh, async () => {
        const args = githubDiscussionsArgs(target.owner, target.repo, target.number)
        const mapped = mapGithubDiscussions(await query(args, target), target.url)
        return { threads: replyOnlyThreads(mapped.threads), truncated: mapped.truncated === true }
      })
    },

    async pullChecks(url, fresh = false) {
      const target = pullTargetOf(url)
      return pullRead(`${threadKey(target)}\0checks`, fresh, async () => {
        const read = readPullChecks(await query(pullChecksArgs(target), target))
        if (!read.checks.headOid) return read.checks
        return withWorkflowRuns(read, await readWorkflowRuns(target, read.checks.headOid))
      })
    },

    async comment(url, body, account) {
      const target = targetOf(url)
      const args = commentArgs(target)
      const later = COMMENT_TIMEOUT_MS + MIN_QUEUE_MS
      return asAccount(account, later, async (gh) => {
        const result = await gh.run(args, commentInput(body), COMMENT_TIMEOUT_MS, COMMENT_QUEUE_MS)
        invalidate(threadKey(target))
        settle(result, gh, target)
        deps.onCommented(target)?.catch(() => {})
        // It went up; only its echo is unreadable, which a refresh shows.
        const posted = commentOf(parse(result.stdout))
        if (!posted) throw unconfirmed()
        return posted
      })
    },

    async reply(url, threadId, body, account) {
      const target = pullTargetOf(url)
      const later = CHECK_TIMEOUT_MS + MIN_QUEUE_MS + COMMENT_TIMEOUT_MS + MIN_QUEUE_MS
      return asAccount(account, later, async (gh) => {
        // As the account it goes up as, the thread must be on exactly this pull request, and
        // GitHub must say that account may answer it; an id from elsewhere never gets a reply.
        const check = await gh.run(
          GRAPHQL_INPUT_ARGS,
          threadCheckInput(threadId),
          CHECK_TIMEOUT_MS,
          CHECK_QUEUE_MS,
        )
        if (gh.changed(check)) throw accountChanged(true)
        if (check.failure === 'not-found') fail('gh-missing', '', target)
        const json = check.failure === null && check.code === 0 ? parse(check.stdout) : undefined
        if (json === undefined) {
          const kind = check.failure === null ? classifyReferenceFailure(check) : null
          if (kind === 'gh-missing' || kind === 'gh-signed-out') fail(kind, '', target)
          if (kind === 'not-found') throw replyRefused()
          throw new HostError('git_error', t('git.thread.failed', { reason: gh.said(check) }), {
            reason: 'refused',
          })
        }
        const verdict = threadCheckVerdict(json, target, account)
        if (verdict === 'account') throw accountChanged(true)
        if (verdict !== 'ok') throw replyRefused()
        const result = await gh.run(
          GRAPHQL_INPUT_ARGS,
          threadReplyInput(threadId, body),
          COMMENT_TIMEOUT_MS,
          COMMENT_QUEUE_MS,
        )
        // Whatever came of it, the threads read before are read again.
        const key = `${threadKey(target)}\0threads`
        pullCache.delete(key)
        pullLoads.delete(key)
        settle(result, gh, target)
        try {
          return mapGithubReplyResult(parse(result.stdout))
        } catch {
          // It went up; only its echo is unreadable, which a refresh shows.
          throw unconfirmed()
        }
      })
    },

    clear() {
      cache.clear()
      aliases.clear()
      pullCache.clear()
      pullLoads.clear()
      for (const stop of writing) stop.abort()
      cleared++
      for (const key of loads.keys()) generations.set(key, generationOf(key) + 1)
    },
  }
}
