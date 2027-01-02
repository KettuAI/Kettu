// One status refresh: the commands of the design's table, run for one project folder.

import { createHash } from 'node:crypto'
import { lstat, stat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { GIT_STATUS_COMMIT_LIMIT, type CommitSummary, type GitStatus } from '@shared/git'
import {
  CommandError,
  expectOk,
  GIT_TIMEOUT_MS,
  type Exec,
  type ExecPriority,
  type ExecResult,
} from './exec'
import { readGlabConfigFileHosts } from './glab'
import {
  parseConfigEntries,
  parseExactCommitRefOid,
  parseGithubRemote,
  parseGitlabRemote,
  parseLeftRightCount,
  parseLog,
  parseNumstat,
  parseOidLines,
  parsePorcelainEntries,
  parsePorcelainStatus,
  parseShortstat,
  pickRemote,
  resolvePushTarget,
  type KnownGitlabHost,
  type PorcelainEntries,
  type PorcelainStatus,
} from './parse'
import {
  countUntrackedFileLines,
  UNTRACKED_LINE_COUNT_LIMIT,
  type UntrackedLineCacheEntry,
} from './untracked-lines'

export interface RepoInfo {
  root: string
  gitDir: string
  /** Where refs and config live; differs from `gitDir` in a linked worktree. */
  commonDir: string
}

/** 同一仓库在 refs 未变时可复用的基线分支与提交列表缓存。 */
export interface CachedRefsState {
  baseKey: string
  /** The refs epoch this was read in. A caller that starts a new one for what it read moves it on. */
  refsEpoch: number | undefined
  /** 无活跃 watcher 时采集的关键 ref 文件签名；watcher 存活时可直接按 baseKey 命中。 */
  filesSig: string | null
  baseRef: string | null
  base: GitStatus['base']
  commits: CommitSummary[]
  headPushed?: boolean
  headMerge?: boolean
}

/** A list of untracked files that was too long to read, and what its length depended on. */
interface UntrackedOverflow {
  at: number
  folders: readonly string[]
  /** How many files status named one by one, outside those folders. */
  files: number
  ignoreSignature: string
}

/** What survives between refreshes of one project. */
export interface RepoCache {
  repo: RepoInfo | null
  /** Git found no repository here. That holds until a `.git` appears in the folder or above it. */
  outside: boolean
  config: { signature: string; entries: [string, string][] } | null
  refs: CachedRefsState | null
  untrackedLines: Map<string, UntrackedLineCacheEntry>
  /** Cleared to have the untracked files listed again at the next refresh. */
  untrackedOverflow: UntrackedOverflow | null
}

export function createRepoCache(): RepoCache {
  return {
    repo: null,
    outside: false,
    config: null,
    refs: null,
    untrackedLines: new Map(),
    untrackedOverflow: null,
  }
}

export interface StatusContext {
  projectPath: string
  exec: Exec
  cache: RepoCache
  now(): number
  /** 当前仓库的引用纪元，变化时失效 baseRef/base/commits 缓存。 */
  refsEpoch?: number
  /** git 目录 watcher 是否存活；未存活时附加关键 ref 文件签名防止外部命令导致读脏。 */
  watcherAlive?: boolean
  /** Known self-hosted GitLab hosts from env (`GITLAB_HOST`) and global `glab` config. */
  knownGitlabHosts?: readonly KnownGitlabHost[]
  /** Replaces `fs.promises.lstat` for fingerprint calls, used in tests. */
  lstat?: (path: string) => Promise<{ size: number; mtimeMs: number }>
}

const COMMIT_LIMIT = GIT_STATUS_COMMIT_LIMIT
// Bounds the list of unpushed commits; the newest ones are all that can be on screen.
const UNPUSHED_LIMIT = 1000
const NOT_A_REPOSITORY = /not a git repository|must be run in a work tree/i
// The Changes list stops at 500 files; past this many, paths count but their files are not read.
export const FINGERPRINT_FILES = 1000
// Caps simultaneous lstat calls so a dirty repo cannot saturate Node's libuv threadpool.
export const FINGERPRINT_STAT_CONCURRENCY = 32
const UNTRACKED_LIST_MAX_BUFFER = 1024 * 1024
/** How long a list of untracked files that did not fit the buffer is not asked for again. */
const UNTRACKED_OVERFLOW_MS = 10 * 60_000
const IGNORE_SIGNATURE_FOLDERS = 100

export function emptyStatus(projectPath: string, now: number): GitStatus {
  return {
    projectPath,
    repo: null,
    head: { branch: null, oid: null, detached: false },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      untrackedExact: true,
      conflicted: 0,
      changed: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: null,
    push: null,
    lastFetchedAt: null,
    updatedAt: now,
    stale: false,
  }
}

export const GIT_CONFIG_PATTERN =
  '^(remote\\..+\\.(url|pushurl|gh-resolved)|url\\..+\\.(insteadof|pushinsteadof)|branch\\..+\\.(remote|merge|pushremote)|remote\\.pushdefault|push\\.default)$'

/** Remote branch inferred from `refs/remotes/<remote>/<branch>` when no upstream is configured. */
export interface InferredUpstream {
  remote: string
  branch: string
  oid: string
}

export interface RemoteBranchUpstream {
  ref: string
  oid: string
  upstream: NonNullable<GitStatus['upstream']>
}

export interface StatusRead {
  status: GitStatus
  /** Set when `status.upstream` was inferred from `refs/remotes/<remote>/<branch>` without local tracking config. */
  inferredUpstream: InferredUpstream | null
  /**
   * Changes whenever a changed or untracked file does, though the counts in `status` may not:
   * a rewritten line, or one file swapped for another.
   */
  fingerprint: string
  /** Wall-clock execution time of `git status` in milliseconds. */
  statusDurationMs: number
  /** Unique changed/untracked entry count matching `RepositorySummary.changed`. */
  changedCount: number
  /** What the change list needs, or null when this read does not hold all of it. */
  changed: ChangedRead | null
}

/** The output the change list is made from, kept so that listing the changes runs no git again. */
export interface ChangedRead {
  /** As `git status --porcelain=v2 -z --untracked-files=all` prints it. */
  porcelain: string
  /** As `git diff -z -M --numstat HEAD` prints it. */
  numstat: string
}

/** Above this many changed files only their sum is read, since the list would be too long to keep. */
const NUMSTAT_FILES = 2_000
/** The most characters one repository's list may keep. */
const CHANGED_READ_MAX = 128 * 1024

/**
 * Checks whether `refs/remotes/<remote>/<branch>` exists as a commit ref and computes its
 * ahead/behind counts against `HEAD`. Returns null when the remote-tracking ref is absent.
 */
export async function readRemoteBranchUpstream(
  exec: Exec,
  cwd: string,
  remote: string,
  branch: string,
  headOid: string,
  priority?: ExecPriority,
): Promise<RemoteBranchUpstream | null> {
  if (!remote || remote.startsWith('-') || !branch || branch === 'HEAD' || branch.startsWith('-')) {
    return null
  }
  const ref = `refs/remotes/${remote}/${branch}`
  const execOpts = {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    ...(priority !== undefined ? { priority } : {}),
  }
  let listed: ExecResult
  try {
    listed = await exec(
      'git',
      ['for-each-ref', '--format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)', ref],
      execOpts,
    )
  } catch {
    return null
  }
  if (listed.failure !== null || listed.code !== 0) return null
  const oid = parseExactCommitRefOid(listed.stdout, ref)
  if (oid === null) return null
  const name = `${remote}/${branch}`
  if (oid === headOid) {
    return { ref, oid, upstream: { name, ahead: 0, behind: 0 } }
  }
  let counted: ExecResult
  try {
    counted = await exec(
      'git',
      ['rev-list', '--left-right', '--count', `${oid}...HEAD`, '--'],
      execOpts,
    )
  } catch {
    return null
  }
  if (counted.failure !== null || counted.code !== 0) return null
  try {
    const { left, right } = parseLeftRightCount(counted.stdout)
    return { ref, oid, upstream: { name, ahead: right, behind: left } }
  } catch {
    return null
  }
}

/** Runs one refresh. Throws a CommandError when git fails; a non-repository is a result. */
export async function readStatus(ctx: StatusContext): Promise<StatusRead> {
  const info = await resolveRepo(ctx)
  if (!info) {
    return {
      status: emptyStatus(ctx.projectPath, ctx.now()),
      inferredUpstream: null,
      fingerprint: '',
      statusDurationMs: 0,
      changedCount: 0,
      changed: null,
    }
  }

  const statusStartedAt = ctx.now()
  const [statusResult, operation, lastFetchedAt, config, repoGlabHosts] = await Promise.all([
    git(ctx, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']),
    readOperation(ctx, info),
    readLastFetchedAt(info),
    readConfig(ctx, info),
    readGlabConfigFileHosts(join(info.commonDir, 'glab-cli', 'config.yml')),
  ])
  const statusDurationMs = statusResult.durationMs ?? Math.max(0, ctx.now() - statusStartedAt)
  const porcelain = expectOk('git status', statusResult).stdout
  const parsed = parsePorcelainStatus(porcelain)
  const entries = parsePorcelainEntries(porcelain)
  const unborn = parsed.oid === null
  // Keep the branch name git reports even on an unborn repository (oid === null).
  const branch = parsed.branch

  const knownHosts =
    repoGlabHosts.length > 0
      ? [...repoGlabHosts, ...(ctx.knownGitlabHosts ?? [])]
      : ctx.knownGitlabHosts
  const gitlabOptions = knownHosts && knownHosts.length > 0 ? { knownHosts } : undefined
  const remoteInfo = pickRemote(config, branch)
  const remote = remoteInfo && {
    name: remoteInfo.name,
    url: remoteInfo.url,
    github: parseGithubRemote(remoteInfo.url),
    gitlab: parseGitlabRemote(remoteInfo.url, gitlabOptions),
  }

  let push = unborn || branch === null ? null : resolvePushTarget(config, branch, gitlabOptions)
  let upstream =
    parsed.upstream !== null && parsed.ahead !== null
      ? { name: parsed.upstream, ahead: parsed.ahead, behind: parsed.behind }
      : null
  let inferredUpstream: InferredUpstream | null = null
  let upstreamRef: string | null = upstream?.name ?? null
  let upstreamOid: string | null = null

  if (
    parsed.oid !== null &&
    parsed.upstream === null &&
    branch !== null &&
    push?.kind === 'remote' &&
    push.setUpstream
  ) {
    const inferred = await readRemoteBranchUpstream(
      ctx.exec,
      ctx.projectPath,
      push.remote,
      push.branch,
      parsed.oid,
    )
    if (inferred !== null) {
      upstream = inferred.upstream
      inferredUpstream = { remote: push.remote, branch: push.branch, oid: inferred.oid }
      upstreamRef = inferred.oid
      upstreamOid = inferred.oid
      push = resolvePushTarget(config, branch, gitlabOptions, true)
    }
  }

  const hasTrackedChanges = parsed.staged + parsed.unstaged + parsed.conflicted > 0
  let diffStat: DiffStat
  let fingerprintRead: FingerprintRead
  let baseRef: string | null
  let base: GitStatus['base']
  let commits: CommitSummary[]
  let headMeta: { pushed?: boolean; merge?: boolean }

  if (unborn) {
    ctx.cache.refs = null
    baseRef = null
    base = null
    commits = []
    headMeta = {}
    ;[diffStat, fingerprintRead] = await Promise.all([
      parsed.staged > 0 ? readStagedShortstat(ctx) : { ...NO_DIFF, numstat: null },
      readFingerprint(ctx, info, entries),
    ])
  } else {
    const baseKey = refsCacheBaseKey(
      info,
      parsed.oid,
      branch,
      upstream,
      upstreamOid,
      remote?.name ?? null,
      lastFetchedAt,
    )
    const prior = ctx.cache.refs
    const priorBaseRef = prior?.baseRef ?? null
    let cachedRefs: CachedRefsState | null = null
    let filesSig: string | null = null
    const known = prior?.baseKey === baseKey && prior.refsEpoch === ctx.refsEpoch
    if (ctx.watcherAlive) {
      if (known) cachedRefs = prior
    } else {
      filesSig = await readBaseRefsSignature(info, remote?.name ?? null, priorBaseRef)
      if (known && prior.filesSig === filesSig) cachedRefs = prior
    }

    if (cachedRefs) {
      // 引用纪元与 HEAD/分支/上游计数均未变化，跳过 resolveBaseRef/readBase/readCommits 子进程。
      ;[diffStat, fingerprintRead] = await Promise.all([
        hasTrackedChanges ? readDiffStat(ctx, entries.paths.length) : NO_DIFF,
        readFingerprint(ctx, info, entries),
      ])
      baseRef = cachedRefs.baseRef
      base = cachedRefs.base
      commits = cachedRefs.commits
      headMeta = {
        ...(cachedRefs.headPushed !== undefined ? { pushed: cachedRefs.headPushed } : {}),
        ...(cachedRefs.headMerge !== undefined ? { merge: cachedRefs.headMerge } : {}),
      }
    } else {
      ;[diffStat, baseRef, fingerprintRead] = await Promise.all([
        hasTrackedChanges ? readDiffStat(ctx, entries.paths.length) : NO_DIFF,
        resolveBaseRef(ctx, remote?.name ?? null),
        readFingerprint(ctx, info, entries),
      ])
      const onBase =
        baseRef !== null && branch !== null && branch === branchOfRef(baseRef, remote?.name)
      const comparedBase = onBase ? null : baseRef
      ;[base, commits, headMeta] = await Promise.all([
        comparedBase === null ? null : readBase(ctx, comparedBase),
        readCommits(ctx, comparedBase, upstream, upstreamRef),
        readHeadMeta(ctx, parsed.oid!),
      ])
      const finalFilesSig = ctx.watcherAlive
        ? null
        : baseRef === priorBaseRef
          ? filesSig
          : await readBaseRefsSignature(info, remote?.name ?? null, baseRef)
      ctx.cache.refs = {
        baseKey,
        refsEpoch: ctx.refsEpoch,
        filesSig: finalFilesSig,
        baseRef,
        base,
        commits,
        ...(headMeta.pushed !== undefined ? { headPushed: headMeta.pushed } : {}),
        ...(headMeta.merge !== undefined ? { headMerge: headMeta.merge } : {}),
      }
    }
  }

  if (
    fingerprintRead.untrackedExact &&
    fingerprintRead.untracked.length > 0 &&
    fingerprintRead.untracked.length <= UNTRACKED_LINE_COUNT_LIMIT
  ) {
    const untrackedCounts = await countUntrackedFileLines(info.root, fingerprintRead.untracked, {
      cache: ctx.cache.untrackedLines,
    })
    let added = 0
    for (const count of untrackedCounts.values()) {
      if (count !== null) added += count
    }
    if (added > 0) diffStat = { ...diffStat, insertions: diffStat.insertions + added }
  } else {
    ctx.cache.untrackedLines.clear()
  }

  const { changedCount } = fingerprintRead

  return {
    status: {
      projectPath: ctx.projectPath,
      repo: { root: info.root, gitDir: info.gitDir },
      head: {
        branch,
        oid: parsed.oid,
        detached: parsed.detached,
        ...(headMeta.pushed !== undefined ? { pushed: headMeta.pushed } : {}),
        ...(headMeta.merge !== undefined ? { merge: headMeta.merge } : {}),
      },
      upstream,
      base,
      changes: changeCounts(
        parsed,
        diffStat,
        fingerprintRead.untrackedCount,
        fingerprintRead.untrackedExact,
        changedCount,
      ),
      operation,
      commits,
      remote,
      defaultBranch: baseRef === null ? null : branchOfRef(baseRef, remote?.name),
      push,
      lastFetchedAt,
      updatedAt: ctx.now(),
      stale: false,
    },
    inferredUpstream,
    fingerprint: fingerprintRead.fingerprint,
    statusDurationMs,
    changedCount,
    changed: changedRead(porcelain, entries, fingerprintRead.listed, diffStat.numstat),
  }
}

/** What the change list needs, as far as this read holds it and it is not too long to keep. */
function changedRead(
  porcelain: string,
  entries: PorcelainEntries,
  listed: readonly string[] | null,
  numstat: string | null,
): ChangedRead | null {
  if (numstat === null || listed === null) return null
  const all =
    entries.folders.length === 0
      ? porcelain
      : [...entries.records, ...listed.map((path) => `? ${path}`), ''].join('\0')
  return all.length + numstat.length > CHANGED_READ_MAX ? null : { porcelain: all, numstat }
}

interface FingerprintRead {
  fingerprint: string
  changedCount: number
  /** Every untracked file by its name, or null when some are only known by their folder. */
  listed: readonly string[] | null
  untracked: string[]
  untrackedCount: number
  untrackedExact: boolean
}

function changeCounts(
  parsed: PorcelainStatus,
  stat: { insertions: number; deletions: number },
  untrackedCount: number,
  untrackedExact: boolean,
  changedCount: number,
): GitStatus['changes'] {
  return {
    staged: parsed.staged,
    unstaged: parsed.unstaged,
    untracked: untrackedCount,
    untrackedExact,
    conflicted: parsed.conflicted,
    changed: changedCount,
    insertions: stat.insertions,
    deletions: stat.deletions,
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++
        results[index] = await fn(items[index]!)
      }
    }),
  )
  return results
}

