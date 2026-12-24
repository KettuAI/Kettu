/** How a project or No project group orders its top-level sessions and tasks. */
export const SESSION_SORT_MODES = ['activity', 'created', 'name', 'custom'] as const
export type SessionSortMode = (typeof SESSION_SORT_MODES)[number]

/** How the sidebar's Pinned group orders its pinned sessions and tasks. */
export const PINNED_SESSION_SORT_MODES = ['pin', ...SESSION_SORT_MODES] as const
export type PinnedSessionSortMode = (typeof PINNED_SESSION_SORT_MODES)[number]

/** Where a pinned top-level session or task stays in the sidebar. */
export const SESSION_PIN_SCOPES = ['global', 'project', 'sidebar'] as const
export type SessionPinScope = (typeof SESSION_PIN_SCOPES)[number]

/**
 * Where a pinned project, No project group, or Bot stays in the sidebar:
 * - `'global'` (or omitted): on its own computer (legacy value, never rewritten).
 * - `'sidebar'`: globally in the top Pinned section across every computer.
 */
export const HOST_PIN_SCOPES = ['global', 'sidebar'] as const
export type HostPinScope = (typeof HOST_PIN_SCOPES)[number]

/** How the sidebar's Pinned section orders its pinned projects and No project groups. */
export const PINNED_PROJECT_SORT_MODES = ['custom', 'activity', 'name'] as const
export type PinnedProjectSortMode = (typeof PINNED_PROJECT_SORT_MODES)[number]

export function isSessionSortMode(value: unknown): value is SessionSortMode {
  return typeof value === 'string' && (SESSION_SORT_MODES as readonly string[]).includes(value)
}

export function isPinnedSessionSortMode(value: unknown): value is PinnedSessionSortMode {
  return (
    typeof value === 'string' && (PINNED_SESSION_SORT_MODES as readonly string[]).includes(value)
  )
}

export function isSessionPinScope(value: unknown): value is SessionPinScope {
  return value === 'global' || value === 'project' || value === 'sidebar'
}

export function isHostPinScope(value: unknown): value is HostPinScope {
  return value === 'global' || value === 'sidebar'
}

export function isPinnedProjectSortMode(value: unknown): value is PinnedProjectSortMode {
  return (
    typeof value === 'string' && (PINNED_PROJECT_SORT_MODES as readonly string[]).includes(value)
  )
}

/** Key representing the local host's No project group in `pinnedProjectOrder`. */
export const PINNED_NO_PROJECT_KEY = 'no-project'

/** Maximum number of row IDs kept in a single custom session order list. */
export const MAX_SESSION_ORDER = 5000

/** Maximum number of pinned folder keys kept in the custom pinned project order list. */
export const MAX_PINNED_PROJECT_ORDER = 500

/** Maximum number of pinned Bot or Bot group keys kept in the custom pinned Bot order list. */
export const MAX_PINNED_BOT_ORDER = 500
