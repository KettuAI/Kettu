// Pure helpers for project-bound Routine rows in sidebar project folders:
// ownership filtering (excluding Bot-owned routines), name ordering, row end-slot signals,
// and click-target resolution across local and paired remote hosts.

import type { Project } from './agent-host'
import type { Routine, RoutineView } from './routines'
import { defaultHostOfPath } from './sidebar-reveal'

const EMPTY_ROUTINES: readonly never[] = []

const routineNameCollators = new Map<string, Intl.Collator>()

function routineNameCollatorFor(locale: string | undefined): Intl.Collator {
  const key = locale ?? ''
  let collator = routineNameCollators.get(key)
  if (!collator) {
    if (routineNameCollators.size > 32) routineNameCollators.clear()
    collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
    routineNameCollators.set(key, collator)
  }
  return collator
}

/** Whether a routine is owned by a Bot (and therefore stays under that Bot, not project folders). */
export function isBotOwnedRoutine(routine: Pick<Routine, 'botId'>): boolean {
  return typeof routine.botId === 'string' && routine.botId.trim().length > 0
}

/** The registered project a routine's `projectPath` directly targets, or null. */
export function findRoutineProject<TProject extends Pick<Project, 'path'>>(
  routine: Pick<Routine, 'projectPath'>,
  projects: readonly TProject[],
): TProject | null {
  return routine.projectPath === null
    ? null
    : (projects.find((project) => project.path === routine.projectPath) ?? null)
}

/**
 * Deterministic routine-name comparator matching the sidebar's locale-aware natural ordering,
 * with routine ID as the final tie-breaker.
 */