// Never throws: a file or listing that cannot be read only makes the comparison coarser.
async function readFingerprint(
  ctx: StatusContext,
  info: RepoInfo,
  entries: PorcelainEntries,
): Promise<FingerprintRead> {
  let untracked = entries.untrackedPaths
  let listed: readonly string[] | null = untracked
  let untrackedExact = true
  if (entries.folders.length > 0) {
    // Status lists an untracked folder as one entry, so its files come from their own listing.
    const expanded = await listUntrackedFiles(ctx, info, entries)
    if (expanded !== null && expanded.length > 0) {
      untracked = expanded
      listed = expanded
      untrackedExact = !expanded.some((entry) => entry.endsWith('/'))
    } else {
      untracked = [...untracked, ...entries.folders]
      listed = null
      untrackedExact = false
    }
  }
  const paths = [...entries.paths, ...untracked]
  const statFile = ctx.lstat ?? lstat
  const statPaths = paths.slice(0, FINGERPRINT_FILES)
  const looked = await mapWithConcurrency(statPaths, FINGERPRINT_STAT_CONCURRENCY, async (path) => {
    try {
      const file = await statFile(join(info.root, path))
      return `${file.size}:${file.mtimeMs}`
    } catch {
      return 'missing'
    }
  })
  const hash = createHash('sha1')
  for (const record of entries.records) hash.update(record).update('\0')
  for (let i = 0; i < paths.length; i++) {
    hash
      .update(paths[i]!)
      .update('\0')
      .update(i < looked.length ? looked[i]! : '')
      .update('\0')
  }
  return {
    fingerprint: hash.digest('hex'),
    changedCount: new Set(paths).size,
    listed,
    untracked: untrackedExact ? untracked : [],
    untrackedCount: untracked.length,
    untrackedExact,
  }
}

