// The git service: repository status, pull requests and git events for the agent host.

import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import type { AutoFixContext } from '@shared/autofix'
import {
  GITHUB_ISSUE_URL,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  GITHUB_STACK_URL,
  githubIssueUrl,
  githubReferenceOf,
  gitlabHostKey,
  isRepositoryName,
  pullRequestTargetOf,
  sameGithubRepository,
  type BranchGraphPage,
  type BranchList,
  type ChangedFile,
  type ChangeTarget,
  type CommitDetails,
  type FileDiff,
  type GitLabRepository,
  type GitOperation,
  type GitRemote,
  type GitStatus,
  type GitTools,
  type IssueLookup,
  type LogCommit,
  type MergeFailure,
  type PullRequest,
  type PullRequestStackLookup,
  type PullRequestState,
  type PullRequestTarget,
  type PushTarget,
  type ReferenceErrorKind,
  type ReferenceLookup,
  type RepositoryReferenceSearchResult,
  type StashEntry,
} from '@shared/git'
import type {
  BranchPullRequest,
  GitEventDraft,
  GitServiceApi,
  GitServiceDeps,
  ToolCallOutcome,
} from './api'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { readBranches, readRemoteBranches, readRemotes, remotesFromConfigEntries } from './branches'
import { createCoalescer, type Coalescer } from './coalesce'
import { readCommitContext } from './commit-context'
import { readPullRequestContext, resolvePullRequestBaseRef } from './pull-request-context'
import { NO_CHOICE } from '../text-encoding/decode'
import {
  readChanges,
  readCommitDetails,
  readDiffImages,
  readFileDiff,
  readIncoming,
} from './details'
import {
  normalizeBranchGraphOptions,
  readBranchGraph,
  readBranchGraphRefs,
  type BranchGraphRefsSnapshot,
} from './graph'
import {
  canChangeRepository,
  canMutateGitHubReference,
  canToolProduceGitEvent,
  computeGitEvents,
  listNewCommits,
} from './events'
import {
  CommandError,
  createExec,
  failureText,
  FETCH_TIMEOUT_MS,
  GIT_TIMEOUT_MS,
  type Exec,
} from './exec'
import {
  fetchFailedRunLog,
  fetchPullRequestReviewContext,
  listPullRequestHeads,
  probeToolsDetailed,
  searchRepositoryReferences,
  viewAvatarUrl,
  viewCurrentPullRequest,
  viewIssueByUrl,
  viewPullRequestByUrl,
  viewPullRequestStackByUrl,
  type GhOutcome,
} from './gh'
import { nextPollDelayMs, type PullRequestHead } from './github'
import { createKnownGitlabHostsReader, viewCurrentMergeRequest } from './glab'
import {
  ghRepository,
  matchBranchPullRequests,
  mergeRequestLookup,
  pullRequestListings,
  pullRequestLookups,
  type PullRequestListing,
} from './pull-request-target'
import { isProjectOf, type GlabFailureReason } from './gitlab'
import type { GithubRepo } from './parse'
import {
  MERGE_RECHECK_MS,
  mergePullRequest,
  readMergeSnapshot,
  type MergeRequest,
  type MergeTarget,
} from './merge'
import {
  assertRenameOldPathsSafe,
  commitFiles,
  createdPullRequest,
  createPullRequest,
  discardFiles,
  initRepository,
  logOf,
  publishRepository,
  pullRequestUrlIn,
  pull,
  push,
  resolveChangeTargets,
} from './operations'
import { createBranchInWorktree, executeSwitchBranch } from './switch'
import { readUnpushedTags } from './push-tags'
import { readStashes, stashApply, stashDrop, stashPop, stashPush } from './stash'
import { createCommitActions, resolveCommitOid } from './commit-actions'
import { createReferenceWatcher, REFERENCE_REFRESH_MS } from './references'
import { checkStarred, starRepository } from './star'
import { createRepositorySummaries, type RepositorySummaryGitPart } from './repositories'
import {
  createRepoCache,
  emptyStatus,
  readCachedConfig,
  readStatus,
  type InferredUpstream,
  type RepoCache,
} from './status'
import { WatchedFolderGoneError, whenBack } from '../watch-until-gone'
import { createGitDirWatchPool, type GitDirChange, type GitDirWatch, type WatchFn } from './watch'

export interface GitServiceOptions {
  /** Replaces the process runner. */
  exec?: Exec
  watch?: WatchFn
  debounceMs?: number
  editDebounceMs?: number
  now?: () => number
  /** How long to wait before asking again whether a pull request can merge. */
  mergeRecheckMs?: number
}

const PULL_REQUEST_MIN_INTERVAL_MS = 30_000
/** gh 轮询连续失败时的基础与上限指数退避时长（毫秒）。 */
const GH_POLL_FAILURE_BASE_MS = 60_000
const GH_POLL_FAILURE_MAX_MS = 10 * 60_000
/** knownPullRequest 同步只读查询触发后台补拉时的最大并发数，防止 500+ 会话列表瞬发 gh 风暴。 */
const MAX_KNOWN_PR_BACKGROUND_LOADS = 2
/** 纯文件编辑工具结束后的 git status 合并防抖窗口（毫秒）。 */
const EDIT_TOOL_REFRESH_DEBOUNCE_MS = 1_500
/** 项目无人 retain 后的空闲状态驱逐延迟（毫秒），释放已销毁 worktree 缓存与 Map 条目。 */
const IDLE_PROJECT_EVICT_MS = 5 * 60_000
const PULL_REQUEST_CACHE_MS = 5 * 60_000
const PULL_REQUEST_CACHE_SIZE = 200
const REFERENCE_SEARCH_CACHE_MS = 5 * 60_000
const REFERENCE_SEARCH_FAILURE_CACHE_MS = 10_000
const REFERENCE_SEARCH_CACHE_SIZE = 100
export const TOOLS_TRANSIENT_CACHE_MS = 5_000
const AVATAR_URL_CACHE_SIZE = 200
const UNREADABLE_RETRY_MS = 10 * 60_000
const BACKGROUND_FETCH_INTERVAL_MS = 5 * 60_000
const AUTOFIX_POLL_MIN_MS = 10_000
const AUTOFIX_POLL_MAX_MS = 20_000
const AUTOFIX_MAX_FAILED_LOG_RUNS = 5
/** Baseline freshness reuse window for fast repos when watcher is alive and epochs match. */
const STATUS_FRESH_MS = 800
const STATUS_FRESH_MEDIUM_MS = 5_000
const STATUS_FRESH_SLOW_MS = 15_000
const STATUS_FRESH_VERY_SLOW_MS = 30_000
const STATUS_FAST_THRESHOLD_MS = 200
const STATUS_SLOW_THRESHOLD_MS = 1_000
const STATUS_VERY_SLOW_THRESHOLD_MS = 3_000
const EDIT_DEBOUNCE_MEDIUM_MS = 4_000
const EDIT_DEBOUNCE_SLOW_MS = 8_000
const EDIT_DEBOUNCE_VERY_SLOW_MS = 15_000
const WATCHER_COOLDOWN_MEDIUM_MS = 2_000
const WATCHER_COOLDOWN_SLOW_MS = 5_000
const WATCHER_COOLDOWN_VERY_SLOW_MS = 10_000

/** Adaptive freshness reuse window for live status/changes based on observed `git status` duration. */
export function statusFreshMs(lastStatusDurationMs: number): number {
  if (lastStatusDurationMs >= STATUS_VERY_SLOW_THRESHOLD_MS) return STATUS_FRESH_VERY_SLOW_MS
  if (lastStatusDurationMs >= STATUS_SLOW_THRESHOLD_MS) return STATUS_FRESH_SLOW_MS
  if (lastStatusDurationMs >= STATUS_FAST_THRESHOLD_MS) return STATUS_FRESH_MEDIUM_MS
  return STATUS_FRESH_MS
}

/** Adaptive mid-turn edit-tool refresh debounce scaled by observed `git status` duration. */
export function editRefreshDelayMs(baseMs: number, lastStatusDurationMs: number): number {
  if (lastStatusDurationMs >= STATUS_VERY_SLOW_THRESHOLD_MS) {
    return Math.max(baseMs, EDIT_DEBOUNCE_VERY_SLOW_MS)
  }
  if (lastStatusDurationMs >= STATUS_SLOW_THRESHOLD_MS) {
    return Math.max(baseMs, EDIT_DEBOUNCE_SLOW_MS)
  }
  if (lastStatusDurationMs >= STATUS_FAST_THRESHOLD_MS) {
    return Math.max(baseMs, EDIT_DEBOUNCE_MEDIUM_MS)
  }
  return baseMs
}

/** Minimum cooldown gap between watcher-triggered refreshes on slow repositories. */
export function watcherCooldownMs(lastStatusDurationMs: number): number {
  if (lastStatusDurationMs >= STATUS_VERY_SLOW_THRESHOLD_MS) return WATCHER_COOLDOWN_VERY_SLOW_MS
  if (lastStatusDurationMs >= STATUS_SLOW_THRESHOLD_MS) return WATCHER_COOLDOWN_SLOW_MS
  if (lastStatusDurationMs >= STATUS_FAST_THRESHOLD_MS) return WATCHER_COOLDOWN_MEDIUM_MS
  return 0
}
/** 不可变提交详情与历史文件 diff 的有界 LRU 缓存上限。 */
const COMMIT_CACHE_SIZE = 64
const FILE_DIFF_CACHE_SIZE = 64
const GRAPH_CACHE_SIZE = 32
const HEX_40_RE = /^[0-9a-f]{40}$/i
const NOT_A_REPOSITORY_RE = /not a git repository|must be run in a work tree/i
// A tool call that never ended, such as one of a crashed agent, stops blocking attribution.
const STALE_CALL_MS = 30 * 60_000
const EMPTY_BRANCH_PULL_REQUESTS: ReadonlyMap<string, BranchPullRequest> = new Map()

