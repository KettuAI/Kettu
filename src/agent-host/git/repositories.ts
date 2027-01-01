// Light summaries of a project's repositories, for choosing which one to look at: bounded
// background concurrency, adaptive TTL backoff for slow repos, cached git config, and degraded
// untracked scanning on large or slow repositories. None of them is watched.

import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { ProjectRepositorySource, RepositorySummary } from '@shared/git'
import { GIT_TIMEOUT_MS, type Exec, type ExecPriority, type ExecResult } from './exec'
import {
  parseConfigEntries,
  parseGithubRemote,
  parseGitlabRemote,
  parsePorcelainEntries,
  parsePorcelainStatus,
  pickRemote,
  resolvePushTarget,
  type ParseGitlabRemoteOptions,
} from './parse'
import { GIT_CONFIG_PATTERN, globalConfigFiles, readRemoteBranchUpstream } from './status'

export interface RepositoryTarget {
  root: string
  name: string
  source: ProjectRepositorySource
}

export type RepositorySummaryGitPart = Omit<RepositorySummary, 'root' | 'name' | 'source'>

export const SUMMARY_CONCURRENCY = 1
export const SUMMARY_CACHE_SIZE = 256
export const SUMMARY_CACHE_FAST_MS = 10_000
export const SUMMARY_CACHE_MEDIUM_MS = 30_000
export const SUMMARY_CACHE_SLOW_MS = 60_000
export const SUMMARY_CACHE_VERY_SLOW_MS = 120_000
export const SUMMARY_FAILURE_FAST_MS = 5_000
export const SUMMARY_FAST_THRESHOLD_MS = 200
export const SUMMARY_SLOW_THRESHOLD_MS = 1_000
export const SUMMARY_VERY_SLOW_THRESHOLD_MS = 3_000
/** Index size threshold above which sidebar summaries skip untracked directory crawls. */
export const LARGE_INDEX_BYTES = 10 * 1024 * 1024
/** Interval after which a duration-degraded repo probes full untracked status again. */
export const DEGRADED_REPROBE_MS = 10 * 60_000

const MAX_DOT_GIT_FILE_BYTES = 4096

const FAILED: RepositorySummaryGitPart = {
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  changed: 0,
  github: null,
  gitlab: null,
  failed: true,
}

export interface SummaryStat {
  size: number
  mtimeMs: number
  isDirectory(): boolean
  isFile(): boolean
}

export interface SummaryFs {
  stat(path: string): Promise<SummaryStat>
  readFile(path: string, encoding: 'utf8'): Promise<string>
}

const DEFAULT_FS: SummaryFs = { stat, readFile }

export interface ReadRepositorySummaryOptions {
  /** Skip untracked directory traversal (used for large or slow repositories). */
  skipUntracked?: boolean
  /** Pre-read git config entries reused from `.git/config` signature cache. */
  configEntries?: readonly [string, string][]
  /** Queue scheduling priority passed to `exec` for `git status`. */
  priority?: ExecPriority
  /** Clock used as fallback when `ExecResult.durationMs` is absent. */
  now?: () => number
}

interface DetailedSummaryRead {
  value: RepositorySummaryGitPart
  statusDurationMs: number
  statusTimedOut: boolean
  /** Newly read config entries when `git config` ran and exited 0 or 1, else null. */
  fetchedConfigEntries: [string, string][] | null
}

/** Adaptive cache TTL scaled by observed `git status` execution duration. */
export function summaryCacheTtlMs(durationMs: number, failed = false): number {
  if (failed) {
    return durationMs >= SUMMARY_SLOW_THRESHOLD_MS
      ? SUMMARY_CACHE_VERY_SLOW_MS
      : SUMMARY_FAILURE_FAST_MS
  }
  if (durationMs >= SUMMARY_VERY_SLOW_THRESHOLD_MS) return SUMMARY_CACHE_VERY_SLOW_MS
  if (durationMs >= SUMMARY_SLOW_THRESHOLD_MS) return SUMMARY_CACHE_SLOW_MS
  if (durationMs >= SUMMARY_FAST_THRESHOLD_MS) return SUMMARY_CACHE_MEDIUM_MS
  return SUMMARY_CACHE_FAST_MS
}