export function compareProjectRoutines(
  a: Pick<Routine, 'id' | 'name'>,
  b: Pick<Routine, 'id' | 'name'>,
  locale?: string,
): number {
  const nameA = a.name.trim() || a.id
  const nameB = b.name.trim() || b.id
  const cmp = routineNameCollatorFor(locale).compare(nameA, nameB)
  if (cmp !== 0) return cmp
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export interface ProjectRoutinesFilterOptions {
  /** Window host filter predicate (`shows(hostId)`). */
  showsHost?: (hostId: string | null) => boolean
  /** Resolves a routine's owning host (`null` for this computer). */
  hostOfRoutine?: (routineId: string) => string | null
  /** Resolves a project path's owning host (defaults to `defaultHostOfPath`). */
  hostOfPath?: (path: string) => string | null
  /** Explicit host override for the target project (defaults to `hostOfPath(project.path)`). */
  hostId?: string | null
  /** Locale for natural routine-name sorting. */
  locale?: string
}

/**
 * Selects standalone routines bound to `project` (where `findRoutineProject(r, allProjects)` equals
 * `project`) in routine-name order, excluding Bot-owned routines and honoring host visibility.
 */
export function selectProjectRoutines<
  TRoutine extends Pick<Routine, 'id' | 'name' | 'projectPath' | 'botId'>,
  TProject extends Pick<Project, 'path'>,
>(
  order: readonly string[],
  byId: Readonly<Record<string, TRoutine>>,
  project: TProject | null,
  allProjects: readonly TProject[],
  options: ProjectRoutinesFilterOptions = {},
): TRoutine[] {
  if (!project || order.length === 0) return EMPTY_ROUTINES as unknown as TRoutine[]
  const hostOfPath = options.hostOfPath ?? defaultHostOfPath
  const projectHost = options.hostId !== undefined ? options.hostId : hostOfPath(project.path)
  const matched: TRoutine[] = []
  for (const id of order) {
    const routine = byId[id]
    if (!routine) continue
    if (isBotOwnedRoutine(routine)) continue
    const routineHost = options.hostOfRoutine ? options.hostOfRoutine(id) : projectHost
    if (options.showsHost && !options.showsHost(routineHost)) continue
    if (options.hostOfRoutine && routineHost !== projectHost) continue
    if (findRoutineProject(routine, allProjects)?.path !== project.path) continue
    matched.push(routine)
  }
  if (matched.length === 0) return EMPTY_ROUTINES as unknown as TRoutine[]
  if (matched.length > 1) {
    matched.sort((a, b) => compareProjectRoutines(a, b, options.locale))
  }
  return matched
}

/**
 * Selects all standalone routines belonging to any project in `projects`, respecting Bot exclusion
 * and host boundaries (used for folded host and collapsed project-group status aggregation).
 */
export function selectProjectsRoutines<
  TRoutine extends Pick<Routine, 'id' | 'name' | 'projectPath' | 'botId'>,
  TProject extends Pick<Project, 'path'>,
>(
  order: readonly string[],
  byId: Readonly<Record<string, TRoutine>>,
  projects: readonly TProject[],
  allProjects: readonly TProject[],
  options: Omit<ProjectRoutinesFilterOptions, 'hostId' | 'locale'> = {},
): TRoutine[] {
  if (projects.length === 0 || order.length === 0) return EMPTY_ROUTINES as unknown as TRoutine[]
  const hostOfPath = options.hostOfPath ?? defaultHostOfPath
  const targetPaths = new Map<string, string | null>()
  for (const project of projects) {
    targetPaths.set(project.path, hostOfPath(project.path))
  }
  const matched: TRoutine[] = []
  for (const id of order) {
    const routine = byId[id]
    if (!routine) continue
    if (isBotOwnedRoutine(routine)) continue
    const owner = findRoutineProject(routine, allProjects)
    if (!owner || !targetPaths.has(owner.path)) continue
    const expectedHost = targetPaths.get(owner.path) ?? null
    const routineHost = options.hostOfRoutine ? options.hostOfRoutine(id) : expectedHost
    if (options.showsHost && !options.showsHost(routineHost)) continue
    if (options.hostOfRoutine && routineHost !== expectedHost) continue
    matched.push(routine)
  }
  if (matched.length === 0) return EMPTY_ROUTINES as unknown as TRoutine[]
  return matched
}

/** Folded Activity-panel header signals aggregated from project-bound routines. */
export interface FoldedProjectRoutineSignals {
  hasWaiting: boolean
  hasRunning: boolean
}

/** Which active projects are included when aggregating folded header routine signals. */
export type FoldedProjectPinScope = 'all' | 'unpinned' | 'pinned'

/**
 * Aggregates waiting and running signals across standalone project routines:
 * - `waiting` -> `hasWaiting`
 * - `running` / `starting` -> `hasRunning`
 * - `queued`, unseen ended/failed, and idle -> neither
 */
export function collectProjectRoutinesFoldedSignals(
  routines: readonly Pick<RoutineView, 'activeRun'>[],
): FoldedProjectRoutineSignals {
  let hasWaiting = false
  let hasRunning = false
  for (const routine of routines) {
    const status = routine.activeRun?.status
    if (status === 'waiting') hasWaiting = true
    else if (status === 'running' || status === 'starting') hasRunning = true
    if (hasWaiting && hasRunning) break
  }
  return { hasWaiting, hasRunning }
}

export interface ScopedProjectRoutineSignalsInput<
  TRoutine extends Pick<RoutineView, 'id' | 'name' | 'projectPath' | 'botId' | 'activeRun'>,
  TProject extends Pick<Project, 'path' | 'pinnedAt' | 'archivedAt'>,
> {
  order: readonly string[]
  byId: Readonly<Record<string, TRoutine>>
  projects: readonly TProject[]
  /** Full project list (including archived projects) for resolving `findRoutineProject`. Defaults to `projects`. */
  allProjects?: readonly TProject[]
  /** Shown host IDs (`null` for this computer). */
  hosts: readonly (string | null)[]
  /** Remote host IDs currently unreachable/away, whose cached routine runs are suppressed. */
  away?: readonly string[]
  /**
   * Pin filter for active projects in scope:
   * - `'all'`: pinned and unpinned active projects (folded Projects with per-host pins)
   * - `'unpinned'`: only unpinned active projects (folded Projects with top-level Pinned)
   * - `'pinned'`: only pinned active projects (folded top-level Pinned view)
   */
  pinScope: FoldedProjectPinScope
  /** Resolves a routine's owning host (`null` for this computer). */
  hostOfRoutine?: (routineId: string) => string | null
  /** Resolves a project path's owning host (defaults to `defaultHostOfPath`). */
  hostOfPath?: (path: string) => string | null
}

/**
 * Aggregates folded header waiting/running signals across standalone project-bound routines in the
 * given host, away, and pin scope. Uses the same ownership rules as sidebar project routine rows:
 * excludes archived projects, away/excluded hosts, Bot-owned routines, and scratch routines.
 */
export function collectScopedProjectRoutineSignals<
  TRoutine extends Pick<RoutineView, 'id' | 'name' | 'projectPath' | 'botId' | 'activeRun'>,
  TProject extends Pick<Project, 'path' | 'pinnedAt' | 'archivedAt'>,
>(input: ScopedProjectRoutineSignalsInput<TRoutine, TProject>): FoldedProjectRoutineSignals {
  if (input.order.length === 0 || input.projects.length === 0 || input.hosts.length === 0) {
    return { hasWaiting: false, hasRunning: false }
  }
  const hostOfPath = input.hostOfPath ?? defaultHostOfPath
  const hostSet = new Set<string | null>(input.hosts)
  const awaySet = input.away && input.away.length > 0 ? new Set<string>(input.away) : null
  const isHostOnline = (hostId: string | null): boolean =>
    hostSet.has(hostId) && !(hostId !== null && awaySet?.has(hostId))

  const scopedProjects: TProject[] = []
  for (const project of input.projects) {
    if (project.archivedAt != null) continue
    if (input.pinScope === 'unpinned' && project.pinnedAt != null) continue
    if (input.pinScope === 'pinned' && project.pinnedAt == null) continue
    if (!isHostOnline(hostOfPath(project.path))) continue
    scopedProjects.push(project)
  }
  if (scopedProjects.length === 0) return { hasWaiting: false, hasRunning: false }

  const routines = selectProjectsRoutines(
    input.order,
    input.byId,
    scopedProjects,
    input.allProjects ?? input.projects,
    {
      showsHost: isHostOnline,
      ...(input.hostOfRoutine ? { hostOfRoutine: input.hostOfRoutine } : {}),
      hostOfPath,
    },
  )
  return collectProjectRoutinesFoldedSignals(routines)
}

/** Trailing status signal rendered in a sidebar project-routine row's end slot. */
export type ProjectRoutineEndSignal =
  { kind: 'waiting'; count: number } | { kind: 'running'; count: number } | { kind: 'failed' }

/**
 * Resolves the end-slot status signal for a single project routine row:
 * - waiting for approval -> orange count pill (`waiting`)
 * - starting / running -> `SidebarRunningPill` (`running`)
 * - unseen failure -> `Alert02Icon` (`failed`)
 * - otherwise null (suppressed while its remote host is offline/away)
 */
export function resolveProjectRoutineEndSignal(
  routine: Pick<RoutineView, 'activeRun' | 'unseen'>,
  options?: { away?: boolean },
): ProjectRoutineEndSignal | null {
  if (options?.away) return null
  const status = routine.activeRun?.status
  if (status === 'waiting') return { kind: 'waiting', count: 1 }
  if (status === 'starting' || status === 'running') return { kind: 'running', count: 1 }
  if (routine.unseen.failed > 0) return { kind: 'failed' }
  return null
}

/** Navigation destination when clicking a project routine row in the sidebar. */
export type ProjectRoutineClickTarget =
  | { kind: 'active-run'; routineId: string; runId: string; sessionId: string }
  | { kind: 'last-run'; routineId: string; runId: string; sessionId: string }
  | { kind: 'routine-page'; routineId: string }

/**
 * Resolves what clicking a project routine row opens:
 * 1. `activeRun`'s session when present (and reachable or locally cached while offline),
 * 2. else `lastRun`'s session when present (and reachable or locally cached while offline),
 * 3. else the routine's own detail page.
 */
export function resolveProjectRoutineClickTarget(
  routine: Pick<RoutineView, 'id' | 'activeRun' | 'lastRun'>,
  options?: { away?: boolean; hasSession?: (sessionId: string) => boolean },
): ProjectRoutineClickTarget {
  const away = options?.away === true
  const canOpenSession = (sessionId: string): boolean =>
    !away || (options?.hasSession ? options.hasSession(sessionId) : false)

  if (routine.activeRun?.sessionId && canOpenSession(routine.activeRun.sessionId)) {
    return {
      kind: 'active-run',
      routineId: routine.id,
      runId: routine.activeRun.id,
      sessionId: routine.activeRun.sessionId,
    }
  }
  if (routine.lastRun?.sessionId && canOpenSession(routine.lastRun.sessionId)) {
    return {
      kind: 'last-run',
      routineId: routine.id,
      runId: routine.lastRun.id,
      sessionId: routine.lastRun.sessionId,
    }
  }
  return { kind: 'routine-page', routineId: routine.id }
}
