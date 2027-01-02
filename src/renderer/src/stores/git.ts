import { create } from 'zustand'
import type {
  ProjectAddRepositoryResult,
  ProjectDeepScanProgress,
  ProjectDeepScanResult,
} from '@shared/agent-host'
import {
  classifyReferenceErrorMessage,
  GITHUB_LOGIN,
  gitlabHostKey,
  isReferenceCacheStale,
  isReferenceErrorKind,
  REFERENCE_NETWORK_ERROR_RETRY_MS,
  type ChangedFile,
  type ChangeSelection,
  type GitLabRepository,
  type GitOperation,
  type GitStatus,
  type GitHubReference,
  type GhTokenVariable,
  type GitTools,
  type Issue,
  type MergeFailure,
  type MergeMethod,
  type PullRequest,
  type PullRequestStack,
  type PushTag,
  type ReferenceErrorKind,
  type ReferenceLookup,
  type RepositoryReferenceItem,
  type RepositorySummary,
  type RepositoryVisibility,
  type StackUnavailableReason,
  type StashEntry,
} from '@shared/git'
import type { PartialFileCommit } from '@shared/diff-change'
import type { CommitAction } from '@shared/git-commit'
import type { SwitchBranchOptions } from '@shared/git-switch'
import { errorCode, errorMessage, host, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { KeepTrying, timedOut } from '@renderer/lib/keep-trying'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useProjectsStore } from './projects'
import {
  isPathWithinRepo,
  isSingleRootRepoProject,
  needsRepositorySummaries,
  normalizeRepoPathKey,
  projectsWithRepoPath,
  sameRepoPath,
  withReadSummaries,
} from './project-repos'
import { applyFetchedStatusesToSummaries, isNoRemoteFetchError } from './board-git'

export type GitOperationKind =
  | 'fetch'
  | 'pull'
  | 'push'
  | 'publishBranch'
  | 'publishRepo'
  | 'switch'
  | 'commit'
  | 'amend'
  | 'init'
  | 'discard'
  | 'stashPush'
  | 'stashApply'
  | 'stashPop'
  | 'stashDrop'
  | 'createTag'
  | 'cherryPick'
  | 'revert'
  | 'continueOperation'
  | 'abortOperation'

export interface RunningOperation {
  kind: GitOperationKind
  startedAt: number
}

export interface FailedOperation {
  kind: GitOperationKind
  /** git's or gh's output, or the host's message. */
  log: string
  busy: boolean
  /** The commit the branch was at, so a refused push is not told of once the branch has moved. */
  head?: string | null
}

/** A write to the repository, with what the host needs to run it. */
export type GitOperationRequest =
  | { kind: 'fetch' }
  | { kind: 'pull' }
  | { kind: 'push'; remote: string; branch: string; tags?: string[] }
  | { kind: 'publishBranch'; remote: string; tags?: string[] }
  | { kind: 'publishRepo'; name: string; visibility: RepositoryVisibility }
  | ({ kind: 'switch'; branch: string; create: boolean } & SwitchBranchOptions)
  | { kind: 'commit'; message: string; paths: string[]; partialFiles?: PartialFileCommit[] }
  | {
      kind: 'amend'
      message: string
      paths: string[]
      expectedHead: string
      partialFiles?: PartialFileCommit[]
    }
  | { kind: 'init' }
  | { kind: 'discard'; paths?: string[]; entries?: ChangeSelection[] }
  | {
      kind: 'stashPush'
      message?: string
      includeUntracked?: boolean
      paths?: string[]
      fileCount?: number
    }
  | { kind: 'stashApply'; ref: string; oid?: string }
  | { kind: 'stashPop'; ref: string; oid?: string }
  | { kind: 'stashDrop'; ref: string; oid?: string }

/** The merge of a pull request as the user saw it. */
export interface MergeRequest {
  url: string
  headOid: string
  base: string
  method: MergeMethod
  deleteBranch?: boolean
}

/** The last merge the user asked for in a project: running, or why it failed. */
export interface MergeAttempt {
  url: string
  /** The head the failure is about; a later push leaves it behind. */
  headOid: string | null
  startedAt: number
  problem: string | null
}

/** A dialog the branch popover, the Git pane or the Files pane opens; it lives outside them. */
export type GitDialog =
  | { kind: 'publishRepo' }
  | { kind: 'publishBranch' }
  | {
      kind: 'confirmPush'
      operation: Extract<GitOperationRequest, { kind: 'push' }>
      count: number
      /** True when pushing straight to the repository default branch. */
      toDefaultBranch: boolean
      /** Local tags on unpushed commits not yet present on the target remote. */
      tags: PushTag[]
    }
  | { kind: 'discard'; paths?: string[]; entries?: ChangeSelection[] }
  | {
      kind: 'saveStash'
      files?: readonly ChangedFile[] | null
      changesError?: string | null
      paths?: string[]
      selectedFiles?: readonly ChangedFile[]
    }
  | { kind: 'dropStash'; entry: StashEntry }
  | { kind: 'merge'; pr: PullRequest; request: MergeRequest }
  | {
      kind: 'dirtyConflict'
      operation: Extract<GitOperationRequest, { kind: 'switch' | 'pull' }>
      log: string
    }
  | { kind: 'createTag'; oid: string; shortOid: string; subject: string }
  | {
      kind: 'commitOverwrite'
      operation: 'cherryPick' | 'revert' | 'abortOperation'
      shortOid?: string
      files: string[]
      log: string
    }
  | { kind: 'init' }
  | { kind: 'switchBranch' }
  | { kind: 'newBranch' }
  | { kind: 'log' }

/** The Git pane's pages. */
export type GitPaneTab = 'changes' | 'history' | 'pr'

/** A project's commit box, which keeps what is typed while the pane shows another page. */
export interface CommitBox {
  message: string
  /** The user typed in it, so a drafted message never replaces what is there. */
  edited: boolean
  /** A message was asked for since the last commit, so the box does not ask by itself again. */
  drafted: boolean
  /** HEAD OID whose message was auto-loaded for Amend, so switching away clears an unedited fill. */
  amendHead: string | null
  /** What Amend loaded over, back in the box once Amend is left unedited. */
  aside: Pick<CommitBox, 'message' | 'edited'> | null
  /** A message is being written, which the box shows whichever page the pane is on. */
  writing: boolean
  /** Why the last draft or commit failed. */
  problem: string | null
  /** The commit the box started and has not finished, also for a box remounted meanwhile. */
  busy?: CommitAction | null
}

export const EMPTY_BOX: CommitBox = {
  message: '',
  edited: false,
  drafted: false,
  amendHead: null,
  aside: null,
  writing: false,
  problem: null,
}

/** What opened the commit box: the files it is for, or all of them, and the chosen action. */
export interface CommitAsk {
  only: string[] | null
  action: CommitAction
}

/** A branch's new pull request, which keeps what is typed while the pane shows another page. */
export interface PullRequestForm {
  title: string
  body: string
  /** The branch to merge into; null until the form picks the default one. */
  base: string | null
  draft: boolean
  /** The user typed in the field, so a drafted text never replaces it. */
  titleEdited: boolean
  bodyEdited: boolean
  /** The (head, base) pair a draft was asked for, so the form does not ask again for the same pair. */
  draftedFor: string | null
  drafting: boolean
  draftError: string | null
  draftFallback?: { agent: string; from: string } | null
}

export const EMPTY_PULL_REQUEST_FORM: PullRequestForm = {
  title: '',
  body: '',
  base: null,
  draft: false,
  titleEdited: false,
  bodyEdited: false,
  draftedFor: null,
  drafting: false,
  draftError: null,
  draftFallback: null,
}

/** Per-host GitHub reference cache, avatars, and git/gh tool detection state. */
export interface HostGitState {
  pullRequests: Record<string, PullRequest> // by URL, for references
  issues: Record<string, Issue> // by URL, for references
  stacks: Record<string, PullRequestStack> // by URL, for references
  /** By stack URL, why stack details fell back cleanly instead of showing an error. */
  stackUnavailable: Record<string, StackUnavailableReason>
  /** By issue URL, the pull request URL GitHub said it really is. */
  pullRequestAliases: Record<string, string>
  /** By URL, why a reference's details did not load, until they do. */
  referenceErrors: Record<string, string>
  /** 按引用 URL 记录上次加载失败的语义分类，供预览卡区分未找到、未登录与网络错误。 */
  referenceErrorKinds: Record<string, ReferenceErrorKind>
  /** By canonical URL, lightweight issue/PR summary remembered from the `#` reference picker. */
  referenceSummaries: Record<string, RepositoryReferenceItem>
  /** By login, a chip author's picture as a data: URL, or null when GitHub has none. */
  avatars: Record<string, string | null>
  tools: GitTools | null
  /** Why the last tools check failed; cleared while a new check runs. */
  toolsError: string | null
}

const EMPTY_HOST_GIT: HostGitState = {
  pullRequests: {},
  issues: {},
  stacks: {},
  stackUnavailable: {},
  pullRequestAliases: {},
  referenceErrors: {},
  referenceErrorKinds: {},
  referenceSummaries: {},
  avatars: {},
  tools: null,
  toolsError: null,
}

const LOCAL_HOST_KEY = ''

/** The store key for a host: empty string for this computer, or the remote host id. */
export function gitHostKey(hostId: string | null): string {
  return hostId ?? LOCAL_HOST_KEY
}

function scopedKey(hostId: string | null, item: string): string {
  return `${gitHostKey(hostId)}\0${item}`
}

