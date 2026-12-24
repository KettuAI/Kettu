// What the GitLab CLI (glab) is asked for, and how its JSON maps to Kettu's pull/merge request model.

import { parse as parseYaml } from 'yaml'
import {
  gitlabFullPath,
  TRANSIENT_GH_NETWORK_ERROR,
  type CheckRun,
  type GitLabRepository,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestReviewer,
  type PullRequestReviewerVerdict,
  type PullRequestState,
} from '@shared/git'
import { LocalizedError } from '../localized-error'
import type { ExecResult } from './exec'
import { parseKnownGitlabHost, type KnownGitlabHost } from './parse'

type Json = Record<string, unknown>

const GITLAB_MR_PATH_RE = /^\/(.+?)(?:\/-)?\/merge_requests\/(\d+)\/?$/
const GITLAB_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/
const DRAFT_TITLE_RE = /^(?:draft:|\[draft\]|wip:|\[wip\])\s*/i

/** Matches genuine glab authentication failures (missing, expired, or revoked credentials). */
export const GENUINE_GLAB_AUTH_FAILURE =
  /\bHTTP\s*401\b|\b401\s+Unauthorized\b|status\s*code:\s*401\b|invalid_token|not logged in(?:to)?|no token found|could not find a gitlab token|glab auth login|authentication failed|invalid credentials|unauthorized|token\b[^.\n]*\b(?:invalid|expired|revoked|missing|not found)|none of the git remotes configured for this repository point to a known gitlab host|GITLAB_TOKEN/i

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function httpOrHttpsUrl(value: unknown): string | null {
  const raw = text(value).trim()
  const parsed = URL.parse(raw)
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null
  if (parsed.username || parsed.password) return null
  return raw
}

function timeOf(value: unknown): number | null {
  const parsed = Date.parse(text(value))
  return Number.isNaN(parsed) || parsed <= 0 ? null : parsed
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
  }
  return null
}

function parseChangesCount(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string') {
    const match = /^(\d+)/.exec(value.trim())
    if (match) {
      const parsed = Number(match[1])
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
    }
  }
  return 0
}

/**
 * Extracts configured GitLab hostnames from `glab-cli/config.yml` without ever reading or
 * exposing token values. Returns an empty list on malformed YAML.
 */
export function parseGlabConfigHosts(yamlText: string): KnownGitlabHost[] {
  if (!yamlText.trim()) return []
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch {
    return []
  }
  if (!isObject(parsed)) return []

  const results: KnownGitlabHost[] = []
  const seen = new Set<string>()
  const push = (entry: KnownGitlabHost | null): void => {
    if (!entry) return
    const key = `${entry.host}\0${entry.hostPort ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    results.push(entry)
  }

  if (isObject(parsed.hosts)) {
    for (const [rawKey, rawEntry] of Object.entries(parsed.hosts)) {
      const base = parseKnownGitlabHost(rawKey)
      if (!base) continue
      const entry = isObject(rawEntry) ? rawEntry : null
      const protocol =
        entry && text(entry.api_protocol).trim().toLowerCase() === 'http' ? 'http' : 'https'
      const rawApiHost = entry ? text(entry.api_host).trim() : ''
      const apiHost = rawApiHost ? parseKnownGitlabHost(rawApiHost) : null
      const hasExplicitKeyScheme = /^https?:\/\//i.test(rawKey.trim())

      const glabHost = hasExplicitKeyScheme
        ? (base.glabHost ?? base.host)
        : protocol === 'http'
          ? `http://${base.hostPort ?? base.host}`
          : base.hostPort
            ? `https://${base.hostPort}`
            : base.host

      const webTarget = apiHost ? (apiHost.hostPort ?? apiHost.host) : (base.hostPort ?? base.host)
      const webOrigin = `${protocol}://${webTarget}`

      push({
        host: base.host,
        ...(base.hostPort ? { hostPort: base.hostPort } : {}),
        webOrigin,
        glabHost,
      })
    }
  }

  const topHost = text(parsed.host).trim()
  if (topHost) push(parseKnownGitlabHost(topHost))

  return results
}

