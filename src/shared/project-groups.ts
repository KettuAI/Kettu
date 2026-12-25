// Sidebar project groups: optional single-level named containers scoped per host.
// Pure types, validation, partitioning, drag/drop planning, and collapsed status aggregation.

import { portErrorCode } from './port-rpc'

export const MAX_PROJECT_GROUPS = 100
export const MAX_PROJECT_GROUP_NAME = 100
export const MAX_PROJECT_GROUP_ID = 128

export interface ProjectGroup {
  id: string
  name: string
  /** Zero-based display order within its host; earlier groups appear first. */
  order: number
  /** When the user pinned this group globally into Pinned; omitted when unpinned. */
  pinnedAt?: number
}

export type ProjectGroupIndicatorKind =
  'waiting' | 'running' | 'starting' | 'background' | 'failed' | 'interrupted' | 'unread'

export interface ProjectGroupStatusCounts {
  waiting: number
  failed: number
  running: number
  background?: number
  interrupted: number
  starting: number
  unread: number
}

export interface ProjectGroupStatusSummary {
  /** Highest-priority status across all visible projects inside the collapsed group. */
  kind: ProjectGroupIndicatorKind
  /** Summed non-archived session and task counts across every project in the group. */
  counts: Required<ProjectGroupStatusCounts>
  /** True when at least one session or task inside the group is waiting for user approval. */
  hasWaiting: boolean
  /** True when at least one session or task inside the group is running, starting, or backgrounded. */
  hasRunning: boolean
}

const STATUS_PRIORITY: readonly ProjectGroupIndicatorKind[] = [
  'waiting',
  'running',
  'starting',
  'background',
  'failed',
  'interrupted',
  'unread',
]

export type ProjectGroupNameResult =
  { ok: true; name: string } | { ok: false; reason: 'empty' | 'too_long' | 'invalid' }

/** Trims and validates a user-entered project group name. */
export function validateProjectGroupName(raw: unknown): ProjectGroupNameResult {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid' }
  if (raw.includes('\0')) return { ok: false, reason: 'invalid' }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, reason: 'empty' }
  if (trimmed.length > MAX_PROJECT_GROUP_NAME) return { ok: false, reason: 'too_long' }
  return { ok: true, name: trimmed }
}

/** Validates a persisted or wire project group identifier. */
export function isValidProjectGroupId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PROJECT_GROUP_ID &&
    !value.includes('\0') &&
    !/\s/.test(value)
  )
}

/** Normalizes a group name for cross-device / case-insensitive matching. */
export function normalizeProjectGroupNameKey(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase()
}

/**
 * Leniently parses persisted `projectGroups` from `projects.json`: skips malformed entries,
 * deduplicates IDs, preserves relative order, caps at `MAX_PROJECT_GROUPS`, and re-indexes `order`.
 */
export function parseProjectGroups(raw: unknown): ProjectGroup[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const parsed: Array<{
    id: string
    name: string
    order: number
    index: number
    pinnedAt?: number
  }> = []
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as { id?: unknown; name?: unknown; order?: unknown; pinnedAt?: unknown }
    if (!isValidProjectGroupId(record.id) || seen.has(record.id)) continue
    const checkedName = validateProjectGroupName(record.name)
    if (!checkedName.ok) continue
    const order =
      typeof record.order === 'number' && Number.isSafeInteger(record.order) && record.order >= 0
        ? record.order
        : Number.MAX_SAFE_INTEGER
    const pinnedAt =
      typeof record.pinnedAt === 'number' &&
      Number.isFinite(record.pinnedAt) &&
      record.pinnedAt >= 0
        ? record.pinnedAt
        : undefined
    seen.add(record.id)
    parsed.push({
      id: record.id,
      name: checkedName.name,
      order,
      index,
      ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    })
    if (parsed.length >= MAX_PROJECT_GROUPS) break
  }
  parsed.sort((a, b) => a.order - b.order || a.index - b.index)
  return parsed.map((group, index) => ({
    id: group.id,
    name: group.name,
    order: index,
    ...(group.pinnedAt !== undefined ? { pinnedAt: group.pinnedAt } : {}),
  }))
}

