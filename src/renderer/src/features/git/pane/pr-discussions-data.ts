import { useEffect } from 'react'
import { create } from 'zustand'
import type { PullRequest } from '@shared/git'
import type {
  PullRequestDiscussionComment,
  PullRequestDiscussions,
  PullRequestDiscussionThread,
} from '@shared/git-discussions'
import { errorCode, errorMessage, host } from '@renderer/lib/host'

const MAX_CACHE = 24
const STALE_MS = 60_000

export interface PrDiscussionsEntry {
  data: PullRequestDiscussions | null
  loading: boolean
  error: string | null
  fetchedAt: number
  headOid: string | null
}

interface PrDiscussionsStore {
  byKey: Record<string, PrDiscussionsEntry>
  order: string[]
  /** Unsent reply text per `(projectPath, url, threadId)` so failed replies never lose text. */
  drafts: Record<string, string>
  setDraft: (draftKey: string, text: string) => void
  clearDraft: (draftKey: string) => void
}

const EMPTY_ENTRY: PrDiscussionsEntry = {
  data: null,
  loading: false,
  error: null,
  fetchedAt: 0,
  headOid: null,
}

const inFlight = new Map<string, Promise<void>>()

export const discussionsCacheKey = (projectPath: string, url: string): string =>
  `${projectPath}\0${url}`

export const discussionDraftKey = (projectPath: string, url: string, threadId: string): string =>
  `${projectPath}\0${url}\0${threadId}`

export const usePrDiscussionsStore = create<PrDiscussionsStore>((set) => ({
  byKey: {},
  order: [],
  drafts: {},
  setDraft(draftKey, text) {
    set((state) => {
      if (state.drafts[draftKey] === text) return state
      return { drafts: { ...state.drafts, [draftKey]: text } }
    })
  },
  clearDraft(draftKey) {
    set((state) => {
      if (!(draftKey in state.drafts)) return state
      const next = { ...state.drafts }
      delete next[draftKey]
      return { drafts: next }
    })
  },
}))

function putEntry(key: string, entry: PrDiscussionsEntry): void {
  usePrDiscussionsStore.setState((state) => {
    const nextOrder = state.order.filter((k) => k !== key)
    nextOrder.push(key)
    const nextByKey: Record<string, PrDiscussionsEntry> = { ...state.byKey, [key]: entry }
    while (nextOrder.length > MAX_CACHE) {
      const oldest = nextOrder.shift()
      if (oldest) delete nextByKey[oldest]
    }
    return { byKey: nextByKey, order: nextOrder }
  })
}

/** Loads review discussions for `(projectPath, url)`, coalescing concurrent requests. */
export function loadPullRequestDiscussions(
  projectPath: string,
  url: string,
  options: { force?: boolean; headOid?: string | null } = {},
): Promise<void> {
  const key = discussionsCacheKey(projectPath, url)
  const existing = inFlight.get(key)
  if (existing) return existing

  const current = usePrDiscussionsStore.getState().byKey[key]
  const headOid = options.headOid ?? current?.headOid ?? null
  const fresh =
    !options.force &&
    current?.data !== null &&
    current?.error === null &&
    current.headOid === headOid &&
    Date.now() - current.fetchedAt < STALE_MS
  if (fresh) return Promise.resolve()

  putEntry(key, {
    data: current?.data ?? null,
    loading: true,
    error: null,
    fetchedAt: current?.fetchedAt ?? 0,
    headOid,
  })

  const run = host('git.pullRequestDiscussions', { projectPath, url })
    .then(
      (data) => {
        putEntry(key, {
          data,
          loading: false,
          error: null,
          fetchedAt: Date.now(),
          headOid,
        })
      },
      (err: unknown) => {
        const prev = usePrDiscussionsStore.getState().byKey[key]
        const unknown = errorCode(err) === 'unknown_method'
        putEntry(key, {
          data: unknown ? null : (prev?.data ?? null),
          loading: false,
          error: unknown ? null : errorMessage(err),
          fetchedAt: prev?.fetchedAt ?? 0,
          headOid,
        })
      },
    )
    .finally(() => {
      inFlight.delete(key)
    })

  inFlight.set(key, run)
  return run
}

