import { useEffect, useMemo, useState } from 'react'
import {
  isMergeRequest,
  remoteHostOf,
  type CheckRunFailure,
  type GitStatus,
  type GitTools,
  type MergeBlocker,
  type PullRequest,
  type PullRequestFiles,
} from '@shared/git'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { asksMergeOptions, readyToMerge } from '../next-step'
import type { MergeState } from '../use-merge-state'

export interface CheckFailuresState {
  items: readonly CheckRunFailure[]
  loading: boolean
}

const failureCache = new Map<string, readonly CheckRunFailure[]>()
const filesCache = new Map<string, PullRequestFiles>()
const MAX_CACHE = 40

function putCached<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * Loads concise failure output lines for failing checks of `pr` on demand, cached per
 * `(projectPath, url, headOid, failed runs)` so switching tabs does not re-query the host.
 */
export function useCheckFailures(projectPath: string, pr: PullRequest): CheckFailuresState {
  const failingKey = pr.checks.runs
    .filter((r) => r.outcome === 'failed')
    .map((r) => `${r.name}\0${r.url ?? ''}`)
    .join('\n')
  const want = (pr.state === 'open' || pr.state === 'draft') && pr.checks.state === 'failing'
  const key = want ? `${projectPath}\0${pr.url}\0${pr.headOid ?? ''}\0${failingKey}` : null
  const [loaded, setLoaded] = useState<{ key: string; items: readonly CheckRunFailure[] } | null>(
    () => (key && failureCache.has(key) ? { key, items: failureCache.get(key)! } : null),
  )

  useEffect(() => {
    if (!key) return
    if (failureCache.has(key)) return
    let active = true
    host('git.checkFailures', { projectPath, url: pr.url }).then(
      (items) => {
        if (!active) return
        putCached(failureCache, key, items)
        setLoaded({ key, items })
      },
      () => {
        if (!active) return
        setLoaded({ key, items: [] })
      },
    )
    return () => {
      active = false
    }
  }, [key, projectPath, pr.url])

  if (!key) return { items: [], loading: false }
  const cached = failureCache.get(key)
  if (cached !== undefined) return { items: cached, loading: false }
  if (loaded?.key === key) return { items: loaded.items, loading: false }
  return { items: [], loading: true }
}

export interface PullRequestFilesState {
  data: PullRequestFiles | null
  loading: boolean
  error: string | null
}

const filesCacheKey = (projectPath: string, url: string, headOid: string | null): string =>
  `${projectPath}\0${url}\0${headOid ?? ''}`

/** Reads the files changed by `pr` against its base commit, cached per `(projectPath, url, headOid)`. */
export function usePullRequestFiles(
  projectPath: string,
  pr: PullRequest | null,
  enabled: boolean,
): PullRequestFilesState {
  return usePullRequestFilesByUrl(
    projectPath,
    pr?.url ?? null,
    pr?.headOid ?? null,
    enabled && pr !== null,
  )
}

/**
 * Loads PR changed files by `(projectPath, url, headOid)` so diff tabs can step through PR files
 * even when the PR pane is no longer visible.
 */
export function usePullRequestFilesByUrl(
  projectPath: string,
  url: string | null,
  headOid: string | null,
  enabled: boolean,
): PullRequestFilesState {
  const key = enabled && url ? filesCacheKey(projectPath, url, headOid) : null
  const [state, setState] = useState<{
    key: string
    data: PullRequestFiles | null
    error: string | null
  } | null>(() =>
    key && filesCache.has(key) ? { key, data: filesCache.get(key)!, error: null } : null,
  )

  useEffect(() => {
    if (!key || !url) return
    if (filesCache.has(key)) return
    let active = true
    host('git.pullRequestFiles', { projectPath, url }).then(
      (data) => {
        if (!active) return
        putCached(filesCache, key, data)
        if (data.headOid && data.headOid !== headOid) {
          putCached(filesCache, filesCacheKey(projectPath, url, data.headOid), data)
        }
        setState({ key, data, error: null })
      },
      (err: unknown) => {
        if (!active) return
        const msg = errorCode(err) === 'unknown_method' ? null : errorMessage(err)
        setState({ key, data: null, error: msg })
      },
    )
    return () => {
      active = false
    }
  }, [key, projectPath, url, headOid])

  return useMemo(() => {
    if (!key) return { data: null, loading: false, error: null }
    const cached = filesCache.get(key)
    if (cached) return { data: cached, loading: false, error: null }
    if (state?.key === key) return { data: state.data, loading: false, error: state.error }
    return { data: null, loading: true, error: null }
  }, [key, state])
}

