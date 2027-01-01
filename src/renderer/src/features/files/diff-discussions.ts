// Anchoring PR/MR review discussion threads onto split and unified diff views and the right-edge
// overview strip.

import type { DiffLineAnnotation, FileDiffMetadata } from '@pierre/diffs'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { DiffChanges } from './diff-changes'

export interface AnchoredDiscussion {
  thread: PullRequestDiscussionThread
  side: 'left' | 'right'
  lineNumber: number
}

export interface DiffDiscussionMark {
  id: string
  /** Percentage from top of the diff overview strip (`0..100`). */
  top: number
  resolved: boolean
  side: 'left' | 'right'
  lineNumber: number
  label: string
}

/** Resolves each discussion thread in this file to its display side and clamped 1-based line. */
export function anchorFileDiscussions(
  threads: readonly PullRequestDiscussionThread[],
  fileDiff: FileDiffMetadata,
): AnchoredDiscussion[] {
  const oldCount = fileDiff.deletionLines.length
  const newCount = fileDiff.additionLines.length
  const out: AnchoredDiscussion[] = []

  for (const thread of threads) {
    const preferred: 'left' | 'right' =
      fileDiff.type === 'deleted'
        ? 'left'
        : fileDiff.type === 'new'
          ? 'right'
          : thread.side === 'LEFT'
            ? 'left'
            : 'right'
    const maxLine = preferred === 'left' ? oldCount : newCount
    const raw = thread.line ?? thread.originalLine ?? 1
    const lineNumber = maxLine > 0 ? Math.max(1, Math.min(maxLine, raw)) : Math.max(1, raw)
    out.push({ thread, side: preferred, lineNumber })
  }

  return out
}

/** Whether any anchored discussion falls outside all changed hunks in a unified diff. */
export function hasDiscussionOutsideHunks(
  anchored: readonly AnchoredDiscussion[],
  fileDiff: FileDiffMetadata,
): boolean {
  if (anchored.length === 0 || fileDiff.isPartial) return false
  for (const item of anchored) {
    const inside = fileDiff.hunks.some((hunk) => {
      if (item.side === 'left') {
        const start = hunk.deletionStart
        const end = start + Math.max(1, hunk.deletionCount) - 1
        return item.lineNumber >= start && item.lineNumber <= end
      }
      const start = hunk.additionStart
      const end = start + Math.max(1, hunk.additionCount) - 1
      return item.lineNumber >= start && item.lineNumber <= end
    })
    if (!inside) return true
  }
  return false
}

/** Converts anchored file discussions to `@pierre/diffs` `DiffLineAnnotation` entries. */
export function toUnifiedLineAnnotations(
  anchored: readonly AnchoredDiscussion[],
): DiffLineAnnotation<PullRequestDiscussionThread>[] {
  return anchored.map((item) => ({
    side: item.side === 'left' ? 'deletions' : 'additions',
    lineNumber: item.lineNumber,
    metadata: item.thread,
  }))
}

/** Keep the discussion button inside the track for both measured and fallback percentages. */
export function clampDiscussionTop(percent: number): number {
  return Math.max(0.5, Math.min(98.5, percent))
}

/** Maps anchored discussions to percentage positions along the right-edge diff overview strip. */
export function discussionOverviewMarks(
  anchored: readonly AnchoredDiscussion[],
  fileDiff: FileDiffMetadata,
  changes: DiffChanges,
  split: boolean,
): DiffDiscussionMark[] {
  if (anchored.length === 0) return []
  const oldTotal = Math.max(1, fileDiff.deletionLines.length)
  const newTotal = Math.max(1, fileDiff.additionLines.length)
  const unifiedTotal = Math.max(1, changes.lines)

  return anchored.map((item) => {
    let ratio: number
    if (split) {
      const denom = item.side === 'left' ? oldTotal : newTotal
      ratio = (item.lineNumber - 0.5) / denom
    } else {
      let removedBefore = 0
      for (const ch of changes.list) {
        if (item.side === 'left') {
          if (ch.deletionStart < item.lineNumber) removedBefore += ch.deletions
        } else if (ch.additionStart <= item.lineNumber) {
          removedBefore += ch.deletions
        }
      }
      const pos =
        item.side === 'left'
          ? Math.min(unifiedTotal, item.lineNumber - 0.5)
          : item.lineNumber - 0.5 + removedBefore
      ratio = pos / unifiedTotal
    }
    const top = clampDiscussionTop(ratio * 100)
    const who =
      item.thread.comments[0]?.author?.name?.trim() || item.thread.comments[0]?.author?.login || ''
    const label = who ? `${who} :${item.lineNumber}` : `:${item.lineNumber}`
    return {
      id: item.thread.id,
      top,
      resolved: item.thread.resolved,
      side: item.side,
      lineNumber: item.lineNumber,
      label,
    }
  })
}