/** Collects known GitLab hosts configured via `GITLAB_HOST` / `GITLAB_URI` environment variables. */
export function envKnownGitlabHosts(env: NodeJS.ProcessEnv | undefined): KnownGitlabHost[] {
  if (!env) return []
  const results: KnownGitlabHost[] = []
  for (const raw of [env.GITLAB_HOST, env.GITLAB_URI]) {
    if (!raw) continue
    const parsed = parseKnownGitlabHost(raw)
    if (parsed) results.push(parsed)
  }
  return results
}

function effectiveGitlabTarget(
  remote: GitLabRepository,
  baseEnv?: NodeJS.ProcessEnv,
): { glabHost: string; repoOrigin: string } {
  for (const candidate of [baseEnv?.GITLAB_HOST, baseEnv?.GITLAB_URI]) {
    if (!candidate) continue
    const parsed = parseKnownGitlabHost(candidate)
    // A port the remote names itself is another server than one on another port.
    const ownPort = /:\d+$/.exec(remote.glabHost)?.[0]
    if (ownPort && parsed?.hostPort !== `${remote.host}${ownPort}`) continue
    if (parsed && parsed.host === remote.host) {
      const trimmed = candidate.trim().replace(/\/+$/, '')
      const repoOrigin = parsed.webOrigin ?? `https://${parsed.host}`
      return { glabHost: trimmed, repoOrigin }
    }
  }
  const glabHost = remote.glabHost.replace(/\/+$/, '')
  const repoOrigin = /^https?:\/\//i.test(glabHost) ? glabHost : `https://${glabHost}`
  return { glabHost, repoOrigin }
}

/** Per-invocation environment overrides directing `glab` at `remote`'s GitLab instance. */
export function gitlabEnvForRemote(
  remote: GitLabRepository,
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { GITLAB_HOST: effectiveGitlabTarget(remote, baseEnv).glabHost }
}

/** Arguments for read-only `glab mr list` scoped to `branch` on `remote`. */
export function listBranchMergeRequestsArgs(
  remote: GitLabRepository,
  branch: string,
  baseEnv?: NodeJS.ProcessEnv,
): string[] {
  if (!branch || branch.includes('\0')) {
    throw new LocalizedError({ key: 'git.unusableBranch', params: { branch } })
  }
  const { repoOrigin } = effectiveGitlabTarget(remote, baseEnv)
  return [
    'mr',
    'list',
    '--all',
    `--source-branch=${branch}`,
    '--per-page=10',
    '--output=json',
    `--repo=${repoOrigin}/${gitlabFullPath(remote)}`,
  ]
}

/** Arguments for read-only `glab mr view` fetching full single-MR details for `iid` on `remote`. */
export function viewMergeRequestArgs(
  remote: GitLabRepository,
  iid: number,
  baseEnv?: NodeJS.ProcessEnv,
): string[] {
  if (!Number.isSafeInteger(iid) || iid < 1) {
    throw new LocalizedError({ key: 'git.unexpected.mergeRequestObject' })
  }
  const { repoOrigin } = effectiveGitlabTarget(remote, baseEnv)
  return [
    'mr',
    'view',
    String(iid),
    '--output=json',
    `--repo=${repoOrigin}/${gitlabFullPath(remote)}`,
  ]
}

/**
 * Checks whether a single-MR JSON payload matches the expected `iid` and carries a safe GitLab MR
 * URL when `web_url` is present.
 */
export function isMatchingMergeRequestPayload(raw: unknown, expectedIid: number): raw is Json {
  if (!isObject(raw)) return false
  const iid = positiveInt(raw.iid)
  if (raw.iid !== undefined && raw.iid !== null && iid === null) return false
  if (iid !== null && iid !== expectedIid) return false
  const rawUrl = text(raw.web_url).trim()
  if (rawUrl) {
    const parts = parseMergeRequestUrl(rawUrl)
    if (!parts || parts.number !== expectedIid) return false
    return true
  }
  return iid === expectedIid
}

/** True when a GitLab MR payload explicitly includes a `head_pipeline` or `pipeline` field. */
export function hasMergeRequestPipelineField(raw: Json): boolean {
  return (
    ('head_pipeline' in raw && raw.head_pipeline !== undefined) ||
    ('pipeline' in raw && raw.pipeline !== undefined)
  )
}

