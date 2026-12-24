// Pure shaping helpers for the branch popover: file counts, top-folder grouping and PR summaries.

import {
  changedFileCount,
  GIT_CHANGES_LIMIT,
  type ChangedFile,
  type GitStatus,
  type MergeBlocker,
  type PullRequest,
} from '@shared/git'
import { failingRuns, readyToMerge, waitingVariant } from './next-step'
import { cappedCount } from './parts/capped-count'

/** Files shown in the popover before collapsing the remainder into "n more". */
export const POPOVER_FILES_SHOWN = 8

/** Commits shown per commit section before collapsing the remainder into "n more". */
export const POPOVER_COMMITS_SHOWN = 8

export interface TopFolderGroup {
  /** Top-level directory name, or empty string for files at the repository root. */
  name: string
  isRoot: boolean
  count: number
}

/**
 * Total changed file count from a single source of truth, and the label ("6" or "500+") for the
 * Changes section title.
 */
export function popoverChangeCount(
  status: GitStatus,
  files: readonly ChangedFile[] | null,
): { count: number; overLimit: boolean; label: string } {
  const statusCount = changedFileCount(status.changes)
  const complete =
    files !== null && files.length < GIT_CHANGES_LIMIT && status.changes.untrackedExact !== false
  if (complete) {
    return {
      count: files.length,
      overLimit: false,
      label: cappedCount(files.length, GIT_CHANGES_LIMIT),
    }
  }
  const count = Math.max(files?.length ?? 0, statusCount)
  const overLimit =
    count > GIT_CHANGES_LIMIT ||
    (files !== null && files.length >= GIT_CHANGES_LIMIT && status.changes.untrackedExact === false)
  return {
    count,
    overLimit,
    label: overLimit ? `${GIT_CHANGES_LIMIT}+` : cappedCount(count, GIT_CHANGES_LIMIT),
  }
}

/**
 * Groups changed files by top-level folder before the first commit (when there are more than 8
 * files) or when there are more than 500 changed files.
 */
export function shouldGroupByTopFolder(
  status: GitStatus,
  files: readonly ChangedFile[],
  overLimit: boolean,
): boolean {
  if (overLimit || files.length >= GIT_CHANGES_LIMIT) return true
  return status.head.oid === null && files.length > POPOVER_FILES_SHOWN
}

/** Counts changed files by their top-level folder, largest first, with root files last. */
export function groupByTopFolder(files: readonly ChangedFile[]): TopFolderGroup[] {
  const counts = new Map<string, number>()
  let rootCount = 0
  for (const file of files) {
    const clean = file.path.replace(/\/$/, '')
    const slash = clean.indexOf('/')
    if (slash < 0 && !file.path.endsWith('/')) {
      rootCount += 1
    } else {
      const top = slash < 0 ? clean : clean.slice(0, slash)
      counts.set(top, (counts.get(top) ?? 0) + 1)
    }
  }
  const groups: TopFolderGroup[] = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, isRoot: false, count }))
  if (rootCount > 0) groups.push({ name: '', isRoot: true, count: rootCount })
  return groups
}

export type PopoverPrKind =
  | 'merged'
  | 'closed'
  | 'failing'
  | 'ready'
  | 'pending'
  | 'draft'
  | 'conflicts'
  | 'changes'
  | 'review'
  | 'queue'
  | 'queued'
  | 'open'

export interface PopoverPrSummary {
  kind: PopoverPrKind
  /** First failing check run name when `kind === 'failing'`. */
  failingCheck: string | null
}

/** Concise one-phrase state of the branch's pull or merge request for the popover row. */
export function popoverPrSummary(pr: PullRequest, blocker: MergeBlocker | null): PopoverPrSummary {
  if (pr.state === 'merged') return { kind: 'merged', failingCheck: null }
  if (pr.state === 'closed') return { kind: 'closed', failingCheck: null }
  if (pr.checks.state === 'failing') {
    return { kind: 'failing', failingCheck: failingRuns(pr)[0] ?? null }
  }
  if (readyToMerge(pr, blocker)) return { kind: 'ready', failingCheck: null }
  const variant = waitingVariant(pr, blocker)
  switch (variant) {
    case 'draft':
    case 'draftMr':
      return { kind: 'draft', failingCheck: null }
    case 'conflicts':
      return { kind: 'conflicts', failingCheck: null }
    case 'checks':
      return { kind: 'pending', failingCheck: null }
    case 'changes':
      return { kind: 'changes', failingCheck: null }
    case 'review':
      return { kind: 'review', failingCheck: null }
    case 'queue':
      return { kind: 'queue', failingCheck: null }
    case 'queued':
      return { kind: 'queued', failingCheck: null }
    default:
      return { kind: 'open', failingCheck: null }
  }
}