/** Returns `raw` when it references an existing group ID in `validGroupIds`, otherwise undefined. */
export function sanitizeProjectGroupId(
  raw: unknown,
  validGroupIds: ReadonlySet<string>,
): string | undefined {
  if (!isValidProjectGroupId(raw)) return undefined
  return validGroupIds.has(raw) ? raw : undefined
}

/**
 * Stable key for storing a project group's collapsed state in `collapsedProjects`, scoped per host
 * so remote hosts with identical group IDs never collide and no filesystem path can take it.
 */
export function projectGroupCollapseKey(hostId: string | null, groupId: string): string {
  return hostId === null ? `project-group:${groupId}` : `project-group:${hostId}:${groupId}`
}

export type ProjectGroupEmptyHintKey =
  'projectGroup.emptyHint' | 'projectGroup.emptyHintNoDrag' | 'projectGroup.empty'

export interface ProjectGroupEmptyState {
  /** Value for `data-pg-empty-id`, omitted when project dragging is disabled or the host is away. */
  dropTargetId: string | undefined
  /** Value for `data-drop`, omitted when project dragging is disabled, away, or not targeted. */
  dropState: 'into' | undefined
  /** Sidebar locale key describing the empty project group state. */
  hintKey: ProjectGroupEmptyHintKey
}

/**
 * Resolves drop-target attributes and localized empty-state copy for an expanded project group
 * with no projects. Only exposes `data-pg-empty-id` / `data-drop` and the drag-and-drop prompt
 * when project dragging is enabled on an online host; otherwise omits drop attributes and points
 * users to non-drag actions (or a plain empty label while the host is away).
 */
export function resolveProjectGroupEmptyState(params: {
  groupId: string
  canDragProjects: boolean
  isDropInto: boolean
  away?: boolean
}): ProjectGroupEmptyState {
  if (params.away) {
    return {
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.empty',
    }
  }
  if (!params.canDragProjects) {
    return {
      dropTargetId: undefined,
      dropState: undefined,
      hintKey: 'projectGroup.emptyHintNoDrag',
    }
  }
  return {
    dropTargetId: params.groupId,
    dropState: params.isDropInto ? 'into' : undefined,
    hintKey: 'projectGroup.emptyHint',
  }
}

export interface ProjectGroupSectionData<T, G = ProjectGroup> {
  group: G
  projects: T[]
}

export interface PartitionedProjects<T, G = ProjectGroup> {
  grouped: ProjectGroupSectionData<T, G>[]
  ungrouped: T[]
}

/**
 * Partitions a host's ordered non-pinned projects into named groups (in group order) followed by
 * ungrouped projects. Projects whose `groupId` does not match any existing group fall back cleanly
 * to `ungrouped` so no project is ever hidden or lost.
 */
export function partitionProjectsByGroup<
  T extends { path: string; groupId?: string | null },
  G extends ProjectGroup = ProjectGroup,
>(projects: readonly T[], groups: readonly G[]): PartitionedProjects<T, G> {
  if (groups.length === 0) {
    return { grouped: [], ungrouped: [...projects] }
  }
  const orderedGroups = [...groups].sort((a, b) => a.order - b.order)
  const buckets = new Map<string, T[]>()
  for (const group of orderedGroups) buckets.set(group.id, [])
  const ungrouped: T[] = []
  for (const project of projects) {
    const bucket = project.groupId ? buckets.get(project.groupId) : undefined
    if (bucket) bucket.push(project)
    else ungrouped.push(project)
  }
  return {
    grouped: orderedGroups.map((group) => ({
      group,
      projects: buckets.get(group.id) ?? [],
    })),
    ungrouped,
  }
}

/**
 * Dissolves `groupId` without removing or modifying any project other than clearing `groupId`
 * on its members. Remaining groups are re-indexed `0..n-1`.
 */