/** Posts a reply to one discussion thread and updates the shared cache on success. */
export async function replyToPullRequestDiscussion(
  projectPath: string,
  url: string,
  threadId: string,
  body: string,
): Promise<PullRequestDiscussionComment> {
  const comment = await host('git.replyPullRequestDiscussion', {
    projectPath,
    url,
    threadId,
    body,
  })
  const key = discussionsCacheKey(projectPath, url)
  const current = usePrDiscussionsStore.getState().byKey[key]
  if (current?.data) {
    const nextThreads = current.data.threads.map((thread) => {
      if (thread.id !== threadId) return thread
      if (thread.comments.some((c) => c.id === comment.id)) return thread
      return { ...thread, comments: [...thread.comments, comment] }
    })
    putEntry(key, {
      ...current,
      data: { ...current.data, threads: nextThreads },
      fetchedAt: Date.now(),
    })
  }
  usePrDiscussionsStore.getState().clearDraft(discussionDraftKey(projectPath, url, threadId))
  return comment
}

/** Resolves or reopens one discussion thread and updates the shared cache on success. */
export async function resolvePullRequestDiscussion(
  projectPath: string,
  url: string,
  threadId: string,
  resolved: boolean,
): Promise<{ id: string; resolved: boolean }> {
  const result = await host('git.resolvePullRequestDiscussion', {
    projectPath,
    url,
    threadId,
    resolved,
  })
  const key = discussionsCacheKey(projectPath, url)
  const current = usePrDiscussionsStore.getState().byKey[key]
  if (current?.data) {
    const nextThreads = current.data.threads.map((thread) =>
      thread.id === threadId ? { ...thread, resolved: result.resolved } : thread,
    )
    putEntry(key, {
      ...current,
      data: { ...current.data, threads: nextThreads },
      fetchedAt: Date.now(),
    })
  }
  return result
}

/** Subscribes to and loads discussions for `pr` while `enabled` is true. */
export function usePullRequestDiscussions(
  projectPath: string,
  pr: PullRequest | null,
  enabled: boolean,
): PrDiscussionsEntry {
  return usePullRequestDiscussionsByUrl(
    projectPath,
    pr?.url ?? null,
    pr?.headOid ?? null,
    enabled && pr !== null,
  )
}

/** Subscribes to and loads discussions by `(projectPath, url)` for PR panes and diff views. */
export function usePullRequestDiscussionsByUrl(
  projectPath: string,
  url: string | null,
  headOid: string | null,
  enabled: boolean,
): PrDiscussionsEntry {
  const key = enabled && url ? discussionsCacheKey(projectPath, url) : null
  const entry = usePrDiscussionsStore((state) =>
    key ? (state.byKey[key] ?? EMPTY_ENTRY) : EMPTY_ENTRY,
  )

  useEffect(() => {
    if (!enabled || !url) return
    void loadPullRequestDiscussions(projectPath, url, { headOid })
  }, [enabled, projectPath, url, headOid])

  return entry
}

/** Formats a thread's line range for display, e.g. `18` or `15–18`. */
export function discussionLineLabel(thread: PullRequestDiscussionThread): string | null {
  const end = thread.line ?? thread.originalLine
  if (end === null) return null
  const start = thread.line !== null ? thread.startLine : thread.originalStartLine
  return start !== null && start < end ? `${start}–${end}` : String(end)
}

/** Normalizes a repository-relative path for matching diff files against thread paths. */
export function normalizeDiscussionPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '')
}

/** Returns threads anchored to `filePath` (or `oldPath` for renames), preserving platform order. */
export function discussionsForFile(
  threads: readonly PullRequestDiscussionThread[],
  filePath: string,
  oldPath?: string | null,
): PullRequestDiscussionThread[] {
  const current = normalizeDiscussionPath(filePath)
  const previous = oldPath ? normalizeDiscussionPath(oldPath) : null
  return threads.filter((thread) => {
    if (!thread.path) return false
    const p = normalizeDiscussionPath(thread.path)
    return p === current || (previous !== null && p === previous)
  })
}