/** Merges a full single-MR payload from `glab mr view` onto its list entry from `glab mr list`. */
export function mergeMergeRequestPayloads(listItem: Json, viewItem: Json): Json {
  const merged: Json = { ...listItem }
  if (hasMergeRequestPipelineField(viewItem)) {
    delete merged.head_pipeline
    delete merged.pipeline
  }
  for (const [key, value] of Object.entries(viewItem)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}

/** Parses a GitLab merge request web URL, supporting custom ports and multi-level nested subgroups. */
export function parseMergeRequestUrl(
  url: string,
): { owner: string; repo: string; number: number } | null {
  const safe = httpOrHttpsUrl(url)
  if (!safe) return null
  const parsed = URL.parse(safe)
  if (!parsed || !parsed.hostname) return null
  const match = GITLAB_MR_PATH_RE.exec(parsed.pathname)
  if (!match) return null
  const segments = match[1]!.split('/')
  if (segments.length < 2) return null
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment === '-') return null
    if (segment.endsWith('.') || !GITLAB_SEGMENT_RE.test(segment)) return null
  }
  const number = positiveInt(match[2])
  if (number === null) return null
  const repo = segments[segments.length - 1]!
  const owner = segments.slice(0, -1).join('/')
  return { owner, repo, number }
}

/**
 * The project's path as the API takes it. On a server that lives below a path of its host the web
 * URL starts with that path too, so GitLab's own reference (`group/app!5`) goes first.
 */
function referencedProject(
  raw: Json,
  parts: { owner: string; repo: string; number: number },
): { owner: string; repo: string } {
  const references = isObject(raw.references) ? raw.references : null
  const match = /^(.+)\/([^/]+)!(\d+)$/.exec(references ? text(references.full) : '')
  if (!match || Number(match[3]) !== parts.number) return parts
  const [, owner, repo] = match as unknown as [string, string, string]
  return `/${parts.owner}/${parts.repo}`.endsWith(`/${owner}/${repo}`) ? { owner, repo } : parts
}

/** Whether `pr` is a merge request of the project `remote` names. */
export function isProjectOf(
  remote: GitLabRepository,
  pr: Pick<PullRequest, 'url' | 'owner' | 'repo'>,
): boolean {
  const path = gitlabFullPath(remote).toLowerCase()
  // An HTTPS remote has the path its server lives below, as the web URL does.
  return [pr, parseMergeRequestUrl(pr.url)].some(
    (one) => one !== null && `${one.owner}/${one.repo}`.toLowerCase() === path,
  )
}

function mergeRequestState(json: Json, title: string): PullRequestState {
  switch (text(json.state).toLowerCase()) {
    case 'merged':
      return 'merged'
    case 'closed':
      return 'closed'
    default: {
      if (typeof json.draft === 'boolean') return json.draft ? 'draft' : 'open'
      if (typeof json.work_in_progress === 'boolean') {
        return json.work_in_progress ? 'draft' : 'open'
      }
      return DRAFT_TITLE_RE.test(title) ? 'draft' : 'open'
    }
  }
}

function emptyChecks(unknown = false): PullRequest['checks'] {
  return unknown
    ? { state: 'none', unknown: true, passed: 0, failed: 0, pending: 0, runs: [] }
    : { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] }
}

function pendingPipelineChecks(raw?: Json | null): PullRequest['checks'] {
  const run: CheckRun = {
    name: 'Pipeline',
    outcome: 'pending',
    url: raw ? httpOrHttpsUrl(raw.web_url) : null,
    startedAt: raw ? timeOf(raw.started_at ?? raw.created_at) : null,
    completedAt: raw ? timeOf(raw.finished_at) : null,
  }
  return {
    state: 'pending',
    passed: 0,
    failed: 0,
    pending: 1,
    runs: [run],
  }
}

function pickPipelinePayload(raw: Json): Json | null {
  const head = isObject(raw.head_pipeline) ? raw.head_pipeline : null
  const legacy = isObject(raw.pipeline) ? raw.pipeline : null
  if (head && text(head.status).trim() !== '') return head
  if (legacy && text(legacy.status).trim() !== '') return legacy
  return head ?? legacy
}

