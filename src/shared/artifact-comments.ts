// Comments on artifacts, as the agent host keeps them: threads on a page or an element, kept with
// the artifact and apart from its versions.

/** The person every comment is from today: the host's owner. */
export const OWNER = 'owner'

export const COMMENT_CHARS = 4_000
/** Maximum length of the optional overall note sent with a comment batch. */
export const BATCH_NOTE_CHARS = 4_000
/** The threads one artifact holds, and the comments one thread holds. */
export const THREADS_PER_ARTIFACT = 1_000
export const COMMENTS_PER_THREAD = 200
/** The most nodes of a diagram one thread points at. */
export const NODES_PER_ANCHOR = 50
/** The most comment batches kept per artifact. */
export const BATCHES_PER_ARTIFACT = 200

/** `thr_` and a ULID. */
export const THREAD_ID = /^thr_[0-9A-HJKMNP-TV-Z]{26}$/
/** `bat_` and a ULID. */
export const BATCH_ID = /^bat_[0-9A-HJKMNP-TV-Z]{26}$/

/** Who wrote a comment: a person, and the session when that person's agent wrote it. */
export interface CommentAuthor {
  person: string
  session: string | null
}

/** Normalized [0..1] point inside a canvas frame, slide, or web page. */
export interface CommentPoint {
  x: number
  y: number
}