export interface GitStore {
  status: Record<string, GitStatus>
  currentPr: Record<string, PullRequest | null>
  /** Per-host GitHub references, avatars, and git/gh tools, keyed by `gitHostKey(hostId)`. */
  byHost: Record<string, HostGitState>
  /** By project, the fetch, pull, push or publish that is running. */
  running: Record<string, RunningOperation>
  /** By project, whether push is checking for unpushed local tags before confirming or running. */
  checkingPush: Record<string, boolean>
  /** By project, the last operation that failed, until the next one starts. */
  failed: Record<string, FailedOperation>
  dialogs: Record<string, GitDialog>
  merges: Record<string, MergeAttempt>
  /** By panel, the page the Git pane shows. */
  paneTab: Record<string, GitPaneTab>
  /** By project, the changed files the user left out of the next commit; the rest are ticked. */
  leftOut: Record<string, string[]>
  /** By project, the commit box. */
  box: Record<string, CommitBox>
  /** By project, an opener's wish for the commit box, until the Changes page takes it. */
  commitAsk: Record<string, CommitAsk>
  /** By host-qualified repository path and head branch (`pullRequestFormKey`), the new PR form. */
  pullRequestForm: Record<string, PullRequestForm>
  /** By project primary path, lightweight summaries of each discovered/added Git repository. */
  repositories: Record<string, RepositorySummary[]>
  /** By project primary path, whether `git.repositories` is loading. */
  repositoriesLoading: Record<string, boolean>
  /** 按项目或任务工作树主键记录是否正在执行「刷新全部仓库」。 */
  refreshingAllRepos: Record<string, boolean>
  /** By project primary path, why the last `git.repositories` request failed. */
  repositoriesError: Record<string, string | null>
  /** By project primary path, active on-demand deep repository scan progress. */
  deepScan: Record<string, ProjectDeepScanProgress>
  /** By project primary path, the repository root explicitly selected in the Git pane. */
  selectedRepo: Record<string, string>
  /** By project, monotonically incremented after stash writes so open views reload the stash stack. */
  stashRevision: Record<string, number>
  /** By project, monotonically incremented after commit actions so History refreshes refs/tags. */
  graphRevision: Record<string, number>
}

export const useGitStore = create<GitStore>()(() => ({
  status: {},
  currentPr: {},
  byHost: {},
  running: {},
  checkingPush: {},
  failed: {},
  dialogs: {},
  merges: {},
  paneTab: {},
  leftOut: {},
  box: {},
  commitAsk: {},
  pullRequestForm: {},
  repositories: {},
  repositoriesLoading: {},
  refreshingAllRepos: {},
  repositoriesError: {},
  deepScan: {},
  selectedRepo: {},
  stashRevision: {},
  graphRevision: {},
}))

/** The GitHub reference cache and tool status of `hostId` (null for this computer). */
export function hostGitOf(s: Pick<GitStore, 'byHost'>, hostId: string | null): HostGitState {
  return s.byHost[gitHostKey(hostId)] ?? EMPTY_HOST_GIT
}

/** The detected git/gh tools of `hostId` (null for this computer). */
export function gitToolsOf(s: Pick<GitStore, 'byHost'>, hostId: string | null): GitTools | null {
  return hostGitOf(s, hostId).tools
}

/** The GitHub CLI state of `hostId` (null for this computer), or null before detection completes. */
export function ghStateOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
): GitTools['gh']['state'] | null {
  return hostGitOf(s, hostId).tools?.gh.state ?? null
}

/** The variable whose invalid token keeps gh on `hostId` from the account it stores, if any. */
export function ghInvalidTokenOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
): GhTokenVariable | null {
  return hostGitOf(s, hostId).tools?.gh.invalidTokenVariable ?? null
}

/**
 * The GitLab CLI (`glab`) state on `hostId` for a specific GitLab instance, or null before
 * tool detection completes (or on older hosts that do not report `glab`).
 */
export function glabStateOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  gitlab: GitLabRepository | null | undefined,
): GitTools['gh']['state'] | null {
  const glab = hostGitOf(s, hostId).tools?.glab
  if (!glab) return null
  if (glab.state === 'not-installed') return 'not-installed'
  if (gitlab && glab.hosts) {
    const byGlabHost = glab.hosts[gitlabHostKey(gitlab)]
    if (byGlabHost) return byGlabHost.state
    const byHost = glab.hosts[gitlab.host.toLowerCase()]
    if (byHost) return byHost.state
  }
  return glab.state
}

/** A cached pull request on `hostId` by URL (following issue-to-PR aliases). */
export function pullRequestOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): PullRequest | undefined {
  const hostState = hostGitOf(s, hostId)
  return hostState.pullRequests[hostState.pullRequestAliases[url] ?? url]
}

/** A cached issue on `hostId` by URL. */
export function issueOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): Issue | undefined {
  return hostGitOf(s, hostId).issues[url]
}

/** A cached pull request stack on `hostId` by URL. */
export function stackOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): PullRequestStack | undefined {
  return hostGitOf(s, hostId).stacks[url]
}

/** Why loading a pull request stack on `hostId` degraded cleanly, or null. */
export function stackUnavailableOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): StackUnavailableReason | null {
  return hostGitOf(s, hostId).stackUnavailable[url] ?? null
}

/** Why loading a reference on `hostId` last failed, or null. */
export function referenceErrorOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): string | null {
  return hostGitOf(s, hostId).referenceErrors[url] ?? null
}

/** 获取 `hostId` 上某引用上次加载失败的语义分类，无失败记录时返回 null。 */
export function referenceErrorKindOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): ReferenceErrorKind | null {
  return hostGitOf(s, hostId).referenceErrorKinds[url] ?? null
}

/** 根据结构化错误 data/code 与兜底错误文案识别 GitHub 引用加载失败的语义分类。 */
export function classifyReferenceError(error: unknown): ReferenceErrorKind {
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const data = (error as { data?: unknown }).data
    if (typeof data === 'object' && data !== null && 'reason' in data) {
      const reason = (data as { reason?: unknown }).reason
      if (isReferenceErrorKind(reason)) return reason
    }
  }
  const code = errorCode(error)
  if (code === 'not_found') return 'not-found'
  if (code === 'auth_required') return 'gh-signed-out'
  if (code === 'timeout' || code === 'host_offline' || code === 'host_restarted') {
    return 'network'
  }
  return classifyReferenceErrorMessage(errorMessage(error))
}

/** A lightweight issue/PR summary remembered from the `#` picker until full details load. */
export function referenceSummaryOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  url: string,
): RepositoryReferenceItem | undefined {
  return hostGitOf(s, hostId).referenceSummaries[url]
}

/** Remembers a picked issue/PR summary so its newly inserted chip shows state and title immediately. */
export function rememberReferenceSummary(
  item: RepositoryReferenceItem,
  hostId: string | null = null,
): void {
  updateHostGit(hostId, (h) => ({
    referenceSummaries: setCapped(h.referenceSummaries, item.url, item, MAX_CACHED_REFS),
  }))
}

/** A cached GitHub author avatar data URL on `hostId`, null when none exists, or undefined. */
export function avatarOf(
  s: Pick<GitStore, 'byHost'>,
  hostId: string | null,
  login: string,
): string | null | undefined {
  return hostGitOf(s, hostId).avatars[login]
}

function updateHostGit(
  hostId: string | null,
  patch: (current: HostGitState) => Partial<HostGitState>,
): void {
  const key = gitHostKey(hostId)
  useGitStore.setState((s) => {
    const current = s.byHost[key] ?? EMPTY_HOST_GIT
    return { byHost: { ...s.byHost, [key]: { ...current, ...patch(current) } } }
  })
}

export function receiveGitStatus(status: GitStatus): void {
  useGitStore.setState((s) => ({ status: { ...s.status, [status.projectPath]: status } }))
  const repoKey = normalizeRepoPathKey(status.projectPath)
  const active = activePullRequestDrafts.get(repoKey)
  if (active && active.headBranch !== pullRequestDraftBranch(status)) {
    invalidateInFlightPullRequestDraft(repoKey)
  }
}

export function receiveCurrentPr(projectPath: string, pr: PullRequest | null): void {
  useGitStore.setState((s) => ({ currentPr: { ...s.currentPr, [projectPath]: pr } }))
  if (pr) receivePullRequest(pr, pr.url, hostOfPath(projectPath))
}

// The projects a pane in view shows, which keep their repository live.
let livePaths: string[] = []
// Reading a project's status is also what has its host watch it.
const watches = new KeepTrying()
const referencesKey = (hostId: string | null): string => `references:${gitHostKey(hostId)}`

/** Keeps each shown project's repository live, and lets go of one no pane shows. */
export function showProjects(paths: readonly string[]): void {
  const next = [...new Set(paths)]
  if (next.length === livePaths.length && next.every((path, i) => path === livePaths[i])) return
  const previous = livePaths
  const shownBefore = shownRepositoryProjects()
  livePaths = next
  for (const path of previous) {
    if (next.includes(path)) continue
    watches.stop(path)
    void host('git.unwatch', { projectPath: path }).catch(() => {})
  }
  for (const projectPath of next) {
    if (previous.includes(projectPath)) continue
    void watches.start(
      projectPath,
      async (current) => {
        const status = await host('git.status', { projectPath })
        if (current()) receiveGitStatus(status)
      },
      { again: timedOut },
    )
    void host('git.currentPullRequest', { projectPath })
      .then((pr) => receiveCurrentPr(projectPath, pr))
      .catch(() => {})
  }
  // What turns changed in a project that was out of view until now.
  for (const summaryKey of shownRepositoryProjects()) {
    if (shownBefore.has(summaryKey) || !staleRepositories.has(summaryKey)) continue
    void loadProjectRepositories(summaryKey, { force: true }).catch(() => {})
  }
}

/** The projects and worktrees in view that have several repositories, by their summaries' key. */
export function shownRepositoryProjects(): Set<string> {
  const projects = useProjectsStore.getState().projects
  const loadedKeys = Object.keys(useGitStore.getState().repositories)
  const shown = new Set<string>()
  for (const livePath of livePaths) {
    for (const project of projectsWithRepoPath(projects, livePath)) {
      if (needsRepositorySummaries(project)) shown.add(project.path)
    }
    for (const summaryKey of loadedKeys) {
      if (!isPathWithinRepo(livePath, summaryKey)) continue
      const matched = projects.find((project) => project.path === summaryKey)
      if (!matched || needsRepositorySummaries(matched)) shown.add(summaryKey)
    }
  }
  return shown
}

