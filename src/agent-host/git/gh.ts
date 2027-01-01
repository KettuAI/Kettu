// Runs the read-only GitHub CLI commands. Nothing here ever writes to GitHub.

import type { AutoFixContext, AutoFixFailedCheckLog } from '@shared/autofix'
import {
  classifyReferenceErrorMessage,
  GENUINE_GH_AUTH_FAILURE,
  GH_TOKEN_VARIABLES,
  GITHUB_ISSUE_URL,
  TRANSIENT_GH_NETWORK_ERROR,
  type GhTokenVariable,
  type GitTools,
  type Issue,
  type PullRequest,
  type PullRequestStackLookup,
  type ReferenceErrorKind,
  type RepositoryReferenceSearchResult,
  type RepositoryReferenceUnavailableReason,
  type StackUnavailableReason,
} from '@shared/git'
import { t, tEnglish } from '../i18n'
import { logText } from '../localized-error'
import {
  describeFailure,
  failureText,
  GH_TIMEOUT_MS,
  GIT_TIMEOUT_MS,
  type Exec,
  type ExecResult,
} from './exec'
import {
  AUTH_STATUS_ARGS,
  AUTH_STATUS_JSON_ARGS,
  AUTH_TOKEN_ARGS,
  classifyCheckFailure,
  extractRunIdFromUrl,
  issueArgs,
  issueLocationArgs,
  listArgs,
  logFailedArgs,
  mapAvatarUrl,
  mapIssue,
  mapPullRequest,
  mapPullRequestHeads,
  mapPullRequestReviewContext,
  mapPullRequestStack,
  mapRepositoryReferences,
  parseFailedRunLog,
  reviewContextArgs,
  searchReferencesArgs,
  stackArgs,
  userArgs,
  viewArgs,
  viewHeadArgs,
  type PullRequestHead,
} from './github'
import {
  isNoPullRequestMessage,
  parseGhAccount,
  parseGhVersion,
  parseGitVersion,
  type GithubRepo,
} from './parse'
import { probeGlab } from './glab'
import { ghRepository, type PullRequestLookup } from './pull-request-target'

/** A failure has `message` for the user's language and `log` in English. */
export type GhOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not-installed' | 'failed'; message: string; log: string }

/** 单个 GitHub 引用（Issue / PR）查询结果：失败时附带精确的语义分类。 */
export type GhReferenceOutcome<T> =
  { ok: true; value: T } | { ok: false; kind: ReferenceErrorKind; message: string; log: string }

function failure(result: ExecResult): GhOutcome<never> {
  return {
    ok: false,
    reason: result.failure === 'not-found' ? 'not-installed' : 'failed',
    message: failureText(result),
    log: describeFailure(result),
  }
}

export type GraphQlReferencePayloadClass =
  'gh-signed-out' | 'not-found' | 'repository-not-found' | null

/** 解析 GraphQL 响应中的 `errors` 或空节点，区分编号不存在、仓库不可见与认证失效。 */
export function classifyGraphQlReferencePayload(raw: unknown): GraphQlReferencePayloadClass {
  if (!isPlainObject(raw)) return null
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    let hasReferenceNotFound = false
    let hasRepositoryNotFound = false
    for (const entry of raw.errors) {
      if (!isPlainObject(entry)) continue
      const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : ''
      const message = typeof entry.message === 'string' ? entry.message : ''
      if (type === 'UNAUTHORIZED' || GENUINE_GH_AUTH_FAILURE.test(message)) {
        return 'gh-signed-out'
      }
      if (type === 'NOT_FOUND') {
        const path = Array.isArray(entry.path) ? entry.path : null
        if (path && path.length === 1 && path[0] === 'repository') {
          hasRepositoryNotFound = true
        } else if (
          path &&
          path.length === 2 &&
          path[0] === 'repository' &&
          (path[1] === 'issueOrPullRequest' || path[1] === 'issue' || path[1] === 'pullRequest')
        ) {
          hasReferenceNotFound = true
        }
      }
    }
    if (hasRepositoryNotFound) return 'repository-not-found'
    if (hasReferenceNotFound) return 'not-found'
  }
  // 仓库节点非空但目标引用字段为 null，说明当前账号有仓库权限，仅该编号不存在。
  if (isPlainObject(raw.data) && isPlainObject(raw.data.repository)) {
    const repo = raw.data.repository
    if (
      ('issueOrPullRequest' in repo && repo.issueOrPullRequest === null) ||
      ('pullRequest' in repo && repo.pullRequest === null) ||
      ('issue' in repo && repo.issue === null)
    ) {
      return 'not-found'
    }
  }
  return null
}

