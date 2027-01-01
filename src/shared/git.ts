// Repository status and pull requests, as the git service in the agent host reports them.

import type { DiffChangeRef, DiffRevertOutcome, DiffUndoRevertOutcome } from './diff-change'
import type { MediaImageType } from './media'
import type { Platform } from './platform'
import type { ShownDiffEncoding } from './text-encoding'
import {
  DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  isProjectNewSessionWorkspace,
  normalizeProjectNewSessionWorkspace,
  PROJECT_NEW_SESSION_WORKSPACES,
  type ProjectNewSessionWorkspace,
} from './worktree-workspace'

export {
  DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  isProjectNewSessionWorkspace,
  normalizeProjectNewSessionWorkspace,
  PROJECT_NEW_SESSION_WORKSPACES,
  type ProjectNewSessionWorkspace,
}

export type GitHostingProvider = 'github' | 'gitlab'

/** A GitLab project identified by its instance host, web origin, and full namespace/project path. */
export interface GitLabRepository {
  /** Normalized lowercase hostname without scheme or port (e.g. "gitlab.example.com"). */
  host: string
  /** Browser base URL for the instance (e.g. "https://gitlab.example.com" or "http://gitlab.local:8080"). */
  webOrigin: string
  /**
   * Host identifier for glab (`GITLAB_HOST`), preserving a non-default web scheme or port
   * when present (e.g. "gitlab.example.com", "https://gitlab.example.com:8443", "http://gitlab.local:8080").
   */
  glabHost: string
  /** Full group/subgroup path before the repository name (e.g. "org" or "org/sub1/sub2"). */
  namespace: string
  /** Leaf repository name (e.g. "repo"). */
  repo: string
  /**
   * Full GitLab project path: `${namespace}/${repo}` (e.g. "org/sub1/sub2/repo"). Absent on older
   * hosts; read it through `gitlabFullPath`.
   */
  fullPath?: string
  /**
   * The old name of `fullPath`, sent for older windows only. A window takes every `projectPath`
   * for a folder and puts the host's prefix on it, so never read this one.
   */
  projectPath?: string
}

/** The project's full path, also from an older host, which names only its two parts reliably. */
export function gitlabFullPath(
  gitlab: Pick<GitLabRepository, 'fullPath' | 'namespace' | 'repo'>,
): string {
  return gitlab.fullPath ?? `${gitlab.namespace}/${gitlab.repo}`
}

/** Normalized hosting-provider metadata for a recognized GitHub or GitLab remote. */
export type GitRemoteHost =
  | {
      provider: 'github'
      host: 'github.com'
      owner: string
      repo: string
      webUrl: string
    }
  | ({
      provider: 'gitlab'
      webUrl: string
    } & GitLabRepository)

/** Resolves the hosting provider for a Git remote, preferring GitHub when both are present. */
export function remoteHostOf(
  remote:
    | { github: { owner: string; repo: string } | null; gitlab?: GitLabRepository | null }
    | null
    | undefined,
): GitRemoteHost | null {
  if (!remote) return null
  if (remote.github) {
    return {
      provider: 'github',
      host: 'github.com',
      owner: remote.github.owner,
      repo: remote.github.repo,
      webUrl: `https://github.com/${remote.github.owner}/${remote.github.repo}`,
    }
  }
  if (remote.gitlab) {
    return {
      provider: 'gitlab',
      ...remote.gitlab,
      webUrl: `${remote.gitlab.webOrigin}/${gitlabFullPath(remote.gitlab)}`,
    }
  }
  return null
}

/** Builds a browser URL for a commit on a recognized GitHub or GitLab remote. */
export function remoteCommitUrl(
  remote:
    | { github: { owner: string; repo: string } | null; gitlab?: GitLabRepository | null }
    | null
    | undefined,
  oid: string,
): string | null {
  const host = remoteHostOf(remote)
  if (!host) return null
  return host.provider === 'gitlab'
    ? `${host.webUrl}/-/commit/${oid}`
    : `${host.webUrl}/commit/${oid}`
}

/** Lowercase lookup key for per-host glab authentication state. */
export function gitlabHostKey(gitlab: Pick<GitLabRepository, 'glabHost'>): string {
  return gitlab.glabHost.toLowerCase()
}