/** Refreshes the shown projects, for window focus; the host coalesces repeated calls. */
export function refreshShownProject(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  for (const projectPath of livePaths) {
    void host('git.status', { projectPath })
      .then(receiveGitStatus)
      .catch(() => {})
  }
  // Only refresh multi-repo summaries for projects/worktrees currently in view; inactive sidebar
  // projects stay on demand (hover, open, or turn completion) to avoid background git status storms.
  const loadedSummaries = useGitStore.getState().repositories
  for (const summaryKey of shownRepositoryProjects()) {
    if (summaryKey in loadedSummaries) {
      void loadProjectRepositories(summaryKey, { force: true }).catch(() => {})
    }
  }
  syncReferences(true)
}

/**
 * Re-subscribes after a host restarts, or a new connection to another host opens: this
 * computer's projects for null, that host's for its id.
 */
export function rewatchGit(hostId: string | null = null): void {
  const paths = livePaths
  livePaths = paths.filter((path) => hostOfPath(path) !== hostId)
  showProjects(paths)
  syncReferences(true, hostId)
}

/** Clears sent-watch tracking when a remote host connection closes, so reconnect re-subscribes. */
export function gitHostClosed(hostId: string): void {
  watches.stop(referencesKey(hostId))
  sentReferencesByHost.delete(hostId)
}

/** Drops all cached GitHub references, avatars, tools, and watches for a removed remote host. */
export function forgetHostGit(hostId: string): void {
  const prefix = `${gitHostKey(hostId)}\0`
  for (const key of referenceLoads.keys()) {
    if (key.startsWith(prefix)) referenceLoads.delete(key)
  }
  for (const key of inFlightReferenceLoads) {
    if (key.startsWith(prefix)) inFlightReferenceLoads.delete(key)
  }
  loadedAtByHost.delete(gitHostKey(hostId))
  failedAtByHost.delete(gitHostKey(hostId))
  for (const key of avatarLoads) {
    if (key.startsWith(prefix)) avatarLoads.delete(key)
  }
  avatarFailuresByHost.delete(gitHostKey(hostId))
  shownReferencesByHost.delete(hostId)
  sentReferencesByHost.delete(hostId)
  toolsInFlight.delete(hostId)
  toolsSeq.delete(hostId)
  for (const path of repoLoads.keys()) {
    if (hostOfPath(path) === hostId) repoLoads.delete(path)
  }
  for (const path of repoLoadedAt.keys()) {
    if (hostOfPath(path) === hostId) repoLoadedAt.delete(path)
  }
  for (const path of repoAllRefreshInFlight.keys()) {
    if (hostOfPath(path) === hostId) repoAllRefreshInFlight.delete(path)
  }
  for (const path of staleRepositories) {
    if (hostOfPath(path) === hostId) staleRepositories.delete(path)
  }
  for (const key of activePullRequestDrafts.keys()) {
    if (key.startsWith(prefix)) activePullRequestDrafts.delete(key)
  }
  useGitStore.setState((s) => {
    const key = gitHostKey(hostId)
    const dropHost = <T>(record: Record<string, T>): Record<string, T> => {
      let changed = false
      const next: Record<string, T> = {}
      for (const [path, value] of Object.entries(record)) {
        if (hostOfPath(path) === hostId) changed = true
        else next[path] = value
      }
      return changed ? next : record
    }
    const dropPrefixed = <T>(record: Record<string, T>): Record<string, T> => {
      let changed = false
      const next: Record<string, T> = {}
      for (const [entryKey, value] of Object.entries(record)) {
        if (entryKey.startsWith(prefix)) changed = true
        else next[entryKey] = value
      }
      return changed ? next : record
    }
    const repositories = dropHost(s.repositories)
    const repositoriesLoading = dropHost(s.repositoriesLoading)
    const refreshingAllRepos = dropHost(s.refreshingAllRepos)
    const repositoriesError = dropHost(s.repositoriesError)
    const deepScan = dropHost(s.deepScan)
    const selectedRepo = dropHost(s.selectedRepo)
    const pullRequestForm = dropPrefixed(s.pullRequestForm)
    const byHost = key in s.byHost ? without(s.byHost, key) : s.byHost
    if (
      byHost === s.byHost &&
      repositories === s.repositories &&
      repositoriesLoading === s.repositoriesLoading &&
      refreshingAllRepos === s.refreshingAllRepos &&
      repositoriesError === s.repositoriesError &&
      deepScan === s.deepScan &&
      selectedRepo === s.selectedRepo &&
      pullRequestForm === s.pullRequestForm
    ) {
      return s
    }
    return {
      byHost,
      repositories,
      repositoriesLoading,
      refreshingAllRepos,
      repositoriesError,
      deepScan,
      selectedRepo,
      pullRequestForm,
    }
  })
}

const REPO_CACHE_MS = 4_000
const MULTI_REPO_FETCH_CONCURRENCY = 4
const repoLoads = new Map<string, Promise<RepositorySummary[]>>()
const repoLoadedAt = new Map<string, number>()
/** Projects in which a turn ended since all of their repositories were read. */
export const staleRepositories = new Set<string>()
const repoAllRefreshInFlight = new Map<string, Promise<RefreshAllRepositoriesResult>>()

/** 多仓库项目统一刷新的聚合结果，供看板顶部按钮反馈执行状态。 */
export interface RefreshAllRepositoriesResult {
  /** 本次参与刷新的有效仓库总数（去重后）。 */
  total: number
  /** 成功完成 `git.fetch` 的仓库数。 */
  fetched: number
  /** 跳过 `git.fetch` 的仓库数（如正在执行其他操作或未配置远程仓库）。 */
  skipped: number
  /** `git.fetch` 失败的仓库数。 */
  failed: number
  /** 本次刷新后检测到存在待拉取远端新提交的仓库数。 */
  behindRepos: number
  /** 本次刷新后检测到的待拉取提交总数。 */
  behindCommits: number
}

/**
 * Loads lightweight summaries of every Git repository in `projectPath`, deduplicating concurrent
 * requests and skipping classic single-root projects so they incur no extra RPC overhead. `only`
 * reads these repositories again whatever is cached, and keeps what is known of the others.
 */
export function loadProjectRepositories(
  projectPath: string,
  opts?: { force?: boolean; only?: string[] },
): Promise<RepositorySummary[]> {
  const force = opts?.force === true || opts?.only !== undefined
  const project = useProjectsStore.getState().projects.find((p) => p.path === projectPath)
  if (!force && project) {
    if (isSingleRootRepoProject(project)) return Promise.resolve([])
    if (project.repositories && !needsRepositorySummaries(project)) {
      if (!(projectPath in useGitStore.getState().repositories)) {
        useGitStore.setState((s) => ({
          repositories: { ...s.repositories, [projectPath]: [] },
          repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: false },
          repositoriesError: { ...s.repositoriesError, [projectPath]: null },
        }))
      }
      return Promise.resolve([])
    }
  }

  const pending = repoLoads.get(projectPath)
  if (pending && !force) return pending

  const cached = useGitStore.getState().repositories[projectPath]
  const at = repoLoadedAt.get(projectPath)
  if (!force && cached !== undefined && at !== undefined && Date.now() - at < REPO_CACHE_MS) {
    return Promise.resolve(cached)
  }

  useGitStore.setState((s) => ({
    repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: true },
    repositoriesError: { ...s.repositoriesError, [projectPath]: null },
  }))

  // Some alone need what is known of the others, which a read under way may still replace.
  const known = (root: string) => cached?.some((item) => sameRepoPath(item.root, root)) === true
  const only = !pending && opts?.only?.every(known) ? opts.only : null
  if (only === null) staleRepositories.delete(projectPath)
  const run = host('git.repositories', { projectPath, ...(only && { repositories: only }) })
    .then(
      (read) => {
        const held = useGitStore.getState().repositories[projectPath] ?? []
        const summaries = only ? withReadSummaries(held, read) : read
        if (only === null) repoLoadedAt.set(projectPath, Date.now())
        useGitStore.setState((s) => ({
          repositories: { ...s.repositories, [projectPath]: summaries },
          repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: false },
          repositoriesError: { ...s.repositoriesError, [projectPath]: null },
        }))
        return summaries
      },
      (error: unknown) => {
        const message = errorMessage(error)
        useGitStore.setState((s) => ({
          repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: false },
          repositoriesError: { ...s.repositoriesError, [projectPath]: message },
        }))
        return useGitStore.getState().repositories[projectPath] ?? []
      },
    )
    .finally(() => {
      if (repoLoads.get(projectPath) === run) repoLoads.delete(projectPath)
    })

  if (only === null) repoLoads.set(projectPath, run)
  return run
}

/**
 * 统一刷新多仓库项目（或多仓库任务工作树）下的全部仓库：
 * - 以有界并发对全部可用仓库执行 `git.fetch`，跳过正忙或已确认无远程的仓库；
 * - 实时同步已 watch 仓库的 `status` 与多仓摘要列表，避免未 watch 子仓库残留过期 `status`；
 * - 结束后强制重新拉取 `git.repositories` 并用本轮最新 fetch 结果合并兜底。
 */