/** 将失败的 `gh` Issue/PR 查询结果归类为语义错误类型，避免把编号不存在误报为未登录。 */
export function classifyReferenceFailure(result: ExecResult): ReferenceErrorKind {
  if (result.failure === 'not-found') return 'gh-missing'
  if (result.failure === 'timeout') return 'network'
  let repositoryNotFound = false
  const trimmedStdout = result.stdout.trim()
  if (trimmedStdout.startsWith('{')) {
    const parsed = parseJson(trimmedStdout)
    if (parsed.ok) {
      const graphQlKind = classifyGraphQlReferencePayload(parsed.value)
      if (graphQlKind === 'gh-signed-out') return 'gh-signed-out'
      if (graphQlKind === 'not-found') return 'not-found'
      if (graphQlKind === 'repository-not-found') repositoryNotFound = true
    }
  }
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  const fromText = classifyReferenceErrorMessage(detail)
  if (repositoryNotFound && fromText === 'not-found') return 'unreadable'
  return fromText
}

export function referenceFailure(result: ExecResult): GhReferenceOutcome<never> {
  return {
    ok: false,
    kind: classifyReferenceFailure(result),
    message: failureText(result),
    log: describeFailure(result),
  }
}

function parseJson(text: string): GhOutcome<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return {
      ok: false,
      reason: 'failed',
      message: t('git.failure.ghNotJson'),
      log: tEnglish('git.failure.ghNotJson'),
    }
  }
}

function mapped<T>(result: ExecResult, map: (json: unknown) => T): GhOutcome<T> {
  const json = parseJson(result.stdout)
  if (!json.ok) return json
  try {
    return { ok: true, value: map(json.value) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: 'failed', message, log: logText(error) }
  }
}

function viewLookup(
  exec: Exec,
  cwd: string,
  lookup: PullRequestLookup | null,
): Promise<ExecResult> {
  if (!lookup) return exec('gh', viewArgs(), { cwd, timeoutMs: GH_TIMEOUT_MS })
  const repo = ghRepository(lookup.repository)
  const { head } = lookup
  if (head.kind === 'branch' && /^\d+$/.test(head.name)) {
    // gh reads an argument of digits as a pull request's number, so it takes the branch itself.
    return exec('gh', viewArgs(), { cwd, timeoutMs: GH_TIMEOUT_MS, env: { GH_REPO: repo } })
  }
  const selector = head.kind === 'branch' ? head.name : String(head.number)
  return exec('gh', viewHeadArgs(repo, selector), { cwd, timeoutMs: GH_TIMEOUT_MS })
}

async function viewPullRequestOf(
  exec: Exec,
  cwd: string,
  lookup: PullRequestLookup | null,
): Promise<GhOutcome<PullRequest | null>> {
  const result = await viewLookup(exec, cwd, lookup)
  if (result.failure === null && result.code === 1 && isNoPullRequestMessage(result.stderr)) {
    return { ok: true, value: null }
  }
  if (result.failure !== null || result.code !== 0) return failure(result)
  return mapped(result, mapPullRequest)
}

/**
 * The pull request of the branch checked out in `cwd`, or null when none of the `lookups` finds
 * one. Without lookups gh finds the repository and the branch itself.
 */
export async function viewCurrentPullRequest(
  exec: Exec,
  cwd: string,
  lookups: readonly PullRequestLookup[],
): Promise<GhOutcome<PullRequest | null>> {
  if (lookups.length === 0) return viewPullRequestOf(exec, cwd, null)
  for (const lookup of lookups) {
    const outcome = await viewPullRequestOf(exec, cwd, lookup)
    if (!outcome.ok || outcome.value) return outcome
  }
  return { ok: true, value: null }
}