async function run(
  exec: Exec,
  root: string,
  args: string[],
  priority?: ExecPriority,
  maxBuffer?: number,
): Promise<ExecResult | null> {
  try {
    return await exec('git', args, {
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
      ...(maxBuffer !== undefined ? { maxBuffer } : {}),
      ...(priority !== undefined ? { priority } : {}),
    })
  } catch {
    return null
  }
}

async function readRepositorySummaryDetailed(
  exec: Exec,
  root: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
  options: ReadRepositorySummaryOptions = {},
): Promise<DetailedSummaryRead> {
  const clock = options.now ?? Date.now
  const untrackedArg = options.skipUntracked ? '--untracked-files=no' : '--untracked-files=normal'
  const statusStartedAt = clock()
  const [status, config] = await Promise.all([
    run(exec, root, ['status', '--porcelain=v2', '--branch', '-z', untrackedArg], options.priority),
    options.configEntries !== undefined
      ? Promise.resolve(null)
      : run(exec, root, ['config', '-z', '--get-regexp', GIT_CONFIG_PATTERN]),
  ])
  let statusDurationMs = status?.durationMs ?? Math.max(0, clock() - statusStartedAt)
  let statusTimedOut = status?.failure === 'timeout'

  let fetchedConfigEntries: [string, string][] | null = null
  if (options.configEntries === undefined && config && config.failure === null) {
    if (config.code === 0) fetchedConfigEntries = parseConfigEntries(config.stdout)
    // Exit code 1 means no entry matched.
    else if (config.code === 1) fetchedConfigEntries = []
  }

  if (!status || status.failure !== null || status.code !== 0) {
    return { value: FAILED, statusDurationMs, statusTimedOut, fetchedConfigEntries }
  }
  const parsed = parsePorcelainStatus(status.stdout)
  const entries = parsePorcelainEntries(status.stdout)
  const changed = new Set([...entries.paths, ...entries.untrackedPaths, ...entries.folders])
  const overlap = entries.folders.filter((dir) => entries.paths.some((p) => p.startsWith(dir)))
  if (overlap.length) {
    const args = ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--']
    args.push(...overlap.map((dir) => `:(top,literal)${dir}`))
    const listStartedAt = clock()
    const listed = await run(exec, root, args, options.priority, 1024 * 1024)
    statusDurationMs += listed?.durationMs ?? Math.max(0, clock() - listStartedAt)
    statusTimedOut = statusTimedOut || listed?.failure === 'timeout'
    if (listed?.failure === null && listed.code === 0 && listed.stdout) {
      for (const dir of overlap) changed.delete(dir)
      for (const file of listed.stdout.split('\0').filter(Boolean)) changed.add(file)
    }
  }
  // Keep the branch name git reports even on an unborn repository (oid === null).
  const unborn = parsed.oid === null
  const branch = parsed.branch
  const configEntries = options.configEntries ?? fetchedConfigEntries
  const remote = configEntries ? pickRemote(configEntries, branch) : null
  let upstreamName: string | null =
    parsed.upstream !== null && parsed.ahead !== null ? parsed.upstream : null
  let ahead = upstreamName !== null ? (parsed.ahead ?? 0) : 0
  let behind = upstreamName !== null ? parsed.behind : 0
  if (parsed.oid !== null && parsed.upstream === null && branch !== null && configEntries) {
    const push = resolvePushTarget(configEntries, branch, gitlabOptions)
    if (push.kind === 'remote' && push.setUpstream) {
      const inferred = await readRemoteBranchUpstream(
        exec,
        root,
        push.remote,
        push.branch,
        parsed.oid,
        options.priority,
      )
      if (inferred !== null) {
        upstreamName = inferred.upstream.name
        ahead = inferred.upstream.ahead
        behind = inferred.upstream.behind
      }
    }
  }
  return {
    value: {
      branch,
      upstream: upstreamName,
      ahead,
      behind,
      changed: changed.size,
      github: remote ? parseGithubRemote(remote.url) : null,
      gitlab: remote ? parseGitlabRemote(remote.url, gitlabOptions) : null,
      ...(unborn ? { unborn: true as const } : {}),
      ...(parsed.detached && parsed.oid !== null ? { detachedAt: parsed.oid } : {}),
    },
    statusDurationMs,
    statusTimedOut,
    fetchedConfigEntries,
  }
}