/** Suggested CLI command to authenticate glab with a GitLab instance. */
export function gitlabLoginCommand(gitlab: Pick<GitLabRepository, 'glabHost'>): string {
  const hostname = gitlab.glabHost.replace(/^https?:\/\//i, '')
  return hostname.toLowerCase() === 'gitlab.com'
    ? 'glab auth login'
    : `glab auth login --hostname ${hostname}`
}

/** Default cap on working-tree files returned by `git.changes`. */
export const GIT_CHANGES_LIMIT = 500

/** Cap on recent branch commits returned inside `GitStatus['commits']`. */
export const GIT_STATUS_COMMIT_LIMIT = 20

/** The pull requests and issues one window may ask a host to watch in one request. */
export const WATCHED_REFERENCES = 100

export interface GitStatus {
  projectPath: string
  repo: { root: string; gitDir: string } | null // null: not a repository
  head: {
    branch: string | null // null when detached; unborn branches keep their name while oid is null
    oid: string | null // null on an unborn branch
    detached: boolean
    /** True when HEAD is reachable from any remote ref (`refs/remotes/*`). Absent on older hosts or unborn branches. */
    pushed?: boolean
    /** True when HEAD is a merge commit (two or more parents). Absent on older hosts or unborn branches. */
    merge?: boolean
  }
  upstream: { name: string; ahead: number; behind: number } | null // null: not published
  base: { name: string; ahead: number; behind: number } | null // against the default branch
  changes: {
    staged: number
    unstaged: number
    untracked: number
    /**
     * True when `untracked` counts individual files without collapsed directory entries or
     * expansion truncation; false when only directory-level entries are known. Absent on older
     * hosts whose status read did not expand untracked directories.
     */
    untrackedExact?: boolean
    conflicted: number
    /**
     * Distinct changed files, conflicts included: one with staged and unstaged changes counts
     * once. Absent on older hosts; read it through `changedFileCount`.
     */
    changed?: number
    insertions: number
    deletions: number
  }
  operation: {
    kind: 'merge' | 'rebase' | 'cherry-pick' | 'revert'
    step?: [number, number]
    /** The branch a rebase moves, which HEAD leaves until it is finished; absent on older hosts. */
    branch?: string
  } | null
  commits: CommitSummary[] // on HEAD but not on the base, newest first, at most GIT_STATUS_COMMIT_LIMIT
  remote: {
    name: string
    url: string
    github: { owner: string; repo: string } | null
    gitlab?: GitLabRepository | null
  } | null
  defaultBranch: string | null // the base's branch name, such as "main", also when HEAD is on it
  push: PushTarget | null // null when HEAD is not on a branch with a commit
  lastFetchedAt: number | null
  updatedAt: number
  stale: boolean // the last refresh failed; the values are the previous ones
  /** User-facing reason why the last status refresh failed when `stale` is true. */
  error?: string
}

/**
 * Where Push sends the branch, by git's own rules: `branch.<name>.pushRemote`, then
 * `remote.pushDefault`, then the upstream's remote, then `origin` or the only remote; the
 * upstream's branch when it is on that remote, else the same name, as `push.default` says.
 */
export type PushTarget =
  | {
      kind: 'remote'
      remote: string
      github: { owner: string; repo: string } | null
      gitlab?: GitLabRepository | null
      branch: string // the branch on the remote, without refs/heads/
      setUpstream: boolean // the branch has no upstream yet, so the push sets one
    }
  | { kind: 'noRemote' } // the repository has no remote at all
  | { kind: 'unknownRemote' } // several remotes and nothing says which one
  | { kind: 'localUpstream' } // the upstream is a branch of this repository
  | {
      kind: 'otherName' // push.default refuses an upstream of another name
      upstream: string
      /** Set when the remote is pushed to another repository than it is fetched from. */
      github?: { owner: string; repo: string } | null
      gitlab?: GitLabRepository | null
    }

export interface CommitSummary {
  oid: string
  subject: string
  authoredAt: number
  pushed: boolean // reachable from the upstream
}

/** A commit from a log, with its author, such as one to pull. */
export interface LogCommit extends CommitSummary {
  authorName: string
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'

export interface CheckRun {
  name: string
  outcome: 'passed' | 'failed' | 'pending'
  url: string | null // an https:// link to the run's page
  startedAt: number | null
  completedAt: number | null
  /** Short status description already present on a status context, when any. */
  summary?: string | null
}

export type PullRequestReviewerVerdict = 'pending' | 'approved' | 'changes_requested'

export interface PullRequestReviewer {
  login: string
  name: string | null
  verdict: PullRequestReviewerVerdict
  /** True for a team review request, which has no personal GitHub avatar. */
  team?: boolean
  /** Safe HTTPS avatar URL when the host payload already carries one (e.g. GitLab). */
  avatarUrl?: string | null
}

export interface CheckRunFailure {
  name: string
  url: string | null
  /** Concise 1-2 line failure reason, ANSI-stripped and redacted. */
  output: string
}

export interface PullRequestFiles {
  baseOid: string | null
  headOid: string | null
  files: ChangedFile[]
}

export interface PullRequest {
  /** Hosting platform of this pull/merge request; omitted means "github" for older hosts. */
  provider?: GitHostingProvider
  url: string
  owner: string
  repo: string
  number: number
  title: string
  state: PullRequestState
  head: string
  base: string
  headOid?: string | null
  crossRepository?: boolean
  checks: {
    state: 'none' | 'pending' | 'passing' | 'failing'
    /** True when the hosting CLI omitted CI/pipeline status so `'none'` cannot be treated as confirmed no-CI. */
    unknown?: boolean
    passed: number
    failed: number
    pending: number
    runs: CheckRun[] // failing first, then pending, then passed, each by name
  }
  review: 'approved' | 'changes_requested' | 'review_required' | null
  /** Individual reviewers with their current verdicts; omitted by older hosts or when none. */
  reviewers?: PullRequestReviewer[]
  /** GitLab pipeline numeric ID when present, for fetching failed job logs on demand. */
  pipelineId?: number | null
  mergeable: 'clean' | 'conflicting' | 'blocked' | 'unknown'
  updatedAt: number
  author: PullRequestAuthor | null // null for a deleted account
  createdAt: number
  mergedAt: number | null
  closedAt: number | null
  additions: number
  deletions: number
  changedFiles: number
}

/** Hosting provider for a PullRequest record, defaulting to GitHub when absent. */
export function pullRequestProviderOf(pr: Pick<PullRequest, 'provider'>): GitHostingProvider {
  return pr.provider ?? 'github'
}

/** True when `pr` is a GitLab Merge Request rather than a GitHub Pull Request. */
export function isMergeRequest(pr: Pick<PullRequest, 'provider'>): boolean {
  return pr.provider === 'gitlab'
}

/** Display prefix for a pull/merge request identifier: `#` on GitHub, `!` on GitLab. */
export function pullRequestNumberPrefix(pr: Pick<PullRequest, 'provider'>): '#' | '!' {
  return pr.provider === 'gitlab' ? '!' : '#'
}

/** Open, with nothing failing, nothing pending, CI status known, no conflicts and no review that blocks it. */
export function isPullRequestReadyToMerge(
  pr: Pick<PullRequest, 'state' | 'checks' | 'mergeable' | 'review'>,
): boolean {
  return (
    pr.state === 'open' &&
    !pr.checks.unknown &&
    (pr.checks.state === 'passing' || pr.checks.state === 'none') &&
    pr.mergeable === 'clean' &&
    pr.review !== 'review_required' &&
    pr.review !== 'changes_requested'
  )
}

export const MERGE_METHODS = ['squash', 'merge', 'rebase'] as const
/** How a pull request is merged; `rebase` is a fast-forward merge on GitLab. */
export type MergeMethod = (typeof MERGE_METHODS)[number]

/** What keeps a pull request from being merged from Kettu. */
export type MergeBlocker =
  | 'notOpen'
  | 'draft'
  | 'conflicts'
  | 'checksFailed'
  | 'checksPending'
  | 'checksUnknown'
  | 'changesRequested'
  | 'reviewRequired'
  | 'discussions'
  | 'behind'
  | 'permission'
  | 'queued' // already in the merge queue
  | 'queue' // the repository merges through a queue
  | 'methods' // no method is allowed
  | 'blocked' // another rule of the repository
  | 'unknown' // the platform has not worked it out yet

/** How a pull request can be merged now, or what is missing. */
export interface MergeOptions {
  url: string
  headOid: string | null
  base: string
  /** The methods the repository allows for this pull request. */
  methods: MergeMethod[]
  defaultMethod: MergeMethod | null
  blocker: MergeBlocker | null
}

/** `data` of the error a refused or failed merge answers with. */
export interface MergeFailure {
  /** `stale`: it changed since the user saw it. `unconfirmed`: no answer says whether it merged. */
  reason: 'stale' | 'blocked' | 'method' | 'permission' | 'rejected' | 'unconfirmed'
  blocker?: MergeBlocker
}

export interface PullRequestAuthor {
  login: string // a bot's as `<slug>[bot]`, its user name on GitHub
  name: string | null
  bot: boolean
}

export type ChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'untracked'
  | 'conflicted'

const CHANGE_STATUSES: ReadonlySet<string> = new Set<ChangeStatus>([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typechange',
  'untracked',
  'conflicted',
])

/** True when `value` is a known `ChangeStatus`. */
export function isChangeStatus(value: unknown): value is ChangeStatus {
  return typeof value === 'string' && CHANGE_STATUSES.has(value)
}

/** A specific working-tree change entry, disambiguating same-path records (e.g. `D ` + `??`). */
export interface ChangeSelection {
  path: string
  status: ChangeStatus
}

/** Identifies a working-tree change by path alone (must match unambiguously) or by path and status. */
export type ChangeTarget = string | ChangeSelection

/** Stable key distinguishing change entries that share the same repository-relative path. */
export function changeEntryKey(file: Pick<ChangedFile, 'path' | 'status'>): string {
  return `${file.status}\0${file.path}`
}

/** A file changed in the working tree or by a commit; paths are relative to the repository root. */
export interface ChangedFile {
  path: string
  oldPath: string | null // the path before a rename or copy
  status: ChangeStatus
  insertions: number | null // null for a binary file or an uncounted untracked file
  deletions: number | null
}

/** A co-author parsed from a commit message's `Co-authored-by: Name <email>` trailer. */
export interface CommitCoAuthor {
  name: string
  email: string
}

/** One commit and its author/co-author emails requested for GitHub commit-author avatar lookup. */
export interface CommitAuthorAvatarLookupEntry {
  oid: string
  emails: string[]
}

export const GIT_COMMIT_AVATAR_MAX_ENTRIES = 12
export const GIT_COMMIT_AVATAR_MAX_EMAILS_PER_ENTRY = 20
export const GIT_COMMIT_AVATAR_MAX_EMAIL_CHARS = 320

export interface CommitDetails {
  oid: string
  /** Parent commit OIDs in git's order (empty for root commits, 2+ for merges). Absent on older hosts. */
  parents?: string[]
  subject: string
  body: string // the message after the subject line, trimmed, without Co-authored-by trailers
  authorName: string
  authorEmail: string
  /** Co-authors from `Co-authored-by` trailers in order, deduplicated by email. Absent on older hosts. */
  coAuthors?: CommitCoAuthor[]
  authoredAt: number
  files: ChangedFile[]
}

export type BranchGraphRefKind = 'head' | 'local' | 'remote' | 'tag'

/** A branch, tag, or detached HEAD label pointing at a commit in the branch graph. */
export interface BranchGraphRef {
  name: string
  kind: BranchGraphRefKind
  /** True for the currently checked-out local branch or detached HEAD. */
  current: boolean
  /**
   * For a `remote` ref: true when a local branch already covers it (same commit or strictly ahead),
   * so compact history rows can omit the redundant remote badge. Absent on older hosts.
   */
  coveredByLocal?: boolean
  /**
   * For a `remote` ref: the remote name (e.g. `origin`), so single-remote rows can omit the prefix
   * while multi-remote rows keep it. Absent on older hosts.
   */
  remote?: string
}

/** One commit node in a paginated repository branch graph. */
export interface BranchGraphCommit {
  oid: string
  shortOid: string
  parents: string[]
  subject: string
  authorName: string
  authorEmail: string
  /** Co-authors from `Co-authored-by` trailers in order, deduplicated by email. Absent on older hosts. */
  coAuthors?: CommitCoAuthor[]
  authoredAt: number
  refs: BranchGraphRef[]
  /**
   * True when reachable from at least one remote-tracking ref (`refs/remotes/*`).
   * Absent on older hosts.
   */
  onRemote?: boolean
  /** Total added lines against first parent when `stats: true` was requested. */
  insertions?: number
  /** Total deleted lines against first parent when `stats: true` was requested. */
  deletions?: number
}

/** One page of repository commit history across branches, in topological order. */
export interface BranchGraphPage {
  commits: BranchGraphCommit[]
  /** Current HEAD commit OID, or null when the repository has no commits yet. */
  headOid: string | null
  /** Currently checked-out local branch name, or null when detached or unborn. */
  currentBranch: string | null
  /** True when HEAD points directly to a commit rather than a local branch. */
  detached: boolean
  /** True when older commits exist beyond this page. */
  hasMore: boolean
  /** Offset to pass as `skip` when loading the next page of older commits. */
  nextSkip: number
  /** Configured remote names observed when reading this page; absent on older hosts. */
  remotes?: string[]
  /** True when the read was aborted before completion by cancellation or a newer filter. */
  cancelled?: boolean
}

export const GIT_GRAPH_DEFAULT_LIMIT = 80
export const GIT_GRAPH_MAX_LIMIT = 200
export const GIT_GRAPH_MAX_SKIP = 100_000
export * from './git-graph-filter'

/** Why a large file diff could not provide a bounded unified patch preview. */
export type FileDiffTooLargeReason = 'file-too-large' | 'diff-too-large' | 'long-lines'

/** The two sides of one file's change; a side is null where the file does not exist. */
export interface FileDiff {
  path: string
  oldText: string | null
  newText: string | null
  binary: boolean
  tooLarge: boolean
  /**
   * Bounded git unified patch (`-U3`) for tracked text modifications whose whole-file size
   * exceeded the single-side limit, kept alongside `tooLarge: true` for older client compatibility.
   */
  patch?: string
  /** Specific reason why no bounded patch preview could be built when `tooLarge` is true. */
  tooLargeReason?: FileDiffTooLargeReason
  /** How the text was read; an older host leaves it out. */
  encoding?: ShownDiffEncoding
  /** SHA-256 hex digest of the old side's raw bytes when full text was read (null when absent). */
  oldVersion?: string | null
  /** SHA-256 hex digest of the new side's raw bytes when full text was read (null when absent). */
  newVersion?: string | null
}

const FILE_DIFF_OVERHEAD_BYTES = 256

/** Estimates retained UTF-16 memory size of a `FileDiff` for bounded byte-budget caches. */
export function estimateFileDiffBytes(diff: FileDiff): number {
  let chars = diff.path.length
  if (diff.oldText) chars += diff.oldText.length
  if (diff.newText) chars += diff.newText.length
  if (diff.patch) chars += diff.patch.length
  if (diff.oldVersion) chars += diff.oldVersion.length
  if (diff.newVersion) chars += diff.newVersion.length
  if (diff.encoding) {
    chars +=
      (diff.encoding.before?.length ?? 0) +
      (diff.encoding.after?.length ?? 0) +
      (diff.encoding.chosen?.length ?? 0) +
      (diff.encoding.passedOver?.length ?? 0)
  }
  return FILE_DIFF_OVERHEAD_BYTES + chars * 2
}

/** One side of a picture's change, its bytes in base64. */
export interface DiffImage {
  mimeType: MediaImageType
  size: number
  data: string
}

/** The two sides of a picture's change; a side is null where the file does not exist. */
export interface DiffImages {
  before: DiffImage | null
  after: DiffImage | null
}

/** A local branch, as the branch switcher lists it. */
export interface BranchInfo {
  name: string
  /** Its tip's commit, or null on an unborn branch. */
  oid: string | null
  /** Its tip's commit time, or null on an unborn branch. */
  committedAt: number | null
  current: boolean
  /** The folder of another worktree that has it checked out, or null. */
  worktree: string | null
  /** True when the branch is merged into the default branch (absent on older hosts). */
  merged?: boolean
  /** Unix ms timestamp of the most recent checkout involving this branch from HEAD's reflog, if known. */
  lastUsedAt?: number | null
}

export interface GitRemote {
  name: string
  url: string
  github: { owner: string; repo: string } | null
  gitlab?: GitLabRepository | null
}

/** The local branches, the most recently committed first, and the repository's remotes. */
/** A remote-tracking branch, such as `origin/main`. */
export interface RemoteBranchInfo {
  name: string
  oid: string
  /** Its tip's commit time. */
  committedAt: number | null
}

/** A tag in the repository, sorted newest-first by creator/committer date. */
export interface TagInfo {
  name: string
  /** Target commit OID (peeled for annotated tags). */
  oid: string
  /** Creation or commit time in Unix milliseconds, or null. */
  createdAt: number | null
}

export interface BranchList {
  branches: BranchInfo[]
  /** The remote-tracking branches, the most recently committed first, without `<remote>/HEAD`. */
  remoteBranches: RemoteBranchInfo[]
  /** Repository tags, newest first; absent on older hosts. */
  tags?: TagInfo[]
  remotes: GitRemote[]
}

/** The result of a write such as a pull or a push: the status after it, and git's output. */
export interface GitOperation {
  status: GitStatus
  log: string
}

/** A single stash entry returned by `git stash list`. */
export interface StashEntry {
  /** Zero-based index on the stash stack matching `ref` (`stash@{<index>}`). */
  index: number
  /** Canonical stash ref (`stash@{0}`, `stash@{1}`, ...). */
  ref: string
  /** Full commit OID of the stash entry. */
  oid: string
  /** Branch parsed from git's `On <branch>:` / `WIP on <branch>:` prefix, or null. */
  branch: string | null
  /** Human-readable stash summary. */
  message: string
  /** Creation time in Unix milliseconds. */
  createdAt: number
}

export const MAX_STASH_MESSAGE_LENGTH = 500
export const MAX_STASH_ENTRIES = 200
export const STASH_REF_RE = /^stash@\{(?:0|[1-9]\d{0,5})\}$/
export const STASH_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/**
 * Validates a canonical git stash reference (`stash@{0}`, `stash@{1}`, ...),
 * rejecting leading dashes, arbitrary revisions, ranges, and whitespace.
 */
export function isValidStashRef(ref: string): boolean {
  return STASH_REF_RE.test(ref)
}

/** Validates a full git commit OID (SHA-1 or SHA-256) identifying a stash entry. */
export function isValidStashOid(oid: string): boolean {
  return STASH_OID_RE.test(oid)
}

/** A local tag pointing to an unpushed commit that does not yet exist on the target remote. */
export interface PushTag {
  name: string
  /** Target commit OID (peeled for annotated tags). */
  oid: string
  annotated: boolean
}

export const MAX_PUSH_TAGS = 200
export const MAX_TAG_NAME_LENGTH = 250

/**
 * Validates a git tag name against `git check-ref-format` rules and rejects a leading `-`
 * so a tag name can never be parsed as a CLI option or refspec separator (`:`).
 */
export function isValidTagName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_TAG_NAME_LENGTH) return false
  if (name.startsWith('-') || name === '@' || name === 'HEAD') return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false
  if (name.includes('..') || name.includes('@{')) return false
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return false
  if (name.endsWith('.')) return false
  for (const component of name.split('/')) {
    if (component.startsWith('.') || component.endsWith('.lock')) return false
  }
  return true
}