function summarizeMergeRequestChecks(
  raw: Json,
  state: PullRequestState,
  pipelineConfirmed: boolean,
): PullRequest['checks'] {
  const live = state === 'open' || state === 'draft'
  const detailed = text(raw.detailed_merge_status).trim().toLowerCase()
  const pipeline = pickPipelinePayload(raw)

  if (pipeline) {
    const status = text(pipeline.status).trim().toLowerCase()
    let outcome: CheckRun['outcome'] | null
    switch (status) {
      case 'success':
        outcome = 'passed'
        break
      case 'failed':
      case 'canceled':
      case 'cancelled':
        outcome = 'failed'
        break
      case 'running':
      case 'pending':
      case 'created':
      case 'waiting_for_resource':
      case 'waiting_for_callback':
      case 'preparing':
      case 'scheduled':
      case 'canceling':
      case 'cancelling':
        outcome = 'pending'
        break
      case 'skipped':
      case 'manual':
        return detailed === 'ci_still_running'
          ? pendingPipelineChecks(pipeline)
          : emptyChecks(false)
      default:
        outcome = null
    }
    if (!outcome) {
      if (detailed === 'ci_still_running') return pendingPipelineChecks(pipeline)
      return emptyChecks(live)
    }
    const run: CheckRun = {
      name: 'Pipeline',
      outcome,
      url: httpOrHttpsUrl(pipeline.web_url),
      startedAt: timeOf(pipeline.started_at ?? pipeline.created_at),
      completedAt: timeOf(pipeline.finished_at),
    }
    return {
      state: outcome === 'failed' ? 'failing' : outcome === 'pending' ? 'pending' : 'passing',
      passed: outcome === 'passed' ? 1 : 0,
      failed: outcome === 'failed' ? 1 : 0,
      pending: outcome === 'pending' ? 1 : 0,
      runs: [run],
    }
  }

  if (detailed === 'ci_still_running') {
    return pendingPipelineChecks()
  }

  if (!pipelineConfirmed || !hasMergeRequestPipelineField(raw)) {
    return emptyChecks(live)
  }

  return emptyChecks(false)
}

function mergeRequestReview(json: Json): PullRequest['review'] {
  switch (text(json.detailed_merge_status).toLowerCase()) {
    case 'requested_changes':
      return 'changes_requested'
    case 'not_approved':
      return 'review_required'
    default:
      return null
  }
}

function mergeRequestMergeable(json: Json, checksUnknown: boolean): PullRequest['mergeable'] {
  if (json.has_conflicts === true) return 'conflicting'
  const isDraft = json.draft === true || json.work_in_progress === true
  const detailed = text(json.detailed_merge_status).trim().toLowerCase()
  if (detailed) {
    switch (detailed) {
      case 'conflict':
        return 'conflicting'
      case 'mergeable':
        return isDraft ? 'blocked' : checksUnknown ? 'unknown' : 'clean'
      case 'checking':
      case 'unchecked':
      case 'preparing':
      case 'merge_status_checking':
        return 'unknown'
      case 'draft_status':
      case 'not_approved':
      case 'ci_must_pass':
      case 'ci_still_running':
      case 'discussions_not_resolved':
      case 'blocked_status':
      case 'broken_status':
      case 'need_rebase':
      case 'requested_changes':
      case 'not_open':
      case 'policies_denied':
      case 'jira_association_missing':
      case 'commits_status':
      case 'approvals_syncing':
      case 'external_status_checks':
      case 'status_checks_must_pass':
      case 'title_regex':
      case 'locked_paths':
      case 'locked_lfs_files':
      case 'merge_time':
      case 'security_policy_violations':
      case 'merge_request_blocked':
        return 'blocked'
      default:
        return 'unknown'
    }
  }
  switch (text(json.merge_status).toLowerCase()) {
    case 'cannot_be_merged':
      return 'conflicting'
    case 'can_be_merged':
      return isDraft ? 'blocked' : checksUnknown ? 'unknown' : 'clean'
    default:
      return 'unknown'
  }
}