/** Every untracked file, or null when they cannot be listed or are known to be too many. */
async function listUntrackedFiles(
  ctx: StatusContext,
  info: RepoInfo,
  { folders, untrackedPaths }: PorcelainEntries,
): Promise<string[] | null> {
  const files = untrackedPaths.length
  if (await stillOverflows(ctx, info, folders, files)) return null
  const at = ctx.now()
  // Read before the listing, so an ignore file that changes meanwhile counts as changed.
  const ignoreSignature = await readIgnoreSignature(info, folders)
  const listed = await ctx.exec('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: info.root,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: UNTRACKED_LIST_MAX_BUFFER,
  })
  ctx.cache.untrackedOverflow =
    listed.failure === 'max-buffer' ? { at, folders, files, ignoreSignature } : null
  return listed.failure === null && listed.code === 0
    ? listed.stdout.split('\0').filter(Boolean)
    : null
}

/** Whether the last listing was too long and nothing is known to have made it shorter since. */
async function stillOverflows(
  ctx: StatusContext,
  info: RepoInfo,
  folders: readonly string[],
  files: number,
): Promise<boolean> {
  const known = ctx.cache.untrackedOverflow
  if (known === null || files < known.files) return false
  const age = ctx.now() - known.at
  if (age < 0 || age >= UNTRACKED_OVERFLOW_MS) return false
  const present = new Set(folders)
  if (!known.folders.every((folder) => present.has(folder))) return false
  return (await readIgnoreSignature(info, known.folders)) === known.ignoreSignature
}