/** Normalized [0..1] rectangular area inside a canvas frame, slide, or web page. */
export interface CommentArea {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Where a thread points: a page, or an element of it by its start tag. Its text and page are what
 * the page reported, data that may be false, only ever shown as plain text.
 */
export interface CommentAnchor {
  /** The version `offset` points into; a later version moves it, or marks it `missing`. */
  version: number
  /** The HTML file the element is in. */
  path: string
  /** The canvas page in reading order from 1 and its name; null for a single page. */
  page: { number: number; name: string | null } | null
  /** The element's start tag in `path`, or null for the page itself or an element a script made. */
  offset: number | null
  tag: string | null
  /** The start of the element's text. */
  text: string
  /**
   * A diagram's nodes, by their page's id and their own: one, or those of an area. They keep their
   * ids, so no version moves them; absent on every other anchor.
   */
  nodes?: { page: string; ids: string[] }
  /** Normalized point inside the target frame/page/slide when pinned by coordinates. */
  point?: CommentPoint
  /** Normalized rectangular area inside the target frame/page/slide when dragged. */
  area?: CommentArea
  /** Exact quoted words in a document block when selected before commenting. */
  quote?: string
  /** A later version has no element that matches, so the thread stays on its page. */
  missing: boolean
}

export interface ArtifactComment {
  /** Stable per-thread sequence index from storage (`artifact_comments.n`). */
  n: number
  author: CommentAuthor
  createdAt: number
  /** When this user comment was sent to a session; null while unsent or for agent replies. */
  sentAt: number | null
  body: string
}

/** Lifecycle state of a comment thread (independent of anchor `missing`). */
export type CommentStatus = 'draft' | 'waiting' | 'changing' | 'asks' | 'changed' | 'resolved'

/** Full display state of a comment pin and list item. */
export type CommentPinState = CommentStatus | 'gone'

export interface CommentThread {
  id: string
  anchor: CommentAnchor
  /** The first opens the thread; replies follow, oldest first. */
  comments: ArtifactComment[]
  resolvedAt: number | null
  /** When the user last sent it to a session, and which; a reply of theirs or reopening clears both. */
  sentAt: number | null
  sentTo: string | null
  /**
   * When an agent marked this thread as changed (via `resolve_comment`), awaiting user review.
   * Only the user resolves a thread (`resolvedAt`). Absent from older hosts.
   */
  changedAt?: number | null
  /** Session id of the agent that marked this thread changed; absent from older hosts. */
  changedBy?: string | null
  /** Most recent batch id this thread was handed over in; null while unsent or returned to draft. */
  batchId?: string | null
  /** Version before the batch that changed this thread, for in-place before/after review. */
  beforeVersion?: number | null
  /** Version after the batch that changed this thread, for in-place before/after review. */
  afterVersion?: number | null
}

/** Outcome of one thread within a comment batch. */
export type CommentBatchItemOutcome = 'queued' | 'changed' | 'asked' | 'returned'

/** Status of a comment batch handed over to an agent session. */
export type CommentBatchStatus = 'queued' | 'running' | 'completed' | 'stopped'

export interface CommentBatchItem {
  threadId: string
  outcome: CommentBatchItemOutcome
  /** Artifact version when the agent marked this thread changed, or null. */
  changedVersion: number | null
  updatedAt: number
}

export interface CommentBatch {
  id: string
  artifactId: string
  /** Who sent this batch (`OWNER` today). */
  sentBy: string
  /** Target session id that receives and works through this batch. */
  sessionId: string
  /** Optional overall note sent alongside the comments. */
  note: string | null
  /** Artifact head version right before the batch was sent. */
  beforeVersion: number
  /** Artifact version written for this batch once finished, or null if no version was written. */
  afterVersion: number | null
  status: CommentBatchStatus
  createdAt: number
  endedAt: number | null
  /** When the user dismissed the post-batch review banner, or null. */
  reviewDismissedAt: number | null
  /** Per-thread items in the order they were sent. */
  items: CommentBatchItem[]
}

export interface ArtifactCommentsContract {
  'artifacts.comments': { params: { id: string }; result: CommentThread[] }
  'artifacts.comment': {
    params: { id: string; anchor: CommentAnchor; body: string }
    result: CommentThread
  }
  'artifacts.reply': {
    params: { id: string; threadId: string; body: string }
    result: CommentThread
  }
  'artifacts.resolve': {
    params: { id: string; threadId: string; resolved: boolean }
    result: CommentThread
  }
  'artifacts.deleteComment': {
    params: { id: string; threadId: string }
    result: void
  }
  'artifacts.deleteCommentMessage': {
    params: { id: string; threadId: string; commentN: number }
    result: CommentThread | null
  }
  'artifacts.repin': {
    params: { id: string; threadId: string; anchor: CommentAnchor }
    result: CommentThread
  }
  'artifacts.markSent': {
    params: {
      id: string
      threadIds: string[]
      sessionId: string
      sentComments?: SentThreadScope[]
    }
    result: void
  }
  'artifacts.commentBatches': { params: { id: string }; result: CommentBatch[] }
  'artifacts.startCommentBatch': {
    params: {
      id: string
      threadIds: string[]
      sessionId: string
      sentComments?: SentThreadScope[]
      note?: string | null
      batchId?: string
    }
    result: CommentBatch
  }
  'artifacts.stopCommentBatch': {
    params: { id: string; batchId: string }
    result: CommentBatch
  }
  'artifacts.dismissCommentBatch': {
    params: { id: string; batchId: string }
    result: void
  }
  'artifacts.editCommentMessage': {
    params: { id: string; threadId: string; commentN: number; body: string }
    result: CommentThread
  }
}

export const ARTIFACT_COMMENT_BATCH_METHODS = [
  'artifacts.commentBatches',
  'artifacts.startCommentBatch',
  'artifacts.stopCommentBatch',
  'artifacts.dismissCommentBatch',
  'artifacts.editCommentMessage',
] as const

/** One unsent user comment snapshot included when sending threads to a session. */
export interface SentCommentRef {
  /** Stable per-thread sequence index from storage (`artifact_comments.n`). */
  n: number
  /** Creation timestamp (`artifact_comments.created_at`) guarding against delete-and-reinsert at the same `n`. */
  createdAt?: number
}

/** Per-thread scope of user comments included in a single send-to-session prompt. */
export interface SentThreadScope {
  threadId: string
  /** Unsent user comments from this thread included in the sent message (empty for resend/reopened threads with none). */
  comments: SentCommentRef[]
}

/** Whether an open thread was marked changed by an agent and waits for the user to look over. */
export function isCommentChanged(thread: CommentThread): boolean {
  return thread.resolvedAt === null && thread.changedAt != null
}

/** Whether an open thread waits for the user: an agent marked it changed or asked, and spoke last. */
export function waitsForUser(thread: CommentThread): boolean {
  if (thread.resolvedAt !== null) return false
  if (thread.changedAt != null) return true
  if (thread.sentAt === null) return false
  return thread.comments.at(-1)?.author.session != null
}

/** Whether the thread waits for the user to send it: open and not sent since their last word. */
export function isPending(thread: CommentThread): boolean {
  return thread.resolvedAt === null && thread.sentAt === null && thread.changedAt == null
}

/** Derives a thread's workflow status given the set of thread ids currently being worked on. */
export function commentStatus(
  thread: CommentThread,
  activeThreadIds?: ReadonlySet<string> | null,
): CommentStatus {
  if (thread.resolvedAt !== null) return 'resolved'
  if (thread.changedAt != null) return 'changed'
  if (thread.sentAt === null) return 'draft'
  if (activeThreadIds?.has(thread.id)) return 'changing'
  if (thread.comments.at(-1)?.author.session != null) return 'asks'
  return 'waiting'
}

/** Whether a comment batch is still in progress or queued behind another batch. */
export function isBatchActive(batch: CommentBatch): boolean {
  return batch.status === 'running' || batch.status === 'queued'
}

/** Threads from a finished batch that still wait for user review (`changed` or `asks`). */
export function batchReviewThreads(
  batch: CommentBatch,
  threads: readonly CommentThread[],
): CommentThread[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  const out: CommentThread[] = []
  for (const item of batch.items) {
    const thread = byId.get(item.threadId)
    if (!thread) continue
    const status = commentStatus(thread)
    if (status === 'changed' || status === 'asks') out.push(thread)
  }
  return out
}

/**
 * Whether an individual comment is an unsent / pre-send user draft in an open thread.
 * Uses per-message `sentAt` when present, and falls back to the legacy last-message heuristic for
 * older hosts that do not send per-message `sentAt`.
 */
export function isCommentUnsent(
  thread: CommentThread,
  comment: ArtifactComment,
  index?: number,
): boolean {
  if (thread.resolvedAt !== null) return false
  if (comment.author.session !== null) return false
  if (comment.sentAt !== undefined) return comment.sentAt === null
  const at = index ?? thread.comments.indexOf(comment)
  return isPending(thread) && at === thread.comments.length - 1
}

/**
 * Captures the exact unsent user comment indices included when sending `threads` to a session so
 * `artifacts.markSent` marks only those records and leaves concurrent newer replies unsent.
 * Returns `undefined` if any unsent comment lacks a valid per-message index (older hosts).
 */
export function snapshotSentComments(
  threads: readonly CommentThread[],
): SentThreadScope[] | undefined {
  const seen = new Set<string>()
  const scopes: SentThreadScope[] = []
  for (const thread of threads) {
    if (seen.has(thread.id)) continue
    seen.add(thread.id)
    const comments: SentCommentRef[] = []
    for (let i = 0; i < thread.comments.length; i++) {
      const comment = thread.comments[i]!
      if (!isCommentUnsent(thread, comment, i)) continue
      if (typeof comment.n !== 'number' || !Number.isSafeInteger(comment.n) || comment.n < 0) {
        return undefined
      }
      comments.push({
        n: comment.n,
        ...(typeof comment.createdAt === 'number' &&
        Number.isSafeInteger(comment.createdAt) &&
        comment.createdAt >= 0
          ? { createdAt: comment.createdAt }
          : {}),
      })
    }
    scopes.push({ threadId: thread.id, comments })
  }
  return scopes
}

/**
 * Whether the thread already has history shared with an agent (sent to a session, any sent user
 * comment, or any agent reply).
 */
export function hasThreadHistory(thread: CommentThread): boolean {
  if (thread.sentAt !== null || thread.sentTo !== null) return true
  return thread.comments.some(
    (comment) =>
      comment.author.session !== null || (comment.sentAt !== undefined && comment.sentAt !== null),
  )
}

/** Whether someone other than the person who opened it answered: an agent, today. */
export function isAnswered(thread: CommentThread): boolean {
  return thread.comments.slice(1).some((comment) => comment.author.session !== null)
}