/** Pull requests of the repository, newest 50 in any state. */
export async function listPullRequestHeads(
  exec: Exec,
  cwd: string,
  repository: GithubRepo,
): Promise<GhOutcome<PullRequestHead[]>> {
  const args = listArgs(ghRepository(repository))
  const result = await exec('gh', args, { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (result.failure !== null || result.code !== 0) return failure(result)
  return mapped(result, mapPullRequestHeads)
}

/** Delay before retrying once after a transient `gh` timeout or connection drop. */
export const REFERENCE_RETRY_DELAY_MS = 1_000

const TRANSIENT_GH_RETRY_ERROR =
  /timed out|i\/o timeout|tls handshake timeout|context deadline exceeded|client\.timeout|ETIMEDOUT|unexpected EOF|\bEOF\b|connection reset|ECONNRESET|broken pipe|proxyconnect/i

export interface ReferenceQueryOptions {
  /** Overrides the short backoff before retrying a transient timeout/connection error, for tests. */
  retryDelayMs?: number
  /** Room for a larger answer, such as a whole conversation. */
  maxBuffer?: number
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function isRetryableReferenceFailure(result: ExecResult): boolean {
  if (result.failure === 'timeout') return true
  if (result.failure !== null || result.code === 0) return false
  if (classifyReferenceFailure(result) !== 'network') return false
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  return TRANSIENT_GH_RETRY_ERROR.test(detail)
}

export async function execReferenceWithRetry(
  exec: Exec,
  args: readonly string[],
  cwd: string,
  options?: ReferenceQueryOptions,
): Promise<ExecResult> {
  const run = () =>
    exec('gh', args, {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      ...(options?.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
    })
  const first = await run()
  if (!isRetryableReferenceFailure(first)) return first
  await delay(options?.retryDelayMs ?? REFERENCE_RETRY_DELAY_MS)
  return run()
}

/** Details of the pull request at `url`, which the caller has matched against GITHUB_PULL_REQUEST_URL. */
export async function viewPullRequestByUrl(
  exec: Exec,
  url: string,
  cwd: string,
  options?: ReferenceQueryOptions,
): Promise<GhReferenceOutcome<PullRequest>> {
  const result = await execReferenceWithRetry(exec, viewArgs(url), cwd, options)
  if (result.failure !== null || result.code !== 0) return referenceFailure(result)
  const parsed = mapped(result, mapPullRequest)
  if (!parsed.ok) {
    return { ok: false, kind: 'unreadable', message: parsed.message, log: parsed.log }
  }
  return parsed
}

type IssueOutcome = GhReferenceOutcome<Issue | { pullRequestUrl: string }>

/**
 * The issue at `url`, which the caller has matched against GITHUB_ISSUE_URL, or the `/pull/` URL
 * when GitHub says it is a pull request. An issue transferred to another repository comes back as
 * it is there, with its new URL, repository and number.
 */
export async function viewIssueByUrl(
  exec: Exec,
  url: string,
  cwd: string,
  options?: ReferenceQueryOptions,
): Promise<IssueOutcome> {
  const outcome = await queryIssue(exec, url, cwd, options)
  if (outcome.ok || outcome.kind !== 'not-found') return outcome
  // GraphQL does not follow a transfer, but REST redirects the old address to the new one.
  const location = await execReferenceWithRetry(exec, issueLocationArgs(url), cwd, options)
  if (location.failure !== null || location.code !== 0) {
    // Unreachable is not the same as missing, and is tried again sooner.
    const failed = referenceFailure(location)
    return !failed.ok && failed.kind === 'network' ? failed : outcome
  }
  const movedTo = location.stdout.trim()
  if (movedTo === url || !GITHUB_ISSUE_URL.test(movedTo)) return outcome
  return queryIssue(exec, movedTo, cwd, options)
}

async function queryIssue(
  exec: Exec,
  url: string,
  cwd: string,
  options?: ReferenceQueryOptions,
): Promise<IssueOutcome> {
  const result = await execReferenceWithRetry(exec, issueArgs(url), cwd, options)
  if (result.failure !== null || result.code !== 0) return referenceFailure(result)
  const json = parseJson(result.stdout)
  if (!json.ok) {
    return { ok: false, kind: 'unreadable', message: json.message, log: json.log }
  }
  const graphQlKind = classifyGraphQlReferencePayload(json.value)
  if (graphQlKind === 'gh-signed-out') {
    return {
      ok: false,
      kind: 'gh-signed-out',
      message: t('git.ghSignedOut'),
      log: tEnglish('git.ghSignedOut'),
    }
  }
  if (graphQlKind === 'not-found') {
    return {
      ok: false,
      kind: 'not-found',
      message: t('git.noIssue'),
      log: tEnglish('git.noIssue'),
    }
  }
  try {
    return { ok: true, value: mapIssue(json.value, url) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, kind: 'unreadable', message, log: logText(error) }
  }
}

/** The avatar URL of the user `login`, which the caller has matched against GITHUB_LOGIN. */
export async function viewAvatarUrl(
  exec: Exec,
  login: string,
  cwd: string,
): Promise<GhOutcome<string | null>> {
  const result = await exec('gh', userArgs(login), { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (result.failure !== null || result.code !== 0) return failure(result)
  return mapped(result, mapAvatarUrl)
}

/** Classifies a failed `gh api` stack lookup into a clean, non-throwing fallback reason. */
export function classifyStackFailure(result: ExecResult): StackUnavailableReason {
  if (result.failure === 'not-found') return 'gh-missing'
  if (result.failure === 'timeout') return 'timeout'
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  if (
    /\bHTTP 401\b|not logged into|authentication failed|bad credentials|gh auth login/i.test(detail)
  ) {
    return 'gh-signed-out'
  }
  if (/\bHTTP 404\b|"status"\s*:\s*"404"|\bNot Found\b/i.test(detail)) {
    return 'not-found'
  }
  if (
    /\bHTTP 403\b|"status"\s*:\s*"403"|\bForbidden\b|Resource not accessible|SAML enforcement/i.test(
      detail,
    )
  ) {
    return 'forbidden'
  }
  return 'unavailable'
}

/**
 * Reads a GitHub pull request stack at `url` (which matches GITHUB_STACK_URL) via read-only
 * `gh api`. Always degrades to `{ kind: 'unavailable', reason }` on 404/403/auth/timeout/schema
 * mismatches so unsupported repositories never surface raw errors.
 */
export async function viewPullRequestStackByUrl(
  exec: Exec,
  url: string,
  cwd: string,
  options?: ReferenceQueryOptions,
): Promise<PullRequestStackLookup> {
  const args = stackArgs(url)
  const result = await execReferenceWithRetry(exec, args, cwd, options)
  if (result.failure !== null || result.code !== 0) {
    return { kind: 'unavailable', reason: classifyStackFailure(result) }
  }
  const parsed = mapped(result, (json) => mapPullRequestStack(json, url))
  if (!parsed.ok) return { kind: 'unavailable', reason: 'unavailable' }
  return { kind: 'stack', stack: parsed.value }
}

/** Classifies a failed `gh api graphql` repository reference search into a clean fallback reason. */
export function classifyReferenceSearchFailure(
  result: ExecResult,
): RepositoryReferenceUnavailableReason {
  if (result.failure === 'not-found') return 'gh-missing'
  if (result.failure === 'timeout') return 'timeout'
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  if (
    /\bHTTP 401\b|not logged into|authentication failed|bad credentials|gh auth login/i.test(detail)
  ) {
    return 'gh-signed-out'
  }
  return 'failed'
}

// GitHub returns exit code 1 with partial `data` when an exact `issueOrPullRequest(number:)`
// lookup does not exist even though `search.nodes` succeeded. Accept partial payloads only when
// every GraphQL error is a NOT_FOUND on that single field.
function isOnlyMissingNumberLookup(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  if (typeof record.data !== 'object' || record.data === null || Array.isArray(record.data)) {
    return false
  }
  if (!Array.isArray(record.errors) || record.errors.length === 0) return false
  return record.errors.every((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
    const err = entry as Record<string, unknown>
    return (
      err.type === 'NOT_FOUND' &&
      Array.isArray(err.path) &&
      err.path.length === 2 &&
      err.path[0] === 'repository' &&
      err.path[1] === 'issueOrPullRequest'
    )
  })
}

/**
 * Lists recently updated issues/PRs for `owner/repo`, or searches them by number or title via
 * read-only `gh api graphql`. Never throws on missing/signed-out `gh` or transient errors.
 */
export async function searchRepositoryReferences(
  exec: Exec,
  owner: string,
  repo: string,
  query: string,
  cwd: string,
): Promise<RepositoryReferenceSearchResult> {
  const args = searchReferencesArgs(owner, repo, query)
  const result = await exec('gh', args, { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (result.failure !== null) {
    return {
      kind: 'unavailable',
      reason: classifyReferenceSearchFailure(result),
      message: failureText(result),
    }
  }
  if (result.code !== 0) {
    const partial = parseJson(result.stdout)
    if (partial.ok && isOnlyMissingNumberLookup(partial.value)) {
      try {
        return { kind: 'ok', items: mapRepositoryReferences(partial.value, owner, repo) }
      } catch (error) {
        return {
          kind: 'unavailable',
          reason: 'failed',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }
    return {
      kind: 'unavailable',
      reason: classifyReferenceSearchFailure(result),
      message: failureText(result),
    }
  }
  const parsed = mapped(result, (json) => mapRepositoryReferences(json, owner, repo))
  if (!parsed.ok) {
    return { kind: 'unavailable', reason: 'failed', message: parsed.message }
  }
  return { kind: 'ok', items: parsed.value }
}

const AUTH_TOKEN_TIMEOUT_MS = 5_000

const MISSING_LOCAL_TOKEN = /no oauth token found|not logged in(?:to)?|gh auth login/i

export type GhAuthStatusClassification =
  | { kind: 'ready'; account: string | null }
  | { kind: 'signed-out'; invalidTokenVariable: GhTokenVariable | null }
  | { kind: 'transient'; account: string | null; hasCredentials: boolean }

export interface ToolsProbeResult {
  tools: GitTools
  /**
   * True when `gh auth status` could not be confirmed because of a transient network,
   * timeout, or process failure. Callers must avoid permanently caching transient results.
   */
  transient: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One account of a host, or the token of a variable, as `gh auth status` reports it. */
interface GhAuthEntry {
  ready: boolean
  /** Where gh took the token from: a variable's name, `keyring` or its own file. */
  source: string | null
}

function tokenVariableOf(source: string | null): GhTokenVariable | null {
  return GH_TOKEN_VARIABLES.find((name) => name === source) ?? null
}

/** The variable whose rejected token gh uses in place of a stored account that works. */
function invalidTokenVariable(
  active: GhAuthEntry,
  entries: readonly GhAuthEntry[],
): GhTokenVariable | null {
  const variable = active.ready ? null : tokenVariableOf(active.source)
  if (variable === null) return null
  const stored = entries.some((entry) => entry.ready && tokenVariableOf(entry.source) === null)
  return stored ? variable : null
}

function classifyGhAuthJson(stdout: string): GhAuthStatusClassification | null {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.hosts)) return null
  const hostEntry = Object.entries(parsed.hosts).find(
    ([host]) => host.toLowerCase() === 'github.com',
  )?.[1]
  if (!Array.isArray(hostEntry)) return { kind: 'signed-out', invalidTokenVariable: null }
  const entries = hostEntry.filter(isPlainObject)
  if (entries.length === 0) return { kind: 'signed-out', invalidTokenVariable: null }

  const active = entries.find((entry) => entry.active === true) ?? entries[0]!
  const login = typeof active.login === 'string' && active.login.trim() ? active.login.trim() : null
  const authEntry = (entry: Record<string, unknown>): GhAuthEntry => ({
    ready: entry.state === 'success',
    source: typeof entry.tokenSource === 'string' ? entry.tokenSource.trim() || null : null,
  })
  const tokenSource = authEntry(active).source
  const hasCredentials = login !== null || tokenSource !== null

  if (active.state === 'success') {
    return { kind: 'ready', account: login }
  }
  if (active.state === 'error') {
    const errorText = typeof active.error === 'string' ? active.error : ''
    if (TRANSIENT_GH_NETWORK_ERROR.test(errorText)) {
      return { kind: 'transient', account: login, hasCredentials }
    }
    if (GENUINE_GH_AUTH_FAILURE.test(errorText)) {
      return {
        kind: 'signed-out',
        invalidTokenVariable: invalidTokenVariable(authEntry(active), entries.map(authEntry)),
      }
    }
    return { kind: 'transient', account: login, hasCredentials }
  }
  return { kind: 'transient', account: login, hasCredentials }
}

function parsePlainTextGhAccounts(output: string): {
  ready: boolean
  account: string | null
  invalidTokenVariable: GhTokenVariable | null
} {
  const accounts: (GhAuthEntry & { name: string | null; active: boolean })[] = []
  for (const line of output.split(/\r?\n/)) {
    // A variable's token that fails has no account: `Failed to log in to <host> using token (<name>)`.
    const entry =
      /(Failed to log in|Logged in) to \S+ (?:(?:account|as) (\S+)|using token)(?: \(([^)]*)\))?/.exec(
        line,
      )
    if (entry) {
      accounts.push({
        name: entry[2] ?? null,
        ready: entry[1] === 'Logged in',
        source: entry[3] ?? null,
        active: false,
      })
      continue
    }
    if (/Active account: true/.test(line) && accounts.length > 0) {
      accounts[accounts.length - 1]!.active = true
    }
  }
  const active = accounts.find((entry) => entry.active)
  if (active) {
    return {
      ready: active.ready,
      account: active.name,
      invalidTokenVariable: invalidTokenVariable(active, accounts),
    }
  }
  const firstReady = accounts.find((entry) => entry.ready)
  if (firstReady) return { ready: true, account: firstReady.name, invalidTokenVariable: null }
  return { ready: false, account: accounts[0]?.name ?? null, invalidTokenVariable: null }
}

/** Classifies a `gh auth status` result into ready, genuine signed-out, or transient failure. */
export function classifyGhAuthStatus(result: ExecResult): GhAuthStatusClassification {
  if (result.failure !== null) {
    return { kind: 'transient', account: null, hasCredentials: false }
  }
  const fromJson = classifyGhAuthJson(result.stdout)
  if (fromJson !== null) return fromJson

  // gh prints the report to stdout, and to stderr in versions before 2.40.
  const combined = `${result.stdout}\n${result.stderr}`
  if (result.code === 0) {
    return { kind: 'ready', account: parseGhAccount(combined) }
  }
  const parsed = parsePlainTextGhAccounts(combined)
  if (parsed.ready) {
    return { kind: 'ready', account: parsed.account }
  }
  const detail = `${combined}\n${result.message}`
  if (TRANSIENT_GH_NETWORK_ERROR.test(detail)) {
    return { kind: 'transient', account: parsed.account, hasCredentials: parsed.account !== null }
  }
  if (GENUINE_GH_AUTH_FAILURE.test(detail)) {
    return { kind: 'signed-out', invalidTokenVariable: parsed.invalidTokenVariable }
  }
  return { kind: 'transient', account: parsed.account, hasCredentials: parsed.account !== null }
}

/**
 * Probes git and gh availability and distinguishes genuine signed-out status from transient
 * network or timeout failures. Preserves a previously known signed-in state across transient
 * re-probe failures.
 */
export async function probeToolsDetailed(
  exec: Exec,
  cwd: string,
  previous?: GitTools | null,
): Promise<ToolsProbeResult> {
  const [gitVersion, ghVersion, glab] = await Promise.all([
    exec('git', ['--version'], { cwd, timeoutMs: GIT_TIMEOUT_MS }),
    exec('gh', ['--version'], { cwd, timeoutMs: GH_TIMEOUT_MS }),
    probeGlab(exec, cwd, previous?.glab ?? null),
  ])
  const git: GitTools['git'] = {
    found: gitVersion.failure !== 'not-found',
    version: gitVersion.code === 0 ? parseGitVersion(gitVersion.stdout) : null,
  }
  if (ghVersion.failure === 'not-found') {
    return {
      tools: { git, gh: { state: 'not-installed', version: null, account: null }, glab },
      transient: false,
    }
  }
  const version = ghVersion.code === 0 ? parseGhVersion(ghVersion.stdout) : null
  let auth = await exec('gh', AUTH_STATUS_JSON_ARGS, { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (auth.failure === 'not-found') {
    return {
      tools: { git, gh: { state: 'not-installed', version: null, account: null }, glab },
      transient: false,
    }
  }
  // Older gh releases (< 2.68) do not support `--json hosts`; fall back to plain-text status.
  if (auth.failure === null && auth.code !== 0 && /unknown flag:\s*--json/i.test(auth.stderr)) {
    auth = await exec('gh', AUTH_STATUS_ARGS, { cwd, timeoutMs: GH_TIMEOUT_MS })
    if (auth.failure === 'not-found') {
      return {
        tools: { git, gh: { state: 'not-installed', version: null, account: null }, glab },
        transient: false,
      }
    }
  }

  const classified = classifyGhAuthStatus(auth)
  if (classified.kind === 'ready') {
    return {
      tools: { git, gh: { state: 'ready', version, account: classified.account }, glab },
      transient: false,
    }
  }
  if (classified.kind === 'signed-out') {
    const { invalidTokenVariable: variable } = classified
    return {
      tools: {
        git,
        gh: {
          state: 'signed-out',
          version,
          account: null,
          ...(variable ? { invalidTokenVariable: variable } : {}),
        },
        glab,
      },
      transient: false,
    }
  }

  const preserved = previous?.gh.state === 'ready' ? previous.gh : null
  // When a cold probe hits a timeout or network error without local account metadata, check the
  // offline token store without network refresh so a missing token still reports signed-out.
  if (!classified.hasCredentials && classified.account === null && preserved === null) {
    const token = await exec('gh', AUTH_TOKEN_ARGS, { cwd, timeoutMs: AUTH_TOKEN_TIMEOUT_MS })
    if (token.failure === 'not-found') {
      return {
        tools: { git, gh: { state: 'not-installed', version: null, account: null }, glab },
        transient: false,
      }
    }
    if (
      token.failure === null &&
      token.code !== 0 &&
      MISSING_LOCAL_TOKEN.test(`${token.stderr}\n${token.stdout}`)
    ) {
      return {
        tools: { git, gh: { state: 'signed-out', version, account: null }, glab },
        transient: false,
      }
    }
  }

  return {
    tools: {
      git,
      gh: {
        state: 'ready',
        version: version ?? preserved?.version ?? null,
        account: classified.account ?? preserved?.account ?? null,
      },
      glab,
    },
    transient: true,
  }
}

/** Whether git and gh can be used, and which account gh is signed in as. */
export async function probeTools(exec: Exec, cwd: string): Promise<GitTools> {
  return (await probeToolsDetailed(exec, cwd)).tools
}

/** Reads and classifies `--log-failed` for a failing check run URL; degrades gracefully when unavailable. */
export async function fetchFailedRunLog(
  exec: Exec,
  cwd: string,
  owner: string,
  repo: string,
  runName: string,
  url: string | null,
): Promise<AutoFixFailedCheckLog> {
  const runId = extractRunIdFromUrl(url)
  if (!runId) {
    return {
      name: runName,
      url,
      runId: null,
      kind: classifyCheckFailure(runName, ''),
      summary: `${runName} failed (external check run URL)`,
      logExcerpt: '',
    }
  }
  const args = logFailedArgs(owner, repo, runId)
  const result = await exec('gh', args, { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (result.failure !== null || result.code !== 0) {
    const rawFallback = [result.stdout, result.stderr, failureText(result)]
      .filter(Boolean)
      .join('\n')
    return parseFailedRunLog(runName, url, runId, rawFallback || `${runName} failed`)
  }
  return parseFailedRunLog(runName, url, runId, result.stdout || result.stderr)
}

/** Fetches PR head OID, latest reviews, unresolved review threads, and PR comments via GraphQL. */
export async function fetchPullRequestReviewContext(
  exec: Exec,
  cwd: string,
  owner: string,
  repo: string,
  number: number,
): Promise<Omit<AutoFixContext, 'prUrl' | 'failedCheckLogs' | 'collectedAt'> | null> {
  const args = reviewContextArgs(owner, repo, number)
  const result = await exec('gh', args, { cwd, timeoutMs: GH_TIMEOUT_MS })
  if (result.failure !== null || result.code !== 0) return null
  const json = parseJson(result.stdout)
  if (!json.ok) return null
  try {
    return mapPullRequestReviewContext(json.value)
  } catch {
    return null
  }
}
