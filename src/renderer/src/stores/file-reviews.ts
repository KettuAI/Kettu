// Pending inline review comments across files of a side panel, plus draft text saved per line
// range when the floating popover dismisses on outside click.

import { create } from 'zustand'
import { resolveRootFileRef, type ResolvedRootFileRef } from '@renderer/features/files/multi-root'

export interface FileReviewItem {
  id: string
  projectPath: string
  /** Attached workspace root folder when the file lives outside `projectPath`. */
  root?: string
  /** Path relative to `root ?? projectPath` (never a NUL-encoded tab id). */
  path: string
  startLine: number
  endLine: number
  text: string
  comment: string
  createdAt: number
}

/** Resolves a review item to its clean root, relative path, tab id, and user-visible display path. */
export function resolveFileReviewTarget(
  item: Pick<FileReviewItem, 'projectPath' | 'path' | 'root'>,
): ResolvedRootFileRef {
  return resolveRootFileRef(item.projectPath, item.path, item.root)
}

/** Returns the Files workspace tab id matching `item` (`path` for primary, `root\0path` for attached). */
export function fileReviewTabId(
  item: Pick<FileReviewItem, 'projectPath' | 'path' | 'root'>,
): string {
  return resolveFileReviewTarget(item).tabId
}

interface FileReviewsStore {
  byPanel: Record<string, FileReviewItem[]>
  /** Hovered review id, whose lines highlight in the editor. */
  hovered: string | null
  /** Unfinished draft text keyed by `draftKey(panel, path, startLine, endLine)`. */
  drafts: Record<string, string>
  clearSession(sessionId: string): void
}

const NO_REVIEWS: FileReviewItem[] = []

export const useFileReviewsStore = create<FileReviewsStore>()(() => ({
  byPanel: {},
  hovered: null,
  drafts: {},
  clearSession(sessionId) {
    clearFileReviewsSession(sessionId)
  },
}))

export const reviewDraftKey = (
  panel: string,
  path: string,
  startLine: number,
  endLine: number,
): string => `${panel}\0${path}:${startLine}-${endLine}`

export function reviewsOf(panel: string): FileReviewItem[] {
  return useFileReviewsStore.getState().byPanel[panel] ?? NO_REVIEWS
}

export function useFileReviews(panel: string): FileReviewItem[] {
  return useFileReviewsStore((s) => s.byPanel[panel] ?? NO_REVIEWS)
}

export function addFileReview(
  panel: string,
  item: Omit<FileReviewItem, 'id' | 'createdAt'>,
): FileReviewItem {
  const target = resolveFileReviewTarget(item)
  const created: FileReviewItem = {
    projectPath: target.projectPath,
    ...(target.root && { root: target.root }),
    path: target.path,
    startLine: item.startLine,
    endLine: item.endLine,
    text: item.text,
    comment: item.comment,
    id: crypto.randomUUID(),
    createdAt: Date.now(),
  }
  useFileReviewsStore.setState((s) => {
    const list = [...(s.byPanel[panel] ?? []), created]
    const drafts = { ...s.drafts }
    delete drafts[reviewDraftKey(panel, target.tabId, item.startLine, item.endLine)]
    return {
      byPanel: { ...s.byPanel, [panel]: list },
      drafts,
    }
  })
  return created
}

export function editFileReview(panel: string, id: string, comment: string): void {
  const trimmed = comment.trim()
  if (!trimmed) return
  useFileReviewsStore.setState((s) => {
    const list = s.byPanel[panel]
    if (!list) return s
    return {
      byPanel: {
        ...s.byPanel,
        [panel]: list.map((item) => (item.id === id ? { ...item, comment: trimmed } : item)),
      },
    }
  })
}

export function removeFileReview(panel: string, id: string): void {
  useFileReviewsStore.setState((s) => {
    const list = s.byPanel[panel]
    if (!list) return s
    const next = list.filter((item) => item.id !== id)
    const byPanel = { ...s.byPanel }
    if (next.length > 0) byPanel[panel] = next
    else delete byPanel[panel]
    return {
      byPanel,
      hovered: s.hovered === id ? null : s.hovered,
    }
  })
}

export function clearFileReviews(panel: string): void {
  useFileReviewsStore.setState((s) => {
    const removed = s.byPanel[panel]
    if (!removed) return s
    const byPanel = { ...s.byPanel }
    delete byPanel[panel]
    return {
      byPanel,
      hovered:
        s.hovered !== null && removed.some((item) => item.id === s.hovered) ? null : s.hovered,
    }
  })
}

/** Drops all pending file reviews and unfinished draft popovers belonging to `sessionId`. */
export function clearFileReviewsSession(sessionId: string): void {
  const draftPrefix = `${sessionId}\0`
  useFileReviewsStore.setState((s) => {
    const removed = s.byPanel[sessionId]
    const hasPanel = removed !== undefined
    let hasDraft = false
    for (const key of Object.keys(s.drafts)) {
      if (key.startsWith(draftPrefix)) {
        hasDraft = true
        break
      }
    }
    if (!hasPanel && !hasDraft) return s
    const next: Partial<FileReviewsStore> = {}
    if (hasPanel) {
      const byPanel = { ...s.byPanel }
      delete byPanel[sessionId]
      next.byPanel = byPanel
      if (s.hovered !== null && removed.some((item) => item.id === s.hovered)) {
        next.hovered = null
      }
    }
    if (hasDraft) {
      const drafts: Record<string, string> = {}
      for (const [key, value] of Object.entries(s.drafts)) {
        if (!key.startsWith(draftPrefix)) drafts[key] = value
      }
      next.drafts = drafts
    }
    return next
  })
}

export function hoverFileReview(id: string | null): void {
  if (useFileReviewsStore.getState().hovered !== id) {
    useFileReviewsStore.setState({ hovered: id })
  }
}

export function getReviewDraft(
  panel: string,
  path: string,
  startLine: number,
  endLine: number,
): string {
  return (
    useFileReviewsStore.getState().drafts[reviewDraftKey(panel, path, startLine, endLine)] ?? ''
  )
}

export function setReviewDraft(
  panel: string,
  path: string,
  startLine: number,
  endLine: number,
  text: string,
): void {
  const key = reviewDraftKey(panel, path, startLine, endLine)
  useFileReviewsStore.setState((s) => {
    const drafts = { ...s.drafts }
    if (text.trim()) drafts[key] = text
    else delete drafts[key]
    return { drafts }
  })
}

export function clearReviewDraft(
  panel: string,
  path: string,
  startLine: number,
  endLine: number,
): void {
  const key = reviewDraftKey(panel, path, startLine, endLine)
  useFileReviewsStore.setState((s) => {
    if (!(key in s.drafts)) return s
    const drafts = { ...s.drafts }
    delete drafts[key]
    return { drafts }
  })
}
