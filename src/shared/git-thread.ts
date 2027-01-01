// A GitHub issue's or pull request's full conversation, read and commented on beside a session.

import type { ChangeStatus, IssueLabel, IssueState, PullRequestState } from './git'
import type { PullRequestDiscussionComment, PullRequestDiscussionThread } from './git-discussions'

export interface ReferenceThreadAuthor {
  login: string
  name: string | null
  bot: boolean
  /** Only an `https://avatars.githubusercontent.com/` address. */
  avatarUrl?: string | null
}

export type ReferenceReviewState = 'approved' | 'changes_requested' | 'commented' | 'dismissed'

/** One entry of the conversation: a comment, or a submitted review of a pull request. */
export interface ReferenceThreadItem {
  kind: 'comment' | 'review'
  id: string
  author: ReferenceThreadAuthor | null
  body: string
  createdAt: number
  updatedAt?: number | null
  /** The entry on github.com, or null. */
  url: string | null
  reviewState?: ReferenceReviewState
  /** How many comments on lines of the change a review left. */
  lineComments?: number
  /** Hidden on GitHub as spam, off-topic, outdated or resolved. */
  minimized?: boolean
}

/** How the latest commit's checks of a pull request stand, as GitHub sums them. */
export type ReferenceChecksState = 'passing' | 'failing' | 'pending' | 'none'

/** Where a reviewer stands: a request still open, or what their latest review said. */
export type ReferenceReviewerVerdict = 'pending' | 'approved' | 'changes_requested' | 'commented'

export interface ReferenceReviewer {
  /** A user's login, or a team's slug. */
  login: string
  name: string | null
  verdict: ReferenceReviewerVerdict
  team?: boolean
  bot?: boolean
  /** Only an `https://avatars.githubusercontent.com/` address. */
  avatarUrl?: string | null
}

/** What a pull request's tab tells about its change before its files are read. */
export interface ReferencePullSummary {
  base: string
  head: string
  /** The owner of the fork the head branch is on, or null when it is the same repository. */
  headOwner: string | null
  additions: number
  deletions: number
  changedFiles: number
  checks: ReferenceChecksState
  /** Requested reviewers and those who reviewed, at most `REFERENCE_PULL_REVIEWERS`. */
  reviewers: ReferenceReviewer[]
}

export interface ReferenceThread {
  /** Where the issue or pull request lives now, which a transfer may have changed. */
  url: string
  kind: 'issue' | 'pull'
  owner: string
  repo: string
  number: number
  title: string
  body: string
  author: ReferenceThreadAuthor | null
  /** An issue's state; a pull request's is in `pullState`. */
  issueState?: IssueState
  pullState?: PullRequestState
  /** A pull request's change, read with its conversation. */
  pull?: ReferencePullSummary
  labels: IssueLabel[]
  createdAt: number
  updatedAt: number
  /** Comments are limited to collaborators while locked; GitHub decides who may still post. */
  locked: boolean
  /** All comments, of which `items` holds the latest page. */
  commentCount: number
  /** Oldest first. */
  items: ReferenceThreadItem[]
  /** Passed back as `before` to read the comments ahead of `items`; null when there are none. */
  olderCursor: string | null
}

/** The comments ahead of a page, oldest first. */
export interface ReferenceThreadPage {
  items: ReferenceThreadItem[]
  olderCursor: string | null
}

/** One file a pull request changes, with its patch as GitHub shows it. */
export interface ReferencePullFile {
  path: string
  oldPath: string | null
  status: ChangeStatus
  additions: number
  deletions: number
  /** The file's hunks; null when GitHub leaves them out, as for a binary or very large file. */
  patch: string | null
  /** The file's blob at the head, which changes when the file does; null when GitHub gives none. */
  sha: string | null
}

/** The files a pull request changes. */
export interface ReferencePullFiles {
  files: ReferencePullFile[]
  /** More files changed than were read. */
  truncated: boolean
}

/** The review threads on a pull request's lines, read-only. */
export interface ReferencePullThreads {
  threads: PullRequestDiscussionThread[]
  /** More review threads exist than were read. */
  truncated: boolean
}

/**
 * Where one check stands: `approval` waits for a maintainer to let a workflow run, `running` has
 * started, `queued` has not.
 */
export type ReferenceCheckPhase =
  'failed' | 'approval' | 'running' | 'queued' | 'passed' | 'skipped'

