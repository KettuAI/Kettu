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
  finishedSessions: false,
  finishedBotWork: false,
}

export type AutoArchiveBlockReason = 'in_view' | 'bot_work_disabled' | 'user_session_disabled'

export type AutoArchiveDecision =
  { allowed: true } | { allowed: false; reason: AutoArchiveBlockReason }

export interface AutoArchivePolicyInput {
  origin?: SessionSummary['origin'] | null
  parentId?: string | null
  startedBy?: string | null
  /** True when the target session (or any descendant archived with it) is open in any client view. */
  inView: boolean
  settings: AutoArchiveSettings
}

/**
 * Evaluates whether an automated/agent-initiated archive is permitted for a session.
 *
 * Guardrails:
 * 1. NEVER auto-archive a session currently open in view in any window or device.
 * 2. Respect `settings.finishedBotWork` for `bot_work` sessions.
 * 3. Respect `settings.finishedSessions` for top-level user sessions (`origin === 'user'` with no parent/starter).
 * 4. Parent-started non-`bot_work` child sessions remain manageable by their orchestrator while not in view.
 */
export function checkAutoArchivePolicy(input: AutoArchivePolicyInput): AutoArchiveDecision {
  if (input.inView) {
    return { allowed: false, reason: 'in_view' }
  }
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
    case 'in_view':
      return (
        `Cannot auto-archive "${sessionTitle}" because the user currently has it open in view. ` +
        'Leave it in the sidebar so the user can finish reading and archive it manually.'
      )
    case 'bot_work_disabled':
      return (
        `Cannot auto-archive Bot work session "${sessionTitle}" because auto-archiving finished ` +
        'Bot work sessions is turned off in Settings > Conversation. Leave it in the sidebar for the user to review and archive.'
      )
    case 'user_session_disabled':
      return (
        `Cannot auto-archive "${sessionTitle}" because auto-archiving finished sessions is turned off ` +
        'in Settings > Conversation. Leave it in the sidebar for the user to archive manually.'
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
  subagents?: readonly Pick<
    SessionSummary,
    'status' | 'archivedAt' | 'permissionCount' | 'stillRunning'
  >[]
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

function hasActiveSubtree(node: FinishedCandidateNode): boolean {
  if (isBusyOrWaitingSummary(node.summary)) return true
  if (
    node.subagents?.some(
      (sub) =>
        sub.archivedAt == null &&
        (sub.status === 'running' ||
          sub.status === 'starting' ||
          sub.status === 'awaiting_permission' ||
          (sub.permissionCount ?? 0) > 0 ||
          sub.stillRunning != null),
    )
  ) {
    return true
  }
  return node.children.some((child) => hasActiveSubtree(child))
}

export interface FinishedArchiveOptions {
  /** Returns true when a Bot work session still has an active linked BotRequest. */
  isActiveBotWork?: (sessionId: string) => boolean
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
    if (hasActiveSubtree(node)) continue
    ids.push(node.summary.id)
  }
  return ids
}