export function refreshAllProjectRepositories(
  summaryKey: string,
  repoRoots: readonly string[],
): Promise<RefreshAllRepositoriesResult> {
  const inflight = repoAllRefreshInFlight.get(summaryKey)
  if (inflight) return inflight

  const uniqueRoots: string[] = []
  const seen = new Set<string>()
  for (const root of repoRoots) {
    if (!root) continue
    const key = normalizeRepoPathKey(root)
    if (seen.has(key)) continue
    seen.add(key)
    uniqueRoots.push(root)
  }

  useGitStore.setState((s) => ({
    refreshingAllRepos: { ...s.refreshingAllRepos, [summaryKey]: true },
  }))

  const run = (async (): Promise<RefreshAllRepositoriesResult> => {
    let fetched = 0
    let skipped = 0
    let failed = 0
    let behindRepos = 0
    let behindCommits = 0
    const fetchedStatuses = new Map<string, GitStatus>()

    const refreshOne = async (root: string): Promise<void> => {
      const state = useGitStore.getState()
      if (state.running[root]) {
        skipped += 1
        return
      }
      const existing = state.status[root]
      if (existing?.repo && !existing.remote) {
        skipped += 1
        if (livePaths.includes(root)) {
          await host('git.status', { projectPath: root })
            .then(receiveGitStatus)
            .catch(() => {})
        }
        return
      }

      const startedAt = Date.now()
      useGitStore.setState((s) => ({
        running: { ...s.running, [root]: { kind: 'fetch', startedAt } },
        failed: without(s.failed, root),
      }))
      try {
        const result = await host('git.fetch', { projectPath: root })
        fetched += 1
        fetchedStatuses.set(normalizeRepoPathKey(root), result.status)
        if (result.status.upstream && result.status.upstream.behind > 0) {
          behindRepos += 1
          behindCommits += result.status.upstream.behind
        }
        // 仅同步已 watch 或已有 status 缓存的仓库，避免为未监听子仓库写入无人维护的孤儿 status。
        const latest = useGitStore.getState()
        const shouldUpdateLiveStatus = root in latest.status || livePaths.includes(root)
        const currentSummaries = latest.repositories[summaryKey]
        const nextSummaries = currentSummaries
          ? applyFetchedStatusesToSummaries(currentSummaries, fetchedStatuses)
          : undefined
        useGitStore.setState((s) => ({
          ...(shouldUpdateLiveStatus
            ? { status: { ...s.status, [result.status.projectPath]: result.status } }
            : {}),
          ...(nextSummaries
            ? { repositories: { ...s.repositories, [summaryKey]: nextSummaries } }
            : {}),
        }))
      } catch (error) {
        const message = errorMessage(error)
        if (isNoRemoteFetchError(message)) {
          skipped += 1
        } else {
          failed += 1
          useGitStore.setState((s) => ({
            failed: {
              ...s.failed,
              [root]: { kind: 'fetch', log: message, busy: errorCode(error) === 'busy' },
            },
          }))
        }
      } finally {
        useGitStore.setState((s) => {
          const current = s.running[root]
          if (current?.kind === 'fetch' && current.startedAt === startedAt) {
            return { running: without(s.running, root) }
          }
          return s
        })
      }
    }

    let cursor = 0
    const workerCount = Math.min(MULTI_REPO_FETCH_CONCURRENCY, uniqueRoots.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < uniqueRoots.length) {
          const root = uniqueRoots[cursor++]!
          await refreshOne(root)
        }
      }),
    )

    // 强制拉取项目全部仓库最新摘要，并用本轮 fetch 结果覆盖，防止旧版远端主机短时缓存回退。
    const summaries = await loadProjectRepositories(summaryKey, { force: true }).catch(
      () => useGitStore.getState().repositories[summaryKey] ?? [],
    )
    if (fetchedStatuses.size > 0 && summaries.length > 0) {
      const merged = applyFetchedStatusesToSummaries(summaries, fetchedStatuses)
      useGitStore.setState((s) => ({
        repositories: { ...s.repositories, [summaryKey]: merged },
      }))
    }

    return {
      total: uniqueRoots.length,
      fetched,
      skipped,
      failed,
      behindRepos,
      behindCommits,
    }
  })().finally(() => {
    if (repoAllRefreshInFlight.get(summaryKey) === run) {
      repoAllRefreshInFlight.delete(summaryKey)
    }
    useGitStore.setState((s) => ({
      refreshingAllRepos: without(s.refreshingAllRepos, summaryKey),
    }))
  })

  repoAllRefreshInFlight.set(summaryKey, run)
  return run
}

/** Selects `repoRoot` as the active Git pane repository for `projectPath` and refreshes its state. */
export function selectProjectRepository(projectPath: string, repoRoot: string): void {
  useGitStore.setState((s) => {
    const previous = s.selectedRepo[projectPath]
    const toClear = previous && previous !== repoRoot ? [previous, repoRoot] : [repoRoot]
    let nextBox = s.box
    for (const key of toClear) {
      const current = nextBox[key]
      if (current && current.problem !== null) {
        if (nextBox === s.box) nextBox = { ...s.box }
        nextBox[key] = { ...current, problem: null }
      }
    }
    return {
      selectedRepo: { ...s.selectedRepo, [projectPath]: repoRoot },
      ...(nextBox === s.box ? {} : { box: nextBox }),
    }
  })
  refreshGitProject(repoRoot)
}

/** Re-discovers repositories on disk for `projectPath` and refreshes all repository summaries. */
export async function rescanProjectRepositories(projectPath: string): Promise<RepositorySummary[]> {
  useGitStore.setState((s) => ({
    repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: true },
    repositoriesError: { ...s.repositoriesError, [projectPath]: null },
  }))
  try {
    await useProjectsStore.getState().rescan(projectPath)
  } catch (error) {
    useGitStore.setState((s) => ({
      repositoriesLoading: { ...s.repositoriesLoading, [projectPath]: false },
      repositoriesError: { ...s.repositoriesError, [projectPath]: errorMessage(error) },
    }))
    throw error
  }
  const summaries = await loadProjectRepositories(projectPath, { force: true })
  const selected = useGitStore.getState().selectedRepo[projectPath]
  if (selected && summaries.some((summary) => summary.root === selected && !summary.failed)) {
    refreshGitProject(selected)
  }
  return summaries
}

let deepScanSeq = 0
const DEFAULT_DEEP_SCAN_MAX_DIRS = 500
const DEFAULT_DEEP_SCAN_MAX_DEPTH = 6

/** Applies a `projects.deepScanProgress` push event for an active on-demand deep scan. */
export function receiveProjectDeepScanProgress(progress: ProjectDeepScanProgress): void {
  useGitStore.setState((s) => {
    const current = s.deepScan[progress.path]
    if (progress.done) {
      if (!current || current.scanId !== progress.scanId) return {}
      return { deepScan: without(s.deepScan, progress.path) }
    }
    if (current && current.scanId !== progress.scanId) return {}
    return { deepScan: { ...s.deepScan, [progress.path]: progress } }
  })
}

/**
 * Triggers an on-demand bounded deep repository scan for `projectPath`, tracks its live progress,
 * and refreshes repository summaries when the scan completes without cancellation.
 */
export async function deepScanProjectRepositories(
  projectPath: string,
): Promise<ProjectDeepScanResult> {
  const scanId = `deep-${Date.now()}-${++deepScanSeq}`
  useGitStore.setState((s) => ({
    deepScan: {
      ...s.deepScan,
      [projectPath]: {
        path: projectPath,
        scanId,
        scannedDirs: 0,
        maxDirs: DEFAULT_DEEP_SCAN_MAX_DIRS,
        foundCount: 0,
        currentDepth: 0,
        maxDepth: DEFAULT_DEEP_SCAN_MAX_DEPTH,
      },
    },
    repositoriesError: { ...s.repositoriesError, [projectPath]: null },
  }))
  try {
    const result = await useProjectsStore.getState().deepScan(projectPath, scanId)
    if (!result.cancelled) {
      const summaries = await loadProjectRepositories(projectPath, { force: true })
      const selected = useGitStore.getState().selectedRepo[projectPath]
      if (selected && summaries.some((summary) => summary.root === selected && !summary.failed)) {
        refreshGitProject(selected)
      }
    }
    return result
  } finally {
    useGitStore.setState((s) =>
      s.deepScan[projectPath]?.scanId === scanId
        ? { deepScan: without(s.deepScan, projectPath) }
        : {},
    )
  }
}

/** Cancels the currently active deep repository scan for `projectPath`, if any. */
export async function cancelProjectDeepScan(projectPath: string): Promise<boolean> {
  const active = useGitStore.getState().deepScan[projectPath]
  if (!active) return false
  const result = await useProjectsStore.getState().cancelDeepScan(projectPath, active.scanId)
  return result.cancelled
}

/**
 * Persists a manually chosen repository folder inside `projectPath`, refreshes repository
 * summaries, and switches the active Git pane selection to the chosen repository.
 */
export async function addProjectRepository(
  projectPath: string,
  repositoryPath: string,
): Promise<ProjectAddRepositoryResult> {
  const result = await useProjectsStore.getState().addRepository(projectPath, repositoryPath)
  await loadProjectRepositories(projectPath, { force: true })
  selectProjectRepository(projectPath, result.repositoryPath)
  return result
}

const RETRY_MS = 60_000
// Hovering a live card refreshes after 15s; active board cards check at 30s; background links stay cached for 5m.
export const HOVER_STALE_MS = 15_000
export const BOARD_STALE_MS = 30_000
const STALE_MS = 5 * 60_000
const MAX_CACHED_REFS = 200
const MAX_CACHED_AVATARS = 200
const referenceLoads = new Map<string, Promise<unknown>>()
const inFlightReferenceLoads = new Set<string>()
const loadedAtByHost = new Map<string, Map<string, number>>()
const failedAtByHost = new Map<string, Map<string, number>>()

function setTimestamp(
  byHost: Map<string, Map<string, number>>,
  hostId: string | null,
  url: string,
  at: number,
): void {
  const hostKey = gitHostKey(hostId)
  let timestamps = byHost.get(hostKey)
  if (!timestamps) {
    timestamps = new Map()
    byHost.set(hostKey, timestamps)
  }
  timestamps.delete(url)
  timestamps.set(url, at)
  while (timestamps.size > MAX_CACHED_REFS) {
    const oldest = timestamps.keys().next().value
    if (oldest === undefined || oldest === url) break
    timestamps.delete(oldest)
  }
}