export const MAX_TAG_MESSAGE_LENGTH = 65_536

/** Maximum number of commits accepted in a single multi-commit cherry-pick or revert request. */
export const MAX_COMMIT_ACTION_OIDS = 100

/** Operations in progress that can be continued or aborted from Kettu. */
export const GIT_RESUMABLE_OPERATIONS = ['cherry-pick', 'revert'] as const
export type GitResumableOperation = (typeof GIT_RESUMABLE_OPERATIONS)[number]

/** Result of a cherry-pick, revert, or continue that may stop on merge conflicts. */
export interface GitCommitActionResult extends GitOperation {
  conflicted: boolean
  /** Repository-relative paths that still have unresolved merge conflicts. */
  conflicts: string[]
}

/** Structured `data` on a HostError when a commit action or branch/tag write is refused. */
export interface GitCommitActionFailure {
  reason:
    | 'commit-not-found'
    | 'merge-commit'
    | 'already-on-branch'
    | 'branch-exists'
    | 'tag-exists'
    | 'would-overwrite'
    | 'empty'
    | 'no-commits'
    | 'no-operation'
    | 'unsupported-operation'
    | 'operation-changed'
    | 'conflicts-remaining'
  /** Repository-relative files that would be overwritten or still have conflicts. */
  files?: string[]
  oid?: string
  branch?: string
  tag?: string
  log?: string
}

export const GIT_COMMIT_ACTION_METHODS = [
  'git.createBranch',
  'git.createTag',
  'git.cherryPick',
  'git.revert',
  'git.continueOperation',
  'git.abortOperation',
  'git.compareWorkingTree',
  'git.compareCommits',
] as const

export interface GitStashContract {
  // Lists stash entries, newest first (`stash@{0}` first).
  'git.stashes': { params: { projectPath: string }; result: StashEntry[] }
  // Saves working tree changes (optionally restricted to `paths`) onto the stash stack.
  'git.stashPush': {
    params: {
      projectPath: string
      message?: string
      includeUntracked?: boolean
      paths?: string[]
    }
    result: GitOperation
  }
  // Applies a stash entry onto the working tree while keeping it on the stack.
  'git.stashApply': {
    params: { projectPath: string; ref: string; oid?: string }
    result: GitOperation
  }
  // Applies a stash entry and removes it from the stack when it applies cleanly.
  'git.stashPop': {
    params: { projectPath: string; ref: string; oid?: string }
    result: GitOperation
  }
  // Permanently removes a stash entry from the stack.
  'git.stashDrop': {
    params: { projectPath: string; ref: string; oid?: string }
    result: GitOperation
  }
}

