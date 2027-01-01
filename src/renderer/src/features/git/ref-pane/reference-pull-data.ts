// What the views of a pull request's tab share: the part each reads, the files' threads by path,
// and where a jump from the conversation lands in the Files view.

import type { TFunction } from 'i18next'
import type { FileDiffMetadata } from '@pierre/diffs'
import { useEffect, useMemo } from 'react'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type {
  ReferenceCheck,
  ReferenceCheckPhase,
  ReferencePullChecks,
  ReferencePullFile,
} from '@shared/git-thread'
import {
  loadPullPart,
  threadKeyOf,
  useReferenceThreadsStore,
  viewedStamp,
  type PullPartName,
  type PullParts,
} from '@renderer/stores/reference-threads'
import type { AnchoredDiscussion } from '@renderer/features/files/diff-discussions'
import { normalizeDiscussionPath } from '../pane/pr-discussions-data'
import type { PendingJump } from './use-reference-reading'

export type PullView = 'conversation' | 'files' | 'checks'

/** A part of a pull request, read on first use; another view reading it shares the read. */
export function usePullPart<K extends PullPartName>(
  hostId: string | null,
  url: string,
  part: K,
): PullParts[K] | undefined {
  const key = threadKeyOf(hostId, url)
  const entry = useReferenceThreadsStore((s) => s.pulls[key]?.[part]) as PullParts[K] | undefined
  // A part forgotten, as when gh's account changes, is read again.
  const missing = entry === undefined
  useEffect(() => {
    void loadPullPart(hostId, url, part)
  }, [hostId, url, part, missing])
  return entry
}

/** The review threads on each listed file, by the file's path, and those on none of them. */
export interface FileThreads {
  byFile: ReadonlyMap<string, readonly PullRequestDiscussionThread[]>
  elsewhere: readonly PullRequestDiscussionThread[]
}

const NO_THREADS: FileThreads = { byFile: new Map(), elsewhere: [] }

// Each listed file by the paths a thread may name it with: its path now and, when renamed or
// deleted, the one before. A path now wins over another file's old one.
function filesByPath(files: readonly ReferencePullFile[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const file of files) {
    if (file.oldPath) index.set(normalizeDiscussionPath(file.oldPath), file.path)
  }
  for (const file of files) index.set(normalizeDiscussionPath(file.path), file.path)
  return index
}

export function useFileThreads(
  threads: readonly PullRequestDiscussionThread[] | undefined,
  files: readonly ReferencePullFile[] | undefined,
): FileThreads {
  return useMemo(() => {
    if (!threads || !files) return NO_THREADS
    const index = filesByPath(files)
    const byFile = new Map<string, PullRequestDiscussionThread[]>()
    const elsewhere: PullRequestDiscussionThread[] = []
    for (const thread of threads) {
      const path = thread.path ? index.get(normalizeDiscussionPath(thread.path)) : undefined
      if (path === undefined) elsewhere.push(thread)
      else byFile.set(path, [...(byFile.get(path) ?? []), thread])
    }
    return { byFile, elsewhere }
  }, [threads, files])
}

/** Where a jump lands in the Files view: a listed file, or (null) the conversations outside it. */
export interface ShownJump {
  path: string | null
  threadId: string | null
  seq: number
}

export function useShownJump(
  jump: PendingJump | null,
  files: readonly ReferencePullFile[] | undefined,
): ShownJump | null {
  return useMemo(() => {
    if (!jump || !files) return jump
    return { ...jump, path: filesByPath(files).get(normalizeDiscussionPath(jump.path)) ?? null }
  }, [jump, files])
}

/**
 * The threads a file's patch can show on its lines, and the rest. GitHub's patch holds only the
 * changed hunks, so a thread lands on its own line when a hunk of its side covers it; one on a
 * line outside them, or outdated, is listed under the diff instead.
 */
