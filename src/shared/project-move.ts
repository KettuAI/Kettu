// A project whose folder is chosen again: what the host answers before the change and while it
// waits for work to end.

/** The first version whose hosts can change a project's folder. */
export const PROJECT_FOLDER_CHANGE_SINCE = '0.1.98'

/**
 * Why a folder cannot take a project's place. `project` and `extra` name the project that already
 * has it, as its folder or as one of its extra folders; `inside` and `contains` say how it lies to
 * the old folder.
 */
export type ProjectMoveRefusal =
  | { reason: 'missing' | 'same' | 'inside' | 'contains' | 'restricted' }
  | { reason: 'project' | 'extra'; name: string }
  | { reason: 'space'; missing: number } // in bytes

/** What follows the project to its new folder. */
export interface ProjectMoveCounts {
  /** All of its sessions, archived ones and sub-sessions among them. */
  sessions: number
  archivedSessions: number
  routines: number
  bots: number
  scripts: number
  memories: number
  artifacts: number
  tasks: number
  autofix: number
  /** Other projects whose folders are inside the old one. */
  projectsInside: number
  /** The worktrees of its sessions, whose link to the repository git keeps by path. */
  worktrees: { sessionId: string; path: string }[]
  /** The agents of its sessions, by id from the files and by name once the host answers. */
  agents: string[]
  /** Those among them not known to go on with their own history from another folder. */
  agentsUnsure: string[]
}

/**
 * The harnesses that find a conversation by its id rather than by the folder it began in, so their
 * sessions go on as they were. Another agent is asked to as well, and where it refuses the session
 * goes on in a new conversation that is given the saved one.
 */
export const RESUMES_FROM_ANY_FOLDER: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'opencode',
])

/** What the host answers about a folder before the user confirms it. */
export interface ProjectFolderCheck {
  /** The folder's real path, which the project gets. */
  to: string
  refusal: ProjectMoveRefusal | null
  /** Null when the folder is refused. */
  counts: ProjectMoveCounts | null
}

/**
 * What the host answers about a folder before it is opened as a project. `lost` is the project that
 * has it as an extra folder and whose own folder is gone: the user chooses between pointing that
 * project at the folder and opening the folder as a project of its own.
 */
export interface ProjectOpenCheck {
  lost: {
    path: string
    name: string
    archived: boolean
    /** Other projects that have the folder and lost their own; it leaves their lists as well. */
    others: string[]
    check: ProjectFolderCheck
  } | null
}

/** Work that must end first. A `terminal` is a command in a terminal, such as a project script. */
export interface ProjectMoveWait {
  kind: 'session' | 'routine' | 'task' | 'terminal'
  id: string
  title: string
}

export interface ProjectFolderChangeResult {
  id: string
  path: string
  to: string
  ok: boolean
  /** Why everything was put back; set when it failed. */
  error?: string
}

/** A change under way on a host, and how its last one ended. */
export interface ProjectFolderChange {
  current: {
    id: string
    path: string
    to: string
    /** `moving` from the moment the host stops for it, which cannot be cancelled. */
    phase: 'waiting' | 'moving'
    waitingFor: ProjectMoveWait[]
  } | null
  last: ProjectFolderChangeResult | null
}

/** One change of a project's folder, with both folders as they were when it was made. */
export interface ProjectFolderMove {
  id: string
  from: string
  to: string
  at: number
}

/** Whether a message's or a file's value is a list of moves. */
export function isProjectMoves(value: unknown): value is ProjectFolderMove[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (typeof item !== 'object' || item === null) return false
      const { id, from, to, at } = item as Record<string, unknown>
      return (
        typeof id === 'string' &&
        typeof from === 'string' &&
        typeof to === 'string' &&
        typeof at === 'number'
      )
    })
  )
}

/**
 * The moves a store has not made yet, in their order. Each is made once: made again later, it
 * would take what a project stored that got the old folder since.
 */
export function newMoves<Move extends { id: string }>(
  moves: readonly Move[],
  made: readonly string[],
): Move[] {
  const known = new Set(made)
  return moves.filter(({ id }) => !known.has(id))
}