export function dissolveProjectGroup<T extends { path: string; groupId?: string | null }>(
  groups: readonly ProjectGroup[],
  projects: readonly T[],
  groupId: string,
): { groups: ProjectGroup[]; projects: T[] } {
  const nextGroups = groups
    .filter((group) => group.id !== groupId)
    .sort((a, b) => a.order - b.order)
    .map((group, index) => ({ ...group, order: index }))
  const nextProjects = projects.map((project) => {
    if (project.groupId !== groupId) return project
    const copy = { ...project }
    delete copy.groupId
    return copy
  })
  return { groups: nextGroups, projects: nextProjects }
}

/**
 * Normalizes a requested group ID order against the existing groups on a host: keeps valid unique
 * IDs in the requested order, appends any omitted existing groups in their prior relative order,
 * and re-indexes `order` from `0`.
 */
export function normalizeReorderedGroups(
  groups: readonly ProjectGroup[],
  requestedIds: readonly string[],
): ProjectGroup[] {
  const byId = new Map(groups.map((group) => [group.id, group]))
  const ordered: ProjectGroup[] = []
  const seen = new Set<string>()
  for (const id of requestedIds) {
    if (seen.has(id)) continue
    const group = byId.get(id)
    if (!group) continue
    seen.add(id)
    ordered.push(group)
  }
  const remaining = [...groups]
    .filter((group) => !seen.has(group.id))
    .sort((a, b) => a.order - b.order)
  for (const group of remaining) ordered.push(group)
  return ordered.map((group, index) => ({ ...group, order: index }))
}

/**
 * Computes the next group ID list after dragging `draggedId` before or after `targetId`.
 * Returns `null` if the drop would leave the order unchanged or references an unknown ID.
 */
export function reorderProjectGroupIds(
  groupIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] | null {
  if (draggedId === targetId) return null
  const from = groupIds.indexOf(draggedId)
  const targetIndex = groupIds.indexOf(targetId)
  if (from < 0 || targetIndex < 0) return null
  const without = groupIds.filter((id) => id !== draggedId)
  const at = without.indexOf(targetId)
  if (at < 0) return null
  without.splice(position === 'before' ? at : at + 1, 0, draggedId)
  if (without.every((id, index) => id === groupIds[index])) return null
  return without
}

/**
 * Places `restoredId` back near its former neighbors from `previousOrder` (where it appeared as
 * `oldId`) without disturbing the current relative order of any other item in `currentIds`.
 */
export function restoreOrderByNeighbors(
  currentIds: readonly string[],
  restoredId: string,
  previousOrder: readonly string[],
  oldId: string,
): string[] {
  const others = currentIds.filter((id) => id !== restoredId)
  const oldIndex = previousOrder.indexOf(oldId)
  if (oldIndex < 0) return [...others, restoredId]

  for (let i = oldIndex - 1; i >= 0; i--) {
    const at = others.indexOf(previousOrder[i]!)
    if (at >= 0) {
      const next = [...others]
      next.splice(at + 1, 0, restoredId)
      return next
    }
  }
  for (let i = oldIndex + 1; i < previousOrder.length; i++) {
    const at = others.indexOf(previousOrder[i]!)
    if (at >= 0) {
      const next = [...others]
      next.splice(at, 0, restoredId)
      return next
    }
  }
  if (oldIndex === 0) return [restoredId, ...others]
  return [...others, restoredId]
}

export type ProjectDropTarget =
  | { kind: 'into-group'; groupId: string }
  | { kind: 'to-ungrouped' }
  | {
      kind: 'project-slot'
      targetPath: string
      targetGroupId: string | null
      position: 'before' | 'after'
    }

export interface ProjectDropPlan {
  /** Target project path to insert before, or `null` to place at the end of the target section. */
  before: string | null
  /** Target group ID, or `null` for top-level ungrouped. */
  groupId: string | null
}

/**
 * Resolves a project drag/drop gesture into an atomic `projects.move(path, before, groupId)` call,
 * returning `null` when the drop is invalid or would leave the project's group and visible position
 * completely unchanged.
 */