/** Reads one repository's branch, upstream counts, number of changes and remote host. */
export async function readRepositorySummary(
  exec: Exec,
  root: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
  options?: ReadRepositorySummaryOptions,
): Promise<RepositorySummaryGitPart> {
  return (await readRepositorySummaryDetailed(exec, root, gitlabOptions, options)).value
}

async function resolveGitPaths(
  root: string,
  fs: SummaryFs,
): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGit = join(root, '.git')
  let info: SummaryStat
  try {
    info = await fs.stat(dotGit)
  } catch {
    return null
  }
  if (info.isDirectory()) return { gitDir: dotGit, commonDir: dotGit }
  if (!info.isFile() || info.size === 0 || info.size > MAX_DOT_GIT_FILE_BYTES) return null
  let content: string
  try {
    content = await fs.readFile(dotGit, 'utf8')
  } catch {
    return null
  }
  const firstLine =
    content
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/, 1)[0]
      ?.trim() ?? ''
  const match = /^gitdir:\s*(.+)$/i.exec(firstLine)
  const pointer = match?.[1]?.trim()
  if (!pointer) return null
  const gitDir = resolve(root, pointer)
  let commonDir = gitDir
  const commonFile = join(gitDir, 'commondir')
  try {
    const commonStat = await fs.stat(commonFile)
    if (commonStat.isFile() && commonStat.size > 0 && commonStat.size <= MAX_DOT_GIT_FILE_BYTES) {
      const commonRaw = (await fs.readFile(commonFile, 'utf8'))
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/, 1)[0]
        ?.trim()
      if (commonRaw) commonDir = resolve(gitDir, commonRaw)
    }
  } catch {
    // Non-worktree gitdir has no commondir file.
  }
  return { gitDir, commonDir }
}

async function statSignature(path: string, fs: SummaryFs): Promise<string> {
  try {
    const info = await fs.stat(path)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

async function readIndexSize(gitDir: string, fs: SummaryFs): Promise<number> {
  try {
    const info = await fs.stat(join(gitDir, 'index'))
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.trunc(limit))
  let active = 0
  const queue: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolveWait) => queue.push(resolveWait))
    }
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      const next = queue.shift()
      if (next) next()
    }
  }
}

export interface RepositorySummariesOptions {
  /** Awaits an active live `readStatus` refresh for `root` so summary reads reuse its seeded result. */
  awaitLiveRefresh?: (root: string) => Promise<void>
  /** Shared concurrency cap across all concurrent summary calls; defaults to `SUMMARY_CONCURRENCY`. */
  concurrency?: number
  /** Override for `.git/index` large-repo degradation threshold in bytes. */
  largeIndexBytes?: number
  /** Override for degraded untracked re-probe interval in milliseconds. */
  degradedReprobeMs?: number
  /** Filesystem hooks, overridable in tests. */
  fs?: SummaryFs
  /** Global git config file paths, overridable in tests. */
  globalConfigFiles?: () => string[]
}

export interface RepositorySummaryReader {
  (targets: readonly RepositoryTarget[]): Promise<RepositorySummary[]>
  /** Clears the cached summary for `root` while preserving slow-repo telemetry and config cache. */
  invalidate: (root: string) => void
  /** Seeds a fresh summary and observed full `git status` duration from a live `readStatus`. */
  seed: (root: string, value: RepositorySummaryGitPart, durationMs: number) => void
  /** Records an observed full `git status` duration (for example after a live timeout). */
  recordStatusDuration: (root: string, durationMs: number, failed?: boolean) => void
}

interface RepoSummaryTelemetry {
  lastDurationMs: number
  slowNormalDurationMs: number
  degradedAt: number
  degradedByDuration: boolean
}

