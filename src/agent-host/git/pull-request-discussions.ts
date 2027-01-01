// On-demand pull/merge request review discussions: read, reply, and resolve/reopen via the user's
// own `gh` or `glab`, scoped strictly to the project's current PR/MR.

import {
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  isRepositoryName,
  type GitLabRepository,
  type PullRequest,
} from '@shared/git'
import {
  MAX_DISCUSSION_COMMENT_BODY_CHARS,
  MAX_DISCUSSION_COMMENTS_PER_THREAD,
  MAX_DISCUSSION_THREADS,
  type PullRequestDiscussionAuthor,
  type PullRequestDiscussionComment,
  type PullRequestDiscussions,
  type PullRequestDiscussionSide,
  type PullRequestDiscussionThread,
} from '@shared/git-discussions'
import { HostError } from '../errors'
import { t } from '../i18n'
import { LocalizedError } from '../localized-error'
import { failureText, GH_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import { redactSensitiveLog } from './github'
import { gitlabEnvForRemote } from './gitlab'
import { MAX_OUTPUT_CHARS } from './pull-request-details'

const DISCUSSIONS_MAX_BUFFER = 4 * 1024 * 1024
const GITLAB_DISCUSSION_ID_RE = /^[0-9A-Za-z_-]{1,128}$/
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
  }
  return null
}

function timeOf(value: unknown): number | null {
  const parsed = Date.parse(text(value))
  return Number.isNaN(parsed) || parsed <= 0 ? null : parsed
}

function safeHttpsUrl(value: unknown, allowHttp = false): string | null {
  const raw = text(value).trim()
  const parsed = URL.parse(raw)
  if (!parsed) return null
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) return null
  if (parsed.username || parsed.password) return null
  return raw
}

function safeGithubAvatarUrl(value: unknown): string | null {
  const url = safeHttpsUrl(value)
  if (!url) return null
  const host = URL.parse(url)?.hostname.toLowerCase() ?? ''
  return host === 'avatars.githubusercontent.com' || host.endsWith('.githubusercontent.com')
    ? url
    : null
}

function sanitizeDiffPath(raw: unknown): string | null {
  const value = text(raw).trim().replace(/\\/g, '/')
  if (!value || value.includes('\0')) return null
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null
  const segments = value.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  return value
}

function clipCommentBody(raw: unknown): string {
  const cleaned = text(raw).replace(/\0/g, '').trimEnd()
  if (cleaned.length <= MAX_DISCUSSION_COMMENT_BODY_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_DISCUSSION_COMMENT_BODY_CHARS - 1)}…`
}

function redactAndClipError(raw: string): string {
  const cleaned = redactSensitiveLog(raw.replace(ANSI_RE, '')).replace(/\s+/g, ' ').trim()
  if (cleaned.length <= MAX_OUTPUT_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_OUTPUT_CHARS - 1)}…`
}

function extractCliErrorMessage(result: ExecResult): string {
  const body = parseJson(result.stdout)
  if (isObject(body)) {
    if (Array.isArray(body.errors)) {
      for (const entry of body.errors) {
        if (isObject(entry) && text(entry.message).trim()) {
          return redactAndClipError(text(entry.message))
        }
      }
    }
    for (const candidate of [body.message, body.error]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return redactAndClipError(candidate)
      }
    }
  }
  return redactAndClipError(failureText(result))
}

function assertGithubPr(owner: string, repo: string, number: number): void {
  if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
    throw new LocalizedError({ key: 'git.notRepositoryName', params: { name: `${owner}/${repo}` } })
  }
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new LocalizedError({ key: 'git.unexpected.pullRequestUrl' })
  }
}

function assertGitlabDiscussionId(threadId: string): void {
  if (!GITLAB_DISCUSSION_ID_RE.test(threadId)) {
    throw new HostError('invalid_params', t('git.discussions.notFound'))
  }
}

// GitHub GraphQL

const GITHUB_DISCUSSIONS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      url
      reviewThreads(first: ${MAX_DISCUSSION_THREADS}) {
        pageInfo { hasNextPage }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          startLine
          originalStartLine
          diffSide
          viewerCanReply
          viewerCanResolve
          viewerCanUnresolve
          comments(first: ${MAX_DISCUSSION_COMMENTS_PER_THREAD}) {
            pageInfo { hasNextPage }
            nodes {
              id
              body
              createdAt
              updatedAt
              url
              author {
                __typename
                login
                avatarUrl
                ... on User { name }
              }
            }
          }
        }
      }
    }
  }
}`

const GITHUB_REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id
      body
      createdAt
      updatedAt
      url
      author {
        __typename
        login
        avatarUrl
        ... on User { name }
      }
    }
  }
}`