export function resolveProjectDropPlan(params: {
  projects: readonly { path: string; groupId?: string | null }[]
  groups: readonly ProjectGroup[]
  draggedPath: string
  target: ProjectDropTarget
}): ProjectDropPlan | null {
  const { projects, groups, draggedPath, target } = params
  const validGroupIds = new Set(groups.map((group) => group.id))
  const effectiveGroupOf = (project: { groupId?: string | null }): string | null =>
    project.groupId && validGroupIds.has(project.groupId) ? project.groupId : null

  const dragged = projects.find((project) => project.path === draggedPath)
  if (!dragged) return null
  const currentGroupId = effectiveGroupOf(dragged)

  if (target.kind === 'into-group') {
    if (!validGroupIds.has(target.groupId)) return null
    // Dropping a project onto the header of the group it already belongs to is a no-op so
    // accidental short drags never reorder it unexpectedly.
    if (currentGroupId === target.groupId) return null
    return { before: null, groupId: target.groupId }
  }

  if (target.kind === 'to-ungrouped') {
    if (currentGroupId === null) return null
    return { before: null, groupId: null }
  }

  // target.kind === 'project-slot'
  const targetGroupId =
    target.targetGroupId && validGroupIds.has(target.targetGroupId) ? target.targetGroupId : null
  if (target.targetPath === draggedPath) return null

  const sectionProjects = projects.filter((project) => effectiveGroupOf(project) === targetGroupId)
  const targetIndex = sectionProjects.findIndex((project) => project.path === target.targetPath)
  if (targetIndex < 0) return null

  // Compute the visible order within `targetGroupId` before and after the move to detect no-ops.
  const withoutDragged = sectionProjects.filter((project) => project.path !== draggedPath)
  const targetInWithout = withoutDragged.findIndex((project) => project.path === target.targetPath)
  if (targetInWithout < 0) return null
  const insertAt = target.position === 'before' ? targetInWithout : targetInWithout + 1

  if (currentGroupId === targetGroupId) {
    const nextSectionPaths = withoutDragged.map((project) => project.path)
    nextSectionPaths.splice(insertAt, 0, draggedPath)
    if (nextSectionPaths.every((path, index) => path === sectionProjects[index]?.path)) {
      return null
    }
  }

  const nextNeighbor = withoutDragged[insertAt]
  return {
    before: nextNeighbor ? nextNeighbor.path : null,
    groupId: targetGroupId,
  }
}

/**
 * Aggregates status counts across all visible projects inside a collapsed project group.
 * Returns `null` when no session or task inside the group is active or needs attention.
 */
export function aggregateProjectGroupStatus(
  entries: readonly (ProjectGroupStatusCounts | null | undefined)[],
): ProjectGroupStatusSummary | null {
  const counts: Required<ProjectGroupStatusCounts> = {
    waiting: 0,
    failed: 0,
    running: 0,
    background: 0,
    interrupted: 0,
    starting: 0,
    unread: 0,
  }
  for (const entry of entries) {
    if (!entry) continue
    counts.waiting += entry.waiting
    counts.failed += entry.failed
    counts.running += entry.running
    counts.background += entry.background ?? 0
    counts.interrupted += entry.interrupted
    counts.starting += entry.starting
    counts.unread += entry.unread
  }
  const kind = STATUS_PRIORITY.find((item) => counts[item] > 0)
  if (!kind) return null
  return {
    kind,
    counts,
    hasWaiting: counts.waiting > 0,
    hasRunning: counts.running > 0 || counts.starting > 0 || counts.background > 0,
  }
}

export interface CreateProjectGroupFlowOps {
  createGroup: (name: string) => Promise<ProjectGroup>
  renameGroup: (id: string, name: string) => Promise<ProjectGroup>
  deleteGroup: (id: string) => Promise<void>
  assignProject?: (groupId: string) => Promise<unknown>
  /** Returns false when the local cache already knows `id` no longer exists on the host. */
  groupExists?: (id: string) => boolean
  /** Returns false when another project already belongs to `id`, preventing unsafe rollback. */
  isGroupEmpty?: (id: string) => boolean
}

export interface CreateProjectGroupFlow {
  submit: (name: string) => Promise<ProjectGroup>
  cancel: () => Promise<void>
  pendingGroup: () => ProjectGroup | null
}

