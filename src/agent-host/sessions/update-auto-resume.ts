// Pure eligibility, concurrency, and slot-activity helpers for post-update auto-resume.

import type { SessionRecord } from '../storage'
import { DEFAULT_UPDATE_AUTO_RESUME_CONCURRENCY } from './constants'
import type { Live } from './live'

/** Configured max concurrent sessions auto-resumed after an update restart. */
export function updateAutoResumeConcurrency(configured: number | undefined): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1) {
    return Math.floor(configured)
  }
  return DEFAULT_UPDATE_AUTO_RESUME_CONCURRENCY
}

/**
 * Walks `parentId` and `startedBy` ancestors to detect child sessions owned by a workflow step,
 * routine, Bot work session, or paused Bot so startup auto-resume never re-triggers managed or
 * already-completed step work.
 */
export function hasManagedNonAutoResumeAncestor(
  record: SessionRecord,
  lookup: (id: string) => SessionRecord | undefined,
  botPaused?: (botId: string) => boolean,
): boolean {
  const seen = new Set<string>([record.id])
  const queue: string[] = []
  if (record.parentId) queue.push(record.parentId)
  if (record.startedBy) queue.push(record.startedBy)
  while (queue.length > 0) {
    const id = queue.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const ancestor = lookup(id)
    if (!ancestor) continue
    if (
      ancestor.origin === 'task' ||
      ancestor.origin === 'routine' ||
      ancestor.origin === 'bot_work'
    ) {
      return true
    }
    if (ancestor.origin === 'bot_main' && ancestor.bot?.botId && botPaused?.(ancestor.bot.botId)) {
      return true
    }
    if (ancestor.parentId) queue.push(ancestor.parentId)
    if (ancestor.startedBy) queue.push(ancestor.startedBy)
  }
  return false
}

export interface UpdateAutoResumeEligibilityDeps {
  isArchived: (record: SessionRecord) => boolean
  isProjectArchived: (record: SessionRecord) => boolean
  lookup: (id: string) => SessionRecord | undefined
  botPaused?: (botId: string) => boolean
}

/**
 * Whether a session is eligible for post-update auto-resume right now.
 * Only `user` and non-paused `bot_main` sessions interrupted by an update (`reason === 'update'`)
 * without `waitingForUser` qualify; `bot_work` is managed by `BotManager`, and workflow/routine
 * sessions or child sessions owned by them are never auto-resumed here.
 */
export function isEligibleForUpdateAutoResume(
  record: SessionRecord | undefined,
  deps: UpdateAutoResumeEligibilityDeps,
): boolean {
  if (!record) return false
  if (record.origin !== 'user' && record.origin !== 'bot_main') return false
  if (deps.isArchived(record) || deps.isProjectArchived(record)) return false
  if (record.origin === 'bot_main' && record.bot?.botId && deps.botPaused?.(record.bot.botId)) {
    return false
  }
  if (hasManagedNonAutoResumeAncestor(record, deps.lookup, deps.botPaused)) return false
  const interrupted = record.interrupted
  if (!interrupted || interrupted.reason !== 'update' || interrupted.waitingForUser === true) {
    return false
  }
  if (record.worktree && record.worktree.removed !== undefined) return false
  return true
}

/** Whether a tracked session still occupies an active foreground post-update auto-resume slot. */
export function isActiveUpdateAutoResume(live: Live | undefined, launching: boolean): boolean {
  if (launching) return true
  if (!live || live.closing || live.removing) return false
  return (
    live.turn !== null &&
    !live.turn.ended &&
    live.thread.session.status === 'running' &&
    live.thread.session.waitingBackground !== true
  )
}