export function anchorPatchThreads(
  threads: readonly PullRequestDiscussionThread[],
  fileDiff: FileDiffMetadata | null,
): { anchored: AnchoredDiscussion[]; loose: PullRequestDiscussionThread[] } {
  const anchored: AnchoredDiscussion[] = []
  const loose: PullRequestDiscussionThread[] = []
  for (const thread of threads) {
    const side: 'left' | 'right' =
      fileDiff?.type === 'deleted'
        ? 'left'
        : fileDiff?.type === 'new'
          ? 'right'
          : thread.side === 'LEFT'
            ? 'left'
            : 'right'
    const line = thread.line
    // An outdated thread was written on another version of the file.
    const shown =
      fileDiff !== null &&
      !thread.outdated &&
      line !== null &&
      fileDiff.hunks.some((hunk) =>
        side === 'left'
          ? line >= hunk.deletionStart && line < hunk.deletionStart + hunk.deletionCount
          : line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount,
      )
    if (shown) anchored.push({ thread, side, lineNumber: line })
    else loose.push(thread)
  }
  return { anchored, loose }
}

/** Whether a check has yet to end on its own; one awaiting approval waits for a person. */
function isUnfinished(run: ReferenceCheck): boolean {
  return run.phase === 'running' || run.phase === 'queued'
}

/** Whether the checks may still change by themselves, and so are worth reading again. */
export function checksUnfinished(checks: ReferencePullChecks): boolean {
  return checks.runs.some(isUnfinished) || (checks.truncated && checks.state === 'pending')
}

/** Whether some workflow runs were left unread, so neither none nor all passed can be said. */
export function checksIncomplete(checks: ReferencePullChecks): boolean {
  return checks.workflowsUnread === true || checks.workflowsTruncated === true
}

/** The phase the checks' sum shows, which GitHub's own sum can make worse than the runs listed. */
export function checksPhaseOf(checks: ReferencePullChecks): ReferenceCheckPhase {
  const first = checks.runs.find((run) => run.phase !== 'skipped')?.phase ?? 'skipped'
  if (checks.state === 'failing' && first !== 'failed') return 'failed'
  if (checks.state === 'pending' && (first === 'passed' || first === 'skipped')) return 'running'
  return first
}

export function splitPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/')
  return slash === -1
    ? { name: path, dir: '' }
    : { name: path.slice(slash + 1), dir: path.slice(0, slash) }
}

/** The checks' sum in a few words, as the conversation and the Checks view head them. */
export function checksHeadline(checks: ReferencePullChecks, t: TFunction<'git'>): string {
  const count = (phase: ReferenceCheckPhase) =>
    checks.runs.reduce((sum, run) => sum + (run.phase === phase ? 1 : 0), 0)
  const incomplete = checksIncomplete(checks)
  if (checks.runs.length === 0) {
    return incomplete ? t('thread.checks.incomplete') : t('thread.checks.noneShort')
  }
  const failed = count('failed')
  if (failed > 0) return t('thread.checks.failing', { count: failed })
  // Failing on a check past those listed.
  if (checks.state === 'failing') return t('thread.checks.failingUnlisted')
  const approval = count('approval')
  if (approval > 0) return t('thread.checks.approval', { count: approval })
  const running = count('running')
  if (running > 0) return t('thread.checks.pending', { count: running })
  const queued = count('queued')
  if (queued > 0) return t('thread.checks.queuedCount', { count: queued })
  if (checks.state === 'pending') return t('thread.checks.pendingUnlisted')
  if (incomplete) return t('thread.checks.passingSoFar')
  return t('thread.checks.passing')
}

/** Where a file stands for its reader: viewed, changed since it was viewed, or not viewed. */
export type ViewedMark = 'viewed' | 'changed' | null

/** Each file's viewed mark, kept on this device and compared with the file's current blob. */
export function useViewed(
  hostId: string | null,
  url: string,
): (file: ReferencePullFile) => ViewedMark {
  const marks = useReferenceThreadsStore((s) => s.viewed[threadKeyOf(hostId, url)])
  return (file) => {
    const stamp = marks?.[file.path]
    if (stamp === undefined) return null
    return stamp === viewedStamp(file) ? 'viewed' : 'changed'
  }
}