/**
 * Coordinates creating a project group and optionally assigning a project to it with rollback
 * and idempotent retry semantics:
 * - If project assignment fails, immediately attempts to delete the newly created empty group.
 * - If that rollback also fails (for example, the host disconnected between requests), keeps the
 *   pending group ID so retries reuse or rename it instead of creating duplicate groups.
 * - Cancelling the flow best-effort deletes any retained empty pending group.
 */
export function createProjectGroupFlow(ops: CreateProjectGroupFlowOps): CreateProjectGroupFlow {
  let pending: ProjectGroup | null = null
  let inFlight = false
  let cancelled = false

  const tryRollbackPending = async (): Promise<void> => {
    const target = pending
    if (!target) return
    if (ops.isGroupEmpty && !ops.isGroupEmpty(target.id)) {
      pending = null
      return
    }
    try {
      await ops.deleteGroup(target.id)
      if (pending?.id === target.id) pending = null
    } catch (rollbackErr) {
      if (portErrorCode(rollbackErr) === 'not_found' && pending?.id === target.id) {
        pending = null
      }
    }
  }

  const rollbackIfCancelled = async (): Promise<void> => {
    if (!cancelled) return
    await tryRollbackPending()
    pending = null
  }

  const submit = async (rawName: string): Promise<ProjectGroup> => {
    if (cancelled) throw new Error('Project group creation was cancelled')
    if (inFlight) throw new Error('Project group creation is already in progress')
    const name = rawName.trim() || rawName
    if (!ops.assignProject) {
      return await ops.createGroup(name)
    }

    inFlight = true
    try {
      if (pending && ops.groupExists && !ops.groupExists(pending.id)) {
        pending = null
      }

      let group: ProjectGroup
      let reusedUnverified = false

      if (pending) {
        if (pending.name !== name) {
          try {
            group = await ops.renameGroup(pending.id, name)
            pending = group
          } catch (renameErr) {
            if (portErrorCode(renameErr) === 'not_found') {
              pending = null
              if (cancelled) {
                throw new Error('Project group creation was cancelled', { cause: renameErr })
              }
              group = await ops.createGroup(name)
              pending = group
            } else {
              await rollbackIfCancelled()
              throw renameErr
            }
          }
        } else {
          group = pending
          reusedUnverified = true
        }
      } else {
        group = await ops.createGroup(name)
        pending = group
      }

      if (cancelled) {
        await rollbackIfCancelled()
        throw new Error('Project group creation was cancelled')
      }

      try {
        await ops.assignProject(group.id)
        pending = null
        return group
      } catch (moveErr) {
        // When reusing a pending group without renaming, `not_found` may mean the group was
        // deleted externally rather than the project missing. Probe with a no-op rename to tell
        // the two apart without creating a duplicate group when the group still exists.
        if (reusedUnverified && portErrorCode(moveErr) === 'not_found' && !cancelled) {
          let groupMissing = false
          try {
            await ops.renameGroup(group.id, name)
          } catch (probeErr) {
            if (portErrorCode(probeErr) === 'not_found') {
              groupMissing = true
            }
          }
          if (groupMissing) {
            pending = null
            if (cancelled) {
              throw new Error('Project group creation was cancelled', { cause: moveErr })
            }
            const recreated = await ops.createGroup(name)
            pending = recreated
            if (cancelled) {
              await rollbackIfCancelled()
              throw new Error('Project group creation was cancelled', { cause: moveErr })
            }
            try {
              await ops.assignProject(recreated.id)
              pending = null
              return recreated
            } catch (retryMoveErr) {
              await tryRollbackPending()
              if (cancelled) pending = null
              throw retryMoveErr
            }
          }
        }

        await tryRollbackPending()
        if (cancelled) pending = null
        throw moveErr
      }
    } finally {
      inFlight = false
    }
  }

  const cancel = async (): Promise<void> => {
    cancelled = true
    if (inFlight) return
    await tryRollbackPending()
    pending = null
  }

  return {
    submit,
    cancel,
    pendingGroup: () => (pending ? { ...pending } : null),
  }
}