const GITHUB_RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`

const GITHUB_UNRESOLVE_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`

/** Arguments for `gh api graphql` reading review threads on a GitHub pull request. */
export function githubDiscussionsArgs(owner: string, repo: string, number: number): string[] {
  assertGithubPr(owner, repo, number)
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${GITHUB_DISCUSSIONS_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ]
}

/** Arguments for `gh api graphql` replying to a GitHub review thread. */
export function githubReplyDiscussionArgs(threadId: string, body: string): string[] {
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${GITHUB_REPLY_MUTATION}`,
    '-f',
    `threadId=${threadId}`,
    '-f',
    `body=${body}`,
  ]
}

/** Arguments for `gh api graphql` resolving or reopening a GitHub review thread. */
export function githubResolveDiscussionArgs(threadId: string, resolved: boolean): string[] {
  return [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    `query=${resolved ? GITHUB_RESOLVE_MUTATION : GITHUB_UNRESOLVE_MUTATION}`,
    '-f',
    `threadId=${threadId}`,
  ]
}

function mapGithubAuthor(raw: unknown): PullRequestDiscussionAuthor | null {
  if (!isObject(raw)) return null
  const rawLogin = text(raw.login).trim()
  if (!rawLogin) return null
  const bot = raw.__typename === 'Bot' || raw.is_bot === true
  const login = bot && !rawLogin.endsWith('[bot]') ? `${rawLogin}[bot]` : rawLogin
  const avatarUrl = safeGithubAvatarUrl(raw.avatarUrl)
  return {
    login,
    name: text(raw.name).trim() || null,
    bot,
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}

function mapGithubComment(raw: unknown): PullRequestDiscussionComment | null {
  if (!isObject(raw)) return null
  const id = text(raw.id).trim()
  if (!id) return null
  const rawUrl = safeHttpsUrl(raw.url)
  const url = rawUrl && URL.parse(rawUrl)?.hostname.toLowerCase() === 'github.com' ? rawUrl : null
  const updatedAt = timeOf(raw.updatedAt)
  return {
    id,
    author: mapGithubAuthor(raw.author),
    body: clipCommentBody(raw.body),
    createdAt: timeOf(raw.createdAt) ?? 0,
    ...(updatedAt !== null ? { updatedAt } : {}),
    url,
  }
}

function normalizeGithubPrUrl(url: string): string {
  const match = GITHUB_PULL_REQUEST_URL.exec(url.trim())
  return match
    ? `https://github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/pull/${match[3]}`
    : url.trim().toLowerCase()
}

/** Parses `gh api graphql` response for PR review threads. */
export function mapGithubDiscussions(raw: unknown, expectedUrl: string): PullRequestDiscussions {
  if (!isObject(raw)) throw new HostError('unavailable', t('git.failure.ghNotJson'))
  const data = isObject(raw.data) ? raw.data : null
  const repo = data && isObject(data.repository) ? data.repository : null
  const pr = repo && isObject(repo.pullRequest) ? repo.pullRequest : null
  if (!pr) {
    if (Array.isArray(raw.errors) && raw.errors.length > 0) {
      const first = isObject(raw.errors[0]) ? text(raw.errors[0].message) : ''
      if (first) throw new HostError('git_error', redactAndClipError(first))
    }
    throw new HostError('unavailable', t('git.discussions.failed'))
  }
  const returnedUrl = text(pr.url).trim()
  if (returnedUrl && normalizeGithubPrUrl(returnedUrl) !== normalizeGithubPrUrl(expectedUrl)) {
    throw new HostError('conflict', t('git.discussions.stale'))
  }

  const reviewThreads = isObject(pr.reviewThreads) ? pr.reviewThreads : null
  const pageInfo = reviewThreads && isObject(reviewThreads.pageInfo) ? reviewThreads.pageInfo : null
  const rawNodes = reviewThreads && Array.isArray(reviewThreads.nodes) ? reviewThreads.nodes : []
  const truncated = pageInfo?.hasNextPage === true || rawNodes.length > MAX_DISCUSSION_THREADS

  const threads: PullRequestDiscussionThread[] = []
  for (const node of rawNodes.slice(0, MAX_DISCUSSION_THREADS)) {
    if (!isObject(node)) continue
    const id = text(node.id).trim()
    if (!id) continue
    const commentsBox = isObject(node.comments) ? node.comments : null
    const rawComments = commentsBox && Array.isArray(commentsBox.nodes) ? commentsBox.nodes : []
    const comments = rawComments
      .slice(0, MAX_DISCUSSION_COMMENTS_PER_THREAD)
      .map(mapGithubComment)
      .filter((item): item is PullRequestDiscussionComment => item !== null)
    if (comments.length === 0) continue

    const line = positiveInt(node.line)
    const rawStart = positiveInt(node.startLine)
    const startLine = line !== null && rawStart !== null && rawStart < line ? rawStart : null
    const originalLine = positiveInt(node.originalLine)
    const rawOriginalStart = positiveInt(node.originalStartLine)
    const originalStartLine =
      originalLine !== null && rawOriginalStart !== null && rawOriginalStart < originalLine
        ? rawOriginalStart
        : null
    const side: PullRequestDiscussionSide =
      text(node.diffSide).toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT'
    const resolved = node.isResolved === true
    const outdated = node.isOutdated === true
    const commentsInfo = commentsBox && isObject(commentsBox.pageInfo) ? commentsBox.pageInfo : null
    const moreComments =
      commentsInfo?.hasNextPage === true || rawComments.length > MAX_DISCUSSION_COMMENTS_PER_THREAD

    threads.push({
      id,
      path: sanitizeDiffPath(node.path),
      line,
      startLine,
      originalLine,
      originalStartLine,
      side,
      resolved,
      outdated,
      canReply: node.viewerCanReply !== false,
      canResolve: node.viewerCanResolve !== false,
      canUnresolve: node.viewerCanUnresolve !== false,
      comments,
      ...(moreComments ? { moreComments: true } : {}),
    })
  }

  return {
    provider: 'github',
    url: expectedUrl,
    threads,
    ...(truncated ? { truncated: true } : {}),
  }
}

