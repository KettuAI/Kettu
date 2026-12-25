import type {
  HostPinScope,
  PinnedSessionSortMode,
  SessionPinScope,
  SessionSummary,
} from './agent-host'
import type { NoProject } from './no-project'
import { hostOfSessionKey, rawSessionId } from './session-keys'

export type PinnableSession = Pick<SessionSummary, 'pinnedAt' | 'pinScope'> & {
  scratch?: boolean
}

export type ProjectPinnableSession = Pick<SessionSummary, 'parentId' | 'origin' | 'scratch'>

/**
 * Whether a top-level session may be pinned at the top of its project (or No project when
 * `allowScratch` is true on hosts that support `sidebarPins`).
 */
export function supportsProjectPin(
  summary: ProjectPinnableSession,
  options?: { allowScratch?: boolean },
): boolean {
  return (
    summary.parentId === null &&
    summary.origin === 'user' &&
    (options?.allowScratch === true || !summary.scratch)
  )
}

/** Whether a host advertises full sidebar-wide pin support (`NoProject.sidebarPins === true`). */
export function hostSupportsSidebarPins(noProject: NoProject | undefined | null): boolean {
  return noProject?.sidebarPins === true
}

/**
 * Effective pin scope of a session or task:
 * - `null` when unpinned
 * - `'project'` when pinned with `pinScope === 'project'` (top of its project or No project)
 * - `'sidebar'` when pinned with `pinScope === 'sidebar'` (globally in top Pinned)
 * - `'global'` when pinned with `pinScope === 'global'`, absent (legacy data), or an unknown value
 */
export function sessionPinScope(summary: PinnableSession): SessionPinScope | null {
  if (summary.pinnedAt == null) return null
  if (summary.pinScope === 'project') return 'project'
  if (summary.pinScope === 'sidebar') return 'sidebar'
  return 'global'
}

/** The place a host stores for a session's pin: only the user's own sessions pin in a project. */
export function allowedPinScope(
  scope: SessionPinScope | undefined,
  origin: SessionSummary['origin'],
): SessionPinScope {
  if (scope === 'sidebar') return 'sidebar'
  return scope === 'project' && origin === 'user' ? 'project' : 'global'
}

/** Effective pin scope of a project, No project group, or Bot: `'sidebar'`, `'global'`, or `null`. */
export function hostPinScope(item: {
  pinnedAt?: number | null
  pinScope?: unknown
}): HostPinScope | null {
  if (item.pinnedAt == null) return null
  return item.pinScope === 'sidebar' ? 'sidebar' : 'global'
}

/** Whether a session or task is pinned outside its project (either on its computer or globally). */
export function isGloballyPinned(summary: PinnableSession): boolean {
  const scope = sessionPinScope(summary)
  return scope === 'global' || scope === 'sidebar'
}

/** Whether a session or task is pinned globally into the top cross-computer Pinned section. */
export function isSidebarPinned(summary: PinnableSession): boolean {
  return sessionPinScope(summary) === 'sidebar'
}

/** Whether a session or task is pinned on its own computer (legacy `'global'` / omitted scope). */
export function isHostPinned(summary: PinnableSession): boolean {
  return sessionPinScope(summary) === 'global'
}

export function isProjectPinned(summary: PinnableSession): boolean {
  return sessionPinScope(summary) === 'project'
}

/** Minimal sortable row descriptor shared across sidebar groups. */
export interface SortableSidebarRow {
  id: string
  projectPinned: boolean
  /** True when pinned globally (`pinScope === 'sidebar'`); orders before on-computer pins. */
  sidebarPinned?: boolean
  pinnedAt: number
  updatedAt: number
  createdAt: number
  title: string
}

/**
 * When a session or anything under it was last active, at any depth: the newest `updatedAt` of the
 * session, its sub-sessions and its sub-agents. An archived one is left out with all under it. The
 * function returned walks each session once, however many it is asked for, and ends on a cycle.
 */
export function latestActivityOf<
  T extends { id: string; updatedAt: number; archivedAt?: number | null },