function setLoadedAt(hostId: string | null, url: string, at: number): void {
  setTimestamp(loadedAtByHost, hostId, url, at)
}

function setFailedAt(hostId: string | null, url: string, at: number): void {
  setTimestamp(failedAtByHost, hostId, url, at)
}

function clearFailedAt(hostId: string | null, url: string): void {
  failedAtByHost.get(gitHostKey(hostId))?.delete(url)
}

function clearReferenceError(hostId: string | null, url: string): void {
  const h = hostGitOf(useGitStore.getState(), hostId)
  if (!(url in h.referenceErrors) && !(url in h.referenceErrorKinds)) return
  updateHostGit(hostId, (current) => ({
    referenceErrors: without(current.referenceErrors, url),
    referenceErrorKinds: without(current.referenceErrorKinds, url),
  }))
}

function setCapped<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  limit: number,
): Record<string, T> {
  const next = { ...record }
  if (key in next) delete next[key]
  next[key] = value
  const keys = Object.keys(next)
  for (let i = 0; keys.length - i > limit; i++) {
    const oldest = keys[i]!
    if (oldest === key) continue
    delete next[oldest]
  }
  return next
}

function receivePullRequest(pr: PullRequest, asked: string, hostId: string | null = null): void {
  const at = Date.now()
  setLoadedAt(hostId, asked, at)
  clearFailedAt(hostId, asked)
  if (asked !== pr.url) {
    setLoadedAt(hostId, pr.url, at)
    clearFailedAt(hostId, pr.url)
  }
  updateHostGit(hostId, (h) => ({
    pullRequests: setCapped(h.pullRequests, pr.url, pr, MAX_CACHED_REFS),
    pullRequestAliases:
      asked === pr.url
        ? h.pullRequestAliases
        : setCapped(h.pullRequestAliases, asked, pr.url, MAX_CACHED_REFS),
    referenceErrors:
      asked === pr.url
        ? without(h.referenceErrors, asked)
        : without(without(h.referenceErrors, asked), pr.url),
    referenceErrorKinds:
      asked === pr.url
        ? without(h.referenceErrorKinds, asked)
        : without(without(h.referenceErrorKinds, asked), pr.url),
  }))
}

// One load per (host, URL) at a time; transient network failures cool down briefly before retry.
function loadOnce(
  hostId: string | null,
  url: string,
  run: () => Promise<void>,
  clearErrorOnStart = false,
): Promise<void> {
  const key = scopedKey(hostId, url)
  let load = referenceLoads.get(key) as Promise<void> | undefined
  if (!load) {
    if (clearErrorOnStart) clearReferenceError(hostId, url)
    let failedKind: ReferenceErrorKind | null = null
    inFlightReferenceLoads.add(key)
    const started: Promise<void> = run()
      .catch((error: unknown) => {
        const message = errorMessage(error)
        const kind = classifyReferenceError(error)
        failedKind = kind
        setFailedAt(hostId, url, Date.now())
        updateHostGit(hostId, (h) => ({
          referenceErrors: setCapped(h.referenceErrors, url, message, MAX_CACHED_REFS),
          referenceErrorKinds: setCapped(h.referenceErrorKinds, url, kind, MAX_CACHED_REFS),
        }))
      })
      .finally(() => {
        if (referenceLoads.get(key) === started) inFlightReferenceLoads.delete(key)
        const cooldown = failedKind === 'network' ? REFERENCE_NETWORK_ERROR_RETRY_MS : RETRY_MS
        setTimeout(() => {
          if (referenceLoads.get(key) === started) referenceLoads.delete(key)
        }, cooldown)
      })
    load = started
    referenceLoads.set(key, load)
  }
  return load
}

/** A pull request's details for a reference or a card; resolves to null when they did not load. */
export async function loadPullRequest(
  url: string,
  fresh = false,
  hostId: string | null = null,
  clearErrorOnStart = false,
): Promise<PullRequest | null> {
  const cached = hostGitOf(useGitStore.getState(), hostId).pullRequests[url]
  if (cached && !fresh) return cached
  await loadOnce(
    hostId,
    url,
    async () =>
      receivePullRequest(
        await hostAt(hostId, 'git.pullRequest', fresh ? { url, fresh: true } : { url }),
        url,
        hostId,
      ),
    clearErrorOnStart,
  )
  return hostGitOf(useGitStore.getState(), hostId).pullRequests[url] ?? null
}

/** An issue's details; GitHub may answer that the address is a pull request. */
function loadIssue(
  url: string,
  fresh = false,
  hostId: string | null = null,
  clearErrorOnStart = false,
): Promise<void> {
  const h = hostGitOf(useGitStore.getState(), hostId)
  if (!fresh && (h.issues[url] || h.pullRequestAliases[url])) return Promise.resolve()
  return loadOnce(
    hostId,
    url,
    async () => {
      receiveReference(
        url,
        await hostAt(hostId, 'git.issue', fresh ? { url, fresh: true } : { url }),
        hostId,
      )
    },
    clearErrorOnStart,
  )
}

/** A pull request stack's details; degrades cleanly rather than surfacing raw host errors. */
function loadStack(
  url: string,
  fresh = false,
  forceRefresh = false,
  hostId: string | null = null,
): Promise<void> {
  const h = hostGitOf(useGitStore.getState(), hostId)
  if (!fresh && (h.stacks[url] || h.stackUnavailable[url])) return Promise.resolve()
  return loadOnce(hostId, url, async () => {
    try {
      const found = await hostAt(hostId, 'git.stack', forceRefresh ? { url, fresh: true } : { url })
      receiveReference(url, found, hostId)
    } catch {
      receiveReference(url, { kind: 'unavailable', reason: 'unavailable' }, hostId)
    }
  })
}

/** What the host says a reference now is, read for a request or pushed because it changed. */
export function receiveReference(
  url: string,
  found: ReferenceLookup,
  hostId: string | null = null,
): void {
  if (found.kind === 'pull') {
    receivePullRequest(found.pullRequest, url, hostId)
    return
  }
  if (found.kind === 'stack') {
    setLoadedAt(hostId, url, Date.now())
    clearFailedAt(hostId, url)
    updateHostGit(hostId, (h) => ({
      stacks: setCapped(h.stacks, url, found.stack, MAX_CACHED_REFS),
      stackUnavailable: without(h.stackUnavailable, url),
      referenceErrors: without(h.referenceErrors, url),
      referenceErrorKinds: without(h.referenceErrorKinds, url),
    }))
    return
  }
  if (found.kind === 'unavailable') {
    setLoadedAt(hostId, url, Date.now())
    clearFailedAt(hostId, url)
    updateHostGit(hostId, (h) => {
      // Keep an already-loaded stack visible on transient refresh issues instead of flashing away.
      if (h.stacks[url] && (found.reason === 'timeout' || found.reason === 'unavailable')) {
        return {
          referenceErrors: without(h.referenceErrors, url),
          referenceErrorKinds: without(h.referenceErrorKinds, url),
        }
      }
      return {
        stacks:
          found.reason === 'not-found' || found.reason === 'forbidden'
            ? without(h.stacks, url)
            : h.stacks,
        stackUnavailable: setCapped(h.stackUnavailable, url, found.reason, MAX_CACHED_REFS),
        referenceErrors: without(h.referenceErrors, url),
        referenceErrorKinds: without(h.referenceErrorKinds, url),
      }
    })
    return
  }
  setLoadedAt(hostId, url, Date.now())
  clearFailedAt(hostId, url)
  updateHostGit(hostId, (h) => ({
    issues: setCapped(h.issues, url, found.issue, MAX_CACHED_REFS),
    referenceErrors: without(h.referenceErrors, url),
    referenceErrorKinds: without(h.referenceErrorKinds, url),
  }))
}

/** Loads what a reference names, once; a card asks with `fresh` to read a live one again. */
export function loadReference(
  ref: GitHubReference,
  fresh = false,
  hostId: string | null = null,
  staleMs = STALE_MS,
): void {
  const again = fresh && isStale(hostId, ref.url, staleMs)
  if (again) {
    forget(hostId, ref.url)
    clearReferenceError(hostId, ref.url)
  }
  if (ref.kind === 'pull') {
    void loadPullRequest(ref.url, again, hostId, true)
    return
  }
  if (ref.kind === 'stack') {
    void loadStack(ref.url, again, again, hostId)
    return
  }
  void loadIssue(ref.url, again, hostId, true)
}

export function retryReference(ref: GitHubReference, hostId: string | null = null): Promise<void> {
  forget(hostId, ref.url)
  if (!gitToolsOf(useGitStore.getState(), hostId)) void loadGitTools(hostId)
  if (ref.kind === 'pull') return loadPullRequest(ref.url, true, hostId).then(() => {})
  if (ref.kind === 'stack') return loadStack(ref.url, true, true, hostId)
  return loadIssue(ref.url, true, hostId)
}

// Merged and closed pull requests, closed issues, and closed/unreadable stacks do not change enough to read again.
function isStale(hostId: string | null, url: string, staleMs = STALE_MS): boolean {
  const h = hostGitOf(useGitStore.getState(), hostId)
  const hostKey = gitHostKey(hostId)
  const hostLoaded = loadedAtByHost.get(hostKey)
  const canonical = h.pullRequestAliases[url] ?? url
  const urlAt = hostLoaded?.get(url)
  const canonicalAt = canonical !== url ? hostLoaded?.get(canonical) : undefined
  const loadedAt =
    urlAt !== undefined && canonicalAt !== undefined
      ? Math.max(urlAt, canonicalAt)
      : (urlAt ?? canonicalAt)
  return isReferenceCacheStale({
    now: Date.now(),
    staleMs,
    inFlight: inFlightReferenceLoads.has(scopedKey(hostId, url)),
    ghReady: h.tools?.gh.state === 'ready',
    loadedAt,
    failedAt: failedAtByHost.get(hostKey)?.get(url),
    pullRequestState: h.pullRequests[canonical]?.state,
    issueState: h.issues[url]?.state,
    stackState: h.stacks[url]?.state,
    stackUnavailable: h.stackUnavailable[url],
    errorKind: h.referenceErrorKinds[url],
  })
}