export interface GitCommitActionContract {
  // Creates a local branch at commit `from`, switching to it unless `checkout` is false.
  'git.createBranch': {
    params: { projectPath: string; branch: string; from: string; checkout?: boolean }
    result: GitOperation
  }
  // Creates a local tag on commit `oid`, annotated when `message` is non-blank.
  'git.createTag': {
    params: { projectPath: string; name: string; oid: string; message?: string }
    result: GitOperation
  }
  // Cherry-picks one or more commits (oldest to newest) onto HEAD, or stops on conflicts.
  'git.cherryPick': {
    params: { projectPath: string; oid?: string; oids?: string[] }
    result: GitCommitActionResult
  }
  // Reverts one or more commits (newest to oldest) as new commits, or stops on conflicts.
  'git.revert': {
    params: { projectPath: string; oid?: string; oids?: string[] }
    result: GitCommitActionResult
  }
  // Continues an in-progress cherry-pick or revert once conflicts are resolved.
  'git.continueOperation': {
    params: { projectPath: string; kind?: GitResumableOperation }
    result: GitCommitActionResult
  }
  // Aborts an in-progress cherry-pick or revert, restoring the state before it began.
  'git.abortOperation': {
    params: { projectPath: string; kind?: GitResumableOperation }
    result: GitOperation
  }
  // Lists files differing between commit `oid` and the working tree (including untracked files).
  'git.compareWorkingTree': {
    params: { projectPath: string; oid: string }
    result: ChangedFile[]
  }
  // Lists files differing between commit `base` and commit `head`.
  'git.compareCommits': {
    params: { projectPath: string; base: string; head: string }
    result: ChangedFile[]
  }
}

export type RepositoryVisibility = 'private' | 'public'

/** Per-host authentication state observed for the GitLab CLI (`glab`). */
export interface GlabHostAuthState {
  state: 'ready' | 'signed-out'
  account: string | null
}

/**
 * The variables gh takes a github.com token from, before any account it stores. Its
 * `*_ENTERPRISE_TOKEN` ones only reach other hosts, which Kettu never asks gh about.
 */
export const GH_TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const
export type GhTokenVariable = (typeof GH_TOKEN_VARIABLES)[number]

/** Whether git and the GitHub/GitLab CLIs are usable, for Settings > Git and the popover. */
export interface GitTools {
  git: { found: boolean; version: string | null }
  gh: {
    state: 'not-installed' | 'signed-out' | 'ready'
    version: string | null
    account: string | null
    /**
     * With `signed-out`, the variable whose invalid token hides an account gh stores that works.
     * Older hosts never send it.
     */
    invalidTokenVariable?: GhTokenVariable
  }
  glab?: {
    state: 'not-installed' | 'signed-out' | 'ready'
    version: string | null
    /** Per-instance auth state keyed by lowercase `glabHost` or hostname. */
    hosts?: Record<string, GlabHostAuthState>
  }
}

export const GITHUB_PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/

export const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)$/

export const GITHUB_STACK_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/stacks\/(\d+)$/

/** `completed` and `not_planned` are the two ways GitHub closes an issue. */
export type IssueState = 'open' | 'completed' | 'not_planned'

export interface IssueLabel {
  name: string
  color: string // six hex digits, as GitHub keeps them
}

export type IssueStateReason = 'completed' | 'not_planned' | 'duplicate' | 'reopened'

export interface Issue {
  url: string
  owner: string
  repo: string
  number: number
  title: string
  state: IssueState
  /** Native GitHub close/reopen reason when available. */
  stateReason?: IssueStateReason | null
  /** Native GitHub issue planning status name (e.g. Backlog, Todo, In progress, In review). */
  planningStatus?: string | null
  author: PullRequestAuthor | null
  labels: IssueLabel[] // the first few
  labelCount: number
  comments: number
  createdAt: number
  closedAt: number | null
  closedBy: { url: string; number: number; state: PullRequestState } | null
}

/** What an issue URL turned out to be: GitHub also serves a pull request under `/issues/`. */
export type IssueLookup =
  { kind: 'issue'; issue: Issue } | { kind: 'pull'; pullRequest: PullRequest }

export type PullRequestStackState = 'open' | 'closed'

export interface PullRequestStackItem {
  number: number
  url: string
  state: PullRequestState
  /** Head branch name of this layer in the stack, when GitHub returns it. */
  head: string | null
  /** Pull request title, when returned by the endpoint. */
  title: string | null
}

export interface PullRequestStack {
  url: string
  owner: string
  repo: string
  number: number
  /** Optional title if GitHub includes one in the stack payload. */
  title: string | null
  state: PullRequestStackState
  /** Target base branch at the bottom of the stack, such as `main`. */
  base: string | null
  /** Ordered pull requests in the stack, from bottom to top. */
  pullRequests: PullRequestStackItem[]
  createdAt: number | null
  updatedAt: number | null
}

/** Why a pull request stack could not be read without treating it as a hard failure. */
export type StackUnavailableReason =
  'gh-missing' | 'gh-signed-out' | 'not-found' | 'forbidden' | 'timeout' | 'unavailable'

/** What a pull request stack lookup returned: its chain, or why it fell back cleanly. */
export type PullRequestStackLookup =
  | { kind: 'stack'; stack: PullRequestStack }
  | { kind: 'unavailable'; reason: StackUnavailableReason }

/** What any watched GitHub reference lookup produces for the renderer cache. */
export type ReferenceLookup = IssueLookup | PullRequestStackLookup

/** 单个 GitHub 引用（Issue / PR）加载失败的语义分类，供前后端精准区分未找到、未登录与网络错误。 */
export type ReferenceErrorKind =
  'gh-missing' | 'gh-signed-out' | 'not-found' | 'network' | 'unreadable'

/** 匹配 `gh` 瞬态网络故障、超时或服务端 5xx/429 错误。 */
export const TRANSIENT_GH_NETWORK_ERROR =
  /\bEOF\b|unexpected EOF|connection reset|connection refused|broken pipe|timed out|i\/o timeout|tls handshake timeout|context deadline exceeded|client\.timeout|no such host|temporary failure in name resolution|network is unreachable|host is unreachable|no route to host|dial tcp|proxyconnect|error connecting to|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|\bHTTP 5\d\d\b|status code:\s*5\d\d|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|too many requests|\bHTTP 429\b|status code:\s*429/i

/** 匹配 `gh` 真正的未登录或 Token 失效/被撤销类认证错误。 */
export const GENUINE_GH_AUTH_FAILURE =
  /not logged in(?:to)?|you are not logged in|gh auth login|no oauth token|populate the GH_TOKEN|failed to find host|\bHTTP 401\b|\b401 Unauthorized\b|status code:\s*401\b|bad credentials|requires authentication|authentication failed|not authenticated|token\b[^.\n]*\b(?:invalid|expired|revoked|missing|not found)/i

const GH_MISSING_MESSAGE =
  /\bgh\b[^\n]*\bnot installed\b|GitHub CLI(?:\s*\(gh\))?\s+is not installed|未安装\s*GitHub CLI/i

const LOCALIZED_GH_SIGNED_OUT_MESSAGE = /GitHub CLI\s*(?:is not signed in|尚未登录)/i

const REFERENCE_ENTITY_NOT_RESOLVED =
  /Could not resolve to an?\s+(?:issue\s+or\s+pull\s*request|issue|pull\s*request)\b/i

const REPOSITORY_NOT_RESOLVED = /Could not resolve to a Repository\b/i

