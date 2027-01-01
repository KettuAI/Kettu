// The git service's interface, as the rest of the agent host uses it.

import type { AutoFixContext } from '@shared/autofix'
import type {
  ReferencePullChecks,
  ReferencePullFiles,
  ReferencePullThreads,
  ReferenceThread,
  ReferenceThreadItem,
  ReferenceThreadPage,
} from '@shared/git-thread'
import type {
  DiffRevertOutcome,
  DiffUndoRevertOutcome,
  PartialFileCommit,
} from '@shared/diff-change'
import type {
  BranchGraphFilter,
  BranchGraphPage,
  BranchList,
  ChangedFile,
  ChangeTarget,
  CheckRunFailure,
  CommitAuthorAvatarLookupEntry,
  CommitDetails,
  DiffImages,
  FileDiff,
  GitCommitActionResult,
  GitOperation,
  GitResumableOperation,
  GitStatus,
  GitTools,
  IssueLookup,
  LogCommit,
  MergeOptions,
  PullRequest,
  PullRequestFiles,
  PullRequestStackLookup,
  PullRequestState,
  PushTag,
  ReferenceLookup,
  RepositoryReferenceSearchResult,
  RepositorySummary,
  RepositoryVisibility,
  StashEntry,
} from '@shared/git'
import type {
  PullRequestDiscussionComment,
  PullRequestDiscussions,
  ReplyPullRequestDiscussionRequest,
  ResolvePullRequestDiscussionRequest,
} from '@shared/git-discussions'
import type { CreateBranchWorktreeResult, SwitchBranchOptions } from '@shared/git-switch'
import type { GitEntry, ToolEntry, ToolKind } from '@shared/thread'
import type { EncodingChoice } from '../text-encoding/decode'
import type { CommitContext } from './commit-context'
import type { MergeRequest } from './merge'
import type { PullRequestContext, PullRequestContextOptions } from './pull-request-context'
import type { RepositoryTarget } from './repositories'
import type {
  FileWriteLock,
  RevertDiffChangeRequest,
  UndoRevertDiffChangeRequest,
} from './revert-change'
import type { StarCheck } from './star'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A git event for a session's thread; the session gives it its `g:<n>` id and `after`. */
export type GitEventDraft = DistributiveOmit<GitEntry, 'id' | 'after'>

/** What the git service reads from a finished tool call to attribute repository events. */
export interface ToolCallOutcome {
  toolKind: ToolKind
  status: ToolEntry['status']
  title?: string
  rawInput?: string
  output: string
}

export interface BranchPullRequest {
  number: number
  state: PullRequestState
  url: string
  failing: boolean // open with a failing check
}

export interface GitServiceDeps {
  /** The resolved agent environment, so git and gh are found as the agents find them. */
  env: NodeJS.ProcessEnv
  /** Waited for before a command that reaches the network; `setEnvironment` may come meanwhile. */
  ready?: (pool: 'network' | 'gh') => Promise<void>
  /** Whether a plugin is told of pull requests that change, also while no window can be seen. */
  followsPullRequests?: () => boolean
  log(level: 'info' | 'warn' | 'error', message: string): void
}