/** The key a project is stored under: absolute, normalized, and case-folded on Windows. */
export function projectKey(
  projectPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix
  if (!path.isAbsolute(projectPath))
    throw new Error(`Project path must be absolute: ${projectPath}`)
  const resolved = path.resolve(projectPath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

interface Snapshot {
  status: GitStatus
  /** Orders snapshots of one project; a larger number is a later refresh. */
  seq: number
}

interface ToolCall {
  sessionId: string
  startedAt: number
  before: Snapshot | null
  /** Another session had a tool call running at some point in the interval. */
  contested: boolean
}

interface ProjectState {
  projectPath: string
  /** Every caller path mapped to this state, by `projectKey`, so events keep each caller's path. */
  aliases: Map<string, string>
  /** Key of the repository top-level (`--show-toplevel`) once resolved, or null. */
  repoRootKey: string | null
  /** Set when this state was folded into the canonical state of the same repository root. */
  mergedInto: ProjectState | null
  cache: RepoCache
  status: GitStatus | null
  /** Set when `status.upstream` was inferred from `refs/remotes/<remote>/<branch>` without tracking config. */
  inferredUpstream: InferredUpstream | null
  /** Tells apart edits that leave `status` the same; see `readStatus`. */
  fingerprint: string
  seq: number
  /** 引用纪元：HEAD/refs/packed-refs/FETCH_HEAD/MERGE_HEAD/REBASE_HEAD/写操作/状态观测变更时递增。 */
  refsEpoch: number
  /** 工作区纪元：工作区文件、.git/index、toolCallEnded、turnEnded、写操作变更时递增。 */
  worktreeEpoch: number
  /** 最近一次成功 status 落库的时间戳与对应双纪元。 */
  statusAt: number
  statusRefsEpoch: number
  statusWorktreeEpoch: number
  /** Observed wall-clock duration of the last `git status` run for adaptive throttling. */
  lastStatusDurationMs: number
  /** Timestamp when the last refresh finished, used for slow-repo watcher cooldowns. */
  lastRefreshEndedAt: number
  /** Currently executing refresh promise, awaited by repository summaries to avoid duplicate scans. */
  refreshPromise: Promise<Snapshot> | null
  refresher: Coalescer<Snapshot>
  retainers: Set<string>
  watcher: GitDirWatch | null
  watcherGitDir: string | null
  watcherStarting: boolean
  fetching: Promise<GitOperation> | null
  /** The pull, push or publish that is running; one at a time. */
  operation: Promise<unknown> | null
  /** 只读 RPC 的并发去重与有界缓存。 */
  commitLoads: Map<string, Promise<CommitDetails>>
  commitCache: Map<string, CommitDetails>
  fileDiffLoads: Map<string, Promise<FileDiff>>
  fileDiffCache: Map<string, FileDiff>
  changesLoads: Map<string, Promise<ChangedFile[]>>
  changesCache: {
    seq: number
    fingerprint: string
    refsEpoch: number
    worktreeEpoch: number
    at: number
    files: ChangedFile[]
  } | null
  branchesLoads: Map<string, Promise<BranchList>>
  branchesCache: { refsEpoch: number; configSignature: string; value: BranchList } | null
  stashesLoads: Map<string, Promise<StashEntry[]>>
  graphRefsLoads: Map<string, Promise<BranchGraphRefsSnapshot>>
  graphLoads: Map<string, Promise<BranchGraphPage>>
  graphCache: {
    refsEpoch: number
    refs: BranchGraphRefsSnapshot | null
    pages: Map<string, BranchGraphPage>
  }
  incomingLoads: Map<string, Promise<LogCommit[]>>
  incomingCache: { refsEpoch: number; entries: Map<string, LogCommit[]> }
  calls: Map<string, ToolCall>
  /** The last snapshot that tool call comparisons have already accounted for. */
  baseline: Snapshot | null
  reportedPullRequests: Set<string>
  /** The current branch's pull request; null while unknown. */
  pullRequest: { branch: string | null; value: PullRequest | null } | null
  /** By branch, the URL of the pull request opened from Kettu, which a poll may not find yet. */
  openedPullRequests: Map<string, string>
  announcedPullRequest: PullRequest | null
  branchPullRequests: ReadonlyMap<string, BranchPullRequest>
  poller: Coalescer<void>
  lastPollAt: number
  pollTimer: ReturnType<typeof setTimeout> | null
  /** gh 轮询连续失败次数，用于指数退避，任一成功周期后归零。 */
  pollFailures: number
  /** 纯文件编辑工具触发的延迟刷新计时器。 */
  editRefreshTimer: ReturnType<typeof setTimeout> | null
  /** Cooldown timer deferring watcher-triggered refreshes on slow repositories. */
  watcherCooldownTimer: ReturnType<typeof setTimeout> | null
  /** True when a watcher change arrived while a slow refresh was already in flight. */
  watcherRefreshPending: boolean
  /** 无人 retain 后的空闲驱逐计时器。 */
  evictTimer: ReturnType<typeof setTimeout> | null
  logged: Map<string, string>
}

function createEmitter<A extends unknown[]>(onError: (error: unknown) => void) {
  const listeners = new Set<(...args: A) => void>()
  return {
    on(listener: (...args: A) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(...args: A): void {
      for (const listener of [...listeners]) {
        try {
          listener(...args)
        } catch (error) {
          onError(error)
        }
      }
    },
  }
}

function sameStatus(a: GitStatus, b: GitStatus): boolean {
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 })
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined
  const value = cache.get(key)!
  cache.delete(key)
  cache.set(key, value)
  return value
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function hasObservedRefsChange(previous: GitStatus | null, next: GitStatus): boolean {
  if (previous === null) return false
  return (
    previous.head.oid !== next.head.oid ||
    previous.head.branch !== next.head.branch ||
    previous.head.detached !== next.head.detached ||
    previous.upstream?.name !== next.upstream?.name ||
    previous.upstream?.ahead !== next.upstream?.ahead ||
    previous.upstream?.behind !== next.upstream?.behind ||
    previous.lastFetchedAt !== next.lastFetchedAt ||
    previous.remote?.name !== next.remote?.name ||
    previous.remote?.url !== next.remote?.url ||
    !sameJson(previous.operation, next.operation)
  )
}

function summaryPartFromStatus(status: GitStatus, changedCount: number): RepositorySummaryGitPart {
  const unborn = status.head.oid === null
  const branch = unborn ? null : status.head.branch
  return {
    branch,
    upstream: status.upstream ? status.upstream.name : null,
    ahead: status.upstream ? status.upstream.ahead : 0,
    behind: status.upstream ? status.upstream.behind : 0,
    changed: changedCount,
    github: status.remote?.github ?? null,
    gitlab: status.remote?.gitlab ?? null,
    ...(unborn ? { unborn: true as const } : {}),
    ...(status.head.detached && status.head.oid !== null ? { detachedAt: status.head.oid } : {}),
  }
}

const messageOf = logText

type KnownPullRequest = { state: PullRequestState; failing: boolean }

function isLivePullRequest(pr: PullRequest): boolean {
  return pr.state === 'open' || pr.state === 'draft'
}

export function createGitService(
  deps: GitServiceDeps,
  options: GitServiceOptions = {},
): GitServiceApi {
  let env = deps.env
  const now = options.now ?? Date.now
  const recheckMs = options.mergeRecheckMs ?? MERGE_RECHECK_MS
  const editDebounceMs = options.editDebounceMs ?? EDIT_TOOL_REFRESH_DEBOUNCE_MS
  const runner = options.exec
    ? { exec: options.exec, killAll: () => Promise.resolve() }
    : createExec(() => env, deps.ready ? { ready: deps.ready } : {})
  const exec = runner.exec
  const log = deps.log
  const reportListenerError = (error: unknown): void =>
    log('error', `A git service listener threw: ${messageOf(error)}`)

  const projects = new Map<string, ProjectState>()
  /** Canonical state by normalized repository root (`--show-toplevel`), shared across subfolders. */
  const repoStates = new Map<string, ProjectState>()
  const rootVerifications = new Map<string, Promise<ProjectState>>()
  // Folders of one repository share its git dir's watch.
  const gitDirWatches = createGitDirWatchPool(undefined, (path) =>
    process.platform === 'win32' ? path.toLowerCase() : path,
  )
  const knownGitlabHosts = createKnownGitlabHostsReader()
  const getGitlabOptions = async () => {
    const hosts = await knownGitlabHosts.read(env)
    return hosts.length > 0 ? { knownHosts: hosts } : undefined
  }
  const summaries = createRepositorySummaries(
    exec,
    now,
    (root) => projectKey(root),
    getGitlabOptions,
    {
      awaitLiveRefresh: async (root) => {
        let key: string
        try {
          key = projectKey(root)
        } catch {
          return
        }
        const found = projects.get(key) ?? repoStates.get(key)
        const active = found ? resolveState(found) : undefined
        if (active?.refreshPromise) await active.refreshPromise.catch(() => {})
      },
    },
  )
  const pending = new Set<Promise<unknown>>()
  const pullRequestCache = new Map<string, { at: number; value: PullRequest }>()
  const pullRequestLoads = new Map<string, Promise<PullRequest>>()
  /** 按 GitHub owner/repo 聚合的分支 PR 列表短期缓存与单飞请求，避免多 worktree 重复调用 gh pr list。 */
  const branchListCache = new Map<string, { at: number; value: PullRequestHead[] }>()
  const branchListLoads = new Map<string, ReturnType<typeof listPullRequestHeads>>()
  const issueCache = new Map<string, { at: number; value: IssueLookup }>()
  const issueLoads = new Map<string, Promise<IssueLookup>>()
  const stackCache = new Map<string, { at: number; value: PullRequestStackLookup }>()
  const stackLoads = new Map<string, Promise<PullRequestStackLookup>>()
  const referenceSearchCache = new Map<
    string,
    { at: number; value: RepositoryReferenceSearchResult }
  >()
  const referenceSearchLoads = new Map<string, Promise<RepositoryReferenceSearchResult>>()
  // Session rows' pull requests gh could not read, so a row does not ask again on every render.
  const unreadablePullRequests = new Map<string, number>()
  // Kept for the run: an avatar URL changes only when its user uploads a new picture.
  const avatarUrls = new Map<string, string | null>()
  const avatarUrlLoads = new Map<string, Promise<string | null>>()
  const references = createReferenceWatcher({
    now,
    cached(url) {
      if (GITHUB_PULL_REQUEST_URL.test(url)) {
        const entry = pullRequestCache.get(url)
        return (
          entry && {
            at: entry.at,
            live: isLivePullRequest(entry.value),
            pending: entry.value.checks.state === 'pending',
          }
        )
      }
      if (GITHUB_STACK_URL.test(url)) {
        const entry = stackCache.get(url)
        if (!entry) return undefined
        return {
          at: entry.at,
          live: entry.value.kind === 'stack' && entry.value.stack.state === 'open',
        }
      }
      const entry = issueCache.get(url)
      if (!entry) return undefined
      const found = entry.value
      return {
        at: entry.at,
        live:
          found.kind === 'pull'
            ? isLivePullRequest(found.pullRequest)
            : found.issue.state === 'open',
        pending: found.kind === 'pull' ? found.pullRequest.checks.state === 'pending' : false,
      }
    },
    read: (url, fresh = false) =>
      GITHUB_PULL_REQUEST_URL.test(url)
        ? api.pullRequest(url, fresh)
        : GITHUB_STACK_URL.test(url)
          ? api.stack(url, fresh)
          : api.issue(url, fresh),
  })
  let disposed = false
  let backgroundFetch: ReturnType<typeof setInterval> | null = null
  let backgroundFetching = false
  let toolsGeneration = 0
  let toolsInFlight: Promise<GitTools> | null = null
  let currentTools: GitTools | null = null
  let toolsTransient = false
  let toolsProbedAt = 0

  const changed = createEmitter<[GitStatus]>(reportListenerError)
  const pullRequestChanged = createEmitter<[string, PullRequest | null]>(reportListenerError)
  const branchPullRequestsChanged = createEmitter<[string]>(reportListenerError)
  const referenceChanged = createEmitter<[string, ReferenceLookup]>(reportListenerError)
  const autoFixPullRequestChanged = createEmitter<[PullRequest, string]>(reportListenerError)
  const sessionEvents = createEmitter<[string, GitEventDraft[]]>(reportListenerError)
  const toolsChanged = createEmitter<[GitTools]>(reportListenerError)

  interface AutoFixWatchEntry {
    projectPath: string
    timer: ReturnType<typeof setTimeout> | null
    inflight: boolean
    failures: number
    resetRequested: boolean
  }
  const autoFixWatches = new Map<string, AutoFixWatchEntry>()

  function autoFixDelayMs(pr: PullRequest | null, failures = 0): number {
    if (failures > 0) {
      return Math.min(AUTOFIX_POLL_MIN_MS * 2 ** (failures - 1), AUTOFIX_POLL_MAX_MS * 6)
    }
    if (!pr || pr.checks.state === 'pending') return AUTOFIX_POLL_MIN_MS
    return AUTOFIX_POLL_MAX_MS
  }

  function clearAutoFixTimer(entry: AutoFixWatchEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  function syncWatchedPullRequestStates(nextPr: PullRequest): void {
    for (const state of uniqueStates()) {
      const github = state.status?.remote?.github ?? null
      const sameRepo =
        github !== null &&
        github.owner.toLowerCase() === nextPr.owner.toLowerCase() &&
        github.repo.toLowerCase() === nextPr.repo.toLowerCase()
      const exactMatch = state.pullRequest?.value?.url === nextPr.url
      const currentLive =
        state.pullRequest?.value != null && isLivePullRequest(state.pullRequest.value)
      const matchesCurrentPr =
        exactMatch ||
        (sameRepo &&
          nextPr.crossRepository !== true &&
          isLivePullRequest(nextPr) &&
          !currentLive &&
          state.status?.head.branch === nextPr.head)
      if (matchesCurrentPr) {
        applyCurrentPullRequest(
          state,
          state.pullRequest?.branch ?? state.status?.head.branch ?? nextPr.head,
          nextPr,
        )
      }

      // A checked out fork's branch may have another name here than the pull request's head.
      const failing = nextPr.state === 'open' && nextPr.checks.state === 'failing'
      let changed = false
      const nextMap = new Map(state.branchPullRequests)
      for (const [branch, entry] of nextMap) {
        if (entry.url !== nextPr.url) continue
        if (entry.state === nextPr.state && entry.failing === failing) continue
        nextMap.set(branch, { ...entry, state: nextPr.state, failing })
        changed = true
      }
      if (changed) setBranchPullRequests(state, nextMap)
    }
  }

  function scheduleAutoFixWatch(url: string, delayMs: number): void {
    if (disposed) return
    const entry = autoFixWatches.get(url)
    if (!entry) return
    clearAutoFixTimer(entry)
    entry.timer = setTimeout(() => {
      entry.timer = null
      void track(pollAutoFixWatch(url))
    }, delayMs)
    entry.timer.unref()
  }

  async function pollAutoFixWatch(url: string): Promise<void> {
    if (disposed) return
    const entry = autoFixWatches.get(url)
    if (!entry || entry.inflight) return
    entry.inflight = true
    let nextPr: PullRequest | null = null
    try {
      const outcome = await viewPullRequestByUrl(exec, url, homedir())
      if (disposed || !autoFixWatches.has(url)) return
      if (outcome.ok) {
        entry.failures = 0
        nextPr = outcome.value
        recordPullRequest(nextPr)
        autoFixPullRequestChanged.emit(nextPr, entry.projectPath)
        if (nextPr.state !== 'open') {
          clearAutoFixTimer(entry)
          autoFixWatches.delete(url)
          return
        }
      } else {
        entry.failures += 1
      }
    } catch {
      entry.failures += 1
    } finally {
      entry.inflight = false
    }
    if (!disposed && autoFixWatches.has(url)) {
      const delay = entry.resetRequested
        ? AUTOFIX_POLL_MIN_MS
        : autoFixDelayMs(nextPr, entry.failures)
      entry.resetRequested = false
      scheduleAutoFixWatch(url, delay)
    }
  }

  // Fire-and-forget work must never leave a rejection unhandled in the host.
  function background(promise: Promise<unknown>): void {
    promise.catch((error: unknown) =>
      log('error', `Background git work failed: ${messageOf(error)}`),
    )
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    const done = promise.then(
      () => undefined,
      () => undefined,
    )
    pending.add(done)
    void done.then(() => pending.delete(done))
    return promise
  }

  // Logs a message once per change, so a persistent failure does not fill the log.
  function logChange(
    state: ProjectState,
    key: string,
    level: 'info' | 'warn' | 'error',
    message: string | null,
  ): void {
    if (message === null) {
      state.logged.delete(key)
      return
    }
    if (state.logged.get(key) === message) return
    state.logged.set(key, message)
    log(level, `${state.projectPath}: ${message}`)
  }

  function resolveState(state: ProjectState): ProjectState {
    let current = state
    while (current.mergedInto) current = current.mergedInto
    return current
  }

  function uniqueStates(): ProjectState[] {
    return [...new Set(projects.values())]
  }

  function statusFor(status: GitStatus, projectPath: string): GitStatus {
    return status.projectPath === projectPath ? status : { ...status, projectPath }
  }

  function retainerKey(subscriberId: string, projectPath: string): string {
    return `${subscriberId}\0${projectKey(projectPath)}`
  }

  function emitStatus(state: ProjectState, status: GitStatus, only?: Iterable<string>): void {
    const targets = only ?? state.aliases.values()
    for (const alias of targets) changed.emit(statusFor(status, alias))
  }

  function emitPullRequest(state: ProjectState, value: PullRequest | null): void {
    for (const alias of state.aliases.values()) pullRequestChanged.emit(alias, value)
  }

  function emitBranchPullRequests(state: ProjectState): void {
    for (const alias of state.aliases.values()) branchPullRequestsChanged.emit(alias)
  }

  function lookup(projectPath: string): ProjectState | undefined {
    try {
      const found = projects.get(projectKey(projectPath))
      return found ? resolveState(found) : undefined
    } catch {
      return undefined
    }
  }

  function createProjectState(
    statePath: string,
    aliasKey: string,
    aliasPath = statePath,
  ): ProjectState {
    const created: ProjectState = {
      projectPath: statePath,
      aliases: new Map([[aliasKey, aliasPath]]),
      repoRootKey: null,
      mergedInto: null,
      cache: createRepoCache(),
      status: null,
      inferredUpstream: null,
      fingerprint: '',
      seq: 0,
      refsEpoch: 0,
      worktreeEpoch: 0,
      statusAt: 0,
      statusRefsEpoch: -1,
      statusWorktreeEpoch: -1,
      lastStatusDurationMs: 0,
      lastRefreshEndedAt: 0,
      refreshPromise: null,
      refresher: createCoalescer(() => track(runRefresh(created))),
      retainers: new Set(),
      watcher: null,
      watcherGitDir: null,
      watcherStarting: false,
      fetching: null,
      operation: null,
      commitLoads: new Map(),
      commitCache: new Map(),
      fileDiffLoads: new Map(),
      fileDiffCache: new Map(),
      changesLoads: new Map(),
      changesCache: null,
      branchesLoads: new Map(),
      branchesCache: null,
      stashesLoads: new Map(),
      graphRefsLoads: new Map(),
      graphLoads: new Map(),
      graphCache: { refsEpoch: -1, refs: null, pages: new Map() },
      incomingLoads: new Map(),
      incomingCache: { refsEpoch: -1, entries: new Map() },
      calls: new Map(),
      baseline: null,
      reportedPullRequests: new Set(),
      pullRequest: null,
      openedPullRequests: new Map(),
      announcedPullRequest: null,
      branchPullRequests: EMPTY_BRANCH_PULL_REQUESTS,
      poller: createCoalescer(() => track(runPoll(created))),
      lastPollAt: 0,
      pollTimer: null,
      pollFailures: 0,
      editRefreshTimer: null,
      watcherCooldownTimer: null,
      watcherRefreshPending: false,
      evictTimer: null,
      logged: new Map(),
    }
    return created
  }

  function projectFor(projectPath: string): ProjectState {
    if (disposed) throw new Error('The git service is disposed')
    const key = projectKey(projectPath)
    const found = projects.get(key)
    if (found) {
      const state = resolveState(found)
      if (state !== found) projects.set(key, state)
      state.aliases.set(key, projectPath)
      return state
    }
    const created = createProjectState(projectPath, key)
    projects.set(key, created)
    return created
  }

  function needsRootVerification(state: ProjectState, key: string): boolean {
    return state.repoRootKey !== null && state.repoRootKey !== key
  }

  async function resolveTopLevel(
    projectPath: string,
  ): Promise<{ ok: true; root: string | null } | { ok: false }> {
    const result = await exec('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectPath,
      timeoutMs: GIT_TIMEOUT_MS,
    })
    if (result.failure === 'cwd-missing') return { ok: true, root: null }
    if (result.failure === null && result.code !== 0 && NOT_A_REPOSITORY_RE.test(result.stderr)) {
      return { ok: true, root: null }
    }
    if (result.failure !== null || result.code !== 0) return { ok: false }
    const firstLine = result.stdout.split(/\r?\n/, 1)[0]?.trim()
    if (!firstLine) return { ok: false }
    const pathApi = process.platform === 'win32' ? win32 : posix
    return { ok: true, root: pathApi.resolve(firstLine) }
  }

  /**
   * Detaches a cached directory alias from a stale parent repository state when `--show-toplevel`
   * changes (for example after `git init` creates a nested repository inside a subfolder).
   */
  function rebindAlias(
    projectPath: string,
    key: string,
    resolvedRoot: string | null,
  ): ProjectState {
    const current = lookup(projectPath)
    const targetRootKey = resolvedRoot !== null ? projectKey(resolvedRoot) : null
    if (current && current.repoRootKey === targetRootKey) {
      current.aliases.set(key, projectPath)
      return current
    }

    let nextState: ProjectState
    if (resolvedRoot !== null && targetRootKey !== null) {
      const existing = repoStates.get(targetRootKey)
      if (existing && resolveState(existing) !== current) {
        nextState = resolveState(existing)
        nextState.aliases.set(key, projectPath)
        projects.set(key, nextState)
      } else {
        nextState = createProjectState(resolvedRoot, key, projectPath)
        nextState.repoRootKey = targetRootKey
        repoStates.set(targetRootKey, nextState)
        projects.set(key, nextState)
        if (!projects.has(targetRootKey)) projects.set(targetRootKey, nextState)
      }
    } else {
      nextState = createProjectState(projectPath, key)
      projects.set(key, nextState)
    }

    if (current && current !== nextState) {
      current.aliases.delete(key)
      const suffix = `\0${key}`
      const movedRetainers: string[] = []
      for (const retainer of [...current.retainers]) {
        if (retainer.endsWith(suffix)) {
          current.retainers.delete(retainer)
          movedRetainers.push(retainer)
        }
      }
      if (movedRetainers.length > 0) {
        if (current.retainers.size === 0) stopLive(current)
        const wasLive = isLive(nextState)
        for (const retainer of movedRetainers) nextState.retainers.add(retainer)
        if (!wasLive) goLive(nextState)
      }
    }

    return nextState
  }

  function verifyAliasRoot(
    state: ProjectState,
    projectPath: string,
    key: string,
  ): Promise<ProjectState> {
    return dedupeInFlight(rootVerifications, key, async () => {
      const resolved = await resolveTopLevel(projectPath)
      if (disposed) throw new Error('The git service is disposed')
      if (!resolved.ok) return resolveState(state)
      const active = lookup(projectPath) ?? resolveState(state)
      const targetRootKey = resolved.root !== null ? projectKey(resolved.root) : null
      if (active.repoRootKey === targetRootKey) return active
      return rebindAlias(projectPath, key, resolved.root)
    })
  }

  function resolveProject(projectPath: string): Promise<ProjectState> {
    const state = projectFor(projectPath)
    const key = projectKey(projectPath)
    if (!needsRootVerification(state, key)) return Promise.resolve(state)
    return verifyAliasRoot(state, projectPath, key)
  }

  /**
   * Keys `state` by its resolved repository root (`--show-toplevel`). When another folder of the
   * same repository already owns a state, `state` folds into it so both share status, watcher,
   * write locks and pull request polling.
   */
  function adoptRepositoryRoot(
    state: ProjectState,
    root: string,
  ): { target: ProjectState; addedAliases: string[] } {
    const active = resolveState(state)
    const rootKey = projectKey(root)
    if (active.repoRootKey === rootKey) return { target: active, addedAliases: [] }
    const existing = repoStates.get(rootKey)
    if (!existing || resolveState(existing) === active) {
      if (active.repoRootKey !== null && repoStates.get(active.repoRootKey) === active) {
        repoStates.delete(active.repoRootKey)
      }
      active.repoRootKey = rootKey
      active.projectPath = root
      repoStates.set(rootKey, active)
      if (!projects.has(rootKey)) projects.set(rootKey, active)
      return { target: active, addedAliases: [] }
    }
    const canonical = resolveState(existing)
    if (active.repoRootKey !== null && repoStates.get(active.repoRootKey) === active) {
      repoStates.delete(active.repoRootKey)
    }
    stopLive(active)
    active.mergedInto = canonical
    const addedAliases: string[] = []
    for (const [k, alias] of active.aliases) {
      if (!canonical.aliases.has(k)) addedAliases.push(alias)
      canonical.aliases.set(k, alias)
    }
    for (const [k, s] of projects) {
      if (s === active) projects.set(k, canonical)
    }
    for (const retainer of active.retainers) canonical.retainers.add(retainer)
    active.retainers.clear()
    if (active.calls.size > 0) {
      for (const incoming of active.calls.values()) {
        for (const prior of canonical.calls.values()) {
          if (prior.sessionId !== incoming.sessionId) {
            prior.contested = true
            incoming.contested = true
          }
        }
      }
      for (const [k, call] of active.calls) {
        if (!canonical.calls.has(k)) canonical.calls.set(k, call)
      }
      active.calls.clear()
    }
    for (const url of active.reportedPullRequests) canonical.reportedPullRequests.add(url)
    for (const [branch, url] of active.openedPullRequests) {
      canonical.openedPullRequests.set(branch, url)
    }
    canonical.lastStatusDurationMs = Math.max(
      canonical.lastStatusDurationMs,
      active.lastStatusDurationMs,
    )
    return { target: canonical, addedAliases }
  }

  const isLive = (state: ProjectState): boolean =>
    !disposed && state.mergedInto === null && state.retainers.size > 0

  // Tools

  function hasFreshToolsCache(fresh: boolean): boolean {
    if (currentTools === null) return false
    if (!toolsTransient) return true
    if (fresh) return false
    return now() - toolsProbedAt < TOOLS_TRANSIENT_CACHE_MS
  }

  function runToolsProbe(
    emitOnInitial: boolean,
    options?: { resetGlabHosts?: boolean },
  ): Promise<GitTools> {
    const generation = toolsGeneration
    const previous =
      options?.resetGlabHosts && currentTools?.glab
        ? {
            ...currentTools,
            glab: { state: currentTools.glab.state, version: currentTools.glab.version },
          }
        : currentTools
    const probe = track(probeToolsDetailed(exec, homedir(), previous))
      .then(({ tools, transient }) => {
        // A probe outdated by a newer reload or environment change keeps out of its way.
        if (generation === toolsGeneration && !disposed) {
          const hadTools = currentTools !== null
          const differs = !hadTools || !sameJson(currentTools, tools)
          currentTools = tools
          toolsTransient = transient
          toolsProbedAt = now()
          if ((emitOnInitial || hadTools) && differs) {
            toolsChanged.emit(tools)
          }
        }
        return tools
      })
      .finally(() => {
        if (toolsInFlight === probe) toolsInFlight = null
      })
    toolsInFlight = probe
    return probe
  }

  function getTools(fresh = false): Promise<GitTools> {
    if (toolsInFlight) return toolsInFlight
    if (hasFreshToolsCache(fresh)) return Promise.resolve(currentTools!)
    return runToolsProbe(false)
  }

  function setTools(tools: GitTools, transient = false): void {
    toolsGeneration += 1
    toolsInFlight = null
    const differs = currentTools === null || !sameJson(currentTools, tools)
    currentTools = tools
    toolsTransient = transient
    toolsProbedAt = now()
    if (differs) toolsChanged.emit(tools)
  }

  function markGitMissing(): void {
    if (currentTools && currentTools.git.found) {
      setTools({ ...currentTools, git: { found: false, version: null } }, toolsTransient)
    }
  }

  // Status

  function dedupeInFlight<T>(
    loads: Map<string, Promise<T>>,
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const existing = loads.get(key)
    if (existing) return existing
    const promise = track(run()).finally(() => {
      if (loads.get(key) === promise) loads.delete(key)
    })
    loads.set(key, promise)
    return promise
  }

  function invalidateRepositorySummary(state: ProjectState): void {
    summaries.invalidate(state.projectPath)
    if (state.status?.repo?.root) summaries.invalidate(state.status.repo.root)
  }

  function bumpRefsEpoch(state: ProjectState): void {
    const active = resolveState(state)
    active.refsEpoch += 1
    active.branchesCache = null
    if (active.graphCache.pages.size > 0) active.graphCache.pages.clear()
    active.graphCache.refs = null
    active.graphCache.refsEpoch = -1
    if (active.incomingCache.entries.size > 0) active.incomingCache.entries.clear()
    active.incomingCache.refsEpoch = -1
    invalidateRepositorySummary(active)
  }

  function bumpWorktreeEpoch(state: ProjectState): void {
    const active = resolveState(state)
    active.worktreeEpoch += 1
    active.changesCache = null
    invalidateRepositorySummary(active)
  }

  function isStatusFresh(state: ProjectState): boolean {
    return (
      state.status !== null &&
      !state.status.stale &&
      state.watcher?.alive === true &&
      state.statusRefsEpoch === state.refsEpoch &&
      state.statusWorktreeEpoch === state.worktreeEpoch &&
      now() - state.statusAt < statusFreshMs(state.lastStatusDurationMs)
    )
  }

  function snapshotOf(state: ProjectState): Snapshot | null {
    return state.status ? { status: state.status, seq: state.seq } : null
  }

  function runRefresh(state: ProjectState): Promise<Snapshot> {
    const current = resolveState(state)
    const run = executeRefresh(current)
    current.refreshPromise = run
    const onDone = (): void => {
      if (current.refreshPromise === run) current.refreshPromise = null
      const settled = resolveState(current)
      if (settled.watcherRefreshPending && isLive(settled)) {
        settled.watcherRefreshPending = false
        scheduleWatcherRefresh(settled)
      }
    }
    void run.then(onDone, onDone)
    return run
  }

  async function executeRefresh(state: ProjectState): Promise<Snapshot> {
    const current = resolveState(state)
    clearWatcherCooldownTimer(current)
    current.watcherRefreshPending = false
    const startRefsEpoch = current.refsEpoch
    const startWorktreeEpoch = current.worktreeEpoch
    const watcherAlive = current.watcher?.alive === true
    let next: GitStatus
    let inferredUpstream: InferredUpstream | null = current.inferredUpstream
    let fingerprint = current.fingerprint
    let statusDurationMs = 0
    let changedCount = 0
    let failed = false
    try {
      const read = await readStatus({
        projectPath: current.projectPath,
        exec,
        cache: current.cache,
        now,
        refsEpoch: startRefsEpoch,
        watcherAlive,
        knownGitlabHosts: await knownGitlabHosts.read(env),
      })
      next = read.status
      inferredUpstream = read.inferredUpstream
      fingerprint = read.fingerprint
      statusDurationMs = read.statusDurationMs
      changedCount = read.changedCount
      logChange(current, 'status', 'warn', null)
    } catch (error) {
      if (disposed)
        return (
          snapshotOf(current) ?? {
            status: { ...emptyStatus(current.projectPath, now()), stale: true },
            seq: 0,
          }
        )
      failed = true
      if (error instanceof CommandError) {
        statusDurationMs =
          error.result.failure === 'timeout'
            ? Math.max(error.result.durationMs ?? 0, STATUS_SLOW_THRESHOLD_MS)
            : (error.result.durationMs ?? 0)
      }
      next = failedStatus(current, error)
    }
    return commitStatus(
      current,
      next,
      inferredUpstream,
      fingerprint,
      startRefsEpoch,
      startWorktreeEpoch,
      failed,
      statusDurationMs,
      changedCount,
    )
  }

  function userErrorText(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error)
    return text.trim()
  }

  function failedStatus(state: ProjectState, error: unknown): GitStatus {
    const missing = error instanceof CommandError && error.result.failure === 'not-found'
    if (missing) markGitMissing()
    logChange(state, 'status', 'warn', `Could not read the git status: ${messageOf(error)}`)
    const detail = userErrorText(error)
    if (state.status) {
      return {
        ...state.status,
        stale: true,
        ...(detail ? { error: detail } : {}),
        updatedAt: now(),
      }
    }
    if (missing) return emptyStatus(state.projectPath, now())
    return {
      ...emptyStatus(state.projectPath, now()),
      stale: true,
      ...(detail ? { error: detail } : {}),
    }
  }

  function commitStatus(
    state: ProjectState,
    next: GitStatus,
    inferredUpstream: InferredUpstream | null,
    fingerprint: string,
    startRefsEpoch: number,
    startWorktreeEpoch: number,
    failed: boolean,
    statusDurationMs: number,
    changedCount: number,
  ): Snapshot {
    const original = resolveState(state)
    let target = original
    let addedAliases: string[] = []
    if (next.repo) {
      const adopted = adoptRepositoryRoot(target, next.repo.root)
      target = adopted.target
      addedAliases = adopted.addedAliases
    } else if (target.repoRootKey !== null && repoStates.get(target.repoRootKey) === target) {
      repoStates.delete(target.repoRootKey)
      target.repoRootKey = null
    }
    const effectiveStartRefs = target === original ? startRefsEpoch : target.refsEpoch
    const effectiveStartWorktree = target === original ? startWorktreeEpoch : target.worktreeEpoch
    const normalized = statusFor(next, target.projectPath)
    const previous = target.status
    const edited = fingerprint !== target.fingerprint
    const refsChanged = !failed && hasObservedRefsChange(previous, normalized)
    const worktreeChanged =
      !failed && previous !== null && (edited || !sameJson(previous.changes, normalized.changes))

    if (refsChanged) {
      if (target.refsEpoch === effectiveStartRefs) {
        bumpRefsEpoch(target)
        target.statusRefsEpoch = target.refsEpoch
      } else {
        target.statusRefsEpoch = effectiveStartRefs
      }
    } else {
      target.statusRefsEpoch = effectiveStartRefs
    }

    if (worktreeChanged) {
      if (target.worktreeEpoch === effectiveStartWorktree) {
        bumpWorktreeEpoch(target)
        target.statusWorktreeEpoch = target.worktreeEpoch
      } else {
        target.statusWorktreeEpoch = effectiveStartWorktree
      }
    } else {
      target.statusWorktreeEpoch = effectiveStartWorktree
    }

    const finishedAt = now()
    target.lastRefreshEndedAt = finishedAt
    if (!failed || statusDurationMs >= STATUS_SLOW_THRESHOLD_MS) {
      target.lastStatusDurationMs = statusDurationMs
    }
    target.statusAt = failed ? 0 : finishedAt
    target.status = normalized
    if (!failed) target.inferredUpstream = inferredUpstream
    target.fingerprint = fingerprint
    target.seq += 1

    if (normalized.repo !== null) {
      if (
        !failed &&
        target.refsEpoch === target.statusRefsEpoch &&
        target.worktreeEpoch === target.statusWorktreeEpoch
      ) {
        summaries.seed(
          normalized.repo.root,
          summaryPartFromStatus(normalized, changedCount),
          statusDurationMs,
        )
      } else if (statusDurationMs >= STATUS_SLOW_THRESHOLD_MS) {
        summaries.recordStatusDuration(normalized.repo.root, statusDurationMs, failed)
      }
    }

    const snapshot = { status: normalized, seq: target.seq }
    if (previous === null || edited || !sameStatus(previous, normalized)) {
      emitStatus(target, normalized)
    } else if (addedAliases.length > 0) {
      emitStatus(target, normalized, addedAliases)
    }
    if (isLive(target)) {
      ensureWatcher(target, normalized)
      triggerPullRequests(target, previous, normalized)
    }
    return snapshot
  }

  /** 只读加入刷新：若已有在途且无新失效，直接复用在途 Promise，不触发跟进轮。 */
  function joinRefresh(state: ProjectState): Promise<Snapshot> {
    return resolveState(state).refresher.joinOrRun()
  }

  /** 变更失效刷新：推进版本号，若已有在途则安排一轮跟进刷新。 */
  function invalidateRefresh(state: ProjectState): Promise<Snapshot> {
    return resolveState(state).refresher.invalidateAndRun()
  }

  function refreshInBackground(state: ProjectState): void {
    background(invalidateRefresh(state))
  }

  // Watching

  function applyWatcherDirty(state: ProjectState, change: GitDirChange): void {
    if (change.refs) bumpRefsEpoch(state)
    if (change.worktree) bumpWorktreeEpoch(state)
  }

  function ensureWatcher(state: ProjectState, status: GitStatus): void {
    if (!status.repo) {
      closeWatcher(state)
      return
    }
    const gitDir = status.repo.gitDir
    if (state.watcher?.open && state.watcherGitDir === gitDir) {
      if (!state.watcher.alive) void state.watcher.retry()
      return
    }
    if (state.watcherStarting) return
    closeWatcher(state)
    state.watcherStarting = true
    const commonDir = state.cache.repo?.commonDir ?? gitDir
    void gitDirWatches
      .acquire({
        gitDir,
        commonDir,
        debounceMs: options.debounceMs,
        watch: options.watch,
        onDirty: (change) => applyWatcherDirty(state, change),
        onChange: () => scheduleWatcherRefresh(state),
        onError: (error) => {
          logChange(state, 'watch', 'warn', `Watching the git dir failed: ${error.message}`)
          if (!(error instanceof WatchedFolderGoneError)) return
          // Git writes HEAD first, so with it there is a repository to read again.
          whenBack(
            join(gitDir, 'HEAD'),
            () => !disposed && isLive(state) && state.watcher?.open !== true,
            () => scheduleWatcherRefresh(state),
          )
        },
      })
      .then((watcher) => {
        if (isLive(state) && watcher.open) {
          state.watcher = watcher
          state.watcherGitDir = gitDir
          if (watcher.alive) logChange(state, 'watch', 'warn', null)
        } else {
          watcher.close()
        }
      })
      .catch((error: unknown) =>
        logChange(state, 'watch', 'warn', `Could not watch the git dir: ${messageOf(error)}`),
      )
      .finally(() => {
        state.watcherStarting = false
      })
  }

  function closeWatcher(state: ProjectState): void {
    state.watcher?.close()
    state.watcher = null
    state.watcherGitDir = null
  }

  function clearEvictTimer(state: ProjectState): void {
    if (state.evictTimer !== null) {
      clearTimeout(state.evictTimer)
      state.evictTimer = null
    }
  }

  function clearEditRefreshTimer(state: ProjectState): void {
    if (state.editRefreshTimer !== null) {
      clearTimeout(state.editRefreshTimer)
      state.editRefreshTimer = null
    }
  }

  function clearWatcherCooldownTimer(state: ProjectState): void {
    if (state.watcherCooldownTimer !== null) {
      clearTimeout(state.watcherCooldownTimer)
      state.watcherCooldownTimer = null
    }
  }

  /** Throttles repeated watcher-driven refreshes on slow repos while keeping idle changes instant. */
  function scheduleWatcherRefresh(state: ProjectState): void {
    const active = resolveState(state)
    if (disposed || !isLive(active)) return
    const cooldownMs = watcherCooldownMs(active.lastStatusDurationMs)
    if (cooldownMs <= 0) {
      refreshInBackground(active)
      return
    }
    if (active.refreshPromise !== null) {
      active.watcherRefreshPending = true
      return
    }
    const elapsed = active.lastRefreshEndedAt > 0 ? now() - active.lastRefreshEndedAt : cooldownMs
    const remaining = cooldownMs - elapsed
    if (remaining <= 0) {
      clearWatcherCooldownTimer(active)
      refreshInBackground(active)
      return
    }
    if (active.watcherCooldownTimer !== null) return
    active.watcherCooldownTimer = setTimeout(() => {
      active.watcherCooldownTimer = null
      if (disposed) return
      const current = resolveState(active)
      if (!isLive(current)) return
      refreshInBackground(current)
    }, remaining)
    active.watcherCooldownTimer.unref()
  }

  /** 清理非必要大缓存，降低已退出会话/已关闭 worktree 的常驻内存占用。 */
  function clearHeavyCaches(state: ProjectState): void {
    state.commitCache.clear()
    state.fileDiffCache.clear()
    state.changesCache = null
    state.branchesCache = null
    state.graphCache.pages.clear()
    state.graphCache.refs = null
    state.graphCache.refsEpoch = -1
    state.incomingCache.entries.clear()
  }

  /** 将已无订阅且空闲的 ProjectState 从注册表中回收，避免已删除 worktree 永久驻留。 */
  function evictIfIdle(state: ProjectState): void {
    const active = resolveState(state)
    if (
      disposed ||
      active.retainers.size > 0 ||
      active.operation !== null ||
      active.fetching !== null ||
      active.calls.size > 0
    ) {
      return
    }
    clearHeavyCaches(active)
    active.logged.clear()
    active.reportedPullRequests.clear()
    for (const [key, entry] of projects) {
      if (resolveState(entry) === active) projects.delete(key)
    }
    for (const [key, entry] of repoStates) {
      if (resolveState(entry) === active) repoStates.delete(key)
    }
  }

  function scheduleEditRefresh(state: ProjectState): void {
    const active = resolveState(state)
    if (disposed) return
    clearEditRefreshTimer(active)
    if (!isLive(active)) {
      bumpWorktreeEpoch(active)
      active.statusAt = 0
      return
    }
    active.editRefreshTimer = setTimeout(
      () => {
        active.editRefreshTimer = null
        if (disposed) return
        const current = resolveState(active)
        if (!isLive(current)) return
        bumpWorktreeEpoch(current)
        refreshInBackground(current)
      },
      editRefreshDelayMs(editDebounceMs, active.lastStatusDurationMs),
    )
    active.editRefreshTimer.unref()
  }

  function goLive(state: ProjectState): void {
    const active = resolveState(state)
    clearEvictTimer(active)
    if (active.status?.repo) ensureWatcher(active, active.status)
    // 首次 retain -> goLive 使用只读加入，使紧随其后的 status() 复用同一轮 inFlight。
    background(joinRefresh(active).then(() => requestPoll(resolveState(active), false)))
  }

  function stopLive(state: ProjectState): void {
    closeWatcher(state)
    if (state.pollTimer !== null) clearTimeout(state.pollTimer)
    state.pollTimer = null
    clearEditRefreshTimer(state)
    clearWatcherCooldownTimer(state)
    state.watcherRefreshPending = false
    clearHeavyCaches(state)
    clearEvictTimer(state)
    if (!disposed && state.mergedInto === null) {
      state.evictTimer = setTimeout(() => {
        state.evictTimer = null
        evictIfIdle(state)
      }, IDLE_PROJECT_EVICT_MS)
      state.evictTimer.unref()
    }
  }

  // Pull requests

  function triggerPullRequests(
    state: ProjectState,
    previous: GitStatus | null,
    next: GitStatus,
  ): void {
    const branchChanged = previous !== null && previous.head.branch !== next.head.branch
    const remoteHostChanged =
      previous !== null &&
      (!sameJson(previous.remote?.github ?? null, next.remote?.github ?? null) ||
        !sameJson(previous.remote?.gitlab ?? null, next.remote?.gitlab ?? null) ||
        (!branchChanged && !sameJson(pullRequestTargetOf(previous), pullRequestTargetOf(next))))
    if (remoteHostChanged) state.openedPullRequests.clear()
    if (branchChanged || remoteHostChanged) resetPullRequest(state)
    const pushed =
      next.upstream != null &&
      ((previous?.upstream != null &&
        next.upstream.name === previous.upstream.name &&
        next.upstream.ahead < previous.upstream.ahead) ||
        (previous !== null && previous.upstream === null))
    if (previous === null || branchChanged || remoteHostChanged || pushed) {
      background(requestPoll(state, true))
    }
  }

  function requestPoll(state: ProjectState, force: boolean): Promise<void> {
    const active = resolveState(state)
    if (disposed || active.mergedInto !== null) return Promise.resolve()
    if (!force && now() - active.lastPollAt < PULL_REQUEST_MIN_INTERVAL_MS) return Promise.resolve()
    return active.poller.request()
  }

  /** The entries of git's configuration that say which remotes there are and what tracks them. */
  async function configEntries(state: ProjectState): Promise<readonly [string, string][]> {
    if (state.cache.repo === null) return []
    const { projectPath, cache } = state
    try {
      return (await readCachedConfig({ projectPath, exec, cache }, state.cache.repo)).entries
    } catch {
      return []
    }
  }

  async function loadBranchPullRequests(
    listings: readonly PullRequestListing[],
    entries: readonly [string, string][],
    projectPath: string,
  ): Promise<GhOutcome<Map<string, BranchPullRequest>>> {
    const outcomes = await Promise.all(
      listings.map(async (listing) => ({
        listing,
        outcome: await loadSharedPullRequestHeads(listing.repository, projectPath),
      })),
    )
    const merged = new Map<string, BranchPullRequest>()
    for (const { listing, outcome } of outcomes) {
      if (!outcome.ok) return outcome
      for (const [branch, entry] of matchBranchPullRequests(listing, outcome.value, entries)) {
        if (!merged.has(branch)) merged.set(branch, entry)
      }
    }
    return { ok: true, value: merged }
  }

  /** 同源 GitHub 仓库的分支 PR 列表按 30s 缓存与单飞请求复用，消除多 worktree 并发 gh pr list。 */
  async function loadSharedPullRequestHeads(
    repository: GithubRepo,
    projectPath: string,
  ): ReturnType<typeof listPullRequestHeads> {
    const repoKey = ghRepository(repository).toLowerCase()
    const cached = branchListCache.get(repoKey)
    if (cached && now() - cached.at < PULL_REQUEST_MIN_INTERVAL_MS) {
      return { ok: true, value: cached.value }
    }
    const existing = branchListLoads.get(repoKey)
    if (existing) return existing
    const load = listPullRequestHeads(exec, projectPath, repository)
      .then((outcome) => {
        if (outcome.ok) {
          branchListCache.set(repoKey, { at: now(), value: outcome.value })
          while (branchListCache.size > 64) {
            const oldest = branchListCache.keys().next().value
            if (oldest === undefined) break
            branchListCache.delete(oldest)
          }
        }
        return outcome
      })
      .finally(() => {
        if (branchListLoads.get(repoKey) === load) branchListLoads.delete(repoKey)
      })
    branchListLoads.set(repoKey, load)
    return load
  }

  async function runPoll(state: ProjectState): Promise<void> {
    state.lastPollAt = now()
    const status = state.status
    const github = status?.remote?.github ?? null
    const gitlab = status?.remote?.gitlab ?? null
    if (!status?.repo || (!github && !gitlab)) {
      clearPullRequests(state)
      return
    }
    if (gitlab && !github) {
      await runGitlabPoll(state, status, gitlab)
      return
    }
    if (!github) return
    const tools = await getTools()
    if (tools.gh.state !== 'ready' || disposed) return

    const branch = status.head.branch
    const entries = await configEntries(state)
    const [found, list] = await Promise.all([
      branch === null
        ? null
        : viewCurrentPullRequest(exec, state.projectPath, pullRequestLookups(status, entries)),
      loadBranchPullRequests(pullRequestListings(status, entries), entries, state.projectPath),
    ])
    const view =
      found?.ok && branch !== null
        ? { ...found, value: await keepOpenedPullRequest(state, branch, found.value) }
        : found
    if (disposed) return

    const sameBranch = state.status?.head.branch === branch
    if (branch === null) {
      applyCurrentPullRequest(state, null, null)
    } else if (view?.ok && sameBranch) {
      applyCurrentPullRequest(state, branch, view.value)
    }
    if (view?.ok === false) noteGhFailure(state, 'pr view', view)
    else if (view) logChange(state, 'gh pr view', 'warn', null)
    if (list.ok) {
      logChange(state, 'gh pr list', 'warn', null)
      setBranchPullRequests(state, list.value)
    } else {
      noteGhFailure(state, 'pr list', list)
    }

    const failed = view?.ok === false || !list.ok
    state.pollFailures = failed ? state.pollFailures + 1 : 0

    if (isLive(state)) {
      if (state.pollTimer !== null) clearTimeout(state.pollTimer)
      const delay =
        state.pollFailures > 0
          ? Math.min(
              GH_POLL_FAILURE_BASE_MS * 2 ** (state.pollFailures - 1),
              GH_POLL_FAILURE_MAX_MS,
            )
          : nextPollDelayMs(state.pullRequest?.value ?? null)
      state.pollTimer = setTimeout(() => {
        state.pollTimer = null
        background(requestPoll(state, true))
      }, delay)
      state.pollTimer.unref()
    }
  }

  function updateGlabHostState(hostKey: string, nextState: 'ready' | 'signed-out'): void {
    if (!currentTools) return
    const existingGlab = currentTools.glab ?? { state: 'ready' as const, version: null }
    const existingHosts = existingGlab.hosts ?? {}
    const currentEntry = existingHosts[hostKey]
    if (existingGlab.state === 'ready' && currentEntry?.state === nextState) return
    setTools(
      {
        ...currentTools,
        glab: {
          state: 'ready',
          version: existingGlab.version,
          hosts: {
            ...existingHosts,
            [hostKey]: {
              state: nextState,
              account: nextState === 'ready' ? (currentEntry?.account ?? null) : null,
            },
          },
        },
      },
      toolsTransient,
    )
  }

  function noteGlabFailure(
    state: ProjectState,
    hostKey: string,
    outcome: { ok: false; reason: GlabFailureReason; log: string },
  ): void {
    if (
      outcome.reason === 'not-installed' &&
      currentTools &&
      currentTools.glab?.state !== 'not-installed'
    ) {
      setTools({ ...currentTools, glab: { state: 'not-installed', version: null } }, toolsTransient)
    } else if (outcome.reason === 'signed-out') {
      updateGlabHostState(hostKey, 'signed-out')
    }
    logChange(state, 'glab mr list', 'warn', `glab mr list failed: ${outcome.log}`)
  }

  async function runGitlabPoll(
    state: ProjectState,
    status: GitStatus,
    gitlab: GitLabRepository,
  ): Promise<void> {
    const tools = await getTools()
    if (disposed) return
    if (tools.glab?.state === 'not-installed') {
      clearPullRequests(state)
      return
    }
    const branch = status.head.branch
    if (branch === null) {
      applyCurrentPullRequest(state, null, null)
      return
    }
    const hostKey = gitlabHostKey(gitlab)
    const target = mergeRequestLookup(status, await configEntries(state))
    const outcome = await viewCurrentMergeRequest(
      exec,
      state.projectPath,
      gitlab,
      target?.branch ?? branch,
      env,
      target?.crossProject,
    )
    if (disposed) return

    const sameBranch = state.status?.head.branch === branch
    if (outcome.ok) {
      logChange(state, 'glab mr list', 'warn', null)
      updateGlabHostState(hostKey, 'ready')
      if (sameBranch) {
        applyCurrentPullRequest(state, branch, outcome.value)
      }
    } else {
      noteGlabFailure(state, hostKey, outcome)
    }

    state.pollFailures = outcome.ok ? 0 : state.pollFailures + 1

    if (isLive(state)) {
      if (state.pollTimer !== null) clearTimeout(state.pollTimer)
      const delay =
        state.pollFailures > 0
          ? Math.min(
              GH_POLL_FAILURE_BASE_MS * 2 ** (state.pollFailures - 1),
              GH_POLL_FAILURE_MAX_MS,
            )
          : nextPollDelayMs(state.pullRequest?.value ?? null)
      state.pollTimer = setTimeout(() => {
        state.pollTimer = null
        background(requestPoll(state, true))
      }, delay)
      state.pollTimer.unref()
    }
  }

  function noteGhFailure(
    state: ProjectState,
    what: string,
    outcome: { ok: false; reason: 'not-installed' | 'failed'; log: string },
  ): void {
    if (outcome.reason === 'not-installed' && currentTools?.gh.state === 'ready') {
      setTools({ ...currentTools, gh: { state: 'not-installed', version: null, account: null } })
    }
    logChange(state, `gh ${what}`, 'warn', `gh ${what} failed: ${outcome.log}`)
  }

  function recordPullRequest(nextPr: PullRequest, options?: { syncWatched?: boolean }): void {
    const ts = now()
    const previousPr = pullRequestCache.get(nextPr.url)?.value
    pullRequestCache.set(nextPr.url, { at: ts, value: nextPr })
    trimCache(pullRequestCache)
    const prChanged = !previousPr || !sameJson(previousPr, nextPr)
    if (prChanged) {
      referenceChanged.emit(nextPr.url, { kind: 'pull', pullRequest: nextPr })
    }
    // Keep `/issues/<n>` aliases (used by markdown `#123` links) and their watchers in sync with PR updates.
    if (nextPr.provider !== 'gitlab') {
      const issueUrl = githubIssueUrl(nextPr.owner, nextPr.repo, nextPr.number)
      const existingIssue = issueCache.get(issueUrl)
      if (existingIssue || references.watchers(issueUrl).length > 0) {
        const issueLookup: IssueLookup = { kind: 'pull', pullRequest: nextPr }
        issueCache.set(issueUrl, { at: ts, value: issueLookup })
        trimCache(issueCache)
        if (!existingIssue || !sameJson(existingIssue.value, issueLookup)) {
          referenceChanged.emit(issueUrl, issueLookup)
        }
      }
    }
    if (prChanged && options?.syncWatched !== false) {
      syncWatchedPullRequestStates(nextPr)
    }
  }

  function invalidateBranchListFor(state: ProjectState): void {
    const github = state.status?.remote?.github
    if (!github) return
    branchListCache.delete(ghRepository(github).toLowerCase())
  }

  /**
   * What a poll found for `branch`, or the pull request opened from Kettu when the poll missed it:
   * GitHub may not list one that was just created, and a poll may have started before it was.
   */
  async function keepOpenedPullRequest(
    state: ProjectState,
    branch: string,
    found: PullRequest | null,
  ): Promise<PullRequest | null> {
    const url = state.openedPullRequests.get(branch)
    if (url === undefined || found?.url === url || (found && isLivePullRequest(found))) return found
    const opened = await viewPullRequestByUrl(exec, url, homedir())
    if (opened.ok) return opened.value
    const shown = state.pullRequest?.branch === branch ? state.pullRequest.value : null
    return shown ?? pullRequestCache.get(url)?.value ?? found
  }

  function showOpenedPullRequest(projectPath: string, branch: string, pr: PullRequest): void {
    const found = lookup(projectPath)
    if (!found) return
    const state = resolveState(found)
    state.openedPullRequests.set(branch, pr.url)
    invalidateBranchListFor(state)
    if (state.status?.head.branch === branch) applyCurrentPullRequest(state, branch, pr)
  }

  /**
   * The open pull request that kept `gh pr create` from opening `head` into `base`, or null when
   * the failure has another reason. GitHub is asked, so no wording of the failure is relied on.
   */
  async function blockingPullRequest(
    cwd: string,
    target: PullRequestTarget,
    base: string,
    failure: unknown,
  ): Promise<PullRequest | null> {
    const url = pullRequestUrlIn(messageOf(failure))
    const { repository } = target
    const outcome = url
      ? await viewPullRequestByUrl(exec, url, cwd)
      : await viewCurrentPullRequest(exec, cwd, [
          { repository, head: { kind: 'branch', name: target.head } },
        ])
    const pr = outcome.ok ? outcome.value : null
    return pr &&
      isLivePullRequest(pr) &&
      pr.base === base &&
      pr.head === target.branch &&
      sameGithubRepository(pr, repository)
      ? pr
      : null
  }

  function applyCurrentPullRequest(
    state: ProjectState,
    branch: string | null,
    value: PullRequest | null,
  ): void {
    state.pullRequest = { branch, value }
    announcePullRequest(state, value)
    if (value) recordPullRequest(value, { syncWatched: false })
  }

  function announcePullRequest(state: ProjectState, value: PullRequest | null): void {
    if (sameJson(state.announcedPullRequest, value)) return
    state.announcedPullRequest = value
    emitPullRequest(state, value)
  }

  // The previous branch's pull request must not show on the new branch while gh answers.
  function resetPullRequest(state: ProjectState): void {
    state.pullRequest = null
    announcePullRequest(state, null)
  }

  function setBranchPullRequests(state: ProjectState, map: Map<string, BranchPullRequest>): void {
    const changedWatched: string[] = []
    for (const branchPr of map.values()) {
      const ref = githubReferenceOf(branchPr.url)
      const issueUrl = ref ? githubIssueUrl(ref.owner, ref.repo, ref.number) : null
      const cachedPr =
        pullRequestCache.get(branchPr.url)?.value ??
        (issueUrl && issueCache.get(issueUrl)?.value.kind === 'pull'
          ? (issueCache.get(issueUrl)!.value as { kind: 'pull'; pullRequest: PullRequest })
              .pullRequest
          : undefined)
      if (!cachedPr) continue
      const stale =
        cachedPr.state !== branchPr.state ||
        (isLivePullRequest(cachedPr) && (cachedPr.checks.state === 'failing') !== branchPr.failing)
      if (!stale) continue
      if (references.watchers(branchPr.url).length > 0) changedWatched.push(branchPr.url)
      if (issueUrl && references.watchers(issueUrl).length > 0) changedWatched.push(issueUrl)
    }
    if (changedWatched.length > 0) references.refreshLive(changedWatched)
    if (sameJson([...state.branchPullRequests], [...map])) return
    state.branchPullRequests = map
    emitBranchPullRequests(state)
  }

  function clearPullRequests(state: ProjectState): void {
    resetPullRequest(state)
    if (state.branchPullRequests.size > 0) {
      state.branchPullRequests = EMPTY_BRANCH_PULL_REQUESTS
      emitBranchPullRequests(state)
    }
  }

  /** 按引用查询失败语义抛出结构化 HostError，并同步失效陈旧的 gh 工具探测状态。 */
  function throwReferenceFailure(kind: ReferenceErrorKind, message: string, url: string): never {
    if (kind === 'gh-missing') {
      if (currentTools?.gh.state === 'ready') {
        setTools({ ...currentTools, gh: { state: 'not-installed', version: null, account: null } })
      }
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (kind === 'gh-signed-out') {
      toolsTransient = true
      toolsProbedAt = 0
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    if (kind === 'not-found') {
      const ref = githubReferenceOf(url)
      const text = ref ? t('git.referenceNotFound', { number: String(ref.number) }) : message
      throw new HostError('not_found', text, { reason: 'not-found' })
    }
    if (kind === 'network') {
      throw new HostError('unavailable', message, { reason: 'network' })
    }
    throw new HostError('git_error', message, { reason: 'unreadable' })
  }

  async function loadPullRequest(url: string, fresh = false): Promise<PullRequest> {
    const tools = await getTools(fresh)
    if (tools.gh.state === 'not-installed') {
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (tools.gh.state === 'signed-out') {
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    const outcome = await viewPullRequestByUrl(exec, url, homedir())
    if (!outcome.ok) throwReferenceFailure(outcome.kind, outcome.message, url)
    recordPullRequest(outcome.value)
    return outcome.value
  }

  async function loadIssue(url: string, fresh = false): Promise<IssueLookup> {
    const tools = await getTools(fresh)
    if (tools.gh.state === 'not-installed') {
      throw new HostError('unavailable', t('git.ghMissing'), { reason: 'gh-missing' })
    }
    if (tools.gh.state === 'signed-out') {
      throw new HostError('auth_required', t('git.ghSignedOut'), { reason: 'gh-signed-out' })
    }
    const existing = issueCache.get(url)
    const refreshPull = fresh || existing !== undefined
    // Once GitHub identifies an issue number as a PR, re-reads can query the PR directly.
    if (existing?.value.kind === 'pull') {
      const pullRequest = await api.pullRequest(existing.value.pullRequest.url, refreshPull)
      const value: IssueLookup = { kind: 'pull', pullRequest }
      const previous = issueCache.get(url)?.value
      issueCache.set(url, { at: now(), value })
      trimCache(issueCache)
      if (!previous || !sameJson(previous, value)) referenceChanged.emit(url, value)
      return value
    }
    // A transferred issue is read again where it lives now, without looking up the move each time.
    const outcome = await viewIssueByUrl(exec, existing?.value.issue.url ?? url, homedir())
    if (!outcome.ok) throwReferenceFailure(outcome.kind, outcome.message, url)
    const value: IssueLookup =
      'pullRequestUrl' in outcome.value
        ? {
            kind: 'pull',
            pullRequest: await api.pullRequest(outcome.value.pullRequestUrl, refreshPull),
          }
        : { kind: 'issue', issue: outcome.value }
    const previous = issueCache.get(url)?.value
    issueCache.set(url, { at: now(), value })
    trimCache(issueCache)
    if (!previous || !sameJson(previous, value)) referenceChanged.emit(url, value)
    return value
  }

  async function loadStack(url: string, fresh = false): Promise<PullRequestStackLookup> {
    const tools = await getTools(fresh)
    let value: PullRequestStackLookup
    if (tools.gh.state === 'not-installed') {
      value = { kind: 'unavailable', reason: 'gh-missing' }
    } else if (tools.gh.state === 'signed-out') {
      value = { kind: 'unavailable', reason: 'gh-signed-out' }
    } else {
      value = await viewPullRequestStackByUrl(exec, url, homedir())
      if (toolsTransient && value.kind === 'unavailable' && value.reason === 'gh-signed-out') {
        toolsProbedAt = 0
      }
    }
    const previous = stackCache.get(url)?.value
    stackCache.set(url, { at: now(), value })
    trimCache(stackCache)
    if (!previous || !sameJson(previous, value)) referenceChanged.emit(url, value)
    return value
  }

  async function loadReferenceSearch(
    key: string,
    owner: string,
    repo: string,
    query: string,
  ): Promise<RepositoryReferenceSearchResult> {
    const tools = await getTools()
    let value: RepositoryReferenceSearchResult
    if (tools.gh.state === 'not-installed') {
      value = { kind: 'unavailable', reason: 'gh-missing' }
    } else if (tools.gh.state === 'signed-out') {
      value = { kind: 'unavailable', reason: 'gh-signed-out' }
    } else {
      value = await searchRepositoryReferences(exec, owner, repo, query, homedir())
      if (toolsTransient && value.kind === 'unavailable' && value.reason === 'gh-signed-out') {
        toolsProbedAt = 0
      }
    }
    referenceSearchCache.delete(key)
    referenceSearchCache.set(key, { at: now(), value })
    while (referenceSearchCache.size > REFERENCE_SEARCH_CACHE_SIZE) {
      const oldest = referenceSearchCache.keys().next().value
      if (oldest === undefined) break
      referenceSearchCache.delete(oldest)
    }
    return value
  }

  function trimCache(cache: Map<string, unknown>): void {
    while (cache.size > PULL_REQUEST_CACHE_SIZE) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function knownPullRequest(url: string): KnownPullRequest | null {
    const of = (pr: PullRequest): KnownPullRequest => ({
      state: pr.state,
      failing: isLivePullRequest(pr) && pr.checks.state === 'failing',
    })
    // 沿用“最新优先；时间戳相同时优先当前分支 PR -> 缓存 -> 分支列表”的优先级，避免中间数组与 Set 拷贝。
    let best: { at: number; known: KnownPullRequest } | null = null
    const consider = (at: number, known: KnownPullRequest): void => {
      if (best === null || at > best.at) {
        best = { at, known }
      }
    }
    const seen = new Set<ProjectState>()
    for (const raw of projects.values()) {
      const state = resolveState(raw)
      if (seen.has(state)) continue
      seen.add(state)
      const current = state.pullRequest?.value
      if (current?.url === url) consider(state.lastPollAt, of(current))
    }
    const cached = pullRequestCache.get(url)
    if (cached) consider(cached.at, of(cached.value))
    for (const state of seen) {
      for (const pr of state.branchPullRequests.values()) {
        if (pr.url === url) {
          consider(state.lastPollAt, { state: pr.state, failing: pr.failing })
        }
      }
    }
    const newest = best as { at: number; known: KnownPullRequest } | null
    const stale =
      newest !== null &&
      (newest.known.state === 'open' || newest.known.state === 'draft') &&
      now() - newest.at >= REFERENCE_REFRESH_MS
    if (newest !== null && !stale) return newest.known
    const missed = unreadablePullRequests.get(url)
    if (
      !disposed &&
      GITHUB_PULL_REQUEST_URL.test(url) &&
      currentTools?.gh.state !== 'not-installed' &&
      currentTools?.gh.state !== 'signed-out' &&
      pullRequestLoads.size < MAX_KNOWN_PR_BACKGROUND_LOADS &&
      !pullRequestLoads.has(url) &&
      (missed === undefined || now() - missed >= UNREADABLE_RETRY_MS)
    ) {
      api.pullRequest(url).then(
        () => unreadablePullRequests.delete(url),
        () => unreadablePullRequests.set(url, now()),
      )
    }
    return newest?.known ?? null
  }

  async function loadAvatarUrl(login: string): Promise<string | null> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
    const outcome = await viewAvatarUrl(exec, login, homedir())
    if (!outcome.ok) throw new Error(outcome.message)
    avatarUrls.set(login, outcome.value)
    while (avatarUrls.size > AVATAR_URL_CACHE_SIZE) {
      const oldest = avatarUrls.keys().next().value
      if (oldest === undefined) break
      avatarUrls.delete(oldest)
    }
    return outcome.value
  }

  // Fetch

  function fetchProject(
    state: ProjectState,
    projectPath = state.projectPath,
  ): Promise<GitOperation> {
    const active = resolveState(state)
    if (active.operation) return Promise.reject(busy())
    active.fetching ??= track(runFetch(active)).finally(() => {
      active.fetching = null
    })
    return active.fetching.then((operation) => ({
      ...operation,
      status: statusFor(operation.status, projectPath),
    }))
  }

  async function runFetch(state: ProjectState): Promise<GitOperation> {
    const active = resolveState(state)
    const result = await exec('git', ['fetch', '--prune'], {
      cwd: active.projectPath,
      timeoutMs: FETCH_TIMEOUT_MS,
    })
    bumpRefsEpoch(active)
    if (result.failure !== null || result.code !== 0) {
      throw new Error(
        result.failure === 'timeout'
          ? `git fetch timed out after ${FETCH_TIMEOUT_MS / 1000} s`
          : result.stderr.trim() || failureText(result),
      )
    }
    return { status: (await invalidateRefresh(active)).status, log: logOf(result) }
  }

  // Writes

  function busy(): HostError {
    return new HostError('busy', t('git.busy'))
  }

  /** Runs one write at a time per repository, then refreshes and returns the status with its value. */
  function lockedOnState<T>(
    state: ProjectState,
    projectPath: string,
    run: (status: GitStatus, current: ProjectState) => Promise<T>,
  ): Promise<{ status: GitStatus; value: T }> {
    const active = resolveState(state)
    if (active.operation || active.fetching) return Promise.reject(busy())
    const work = (async (): Promise<{ status: GitStatus; value: T }> => {
      const before = (await invalidateRefresh(active)).status
      const current = resolveState(active)
      try {
        const value = await run(before, current)
        bumpRefsEpoch(current)
        bumpWorktreeEpoch(current)
        const after = await invalidateRefresh(current)
        const settled = resolveState(current)
        if (isLive(settled)) background(requestPoll(settled, true))
        return { status: statusFor(after.status, projectPath), value }
      } catch (error) {
        // What the failure left behind, such as a half-made remote, shows at once.
        bumpRefsEpoch(current)
        bumpWorktreeEpoch(current)
        refreshInBackground(current)
        throw error
      } finally {
        // Released before the caller hears back, so its next request is not refused.
        active.operation = null
        resolveState(active).operation = null
      }
    })()
    // The caller handles the rejection; the lock only needs to know that one is running.
    active.operation = track(work).then(
      () => undefined,
      () => undefined,
    )
    return work
  }

  function locked<T>(
    projectPath: string,
    run: (status: GitStatus, current: ProjectState) => Promise<T>,
  ): Promise<{ status: GitStatus; value: T }> {
    let initial: ProjectState
    let key: string
    try {
      initial = projectFor(projectPath)
      key = projectKey(projectPath)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    if (!needsRootVerification(initial, key)) {
      return lockedOnState(initial, projectPath, run)
    }
    return verifyAliasRoot(initial, projectPath, key).then((verified) =>
      lockedOnState(verified, projectPath, run),
    )
  }

  function exclusive(
    projectPath: string,
    run: (status: GitStatus, current: ProjectState) => Promise<string>,
  ): Promise<GitOperation> {
    return locked(projectPath, run).then(({ status, value }) => ({ status, log: value }))
  }

  /** Refuses what the interface never offers: a detached or unborn head, a merge in progress. */
  function checkBranch(status: GitStatus): string {
    if (!status.repo) throw new Error(t('git.notRepository'))
    if (status.operation) throw new Error(t('git.operationInProgress'))
    if (status.head.detached || status.head.branch === null) throw new Error(t('git.noBranch'))
    return status.head.branch
  }

  /** Refuses to touch the working tree while a merge, a rebase or a conflict is unfinished. */
  function checkWorkingTree(status: GitStatus): string {
    if (!status.repo) throw new Error(t('git.notRepository'))
    if (status.operation) throw new Error(t('git.operationInProgress'))
    if (status.changes.conflicted > 0) throw new Error(t('git.conflicts'))
    return status.repo.root
  }

  /**
   * The current changes `targets` name (by path or `{ path, status }`), as the host reads them now;
   * refuses a missing/stale entry, an ambiguous path matching multiple records, a conflicted file,
   * a nested repository, and a submodule.
   */
  async function selectChanges(
    status: GitStatus,
    targets: readonly ChangeTarget[],
    options?: { lineCounts?: boolean },
  ): Promise<{
    files: ChangedFile[]
    stagedDeletedWithUntracked: Set<string>
    stagedDeletedUntrackedCandidates: Map<string, string[]>
  }> {
    const {
      files: changes,
      submodules,
      stagedDeletedWithUntracked,
      stagedDeletedUntrackedCandidates,
    } = await readChanges(exec, status.projectPath, status.head.oid === null, {
      limit: null,
      lineCounts: options?.lineCounts ?? false,
      repoRoot: status.repo?.root,
    })
    return {
      files: resolveChangeTargets(changes, submodules, targets),
      stagedDeletedWithUntracked,
      stagedDeletedUntrackedCandidates,
    }
  }

  /** The status's push target, or why there is none, as the interface says it. */
  function pushTarget(status: GitStatus): Extract<PushTarget, { kind: 'remote' }> {
    const to = status.push
    switch (to?.kind) {
      case 'remote':
        return to
      case 'localUpstream':
        throw new Error(t('git.localUpstream'))
      case 'otherName':
        throw new Error(t('git.otherName', { upstream: to.upstream }))
      case 'unknownRemote':
        throw new Error(t('git.unknownRemote'))
      default:
        throw new Error(t('git.noRemote'))
    }
  }

  async function requireGh(): Promise<void> {
    const tools = await getTools()
    if (tools.gh.state === 'not-installed') throw new Error(t('git.ghMissing'))
    if (tools.gh.state === 'signed-out') throw new Error(t('git.ghSignedOut'))
  }

  const merges = new Map<string, { request: MergeRequest; result: Promise<PullRequest> }>()

  function sameMerge(a: MergeRequest, b: MergeRequest): boolean {
    return a.headOid === b.headOid && a.base === b.base && a.method === b.method
  }

  /** The checked out branch's pull request, which must be the one at `url`. */
  async function mergeTarget(
    projectPath: string,
    url: string,
  ): Promise<{ branch: string; cwd: string; target: MergeTarget }> {
    const pr = await api.currentPullRequest(projectPath)
    const found = lookup(projectPath)
    const status = found ? resolveState(found).status : null
    const branch = status?.head.branch ?? null
    const gitlab = pr?.provider === 'gitlab' ? (status?.remote?.gitlab ?? null) : null
    if (
      !pr ||
      pr.url !== url ||
      !status?.repo ||
      branch === null ||
      (pr.provider === 'gitlab' && !gitlab)
    ) {
      const data: MergeFailure = { reason: 'stale' }
      throw new HostError('conflict', t('git.merge.stale'), data)
    }
    if (!gitlab) await requireGh()
    return { branch, cwd: status.repo.root, target: { pr, gitlab, env: env ?? {} } }
  }

  /** Shows `pr` as `branch`'s, unless another branch or pull request took its place meanwhile. */
  function showMergeState(projectPath: string, branch: string, pr: PullRequest): void {
    const found = lookup(projectPath)
    if (!found || disposed) return
    const state = resolveState(found)
    const shown = state.pullRequest
    if (
      state.status?.head.branch !== branch ||
      shown?.branch !== branch ||
      shown.value?.url !== pr.url
    ) {
      recordPullRequest(pr)
      return
    }
    applyCurrentPullRequest(state, branch, pr)
    syncWatchedPullRequestStates(pr)
  }

  /**
   * Brings in the branch merged into, which tells a worktree's removal that its work is safe.
   * Nothing is pruned: the merged branch keeps its upstream, which its card goes by.
   */
  async function fetchMergedBase(state: ProjectState, pr: PullRequest): Promise<void> {
    const remote = state.status?.remote
    const own = remote?.github ?? null
    const same =
      pr.provider === 'gitlab'
        ? !!remote?.gitlab && isProjectOf(remote.gitlab, pr)
        : own !== null && sameGithubRepository(own, pr)
    if (!remote || !same || state.operation || state.fetching) return
    await exec('git', ['fetch', '--no-tags', remote.name, `refs/heads/${pr.base}`], {
      cwd: state.projectPath,
      timeoutMs: FETCH_TIMEOUT_MS,
    })
    bumpRefsEpoch(state)
    await invalidateRefresh(state)
  }

  async function runMerge(projectPath: string, request: MergeRequest): Promise<PullRequest> {
    const { branch, cwd, target } = await mergeTarget(projectPath, request.url)
    const outcome = await mergePullRequest(exec, cwd, target, request, recheckMs)
    if (outcome.pr) showMergeState(projectPath, branch, outcome.pr)
    if (!outcome.ok) throw outcome.error
    const found = lookup(projectPath)
    if (found) {
      const state = resolveState(found)
      invalidateBranchListFor(state)
      background(fetchMergedBase(state, outcome.pr))
      if (isLive(state)) background(requestPoll(state, true))
    }
    return outcome.pr
  }

  async function knownStatus(state: ProjectState): Promise<GitStatus> {
    const active = resolveState(state)
    return active.status ?? (await joinRefresh(active)).status
  }

  async function runBackgroundFetch(): Promise<void> {
    if (backgroundFetching) return
    backgroundFetching = true
    try {
      for (const state of uniqueStates()) {
        if (disposed || !isLive(state) || !state.status?.remote || state.operation) continue
        try {
          await fetchProject(state)
          logChange(state, 'fetch', 'info', null)
        } catch (error) {
          logChange(state, 'fetch', 'info', `Background fetch failed: ${messageOf(error)}`)
        }
      }
    } finally {
      backgroundFetching = false
    }
  }

  // Tool calls

  const callKey = (sessionId: string, toolCallId: string): string => `${sessionId}\0${toolCallId}`

  function pruneCalls(state: ProjectState): void {
    const cutoff = now() - STALE_CALL_MS
    for (const [key, call] of state.calls) {
      if (call.startedAt < cutoff) state.calls.delete(key)
    }
  }

  async function handleToolEnd(
    projectPath: string,
    state: ProjectState,
    call: ToolCall | undefined,
    sessionId: string,
    outcome: ToolCallOutcome,
  ): Promise<void> {
    const initial = await resolveProject(projectPath).catch(() => resolveState(state))
    clearEditRefreshTimer(initial)
    const knownNoPullRequest =
      initial.pullRequest?.value === null ? initial.pullRequest.branch : undefined
    bumpWorktreeEpoch(initial)
    const after = await invalidateRefresh(initial)
    const active = resolveState(initial)
    if (disposed || !call?.before || call.contested) return

    // Parallel calls of one session share the baseline so a change is reported once.
    const prior = active.baseline
    const before = prior && prior.seq > call.before.seq ? prior : call.before
    if (!prior || after.seq > prior.seq) active.baseline = after
    if (after.seq <= before.seq) return

    let newCommits: Awaited<ReturnType<typeof listNewCommits>> = []
    const to = after.status.head.oid
    if (to !== null && to !== before.status.head.oid) {
      try {
        newCommits = await listNewCommits(
          exec,
          active.projectPath,
          before.status.head.oid,
          to,
          Math.floor(call.startedAt / 1000),
        )
      } catch (error) {
        logChange(active, 'commits', 'warn', `Could not list new commits: ${messageOf(error)}`)
      }
    }

    const events = computeGitEvents({
      before: before.status,
      after: after.status,
      newCommits,
      output: outcome.output,
      tool: {
        toolKind: outcome.toolKind,
        status: outcome.status,
        title: outcome.title,
        rawInput: outcome.rawInput,
      },
    })
    const fresh = events.filter((event) => {
      if (event.event !== 'pull_request') return true
      if (active.reportedPullRequests.has(event.url)) return false
      active.reportedPullRequests.add(event.url)
      return true
    })
    if (fresh.length > 0 && !disposed) sessionEvents.emit(sessionId, fresh)

    if (fresh.some((e) => e.event === 'push')) {
      invalidateBranchListFor(active)
      references.refreshLive()
    }

    // A pull request opened some other way shows up only once gh has been asked.
    const branch = after.status.head.branch
    if (branch !== null && knownNoPullRequest === branch && fresh.some((e) => e.event === 'push')) {
      await requestPoll(active, true)
      const settled = resolveState(active)
      const opened = settled.pullRequest
      if (
        !disposed &&
        opened?.branch === branch &&
        opened.value &&
        !settled.reportedPullRequests.has(opened.value.url)
      ) {
        settled.reportedPullRequests.add(opened.value.url)
        sessionEvents.emit(sessionId, [
          { kind: 'git', event: 'pull_request', url: opened.value.url },
        ])
      }
    }
  }

  const api: GitServiceApi = {
    async status(projectPath) {
      const state = await resolveProject(projectPath)
      const active = resolveState(state)
      if (isStatusFresh(active)) {
        if (isLive(active)) background(requestPoll(active, false))
        return statusFor(active.status!, projectPath)
      }
      const snapshot = await joinRefresh(active)
      const settled = resolveState(active)
      if (isLive(settled)) background(requestPoll(settled, false))
      return statusFor(snapshot.status, projectPath)
    },

    retain(projectPath, subscriberId) {
      try {
        const state = projectFor(projectPath)
        const wasLive = isLive(state)
        state.retainers.add(retainerKey(subscriberId, projectPath))
        if (!wasLive) goLive(state)
      } catch (error) {
        log('warn', `Could not retain ${projectPath}: ${messageOf(error)}`)
      }
    },

    release(projectPath, subscriberId) {
      const state = lookup(projectPath)
      if (!state) return
      let key: string
      try {
        key = retainerKey(subscriberId, projectPath)
      } catch {
        return
      }
      if (!state.retainers.delete(key)) return
      if (state.retainers.size === 0) stopLive(state)
    },

    watchReferences(subscriberId, urls, boardUrls = [], options) {
      if (disposed) return
      const filterUrls = (list: readonly string[]) =>
        list.filter(
          (url) =>
            GITHUB_PULL_REQUEST_URL.test(url) ||
            GITHUB_ISSUE_URL.test(url) ||
            GITHUB_STACK_URL.test(url),
        )
      references.watch(subscriberId, filterUrls(urls), filterUrls(boardUrls), options)
    },

    async fetchAutoFixContext(projectPath, pr): Promise<AutoFixContext> {
      const cwd = (await resolveProject(projectPath)).projectPath
      const failingRuns = pr.checks.runs
        .filter((run) => run.outcome === 'failed')
        .slice(0, AUTOFIX_MAX_FAILED_LOG_RUNS)

      const [reviewContext, ...failedCheckLogs] = await Promise.all([
        fetchPullRequestReviewContext(exec, cwd, pr.owner, pr.repo, pr.number),
        ...failingRuns.map((run) =>
          fetchFailedRunLog(exec, cwd, pr.owner, pr.repo, run.name, run.url),
        ),
      ])

      return {
        prUrl: pr.url,
        ...(reviewContext?.isCrossRepository || pr.crossRepository
          ? { isCrossRepository: true }
          : {}),
        reviewContextLoaded: reviewContext !== null,
        headOid: reviewContext?.headOid ?? pr.headOid ?? null,
        latestReviews: reviewContext?.latestReviews ?? [],
        reviewThreads: reviewContext?.reviewThreads ?? [],
        issueComments: reviewContext?.issueComments ?? [],
        failedCheckLogs,
        collectedAt: now(),
      }
    },

    watchAutoFixPullRequest(url, projectPath, watchOptions) {
      if (disposed || !GITHUB_PULL_REQUEST_URL.test(url)) return
      const existing = autoFixWatches.get(url)
      if (existing) {
        existing.projectPath = projectPath
        existing.failures = 0
        if (watchOptions?.resetDelay) {
          existing.resetRequested = true
          if (!existing.inflight) {
            existing.resetRequested = false
            clearAutoFixTimer(existing)
            scheduleAutoFixWatch(url, AUTOFIX_POLL_MIN_MS)
          }
          return
        }
        if (existing.timer === null && !existing.inflight) {
          scheduleAutoFixWatch(url, AUTOFIX_POLL_MIN_MS)
        }
        return
      }
      autoFixWatches.set(url, {
        projectPath,
        timer: null,
        inflight: false,
        failures: 0,
        resetRequested: false,
      })
      scheduleAutoFixWatch(url, AUTOFIX_POLL_MIN_MS)
    },

    unwatchAutoFixPullRequest(url) {
      const entry = autoFixWatches.get(url)
      if (!entry) return
      clearAutoFixTimer(entry)
      autoFixWatches.delete(url)
    },

    setAutoFixWatches(watches) {
      const nextUrls = new Set<string>()
      for (const item of watches) {
        if (!GITHUB_PULL_REQUEST_URL.test(item.url)) continue
        nextUrls.add(item.url)
        api.watchAutoFixPullRequest(item.url, item.projectPath)
      }
      for (const url of [...autoFixWatches.keys()]) {
        if (!nextUrls.has(url)) api.unwatchAutoFixPullRequest(url)
      }
    },

    onAutoFixPullRequest: autoFixPullRequestChanged.on,

    cachedPullRequest(url) {
      if (disposed || !GITHUB_PULL_REQUEST_URL.test(url)) return null
      return pullRequestCache.get(url)?.value ?? null
    },

    referenceWatchers: references.watchers,

    releaseAll(subscriberId) {
      references.release(subscriberId)
      const prefix = `${subscriberId}\0`
      for (const state of uniqueStates()) {
        let removed = false
        for (const retainer of [...state.retainers]) {
          if (retainer.startsWith(prefix)) {
            state.retainers.delete(retainer)
            removed = true
          }
        }
        if (removed && state.retainers.size === 0) stopLive(state)
      }
    },

    fetch(projectPath) {
      let initial: ProjectState
      let key: string
      try {
        initial = projectFor(projectPath)
        key = projectKey(projectPath)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      if (!needsRootVerification(initial, key)) {
        return fetchProject(initial, projectPath)
      }
      return verifyAliasRoot(initial, projectPath, key).then((verified) =>
        fetchProject(verified, projectPath),
      )
    },

    pull(projectPath) {
      return exclusive(projectPath, (status, current) => {
        checkBranch(status)
        if (!status.upstream) throw new Error(t('git.noUpstream'))
        if (status.upstream.ahead > 0 && status.upstream.behind > 0) {
          throw new Error(t('git.diverged', { upstream: status.upstream.name }))
        }
        const source =
          current.inferredUpstream &&
          status.upstream.name ===
            `${current.inferredUpstream.remote}/${current.inferredUpstream.branch}`
            ? { remote: current.inferredUpstream.remote, branch: current.inferredUpstream.branch }
            : null
        return pull(exec, status.projectPath, source)
      })
    },

    push(projectPath, expected) {
      return exclusive(projectPath, (status) => {
        const branch = checkBranch(status)
        const to = pushTarget(status)
        if (to.remote !== expected.remote || to.branch !== expected.branch) {
          throw new Error(t('git.pushTargetChanged', { target: `${to.remote}/${to.branch}` }))
        }
        // Behind matters only when the push goes to the upstream itself.
        const upstream = status.upstream
        if (upstream && upstream.name === `${to.remote}/${to.branch}` && upstream.behind > 0) {
          throw new Error(
            t(upstream.ahead > 0 ? 'git.diverged' : 'git.pullFirst', { upstream: upstream.name }),
          )
        }
        return push(exec, status.projectPath, branch, { ...to, tags: expected.tags })
      })
    },

    async pushTags(projectPath, remote, remoteBranch) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      if (
        !status.repo ||
        status.head.detached ||
        status.head.branch === null ||
        status.head.oid === null
      ) {
        return []
      }
      const remotes = await readRemotes(exec, status.projectPath)
      if (!remotes.some((known) => known.name === remote)) {
        return []
      }
      return readUnpushedTags(exec, status.projectPath, {
        branch: status.head.branch,
        remote,
        remoteBranch: remoteBranch ?? status.head.branch,
        onRemoteError: (message) =>
          log(
            'warn',
            `${status.projectPath}: ls-remote tags check failed for ${remote}: ${message}`,
          ),
      })
    },

    publish(projectPath, name, visibility) {
      return exclusive(projectPath, async (status) => {
        checkBranch(status)
        if (status.push?.kind !== 'noRemote') throw new Error(t('git.remoteExists'))
        await requireGh()
        return publishRepository(exec, status.repo!.root, name, visibility)
      })
    },

    switchBranch(projectPath, branch, create, options) {
      return exclusive(projectPath, async (status) => {
        const root = checkWorkingTree(status)
        const unborn = status.head.oid === null
        const hasUntracked = status.changes.untracked > 0
        const hasChanges =
          status.changes.staged + status.changes.unstaged + status.changes.untracked > 0
        const outcome = await executeSwitchBranch(exec, root, {
          branch,
          create,
          ...(options ?? {}),
          hasChanges,
          hasUntracked,
          unborn,
          readChanges: () => readChanges(exec, root, unborn).then((res) => res.files),
        })
        return outcome.log
      })
    },

    createBranchWorktree(projectPath, params) {
      return locked(projectPath, async (status) => {
        const root = checkWorkingTree(status)
        const unborn = status.head.oid === null
        const hasUntracked = status.changes.untracked > 0
        const hasChanges =
          status.changes.staged + status.changes.unstaged + status.changes.untracked > 0
        const base =
          params.from !== undefined
            ? await resolveCommitOid(exec, root, params.from)
            : !status.head.detached && status.head.branch
              ? status.head.branch
              : 'HEAD'
        return createBranchInWorktree(exec, root, {
          branch: params.branch,
          bringChanges: params.bringChanges ?? false,
          hasChanges,
          hasUntracked,
          unborn,
          ...(params.stashMessage !== undefined ? { stashMessage: params.stashMessage } : {}),
          createWorktree: (branch) => params.createWorktree(root, branch, base),
        })
      }).then(({ status, value }) => ({ status, ...value }))
    },

    publishBranch(projectPath, remote, tags) {
      return exclusive(projectPath, async (status) => {
        const branch = checkBranch(status)
        if (status.upstream) {
          throw new Error(t('git.alreadyPublished', { upstream: status.upstream.name }))
        }
        const remotes = await readRemotes(exec, status.projectPath)
        if (!remotes.some((known) => known.name === remote)) {
          throw new Error(t('git.remoteNotFound', { remote }))
        }
        return push(exec, status.projectPath, branch, {
          remote,
          branch,
          setUpstream: true,
          tags,
        })
      })
    },

    commitChanges(projectPath, message, paths) {
      return exclusive(projectPath, async (status) => {
        const root = checkWorkingTree(status)
        const { files } = await selectChanges(status, paths)
        return commitFiles(exec, root, message, files)
      })
    },

    init: (projectPath) => exclusive(projectPath, (status) => initRepository(exec, status)),

    discardChanges(projectPath, targets) {
      return exclusive(projectPath, async (status) => {
        const root = checkWorkingTree(status)
        const { files, stagedDeletedWithUntracked, stagedDeletedUntrackedCandidates } =
          await selectChanges(status, targets)
        return discardFiles(exec, root, files, {
          stagedDeletedWithUntracked,
          stagedDeletedUntrackedCandidates,
        })
      })
    },

    async stashes(projectPath) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      if (!status.repo) return []
      const root = status.repo.root
      return dedupeInFlight(active.stashesLoads, root, () => readStashes(exec, root))
    },

    stashPush(projectPath, options = {}) {
      return exclusive(projectPath, (status) => {
        const root = checkWorkingTree(status)
        if (status.head.oid === null) throw new Error(t('git.stashNoCommits'))
        return stashPush(exec, root, options)
      })
    },

    stashApply(projectPath, ref, oid) {
      return exclusive(projectPath, (status) => {
        const root = checkWorkingTree(status)
        return stashApply(exec, root, ref, oid)
      })
    },

    stashPop(projectPath, ref, oid) {
      return exclusive(projectPath, (status) => {
        const root = checkWorkingTree(status)
        return stashPop(exec, root, ref, oid)
      })
    },

    stashDrop(projectPath, ref, oid) {
      return exclusive(projectPath, (status) => {
        if (!status.repo) throw new Error(t('git.notRepository'))
        return stashDrop(exec, status.repo.root, ref, oid)
      })
    },

    ...createCommitActions({
      exec,
      locked,
      exclusive,
      checkWorkingTree,
      readRepo: async (projectPath) => {
        const status = await knownStatus(await resolveProject(projectPath))
        if (!status.repo) throw new Error(t('git.notRepository'))
        return status.repo.root
      },
    }),

    async createPullRequest(projectPath, draft) {
      const { value } = await locked(projectPath, async (status) => {
        await requireGh()
        const branch = checkBranch(status)
        const to = status.push
        const target = pullRequestTargetOf(status)
        if (!target || to?.kind !== 'remote' || to.setUpstream) {
          throw new Error(t('git.notOnGithub'))
        }
        if (!target.crossRepository && target.branch === draft.base) {
          throw new Error(t('git.sameBranch'))
        }
        const cwd = status.repo!.root
        try {
          const { url } = await createPullRequest(exec, cwd, {
            ...draft,
            repo: ghRepository(target.repository),
            head: target.head,
          })
          return { url, head: target.branch, branch, existing: null }
        } catch (error) {
          const existing = await blockingPullRequest(cwd, target, draft.base, error)
          if (!existing) throw error
          return { url: existing.url, head: target.branch, branch, existing }
        }
      })
      if (value.existing) {
        recordPullRequest(value.existing)
        showOpenedPullRequest(projectPath, value.branch, value.existing)
        return { ...value.existing, existing: true }
      }
      try {
        const pr = await api.pullRequest(value.url)
        showOpenedPullRequest(projectPath, value.branch, pr)
        return pr
      } catch (error) {
        // The pull request exists; only its details are missing until the next poll.
        const current = lookup(projectPath)
        if (current) {
          logChange(current, 'gh pr view', 'warn', `gh pr view failed: ${messageOf(error)}`)
        } else {
          log('warn', `${projectPath}: gh pr view failed: ${messageOf(error)}`)
        }
        const pr = createdPullRequest(value.url, value.head, draft, now())
        showOpenedPullRequest(projectPath, value.branch, pr)
        return pr
      }
    },

    async mergeOptions(projectPath, url) {
      const { branch, cwd, target } = await mergeTarget(projectPath, url)
      const { pr, options } = await readMergeSnapshot(exec, cwd, target, recheckMs)
      showMergeState(projectPath, branch, pr)
      return options
    },

    mergePullRequest(projectPath, request) {
      const running = merges.get(request.url)
      if (running) {
        return sameMerge(running.request, request)
          ? running.result
          : Promise.reject(new HostError('busy', t('git.merge.running')))
      }
      const result = track(runMerge(projectPath, request)).finally(() => {
        merges.delete(request.url)
      })
      merges.set(request.url, { request, result })
      return result
    },

    async commit(projectPath, oid) {
      const state = await resolveProject(projectPath)
      await knownStatus(state)
      const active = resolveState(state)
      const immutableKey = HEX_40_RE.test(oid) ? oid.toLowerCase() : null
      if (immutableKey !== null) {
        const cached = lruGet(active.commitCache, immutableKey)
        if (cached) return cached
      }
      const loadKey = immutableKey ?? `ref:${active.refsEpoch}:${oid}`
      return dedupeInFlight(active.commitLoads, loadKey, async () => {
        const details = await readCommitDetails(exec, active.projectPath, oid)
        if (immutableKey !== null) {
          lruSet(active.commitCache, immutableKey, details, COMMIT_CACHE_SIZE)
        }
        return details
      })
    },

    async changes(projectPath) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      if (!status.repo) return []
      const { seq, fingerprint, refsEpoch, worktreeEpoch } = active
      const cached = active.changesCache
      if (
        active.watcher?.alive === true &&
        cached &&
        cached.seq === seq &&
        cached.fingerprint === fingerprint &&
        cached.refsEpoch === refsEpoch &&
        cached.worktreeEpoch === worktreeEpoch &&
        now() - cached.at < statusFreshMs(active.lastStatusDurationMs)
      ) {
        return cached.files
      }
      const loadKey = `${seq}\0${fingerprint}\0${refsEpoch}\0${worktreeEpoch}`
      return dedupeInFlight(active.changesLoads, loadKey, async () => {
        const files = (
          await readChanges(exec, active.projectPath, status.head.oid === null, {
            repoRoot: status.repo?.root,
          })
        ).files
        if (
          active.seq === seq &&
          active.fingerprint === fingerprint &&
          active.refsEpoch === refsEpoch &&
          active.worktreeEpoch === worktreeEpoch
        ) {
          active.changesCache = {
            seq,
            fingerprint,
            refsEpoch,
            worktreeEpoch,
            at: now(),
            files,
          }
        }
        return files
      })
    },

    async commitContext(projectPath, paths) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const { files } = await selectChanges(status, paths, { lineCounts: true })
      await assertRenameOldPathsSafe(status.repo.root, files, 'commit')
      return readCommitContext(exec, status.repo.root, files, status.head.oid === null)
    },

    async pullRequestContext(projectPath, base, options) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      if (!status.repo || status.head.oid === null) throw new Error(t('git.notRepository'))
      const baseRef = await resolvePullRequestBaseRef(exec, status.repo.root, {
        base,
        defaultBranch: status.defaultBranch,
        remoteBase: status.base?.name ?? null,
        ...options,
      })
      return readPullRequestContext(exec, status.repo.root, {
        branch: status.head.branch ?? status.head.oid.slice(0, 7),
        base,
        baseRef,
      })
    },

    async incoming(projectPath, from) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      const inferred =
        active.inferredUpstream &&
        status.upstream?.name ===
          `${active.inferredUpstream.remote}/${active.inferredUpstream.branch}`
          ? active.inferredUpstream.oid
          : null
      const ref = from === 'upstream' ? (inferred ?? status.upstream?.name) : status.base?.name
      if (!status.repo || !ref || status.head.oid === null) return []
      const epoch = active.refsEpoch
      const entryKey = `${from}\0${ref}\0${status.head.oid}`
      if (active.watcher?.alive === true && active.incomingCache.refsEpoch === epoch) {
        const cached = active.incomingCache.entries.get(entryKey)
        if (cached) return cached
      }
      return dedupeInFlight(active.incomingLoads, `${epoch}\0${entryKey}`, async () => {
        const commits = await readIncoming(exec, active.projectPath, ref)
        if (active.refsEpoch === epoch) {
          if (active.incomingCache.refsEpoch !== epoch) {
            active.incomingCache.entries.clear()
            active.incomingCache.refsEpoch = epoch
          }
          active.incomingCache.entries.set(entryKey, commits)
        }
        return commits
      })
    },

    async repositoryRoot(projectPath) {
      return (await knownStatus(await resolveProject(projectPath))).repo?.root ?? null
    },

    async fileDiff(projectPath, path, oldPath, ref, choiceOf, toWorkingTree = false) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const unborn = status.head.oid === null
      const choice =
        (await choiceOf?.(
          (process.platform === 'win32' ? win32 : posix).join(status.repo.root, path),
        )) ?? NO_CHOICE
      const chosen = `${choice.file ?? ''}\0${choice.project ?? ''}`
      if (ref !== null && !toWorkingTree) {
        const immutable = HEX_40_RE.test(ref)
        const cacheKey = immutable
          ? `${ref.toLowerCase()}\0${path}\0${oldPath ?? ''}\0${chosen}`
          : `ref:${active.refsEpoch}\0${ref}\0${path}\0${oldPath ?? ''}\0${chosen}`
        if (immutable || active.watcher?.alive === true) {
          const cached = lruGet(active.fileDiffCache, cacheKey)
          if (cached) return cached
        }
        return dedupeInFlight(active.fileDiffLoads, cacheKey, async () => {
          const diff = await readFileDiff(
            exec,
            status.repo!.root,
            path,
            oldPath,
            ref,
            unborn,
            choice,
          )
          if (immutable || active.watcher?.alive === true) {
            lruSet(active.fileDiffCache, cacheKey, diff, FILE_DIFF_CACHE_SIZE)
          }
          return diff
        })
      }
      const loadKey = `wt:${active.seq}\0${active.worktreeEpoch}\0${ref ?? ''}\0${path}\0${oldPath ?? ''}\0${chosen}`
      return dedupeInFlight(active.fileDiffLoads, loadKey, () =>
        readFileDiff(exec, status.repo!.root, path, oldPath, ref, unborn, choice, toWorkingTree),
      )
    },

    async diffImages(projectPath, path, oldPath, ref, toWorkingTree = false) {
      const status = await knownStatus(await resolveProject(projectPath))
      if (!status.repo) throw new Error(t('git.notRepository'))
      return readDiffImages(
        exec,
        status.repo.root,
        path,
        oldPath,
        ref,
        status.head.oid === null,
        toWorkingTree,
      )
    },

    async branches(projectPath) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const epoch = active.refsEpoch
      if (
        active.watcher?.alive === true &&
        active.branchesCache &&
        active.branchesCache.refsEpoch === epoch &&
        active.cache.config !== null &&
        active.branchesCache.configSignature === active.cache.config.signature
      ) {
        return active.branchesCache.value
      }
      return dedupeInFlight(active.branchesLoads, `branches:${epoch}`, async () => {
        const readRemotesFromCache = async (): Promise<{
          remotes: GitRemote[]
          configSignature: string
        }> => {
          const gitlabOptions = await getGitlabOptions()
          if (active.cache.repo) {
            const cfg = await readCachedConfig(
              { projectPath: status.repo!.root, exec, cache: active.cache },
              active.cache.repo,
            )
            return {
              remotes: remotesFromConfigEntries(cfg.entries, gitlabOptions),
              configSignature: cfg.signature,
            }
          }
          const remotes = await readRemotes(exec, status.repo!.root, gitlabOptions)
          return { remotes, configSignature: active.cache.config?.signature ?? '' }
        }
        const defaultBaseRef =
          status.remote && status.defaultBranch
            ? `refs/remotes/${status.remote.name}/${status.defaultBranch}`
            : null
        const [branches, remoteBranches, remotesRead] = await Promise.all([
          readBranches(exec, status.repo!.root, {
            defaultBranch: status.defaultBranch,
            defaultBaseRef,
          }),
          readRemoteBranches(exec, status.repo!.root),
          readRemotesFromCache(),
        ])
        const value: BranchList = { branches, remoteBranches, remotes: remotesRead.remotes }
        if (active.refsEpoch === epoch) {
          active.branchesCache = {
            refsEpoch: epoch,
            configSignature: remotesRead.configSignature,
            value,
          }
        }
        return value
      })
    },

    async graph(projectPath, options) {
      const state = await resolveProject(projectPath)
      const status = await knownStatus(state)
      const active = resolveState(state)
      if (!status.repo) throw new Error(t('git.notRepository'))
      const normalized = normalizeBranchGraphOptions(options)
      const pageKey = `${normalized.limit}:${normalized.skip}:${normalized.head ? 'head' : 'all'}`
      const epoch = active.refsEpoch
      if (active.watcher?.alive === true && active.graphCache.refsEpoch === epoch) {
        const cached = lruGet(active.graphCache.pages, pageKey)
        if (cached) return cached
      }
      return dedupeInFlight(active.graphLoads, `${epoch}:${pageKey}`, async () => {
        const repoRoot = status.repo!.root
        const cachedRefs =
          active.watcher?.alive === true && active.graphCache.refsEpoch === epoch
            ? active.graphCache.refs
            : null
        const refs =
          cachedRefs ??
          (await dedupeInFlight(active.graphRefsLoads, String(epoch), async () => {
            const snapshot = await readBranchGraphRefs(exec, repoRoot)
            if (active.refsEpoch === epoch) {
              if (active.graphCache.refsEpoch !== epoch) {
                active.graphCache.pages.clear()
                active.graphCache.refsEpoch = epoch
              }
              active.graphCache.refs = snapshot
            }
            return snapshot
          }))
        const page = await readBranchGraph(exec, repoRoot, normalized, refs)
        if (active.refsEpoch === epoch) {
          if (active.graphCache.refsEpoch !== epoch) {
            active.graphCache.pages.clear()
            active.graphCache.refs = null
            active.graphCache.refsEpoch = epoch
          }
          if (active.graphCache.refs === null) active.graphCache.refs = refs
          lruSet(active.graphCache.pages, pageKey, page, GRAPH_CACHE_SIZE)
        }
        return page
      })
    },

    async pullRequest(url, fresh = false) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_PULL_REQUEST_URL.test(url)) throw new Error('Not a GitHub pull request URL')
      const cached = pullRequestCache.get(url)
      if (!fresh && cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
      let load = pullRequestLoads.get(url)
      if (!load) {
        load = track(loadPullRequest(url, fresh)).finally(() => pullRequestLoads.delete(url))
        pullRequestLoads.set(url, load)
      }
      return load
    },

    async issue(url, fresh = false) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_ISSUE_URL.test(url)) throw new Error('Not a GitHub issue URL')
      const cached = issueCache.get(url)
      if (!fresh && cached && now() - cached.at < PULL_REQUEST_CACHE_MS) return cached.value
      let load = issueLoads.get(url)
      if (!load) {
        load = track(loadIssue(url, fresh)).finally(() => issueLoads.delete(url))
        issueLoads.set(url, load)
      }
      return load
    },

    async stack(url, fresh = false) {
      if (disposed) throw new Error('The git service is disposed')
      if (githubReferenceOf(url)?.kind !== 'stack') {
        throw new Error('Not a GitHub pull request stack URL')
      }
      const cached = stackCache.get(url)
      if (cached && !fresh) {
        // Repositories without Stacks or without access are cached longer so hover never spams gh.
        const ttl =
          cached.value.kind === 'unavailable' &&
          (cached.value.reason === 'not-found' || cached.value.reason === 'forbidden')
            ? UNREADABLE_RETRY_MS
            : PULL_REQUEST_CACHE_MS
        if (now() - cached.at < ttl) return cached.value
      }
      let load = stackLoads.get(url)
      if (!load) {
        load = track(loadStack(url, fresh)).finally(() => stackLoads.delete(url))
        stackLoads.set(url, load)
      }
      return load
    },

    async searchReferences(owner, repo, query) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_LOGIN.test(owner) || !isRepositoryName(repo)) {
        throw new Error('Not a GitHub repository')
      }
      const normalized = query.trim().slice(0, 100)
      const key = `${owner.toLowerCase()}/${repo.toLowerCase()}\0${normalized.toLowerCase()}`
      const cached = referenceSearchCache.get(key)
      if (cached) {
        const ttl =
          cached.value.kind === 'ok'
            ? REFERENCE_SEARCH_CACHE_MS
            : cached.value.reason === 'gh-missing' || cached.value.reason === 'gh-signed-out'
              ? REFERENCE_SEARCH_CACHE_MS
              : REFERENCE_SEARCH_FAILURE_CACHE_MS
        if (now() - cached.at < ttl) return cached.value
      }
      let load = referenceSearchLoads.get(key)
      if (!load) {
        load = track(loadReferenceSearch(key, owner, repo, normalized)).finally(() =>
          referenceSearchLoads.delete(key),
        )
        referenceSearchLoads.set(key, load)
      }
      return load
    },

    knownPullRequest,

    async avatarUrl(login) {
      if (disposed) throw new Error('The git service is disposed')
      if (!GITHUB_LOGIN.test(login)) throw new Error('Not a GitHub login')
      if (avatarUrls.has(login)) return avatarUrls.get(login) ?? null
      let load = avatarUrlLoads.get(login)
      if (!load) {
        load = track(loadAvatarUrl(login)).finally(() => avatarUrlLoads.delete(login))
        avatarUrlLoads.set(login, load)
      }
      return load
    },

    async currentPullRequest(projectPath) {
      let state = await resolveProject(projectPath)
      if (!state.status) await joinRefresh(state)
      state = resolveState(state)
      // Undefined while gh has not answered for the branch that is checked out.
      const known = (): PullRequest | null | undefined => {
        const known = state.pullRequest
        return known && known.branch === (state.status?.head.branch ?? null)
          ? known.value
          : undefined
      }
      if (known() === undefined) await requestPoll(state, true)
      return known() ?? null
    },

    branchPullRequests(projectPath) {
      return lookup(projectPath)?.branchPullRequests ?? EMPTY_BRANCH_PULL_REQUESTS
    },

    currentBranch(projectPath) {
      return lookup(projectPath)?.status?.head.branch ?? null
    },

    repositories(targets) {
      if (disposed) return Promise.reject(new Error('The git service is disposed'))
      return track(summaries(targets))
    },

    tools: () => getTools(),

    starred: () => track(checkStarred(exec, homedir())),

    star: () => track(starRepository(exec, homedir())),

    async reloadTools() {
      toolsGeneration += 1
      knownGitlabHosts.invalidate()
      const generation = toolsGeneration
      const tools = await runToolsProbe(true, { resetGlabHosts: true })
      if (!disposed && generation === toolsGeneration) {
        for (const [url, entry] of stackCache) {
          if (
            entry.value.kind === 'unavailable' &&
            (entry.value.reason === 'gh-missing' || entry.value.reason === 'gh-signed-out')
          ) {
            stackCache.delete(url)
          }
        }
        for (const [key, entry] of referenceSearchCache) {
          if (
            entry.value.kind === 'unavailable' &&
            (entry.value.reason === 'gh-missing' || entry.value.reason === 'gh-signed-out')
          ) {
            referenceSearchCache.delete(key)
          }
        }
        for (const state of uniqueStates()) {
          if (!isLive(state)) continue
          if (state.status?.remote && !state.status.remote.github && !state.status.remote.gitlab) {
            background(joinRefresh(state))
          } else {
            background(requestPoll(state, true))
          }
        }
      }
      return tools
    },

    setEnvironment(next) {
      const changed = !sameJson(env, next)
      env = next
      if (changed) knownGitlabHosts.invalidate()
      // Tools probed in the previous environment, as before the login shell's was read, may have
      // missed git, gh, or glab; later calls wait for the new probe, which clients get as on Reload.
      if (changed && (toolsInFlight !== null || currentTools !== null) && !disposed) {
        background(api.reloadTools())
      }
    },

    setBackgroundFetch(enabled) {
      if (enabled && backgroundFetch === null && !disposed) {
        backgroundFetch = setInterval(
          () => background(track(runBackgroundFetch())),
          BACKGROUND_FETCH_INTERVAL_MS,
        )
        backgroundFetch.unref()
      } else if (!enabled && backgroundFetch !== null) {
        clearInterval(backgroundFetch)
        backgroundFetch = null
      }
    },

    toolCallStarted(projectPath, sessionId, toolCallId) {
      let state: ProjectState
      try {
        state = projectFor(projectPath)
      } catch (error) {
        log('warn', `Ignoring a tool call in ${projectPath}: ${messageOf(error)}`)
        return
      }
      pruneCalls(state)
      const call: ToolCall = {
        sessionId,
        startedAt: now(),
        before: snapshotOf(state),
        contested: false,
      }
      for (const other of state.calls.values()) {
        if (other.sessionId !== sessionId) {
          other.contested = true
          call.contested = true
        }
      }
      state.calls.set(callKey(sessionId, toolCallId), call)
      // Without any status there is nothing to compare against until one arrives.
      if (call.before === null) {
        background(
          joinRefresh(state).then((snapshot) => {
            call.before ??= snapshot
          }),
        )
      }
    },

    toolCallEnded(projectPath, sessionId, toolCallId, outcome) {
      if (disposed) return
      const mutatedReference = canMutateGitHubReference(outcome)
      if (mutatedReference) references.refreshLive()
      const state = lookup(projectPath)
      if (!state) return
      if (mutatedReference) {
        const active = resolveState(state)
        invalidateBranchListFor(active)
        if (isLive(active)) background(requestPoll(active, true))
      }
      const key = callKey(sessionId, toolCallId)
      const call = state.calls.get(key)
      state.calls.delete(key)
      if (!canChangeRepository(outcome.toolKind)) return
      // Coalesce refreshes when the tool cannot emit branch, commit, push, or PR session events.
      if (!canToolProduceGitEvent(outcome)) {
        scheduleEditRefresh(state)
        return
      }
      void track(handleToolEnd(projectPath, state, call, sessionId, outcome)).catch(
        (error: unknown) =>
          log(
            'error',
            `Could not handle the end of a tool call in ${projectPath}: ${messageOf(error)}`,
          ),
      )
    },

    turnEnded(projectPath, sessionId) {
      const state = lookup(projectPath)
      if (!state || disposed) return
      for (const [key, call] of state.calls) {
        if (call.sessionId === sessionId) state.calls.delete(key)
      }
      clearEditRefreshTimer(state)
      bumpWorktreeEpoch(state)
      if (isLive(state)) {
        const key = projectKey(projectPath)
        if (needsRootVerification(state, key)) {
          background(
            verifyAliasRoot(state, projectPath, key).then((next) => invalidateRefresh(next)),
          )
        } else {
          refreshInBackground(state)
        }
      } else {
        state.statusAt = 0
      }
    },

    onChanged: changed.on,
    onPullRequest: pullRequestChanged.on,
    onBranchPullRequests: branchPullRequestsChanged.on,
    onReferenceChanged: referenceChanged.on,
    onSessionEvents: sessionEvents.on,
    onTools: toolsChanged.on,

    async dispose() {
      disposed = true
      references.stop()
      for (const entry of autoFixWatches.values()) clearAutoFixTimer(entry)
      autoFixWatches.clear()
      if (backgroundFetch !== null) clearInterval(backgroundFetch)
      backgroundFetch = null
      for (const state of uniqueStates()) {
        state.retainers.clear()
        clearEvictTimer(state)
        stopLive(state)
      }
      await runner.killAll()
      await Promise.allSettled([...pending])
    },
  }
  return api
}