const REFERENCE_NOT_FOUND_FALLBACK =
  /GraphQL:\s*Could not resolve\b|\bHTTP 404\b|"status"\s*:\s*"404"|no pull requests? found|\b(?:issue|pull\s*request)\s+(?:#\d+\s+)?not\s+found\b|\bcould not find (?:an?\s+)?(?:issue|pull\s*request)\b|此仓库中未找到\s*#\d+|#\d+\s+was not found in this repository/i

/** 判断字符串是否为合法的 `ReferenceErrorKind`。 */
export function isReferenceErrorKind(value: unknown): value is ReferenceErrorKind {
  return (
    value === 'gh-missing' ||
    value === 'gh-signed-out' ||
    value === 'not-found' ||
    value === 'network' ||
    value === 'unreadable'
  )
}

/**
 * 判断错误文本是否明确表示仓库中不存在该 Issue/PR 编号。
 * 排除仅指向仓库本身不可见的 `Could not resolve to a Repository`（例如无权访问的私有仓库）。
 */
export function isReferenceNotFoundMessage(text: string): boolean {
  if (REFERENCE_ENTITY_NOT_RESOLVED.test(text)) return true
  if (REPOSITORY_NOT_RESOLVED.test(text)) return false
  return REFERENCE_NOT_FOUND_FALLBACK.test(text)
}

/** 按优先级将 `gh` 或主机返回的引用错误文本归类为明确的语义类型。 */
export function classifyReferenceErrorMessage(text: string): ReferenceErrorKind {
  if (GH_MISSING_MESSAGE.test(text)) return 'gh-missing'
  if (GENUINE_GH_AUTH_FAILURE.test(text) || LOCALIZED_GH_SIGNED_OUT_MESSAGE.test(text)) {
    return 'gh-signed-out'
  }
  if (TRANSIENT_GH_NETWORK_ERROR.test(text)) return 'network'
  if (isReferenceNotFoundMessage(text)) return 'not-found'
  return 'unreadable'
}

/** Short cooldown before hovering or re-opening a transient network error card triggers reload. */
export const REFERENCE_NETWORK_ERROR_RETRY_MS = 5_000

export interface ReferenceCacheStalenessInput {
  now: number
  staleMs: number
  errorCooldownMs?: number
  inFlight: boolean
  ghReady: boolean
  loadedAt: number | undefined
  failedAt: number | undefined
  pullRequestState: PullRequestState | undefined
  issueState: IssueState | undefined
  stackState: PullRequestStackState | undefined
  stackUnavailable: StackUnavailableReason | undefined
  errorKind: ReferenceErrorKind | undefined
}

/**
 * Decides whether a cached or failed GitHub reference should be re-read on a fresh check (such as
 * opening a hover card). Merged/closed entities and permanent errors stay cached, while transient
 * network failures reload after a short cooldown.
 */
export function isReferenceCacheStale(input: ReferenceCacheStalenessInput): boolean {
  if (input.inFlight) return false
  if (
    (input.stackUnavailable === 'gh-missing' || input.stackUnavailable === 'gh-signed-out') &&
    input.ghReady
  ) {
    return true
  }
  if ((input.errorKind === 'gh-missing' || input.errorKind === 'gh-signed-out') && input.ghReady) {
    return true
  }
  const cooldown = Math.min(
    input.staleMs,
    input.errorCooldownMs ?? REFERENCE_NETWORK_ERROR_RETRY_MS,
  )
  if (input.pullRequestState !== undefined) {
    if (input.pullRequestState !== 'open' && input.pullRequestState !== 'draft') return false
    if (
      input.errorKind === 'network' &&
      input.failedAt !== undefined &&
      input.now - input.failedAt < cooldown
    ) {
      return false
    }
    return input.loadedAt === undefined || input.now - input.loadedAt >= input.staleMs
  }
  if (input.issueState !== undefined && input.issueState !== 'open') return false
  if (input.stackState !== undefined && input.stackState !== 'open') return false
  if (input.errorKind === 'network') {
    return input.failedAt === undefined || input.now - input.failedAt >= cooldown
  }
  if (input.loadedAt === undefined || input.now - input.loadedAt < input.staleMs) return false
  if (input.stackState !== undefined) return true
  if (input.stackUnavailable !== undefined) {
    return input.stackUnavailable === 'timeout' || input.stackUnavailable === 'unavailable'
  }
  return input.issueState === 'open'
}

/** A GitHub repository identified by its owner and repository name. */
export interface GitHubRepository {
  owner: string
  repo: string
}

/** A compact issue or pull request entry returned for the composer `#` reference picker. */
export type RepositoryReferenceItem =
  | {
      kind: 'issue'
      owner: string
      repo: string
      number: number
      title: string
      url: string
      state: IssueState
      updatedAt: number
    }
  | {
      kind: 'pull'
      owner: string
      repo: string
      number: number
      title: string
      url: string
      state: PullRequestState
      updatedAt: number
    }

/** Why listing or searching repository issues/PRs degraded cleanly without blocking typing. */
export type RepositoryReferenceUnavailableReason =
  | 'gh-missing'
  | 'gh-signed-out'
  | 'timeout'
  | 'failed'
  // Only an exact number lookup tells these apart; a search reports them as `failed`.
  | 'repo-not-found'
  | 'forbidden'
  | 'rate-limited'
  | 'network'

/** True for a query an exact lookup takes: a positive integer GraphQL's `Int` holds. */
export function isExactReferenceNumber(query: string): boolean {
  return /^[1-9]\d{0,9}$/.test(query) && Number(query) <= 2_147_483_647
}

/** What `git.searchReferences` is asked: recent issues and PRs, or a search by number or title. */
export interface RepositoryReferenceSearchParams {
  owner: string
  repo: string
  query: string
  /** Reads only the issue or PR numbered `query`, which must be a positive integer. */
  exact?: boolean
  /** Skips what was cached, for a retry. */
  fresh?: boolean
}

/** Read-only repository issue/PR search outcome for the composer `#` picker. */
export type RepositoryReferenceSearchResult =
  | {
      kind: 'ok'
      items: RepositoryReferenceItem[]
      /** The repository as GitHub spells it, from an exact lookup on a host that reads it. */
      repository?: GitHubRepository
    }
  | { kind: 'unavailable'; reason: RepositoryReferenceUnavailableReason; message?: string }

/** A pull request, issue, or pull request stack a reply names, by its canonical URL. */
export interface GitHubReference {
  kind: 'pull' | 'issue' | 'stack'
  owner: string
  repo: string
  number: number
  url: string
}

/** The reference a github.com pull request, issue, or stack URL names; null for anything else. */
export function githubReferenceOf(url: string): GitHubReference | null {
  const pull = GITHUB_PULL_REQUEST_URL.exec(url)
  const issue = pull ? null : GITHUB_ISSUE_URL.exec(url)
  const stack = pull || issue ? null : GITHUB_STACK_URL.exec(url)
  const match = pull ?? issue ?? stack
  if (!match || !isRepositoryName(match[2]!) || !GITHUB_LOGIN.test(match[1]!)) return null
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number < 1) return null
  const kind: GitHubReference['kind'] = pull ? 'pull' : issue ? 'issue' : 'stack'
  return { kind, owner: match[1]!, repo: match[2]!, number, url }
}

/**
 * The pull request, issue, or pull request stack a github.com link points into, such as its files
 * tab or one of its comments, by its canonical URL; null for any other link.
 */
export function githubReferenceFromLink(href: string): GitHubReference | null {
  const url = URL.parse(href)
  if (!url || url.protocol !== 'https:' || url.port !== '') return null
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null
  if (url.username || url.password) return null
  const [owner, repo, kind, number] = url.pathname.split('/').slice(1)
  if (!owner || !repo || !number || (kind !== 'pull' && kind !== 'issues' && kind !== 'stacks'))
    return null
  if (!/^\d+$/.test(number)) return null
  return githubReferenceOf(`https://github.com/${owner}/${repo}/${kind}/${Number(number)}`)
}

// `github.com/owner/repo/pull/12` as text writes it without `https://`, with `www.` or without,
// and the part of it a link points into. Not after a letter, a dot, `@`, a slash or what a query
// holds, so `gist.github.com`, a path such as `src/github.com/...`, an email and an address
// inside another link stay out; in ASCII, so CJK punctuation right after it stays out too.
const SCHEMELESS_GITHUB_LINK =
  /(?<![\w.@/:=?&%#~+-])(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull|stacks)\/\d+(?:[/?#][\w\-./?#=&%~+:@!$*,;]*)?(?![\w-])/g

/** Where text writes a link, and the full address it stands for. */
export interface TextLink {
  from: number
  to: number
  url: string
}

/**
 * The github.com pull request and issue links text writes without `https://`, such as
 * `github.com/owner/repo/issues/12`, each without the punctuation that ends a sentence after it
 * and with the `https://` address it stands for, which names the same reference.
 */
export function schemelessGitHubLinks(text: string): TextLink[] {
  const links: TextLink[] = []
  for (const match of text.matchAll(SCHEMELESS_GITHUB_LINK)) {
    const written = match[0].replace(/[.,;:!?]+$/, '')
    const url = `https://${written}`
    if (githubReferenceFromLink(url)) {
      links.push({ from: match.index, to: match.index + written.length, url })
    }
  }
  return links
}

/** The `https://` address of text that is all one such link, else null. */
export function schemelessGitHubUrl(text: string): string | null {
  const [link] = schemelessGitHubLinks(text)
  return link && link.from === 0 && link.to === text.length ? link.url : null
}

/** A canonical URL for `owner/repo#number`; GitHub redirects `/issues/<n>` to a pull request. */
export function githubIssueUrl(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/issues/${number}`
}

/** A backtick-delimited inline code span `[from, to)` inside a single text block. */
export interface TextSpan {
  from: number
  to: number
}

/**
 * Finds CommonMark inline code spans delimited by matching runs of backticks within `text`
 * (without crossing a blank line). Unmatched backtick runs stay ordinary text.
 */
export function inlineCodeSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] !== '`') {
      i++
      continue
    }
    const openStart = i
    while (i < text.length && text[i] === '`') i++
    const ticks = i - openStart
    let j = i
    let matchedEnd = -1
    while (j < text.length) {
      if (
        (text[j] === '\n' && text[j + 1] === '\n') ||
        (text[j] === '\r' && text[j + 1] === '\n' && text[j + 2] === '\r' && text[j + 3] === '\n')
      ) {
        break
      }
      if (text[j] === '`') {
        const closeStart = j
        while (j < text.length && text[j] === '`') j++
        if (j - closeStart === ticks) {
          matchedEnd = j
          break
        }
      } else {
        j++
      }
    }
    if (matchedEnd !== -1) {
      spans.push({ from: openStart, to: matchedEnd })
      i = matchedEnd
    }
  }
  return spans
}