// Lets the next load ask gh again; what is shown stays until the new answer replaces it.
function forget(hostId: string | null, url: string): void {
  const hostKey = gitHostKey(hostId)
  const hostLoaded = loadedAtByHost.get(hostKey)
  const hostFailed = failedAtByHost.get(hostKey)
  const canonical = hostGitOf(useGitStore.getState(), hostId).pullRequestAliases[url]
  hostLoaded?.delete(url)
  hostFailed?.delete(url)
  if (canonical) {
    hostLoaded?.delete(canonical)
    hostFailed?.delete(canonical)
  }
  const key = scopedKey(hostId, url)
  referenceLoads.delete(key)
  inFlightReferenceLoads.delete(key)
}

/** Whether a reference's state is final, so the host need not read it again. */
export function isReferenceSettled(
  s: GitStore,
  ref: GitHubReference,
  hostId: string | null = null,
): boolean {
  const h = hostGitOf(s, hostId)
  const pr = h.pullRequests[h.pullRequestAliases[ref.url] ?? ref.url]
  if (pr) return pr.state === 'merged' || pr.state === 'closed'
  if (ref.kind === 'stack') {
    const stack = h.stacks[ref.url]
    if (stack) return stack.state === 'closed'
    const unavailable = h.stackUnavailable[ref.url]
    return unavailable !== undefined
  }
  // 仓库中明确不存在该编号时视为已稳定，停止后台 watcher 持续轮询。
  if (h.referenceErrorKinds[ref.url] === 'not-found') return true
  const issue = ref.kind === 'issue' ? h.issues[ref.url] : undefined
  return issue !== undefined && issue.state !== 'open'
}

// 屏幕中展示的 GitHub 引用按主机计数；引用计数归 0 后保留短暂宽限期，避免侧栏排序微调、
// 滚动穿越视口或快速切会话引发 <1 items> <-> <0 items> 频繁震荡并抹除后端退避状态。
const UNWATCH_GRACE_MS = 5_000
const REFERENCE_SYNC_DEBOUNCE_MS = 300

interface WatchedRefEntry {
  total: number
  board: number
  /** 引用归 0 后等待真正退订的定时器，期间若再次 watch 则取消。 */
  graceTimer: ReturnType<typeof setTimeout> | null
}

const shownReferencesByHost = new Map<string | null, Map<string, WatchedRefEntry>>()
const sentReferencesByHost = new Map<string | null, string>()
let referenceSync: ReturnType<typeof setTimeout> | null = null

/** Tells the host a reference is on screen, so it keeps its state current, until released. */
export function watchReference(
  url: string,
  hostId: string | null = null,
  priority: 'board' | 'default' = 'default',
): () => void {
  let shown = shownReferencesByHost.get(hostId)
  if (!shown) {
    shown = new Map()
    shownReferencesByHost.set(hostId, shown)
  }
  const prev = shown.get(url)
  if (prev?.graceTimer) {
    clearTimeout(prev.graceTimer)
    prev.graceTimer = null
  }
  shown.set(url, {
    total: (prev?.total ?? 0) + 1,
    board: (prev?.board ?? 0) + (priority === 'board' ? 1 : 0),
    graceTimer: null,
  })
  scheduleReferenceSync()
  let released = false
  return () => {
    if (released) return
    released = true
    const current = shownReferencesByHost.get(hostId)
    if (!current) return
    const entry = current.get(url)
    if (!entry) return
    const leftTotal = Math.max(0, entry.total - 1)
    const leftBoard = Math.max(0, entry.board - (priority === 'board' ? 1 : 0))
    if (leftTotal > 0) {
      current.set(url, { total: leftTotal, board: leftBoard, graceTimer: null })
      scheduleReferenceSync()
      return
    }
    const timer = setTimeout(() => {
      const latestMap = shownReferencesByHost.get(hostId)
      const latest = latestMap?.get(url)
      if (!latestMap || !latest || latest.total > 0) return
      latestMap.delete(url)
      if (latestMap.size === 0) shownReferencesByHost.delete(hostId)
      scheduleReferenceSync()
    }, UNWATCH_GRACE_MS)
    current.set(url, { total: 0, board: 0, graceTimer: timer })
    // 若仅 board 优先级降级但仍留在宽限期内，按需在宽限期结束或状态变更时同步。
    if (entry.board > 0) scheduleReferenceSync()
  }
}

// 使用尾缘防抖合并短时间内的大量挂载/卸载，避免同一批视图变更被拆成多次 RPC。
function scheduleReferenceSync(): void {
  if (referenceSync !== null) clearTimeout(referenceSync)
  referenceSync = setTimeout(() => {
    referenceSync = null
    syncReferences(false)
  }, REFERENCE_SYNC_DEBOUNCE_MS)
}

function syncHostReferences(hostId: string | null, again: boolean): void {
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
  const shown = shownReferencesByHost.get(hostId)
  // 排序后再序列化去重键，避免集合插入顺序变化引发无意义的重复 git.watchReferences。
  const urls = visible && shown ? [...shown.keys()].sort() : []
  const boardUrls =
    visible && shown
      ? [...shown]
          .filter(([, counts]) => counts.board > 0)
          .map(([url]) => url)
          .sort()
      : []
  const key = boardUrls.length > 0 ? `${urls.join('\n')}\0${boardUrls.join('\n')}` : urls.join('\n')
  const sent = sentReferencesByHost.get(hostId) ?? ''
  if (key === sent && (!again || key === '')) return
  if (key === '') sentReferencesByHost.delete(hostId)
  else sentReferencesByHost.set(hostId, key)
  const payload = {
    urls,
    ...(boardUrls.length > 0 ? { boardUrls } : {}),
    ...(again && urls.length > 0 ? { refresh: true } : {}),
  }
  void watches.start(referencesKey(hostId), () => hostAt(hostId, 'git.watchReferences', payload), {
    again: timedOut,
    done: () => {
      if (key !== '') sentReferencesByHost.set(hostId, key)
    },
    failed: () => {
      if (key !== '') sentReferencesByHost.delete(hostId)
    },
  })
}

/**
 * Sends the shown references to each host (or only `targetHost` when given), none while the
 * window is hidden. `again` sends them though they did not change, which makes the host read the
 * stale ones at once: on focus, on showing the window, and after the host restarted or reconnected.
 */
export function syncReferences(again: boolean, targetHost?: string | null): void {
  if (targetHost !== undefined) {
    syncHostReferences(targetHost, again)
    return
  }
  const hosts = new Set<string | null>([
    ...shownReferencesByHost.keys(),
    ...sentReferencesByHost.keys(),
  ])
  for (const hostId of hosts) syncHostReferences(hostId, again)
}

const avatarLoads = new Set<string>()
const avatarFailuresByHost = new Map<string, Map<string, number>>()

function recordAvatarFailure(hostId: string | null, login: string): void {
  const hostKey = gitHostKey(hostId)
  let failures = avatarFailuresByHost.get(hostKey)
  if (!failures) {
    failures = new Map()
    avatarFailuresByHost.set(hostKey, failures)
  }
  failures.delete(login)
  failures.set(login, Date.now())
  if (failures.size > MAX_CACHED_AVATARS) {
    failures.delete(failures.keys().next().value!)
  }
}

/** Looks up a chip author's avatar once on `hostId`, and again a minute after it failed to load. */
export function loadAvatar(login: string, hostId: string | null = null): void {
  if (!GITHUB_LOGIN.test(login) || login in hostGitOf(useGitStore.getState(), hostId).avatars) {
    return
  }
  const loadKey = scopedKey(hostId, login)
  const failures = avatarFailuresByHost.get(gitHostKey(hostId))
  const failedAt = failures?.get(login)
  if (avatarLoads.has(loadKey) || (failedAt !== undefined && Date.now() - failedAt < RETRY_MS)) {
    return
  }
  avatarLoads.add(loadKey)
  void (async () => {
    try {
      const url = await hostAt(hostId, 'git.avatarUrl', { login })
      // No URL means GitHub has no picture; a URL whose picture did not load is asked again.
      const picture = url === null ? null : await window.kettu.avatars.load(url)
      if (url !== null && picture === null) {
        recordAvatarFailure(hostId, login)
      } else {
        avatarFailuresByHost.get(gitHostKey(hostId))?.delete(login)
        updateHostGit(hostId, (h) => ({
          avatars: setCapped(h.avatars, login, picture, MAX_CACHED_AVATARS),
        }))
      }
    } catch {
      recordAvatarFailure(hostId, login)
    } finally {
      avatarLoads.delete(loadKey)
    }
  })()
}

const toolsInFlight = new Map<string | null, Promise<void>>()
const toolsSeq = new Map<string | null, number>()

function clearAuthStackFallbacks(
  hostId: string | null,
  current: HostGitState,
  tools: GitTools,
): Record<string, StackUnavailableReason> {
  if (tools.gh.state !== 'ready') return current.stackUnavailable
  let changed = false
  const next: Record<string, StackUnavailableReason> = {}
  for (const [url, reason] of Object.entries(current.stackUnavailable)) {
    if (reason === 'gh-missing' || reason === 'gh-signed-out') {
      forget(hostId, url)
      changed = true
    } else {
      next[url] = reason
    }
  }
  return changed ? next : current.stackUnavailable
}