/** Summaries of the targets, in their order, with shared low concurrency and adaptive TTL backoff. */
export function createRepositorySummaries(
  exec: Exec,
  now: () => number,
  keyOf: (root: string) => string,
  getGitlabOptions?: () => Promise<ParseGitlabRemoteOptions | undefined>,
  options: RepositorySummariesOptions = {},
): RepositorySummaryReader {
  const fs = options.fs ?? DEFAULT_FS
  const getGlobalConfigFiles = options.globalConfigFiles ?? globalConfigFiles
  const largeIndexBytes = options.largeIndexBytes ?? LARGE_INDEX_BYTES
  const degradedReprobeMs = options.degradedReprobeMs ?? DEGRADED_REPROBE_MS
  const limitRun = createLimiter(options.concurrency ?? SUMMARY_CONCURRENCY)

  const cache = new Map<string, { at: number; ttlMs: number; value: RepositorySummaryGitPart }>()
  const configCache = new Map<string, { signature: string; entries: [string, string][] }>()
  const telemetry = new Map<string, RepoSummaryTelemetry>()
  const generations = new Map<string, number>()
  const loads = new Map<string, { gen: number; promise: Promise<RepositorySummaryGitPart> }>()

  const bumpGeneration = (key: string): number => {
    const next = (generations.get(key) ?? 0) + 1
    lruSet(generations, key, next, SUMMARY_CACHE_SIZE * 2)
    return next
  }

  const getFreshCache = (key: string): RepositorySummaryGitPart | null => {
    const cached = cache.get(key)
    if (!cached) return null
    if (now() - cached.at < cached.ttlMs) return cached.value
    return null
  }

  const recordFullStatusTelemetry = (key: string, durationMs: number, failed: boolean): void => {
    const prev = telemetry.get(key)
    const slow = durationMs >= SUMMARY_SLOW_THRESHOLD_MS
    if (slow) {
      lruSet(
        telemetry,
        key,
        {
          lastDurationMs: durationMs,
          slowNormalDurationMs: durationMs,
          degradedAt: now(),
          degradedByDuration: true,
        },
        SUMMARY_CACHE_SIZE,
      )
    } else if (!failed) {
      lruSet(
        telemetry,
        key,
        {
          lastDurationMs: durationMs,
          slowNormalDurationMs: 0,
          degradedAt: 0,
          degradedByDuration: false,
        },
        SUMMARY_CACHE_SIZE,
      )
    } else if (prev) {
      lruSet(telemetry, key, { ...prev, lastDurationMs: durationMs }, SUMMARY_CACHE_SIZE)
    }
  }

  const read = (root: string): Promise<RepositorySummaryGitPart> => {
    const key = keyOf(root)
    const cached = getFreshCache(key)
    if (cached !== null) return Promise.resolve(cached)
    const currentGen = generations.get(key) ?? 0
    const existing = loads.get(key)
    if (existing && existing.gen === currentGen) return existing.promise
    const entry: { gen: number; promise: Promise<RepositorySummaryGitPart> } = {
      gen: currentGen,
      promise: Promise.resolve(FAILED),
    }
    entry.promise = (async () => {
      if (options.awaitLiveRefresh) {
        await options.awaitLiveRefresh(root).catch(() => {})
        const seeded = getFreshCache(key)
        if (seeded !== null) return seeded
      }
      return await limitRun(async () => {
        // Re-check cache after waiting in queue in case a live refresh seeded it.
        const afterWait = getFreshCache(key)
        if (afterWait !== null) return afterWait

        const gen = generations.get(key) ?? 0
        const [gitlabOptions, gitPaths] = await Promise.all([
          Promise.resolve(getGitlabOptions?.()),
          resolveGitPaths(root, fs),
        ])

        let configSig: string | null = null
        let cachedConfigEntries: [string, string][] | undefined
        let isLargeIndex = false
        if (gitPaths !== null) {
          const configPaths = [join(gitPaths.commonDir, 'config'), ...getGlobalConfigFiles()]
          const [sigParts, indexBytes] = await Promise.all([
            Promise.all(configPaths.map((path) => statSignature(path, fs))),
            readIndexSize(gitPaths.gitDir, fs),
          ])
          configSig = sigParts.join('|')
          const hit = configCache.get(key)
          if (hit && hit.signature === configSig) cachedConfigEntries = hit.entries
          isLargeIndex = indexBytes >= largeIndexBytes
        }

        const priorTelemetry = telemetry.get(key)
        const reprobeDue =
          priorTelemetry?.degradedByDuration === true &&
          now() - priorTelemetry.degradedAt >= degradedReprobeMs
        const skipUntracked =
          isLargeIndex || (priorTelemetry?.degradedByDuration === true && !reprobeDue)

        const detailed = await readRepositorySummaryDetailed(exec, root, gitlabOptions, {
          skipUntracked,
          configEntries: cachedConfigEntries,
          priority: 'low',
          now,
        })

        if (configSig !== null && detailed.fetchedConfigEntries !== null) {
          lruSet(
            configCache,
            key,
            { signature: configSig, entries: detailed.fetchedConfigEntries },
            SUMMARY_CACHE_SIZE,
          )
        }

        const failed = detailed.value.failed === true
        const effectiveDurationMs = detailed.statusTimedOut
          ? Math.max(detailed.statusDurationMs, SUMMARY_SLOW_THRESHOLD_MS)
          : detailed.statusDurationMs

        if (!skipUntracked) {
          recordFullStatusTelemetry(key, effectiveDurationMs, failed)
        } else {
          lruSet(
            telemetry,
            key,
            {
              lastDurationMs: effectiveDurationMs,
              slowNormalDurationMs: priorTelemetry?.slowNormalDurationMs ?? 0,
              degradedAt: priorTelemetry?.degradedAt ?? 0,
              degradedByDuration: priorTelemetry?.degradedByDuration ?? false,
            },
            SUMMARY_CACHE_SIZE,
          )
        }

        let ttlMs = summaryCacheTtlMs(effectiveDurationMs, failed)
        if (skipUntracked && !failed) {
          // Keep degraded large/slow repos on a relaxed cadence even when --untracked-files=no is quick.
          const floorTtl =
            priorTelemetry?.degradedByDuration &&
            priorTelemetry.slowNormalDurationMs >= SUMMARY_VERY_SLOW_THRESHOLD_MS
              ? SUMMARY_CACHE_SLOW_MS
              : SUMMARY_CACHE_MEDIUM_MS
          ttlMs = Math.max(ttlMs, floorTtl)
        }

        // Only cache if no invalidation or newer seed happened while this read was in flight.
        if ((generations.get(key) ?? 0) === gen) {
          lruSet(cache, key, { at: now(), ttlMs, value: detailed.value }, SUMMARY_CACHE_SIZE)
        }
        return detailed.value
      })
    })().finally(() => {
      if (loads.get(key) === entry) loads.delete(key)
    })
    loads.set(key, entry)
    return entry.promise
  }

  const summarize = ((targets: readonly RepositoryTarget[]) =>
    Promise.all(
      targets.map(async (target) => ({
        root: target.root,
        name: target.name,
        source: target.source,
        ...(await read(target.root)),
      })),
    )) as RepositorySummaryReader

  summarize.invalidate = (root: string) => {
    const key = keyOf(root)
    bumpGeneration(key)
    cache.delete(key)
    loads.delete(key)
  }

  summarize.seed = (root: string, value: RepositorySummaryGitPart, durationMs: number) => {
    const key = keyOf(root)
    bumpGeneration(key)
    loads.delete(key)
    recordFullStatusTelemetry(key, durationMs, value.failed === true)
    const ttlMs = summaryCacheTtlMs(durationMs, value.failed === true)
    lruSet(cache, key, { at: now(), ttlMs, value }, SUMMARY_CACHE_SIZE)
  }

  summarize.recordStatusDuration = (root: string, durationMs: number, failed = false) => {
    const key = keyOf(root)
    recordFullStatusTelemetry(key, durationMs, failed)
  }

  return summarize
}
