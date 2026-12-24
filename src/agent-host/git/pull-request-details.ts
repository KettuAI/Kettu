// On-demand pull/merge request details: concise failure output lines for failing checks, and the
// branch's changed files against its base commit.

import type {
  ChangedFile,
  ChangeStatus,
  CheckRunFailure,
  GitLabRepository,
  GitStatus,
  PullRequest,
  PullRequestFiles,
} from '@shared/git'
import { GH_TIMEOUT_MS, GIT_TIMEOUT_MS, type Exec } from './exec'
import {
  checkRunAnnotationsArgs,
  extractJobIdFromUrl,
  extractRunIdFromUrl,
  jobLogFailedArgs,
  logFailedArgs,
  pullRequestFilesArgs,
  redactSensitiveLog,
} from './github'
import { gitlabEnvForRemote } from './gitlab'
import { parseNameStatus, parseNumstat, withLineCounts } from './parse'
import { resolvePullRequestBaseRef } from './pull-request-context'

const MAX_FAILED_CHECKS = 5
export const MAX_OUTPUT_LINE_CHARS = 160
export const MAX_OUTPUT_LINES = 2
export const MAX_OUTPUT_CHARS = 280
const TRACE_TAIL_BYTES = 128 * 1024

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// GitHub Actions `--log-failed` prefixes each line with `<job>\t<step>\t<ISO timestamp> `.
const GHA_LOG_PREFIX_RE = /^(?:[^\t]*\t){2}(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s+)?/
const ISO_TS_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/
const GENERIC_EXIT_RE =
  /^(?:##\[error\])?(?:Process completed with exit code \d+\.?|Error:\s*Process completed with exit code \d+\.?|Command failed with exit code \d+\.?|ELIFECYCLE\b.*|npm ERR!\b.*|ERR_PNPM_.*|make:\s*\*\*\*.*|ERROR:\s*Job failed:.*)$/i
const NOISE_LINE_RE =
  /^(?:##\[(?:group|endgroup|command|debug)\].*|section_(?:start|end):\d+:.*|\$\s+.*|>\s+.*|[-=─━]{4,}|at\s+.*:\d+:\d+\)?|❯\s+.*|⎯+)$/i
const ERROR_SIGNAL_RE =
  /(?:\b(?:error|failed|failure|fatal|exception|panic|assertionerror|expected|received|ts\d{4})\b|:\d+(?::\d+)?\s*(?:-|error\b|warning\b|$)|\(\d+,\d+\):\s*error\b|^FAIL\s+\S+|^×\s+|^✗\s+)/i
const FILE_LOCATION_RE = /(?:^|[\s(])[\w./-]+\.[a-z]{1,6}:\d+(?::\d+)?\b/i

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

function clipLine(line: string): string {
  return line.length > MAX_OUTPUT_LINE_CHARS ? `${line.slice(0, MAX_OUTPUT_LINE_CHARS - 1)}…` : line
}

function finalizeOutput(lines: readonly string[]): string {
  const joined = lines.slice(0, MAX_OUTPUT_LINES).map(clipLine).join('\n')
  return joined.length > MAX_OUTPUT_CHARS ? `${joined.slice(0, MAX_OUTPUT_CHARS - 1)}…` : joined
}

function cleanLogLine(raw: string): string {
  const stripped = raw
    .replace(ANSI_RE, '')
    .replace(GHA_LOG_PREFIX_RE, '')
    .replace(ISO_TS_PREFIX_RE, '')
    .replace(/^##\[error\]/i, '')
    .trim()
  return redactSensitiveLog(stripped)
}

function shortPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts.length <= 2 ? normalized : parts.slice(-2).join('/')
}

/** Extracts 1-2 concise redacted lines from GitHub check-run annotations, skipping generic exit lines. */
export function extractAnnotationOutput(rawAnnotations: unknown): string | null {
  if (!Array.isArray(rawAnnotations)) return null
  for (const entry of rawAnnotations) {
    if (!isObject(entry)) continue
    if (text(entry.annotation_level).toLowerCase() !== 'failure') continue
    const rawMessage = redactSensitiveLog(text(entry.message).replace(ANSI_RE, '')).trim()
    if (!rawMessage || GENERIC_EXIT_RE.test(rawMessage)) continue
    const msgLines = rawMessage
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !GENERIC_EXIT_RE.test(l))
    if (msgLines.length === 0) continue
    const path = text(entry.path).trim()
    const line = typeof entry.start_line === 'number' && entry.start_line > 0 ? entry.start_line : 0
    if (path && path !== '.github') {
      const loc = line > 0 ? `${shortPath(path)}:${line}` : shortPath(path)
      return finalizeOutput([loc, msgLines[0]!])
    }
    return finalizeOutput(msgLines)
  }
  return null
}

/** Extracts 1-2 concise redacted lines explaining why a CI job failed from its raw log output. */
export function extractCheckFailureOutput(rawLog: string): string | null {
  if (!rawLog.trim()) return null
  const lines = rawLog
    .split(/\r?\n/)
    .map(cleanLogLine)
    .filter((line) => line !== '' && !NOISE_LINE_RE.test(line))

  if (lines.length === 0) return null

  const meaningful = lines.filter((line) => !GENERIC_EXIT_RE.test(line))
  const pool = meaningful.length > 0 ? meaningful : lines

  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const line = pool[i]!
    if (!ERROR_SIGNAL_RE.test(line)) continue
    // Pair an assertion/error line with an immediately preceding file:line location when present.
    const prev = i > 0 ? pool[i - 1]! : null
    if (prev && FILE_LOCATION_RE.test(prev) && !FILE_LOCATION_RE.test(line)) {
      return finalizeOutput([prev, line])
    }
    // Or pair a file:line header with the immediately following error description line.
    const next = i + 1 < pool.length ? pool[i + 1]! : null
    if (FILE_LOCATION_RE.test(line) && next && ERROR_SIGNAL_RE.test(next)) {
      return finalizeOutput([line, next])
    }
    return finalizeOutput([line])
  }

  return finalizeOutput([pool[pool.length - 1]!])
}

async function readGithubCheckFailure(
  exec: Exec,
  cwd: string,
  owner: string,
  repo: string,
  name: string,
  url: string | null,
  summary: string | null | undefined,
): Promise<CheckRunFailure | null> {
  if (summary && summary.trim() !== '') {
    return { name, url, output: finalizeOutput([redactSensitiveLog(summary.trim())]) }
  }
  const jobId = extractJobIdFromUrl(url)
  if (jobId) {
    const annRes = await exec('gh', checkRunAnnotationsArgs(owner, repo, jobId), {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
    })
    if (annRes.failure === null && annRes.code === 0) {
      const fromAnn = extractAnnotationOutput(parseJson(annRes.stdout))
      if (fromAnn) return { name, url, output: fromAnn }
    }
    const jobRes = await exec('gh', jobLogFailedArgs(owner, repo, jobId), {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      maxBuffer: TRACE_TAIL_BYTES * 2,
    })
    if (jobRes.failure === null && jobRes.code === 0) {
      const fromLog = extractCheckFailureOutput(jobRes.stdout || jobRes.stderr)
      if (fromLog) return { name, url, output: fromLog }
    }
  }
  const runId = extractRunIdFromUrl(url)
  if (runId) {
    const runRes = await exec('gh', logFailedArgs(owner, repo, runId), {
      cwd,
      timeoutMs: GH_TIMEOUT_MS,
      maxBuffer: TRACE_TAIL_BYTES * 2,
    })
    if (runRes.failure === null && runRes.code === 0) {
      const fromLog = extractCheckFailureOutput(runRes.stdout || runRes.stderr)
      if (fromLog) return { name, url, output: fromLog }
    }
  }
  return null
}

async function readGitlabCheckFailures(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository,
  baseEnv: NodeJS.ProcessEnv,
): Promise<CheckRunFailure[]> {
  if (!pr.pipelineId) return []
  const env = gitlabEnvForRemote(gitlab, baseEnv)
  const project = `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}`
  const jobsRes = await exec(
    'glab',
    ['api', `${project}/pipelines/${pr.pipelineId}/jobs?scope[]=failed&per_page=10`],
    { cwd, timeoutMs: GH_TIMEOUT_MS, env },
  )
  if (jobsRes.failure !== null || jobsRes.code !== 0) return []
  const rawJobs = parseJson(jobsRes.stdout)
  if (!Array.isArray(rawJobs)) return []

  const failedJobs = rawJobs.filter(isObject).slice(0, MAX_FAILED_CHECKS)
  const settled = await Promise.all(
    failedJobs.map(async (job): Promise<CheckRunFailure | null> => {
      const id =
        typeof job.id === 'number' && Number.isSafeInteger(job.id) && job.id > 0 ? job.id : null
      const name = text(job.name).trim() || 'Pipeline'
      const rawUrl = text(job.web_url).trim()
      const url = rawUrl.startsWith('https://') || rawUrl.startsWith('http://') ? rawUrl : null
      if (id === null) return null
      const traceRes = await exec('glab', ['api', `${project}/jobs/${id}/trace`], {
        cwd,
        timeoutMs: GH_TIMEOUT_MS,
        maxBuffer: TRACE_TAIL_BYTES * 2,
        env,
      })
      const output =
        traceRes.failure === null && traceRes.code === 0
          ? extractCheckFailureOutput(traceRes.stdout)
          : null
      return output ? { name, url, output } : null
    }),
  )
  return settled.filter((item): item is CheckRunFailure => item !== null)
}

/** Reads concise failure output lines for failing checks of `pr` (GitHub or GitLab). */
export async function readCheckFailures(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository | null,
  env: NodeJS.ProcessEnv,
): Promise<CheckRunFailure[]> {
  if (pr.provider === 'gitlab') {
    if (!gitlab) return []
    return readGitlabCheckFailures(exec, cwd, pr, gitlab, env)
  }
  const failing = pr.checks.runs
    .filter((run) => run.outcome === 'failed')
    .slice(0, MAX_FAILED_CHECKS)
  if (failing.length === 0) return []
  const results = await Promise.all(
    failing.map((run) =>
      readGithubCheckFailure(exec, cwd, pr.owner, pr.repo, run.name, run.url, run.summary),
    ),
  )
  return results.filter((item): item is CheckRunFailure => item !== null)
}

async function verifyCommitOid(exec: Exec, cwd: string, rev: string): Promise<string | null> {
  const res = await exec('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) return null
  const oid = res.stdout.trim()
  return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null
}

function mapApiFileStatus(status: string): ChangeStatus {
  switch (status.toLowerCase()) {
    case 'added':
      return 'added'
    case 'removed':
    case 'deleted':
      return 'deleted'
    case 'renamed':
      return 'renamed'
    case 'copied':
      return 'copied'
    default:
      return 'modified'
  }
}

async function readGithubPullRequestFiles(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
): Promise<PullRequestFiles> {
  const res = await exec('gh', pullRequestFilesArgs(pr.owner, pr.repo, pr.number), {
    cwd,
    timeoutMs: GH_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) {
    return { baseOid: null, headOid: pr.headOid ?? null, files: [] }
  }
  const raw = parseJson(res.stdout)
  if (!Array.isArray(raw)) return { baseOid: null, headOid: pr.headOid ?? null, files: [] }
  const files: ChangedFile[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const path = text(item.filename)
    if (!path) continue
    const oldPath = text(item.previous_filename) || null
    files.push({
      path,
      oldPath,
      status: mapApiFileStatus(text(item.status)),
      insertions: typeof item.additions === 'number' ? item.additions : null,
      deletions: typeof item.deletions === 'number' ? item.deletions : null,
    })
  }
  return { baseOid: null, headOid: pr.headOid ?? null, files }
}

async function readGitlabMergeRequestFiles(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  gitlab: GitLabRepository,
  baseEnv: NodeJS.ProcessEnv,
): Promise<PullRequestFiles> {
  const env = gitlabEnvForRemote(gitlab, baseEnv)
  const project = `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}`
  const res = await exec(
    'glab',
    ['api', `${project}/merge_requests/${pr.number}/diffs?per_page=100`],
    { cwd, timeoutMs: GH_TIMEOUT_MS, env },
  )
  if (res.failure !== null || res.code !== 0) {
    return { baseOid: null, headOid: pr.headOid ?? null, files: [] }
  }
  const raw = parseJson(res.stdout)
  if (!Array.isArray(raw)) return { baseOid: null, headOid: pr.headOid ?? null, files: [] }
  const files: ChangedFile[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const path = text(item.new_path) || text(item.old_path)
    if (!path) continue
    const oldPath = item.renamed_file === true ? text(item.old_path) || null : null
    const status: ChangeStatus =
      item.new_file === true
        ? 'added'
        : item.deleted_file === true
          ? 'deleted'
          : item.renamed_file === true
            ? 'renamed'
            : 'modified'
    files.push({ path, oldPath, status, insertions: null, deletions: null })
  }
  return { baseOid: null, headOid: pr.headOid ?? null, files }
}

/**
 * Lists files changed by `pr` against its base commit, preferring local git objects (so full
 * two-sided diffs and image diffs work directly via `git.fileDiff` with `baseRef` and `ref`) and
 * falling back to the platform API when the commits are not present locally.
 */
export async function readPullRequestFiles(
  exec: Exec,
  cwd: string,
  pr: PullRequest,
  status: GitStatus,
  gitlab: GitLabRepository | null,
  env: NodeJS.ProcessEnv,
): Promise<PullRequestFiles> {
  const headCandidate =
    (pr.headOid ? await verifyCommitOid(exec, cwd, pr.headOid) : null) ??
    (status.head.branch === pr.head && status.head.oid
      ? await verifyCommitOid(exec, cwd, status.head.oid)
      : null)

  if (headCandidate && pr.base) {
    const resolvedBase = await resolvePullRequestBaseRef(exec, cwd, {
      base: pr.base,
      defaultBranch: status.defaultBranch,
      remoteBase: status.base?.name ?? null,
    })
    const candidates = [
      ...(status.remote ? [`refs/remotes/${status.remote.name}/${pr.base}`] : []),
      resolvedBase,
      `refs/heads/${pr.base}`,
    ]
    let baseOid: string | null = null
    for (const candidate of candidates) {
      if (!candidate || candidate.startsWith('-')) continue
      const verified = await verifyCommitOid(exec, cwd, candidate)
      if (!verified) continue
      const mb = await exec('git', ['merge-base', verified, headCandidate], {
        cwd,
        timeoutMs: GIT_TIMEOUT_MS,
      })
      if (mb.failure === null && mb.code === 0) {
        const oid = mb.stdout.trim()
        if (/^[0-9a-f]{40,64}$/i.test(oid)) {
          baseOid = oid
          break
        }
      }
    }
    if (baseOid) {
      const [names, numbers] = await Promise.all([
        exec(
          'git',
          ['diff', '--no-ext-diff', '-z', '-M', '--name-status', baseOid, headCandidate, '--'],
          {
            cwd,
            timeoutMs: GIT_TIMEOUT_MS,
          },
        ),
        exec(
          'git',
          ['diff', '--no-ext-diff', '-z', '-M', '--numstat', baseOid, headCandidate, '--'],
          {
            cwd,
            timeoutMs: GIT_TIMEOUT_MS,
          },
        ),
      ])
      if (
        names.failure === null &&
        names.code === 0 &&
        numbers.failure === null &&
        numbers.code === 0
      ) {
        const files = withLineCounts(parseNameStatus(names.stdout), parseNumstat(numbers.stdout))
        return { baseOid, headOid: headCandidate, files }
      }
    }
  }

  if (pr.provider === 'gitlab') {
    return gitlab
      ? readGitlabMergeRequestFiles(exec, cwd, pr, gitlab, env)
      : { baseOid: null, headOid: pr.headOid ?? null, files: [] }
  }
  return readGithubPullRequestFiles(exec, cwd, pr)
}