/** 当 `gh` 恢复就绪时，清除此前因未安装或未登录产生的引用失败缓存以便立即重试。 */
function clearAuthReferenceErrors(
  hostId: string | null,
  current: HostGitState,
  tools: GitTools,
): Pick<HostGitState, 'referenceErrors' | 'referenceErrorKinds'> {
  if (tools.gh.state !== 'ready') {
    return {
      referenceErrors: current.referenceErrors,
      referenceErrorKinds: current.referenceErrorKinds,
    }
  }
  let changed = false
  const nextErrors: Record<string, string> = { ...current.referenceErrors }
  const nextKinds: Record<string, ReferenceErrorKind> = {}
  for (const [url, kind] of Object.entries(current.referenceErrorKinds)) {
    if (kind === 'gh-missing' || kind === 'gh-signed-out') {
      delete nextErrors[url]
      forget(hostId, url)
      changed = true
    } else {
      nextKinds[url] = kind
    }
  }
  return changed
    ? { referenceErrors: nextErrors, referenceErrorKinds: nextKinds }
    : {
        referenceErrors: current.referenceErrors,
        referenceErrorKinds: current.referenceErrorKinds,
      }
}

/** Applies a `git.tools` push event from `hostId` (null for this computer). */
export function receiveGitTools(hostId: string | null, tools: GitTools): void {
  toolsSeq.set(hostId, (toolsSeq.get(hostId) ?? 0) + 1)
  updateHostGit(hostId, (h) => ({
    tools,
    toolsError: null,
    stackUnavailable: clearAuthStackFallbacks(hostId, h, tools),
    ...clearAuthReferenceErrors(hostId, h, tools),
  }))
}

