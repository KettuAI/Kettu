// Pure eligibility policies for excluding archived `bot_work` sessions from full-text search
// indexing and safely pruning expired archived `bot_work` history beyond the retention window.
// Every guard fails closed: normal user sessions, Bot main/sibling chats, routines, workflow tasks,
// active/unarchived sessions, and any session with pending delivery or an active worktree stay
// strictly protected.

import { hasPendingBotDelivery } from '@shared/bot-delivery'
import type { SessionRecord } from '../storage'

export const RETENTION_DAY_MS = 24 * 60 * 60 * 1000

export type RetentionProtectionReason =
  | 'disabled'
  | 'protected_origin'
  | 'has_parent'
  | 'not_archived'
  | 'pinned'
  | 'within_retention_window'
  | 'live_or_active'
  | 'watched'
  | 'pending_state'
  | 'pending_delivery'
  | 'active_worktree'
  | 'protected_by_bot_manager'
  | 'protected_descendant'
  | 'has_live_left_subsessions'

export type RetentionEvaluation =
  { eligible: true } | { eligible: false; reason: RetentionProtectionReason }

/**
 * Whether `record` still owns an active (unremoved or pending) Git worktree.
 * Removed worktrees (`worktree.removed !== undefined`) no longer block retention cleanup.
 */
export function hasActiveSessionWorktree(record: Pick<SessionRecord, 'worktree'>): boolean {
  const worktree = record.worktree
  if (!worktree) return false
  if (worktree.pending === true) return true
  return worktree.path !== '' && worktree.removed === undefined
}

/**
 * Whether `record` should be excluded from the derived full-text search index (`search-*.db`).
 * Excludes archived `bot_work` sessions (and `subagent` descendants owned by an archived `bot_work`
 * root) when `excludeArchivedBotWork` is enabled, while never excluding user sessions, Bot
 * main/sibling chats, routines, workflow tasks, or active (unarchived) `bot_work` sessions.
 */
export function isBotWorkSearchExcluded(
  record: SessionRecord,
  options: {
    excludeArchivedBotWork: boolean
    isArchived: (record: SessionRecord) => boolean
    parentOf: (parentId: string) => SessionRecord | undefined
  },
): boolean {
  if (!options.excludeArchivedBotWork) return false
  if (record.bot?.role === 'main') return false
  if (record.origin === 'bot_work') {
    return options.isArchived(record)
  }
  if (record.origin !== 'subagent') return false
  if (!options.isArchived(record)) return false

  // Only exclude subagents whose owning root ancestor is a `bot_work` session.
  let current: SessionRecord | undefined = record
  const seen = new Set<string>()
  while (current && current.origin === 'subagent' && current.parentId !== null) {
    if (seen.has(current.id)) return false
    seen.add(current.id)
    current = options.parentOf(current.parentId)
  }
  return current !== undefined && current.origin === 'bot_work' && current.bot?.role !== 'main'
}

export interface RetentionEvaluationContext {
  /** Cutoff timestamp (ms): only sessions with `archivedAt <= cutoffMs` qualify; null disables. */
  cutoffMs: number | null
  hasRecord: (sessionId: string) => boolean
  isArchived: (record: SessionRecord) => boolean
  isLive: (sessionId: string) => boolean
  isActive: (sessionId: string) => boolean
  isTransitioning: (sessionId: string) => boolean
  isWatched: (sessionId: string) => boolean
  isProtectedByBotManager: (sessionId: string) => boolean
}

function hasPendingSessionState(record: SessionRecord): boolean {
  return (
    (record.queue?.length ?? 0) > 0 ||
    (record.pendingInterSession?.length ?? 0) > 0 ||
    (record.waitingDecisions?.length ?? 0) > 0 ||
    record.interrupted !== undefined ||
    record.carry !== undefined
  )
}

function isProtectedDescendant(
  desc: SessionRecord,
  cutoffMs: number,
  ctx: RetentionEvaluationContext,
): boolean {
  if (desc.bot?.role === 'main') return true
  if (desc.origin !== 'subagent' && desc.origin !== 'bot_work') return true
  if (!ctx.isArchived(desc)) return true
  if (desc.pinnedAt !== undefined) return true
  if (
    desc.origin === 'bot_work' &&
    typeof desc.archivedAt === 'number' &&
    Number.isFinite(desc.archivedAt) &&
    desc.archivedAt > cutoffMs
  ) {
    return true
  }
  if (ctx.isLive(desc.id) || ctx.isActive(desc.id) || ctx.isTransitioning(desc.id)) return true
  if (ctx.isWatched(desc.id)) return true
  if (hasPendingSessionState(desc)) return true
  if (hasPendingBotDelivery(desc.botDelivery)) return true
  if (hasActiveSessionWorktree(desc)) return true
  if (ctx.isProtectedByBotManager(desc.id)) return true
  return false
}

/**
 * Evaluates whether a root session record and its entire descendant subtree are strictly eligible
 * for archived `bot_work` retention cleanup. Fails closed on any protected origin, active state,
 * pending delivery, active worktree, BotManager protection, or protected descendant.
 */
export function evaluateArchivedBotWorkRetention(
  root: SessionRecord,
  descendants: readonly SessionRecord[],
  ctx: RetentionEvaluationContext,
): RetentionEvaluation {
  if (ctx.cutoffMs === null || !Number.isFinite(ctx.cutoffMs)) {
    return { eligible: false, reason: 'disabled' }
  }
  if (root.origin !== 'bot_work' || root.bot?.role === 'main') {
    return { eligible: false, reason: 'protected_origin' }
  }
  if (root.parentId !== null && ctx.hasRecord(root.parentId)) {
    return { eligible: false, reason: 'has_parent' }
  }
  if (typeof root.archivedAt !== 'number' || !Number.isFinite(root.archivedAt)) {
    return { eligible: false, reason: 'not_archived' }
  }
  if (root.pinnedAt !== undefined) {
    return { eligible: false, reason: 'pinned' }
  }
  if (root.archivedAt > ctx.cutoffMs) {
    return { eligible: false, reason: 'within_retention_window' }
  }
  if (ctx.isLive(root.id) || ctx.isActive(root.id) || ctx.isTransitioning(root.id)) {
    return { eligible: false, reason: 'live_or_active' }
  }
  if (ctx.isWatched(root.id)) {
    return { eligible: false, reason: 'watched' }
  }
  if (hasPendingSessionState(root)) {
    return { eligible: false, reason: 'pending_state' }
  }
  if (hasPendingBotDelivery(root.botDelivery)) {
    return { eligible: false, reason: 'pending_delivery' }
  }
  if (hasActiveSessionWorktree(root)) {
    return { eligible: false, reason: 'active_worktree' }
  }
  if (ctx.isProtectedByBotManager(root.id)) {
    return { eligible: false, reason: 'protected_by_bot_manager' }
  }
  if (root.leftSubSessions?.some((childId) => ctx.hasRecord(childId))) {
    return { eligible: false, reason: 'has_live_left_subsessions' }
  }
  for (const desc of descendants) {
    if (isProtectedDescendant(desc, ctx.cutoffMs, ctx)) {
      return { eligible: false, reason: 'protected_descendant' }
    }
  }
  return { eligible: true }
}
