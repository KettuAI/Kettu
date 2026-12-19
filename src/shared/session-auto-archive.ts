import type { SessionSummary } from './agent-host'
import { canArchiveSession, type ArchivableSession } from './session-archive'

/** User settings governing whether agents or Bots may auto-archive finished sessions. */
export interface AutoArchiveSettings {
  /** Allow agents/automation to auto-archive finished top-level user sessions. */
  finishedSessions: boolean
  /** Allow Bots/automation to auto-archive finished Bot work sessions (`origin === 'bot_work'`). */
  finishedBotWork: boolean
}

export const DEFAULT_AUTO_ARCHIVE_SETTINGS: AutoArchiveSettings = {
  finishedSessions: true,
  finishedBotWork: false,
}

export type AutoArchiveBlockReason = 'bot_work_disabled' | 'user_session_disabled'

export type AutoArchiveDecision =
  { allowed: true } | { allowed: false; reason: AutoArchiveBlockReason }

export interface AutoArchivePolicyInput {
  origin?: SessionSummary['origin'] | null
  parentId?: string | null
  startedBy?: string | null
  settings: AutoArchiveSettings
}

/**
 * Evaluates whether an automated/agent-initiated archive is permitted for a session.
 *
 * Guardrails:
 * 1. Respect `settings.finishedBotWork` for `bot_work` sessions.
 * 2. Respect `settings.finishedSessions` for top-level user sessions (`origin === 'user'` with no parent/starter).
 * 3. Parent-started non-`bot_work` child sessions remain manageable by their orchestrator.
 */
export function checkAutoArchivePolicy(input: AutoArchivePolicyInput): AutoArchiveDecision {
  const origin = input.origin ?? 'user'
  if (origin === 'bot_work') {
    if (!input.settings.finishedBotWork) {
      return { allowed: false, reason: 'bot_work_disabled' }
    }
    return { allowed: true }
  }
  if (
    origin === 'user' &&
    (input.parentId ?? null) === null &&
    (input.startedBy ?? null) === null
  ) {
    if (!input.settings.finishedSessions) {
      return { allowed: false, reason: 'user_session_disabled' }
    }
  }
  return { allowed: true }
}

/** Formats a clear agent-facing refusal message for a blocked automatic archive attempt. */
export function autoArchiveRefusalMessage(
  reason: AutoArchiveBlockReason,
  sessionTitle: string,
): string {
  switch (reason) {
    case 'bot_work_disabled':
      return (
        `Cannot auto-archive Bot work session "${sessionTitle}" because auto-archiving finished ` +
        'Bot work sessions is turned off in Settings > Bots > Work sessions > Auto-archive finished Bot work sessions ' +
        '(setting id: conversation.auto-archive-finished-bot-work). Leave it in the sidebar for the user to review and archive.'
      )
    case 'user_session_disabled':
      return (
        `Cannot archive "${sessionTitle}" because allowing agents to archive sessions is turned off ` +
        'in Settings > Agents > Sessions agents start > Allow agents to archive sessions ' +
        '(setting id: conversation.auto-archive-finished-sessions). Leave it in the sidebar for the user to archive manually.'
      )
  }
}

export type FinishedCandidateSummary = ArchivableSession &
  Pick<
    SessionSummary,
    | 'id'
    | 'pinnedAt'
    | 'permissionCount'
    | 'directPermissionCount'
    | 'workPending'
    | 'stillRunning'
    | 'lastTurn'
  >

export interface FinishedCandidateNode {
  summary: FinishedCandidateSummary
  children: readonly FinishedCandidateNode[]
  subagents?: readonly (Pick<
    SessionSummary,
    'status' | 'archivedAt' | 'permissionCount' | 'stillRunning'
  > & { id?: string })[]
}

function isBusyOrWaitingSummary(
  summary: Pick<
    SessionSummary,
    'status' | 'permissionCount' | 'directPermissionCount' | 'workPending' | 'stillRunning'
  > & { archivedAt?: number | null },
): boolean {
  if (summary.archivedAt != null) return false
  if (
    summary.status === 'running' ||
    summary.status === 'starting' ||
    summary.status === 'awaiting_permission'
  ) {
    return true
  }
  if ((summary.permissionCount ?? 0) > 0 || (summary.directPermissionCount ?? 0) > 0) {
    return true
  }
  if (summary.workPending === true || summary.stillRunning != null) {
    return true
  }
  return false
}

function hasActiveSubtree(node: FinishedCandidateNode, options?: FinishedArchiveOptions): boolean {
  if (isBusyOrWaitingSummary(node.summary)) return true
  if (node.summary.origin === 'bot_work' && options?.isActiveBotWork?.(node.summary.id) === true) {
    return true
  }
  if (options?.hasRunningWork?.(node.summary.id) === true) return true
  if (
    node.subagents?.some(
      (sub) =>
        sub.archivedAt == null &&
        (sub.status === 'running' ||
          sub.status === 'starting' ||
          sub.status === 'awaiting_permission' ||
          (sub.permissionCount ?? 0) > 0 ||
          sub.stillRunning != null ||
          (sub.id !== undefined && options?.hasRunningWork?.(sub.id) === true)),
    )
  ) {
    return true
  }
  return node.children.some((child) => hasActiveSubtree(child, options))
}

export interface FinishedArchiveOptions {
  /** Returns true when a Bot work session still has an active linked BotRequest. */
  isActiveBotWork?: (sessionId: string) => boolean
  /** Returns true when a session currently has a running terminal or other live work. */
  hasRunningWork?: (sessionId: string) => boolean
}

/** Collects every session and subagent ID present in `nodes` (for narrow store selectors). */
export function collectCandidateTreeIds(nodes: readonly FinishedCandidateNode[]): Set<string> {
  const ids = new Set<string>()
  const walk = (list: readonly FinishedCandidateNode[]) => {
    for (const node of list) {
      ids.add(node.summary.id)
      if (node.subagents) {
        for (const sub of node.subagents) {
          if (sub.id !== undefined) ids.add(sub.id)
        }
      }
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return ids
}

/**
 * Whether a single session is finished and safe to include in a user-triggered
 * "Archive finished sessions" batch sweep (excludes pinned, active, waiting, or untouched blank sessions).
 */
export function isFinishedArchivableSession(
  summary: FinishedCandidateSummary,
  options?: FinishedArchiveOptions,
): boolean {
  const activeBotRequest =
    summary.origin === 'bot_work' && options?.isActiveBotWork?.(summary.id) === true
  if (!canArchiveSession(activeBotRequest ? { ...summary, activeBotRequest } : summary)) {
    return false
  }
  if (summary.pinnedAt != null) return false
  if (isBusyOrWaitingSummary(summary)) return false
  if (options?.hasRunningWork?.(summary.id) === true) return false
  return (
    summary.lastTurn != null ||
    summary.status === 'closed' ||
    summary.status === 'failed' ||
    summary.origin === 'bot_work'
  )
}

/**
 * Collects top-level finished archivable session IDs from a project/group session tree.
 * Skips any session that is pinned, untouched, active, waiting for input, or has active descendants.
 */
export function collectFinishedArchivableIds(
  nodes: readonly FinishedCandidateNode[],
  options?: FinishedArchiveOptions,
): string[] {
  const ids: string[] = []
  for (const node of nodes) {
    if (!isFinishedArchivableSession(node.summary, options)) continue
    if (hasActiveSubtree(node, options)) continue
    ids.push(node.summary.id)
  }
  return ids
}