/** Parses `gh api graphql` response for adding a reply to a review thread. */
export function mapGithubReplyResult(raw: unknown): PullRequestDiscussionComment {
  if (!isObject(raw)) throw new HostError('unavailable', t('git.failure.ghNotJson'))
  const data = isObject(raw.data) ? raw.data : null
  const reply =
    data && isObject(data.addPullRequestReviewThreadReply)
      ? data.addPullRequestReviewThreadReply
      : null
  const mapped = reply ? mapGithubComment(reply.comment) : null
  if (mapped) return mapped
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    const first = isObject(raw.errors[0]) ? text(raw.errors[0].message) : ''
    if (first) throw new HostError('git_error', redactAndClipError(first))
  }
  throw new HostError('git_error', t('git.discussions.failed'))
}

/** Parses `gh api graphql` response for resolving or reopening a review thread. */
export function mapGithubResolveResult(
  raw: unknown,
  resolved: boolean,
): { id: string; resolved: boolean } {
  if (!isObject(raw)) throw new HostError('unavailable', t('git.failure.ghNotJson'))
  const data = isObject(raw.data) ? raw.data : null
  const key = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
  const payload = data && isObject(data[key]) ? data[key] : null
  const thread = payload && isObject(payload.thread) ? payload.thread : null
  const id = thread ? text(thread.id).trim() : ''
  if (id && typeof thread?.isResolved === 'boolean') {
    return { id, resolved: thread.isResolved }
  }
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    const first = isObject(raw.errors[0]) ? text(raw.errors[0].message) : ''
    if (first) throw new HostError('git_error', redactAndClipError(first))
  }
  throw new HostError('git_error', t('git.discussions.failed'))
}

// GitLab REST

function gitlabMrPath(pr: Pick<PullRequest, 'owner' | 'repo' | 'number'>): string {
  return `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}/merge_requests/${pr.number}`
}

/** Arguments for `glab api` listing merge request discussions. */
export function gitlabDiscussionsArgs(
  pr: Pick<PullRequest, 'owner' | 'repo' | 'number'>,
): string[] {
  return ['api', `${gitlabMrPath(pr)}/discussions?per_page=${MAX_DISCUSSION_THREADS}`]
}

/** Arguments for `glab api` replying to a GitLab merge request discussion. */
export function gitlabReplyDiscussionArgs(
  pr: Pick<PullRequest, 'owner' | 'repo' | 'number'>,
  threadId: string,
  body: string,
): string[] {
  assertGitlabDiscussionId(threadId)
  return [
    'api',
    '--method',
    'POST',
    `${gitlabMrPath(pr)}/discussions/${threadId}/notes`,
    '-f',
    `body=${body}`,
  ]
}