export interface GitServiceApi {
  /** Refreshes now, coalesced with a run already in flight, and returns the status. */
  status(projectPath: string): Promise<GitStatus>
  /** Keeps a project live for one subscriber, such as a renderer port. */
  retain(projectPath: string, subscriberId: string): void
  release(projectPath: string, subscriberId: string): void
  releaseAll(subscriberId: string): void
  /**
   * Whether nobody can see a window or a device, which subscribes under the same id: it is hidden
   * or in the background. GitHub is then no longer asked for it after a while, and at once when
   * it can be seen again.
   */
  setHidden(viewerId: string, hidden: boolean): void
  /** `git fetch --prune`; rejects with git's message on failure. */
  fetch(projectPath: string): Promise<GitOperation>
  /**
   * The writes: one per project at a time, a second rejecting with `busy`. Each rejects with
   * git's or gh's output when the command fails, and refuses a branch that has diverged.
   */
  pull(projectPath: string): Promise<GitOperation>
  /**
   * Pushes the branch to the status's `push` target, which must still be `expected`, the target
   * the interface showed and asked about. Optional `tags` are pushed atomically with the branch.
   */
  push(
    projectPath: string,
    expected: { remote: string; branch: string; tags?: string[] },
  ): Promise<GitOperation>
  /**
   * On-demand lookup of local tags (lightweight and annotated) pointing to unpushed commits on
   * the current branch that do not yet exist on `remote`.
   */
  pushTags(projectPath: string, remote: string, branch?: string): Promise<PushTag[]>
  /** Creates a GitHub repository for a folder that has no remote, and pushes to it. */
  publish(
    projectPath: string,
    name: string,
    visibility: RepositoryVisibility,
  ): Promise<GitOperation>
  /** `git switch` to a local branch, remote tracking branch, or a new one from HEAD; refused amid a merge or conflict. */
  switchBranch(
    projectPath: string,
    branch: string,
    create: boolean,
    options?: SwitchBranchOptions,
  ): Promise<GitOperation>
  /** Creates a new branch in a fresh linked worktree, optionally moving uncommitted changes into it. */
  createBranchWorktree(
    projectPath: string,
    params: {
      branch: string
      from?: string
      bringChanges?: boolean
      stashMessage?: string
      createWorktree: (
        repoRoot: string,
        branch: string,
        base: string,
      ) => Promise<{ path: string; branch: string }>
    },
  ): Promise<CreateBranchWorktreeResult>
  /** Pushes a branch that has no upstream to `remote` under its own name, and tracks it. */
  publishBranch(projectPath: string, remote: string, tags?: string[]): Promise<GitOperation>
  /**
   * Commits the working tree state of the changed files at `paths`, relative to the repository
   * root, with a rename's old path, and leaves every other change, staged or not, as it was.
   * When `options.partialFiles` is provided, those files are committed partially in a temporary index.
   */
  commitChanges(
    projectPath: string,
    message: string,
    paths: string[],
    options?: {
      partialFiles?: readonly PartialFileCommit[]
      choiceOf?: (file: string) => Promise<EncodingChoice>
    },
  ): Promise<GitOperation>
  /**
   * Amends HEAD with the working tree state of `paths`, after re-verifying inside the repository's
   * exclusive lock that HEAD still matches `expectedHead`, is not pushed to any remote, and is not
   * a merge commit. Refuses without touching any file if any check fails.
   */
  amendCommit(
    projectPath: string,
    message: string,
    paths: string[],
    expectedHead: string,
    options?: {
      partialFiles?: readonly PartialFileCommit[]
      choiceOf?: (file: string) => Promise<EncodingChoice>
    },
  ): Promise<GitOperation>
  /** Runs `git init` in `projectPath` when it is not already inside a repository. */
  init(projectPath: string): Promise<GitOperation>
  /**
   * Puts the changed files named by `targets` back as HEAD has them; new files are deleted.
   * Each target may be a repository-relative path (refused if multiple change records share it)
   * or an explicit `{ path, status }` selection.
   */
  discardChanges(projectPath: string, targets: readonly ChangeTarget[]): Promise<GitOperation>
  /**
   * Reverts one contiguous change in the working-tree file back to `HEAD` after verifying both
   * sides still match what the user saw.
   */
  revertDiffChange(
    projectPath: string,
    request: RevertDiffChangeRequest,
    options?: {
      choiceOf?: (file: string) => Promise<EncodingChoice>
      writer?: FileWriteLock
      beforeCommit?: () => Promise<void>
    },
  ): Promise<{ status: GitStatus } & DiffRevertOutcome>
  /** Undoes a recent single-change revert if neither `HEAD` nor the working-tree file changed. */
  undoRevertDiffChange(
    projectPath: string,
    request: UndoRevertDiffChangeRequest,
    options?: {
      choiceOf?: (file: string) => Promise<EncodingChoice>
      writer?: FileWriteLock
      beforeCommit?: () => Promise<void>
    },
  ): Promise<{ status: GitStatus } & DiffUndoRevertOutcome>
  /** Lists stash entries for the repository, newest first (`stash@{0}` first). */
  stashes(projectPath: string): Promise<StashEntry[]>
  /** Saves working tree changes (optionally restricted to `paths`) onto the stash stack. */
  stashPush(
    projectPath: string,
    options?: { message?: string; includeUntracked?: boolean; paths?: string[] },
  ): Promise<GitOperation>
  /** Applies a stash entry onto the working tree while keeping it on the stack. */
  stashApply(projectPath: string, ref: string, oid?: string): Promise<GitOperation>
  /** Applies a stash entry and removes it from the stack on clean apply. */
  stashPop(projectPath: string, ref: string, oid?: string): Promise<GitOperation>
  /** Permanently removes a stash entry from the stack. */
  stashDrop(projectPath: string, ref: string, oid?: string): Promise<GitOperation>
  /** Creates a local branch at commit `from`, switching to it unless `checkout` is false. */
  createBranch(
    projectPath: string,
    branch: string,
    from: string,
    checkout?: boolean,
  ): Promise<GitOperation>
  /** Creates a local tag on commit `oid`, annotated when `message` is non-blank. */
  createTag(projectPath: string, name: string, oid: string, message?: string): Promise<GitOperation>
  /** Cherry-picks one or more commits (oldest to newest) onto HEAD, or stops cleanly on conflicts. */
  cherryPick(projectPath: string, oid: string | readonly string[]): Promise<GitCommitActionResult>
  /** Reverts one or more commits (newest to oldest) as new commits, or stops cleanly on conflicts. */
  revert(projectPath: string, oid: string | readonly string[]): Promise<GitCommitActionResult>
  /** Continues a stopped cherry-pick or revert once conflicts are resolved. */
  continueOperation(
    projectPath: string,
    kind?: GitResumableOperation,
  ): Promise<GitCommitActionResult>
  /** Aborts a stopped cherry-pick or revert, restoring the state before it began. */
  abortOperation(projectPath: string, kind?: GitResumableOperation): Promise<GitOperation>
  /** Lists files differing between commit `oid` and the working tree (including untracked). */
  compareWorkingTree(projectPath: string, oid: string): Promise<ChangedFile[]>
  /** Lists files differing between commit `base` and commit `head`. */
  compareCommits(projectPath: string, base: string, head: string): Promise<ChangedFile[]>
  /** Opens a pull request, or finds the open one that stands in its way, with `existing` set. */
  createPullRequest(
    projectPath: string,
    draft: { title: string; body: string; base: string; draft: boolean },
  ): Promise<PullRequest & { existing?: boolean }>
  /** How the current branch's pull request at `url` can be merged now, or what is missing. */
  mergeOptions(projectPath: string, url: string): Promise<MergeOptions>
  /**
   * Merges the current branch's pull request, only while its head and base are the ones given.
   * Asked again while it runs, it answers with the same merge.
   */
  mergePullRequest(projectPath: string, request: MergeRequest): Promise<PullRequest>
  /** Concise redacted failure output lines for failing checks of the current PR at `url`. */
  checkFailures(projectPath: string, url: string): Promise<CheckRunFailure[]>
  /** Changed files and resolved base/head OIDs for the current PR at `url`. */
  pullRequestFiles(projectPath: string, url: string): Promise<PullRequestFiles>
  /** Review discussion threads on the current PR/MR at `url`. */
  pullRequestDiscussions(projectPath: string, url: string): Promise<PullRequestDiscussions>
  /** Replies to one discussion thread on the current PR/MR. */
  replyPullRequestDiscussion(
    projectPath: string,
    request: ReplyPullRequestDiscussionRequest,
  ): Promise<PullRequestDiscussionComment>
  /** Resolves or reopens one discussion thread on the current PR/MR. */
  resolvePullRequestDiscussion(
    projectPath: string,
    request: ResolvePullRequestDiscussionRequest,
  ): Promise<{ id: string; resolved: boolean }>
  commit(projectPath: string, oid: string): Promise<CommitDetails>
  changes(projectPath: string): Promise<ChangedFile[]>
  /**
   * What a commit message for the changed files at `paths` is written from; refuses a path that
   * names no change, as `commitChanges` does.
   */
  commitContext(
    projectPath: string,
    paths: string[],
    options?: {
      partialFiles?: readonly PartialFileCommit[]
      choiceOf?: (file: string) => Promise<EncodingChoice>
    },
  ): Promise<CommitContext>
  /**
   * What a pull request's title and description are written from: the commits and files of the
   * branch against `base`, the default branch's remote tracking ref while `base` is that branch.
   */
  pullRequestContext(
    projectPath: string,
    base: string,
    options?: PullRequestContextOptions,
  ): Promise<PullRequestContext>
  incoming(projectPath: string, from: 'upstream' | 'base'): Promise<LogCommit[]>
  fileDiff(
    projectPath: string,
    path: string,
    oldPath: string | null,
    ref: string | null,
    /** The encoding the user chose for a file, by its absolute path. */
    choiceOf?: (file: string) => Promise<EncodingChoice>,
    baseRef?: string | null,
    toWorkingTree?: boolean,
  ): Promise<FileDiff>
  /** Both sides of a changed picture, or null when either cannot be shown. */
  diffImages(
    projectPath: string,
    path: string,
    oldPath: string | null,
    ref: string | null,
    baseRef?: string | null,
    toWorkingTree?: boolean,
  ): Promise<DiffImages | null>
  /** The root of the repository `projectPath` is in, or null outside one. */
  repositoryRoot(projectPath: string): Promise<string | null>
  /** The local branches and the remotes; rejects outside a repository. */
  branches(projectPath: string): Promise<BranchList>
  /**
   * Read-only paginated commit history graph across branches, tags, and HEAD; with `head`, only
   * of what HEAD reaches. Optional `filter` runs on Git; `requestId` + `ownerId` allow cancellation.
   */
  graph(
    projectPath: string,
    options?: {
      limit?: number
      skip?: number
      head?: boolean
      ref?: string
      stats?: boolean
      filter?: BranchGraphFilter
      requestId?: string
      ownerId?: string
    },
  ): Promise<BranchGraphPage>
  /** Aborts an in-flight `graph` read started by `ownerId` with `requestId`. */
  cancelGraph(ownerId: string, requestId: string): boolean
  /** Details for a pull request chip; `url` matches GITHUB_PULL_REQUEST_URL. */
  pullRequest(url: string, fresh?: boolean): Promise<PullRequest>
  /** Details for an issue reference; `url` matches GITHUB_ISSUE_URL. */
  issue(url: string, fresh?: boolean): Promise<IssueLookup>
  /** Details for a pull request stack reference; `url` matches GITHUB_STACK_URL. */
  stack(url: string, fresh?: boolean): Promise<PullRequestStackLookup>
  /** A github.com issue's or pull request's description and latest comments. */
  referenceThread(url: string, fresh?: boolean): Promise<ReferenceThread>
  referenceThreadPage(url: string, before: string): Promise<ReferenceThreadPage>
  /** A github.com pull request's changed files, read-only. */
  referencePullFiles(url: string, fresh?: boolean): Promise<ReferencePullFiles>
  /** The review threads on a github.com pull request's lines, read-only. */
  referencePullThreads(url: string, fresh?: boolean): Promise<ReferencePullThreads>
  /** The checks of a github.com pull request's latest commit. */
  referencePullChecks(url: string, fresh?: boolean): Promise<ReferencePullChecks>
  commentOnReference(url: string, body: string, account: string): Promise<ReferenceThreadItem>
  /** Replies to a review thread of a github.com pull request as `account`, never resolving it. */
  replyToReferenceThread(
    url: string,
    threadId: string,
    body: string,
    account: string,
  ): Promise<PullRequestDiscussionComment>
  /** Lists recent issues/PRs of `owner/repo` or searches them by number or title. */
  searchReferences(
    owner: string,
    repo: string,
    query: string,
  ): Promise<RepositoryReferenceSearchResult>
  /** What is known of a session row's pull request without asking gh; asks in the background. */
  knownPullRequest(url: string): { state: PullRequestState; failing: boolean } | null
  /** Last cached full PullRequest object for `url`, if available. */
  cachedPullRequest(url: string): PullRequest | null
  /** Collects failed CI logs and unresolved review context for PR AutoFix. */
  fetchAutoFixContext(projectPath: string, pr: PullRequest): Promise<AutoFixContext>
  /**
   * Independent background poll pool for PRs with AutoFix enabled: asked about often while checks
   * run and after a change, less and less while nothing happens.
   */
  watchAutoFixPullRequest(
    url: string,
    projectPath: string,
    options?: { resetDelay?: boolean },
  ): void
  unwatchAutoFixPullRequest(url: string): void
  setAutoFixWatches(watches: ReadonlyArray<{ url: string; projectPath: string }>): void
  /** The user looks at the pull request at `url`, so AutoFix asks about it often again. */
  pullRequestOpened(url: string): void
  onAutoFixPullRequest(listener: (pr: PullRequest, projectPath: string) => void): () => void
  /**
   * Replaces the pull request and issue URLs a subscriber shows. The open ones are read again
   * while watched, and a change is announced to onReferenceChanged. `boardUrls` marks items
   * pinned on an active session board so they follow the faster 30s-60s cadence while non-board
   * items stay heavily cached.
   */
  watchReferences(
    subscriberId: string,
    urls: readonly string[],
    boardUrls?: readonly string[],
    options?: { refresh?: boolean },
  ): void
  /** The subscribers that watch a reference URL. */
  referenceWatchers(url: string): string[]
  /** The avatar URL of a chip's author, null when GitHub's avatar host has none; `login` matches GITHUB_LOGIN. */
  avatarUrl(login: string): Promise<string | null>
  /** Commit author and co-author GitHub avatars looked up via `gh` for visible history rows. */
  commitAuthorAvatars(
    projectPath: string,
    commits: readonly CommitAuthorAvatarLookupEntry[],
  ): Promise<Record<string, string | null>>
  /** The current branch's pull request, from the last `gh pr view`. */
  currentPullRequest(projectPath: string): Promise<PullRequest | null>
  /** Branch name to pull request for session rows; empty until gh has answered. */
  branchPullRequests(projectPath: string): ReadonlyMap<string, BranchPullRequest>
  /** The branch checked out in the last status, or null. */
  currentBranch(projectPath: string): string | null
  /** A light summary of each repository, cached briefly; none of them is kept live. */
  repositories(targets: readonly RepositoryTarget[]): Promise<RepositorySummary[]>
  tools(): Promise<GitTools>
  reloadTools(): Promise<GitTools>
  /** Whether the user starred Kettu's own repository, through their gh. */
  starred(): Promise<StarCheck>
  /** Stars Kettu's own repository through the user's gh; false when gh could not. */
  star(): Promise<boolean>
  setEnvironment(env: NodeJS.ProcessEnv): void
  setBackgroundFetch(enabled: boolean): void
  /** Session events, for refreshes and for attributing commits and pushes to a session. */
  toolCallStarted(projectPath: string, sessionId: string, toolCallId: string): void
  toolCallEnded(
    projectPath: string,
    sessionId: string,
    toolCallId: string,
    outcome: ToolCallOutcome,
  ): void
  turnEnded(projectPath: string, sessionId: string): void
  onChanged(listener: (status: GitStatus) => void): () => void
  onPullRequest(listener: (projectPath: string, pr: PullRequest | null) => void): () => void
  onBranchPullRequests(listener: (projectPath: string) => void): () => void
  /** A pull request, issue, or stack read changed what is known of it, or was read for the first time. */
  onReferenceChanged(listener: (url: string, found: ReferenceLookup) => void): () => void
  onSessionEvents(listener: (sessionId: string, events: GitEventDraft[]) => void): () => void
  onTools(listener: (tools: GitTools) => void): () => void
  dispose(): Promise<void>
}