>(childrenOf: (id: string) => readonly T[] | undefined): (session: T) => number {
  const known = new Map<string, number>()
  const latest = (session: T): number => {
    const seen = known.get(session.id)
    if (seen !== undefined) return seen
    let at = session.updatedAt
    known.set(session.id, at)
    for (const child of childrenOf(session.id) ?? []) {
      if (!child.archivedAt) at = Math.max(at, latest(child))
    }
    known.set(session.id, at)
    return at
  }
  return latest
}

const nameCollators = new Map<string, Intl.Collator>()

function nameCollatorFor(locale: string | undefined): Intl.Collator {
  const key = locale ?? ''
  let collator = nameCollators.get(key)
  if (!collator) {
    if (nameCollators.size > 32) nameCollators.clear()
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
    nameCollators.set(key, collator)
  }
  return collator
}

/**
 * Comparator for sidebar group rows under a chosen sort mode.
 *
 * Project-pinned rows always stay above non-project-pinned rows regardless of sort mode:
 * - In `custom` mode, project-pinned rows honor `customOrder` among themselves (newly project-pinned
 *   unlisted rows append after ordered pinned rows in pin order), while unpinned rows keep their
 *   own `customOrder` (newly created unlisted rows appear at the top of the unpinned section).
 * - In non-custom modes (`activity`, `created`, `name`), project-pinned rows stay stably ordered by
 *   `pinnedAt` ascending (earliest pin first) so active messages never reshuffle them.
 */
export function compareSortableSidebarRows(
  mode: PinnedSessionSortMode,
  customOrder?: readonly string[],
  unlistedPlacement: 'top' | 'bottom' = 'top',
  locale?: string,
): (a: SortableSidebarRow, b: SortableSidebarRow) => number {
  const byIdTie = (a: SortableSidebarRow, b: SortableSidebarRow) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  const byPinOrder = (a: SortableSidebarRow, b: SortableSidebarRow) => {
    const tierA = a.sidebarPinned ? 0 : 1
    const tierB = b.sidebarPinned ? 0 : 1
    if (tierA !== tierB) return tierA - tierB
    return a.pinnedAt - b.pinnedAt || byIdTie(a, b)
  }

  let rank: Map<string, number> | null = null
  if (mode === 'custom' && customOrder && customOrder.length > 0) {
    rank = new Map<string, number>()
    for (let i = 0; i < customOrder.length; i++) {
      const id = customOrder[i]
      if (id !== undefined && !rank.has(id)) rank.set(id, i)
    }
  }
  const rankOf = (id: string): number | undefined => {
    if (!rank) return undefined
    const exact = rank.get(id)
    if (exact !== undefined) return exact
    if (hostOfSessionKey(id) !== null) return rank.get(rawSessionId(id))
    return undefined
  }
  const collator = mode === 'name' ? nameCollatorFor(locale) : null

  return (a, b) => {
    if (a.projectPinned !== b.projectPinned) return a.projectPinned ? -1 : 1
    if (a.projectPinned && b.projectPinned) {
      if (mode === 'custom' && rank) {
        const ra = rankOf(a.id)
        const rb = rankOf(b.id)
        if (ra !== undefined && rb !== undefined) return ra - rb
        if (ra !== undefined) return -1
        if (rb !== undefined) return 1
      }
      return byPinOrder(a, b)
    }
    if (mode === 'pin') return byPinOrder(a, b)
    if (mode === 'created') {
      return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || byIdTie(a, b)
    }
    if (mode === 'name') {
      return collator!.compare(a.title, b.title) || b.updatedAt - a.updatedAt || byIdTie(a, b)
    }
    if (mode === 'custom') {
      if (rank) {
        const ra = rankOf(a.id)
        const rb = rankOf(b.id)
        if (ra !== undefined && rb !== undefined) return ra - rb
        if (ra !== undefined) return unlistedPlacement === 'top' ? 1 : -1
        if (rb !== undefined) return unlistedPlacement === 'top' ? -1 : 1
      }
      if (unlistedPlacement === 'bottom') return byPinOrder(a, b)
      return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || byIdTie(a, b)
    }
    return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || byIdTie(a, b)
  }
}