export function loadGitTools(hostId: string | null = null): Promise<void> {
  const pending = toolsInFlight.get(hostId)
  if (pending) return pending
  const seq = (toolsSeq.get(hostId) ?? 0) + 1
  toolsSeq.set(hostId, seq)
  updateHostGit(hostId, () => ({ toolsError: null }))
  const run: Promise<void> = hostAt(hostId, 'git.tools', undefined)
    .then(
      (tools) => {
        if (toolsSeq.get(hostId) === seq) {
          updateHostGit(hostId, (h) => ({
            tools,
            toolsError: null,
            stackUnavailable: clearAuthStackFallbacks(hostId, h, tools),
            ...clearAuthReferenceErrors(hostId, h, tools),
          }))
        }
      },
      (error: unknown) => {
        if (toolsSeq.get(hostId) === seq) {
          updateHostGit(hostId, () => ({ tools: null, toolsError: errorMessage(error) }))
        }
      },
    )
    .finally(() => {
      if (toolsInFlight.get(hostId) === run) toolsInFlight.delete(hostId)
    })
  toolsInFlight.set(hostId, run)
  return run
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * Runs a write in the project and returns its result, or null when it failed, which then shows
 * with its log until the next operation starts.
 */
export async function runGitOperation(
  projectPath: string,
  request: GitOperationRequest,
): Promise<GitOperation | null> {
  const { kind } = request
  if (useGitStore.getState().running[projectPath]) {
    // Said like the host's own refusal, so a dialog or toast shows why nothing happened.
    useGitStore.setState((s) => ({
      failed: { ...s.failed, [projectPath]: { kind, log: i18n.t('git:failure.busy'), busy: true } },
    }))
    return null
  }
  useGitStore.setState((s) => ({
    running: { ...s.running, [projectPath]: { kind, startedAt: Date.now() } },
    failed: without(s.failed, projectPath),
  }))
  try {
    const result = await send(projectPath, request)
    receiveGitStatus(result.status)
    return result
  } catch (error) {
    useGitStore.setState((s) => ({
      failed: {
        ...s.failed,
        [projectPath]: {
          kind,
          log: errorMessage(error),
          busy: errorCode(error) === 'busy',
          head: s.status[projectPath]?.head.oid ?? null,
        },
      },
    }))
    return null
  } finally {
    useGitStore.setState((s) => ({
      running: without(s.running, projectPath),
      ...(kind === 'stashPush' ||
      kind === 'stashApply' ||
      kind === 'stashPop' ||
      kind === 'stashDrop'
        ? {
            stashRevision: {
              ...s.stashRevision,
              [projectPath]: (s.stashRevision[projectPath] ?? 0) + 1,
            },
          }
        : {}),
    }))
  }
}

export function bumpStashRevision(projectPath: string): void {
  useGitStore.setState((s) => ({
    stashRevision: {
      ...s.stashRevision,
      [projectPath]: (s.stashRevision[projectPath] ?? 0) + 1,
    },
  }))
}

function send(projectPath: string, request: GitOperationRequest): Promise<GitOperation> {
  switch (request.kind) {
    case 'fetch':
      return host('git.fetch', { projectPath })
    case 'pull':
      return host('git.pull', { projectPath })
    case 'push':
      return host('git.push', {
        projectPath,
        remote: request.remote,
        branch: request.branch,
        ...(request.tags && request.tags.length > 0 ? { tags: request.tags } : {}),
      })
    case 'publishBranch':
      return host('git.publishBranch', {
        projectPath,
        remote: request.remote,
        ...(request.tags && request.tags.length > 0 ? { tags: request.tags } : {}),
      })
    case 'publishRepo':
      return host('git.publish', {
        projectPath,
        name: request.name,
        visibility: request.visibility,
      })
    case 'switch':
      return host('git.switchBranch', {
        projectPath,
        branch: request.branch,
        create: request.create,
        ...(request.remote !== undefined ? { remote: request.remote } : {}),
        ...(request.remoteBranch !== undefined ? { remoteBranch: request.remoteBranch } : {}),
        ...(request.stash !== undefined ? { stash: request.stash } : {}),
        ...(request.includeUntracked !== undefined
          ? { includeUntracked: request.includeUntracked }
          : {}),
        ...(request.stashMessage !== undefined ? { stashMessage: request.stashMessage } : {}),
        ...(request.bringChanges !== undefined ? { bringChanges: request.bringChanges } : {}),
      })
    case 'commit':
      return host('git.commitChanges', {
        projectPath,
        message: request.message,
        paths: request.paths,
        ...(request.partialFiles?.length ? { partialFiles: request.partialFiles } : {}),
      })
    case 'amend':
      return host('git.amendCommit', {
        projectPath,
        message: request.message,
        paths: request.paths,
        expectedHead: request.expectedHead,
        ...(request.partialFiles?.length ? { partialFiles: request.partialFiles } : {}),
      })
    case 'init':
      return host('git.init', { projectPath })
    case 'discard':
      return host('git.discardChanges', {
        projectPath,
        ...(request.paths ? { paths: request.paths } : {}),
        ...(request.entries ? { entries: request.entries } : {}),
      })
    case 'stashPush':
      return host('git.stashPush', {
        projectPath,
        ...(request.message !== undefined ? { message: request.message } : {}),
        ...(request.includeUntracked !== undefined
          ? { includeUntracked: request.includeUntracked }
          : {}),
        ...(request.paths !== undefined && request.paths.length > 0
          ? { paths: request.paths }
          : {}),
      })
    case 'stashApply':
      return host('git.stashApply', {
        projectPath,
        ref: request.ref,
        ...(request.oid === undefined ? {} : { oid: request.oid }),
      })
    case 'stashPop':
      return host('git.stashPop', {
        projectPath,
        ref: request.ref,
        ...(request.oid === undefined ? {} : { oid: request.oid }),
      })
    case 'stashDrop':
      return host('git.stashDrop', {
        projectPath,
        ref: request.ref,
        ...(request.oid === undefined ? {} : { oid: request.oid }),
      })
  }
}

/**
 * Opens a pull request with gh, or takes the one already open; it shows in the popover and the
 * top bar at once.
 */
export async function createPullRequest(
  projectPath: string,
  draft: { title: string; body: string; base: string; draft: boolean },
): Promise<{ pr: PullRequest; existing: boolean }> {
  const { existing = false, ...pr } = await host('git.createPullRequest', { projectPath, ...draft })
  receiveCurrentPr(projectPath, pr)
  receivePullRequest(pr, pr.url, hostOfPath(projectPath))
  return { pr, existing }
}

function mergeProblem(error: unknown): string {
  const { data } = error as { data?: MergeFailure }
  return data?.reason === 'blocked' && data.blocker
    ? i18n.t(`git:merge.blocker.${data.blocker}`)
    : errorMessage(error)
}

/** Merges the pull request the user confirmed; returns why it failed, or null once merged. */
export async function mergePullRequest(
  projectPath: string,
  request: MergeRequest,
): Promise<string | null> {
  const { url, headOid } = request
  const running = useGitStore.getState().merges[projectPath]
  if (running && running.problem === null) return i18n.t('git:failure.busy')
  const attempt: MergeAttempt = { url, headOid, startedAt: Date.now(), problem: null }
  useGitStore.setState((s) => ({ merges: { ...s.merges, [projectPath]: attempt } }))
  try {
    const pr = await host('git.mergePullRequest', { projectPath, ...request })
    receiveCurrentPr(projectPath, pr)
    useGitStore.setState((s) => ({ merges: without(s.merges, projectPath) }))
    return null
  } catch (error) {
    const problem = mergeProblem(error)
    // A refusal over a new commit comes with the pull request as it is now.
    const shown = useGitStore.getState().currentPr[projectPath]
    const now = shown?.url === url ? (shown.headOid ?? null) : headOid
    useGitStore.setState((s) => ({
      merges: { ...s.merges, [projectPath]: { ...attempt, headOid: now, problem } },
    }))
    refreshGitProject(projectPath)
    return problem
  }
}

/** Reads the project's repository and pull request again, as opening the popover or pane does. */
export function refreshGitProject(projectPath: string): void {
  void host('git.status', { projectPath }).then(receiveGitStatus, () => {})
  void host('git.currentPullRequest', { projectPath }).then(
    (current) => receiveCurrentPr(projectPath, current),
    () => {},
  )
  const hostId = hostOfPath(projectPath)
  if (!gitToolsOf(useGitStore.getState(), hostId)) void loadGitTools(hostId)
}

export function setGitPaneTab(panel: string, tab: GitPaneTab): void {
  useGitStore.setState((s) => ({ paneTab: { ...s.paneTab, [panel]: tab } }))
}

export function setLeftOut(projectPath: string, paths: string[]): void {
  useGitStore.setState((s) => ({ leftOut: { ...s.leftOut, [projectPath]: paths } }))
}

export {
  clearCommitBoxProblem,
  editCommitBoxMessage,
  generateCommitMessage,
  getCommitAction,
  leaveAmend,
  loadAmendMessage,
  setCommitAction,
  updateCommitBox,
  useCommitAction,
  useCommitActionStore,
} from './git-commit-action'

interface ActivePullRequestDraft {
  seq: number
  formKey: string
  headBranch: string
  draftTarget: string
}

let pullRequestDraftSeq = 0
// Latest in-flight PR draft per host-normalized repository path. Switching branches, changing
// base, clearing the form, or removing a host invalidates older in-flight responses immediately.
const activePullRequestDrafts = new Map<string, ActivePullRequestDraft>()

/**
 * Stable branch scope for a repository's Create PR draft. Uses the checked-out branch, and
 * disambiguates when push targets a differently named remote branch (e.g. `push.default=upstream`).
 */
export function pullRequestDraftBranch(status: Pick<GitStatus, 'head' | 'push'>): string {
  const local = status.head.branch?.trim() ?? ''
  const target = status.push?.kind === 'remote' ? status.push.branch.trim() : ''
  if (local !== '' && target !== '' && local !== target) return `${local}\0${target}`
  return target || local
}

/**
 * Store key for a branch's Create PR form, scoped by host, normalized repository path, and head branch.
 */
export function pullRequestFormKey(projectPath: string, headBranch: string): string {
  return `${normalizeRepoPathKey(projectPath)}\0${headBranch}`
}

/**
 * Marker pairing head branch and base branch in `PullRequestForm.draftedFor`, so changing either
 * branch triggers a fresh draft.
 */
export function pullRequestDraftTarget(headBranch: string, base: string): string {
  return `${headBranch}\0${base.trim()}`
}

/** Returns the Create PR form state for `(projectPath, headBranch)`, or the shared empty default. */
export function pullRequestFormOf(
  s: Pick<GitStore, 'pullRequestForm'>,
  projectPath: string,
  headBranch: string,
): PullRequestForm {
  return s.pullRequestForm[pullRequestFormKey(projectPath, headBranch)] ?? EMPTY_PULL_REQUEST_FORM
}

function isPristinePullRequestForm(form: PullRequestForm): boolean {
  return (
    form.title === '' &&
    form.body === '' &&
    form.base === null &&
    !form.draft &&
    !form.titleEdited &&
    !form.bodyEdited &&
    form.draftedFor === null &&
    !form.drafting &&
    form.draftError === null &&
    (form.draftFallback ?? null) === null
  )
}

function findGitStatus(
  statusMap: Record<string, GitStatus>,
  projectPath: string,
  repoKey: string,
): GitStatus | undefined {
  const direct = statusMap[projectPath]
  if (direct) return direct
  for (const [path, status] of Object.entries(statusMap)) {
    if (normalizeRepoPathKey(path) === repoKey) return status
  }
  return undefined
}

function clearInFlightDraftMarker(formKey: string, expectedDraftTarget: string): void {
  useGitStore.setState((s) => {
    const current = s.pullRequestForm[formKey]
    if (!current || !current.drafting || current.draftedFor !== expectedDraftTarget) return s
    const reset: PullRequestForm = {
      ...current,
      drafting: false,
      draftedFor: null,
    }
    return {
      pullRequestForm: isPristinePullRequestForm(reset)
        ? without(s.pullRequestForm, formKey)
        : { ...s.pullRequestForm, [formKey]: reset },
    }
  })
}

function invalidateInFlightPullRequestDraft(repoKey: string, skipFormKey?: string): void {
  const previous = activePullRequestDrafts.get(repoKey)
  if (!previous) return
  activePullRequestDrafts.delete(repoKey)
  if (previous.formKey !== skipFormKey) {
    clearInFlightDraftMarker(previous.formKey, previous.draftTarget)
  }
}

/** Clears tracked in-flight PR draft tokens; intended for tests. */
export function clearPullRequestDraftRequests(): void {
  activePullRequestDrafts.clear()
}

export function updatePullRequestForm(
  projectPath: string,
  headBranch: string,
  change: Partial<PullRequestForm>,
): void {
  const key = pullRequestFormKey(projectPath, headBranch)
  useGitStore.setState((s) => ({
    pullRequestForm: {
      ...s.pullRequestForm,
      [key]: { ...(s.pullRequestForm[key] ?? EMPTY_PULL_REQUEST_FORM), ...change },
    },
  }))
}

export function clearPullRequestForm(projectPath: string, headBranch: string): void {
  const repoKey = normalizeRepoPathKey(projectPath)
  const key = pullRequestFormKey(projectPath, headBranch)
  const active = activePullRequestDrafts.get(repoKey)
  if (active && active.formKey === key) {
    activePullRequestDrafts.delete(repoKey)
  }
  useGitStore.setState((s) =>
    key in s.pullRequestForm ? { pullRequestForm: without(s.pullRequestForm, key) } : s,
  )
}

/**
 * Requests an automatic PR draft for `(projectPath, headBranch, base)` once per `(head, base)` pair.
 * Discards late responses if the repository switches branches, the base changes, or the form is cleared.
 */
export async function requestPullRequestDraft(
  projectPath: string,
  headBranch: string,
  base: string,
  options?: { force?: boolean },
): Promise<boolean> {
  const trimmedBase = base.trim()
  if (headBranch.trim() === '' || trimmedBase === '') return false

  const repoKey = normalizeRepoPathKey(projectPath)
  const formKey = pullRequestFormKey(projectPath, headBranch)
  const draftTarget = pullRequestDraftTarget(headBranch, trimmedBase)
  const now = useGitStore.getState().pullRequestForm[formKey] ?? EMPTY_PULL_REQUEST_FORM
  if (!options?.force && now.draftedFor === draftTarget) return false

  invalidateInFlightPullRequestDraft(repoKey, formKey)

  const seq = ++pullRequestDraftSeq
  activePullRequestDrafts.set(repoKey, { seq, formKey, headBranch, draftTarget })
  updatePullRequestForm(projectPath, headBranch, {
    ...(options?.force ? { titleEdited: false, bodyEdited: false } : {}),
    draftedFor: draftTarget,
    drafting: true,
    draftError: null,
    draftFallback: null,
  })

  // The form lives in the store, so a draft that lands after leaving the PR tab still shows
  // as long as the repository stays on the same head branch and the same (head, base) target.
  const isStillCurrent = (): PullRequestForm | null => {
    const active = activePullRequestDrafts.get(repoKey)
    if (!active || active.seq !== seq) return null
    const latestStatus = findGitStatus(useGitStore.getState().status, projectPath, repoKey)
    if (latestStatus && pullRequestDraftBranch(latestStatus) !== headBranch) return null
    const stored = useGitStore.getState().pullRequestForm[formKey]
    return stored && stored.draftedFor === draftTarget ? stored : null
  }

  const discardIfOwner = (): void => {
    if (activePullRequestDrafts.get(repoKey)?.seq === seq) {
      activePullRequestDrafts.delete(repoKey)
      clearInFlightDraftMarker(formKey, draftTarget)
    }
  }

  try {
    const draft = await host('git.pullRequestDraft', { projectPath, base: trimmedBase })
    const typed = isStillCurrent()
    if (!typed) {
      discardIfOwner()
      return false
    }
    activePullRequestDrafts.delete(repoKey)
    updatePullRequestForm(projectPath, headBranch, {
      ...(typed.titleEdited ? {} : { title: draft.title }),
      ...(typed.bodyEdited ? {} : { body: draft.body }),
      drafting: false,
      draftError: null,
      draftFallback:
        draft.fallbackFrom && draft.agent ? { agent: draft.agent, from: draft.fallbackFrom } : null,
    })
    return true
  } catch (failure: unknown) {
    const typed = isStillCurrent()
    if (!typed) {
      discardIfOwner()
      return false
    }
    activePullRequestDrafts.delete(repoKey)
    updatePullRequestForm(projectPath, headBranch, {
      drafting: false,
      draftError: errorMessage(failure),
    })
    return false
  }
}

/** Takes the opener's wish for the commit box, if there is one. */
export function takeCommitAsk(projectPath: string): CommitAsk | null {
  const ask = useGitStore.getState().commitAsk[projectPath] ?? null
  if (ask) useGitStore.setState((s) => ({ commitAsk: without(s.commitAsk, projectPath) }))
  return ask
}

export function setCheckingPush(projectPath: string, checking: boolean): void {
  useGitStore.setState((s) => ({
    checkingPush: checking
      ? { ...s.checkingPush, [projectPath]: true }
      : without(s.checkingPush, projectPath),
  }))
}

export function dismissGitFailure(projectPath: string): void {
  useGitStore.setState((s) => ({ failed: without(s.failed, projectPath) }))
}

// By project, what had focus when its dialog opened: the button that opened it.
const openers = new Map<string, Element | null>()

export function openGitDialog(projectPath: string, dialog: GitDialog): void {
  openers.set(projectPath, document.activeElement)
  useGitStore.setState((s) => ({ dialogs: { ...s.dialogs, [projectPath]: dialog } }))
}

export function gitDialogOpener(projectPath: string): Element | null {
  return openers.get(projectPath) ?? null
}

export function closeGitDialog(projectPath: string): void {
  openers.delete(projectPath)
  useGitStore.setState((s) => ({ dialogs: without(s.dialogs, projectPath) }))
}