export interface ReferenceCheck {
  name: string
  phase: ReferenceCheckPhase
  /** The workflow a GitHub Actions job belongs to. */
  workflow: string | null
  /** An https:// link to the check's page. */
  url: string | null
  startedAt: number | null
  completedAt: number | null
  /** A status's short description, when it has one. */
  summary?: string
  /** A workflow run read from the repository's Actions, whose jobs the checks do not show. */
  run?: boolean
  /** The database id of the workflow run a GitHub Actions job or run is. */
  runId?: number
  /** The event that started that run, such as `push` or `pull_request`, when Actions said. */
  event?: string
  /** That run's number among its workflow's runs, as GitHub shows it after `#`. */
  runNumber?: number
}

/** The checks of a pull request's latest commit, failed first. */
export interface ReferencePullChecks {
  headOid: string | null
  state: ReferenceChecksState
  runs: ReferenceCheck[]
  /** More checks ran than were read. */
  truncated: boolean
  /** The workflow runs could not be read, as without access to the repository's Actions. */
  workflowsUnread?: boolean
  /** More workflow runs ran on the commit than were read. */
  workflowsTruncated?: boolean
}

/** The largest issue or pull request number GraphQL's 32-bit Int takes. */
export const MAX_REFERENCE_NUMBER = 2_147_483_647
/** GitHub refuses a comment longer than this. */
export const MAX_REFERENCE_COMMENT_CHARS = 65_536
/** A body or comment longer than this is cut where it is shown. */
export const MAX_REFERENCE_BODY_CHARS = 65_536
/** Changed files read for a pull request's tab, in pages of 100. */
export const REFERENCE_PULL_FILES = 300
/** A file's patch longer than this is left out and shown on GitHub instead. */
export const MAX_REFERENCE_PATCH_CHARS = 200_000
/** Checks read for a pull request's tab. */
export const REFERENCE_PULL_CHECKS = 100
/** Workflow runs of a pull request's head commit read for its tab. */
export const REFERENCE_WORKFLOW_RUNS = 100
/** Reviewers read with a pull request's conversation. */
export const REFERENCE_PULL_REVIEWERS = 20
/** Comments read at once. */
export const REFERENCE_THREAD_PAGE = 50
/** Submitted reviews of a pull request read with its first page. */
export const REFERENCE_THREAD_REVIEWS = 50
/** A GitHub node id, as of a review thread: short text of letters, digits and `_-=+/`. */
export const REFERENCE_NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_=+/-]{0,199}$/
/** GitHub's cursors are short base64 text, which never starts with a dash. */
export const REFERENCE_CURSOR = /^[A-Za-z0-9][A-Za-z0-9+/=_:-]{0,199}$/

/** The host's methods that read or answer a github.com issue or pull request, or find one. */
export const GIT_REFERENCE_METHODS = [
  'git.pullRequest',
  'git.issue',
  'git.stack',
  'git.referenceThread',
  'git.referenceThreadPage',
  'git.referencePullFiles',
  'git.referencePullThreads',
  'git.referencePullChecks',
  'git.commentOnReference',
  'git.replyToReferenceThread',
  'git.searchReferences',
  'git.watchReferences',
  'git.avatarUrl',
] as const

export interface GitThreadContract {
  // A github.com issue's or pull request's description and latest comments.
  'git.referenceThread': {
    params: { url: string; fresh?: boolean }
    result: ReferenceThread
  }
  // The comments of a github.com issue or pull request ahead of `before`.
  'git.referenceThreadPage': {
    params: { url: string; before: string }
    result: ReferenceThreadPage
  }
  // A github.com pull request's changed files, read-only.
  'git.referencePullFiles': {
    params: { url: string; fresh?: boolean }
    result: ReferencePullFiles
  }
  // The review threads on a github.com pull request's lines, read-only.
  'git.referencePullThreads': {
    params: { url: string; fresh?: boolean }
    result: ReferencePullThreads
  }
  // The checks of a github.com pull request's latest commit.
  'git.referencePullChecks': {
    params: { url: string; fresh?: boolean }
    result: ReferencePullChecks
  }
  // Posts a comment on a github.com issue or pull request. Only a window or paired device. It goes
  // up only as `account`, the gh account the window last knew to be signed in.
  'git.commentOnReference': {
    params: { url: string; body: string; account: string }
    result: ReferenceThreadItem
  }
  // Replies to a review thread of a github.com pull request. Only a window or paired device. It
  // goes up only as `account`, and only once that account sees the thread is on that pull request
  // and may be answered; it never resolves or reopens one.
  'git.replyToReferenceThread': {
    params: { url: string; threadId: string; body: string; account: string }
    result: PullRequestDiscussionComment
  }
}
