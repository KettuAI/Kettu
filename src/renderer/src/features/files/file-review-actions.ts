import { resolveFileReviewTarget, type FileReviewItem } from '@renderer/stores/file-reviews'
import { openFile } from '@renderer/stores/files'
import type { ReplyComment } from '@renderer/stores/reply-comments'
import { lineRef } from './file-quote'
import type { ResolvedRootFileRef } from './multi-root'
import { nameOf } from './paths'

/** Opens (or reopens after close) the file and line referenced by a pending review item. */
export function jumpToFileReview(
  item: Pick<FileReviewItem, 'projectPath' | 'path' | 'root' | 'startLine'>,
  options: { fromPanel?: boolean } = { fromPanel: true },
): void {
  const target = resolveFileReviewTarget(item)
  openFile(target.projectPath, target.path, item.startLine, {
    ...(options.fromPanel !== undefined && { fromPanel: options.fromPanel }),
    ...(target.root && { root: target.root }),
  })
}

/** Converts a pending file review item into a composer draft comment without leaking NUL tab ids. */
export function reviewItemToDraftComment(item: FileReviewItem): ReplyComment {
  const target = resolveFileReviewTarget(item)
  return {
    id: item.id,
    entryId: `file:${target.tabId}`,
    passage: lineRef(target.displayPath, [item.startLine, item.endLine]),
    start: item.startLine,
    end: item.endLine,
    comment: item.comment,
    file: {
      projectPath: target.projectPath,
      ...(target.root && { root: target.root }),
      path: target.path,
      startLine: item.startLine,
      endLine: item.endLine,
      text: item.text,
    },
  }
}

/** Formats the visible label and tooltip for a review dock row without exposing NUL tab ids. */
export function reviewDockRowLabels(
  item: Pick<FileReviewItem, 'projectPath' | 'path' | 'root' | 'startLine' | 'endLine'>,
): { label: string; title: string; target: ResolvedRootFileRef } {
  const target = resolveFileReviewTarget(item)
  const range: [number, number] = [item.startLine, item.endLine]
  return {
    label: lineRef(nameOf(target.path), range),
    title: lineRef(target.displayPath, range),
    target,
  }
}
