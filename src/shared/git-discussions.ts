// Pull/merge request review discussions shared across the host, desktop, web, and paired clients.

import type { GitHostingProvider } from './git'

export type PullRequestDiscussionSide = 'LEFT' | 'RIGHT'

export interface PullRequestDiscussionAuthor {
  login: string
  name: string | null
  bot: boolean
  /** Safe HTTPS avatar URL when already carried by the platform payload. */
  avatarUrl?: string | null
}

export interface PullRequestDiscussionComment {
  id: string
  author: PullRequestDiscussionAuthor | null
  body: string
  createdAt: number
  updatedAt?: number | null
  url: string | null
}

export interface PullRequestDiscussionThread {
  id: string
  /** Repository-relative path for a diff thread, or null for a general PR/MR discussion. */
  path: string | null
  /** Current 1-based end line in the diff; null when outdated or general. */
  line: number | null
  /** Current 1-based start line for a multi-line comment; null for single-line or outdated. */
  startLine: number | null
  /** Original 1-based end line when written (shown when outdated). */
  originalLine: number | null
  /** Original 1-based start line when written. */
  originalStartLine: number | null
  /** Which side of the diff the thread anchors to (`LEFT` = base/old, `RIGHT` = head/new). */
  side: PullRequestDiscussionSide
  resolved: boolean
  outdated: boolean
  canReply: boolean
  canResolve: boolean
  canUnresolve: boolean
  comments: PullRequestDiscussionComment[]
  /** More replies were written than were read. */
  moreComments?: boolean
}

export interface PullRequestDiscussions {
  provider: GitHostingProvider
  url: string
  threads: PullRequestDiscussionThread[]
  /** True when more threads existed than the host read limit. */
  truncated?: boolean
}

export interface ReplyPullRequestDiscussionRequest {
  url: string
  threadId: string
  body: string
}

export interface ResolvePullRequestDiscussionRequest {
  url: string
  threadId: string
  resolved: boolean
}

export const MAX_DISCUSSION_THREAD_ID_CHARS = 128
export const MAX_DISCUSSION_REPLY_BODY_CHARS = 65_536
export const MAX_DISCUSSION_COMMENT_BODY_CHARS = 32_768
export const MAX_DISCUSSION_THREADS = 100
export const MAX_DISCUSSION_COMMENTS_PER_THREAD = 50

export interface GitDiscussionsContract {
  // Review discussions on the current branch's pull or merge request.
  'git.pullRequestDiscussions': {
    params: { projectPath: string; url: string }
    result: PullRequestDiscussions
  }
  // Posts a reply to one discussion thread on the current PR/MR. Only a window or paired device.
  'git.replyPullRequestDiscussion': {
    params: { projectPath: string; url: string; threadId: string; body: string }
    result: PullRequestDiscussionComment
  }
  // Resolves or reopens one discussion thread on the current PR/MR. Only a window or paired device.
  'git.resolvePullRequestDiscussion': {
    params: { projectPath: string; url: string; threadId: string; resolved: boolean }
    result: { id: string; resolved: boolean }
  }
}