/** Arguments for `glab api` resolving or reopening a GitLab merge request discussion. */
export function gitlabResolveDiscussionArgs(
  pr: Pick<PullRequest, 'owner' | 'repo' | 'number'>,
  threadId: string,
  resolved: boolean,
): string[] {
  assertGitlabDiscussionId(threadId)
  return [
    'api',
    '--method',
    'PUT',
    `${gitlabMrPath(pr)}/discussions/${threadId}`,
    '-F',
    `resolved=${resolved ? 'true' : 'false'}`,
  ]
}

function mapGitlabAuthor(raw: unknown): PullRequestDiscussionAuthor | null {
  if (!isObject(raw)) return null
  const login = text(raw.username).trim() || text(raw.login).trim()
  if (!login) return null
  const avatarUrl = safeHttpsUrl(raw.avatar_url, true)
  return {
    login,
    name: text(raw.name).trim() || null,
    bot: raw.bot === true,
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}

function mapGitlabNote(raw: unknown, mrUrl: string): PullRequestDiscussionComment | null {
  if (!isObject(raw)) return null
  const numericId = positiveInt(raw.id)
  const id = numericId !== null ? String(numericId) : text(raw.id).trim()
  if (!id) return null
  const cleanMrUrl = mrUrl.replace(/\/+$/, '')
  const url =
    numericId !== null && safeHttpsUrl(cleanMrUrl, true) ? `${cleanMrUrl}#note_${numericId}` : null
  const updatedAt = timeOf(raw.updated_at)
  return {
    id,
    author: mapGitlabAuthor(raw.author),
    body: clipCommentBody(raw.body),
    createdAt: timeOf(raw.created_at) ?? 0,
    ...(updatedAt !== null ? { updatedAt } : {}),
    url,
  }
}

/** Parses `glab api .../discussions` response for a GitLab merge request. */
export function mapGitlabDiscussions(raw: unknown, mrUrl: string): PullRequestDiscussions {
  if (!Array.isArray(raw)) throw new HostError('unavailable', t('git.failure.glabNotJson'))
  const truncated = raw.length >= MAX_DISCUSSION_THREADS
  const threads: PullRequestDiscussionThread[] = []

  for (const item of raw.slice(0, MAX_DISCUSSION_THREADS)) {
    if (!isObject(item)) continue
    const id = text(item.id).trim()
    if (!id || !GITLAB_DISCUSSION_ID_RE.test(id)) continue
    const rawNotes = Array.isArray(item.notes) ? item.notes.filter(isObject) : []
    const userNotes = rawNotes.filter((note) => note.system !== true)
    if (userNotes.length === 0) continue

    const hasDiscussionSignal = userNotes.some(
      (note) =>
        note.resolvable === true ||
        text(note.type) === 'DiffNote' ||
        text(note.type) === 'DiscussionNote' ||
        isObject(note.position),
    )
    if (!hasDiscussionSignal) continue

    const comments = userNotes
      .slice(0, MAX_DISCUSSION_COMMENTS_PER_THREAD)
      .map((note) => mapGitlabNote(note, mrUrl))
      .filter((comment): comment is PullRequestDiscussionComment => comment !== null)
    if (comments.length === 0) continue

    const positioned = userNotes.find((note) => isObject(note.position))
    const pos = positioned && isObject(positioned.position) ? positioned.position : null
    const newLine = pos ? positiveInt(pos.new_line) : null
    const oldLine = pos ? positiveInt(pos.old_line) : null
    const side: PullRequestDiscussionSide =
      newLine !== null ? 'RIGHT' : oldLine !== null ? 'LEFT' : 'RIGHT'
    const line = newLine ?? oldLine
    const diffPath = pos
      ? sanitizeDiffPath(
          side === 'LEFT'
            ? text(pos.old_path) || text(pos.new_path)
            : text(pos.new_path) || text(pos.old_path),
        )
      : null
    const lineRange = pos && isObject(pos.line_range) ? pos.line_range : null
    const rangeStart = lineRange && isObject(lineRange.start) ? lineRange.start : null
    const rawStart = rangeStart
      ? positiveInt(side === 'LEFT' ? rangeStart.old_line : rangeStart.new_line)
      : null
    const startLine = line !== null && rawStart !== null && rawStart < line ? rawStart : null
    const outdated =
      positioned?.outdated === true || (pos !== null && newLine === null && oldLine === null)

    const resolvableNotes = userNotes.filter((note) => note.resolvable === true)
    const canToggle = resolvableNotes.length > 0
    const resolved = canToggle && resolvableNotes.every((note) => note.resolved === true)

    threads.push({
      id,
      path: diffPath,
      line,
      startLine,
      originalLine: line,
      originalStartLine: startLine,
      side,
      resolved,
      outdated,
      canReply: true,
      canResolve: canToggle,
      canUnresolve: canToggle,
      comments,
    })
  }

  return {
    provider: 'gitlab',
    url: mrUrl,
    threads,
    ...(truncated ? { truncated: true } : {}),
  }
}

/** Parses `glab api -X POST .../discussions/:id/notes` response. */
export function mapGitlabReplyResult(raw: unknown, mrUrl: string): PullRequestDiscussionComment {
  const mapped = mapGitlabNote(raw, mrUrl)
  if (!mapped) throw new HostError('git_error', t('git.discussions.failed'))
  return mapped
}

/** Parses `glab api -X PUT .../discussions/:id` response. */
export function mapGitlabResolveResult(
  raw: unknown,
  threadId: string,
  expectedResolved: boolean,
): { id: string; resolved: boolean } {
  if (!isObject(raw)) throw new HostError('unavailable', t('git.failure.glabNotJson'))
  const id = text(raw.id).trim() || threadId
  const rawNotes = Array.isArray(raw.notes) ? raw.notes.filter(isObject) : []
  const resolvable = rawNotes.filter((note) => note.system !== true && note.resolvable === true)
  const resolved =
    resolvable.length > 0
      ? resolvable.every((note) => note.resolved === true)
      : typeof raw.resolved === 'boolean'
        ? raw.resolved
        : expectedResolved
  return { id, resolved }
}

// Execution wrappers

async function execJson(
  exec: Exec,
  cwd: string,
  file: 'gh' | 'glab',
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<unknown> {
  const result = await exec(file, args, {
    cwd,
    timeoutMs: GH_TIMEOUT_MS,
    maxBuffer: DISCUSSIONS_MAX_BUFFER,
    ...(env ? { env } : {}),
  })
  if (result.failure !== null || result.code !== 0) {
    throw new HostError('git_error', extractCliErrorMessage(result))
  }
  const parsed = parseJson(result.stdout)
  if (parsed === null) {
    throw new HostError(
      'unavailable',
      t(file === 'gh' ? 'git.failure.ghNotJson' : 'git.failure.glabNotJson'),
    )
  }
  return parsed
}

/** Reads all review discussion threads for `pr` via the user's `gh` or `glab`. */
export async function readPullRequestDiscussions(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository | null,
  env: NodeJS.ProcessEnv,
): Promise<PullRequestDiscussions> {
  if (pr.provider === 'gitlab') {
    if (!gitlab) throw new HostError('conflict', t('git.discussions.stale'))
    const raw = await execJson(
      exec,
      cwd,
      'glab',
      gitlabDiscussionsArgs(pr),
      gitlabEnvForRemote(gitlab, env),
    )
    return mapGitlabDiscussions(raw, pr.url)
  }
  const raw = await execJson(exec, cwd, 'gh', githubDiscussionsArgs(pr.owner, pr.repo, pr.number))
  return mapGithubDiscussions(raw, pr.url)
}

/** Posts a reply to `threadId` on `pr` via the user's `gh` or `glab`. */
export async function replyToPullRequestDiscussion(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository | null,
  env: NodeJS.ProcessEnv,
  threadId: string,
  body: string,
): Promise<PullRequestDiscussionComment> {
  if (pr.provider === 'gitlab') {
    if (!gitlab) throw new HostError('conflict', t('git.discussions.stale'))
    const raw = await execJson(
      exec,
      cwd,
      'glab',
      gitlabReplyDiscussionArgs(pr, threadId, body),
      gitlabEnvForRemote(gitlab, env),
    )
    return mapGitlabReplyResult(raw, pr.url)
  }
  const raw = await execJson(exec, cwd, 'gh', githubReplyDiscussionArgs(threadId, body))
  return mapGithubReplyResult(raw)
}

/** Resolves or reopens `threadId` on `pr` via the user's `gh` or `glab`. */
export async function resolvePullRequestDiscussion(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository | null,
  env: NodeJS.ProcessEnv,
  threadId: string,
  resolved: boolean,
): Promise<{ id: string; resolved: boolean }> {
  if (pr.provider === 'gitlab') {
    if (!gitlab) throw new HostError('conflict', t('git.discussions.stale'))
    const raw = await execJson(
      exec,
      cwd,
      'glab',
      gitlabResolveDiscussionArgs(pr, threadId, resolved),
      gitlabEnvForRemote(gitlab, env),
    )
    return mapGitlabResolveResult(raw, threadId, resolved)
  }
  const raw = await execJson(exec, cwd, 'gh', githubResolveDiscussionArgs(threadId, resolved))
  return mapGithubResolveResult(raw, resolved)
}