/**
 * Reorders `movedId` before or after `targetId` within `rows`, disallowing moves across the
 * project-pinned / unpinned boundary so drag-and-drop never triggers a no-op switch to Custom sort.
 */
export function reorderSectionRowIds(
  rows: readonly { id: string; projectPinned: boolean }[],
  movedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] | null {
  if (movedId === targetId) return null
  const moved = rows.find((row) => row.id === movedId)
  const target = rows.find((row) => row.id === targetId)
  if (!moved || !target || moved.projectPinned !== target.projectPinned) return null
  const currentIds = rows.map((row) => row.id)
  const next = currentIds.filter((id) => id !== movedId)
  const targetAt = next.indexOf(targetId)
  if (targetAt < 0) return null
  const insertAt = position === 'after' ? targetAt + 1 : targetAt
  next.splice(insertAt, 0, movedId)
  if (next.length === currentIds.length && next.every((id, i) => id === currentIds[i])) return null
  return next
}

/**
 * Merges a subset reorder (`reordered`) into the shared global pinned session order, keeping every
 * item outside `reordered` at its existing slot and updating `reordered` in place within the slots
 * those items already occupied.
 *
 * In `custom` sort mode, `customOrder` anchors the base order (preserving pins on currently hidden
 * or disconnected hosts) with any newly pinned items from `globalOrder` appended. When switching
 * into `custom` sort from another mode, `globalOrder` seeds the base order so other hosts' pins
 * keep their displayed positions instead of being dropped or reshuffled by a stale custom order.
 */
export function mergePinnedSessionOrder(params: {
  sortMode: PinnedSessionSortMode
  customOrder?: readonly string[] | null
  globalOrder: readonly string[]
  reordered: readonly string[]
}): string[] {
  const uniqueReordered: string[] = []
  const own = new Set<string>()
  for (const id of params.reordered) {
    if (!own.has(id)) {
      own.add(id)
      uniqueReordered.push(id)
    }
  }

  const baseOrder: string[] = []
  const seen = new Set<string>()
  const append = (list: readonly string[] | null | undefined) => {
    if (!list) return
    for (const id of list) {
      if (!seen.has(id)) {
        seen.add(id)
        baseOrder.push(id)
      }
    }
  }
  if (params.sortMode === 'custom') {
    append(params.customOrder)
    append(params.globalOrder)
  } else {
    append(params.globalOrder)
    append(params.customOrder)
  }
  append(uniqueReordered)

  let cursor = 0
  return baseOrder.map((id) => (own.has(id) ? uniqueReordered[cursor++]! : id))
}

/**
 * Computes the next persisted `pinnedProjectOrder` after moving the visible pinned folder at
 * `from` to `to`, keeping other hosts' pins and hidden entries (such as offline hosts or an empty
 * pinned No project group) in their existing global slots while updating only the visible subset
 * in place.
 *
 * When no custom order exists yet, `globalOrder` seeds the base order across every host in its
 * current displayed order so a per-host reorder never pushes other hosts' pins to the end.
 */
export function reorderPinnedProjectOrder(
  currentOrder: readonly string[] | null | undefined,
  visibleKeys: readonly string[],
  from: number,
  to: number,
  globalOrder?: readonly string[],
): string[] | null {
  if (from === to || from < 0 || to < 0 || from >= visibleKeys.length || to >= visibleKeys.length) {
    return null
  }
  const nextVisible = [...visibleKeys]
  const [moved] = nextVisible.splice(from, 1)
  if (!moved) return null
  nextVisible.splice(to, 0, moved)

  const uniqueReordered: string[] = []
  const own = new Set<string>()
  for (const key of nextVisible) {
    if (!own.has(key)) {
      own.add(key)
      uniqueReordered.push(key)
    }
  }

  const baseOrder: string[] = []
  const seen = new Set<string>()
  const append = (list: readonly string[] | null | undefined) => {
    if (!list) return
    for (const key of list) {
      if (!seen.has(key)) {
        seen.add(key)
        baseOrder.push(key)
      }
    }
  }
  append(currentOrder)
  append(globalOrder)
  append(uniqueReordered)

  let cursor = 0
  return baseOrder.map((key) => (own.has(key) ? uniqueReordered[cursor++]! : key))
}
