import type { PinnedProjectSortMode, PinnedSessionSortMode, SessionSortMode } from './agent-host'
import type { ProjectFolderMove } from './project-move'

/** The sidebar's No project group, which holds the sessions started without a project. */
export interface NoProject {
  pinnedAt: number | null
  /** `'sidebar'` when pinned globally in Pinned; absent when unpinned or pinned on its computer. */
  pinScope?: 'sidebar'
  /** Present when this host supports sidebar-wide pins (`'sidebar'`), Bot pins, and group pins. */
  sidebarPins?: true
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
  /** How the Pinned section sorts its pinned projects; absent on older hosts. */
  pinnedProjectSort?: PinnedProjectSortMode
  /**
   * Ordered pinned folder keys (project paths, project group keys, or No project keys) once the
   * user reorders pinned projects; null until reordered, absent on older hosts.
   */
  pinnedProjectOrder?: string[] | null
  /** Ordered pinned Bot and Bot group keys once the user reorders pinned Bots; absent until set. */
  pinnedBotOrder?: string[]
  /**
   * Every change of a project's folder made on this host, oldest first, for what a client keeps by
   * the old one; absent when there was none and on older hosts.
   */
  folderMoves?: ProjectFolderMove[]
}