/** A `#123` or `owner/repo#123` GitHub reference found in prose text. */
export interface TextGitHubReference {
  from: number
  to: number
  owner: string | null
  repo: string | null
  number: number
}

// `owner/repo#12` or `#12`, starting with a non-zero digit so `#0` and `#000000` stay out, not
// after identifier/path/entity/email/hash characters, and not followed by identifier/hyphen chars
// so `#L10`, `#ff0000`, `foo#123`, `&#123;`, `##123`, and `#123-foo` stay plain text.
const TEXT_GITHUB_REFERENCE =
  /(?<![\w/&#.@-])(?:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([\w.-]{1,100}))?#([1-9]\d{0,8})(?![\w-])/g

/**
 * Finds `#123` and `owner/repo#123` references in `text`, optionally skipping CommonMark inline
 * code spans. Callers without an associated repository should ignore bare (`owner === null`) refs.
 */
export function githubTextReferences(
  text: string,
  options?: { skipInlineCode?: boolean },
): TextGitHubReference[] {
  const skipSpans = options?.skipInlineCode ? inlineCodeSpans(text) : []
  const inCode = (from: number, to: number) =>
    skipSpans.some((span) => from < span.to && to > span.from)
  const found: TextGitHubReference[] = []
  for (const match of text.matchAll(TEXT_GITHUB_REFERENCE)) {
    const [whole, owner, repo, rawNumber] = match
    if (repo && !isRepositoryName(repo)) continue
    const from = match.index
    const to = from + whole.length
    if (inCode(from, to)) continue
    const number = Number(rawNumber)
    if (!Number.isSafeInteger(number) || number < 1) continue
    found.push({ from, to, owner: owner ?? null, repo: repo ?? null, number })
  }
  return found
}

/**
 * Resolves `#123` (and `owner/repo#123`) text references to canonical GitHub URLs when `repo` is
 * associated with the current project. Without an associated repository, returns an empty list so
 * plain-text input stays untouched.
 */
export function githubShortReferenceLinks(
  text: string,
  repo: GitHubRepository | null,
  options?: { skipInlineCode?: boolean },
): TextLink[] {
  if (!repo) return []
  const refs = githubTextReferences(text, { skipInlineCode: options?.skipInlineCode ?? true })
  return refs.map((ref) => ({
    from: ref.from,
    to: ref.to,
    url: githubIssueUrl(ref.owner ?? repo.owner, ref.repo ?? repo.repo, ref.number),
  }))
}

/** Canonical URL when `text` is exclusively a single `owner/repo#123` reference, else null. */
export function qualifiedGitHubRefUrl(text: string): string | null {
  const [ref] = githubTextReferences(text)
  if (!ref || ref.from !== 0 || ref.to !== text.length || !ref.owner || !ref.repo) return null
  return githubIssueUrl(ref.owner, ref.repo, ref.number)
}

/** A GitHub user's login, an enterprise one with its `_shortcode`, or a bot's `<slug>[bot]`. */
export const GITHUB_LOGIN = /^[A-Za-z0-9][\w-]{0,99}(?:\[bot\])?$/

const REPOSITORY_NAME = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/

/** Whether GitHub accepts `name` as a repository name. */
export function isRepositoryName(name: string): boolean {
  return REPOSITORY_NAME.test(name) && name !== '.' && name !== '..'
}

/**
 * Where a session's worktree stands. `removed`: Kettu removed its folder and kept the branch, so
 * the next message recreates it; `missing`: the folder went away outside Kettu; `gone`: the
 * branch is gone too, and the session is read-only.
 */
export type WorktreeState =
  'creating' | 'setup' | 'setup-failed' | 'ready' | 'missing' | 'removed' | 'gone'

/** Why a worktree's preparation stopped, for the session's failure note. */
export interface WorktreeFailure {
  stage: 'copy' | 'setup'
  exitCode: number | null // null when the command did not exit on its own
  message: string
  /** Set when the setup command ran out of time and was stopped. */
  timedOut?: true
  /** With `timedOut`: the limit it ran into. */
  minutes?: number
}

/** One linked repository worktree inside a multi-repository session task folder. */
export interface WorktreeRepositoryRecord {
  /** Source repository root on disk. */
  repo: string
  /** Linked worktree path inside the task folder. */
  path: string
  base: string
  baseOid: string
}

/** A repository kept on disk during task-folder removal, with why it was not removed. */
export interface WorktreeKeptRepository {
  repo: string
  path: string
  reason: string
}

/** The worktree a session works in, as its summary carries it. */
export interface SessionWorktree {
  path: string
  /** Working directory inside the task folder matching projectPath; omitted when equal to `path`. */
  cwd?: string
  branch: string
  base: string // the ref it was cut from, as named when it was created
  baseOid: string
  /** Linked repository worktrees inside a task folder; absent for single-repository worktrees. */
  repositories?: WorktreeRepositoryRecord[]
  /** Repositories left behind after a partial removal (e.g. uncommitted changes). */
  kept?: WorktreeKeptRepository[]
  /** Commits its removal left no branch for, until the app restarts. */
  saved?: WorktreeSavedCommits[]
  state: WorktreeState
  failure?: WorktreeFailure // with state 'setup-failed'
  /**
   * True when this worktree was imported from an external CLI session rather than created by Kettu.
   * Kettu never includes external worktrees in automatic cleanup or deletion.
   */
  externalWorktree?: true
}

/** 判断工作树元数据是否损坏不可读（存储层空路径/空分支兜底占位，绝不可自动恢复或回落项目目录）。 */
export function isWorktreeUnreadable(
  worktree: Pick<SessionWorktree, 'path' | 'branch'> | undefined,
): boolean {
  return worktree !== undefined && (worktree.path === '' || worktree.branch === '')
}

/** Per-repository inspection details for a task-folder worktree. */
export interface WorktreeRepositoryInspection {
  repo: string
  path: string
  exists: boolean
  branchExists: boolean
  head: string | null
  uncommitted: number
  unpushed: number
  merged: boolean
  checkout?: string
  commits?: WorktreeCommit[]
  unsavedHead?: true
  unsaved?: WorktreeUnsavedCommits
  unlisted?: true
  unreachable?: true
}

/** A commit as the question about removing a worktree lists it. */
export interface WorktreeCommit {
  oid: string
  subject: string
}

/** The commits only the folder's own checkout leads to. */
export interface WorktreeUnsavedCommits {
  /** The other local branch checked out there, which keeps them; null when no branch does. */
  branch: string | null
  count: number
  /** The newest of them. */
  commits: WorktreeCommit[]
}

/** Commits a removal left no branch for, under a ref of Kettu's own until `until`. */
export interface WorktreeSavedCommits {
  repo: string
  ref: string
  count: number
  until: number
}

/** How long removed commits stay reachable. */
export const SAVED_COMMITS_DAYS = 30

/** Why a repository of a worktree nobody was asked about stays on disk. */
export interface WorktreeHold {
  repo: string
  path: string
  /** `unknown`: it cannot be checked, such as on a drive that is not there. */
  why: 'uncommitted' | 'unpushed' | 'unknown' | 'failed'
  /** The files or commits. */
  count?: number
  /** What Git said, with `failed`. */
  message?: string
}

/** A worktree's state when the user is asked what to remove. */
export interface WorktreeInspection {
  /** The folder is there and git lists it as a worktree of the project. */
  exists: boolean
  /** The branch is still there. */
  branchExists: boolean
  /** The branch's tip, or null without a branch. */
  head: string | null
  /** Changed, staged and untracked files in the worktree; 0 when it is gone. */
  uncommitted: number
  /** Commits on the branch that no remote branch has. */
  unpushed: number
  /** Every change of the branch is already in its base, by ancestry or as a squash merge. */
  merged: boolean
  /** The commit checked out in the folder; absent when it cannot be read and from older hosts. */
  checkout?: string
  /** The newest of the branch's commits that are neither pushed nor merged. */
  commits?: WorktreeCommit[]
  /**
   * Set when the folder has a commit checked out that is not the branch's and is neither pushed
   * nor merged, or cannot be read.
   */
  unsavedHead?: true
  /** With `unsavedHead`, when it can be read: the commits. */
  unsaved?: WorktreeUnsavedCommits
  /** Set when the folder is there but git no longer lists it, so its files cannot be checked. */
  unlisted?: true
  /** Set when the folder may be on a drive that is not there, so nothing says it is gone. */
  unreachable?: true
  /** Per-repository inspection entries for a task-folder worktree. */
  repositories?: WorktreeRepositoryInspection[]
}

/** Default threshold at or below which multi-repo worktrees select all valid repositories. */
export const WORKTREE_DEFAULT_REPO_LIMIT = 8

/** How a project prepares and names the worktrees of its sessions. */
export interface ProjectWorktreeSettings {
  branchTemplate: string
  copy: string[] // literal paths relative to the project, besides its .worktreeinclude
  setup: string | null // the command run in a new worktree
  waitForSetup: boolean // the first message waits for the command
  /**
   * How long the command may run before it is stopped. Hosts that know it always answer it; when a
   * client leaves it out of a save, the host keeps what it has.
   */
  setupMinutes?: SetupMinutes
  /** Default repositories selected for multi-repo worktrees; omitted uses the <= 8 rule. */
  repositories?: 'all' | string[]
  /** Project-level override for new sessions' default workspace; omitted or 'inherit' follows global. */
  defaultWorkspace?: ProjectNewSessionWorkspace
  /**
   * Lets a Bot start work that changes files on the project's current branch, without a worktree,
   * when it asks for that. Hosts that know it always answer it; when a client leaves it out of a
   * save, the host keeps what it has.
   */
  botsOnCurrentBranch?: boolean
}

/** The limits a project can choose for its setup command. */
export const SETUP_MINUTES = [10, 30, 60] as const
export type SetupMinutes = (typeof SETUP_MINUTES)[number]
export const DEFAULT_SETUP_MINUTES: SetupMinutes = 10

export function isSetupMinutes(value: unknown): value is SetupMinutes {
  return (SETUP_MINUTES as readonly unknown[]).includes(value)
}

export const DEFAULT_BRANCH_TEMPLATE = 'kettu/{slug}'

export const DEFAULT_WORKTREE_SETTINGS: ProjectWorktreeSettings = {
  branchTemplate: DEFAULT_BRANCH_TEMPLATE,
  copy: [],
  setup: null,
  waitForSetup: true,
}

/**
 * Turns on `core.longpaths` for every git a process starts on Windows, through git's environment
 * variables after those already set, so no repository's config is changed.
 */
export function withLongPaths<E extends Record<string, string | undefined>>(
  env: E,
  platform: Platform,
): E {
  if (platform !== 'win32') return env
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10)
  const index = Number.isInteger(count) && count >= 0 ? count : 0
  return {
    ...env,
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'core.longpaths',
    [`GIT_CONFIG_VALUE_${index}`]: 'true',
  }
}

/** Where a project's repository comes from: the project folder, found inside it, or added. */
export type ProjectRepositorySource = 'root' | 'discovered' | 'added'

/** A light summary of one repository of a project, for choosing which one to look at. */
export interface RepositorySummary {
  /** The folder as the project lists it; every `git.*` request takes it as `projectPath`. */
  root: string
  name: string
  source: ProjectRepositorySource
  branch: string | null // null when detached, unborn or unreadable
  /** The commit a detached HEAD is at, which stands in for the branch's name; absent on older hosts. */
  detachedAt?: string
  upstream: string | null // null: not published
  ahead: number
  behind: number
  /** Changed, untracked and conflicted entries, each counted once. */
  changed: number
  github: { owner: string; repo: string } | null
  gitlab?: GitLabRepository | null
  /** Set when the repository has no commits yet (unborn HEAD). */
  unborn?: true
  /** Set when git could not read it, such as when it stopped being a repository. */
  failed?: true
}

export const MAX_BRANCH_NAME_LENGTH = 250

/**
 * Validates a git branch name against `git check-ref-format --branch` rules and rejects a leading
 * `-` so a branch name can never be parsed as a CLI option.
 */
export function isValidBranchName(name: string): boolean {
  if (name === '' || name.length > MAX_BRANCH_NAME_LENGTH || name === '@' || name === 'HEAD') {
    return false
  }
  if (name.startsWith('-') || name.startsWith('/')) return false
  if (name.endsWith('/') || name.endsWith('.')) return false
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false
  if ([...name].some((char) => char <= ' ' || char === '\u007f')) return false
  if (/[~^:?*[\\]/.test(name)) return false
  return name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
}

/**
 * Validates a canonical ref filter passed to `git.graph` (`refs/heads/*`, `refs/remotes/*`, or
 * `refs/tags/*`), rejecting CLI flags, revision ranges, reflogs, and arbitrary paths.
 */
export function isValidGraphRef(ref: string): boolean {
  if (ref.startsWith('refs/heads/')) return isValidBranchName(ref.slice('refs/heads/'.length))
  if (ref.startsWith('refs/remotes/')) {
    const rest = ref.slice('refs/remotes/'.length)
    return rest.includes('/') && isValidBranchName(rest)
  }
  if (ref.startsWith('refs/tags/')) return isValidTagName(ref.slice('refs/tags/'.length))
  return false
}

interface GithubRepository {
  owner: string
  repo: string
}

/** Whether two remotes name one GitHub repository; GitHub ignores the case of both parts. */
export function sameGithubRepository(a: GithubRepository, b: GithubRepository): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
  )
}

