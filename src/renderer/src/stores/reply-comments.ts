import { create } from 'zustand'
import {
  readDraftComments,
  writeDraftComments,
  type DraftComment,
} from '@renderer/features/session/composer/drafts'
import { useThreadsStore } from './threads'

// The comments on passages of agent messages that wait in a session's composer, in thread order,
// kept with the session's draft.

export type ReplyComment = DraftComment

interface ReplyCommentsStore {
  /** By session; a session not here has what its stored draft holds. */
  bySession: Record<string, ReplyComment[]>
  /** The comment whose row is pointed at, whose passage the thread marks more strongly. */
  hovered: string | null
  clearSession(sessionId: string): void
}

const NO_COMMENTS: ReplyComment[] = []

export const useReplyCommentsStore = create<ReplyCommentsStore>()(() => ({
  bySession: {},
  hovered: null,
  clearSession(sessionId) {
    clearReplyCommentsSession(sessionId)
  },
}))

// Read once per session with saved comments, so a selector keeps returning the same list.
const stored = new Map<string, ReplyComment[]>()

function storedComments(sessionId: string): ReplyComment[] {
  let comments = stored.get(sessionId)
  if (!comments) {
    comments = readDraftComments(sessionId)
    if (comments.length === 0) return NO_COMMENTS
    stored.set(sessionId, comments)
  }
  return comments
}

export function commentsOf(sessionId: string): ReplyComment[] {
  return useReplyCommentsStore.getState().bySession[sessionId] ?? storedComments(sessionId)
}

export function useReplyComments(sessionId: string): ReplyComment[] {
  return useReplyCommentsStore((s) => s.bySession[sessionId] ?? storedComments(sessionId))
}

function setComments(sessionId: string, comments: ReplyComment[]): void {
  writeDraftComments(sessionId, comments)
  stored.delete(sessionId)
  if (comments.length === 0) {
    useReplyCommentsStore.setState((s) => {
      if (!(sessionId in s.bySession)) return s
      const bySession = { ...s.bySession }
      delete bySession[sessionId]
      return { bySession }
    })
    return
  }
  useReplyCommentsStore.setState((s) => ({ bySession: { ...s.bySession, [sessionId]: comments } }))
}

/**
 * Puts the comment among the others in thread order: by message, then by where in it the passage
 * starts. A message no longer loaded lies in older pages, so before every loaded one.
 */
export function addComment(sessionId: string, comment: ReplyComment): void {
  const order = useThreadsStore.getState().replicas[sessionId]?.state?.order ?? []
  const at = order.indexOf(comment.entryId)
  const current = commentsOf(sessionId)
  const before = (other: ReplyComment): boolean => {
    const index = order.indexOf(other.entryId)
    return index < at || (index === at && other.start <= comment.start)
  }
  const next = current.findIndex((other) => !before(other))
  const place = next < 0 ? current.length : next
  setComments(sessionId, [...current.slice(0, place), comment, ...current.slice(place)])
}

export function editComment(sessionId: string, id: string, text: string): void {
  setComments(
    sessionId,
    commentsOf(sessionId).map((c) => (c.id === id ? { ...c, comment: text } : c)),
  )
}

/** Replaces the composer's reply comments for `sessionId` in memory and draft storage. */
export function setReplyComments(sessionId: string, comments: readonly ReplyComment[]): void {
  const next = [...comments]
  setComments(sessionId, next)
  const hovered = hoveredId()
  if (hovered && !next.some((c) => c.id === hovered)) hoverComment(null)
}

/** Removes the comments `ids`, or every one without them. */
export function removeComments(sessionId: string, ids?: readonly string[]): void {
  const kept = ids ? commentsOf(sessionId).filter((c) => !ids.includes(c.id)) : []
  setComments(sessionId, kept)
  const hovered = hoveredId()
  if (hovered && !kept.some((c) => c.id === hovered)) hoverComment(null)
}

/** Writes the comments to the draft again, after a send emptied the draft and before it is done. */
export function keepComments(sessionId: string): void {
  const comments = commentsOf(sessionId)
  if (comments.length > 0) writeDraftComments(sessionId, comments)
}

const hoveredId = (): string | null => useReplyCommentsStore.getState().hovered

export function hoverComment(id: string | null): void {
  if (hoveredId() !== id) useReplyCommentsStore.setState({ hovered: id })
}

/**
 * Drops in-memory reply comments and cached stored-draft references for `sessionId` without
 * modifying persisted drafts, so archived sessions can restore on unarchive and deleted sessions
 * leave no memory behind after `clearDraft`.
 */
export function clearReplyCommentsSession(sessionId: string): void {
  const cached = stored.get(sessionId)
  stored.delete(sessionId)
  useReplyCommentsStore.setState((s) => {
    const current = s.bySession[sessionId]
    const hoveredRemoved =
      s.hovered !== null &&
      ((current?.some((c) => c.id === s.hovered) ?? false) ||
        (cached?.some((c) => c.id === s.hovered) ?? false))
    if (!current && !hoveredRemoved) return s
    const next: Partial<ReplyCommentsStore> = {}
    if (current) {
      const bySession = { ...s.bySession }
      delete bySession[sessionId]
      next.bySession = bySession
    }
    if (hoveredRemoved) next.hovered = null
    return next
  })
}
