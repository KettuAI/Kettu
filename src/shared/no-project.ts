import type { PinnedSessionSortMode, SessionSortMode } from './agent-host'
import type { ProjectFolderMove } from './project-move'

/** The sidebar's No project group, which holds the sessions started without a project. */
export interface NoProject {
  pinnedAt: number | null
  /** Most recent scratch conversation activity timestamp (ms), including archived sessions. */
  lastActivityAt?: number
  /** How the No project group's sessions are ordered; absent on older hosts. */
  sessionSort?: SessionSortMode
  /** Ordered row IDs kept for the No project group's `custom` sort. */
  sessionOrder?: string[]
  /** How the Pinned group's sessions and tasks are ordered; absent on older hosts. */
  pinnedSessionSort?: PinnedSessionSortMode
  /** Ordered row IDs kept for the Pinned group's `custom` sort. */
  pinnedSessionOrder?: string[]
  /**
   * Ordered pinned folder keys (project paths or No project keys) once the user reorders the
   * Pinned group; null until reordered, absent on older hosts that cannot reorder pinned projects.
   */
  pinnedProjectOrder?: string[] | null
  /**
   * Every change of a project's folder made on this host, oldest first, for what a client keeps by
   * the old one; absent when there was none and on older hosts.
   */
  folderMoves?: ProjectFolderMove[]
}