/** Whether two remotes name one GitLab project. */
export function sameGitlabProject(a: GitLabRepository, b: GitLabRepository): boolean {
  return a.host === b.host && gitlabFullPath(a).toLowerCase() === gitlabFullPath(b).toLowerCase()
}

/** Where the branch is on its remote, also when a plain push would refuse its other name. */
function pushedBranchOf(
  status: Pick<GitStatus, 'remote' | 'push'>,
): Pick<Extract<PushTarget, { kind: 'remote' }>, 'github' | 'gitlab' | 'branch'> | null {
  const { push, remote } = status
  if (push?.kind === 'remote') return push
  if (push?.kind === 'otherName' && remote && push.upstream.startsWith(`${remote.name}/`)) {
    const elsewhere = push.github || push.gitlab
    return {
      github: elsewhere ? (push.github ?? null) : remote.github,
      gitlab: (elsewhere ? push.gitlab : remote.gitlab) ?? null,
      branch: push.upstream.slice(remote.name.length + 1),
    }
  }
  return null
}

/** The repository a branch's pull request belongs to, and its head there. */
export interface PullRequestTarget {
  repository: GithubRepository
  /** The head as gh and GitHub name it: `branch`, or `owner:branch` from another repository. */
  head: string
  headOwner: string
  branch: string
  crossRepository: boolean
}

/**
 * The pull request target of the checked out branch, for creating one and for finding it alike:
 * the repository of the branch's remote unless `repository` names another. Null when the branch is
 * pushed to no GitHub repository.
 */
export function pullRequestTargetOf(
  status: Pick<GitStatus, 'remote' | 'push'>,
  repository: GithubRepository | null = status.remote?.github ?? null,
): PullRequestTarget | null {
  const pushed = pushedBranchOf(status)
  if (!repository || !pushed?.github) return null
  const crossRepository = !sameGithubRepository(repository, pushed.github)
  return {
    repository,
    head: crossRepository ? `${pushed.github.owner}:${pushed.branch}` : pushed.branch,
    headOwner: pushed.github.owner,
    branch: pushed.branch,
    crossRepository,
  }
}

/** The GitLab counterpart of `PullRequestTarget`. */
export interface MergeRequestTarget {
  project: GitLabRepository
  branch: string
  /** Whether the source branch is in another project; null when either may be. */
  crossProject: boolean | null
}

export function mergeRequestTargetOf(
  status: Pick<GitStatus, 'remote' | 'push' | 'head'>,
): MergeRequestTarget | null {
  const project = status.remote?.gitlab
  if (!project || status.head.oid === null || status.head.branch === null) return null
  const pushed = pushedBranchOf(status)
  if (!pushed?.gitlab) return { project, branch: status.head.branch, crossProject: null }
  return {
    project,
    branch: pushed.branch,
    crossProject: !sameGitlabProject(project, pushed.gitlab),
  }
}

function isCrossRepoForkPush(status: Pick<GitStatus, 'remote' | 'push'>): boolean {
  const target = status.push?.kind === 'remote' ? status.push : null
  if (!target) return false
  if (status.remote?.github && target.github) {
    return !sameGithubRepository(target.github, status.remote.github)
  }
  if (status.remote?.gitlab && target.gitlab) {
    return !sameGitlabProject(target.gitlab, status.remote.gitlab)
  }
  return false
}

/**
 * True when HEAD is on the repository's default branch and pushing targets the same repository
 * (not a cross-repository fork PR where `fork:main -> upstream:main` is valid).
 */
export function isSameRepoDefaultBranch(
  status: Pick<GitStatus, 'head' | 'defaultBranch' | 'remote' | 'push'>,
): boolean {
  if (
    status.head.detached ||
    status.head.oid === null ||
    status.head.branch === null ||
    status.defaultBranch === null
  ) {
    return false
  }
  if (isCrossRepoForkPush(status)) return false
  const targetBranch = status.push?.kind === 'remote' ? status.push.branch : status.head.branch
  return targetBranch === status.defaultBranch
}

/**
 * True when `base` and `headBranch` identify the exact same branch in the same repository, making
 * a pull request invalid until either the base or the head branch changes.
 */