function mergeRequestAuthor(value: unknown): PullRequestAuthor | null {
  if (!isObject(value)) return null
  const login = text(value.username) || text(value.login)
  if (!login) return null
  return {
    login,
    name: text(value.name) || null,
    bot: value.bot === true,
  }
}

export interface MapMergeRequestOptions {
  /**
   * Whether a `null` pipeline field came from an authoritative single-MR payload (`glab mr view`).
   * Set to `false` when falling back to `glab mr list` so `head_pipeline: null` is not treated as
   * confirmed no-CI.
   */
  pipelineConfirmed?: boolean
  /** Takes only merge requests from another project, or only those of the project itself. */
  crossProject?: boolean | null
}

const GITLAB_VERDICT_ORDER: Record<PullRequestReviewerVerdict, number> = {
  changes_requested: 0,
  pending: 1,
  approved: 2,
}

function mergeRequestReviewers(raw: Json, authorLogin: string | null): PullRequestReviewer[] {
  const authorKey = authorLogin?.toLowerCase() ?? null
  const byKey = new Map<string, PullRequestReviewer>()

  if (Array.isArray(raw.reviewers)) {
    for (const item of raw.reviewers) {
      if (!isObject(item)) continue
      const login = text(item.username) || text(item.login)
      if (!login) continue
      const key = login.toLowerCase()
      if (key === authorKey) continue
      const interaction = isObject(item.merge_request_interaction)
        ? text(item.merge_request_interaction.review_state).toUpperCase()
        : ''
      const verdict: PullRequestReviewerVerdict =
        interaction === 'APPROVED'
          ? 'approved'
          : interaction === 'REQUESTED_CHANGES'
            ? 'changes_requested'
            : 'pending'
      const avatarUrl = httpOrHttpsUrl(item.avatar_url)
      byKey.set(key, {
        login,
        name: text(item.name) || null,
        verdict,
        ...(avatarUrl ? { avatarUrl } : {}),
      })
    }
  }

  if (Array.isArray(raw.approved_by)) {
    for (const entry of raw.approved_by) {
      if (!isObject(entry)) continue
      const user = isObject(entry.user) ? entry.user : entry
      const login = text(user.username) || text(user.login)
      if (!login) continue
      const key = login.toLowerCase()
      if (key === authorKey) continue
      const avatarUrl = httpOrHttpsUrl(user.avatar_url) ?? byKey.get(key)?.avatarUrl ?? null
      byKey.set(key, {
        login,
        name: text(user.name) || byKey.get(key)?.name || null,
        verdict: 'approved',
        ...(avatarUrl ? { avatarUrl } : {}),
      })
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      GITLAB_VERDICT_ORDER[a.verdict] - GITLAB_VERDICT_ORDER[b.verdict] ||
      (a.name ?? a.login).localeCompare(b.name ?? b.login, 'en'),
  )
}

/** Maps a GitLab REST/glab Merge Request JSON object to Kettu's shared PullRequest model. */
export function mapMergeRequest(
  raw: unknown,
  remote?: GitLabRepository | null,
  options?: MapMergeRequestOptions,
): PullRequest {
  if (!isObject(raw)) {
    throw new LocalizedError({ key: 'git.unexpected.mergeRequestObject' })
  }
  const url = text(raw.web_url).trim()
  const parts = parseMergeRequestUrl(url)
  if (!parts) {
    throw new LocalizedError({
      key: 'git.unexpected.mergeRequestUrl',
      params: { url: url || '(none)' },
    })
  }
  const project = referencedProject(raw, parts)
  const iid = positiveInt(raw.iid) ?? parts.number
  const title = text(raw.title)
  const state = mergeRequestState(raw, title)
  const diffRefs = isObject(raw.diff_refs) ? raw.diff_refs : null
  const headOid = text(raw.sha) || (diffRefs ? text(diffRefs.head_sha) : '') || null
  const checks = summarizeMergeRequestChecks(raw, state, options?.pipelineConfirmed ?? true)
  const author = mergeRequestAuthor(raw.author)
  const reviewers = mergeRequestReviewers(raw, author?.login ?? null)
  const pipeline = pickPipelinePayload(raw)
  const pipelineId = pipeline ? positiveInt(pipeline.id) : null

  return {
    provider: 'gitlab',
    url,
    owner: project.owner || remote?.namespace || '',
    repo: project.repo || remote?.repo || '',
    number: iid,
    title,
    state,
    head: text(raw.source_branch),
    base: text(raw.target_branch),
    headOid,
    checks,
    review: mergeRequestReview(raw),
    ...(reviewers.length > 0 ? { reviewers } : {}),
    ...(pipelineId !== null ? { pipelineId } : {}),
    mergeable: mergeRequestMergeable(raw, checks.unknown === true),
    updatedAt: timeOf(raw.updated_at) ?? 0,
    author,
    createdAt: timeOf(raw.created_at) ?? 0,
    mergedAt: timeOf(raw.merged_at),
    closedAt: timeOf(raw.closed_at),
    additions: 0,
    deletions: 0,
    changedFiles: parseChangesCount(raw.changes_count),
  }
}

const MR_STATE_PRIORITY: Record<PullRequestState, number> = {
  open: 3,
  draft: 2,
  merged: 1,
  closed: 0,
}

export interface BranchMergeRequestEntry {
  raw: Json
  mr: PullRequest
}

/**
 * Picks the primary merge request entry associated with `branch` from the JSON array returned by
 * `glab mr list --all --source-branch=... --output=json`, returning both the raw JSON item and
 * its mapped PullRequest. Prefers open > draft > merged > closed, then most recently updated, then
 * highest IID.
 */
export function pickBranchMergeRequestEntry(
  raw: unknown,
  branch: string,
  remote?: GitLabRepository | null,
  options?: MapMergeRequestOptions,
): BranchMergeRequestEntry | null {
  if (!Array.isArray(raw)) {
    throw new LocalizedError({ key: 'git.unexpected.mergeRequestList' })
  }
  let best: BranchMergeRequestEntry | null = null
  for (const item of raw) {
    if (!isObject(item)) continue
    const sourceBranch = text(item.source_branch)
    if (sourceBranch && sourceBranch !== branch) continue
    const [source, target] = [item.source_project_id, item.target_project_id]
    if (
      typeof options?.crossProject === 'boolean' &&
      typeof source === 'number' &&
      typeof target === 'number' &&
      (source !== target) !== options.crossProject
    ) {
      continue
    }
    let candidate: PullRequest
    try {
      candidate = mapMergeRequest(item, remote, options)
    } catch {
      continue
    }
    if (!best) {
      best = { raw: item, mr: candidate }
      continue
    }
    const priorityDiff = MR_STATE_PRIORITY[candidate.state] - MR_STATE_PRIORITY[best.mr.state]
    if (
      priorityDiff > 0 ||
      (priorityDiff === 0 &&
        (candidate.updatedAt > best.mr.updatedAt ||
          (candidate.updatedAt === best.mr.updatedAt && candidate.number > best.mr.number)))
    ) {
      best = { raw: item, mr: candidate }
    }
  }
  return best
}

/**
 * Picks the primary merge request associated with `branch` from the JSON array returned by
 * `glab mr list --all --source-branch=... --output=json`. Prefers open > draft > merged > closed,
 * then most recently updated, then highest IID.
 */
export function pickBranchMergeRequest(
  raw: unknown,
  branch: string,
  remote?: GitLabRepository | null,
  options?: MapMergeRequestOptions,
): PullRequest | null {
  return pickBranchMergeRequestEntry(raw, branch, remote, options)?.mr ?? null
}

export type GlabFailureReason = 'not-installed' | 'signed-out' | 'transient' | 'failed'

/** Classifies a failed `glab` execution cleanly without treating auth errors as network faults. */
export function classifyGlabFailure(result: ExecResult): GlabFailureReason {
  if (result.failure === 'not-found') return 'not-installed'
  if (result.failure === 'timeout') return 'transient'
  const detail = `${result.stderr}\n${result.stdout}\n${result.message}`
  if (GENUINE_GLAB_AUTH_FAILURE.test(detail)) return 'signed-out'
  if (TRANSIENT_GH_NETWORK_ERROR.test(detail)) return 'transient'
  return 'failed'
}
