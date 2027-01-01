// Which sessions can move to another project: the rules the host enforces and the sidebar shows
// before asking, so a refused move is greyed out with its reason instead of failing on drop.

import type { SessionSummary } from './agent-host'
import { sessionBackgroundWorkState } from './agent-host'

/** Why a session cannot move to another project now; each has a line in `sidebar:move.blocked`. */
export type SessionMoveBlock =
  /** Subagents, routines, workflow steps and Bot sessions belong where they were started. */
  | 'notUser'
  /** A sub-session works in its parent's project. */
  | 'subSession'
  /** It has sub-sessions, which work in its project. */
  | 'hasSubSessions'
  | 'sideChat'
  | 'archived'
  /** A new session not yet started: its project is picked where it is written. */
  | 'prepared'
  /** It works in a worktree of its project's repository. */
  | 'worktree'
  /** A turn, a permission request, a start, background work or a scheduled job is under way. */
  | 'busy'

export type SessionMoveFacts = Pick<
  SessionSummary,
  | 'origin'
  | 'parentId'
  | 'side'
  | 'archivedAt'
  | 'prepared'
  | 'worktree'
  | 'agentWorktree'
  | 'botMoved'
  | 'status'
  | 'phase'
  | 'stillRunning'
>

/** The statuses a session moves in: idle between turns, loaded or not. */
export function isMovableStatus(status: SessionSummary['status']): boolean {
  return status === 'ready' || status === 'closed'
}

/**
 * Why `summary` cannot move to another project, or null when it can. `hasSubSessions`: whether any
 * session names it as its parent, which only the caller's list knows.
 */
export function sessionMoveBlock(
  summary: SessionMoveFacts,
  hasSubSessions: boolean,
): SessionMoveBlock | null {
  if (summary.origin !== 'user' || summary.botMoved) return 'notUser'
  if (summary.side) return 'sideChat'
  if (summary.parentId !== null) return 'subSession'
  if (summary.prepared) return 'prepared'
  if (summary.archivedAt !== null) return 'archived'
  if (summary.worktree || summary.agentWorktree) return 'worktree'
  if (hasSubSessions) return 'hasSubSessions'
  if (!isMovableStatus(summary.status) || sessionBackgroundWorkState(summary) !== 'none') {
    return 'busy'
  }
  return null
}
