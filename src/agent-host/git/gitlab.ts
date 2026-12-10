// What the GitLab CLI (glab) is asked for, and how its JSON maps to Kettu's pull/merge request model.

import { parse as parseYaml } from 'yaml'
import {
  TRANSIENT_GH_NETWORK_ERROR,
  type CheckRun,
  type GitLabRepository,
  type PullRequest,
  type PullRequestAuthor,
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
    `--repo=${repoOrigin}/${remote.projectPath}`,
  ]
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

function summarizePipeline(raw: unknown): PullRequest['checks'] {
  if (!isObject(raw)) {
    return { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] }
  }
  const status = text(raw.status).toLowerCase()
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
    case 'preparing':
    case 'scheduled':
      outcome = 'pending'
      break
    default:
      outcome = null
  }
  if (!outcome) {
    return { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] }
  }
  const run: CheckRun = {
    name: 'Pipeline',
    outcome,
    url: httpOrHttpsUrl(raw.web_url),
    startedAt: timeOf(raw.started_at ?? raw.created_at),
    completedAt: timeOf(raw.finished_at),
  }
  return {
    state: outcome === 'failed' ? 'failing' : outcome === 'pending' ? 'pending' : 'passing',
    passed: outcome === 'passed' ? 1 : 0,
    failed: outcome === 'failed' ? 1 : 0,
    pending: outcome === 'pending' ? 1 : 0,
    runs: [run],
  }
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

function mergeRequestMergeable(json: Json): PullRequest['mergeable'] {
  if (json.has_conflicts === true) return 'conflicting'
  const detailed = text(json.detailed_merge_status).toLowerCase()
  switch (detailed) {
    case 'conflict':
      return 'conflicting'
    case 'mergeable':
      return 'clean'
    case 'draft_status':
    case 'not_approved':
    case 'ci_must_pass':
    case 'ci_still_running':
    case 'discussions_not_resolved':
    case 'blocked_status':
    case 'need_rebase':
    case 'requested_changes':
    case 'not_open':
    case 'policies_denied':
    case 'jira_association_missing':
    case 'commits_status':
    case 'approvals_syncing':
    case 'external_status_checks':
      return 'blocked'
  }
  switch (text(json.merge_status).toLowerCase()) {
    case 'cannot_be_merged':
      return 'conflicting'
    case 'can_be_merged':
      return json.draft === true || json.work_in_progress === true ? 'blocked' : 'clean'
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

/** Maps a GitLab REST/glab Merge Request JSON object to Kettu's shared PullRequest model. */
export function mapMergeRequest(raw: unknown, remote?: GitLabRepository | null): PullRequest {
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
  const iid = positiveInt(raw.iid) ?? parts.number
  const title = text(raw.title)
  const diffRefs = isObject(raw.diff_refs) ? raw.diff_refs : null
  const headOid = text(raw.sha) || (diffRefs ? text(diffRefs.head_sha) : '') || null

  return {
    provider: 'gitlab',
    url,
    owner: parts.owner || remote?.namespace || '',
    repo: parts.repo || remote?.repo || '',
    number: iid,
    title,
    state: mergeRequestState(raw, title),
    head: text(raw.source_branch),
    base: text(raw.target_branch),
    headOid,
    checks: summarizePipeline(raw.head_pipeline ?? raw.pipeline),
    review: mergeRequestReview(raw),
    mergeable: mergeRequestMergeable(raw),
    updatedAt: timeOf(raw.updated_at) ?? 0,
    author: mergeRequestAuthor(raw.author),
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

/**
 * Picks the primary merge request associated with `branch` from the JSON array returned by
 * `glab mr list --all --source-branch=... --output=json`. Prefers open > draft > merged > closed,
 * then most recently updated, then highest IID.
 */
export function pickBranchMergeRequest(
  raw: unknown,
  branch: string,
  remote?: GitLabRepository | null,
): PullRequest | null {
  if (!Array.isArray(raw)) {
    throw new LocalizedError({ key: 'git.unexpected.mergeRequestList' })
  }
  let best: PullRequest | null = null
  for (const item of raw) {
    if (!isObject(item)) continue
    const sourceBranch = text(item.source_branch)
    if (sourceBranch && sourceBranch !== branch) continue
    let candidate: PullRequest
    try {
      candidate = mapMergeRequest(item, remote)
    } catch {
      continue
    }
    if (!best) {
      best = candidate
      continue
    }
    const priorityDiff = MR_STATE_PRIORITY[candidate.state] - MR_STATE_PRIORITY[best.state]
    if (
      priorityDiff > 0 ||
      (priorityDiff === 0 &&
        (candidate.updatedAt > best.updatedAt ||
          (candidate.updatedAt === best.updatedAt && candidate.number > best.number)))
    ) {
      best = candidate
    }
  }
  return best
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