/** Changes with the ignore files of the repository, of `folders` and of the folders above them. */
async function readIgnoreSignature(info: RepoInfo, folders: readonly string[]): Promise<string> {
  const paths = new Set([join(info.commonDir, 'info', 'exclude'), join(info.root, '.gitignore')])
  for (const folder of folders.slice(0, IGNORE_SIGNATURE_FOLDERS)) {
    const names = folder.split('/').filter(Boolean)
    for (let depth = 1; depth <= names.length; depth++) {
      paths.add(join(info.root, ...names.slice(0, depth), '.gitignore'))
    }
  }
  const signatures = await mapWithConcurrency(
    [...paths],
    FINGERPRINT_STAT_CONCURRENCY,
    fileSignature,
  )
  return signatures.join('|')
}

function git(ctx: StatusContext, args: string[]): Promise<ExecResult> {
  return ctx.exec('git', args, { cwd: ctx.projectPath, timeoutMs: GIT_TIMEOUT_MS })
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Whether `folder` or one above it holds a `.git`, as every folder of a repository does. */
async function hasGitAbove(folder: string): Promise<boolean> {
  for (let at = resolve(folder); ; at = dirname(at)) {
    if (await exists(join(at, '.git'))) return true
    if (dirname(at) === at) return false
  }
}

async function resolveRepo(ctx: StatusContext): Promise<RepoInfo | null> {
  const cached = ctx.cache.repo
  if (cached && (await exists(join(cached.gitDir, 'HEAD')))) return cached
  ctx.cache.repo = null
  // Every command of an agent asks again, and starting Git costs far more than a look.
  if (ctx.cache.outside && !(await hasGitAbove(ctx.projectPath))) return null
  ctx.cache.outside = false

  const result = await git(ctx, [
    'rev-parse',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
  ])
  if (result.failure === 'cwd-missing') return null
  if (result.failure === null && result.code !== 0 && NOT_A_REPOSITORY.test(result.stderr)) {
    ctx.cache.outside = true
    return null
  }
  expectOk('git rev-parse', result)

  const [root, gitDir, commonDir] = result.stdout.split(/\r?\n/)
  if (!root || !gitDir || !commonDir) {
    throw new CommandError('git rev-parse', { ...result, message: 'unexpected output' })
  }
  ctx.cache.repo = {
    root: resolve(root),
    gitDir: resolve(gitDir),
    // Relative to the folder the command ran in.
    commonDir: resolve(ctx.projectPath, commonDir),
  }
  return ctx.cache.repo
}

function refsCacheBaseKey(
  info: RepoInfo,
  headOid: string | null,
  branch: string | null,
  upstream: GitStatus['upstream'],
  upstreamOid: string | null,
  remoteName: string | null,
  lastFetchedAt: number | null,
): string {
  const upstreamKey = upstream
    ? `${upstream.name}:${upstream.ahead}:${upstream.behind}:${upstreamOid ?? ''}`
    : ''
  return [
    info.gitDir,
    info.commonDir,
    headOid ?? '',
    branch ?? '',
    upstreamKey,
    remoteName ?? '',
    lastFetchedAt ?? '',
  ].join('\0')
}

/** 在无活跃 watcher 时轻量检查关键基线 ref 文件与 packed-refs 的签名，避免外部修改 ref 导致读脏。 */
async function readBaseRefsSignature(
  info: RepoInfo,
  remoteName: string | null,
  baseRef: string | null,
): Promise<string> {
  const paths = new Set<string>([
    join(info.commonDir, 'packed-refs'),
    join(info.commonDir, 'refs', 'heads', 'main'),
    join(info.commonDir, 'refs', 'heads', 'master'),
    join(info.commonDir, 'refs', 'remotes'),
  ])
  if (remoteName !== null) {
    paths.add(join(info.commonDir, 'refs', 'remotes', remoteName))
    paths.add(join(info.commonDir, 'refs', 'remotes', remoteName, 'HEAD'))
    paths.add(join(info.commonDir, 'refs', 'remotes', remoteName, 'main'))
    paths.add(join(info.commonDir, 'refs', 'remotes', remoteName, 'master'))
  }
  if (baseRef !== null) {
    if (remoteName !== null && baseRef.startsWith(`${remoteName}/`)) {
      paths.add(join(info.commonDir, 'refs', 'remotes', ...baseRef.split('/')))
    } else {
      paths.add(join(info.commonDir, 'refs', 'heads', ...baseRef.split('/')))
    }
  }
  return (await Promise.all([...paths].map(fileSignature))).join('|')
}

// Where the user's own settings live, such as push.default; system-wide ones are not watched.
export function globalConfigFiles(): string[] {
  const explicit = process.env.GIT_CONFIG_GLOBAL
  if (explicit) return [explicit]
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return [join(homedir(), '.gitconfig'), join(xdg, 'git', 'config')]
}

/** 读取并按文件签名缓存仓库关键 git config 条目，供 status 与 branches 共用。 */
export async function readCachedConfig(
  ctx: Pick<StatusContext, 'projectPath' | 'exec' | 'cache'>,
  info: RepoInfo,
): Promise<{ signature: string; entries: [string, string][] }> {
  const signature = (
    await Promise.all([join(info.commonDir, 'config'), ...globalConfigFiles()].map(fileSignature))
  ).join('|')
  if (ctx.cache.config?.signature === signature) return ctx.cache.config
  const result = await ctx.exec('git', ['config', '-z', '--get-regexp', GIT_CONFIG_PATTERN], {
    cwd: ctx.projectPath,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  // Exit code 1 means no entry matched.
  if (result.failure === null && result.code === 1) {
    ctx.cache.config = { signature, entries: [] }
    return ctx.cache.config
  }
  const entries = parseConfigEntries(expectOk('git config', result).stdout)
  ctx.cache.config = { signature, entries }
  return ctx.cache.config
}

// The entries only change with the repository's config file or the user's.
async function readConfig(ctx: StatusContext, info: RepoInfo): Promise<[string, string][]> {
  return (await readCachedConfig(ctx, info)).entries
}

export async function fileSignature(path: string): Promise<string> {
  try {
    const info = await stat(path)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

interface DiffStat {
  insertions: number
  deletions: number
  /** The counts of each file as git printed them, or null when only their sum was read. */
  numstat: string | null
}

const NO_DIFF: DiffStat = { insertions: 0, deletions: 0, numstat: '' }

// The counts of each file cost git no more than their sum, and the change list wants them next.
async function readDiffStat(ctx: StatusContext, files: number): Promise<DiffStat> {
  if (files > NUMSTAT_FILES) {
    const sum = await git(ctx, ['diff', '--shortstat', '--no-ext-diff', 'HEAD', '--'])
    return { ...parseShortstat(expectOk('git diff', sum).stdout), numstat: null }
  }
  const args = ['diff', '--no-ext-diff', '-z', '-M', '--numstat', 'HEAD', '--']
  const numstat = expectOk('git diff', await git(ctx, args)).stdout
  let insertions = 0
  let deletions = 0
  for (const file of parseNumstat(numstat)) {
    insertions += file.insertions ?? 0
    deletions += file.deletions ?? 0
  }
  return { insertions, deletions, numstat }
}

async function readStagedShortstat(ctx: StatusContext): Promise<DiffStat> {
  const result = await git(ctx, ['diff', '--shortstat', '--no-ext-diff', '--cached', '--'])
  return { ...parseShortstat(expectOk('git diff', result).stdout), numstat: null }
}

/**
 * The branch commits are compared with: the remote's default branch, else `main`, else
 * `master`, preferring the remote-tracking copy. One `for-each-ref` answers all of it.
 */
async function resolveBaseRef(ctx: StatusContext, remote: string | null): Promise<string | null> {
  const patterns = ['refs/heads/main', 'refs/heads/master']
  if (remote !== null) {
    patterns.push(
      `refs/remotes/${remote}/HEAD`,
      `refs/remotes/${remote}/main`,
      `refs/remotes/${remote}/master`,
    )
  }
  const result = expectOk(
    'git for-each-ref',
    await git(ctx, ['for-each-ref', '--format=%(refname)%00%(symref)', ...patterns]),
  )
  const refs = new Set<string>()
  let defaultRef: string | null = null
  for (const line of result.stdout.split('\n')) {
    const [refname, symref] = line.split('\0')
    if (!refname) continue
    refs.add(refname)
    if (remote !== null && refname === `refs/remotes/${remote}/HEAD` && symref) defaultRef = symref
  }

  if (defaultRef !== null && (refs.has(defaultRef) || (await refExists(ctx, defaultRef)))) {
    return shortName(defaultRef)
  }
  const candidates =
    remote === null
      ? ['refs/heads/main', 'refs/heads/master']
      : [
          `refs/remotes/${remote}/main`,
          'refs/heads/main',
          `refs/remotes/${remote}/master`,
          'refs/heads/master',
        ]
  const found = candidates.find((ref) => refs.has(ref))
  return found ? shortName(found) : null
}

async function refExists(ctx: StatusContext, ref: string): Promise<boolean> {
  const result = await git(ctx, ['rev-parse', '--verify', '--quiet', ref])
  if (result.failure === null && result.code === 1) return false
  expectOk('git rev-parse', result)
  return true
}

function shortName(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes)\//, '')
}

/** The branch name a base ref stands for, such as `main` for `origin/main`. */
function branchOfRef(ref: string, remote: string | undefined): string {
  return remote !== undefined && ref.startsWith(`${remote}/`) ? ref.slice(remote.length + 1) : ref
}

async function readBase(ctx: StatusContext, baseRef: string): Promise<GitStatus['base']> {
  const result = await git(ctx, ['rev-list', '--left-right', '--count', `${baseRef}...HEAD`, '--'])
  const { left, right } = parseLeftRightCount(expectOk('git rev-list', result).stdout)
  return { name: baseRef, ahead: right, behind: left }
}

/** Reports whether HEAD is a merge commit and whether any remote ref already reaches it. */
async function readHeadMeta(
  ctx: StatusContext,
  oid: string,
): Promise<{ pushed?: boolean; merge?: boolean }> {
  const [parentsResult, unpushedResult] = await Promise.all([
    git(ctx, ['show', '-s', '--no-show-signature', '--format=%P', oid, '--']),
    git(ctx, ['rev-list', '-n', '1', oid, '--not', '--remotes']),
  ])
  const meta: { pushed?: boolean; merge?: boolean } = {}
  if (parentsResult.failure === null && parentsResult.code === 0) {
    const raw = parentsResult.stdout.trim()
    meta.merge = raw !== '' && raw.split(/\s+/).length >= 2
  }
  if (unpushedResult.failure === null && unpushedResult.code === 0) {
    meta.pushed = unpushedResult.stdout.trim() === ''
  }
  return meta
}

// Without a base, or on the base itself, the commits worth listing are the unpushed ones.
async function readCommits(
  ctx: StatusContext,
  baseRef: string | null,
  upstream: GitStatus['upstream'],
  upstreamRef: string | null = upstream?.name ?? null,
): Promise<CommitSummary[]> {
  const range = baseRef ? `${baseRef}..HEAD` : upstreamRef ? `${upstreamRef}..HEAD` : 'HEAD'
  const listUnpushed =
    baseRef !== null && upstream !== null && upstream.ahead > 0 && upstreamRef !== null
  const [log, unpushed] = await Promise.all([
    git(ctx, [
      'log',
      '-n',
      String(COMMIT_LIMIT),
      '--no-show-signature',
      '--encoding=UTF-8',
      '--format=%H%x00%s%x00%at',
      range,
      '--',
    ]),
    listUnpushed
      ? git(ctx, ['rev-list', `--max-count=${UNPUSHED_LIMIT}`, `${upstreamRef}..HEAD`, '--'])
      : null,
  ])
  const notPushed = new Set(
    unpushed ? parseOidLines(expectOk('git rev-list', unpushed).stdout) : [],
  )
  const rangeIsUnpushed = baseRef === null
  return parseLog(expectOk('git log', log).stdout).map((line) => ({
    oid: line.oid,
    subject: line.subject,
    authoredAt: line.time * 1000,
    pushed: upstream !== null && !rangeIsUnpushed && !notPushed.has(line.oid),
  }))
}

const SEQUENCER_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const SEQUENCER_TODO_LINE_RE = /^(pick|revert)\s+[0-9a-f]{4,64}\b/i

function parseSequencerTodo(content: string): {
  kind: 'cherry-pick' | 'revert' | null
  count: number
} {
  let kind: 'cherry-pick' | 'revert' | null = null
  let count = 0
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = SEQUENCER_TODO_LINE_RE.exec(line)
    if (!match) continue
    if (kind === null) {
      kind = match[1]!.toLowerCase() === 'revert' ? 'revert' : 'cherry-pick'
    }
    count += 1
  }
  return { kind, count }
}

async function readSequencerDone(ctx: StatusContext, seqHead: string): Promise<number> {
  if (!SEQUENCER_OID_RE.test(seqHead)) return 0
  try {
    const result = await git(ctx, ['rev-list', '--count', `${seqHead}..HEAD`, '--'])
    if (result.failure !== null || result.code !== 0) return 0
    const parsed = Number.parseInt(result.stdout.trim(), 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  } catch {
    return 0
  }
}

async function readSequencerStep(
  ctx: StatusContext,
  gitDir: string,
  expectedKind: 'cherry-pick' | 'revert',
): Promise<[number, number] | undefined> {
  const [todoRaw, headRaw] = await Promise.all([
    readFile(join(gitDir, 'sequencer', 'todo'), 'utf8').catch(() => ''),
    readFile(join(gitDir, 'sequencer', 'head'), 'utf8').catch(() => ''),
  ])
  const { kind, count } = parseSequencerTodo(todoRaw)
  if (count <= 0 || (kind !== null && kind !== expectedKind)) return undefined
  const done = await readSequencerDone(ctx, headRaw.trim())
  const total = done + count
  return total > 1 ? [done + 1, total] : undefined
}

async function readPendingSequencer(
  ctx: StatusContext,
  gitDir: string,
): Promise<GitStatus['operation']> {
  const [todoRaw, headRaw, safetyRaw, currentHead] = await Promise.all([
    readFile(join(gitDir, 'sequencer', 'todo'), 'utf8').catch(() => ''),
    readFile(join(gitDir, 'sequencer', 'head'), 'utf8').catch(() => ''),
    readFile(join(gitDir, 'sequencer', 'abort-safety'), 'utf8').catch(() => ''),
    git(ctx, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => null),
  ])
  const { kind, count } = parseSequencerTodo(todoRaw)
  if (kind === null || count <= 0) return null
  const safety = safetyRaw.trim().toLowerCase()
  const headOid =
    currentHead && currentHead.failure === null && currentHead.code === 0
      ? currentHead.stdout.trim().toLowerCase()
      : ''
  // After a manual `git commit` of a resolved conflict, git keeps that commit at the top of
  // `sequencer/todo` until `--continue` advances past it, while HEAD moves past `abort-safety`.
  const remaining =
    SEQUENCER_OID_RE.test(safety) && SEQUENCER_OID_RE.test(headOid) && headOid !== safety
      ? count - 1
      : count
  if (remaining <= 0) return null
  const done = await readSequencerDone(ctx, headRaw.trim())
  const total = done + remaining
  const step: [number, number] | undefined = total > 1 ? [done + 1, total] : undefined
  return { kind, ...(step ? { step } : {}) }
}

async function readOperation(ctx: StatusContext, info: RepoInfo): Promise<GitStatus['operation']> {
  const { gitDir } = info
  const has = (name: string): Promise<boolean> => exists(join(gitDir, name))
  const [rebaseMerge, rebaseApply, applying, merge, cherryPick, revert, sequencerTodo] =
    await Promise.all([
      has('rebase-merge'),
      has('rebase-apply'),
      has(join('rebase-apply', 'applying')),
      has('MERGE_HEAD'),
      has('CHERRY_PICK_HEAD'),
      has('REVERT_HEAD'),
      has(join('sequencer', 'todo')),
    ])
  if (rebaseMerge) return readRebase(gitDir, 'rebase-merge', 'msgnum', 'end')
  // rebase-apply is also where `git am` keeps its state, which is not an operation we show.
  if (rebaseApply && !applying) return readRebase(gitDir, 'rebase-apply', 'next', 'last')
  if (merge) return { kind: 'merge' }
  if (cherryPick) {
    const step = sequencerTodo ? await readSequencerStep(ctx, gitDir, 'cherry-pick') : undefined
    return { kind: 'cherry-pick', ...(step ? { step } : {}) }
  }
  if (revert) {
    const step = sequencerTodo ? await readSequencerStep(ctx, gitDir, 'revert') : undefined
    return { kind: 'revert', ...(step ? { step } : {}) }
  }
  if (sequencerTodo) return readPendingSequencer(ctx, gitDir)
  return null
}

async function readRebase(
  gitDir: string,
  dir: string,
  currentFile: string,
  totalFile: string,
): Promise<GitStatus['operation']> {
  const [step, headName] = await Promise.all([
    readStep(gitDir, dir, currentFile, totalFile),
    readFile(join(gitDir, dir, 'head-name'), 'utf8').catch(() => ''),
  ])
  // A rebase of a detached head writes "detached HEAD" there.
  const branch = /^refs\/heads\/(.+)$/.exec(headName.trim())?.[1]
  return { kind: 'rebase', ...(step && { step }), ...(branch && { branch }) }
}

async function readStep(
  gitDir: string,
  dir: string,
  currentFile: string,
  totalFile: string,
): Promise<[number, number] | undefined> {
  const [current, total] = await Promise.all([
    readNumber(join(gitDir, dir, currentFile)),
    readNumber(join(gitDir, dir, totalFile)),
  ])
  return current !== null && total !== null && total > 0 ? [current, total] : undefined
}

async function readNumber(path: string): Promise<number | null> {
  try {
    const value = Number.parseInt((await readFile(path, 'utf8')).trim(), 10)
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

async function readLastFetchedAt(info: RepoInfo): Promise<number | null> {
  const paths = new Set([join(info.gitDir, 'FETCH_HEAD'), join(info.commonDir, 'FETCH_HEAD')])
  let latest: number | null = null
  await Promise.all(
    [...paths].map(async (path) => {
      try {
        const time = Math.floor((await stat(path)).mtimeMs)
        if (latest === null || time > latest) latest = time
      } catch {
        // No fetch has run here.
      }
    }),
  )
  return latest
}