export function isSamePullRequestBranch(
  status: Pick<GitStatus, 'remote' | 'push'>,
  base: string,
  headBranch: string,
): boolean {
  const trimmedBase = base.trim()
  const trimmedHead = headBranch.trim()
  if (trimmedBase === '' || trimmedHead === '') return false
  if (isCrossRepoForkPush(status)) return false
  return trimmedBase === trimmedHead
}

/** Distinct changed files, or the sum of the counts from an older host that sends no total. */
export function changedFileCount(changes: GitStatus['changes']): number {
  return (
    changes.changed ?? changes.staged + changes.unstaged + changes.untracked + changes.conflicted
  )
}

export interface DefaultBranchPendingWork {
  dirtyCount: number
  committableCount: number
  aheadCount: number
  hasConflicts: boolean
  hasOperation: boolean
}

/** Summarizes uncommitted edits, unpushed ahead commits, and blocking operations on a branch. */
export function defaultBranchPendingWork(
  status: Pick<GitStatus, 'changes' | 'upstream' | 'base' | 'operation'>,
): DefaultBranchPendingWork {
  const { conflicted } = status.changes
  const dirtyCount = changedFileCount(status.changes)
  const committableCount = dirtyCount - conflicted
  const aheadCount = status.upstream?.ahead ?? status.base?.ahead ?? 0
  return {
    dirtyCount,
    committableCount,
    aheadCount,
    hasConflicts: conflicted > 0,
    hasOperation: status.operation !== null,
  }
}

export type BoardPrDisabledReason =
  'busy' | 'noBranch' | 'noRemote' | 'operation' | 'defaultBranchClean' | 'defaultBranch'

export type BoardPrAction =
  | { kind: 'open-existing'; enabled: true; prNumber: number }
  | { kind: 'open-create'; enabled: true; unpublished: boolean }
  | {
      kind: 'default-branch-guide'
      enabled: true
      defaultBranch: string
      dirtyCount: number
      aheadCount: number
    }
  | { kind: 'disabled'; enabled: false; reason: BoardPrDisabledReason }

/**
 * Resolves what the Board Git card's Pull Request button should do:
 * - Existing PR: always open it.
 * - Clean same-repo default branch: disable with a clear reason.
 * - Same-repo default branch with local edits or unpushed commits (GitHub): allow one-step guide.
 * - Feature branch (including unpublished branches without an upstream) or fork: allow direct PR form.
 */
export function evaluateBoardPrAction(
  status: GitStatus,
  branchPr: Pick<PullRequest, 'number'> | null,
  busy: boolean,
): BoardPrAction {
  if (branchPr) {
    return { kind: 'open-existing', enabled: true, prNumber: branchPr.number }
  }
  if (busy) {
    return { kind: 'disabled', enabled: false, reason: 'busy' }
  }
  if (status.head.detached || !status.head.oid || !status.head.branch) {
    return { kind: 'disabled', enabled: false, reason: 'noBranch' }
  }
  if (!status.remote) {
    return { kind: 'disabled', enabled: false, reason: 'noRemote' }
  }
  if (isSameRepoDefaultBranch(status)) {
    const pending = defaultBranchPendingWork(status)
    if (pending.hasConflicts || pending.hasOperation) {
      return { kind: 'disabled', enabled: false, reason: 'operation' }
    }
    if (pending.dirtyCount === 0 && pending.aheadCount === 0) {
      return { kind: 'disabled', enabled: false, reason: 'defaultBranchClean' }
    }
    if (!status.remote.github) {
      return { kind: 'disabled', enabled: false, reason: 'defaultBranch' }
    }
    return {
      kind: 'default-branch-guide',
      enabled: true,
      defaultBranch: status.defaultBranch!,
      dirtyCount: pending.committableCount,
      aheadCount: pending.aheadCount,
    }
  }
  const unpublished = !status.upstream && !status.head.detached && !!status.head.oid
  return { kind: 'open-create', enabled: true, unpublished }
}

export type BranchNameValidation = 'ok' | 'empty' | 'invalid' | 'exists' | 'sameAsBase'

/** Validates a candidate feature branch name before running `git switch --create`. */
export function validatePrBranchName(
  rawName: string,
  existingBranches: readonly string[],
  baseBranch: string | null,
): BranchNameValidation {
  const name = rawName.trim()
  if (name === '') return 'empty'
  if (!isValidBranchName(name)) return 'invalid'
  if (baseBranch !== null && name === baseBranch) return 'sameAsBase'
  if (existingBranches.includes(name)) return 'exists'
  return 'ok'
}

const CONVENTIONAL_PREFIX_RE =
  /^(feat|fix|docs|refactor|chore|test|perf|style|build|ci)(?:\([^)]*\))?!?:\s*/i

/** Suggests a clean, unique feature branch name for moving work off the default branch. */
export function suggestPrBranchName(
  status: Pick<GitStatus, 'defaultBranch' | 'commits'>,
  existingBranches: readonly string[],
): string {
  const taken = new Set(existingBranches)
  if (status.defaultBranch) taken.add(status.defaultBranch)

  let prefix = 'feat'
  let slug = ''
  const subject = status.commits[0]?.subject?.trim() ?? ''
  if (subject !== '') {
    const match = CONVENTIONAL_PREFIX_RE.exec(subject)
    let rest = subject
    if (match) {
      prefix = match[1]!.toLowerCase()
      rest = subject.slice(match[0].length)
    }
    slug = rest
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36)
      .replace(/-+$/g, '')
  }

  const baseCandidate = slug.length >= 3 ? `${prefix}/${slug}` : 'feat/changes'
  const safeBase = isValidBranchName(baseCandidate) ? baseCandidate : 'feat/changes'
  if (!taken.has(safeBase)) return safeBase
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${safeBase}-${suffix}`
    if (!taken.has(candidate) && isValidBranchName(candidate)) return candidate
  }
  return `${safeBase}-pr`
}

export type DefaultBranchPrStep = 'createBranch' | 'commit' | 'push'

/** Computes the remaining ordered steps needed to move default-branch work onto a pushed PR branch. */
export function planDefaultBranchPrSteps(
  status: Pick<
    GitStatus,
    'head' | 'defaultBranch' | 'remote' | 'push' | 'changes' | 'upstream' | 'base' | 'operation'
  >,
): DefaultBranchPrStep[] {
  const steps: DefaultBranchPrStep[] = []
  const onDefault = isSameRepoDefaultBranch(status)
  const pending = defaultBranchPendingWork(status)
  if (onDefault) steps.push('createBranch')
  if (pending.committableCount > 0) steps.push('commit')
  const needsPush =
    onDefault ||
    pending.committableCount > 0 ||
    (status.push?.kind === 'remote' &&
      (status.push.setUpstream || (status.upstream?.ahead ?? 0) > 0))
  if (needsPush) steps.push('push')
  return steps
}

export interface GitDiffContract {
  // ref null: the working tree against HEAD; otherwise ref against baseRef (or its first parent),
  // or ref against the working tree when `toWorkingTree` is true.
  'git.fileDiff': {
    params: {
      projectPath: string
      path: string
      oldPath: string | null
      ref: string | null
      baseRef?: string | null
      toWorkingTree?: boolean
    }
    result: FileDiff
  }
  // Both sides of a changed picture; null when either cannot be shown. A host up to
  // 0.1.106 has no such method.
  'git.diffImages': {
    params: {
      projectPath: string
      path: string
      oldPath: string | null
      ref: string | null
      baseRef?: string | null
      toWorkingTree?: boolean
    }
    result: DiffImages | null
  }
  // Short redacted output explaining why each failing check of the current PR failed.
  'git.checkFailures': {
    params: { projectPath: string; url: string }
    result: CheckRunFailure[]
  }
  // Files changed by the current branch's pull or merge request, with its resolved base/head OIDs.
  'git.pullRequestFiles': {
    params: { projectPath: string; url: string }
    result: PullRequestFiles
  }
  // Merges it as the user saw it: another head or base refuses with a `MergeFailure`. Only a window
  // of the app or a paired device may ask.
  'git.mergePullRequest': {
    params: {
      projectPath: string
      url: string
      headOid: string
      base: string
      method: MergeMethod
      deleteBranch?: boolean
    }
    result: PullRequest
  }
  // Puts one working-tree change back to HEAD, verifying both sides match what the user saw.
  'git.revertDiffChange': {
    params: {
      projectPath: string
      path: string
      oldPath: string | null
      oldVersion: string
      newVersion: string
      change: DiffChangeRef
    }
    result: { status: GitStatus } & DiffRevertOutcome
  }
  // Undoes a recent single-change revert while neither HEAD nor the working-tree file moved.
  'git.undoRevertDiffChange': {
    params: {
      projectPath: string
      path: string
      oldPath: string | null
      oldVersion: string
      currentVersion: string
      undoToken: string
    }
    result: { status: GitStatus } & DiffUndoRevertOutcome
  }
}