/** Exposes cached PR files synchronously for cross-file F7 stepping in DiffPreview. */
export function peekPullRequestFiles(
  projectPath: string,
  pr: PullRequest | null,
): PullRequestFiles | null {
  if (!pr) return null
  return filesCache.get(filesCacheKey(projectPath, pr.url, pr.headOid ?? null)) ?? null
}

export type PrBlockerKind =
  | 'draft'
  | 'draftMr'
  | 'conflicts'
  | 'behind'
  | 'discussions'
  | 'permission'
  | 'queue'
  | 'queued'
  | 'methods'
  | 'blocked'
  | 'checksUnknown'
  | 'reviewRequired'
  | 'changesRequested'

export interface PrBlocker {
  kind: PrBlockerKind
  tone: 'danger' | 'warn' | 'muted'
}

/**
 * The single non-check, non-individual-reviewer reason keeping an open/draft PR from merging,
 * or null when checks or reviewer rows already explain it (or it is ready to merge).
 */
export function prBlockerOf(pr: PullRequest, merge: MergeState): PrBlocker | null {
  if (pr.state === 'merged' || pr.state === 'closed') return null
  const mr = isMergeRequest(pr)
  if (pr.state === 'draft') return { kind: mr ? 'draftMr' : 'draft', tone: 'muted' }
  if (pr.mergeable === 'conflicting' || merge.blocker === 'conflicts') {
    return { kind: 'conflicts', tone: 'danger' }
  }
  const hasReviewers = (pr.reviewers?.length ?? 0) > 0
  if (merge.blocker === 'behind') return { kind: 'behind', tone: 'warn' }
  if (merge.blocker === 'discussions') return { kind: 'discussions', tone: 'warn' }
  if (merge.blocker === 'permission') return { kind: 'permission', tone: 'muted' }
  if (merge.blocker === 'queued') return { kind: 'queued', tone: 'warn' }
  if (merge.blocker === 'queue') return { kind: 'queue', tone: 'muted' }
  if (merge.blocker === 'methods') return { kind: 'methods', tone: 'muted' }
  if (merge.blocker === 'checksUnknown') return { kind: 'checksUnknown', tone: 'muted' }
  if (merge.blocker === 'blocked') return { kind: 'blocked', tone: 'warn' }
  if (pr.checks.state === 'failing' || pr.checks.state === 'pending') return null
  if (pr.review === 'changes_requested' || merge.blocker === 'changesRequested') {
    return hasReviewers ? null : { kind: 'changesRequested', tone: 'danger' }
  }
  if (pr.review === 'review_required' || merge.blocker === 'reviewRequired') {
    return hasReviewers ? null : { kind: 'reviewRequired', tone: 'muted' }
  }
  if (pr.mergeable === 'blocked') return { kind: 'blocked', tone: 'warn' }
  return null
}

/**
 * Whether the PR page currently renders a primary button of its own, so the header sync button
 * only turns light-blue when the page below has none.
 */
export function prPageHasPrimaryAction(
  status: GitStatus,
  pr: PullRequest | null,
  gh: GitTools['gh']['state'] | null,
  glab: GitTools['gh']['state'] | null,
  blocker: MergeBlocker | null = null,
): boolean {
  const remoteHost = remoteHostOf(status.remote)
  if (!remoteHost) return !status.remote
  if (!pr) {
    if (remoteHost.provider === 'gitlab') return glab !== null
    if (gh === null) return false
    if (gh === 'ready' && status.head.detached && !status.head.branch) return false
    return true
  }
  if (pr.state === 'closed') return false
  if (pr.state === 'merged') {
    const target = status.defaultBranch ?? (pr.base || null)
    return target !== null && status.head.branch !== target
  }
  if (pr.checks.state === 'failing') return true
  if (readyToMerge(pr, blocker) && asksMergeOptions(pr)) {
    return true
  }
  return false
}
