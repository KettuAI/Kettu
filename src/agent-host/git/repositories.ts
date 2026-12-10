// Light summaries of a project's repositories, for choosing which one to look at: one status and
// one config read each, a few at a time, kept for a few seconds. None of them is watched.

import type { ProjectRepositorySource, RepositorySummary } from '@shared/git'
import { mapLimit } from '../map-limit'
import { GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  parseConfigEntries,
  parseGithubRemote,
  parseGitlabRemote,
  parsePorcelainEntries,
  parsePorcelainStatus,
  pickRemote,
  type ParseGitlabRemoteOptions,
} from './parse'

export interface RepositoryTarget {
  root: string
  name: string
  source: ProjectRepositorySource
}

type GitPart = Omit<RepositorySummary, 'root' | 'name' | 'source'>

const SUMMARY_CACHE_MS = 5_000
const SUMMARY_CACHE_SIZE = 256
const SUMMARY_CONCURRENCY = 4

const FAILED: GitPart = {
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  changed: 0,
  github: null,
  gitlab: null,
  failed: true,
}

async function run(exec: Exec, root: string, args: string[]): Promise<ExecResult | null> {
  try {
    return await exec('git', args, { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
  } catch {
    return null
  }
}

/** Reads one repository's branch, upstream counts, number of changes and remote host. */
export async function readRepositorySummary(
  exec: Exec,
  root: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
): Promise<GitPart> {
  const [status, config] = await Promise.all([
    run(exec, root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']),
    run(exec, root, ['config', '-z', '--get-regexp', '^(remote\\..+\\.url|branch\\..+\\.remote)$']),
  ])
  if (!status || status.failure !== null || status.code !== 0) return FAILED
  const parsed = parsePorcelainStatus(status.stdout)
  const entries = parsePorcelainEntries(status.stdout)
  // An unborn branch has a name in git's output but no commit to compare.
  const unborn = parsed.oid === null
  const branch = unborn ? null : parsed.branch
  const published = parsed.upstream !== null && parsed.ahead !== null
  // Exit code 1 means no entry matched.
  const remote =
    config && config.failure === null && config.code === 0
      ? pickRemote(parseConfigEntries(config.stdout), branch)
      : null
  return {
    branch,
    upstream: published ? parsed.upstream : null,
    ahead: published ? (parsed.ahead ?? 0) : 0,
    behind: published ? parsed.behind : 0,
    changed: entries.paths.length + entries.untrackedPaths.length + entries.folders.length,
    github: remote ? parseGithubRemote(remote.url) : null,
    gitlab: remote ? parseGitlabRemote(remote.url, gitlabOptions) : null,
    ...(unborn ? { unborn: true as const } : {}),
  }
}

export interface RepositorySummaryReader {
  (targets: readonly RepositoryTarget[]): Promise<RepositorySummary[]>
  /** 清除指定仓库根路径的摘要缓存，确保显式刷新或写操作后立即可读到最新状态。 */
  invalidate: (root: string) => void
}

/** Summaries of the targets, in their order, each read again once it is a few seconds old. */
export function createRepositorySummaries(
  exec: Exec,
  now: () => number,
  keyOf: (root: string) => string,
  getGitlabOptions?: () => Promise<ParseGitlabRemoteOptions | undefined>,
): RepositorySummaryReader {
  const cache = new Map<string, { at: number; value: GitPart }>()
  const loads = new Map<string, Promise<GitPart>>()

  const read = (root: string): Promise<GitPart> => {
    const key = keyOf(root)
    const cached = cache.get(key)
    if (cached && now() - cached.at < SUMMARY_CACHE_MS) return Promise.resolve(cached.value)
    let load = loads.get(key)
    if (!load) {
      load = Promise.resolve(getGitlabOptions?.())
        .then((gitlabOptions) => readRepositorySummary(exec, root, gitlabOptions))
        .then((value) => {
          cache.delete(key)
          cache.set(key, { at: now(), value })
          while (cache.size > SUMMARY_CACHE_SIZE) {
            const oldest = cache.keys().next().value
            if (oldest === undefined) break
            cache.delete(oldest)
          }
          return value
        })
        .finally(() => loads.delete(key))
      loads.set(key, load)
    }
    return load
  }

  const summarize = ((targets: readonly RepositoryTarget[]) =>
    mapLimit(targets, SUMMARY_CONCURRENCY, async (target) => ({
      root: target.root,
      name: target.name,
      source: target.source,
      ...(await read(target.root)),
    }))) as RepositorySummaryReader

  summarize.invalidate = (root: string) => {
    cache.delete(keyOf(root))
  }

  return summarize
}
