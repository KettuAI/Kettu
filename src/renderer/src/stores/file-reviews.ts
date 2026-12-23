// Pending inline review comments across files of a side panel, plus draft text saved per line
// range when the floating popover dismisses on outside click.

import { create } from 'zustand'
import { isRelativePathWithin, remapMovedRelativePath } from '@shared/files'
import type { Platform } from '@shared/platform'
import { randomId } from '@shared/random-id'
import { resolveRootFileRef, type ResolvedRootFileRef } from '@renderer/features/files/multi-root'
import { sameRepoPath } from './project-repos'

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
  /** Unfinished draft text keyed by `reviewDraftKey(panel, path, startLine, endLine)`. */
  drafts: Record<string, string>
  /** Optional primary project path recorded per draft key for primary-root rename/delete sync. */
  draftProjects: Record<string, string>
  clearSession(sessionId: string): void
}

const NO_REVIEWS: FileReviewItem[] = []

export const useFileReviewsStore = create<FileReviewsStore>()(() => ({
  byPanel: {},
  hovered: null,
  drafts: {},
  draftProjects: {},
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

const DRAFT_RANGE_RE = /:(\d+)-(\d+)$/

function parseReviewDraftKey(key: string): {
  panel: string
  draftPath: string
  startLine: number
  endLine: number
} | null {
  const sep = key.indexOf('\0')
  if (sep <= 0 || sep >= key.length - 1) return null
  const panel = key.slice(0, sep)
  const rest = key.slice(sep + 1)
  const rangeMatch = DRAFT_RANGE_RE.exec(rest)
  if (!rangeMatch || rangeMatch.index <= 0) return null
  return {
    panel,
    draftPath: rest.slice(0, rangeMatch.index),
    startLine: Number(rangeMatch[1]),
    endLine: Number(rangeMatch[2]),
  }
}

function splitDraftPath(draftPath: string): { attachedRoot: string | undefined; relPath: string } {
  const sep = draftPath.indexOf('\0')
  if (sep > 0 && sep < draftPath.length - 1 && draftPath.indexOf('\0', sep + 1) < 0) {
    return { attachedRoot: draftPath.slice(0, sep), relPath: draftPath.slice(sep + 1) }
  }
  return { attachedRoot: undefined, relPath: draftPath }
}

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
    id: randomId(),
    createdAt: Date.now(),
  }
  useFileReviewsStore.setState((s) => {
    const list = [...(s.byPanel[panel] ?? []), created]
    const draftKey = reviewDraftKey(panel, target.tabId, item.startLine, item.endLine)
    const drafts = { ...s.drafts }
    delete drafts[draftKey]
    const draftProjects =
      draftKey in s.draftProjects
        ? (() => {
            const next = { ...s.draftProjects }
            delete next[draftKey]
            return next
          })()
        : s.draftProjects
    return {
      byPanel: { ...s.byPanel, [panel]: list },
      drafts,
      draftProjects,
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
    let hasDraftProject = false
    for (const key of Object.keys(s.draftProjects)) {
      if (key.startsWith(draftPrefix)) {
        hasDraftProject = true
        break
      }
    }
    if (!hasPanel && !hasDraft && !hasDraftProject) return s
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
    if (hasDraftProject) {
      const draftProjects: Record<string, string> = {}
      for (const [key, value] of Object.entries(s.draftProjects)) {
        if (!key.startsWith(draftPrefix)) draftProjects[key] = value
      }
      next.draftProjects = draftProjects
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
  projectPath?: string,
): void {
  const key = reviewDraftKey(panel, path, startLine, endLine)
  useFileReviewsStore.setState((s) => {
    const drafts = { ...s.drafts }
    const draftProjects = { ...s.draftProjects }
    if (text.trim()) {
      drafts[key] = text
      if (projectPath) draftProjects[key] = projectPath
    } else {
      delete drafts[key]
      delete draftProjects[key]
    }
    return { drafts, draftProjects }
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
    if (!(key in s.drafts) && !(key in s.draftProjects)) return s
    const drafts = { ...s.drafts }
    delete drafts[key]
    const draftProjects = { ...s.draftProjects }
    delete draftProjects[key]
    return { drafts, draftProjects }
  })
}

export interface FileReviewPathSyncOptions {
  platform?: Platform
  resolvePanelProject?: (panel: string) => string | undefined
}

/**
 * Remaps pending file reviews and unfinished inline comment drafts when files or ancestor folders
 * under `projectPath` are renamed or moved, preserving exact project/root isolation.
 */
export function followFileReviewMoves(
  projectPath: string,
  moves: readonly { from: string; to: string }[],
  options: FileReviewPathSyncOptions = {},
): void {
  if (moves.length === 0) return
  const { platform, resolvePanelProject } = options
  useFileReviewsStore.setState((s) => {
    let reviewsChanged = false
    const nextByPanel: Record<string, FileReviewItem[]> = {}
    for (const [panel, items] of Object.entries(s.byPanel)) {
      let panelChanged = false
      const nextItems = items.map((item) => {
        const target = resolveFileReviewTarget(item)
        const itemRoot = target.root ?? target.projectPath
        if (!sameRepoPath(itemRoot, projectPath)) return item
        const nextPath = remapMovedRelativePath(target.path, moves, platform)
        if (nextPath === target.path) return item
        panelChanged = true
        return {
          ...item,
          projectPath: target.projectPath,
          ...(target.root ? { root: target.root } : {}),
          path: nextPath,
        }
      })
      if (panelChanged) reviewsChanged = true
      nextByPanel[panel] = panelChanged ? nextItems : items
    }

    let draftsChanged = false
    const keptDrafts: Record<string, string> = {}
    const keptDraftProjects: Record<string, string> = {}
    const movedDrafts: { key: string; value: string; project?: string }[] = []

    for (const [key, value] of Object.entries(s.drafts)) {
      const parsed = parseReviewDraftKey(key)
      if (!parsed) {
        keptDrafts[key] = value
        if (key in s.draftProjects) keptDraftProjects[key] = s.draftProjects[key]!
        continue
      }
      const { attachedRoot, relPath } = splitDraftPath(parsed.draftPath)
      const ownerRoot =
        attachedRoot ??
        s.draftProjects[key] ??
        resolvePanelProject?.(parsed.panel) ??
        s.byPanel[parsed.panel]?.[0]?.projectPath
      if (!ownerRoot || !sameRepoPath(ownerRoot, projectPath)) {
        keptDrafts[key] = value
        if (key in s.draftProjects) keptDraftProjects[key] = s.draftProjects[key]!
        continue
      }
      const nextRel = remapMovedRelativePath(relPath, moves, platform)
      if (nextRel === relPath) {
        keptDrafts[key] = value
        if (key in s.draftProjects) keptDraftProjects[key] = s.draftProjects[key]!
        continue
      }
      const nextDraftPath = attachedRoot ? `${attachedRoot}\0${nextRel}` : nextRel
      const nextKey = reviewDraftKey(parsed.panel, nextDraftPath, parsed.startLine, parsed.endLine)
      draftsChanged = true
      movedDrafts.push({
        key: nextKey,
        value,
        ...(key in s.draftProjects ? { project: s.draftProjects[key]! } : {}),
      })
    }

    if (!reviewsChanged && !draftsChanged) return s

    if (draftsChanged) {
      // Apply moved drafts after unmoved entries so a relocated file's draft always wins over any
      // stale entry previously sitting at the destination key.
      for (const moved of movedDrafts) {
        keptDrafts[moved.key] = moved.value
        if (moved.project !== undefined) keptDraftProjects[moved.key] = moved.project
        else delete keptDraftProjects[moved.key]
      }
    }

    return {
      ...(reviewsChanged && { byPanel: nextByPanel }),
      ...(draftsChanged && { drafts: keptDrafts, draftProjects: keptDraftProjects }),
    }
  })
}

/**
 * Drops pending file reviews and unfinished inline comment drafts for files or ancestor folders
 * deleted under `projectPath` so recreated files never inherit stale reviews or ghost drafts.
 */
export function pruneRemovedFileReviews(
  projectPath: string,
  paths: readonly string[],
  options: FileReviewPathSyncOptions = {},
): void {
  if (paths.length === 0) return
  const { platform, resolvePanelProject } = options
  const isRemoved = (relPath: string): boolean =>
    paths.some((deleted) => isRelativePathWithin(relPath, deleted, platform))

  useFileReviewsStore.setState((s) => {
    let reviewsChanged = false
    const removedIds = new Set<string>()
    const nextByPanel: Record<string, FileReviewItem[]> = {}
    for (const [panel, items] of Object.entries(s.byPanel)) {
      const kept: FileReviewItem[] = []
      let panelChanged = false
      for (const item of items) {
        const target = resolveFileReviewTarget(item)
        const itemRoot = target.root ?? target.projectPath
        if (sameRepoPath(itemRoot, projectPath) && isRemoved(target.path)) {
          panelChanged = true
          removedIds.add(item.id)
          continue
        }
        kept.push(item)
      }
      if (panelChanged) reviewsChanged = true
      if (kept.length > 0) nextByPanel[panel] = panelChanged ? kept : items
    }

    let draftsChanged = false
    const nextDrafts: Record<string, string> = {}
    const nextDraftProjects: Record<string, string> = {}
    for (const [key, value] of Object.entries(s.drafts)) {
      const parsed = parseReviewDraftKey(key)
      if (!parsed) {
        nextDrafts[key] = value
        if (key in s.draftProjects) nextDraftProjects[key] = s.draftProjects[key]!
        continue
      }
      const { attachedRoot, relPath } = splitDraftPath(parsed.draftPath)
      const ownerRoot =
        attachedRoot ??
        s.draftProjects[key] ??
        resolvePanelProject?.(parsed.panel) ??
        s.byPanel[parsed.panel]?.[0]?.projectPath
      if (ownerRoot && sameRepoPath(ownerRoot, projectPath) && isRemoved(relPath)) {
        draftsChanged = true
        continue
      }
      nextDrafts[key] = value
      if (key in s.draftProjects) nextDraftProjects[key] = s.draftProjects[key]!
    }

    if (!reviewsChanged && !draftsChanged) return s

    const hoveredRemoved = s.hovered !== null && removedIds.has(s.hovered)
    return {
      ...(reviewsChanged && { byPanel: nextByPanel }),
      ...(hoveredRemoved && { hovered: null }),
      ...(draftsChanged && { drafts: nextDrafts, draftProjects: nextDraftProjects }),
    }
  })
}
