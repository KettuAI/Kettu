import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  showsFailure,
  type SessionSummary,
} from './agent-host'
import { userWaitingCount } from './session-groups'

export type FamilyMemberStatus =
  'waiting' | 'error' | 'auth' | 'running' | 'background' | 'starting' | 'unread' | 'idle'

export interface SessionFamilyMemberLike {
  summary: SessionSummary
  depth: number
  isRoot: boolean
  isCurrent: boolean
  isDirectParent: boolean
  status: FamilyMemberStatus
}

/** Number of finished children revealed initially when the folded section expands. */
export const FINISHED_PAGE_SIZE = 10

/** Minimum number of finished children required to show the inline title filter input. */
export const FINISHED_FILTER_THRESHOLD = 8

/**
 * Whether the member itself waits for the user. A Bot answers for its work sessions' tools, and a
 * folder question below belongs to the member that holds its card.
 */
function waitsForUser(summary: Parameters<typeof familyMemberStatus>[0]): boolean {
  const { origin = 'user', permissionCount, directPermissionCount, folderAsk } = summary
  if (userWaitingCount({ origin, permissionCount, directPermissionCount }) > 0) return true
  if (origin !== 'bot_work' && summary.status === 'awaiting_permission') return true
  if (summary.attention !== 'permission') return false
  return folderAsk === undefined ? origin !== 'bot_work' : folderAsk === 'here'
}

/** Derives a member's live status in the same priority order as the sidebar status indicator. */
export function familyMemberStatus(
  summary: Pick<
    SessionSummary,
    'status' | 'attention' | 'permissionCount' | 'phase' | 'stillRunning'
  > &
    Partial<
      Pick<SessionSummary, 'origin' | 'manualUnread' | 'directPermissionCount' | 'folderAsk'>
    >,
  isCurrent: boolean,
): FamilyMemberStatus {
  if (waitsForUser(summary)) return 'waiting'
  if (showsFailure(summary)) return 'error'
  if (summary.status === 'auth_required') return 'auth'
  // What a Bot has to answer is still going on.
  if (isActivelyRunning(summary) || summary.permissionCount > 0) return 'running'
  if (hasActiveBackgroundWork(summary)) return 'background'
  if (summary.status === 'starting') return 'starting'
  // The one in view counts as read, unless the user marked it unread themselves.
  const unread = summary.attention === 'unread' && (!isCurrent || summary.manualUnread === true)
  if (unread && summary.origin !== 'subagent') return 'unread'
  return 'idle'
}

/** Whether a family member status represents live/active work kept in the primary list. */
export function isActiveFamilyMemberStatus(status: FamilyMemberStatus): boolean {
  return (
    status === 'running' || status === 'waiting' || status === 'starting' || status === 'background'
  )
}

/** Whether a non-root member is finished/inactive (eligible for folding unless kept in primary). */
export function isFinishedFamilyMember(
  member: Pick<SessionFamilyMemberLike, 'isRoot' | 'status'>,
): boolean {
  return !member.isRoot && !isActiveFamilyMemberStatus(member.status)
}

/** Whether a member is a completed, idle sub-agent. */
export function isFinishedSubagent(
  member: Pick<SessionFamilyMemberLike, 'summary' | 'isRoot' | 'status'>,
): boolean {
  return !member.isRoot && member.summary.origin === 'subagent' && member.status === 'idle'
}

/** Collects the current session and all of its ancestors in the family (used as `excludeIds`). */
export function currentAndAncestorIds(family: {
  current: SessionSummary
  members: readonly Pick<SessionFamilyMemberLike, 'summary'>[]
}): string[] {
  const byId = new Map<string, SessionSummary>()
  for (const member of family.members) byId.set(member.summary.id, member.summary)
  const ids: string[] = []
  const seen = new Set<string>()
  let cursor: SessionSummary | undefined = family.current
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    ids.push(cursor.id)
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
  }
  return ids
}

/** Counts finished members that can be archived via `sessions.archiveCompletedSubsessions`. */
export function archivableFinishedCount(
  finished: readonly Pick<SessionFamilyMemberLike, 'summary'>[],
): number {
  let count = 0
  for (const member of finished) {
    if (
      member.summary.archivedAt === null &&
      member.summary.origin !== 'subagent' &&
      member.summary.origin !== 'bot_main'
    ) {
      count++
    }
  }
  return count
}

const STATUS_PRIORITY: Record<FamilyMemberStatus, number> = {
  waiting: 0,
  error: 1,
  auth: 1,
  running: 2,
  starting: 2,
  background: 3,
  unread: 4,
  idle: 5,
}

const REGULAR_IDLE_TIER = 5
const FINISHED_SUBAGENT_TIER = 6

function compareSiblingOrder(a: SessionSummary, b: SessionSummary): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

function compareFinishedOrder<T extends Pick<SessionFamilyMemberLike, 'summary'>>(
  a: T,
  b: T,
): number {
  if (b.summary.updatedAt !== a.summary.updatedAt) {
    return b.summary.updatedAt - a.summary.updatedAt
  }
  if (b.summary.createdAt !== a.summary.createdAt) {
    return b.summary.createdAt - a.summary.createdAt
  }
  return a.summary.id.localeCompare(b.summary.id)
}

interface SubtreePriority {
  tier: number
  latestUpdatedAt: number
  latestCreatedAt: number
}

function ownMemberTier(member: SessionFamilyMemberLike): number {
  if (isFinishedSubagent(member)) return FINISHED_SUBAGENT_TIER
  return STATUS_PRIORITY[member.status]
}

/**
 * Splits family members into:
 * - `primary`: the family root, active children (`running`, `waiting`, `starting`, `background`),
 *   the currently viewed session, and any ancestors needed to keep the visible tree intact.
 * - `finished`: every other non-root member (idle sub-sessions and sub-agents, failed, auth,
 *   unread, interrupted), ordered newest-finished-first (`updatedAt` descending).
 */
export function partitionFamilyMembers<T extends SessionFamilyMemberLike>(
  members: readonly T[],
): {
  primary: T[]
  finished: T[]
  activeChildCount: number
} {
  if (members.length === 0) {
    return { primary: [], finished: [], activeChildCount: 0 }
  }

  const memberById = new Map<string, T>()
  for (const member of members) {
    memberById.set(member.summary.id, member)
  }

  const root = members.find((m) => m.isRoot) ?? members[0]!
  const primaryIds = new Set<string>()
  let activeChildCount = 0

  for (const member of members) {
    const active = !member.isRoot && isActiveFamilyMemberStatus(member.status)
    if (active) {
      activeChildCount++
    }

    const directlyPrimary = member.isRoot || member.isCurrent || active
    if (!directlyPrimary) continue

    let cursor: T | undefined = member
    while (cursor && !primaryIds.has(cursor.summary.id)) {
      primaryIds.add(cursor.summary.id)
      const parentId: string | null = cursor.summary.parentId
      cursor = parentId ? memberById.get(parentId) : undefined
    }
  }

  const finished: T[] = []
  const primaryChildrenByParent = new Map<string, T[]>()

  for (const member of members) {
    const id = member.summary.id
    if (!primaryIds.has(id)) {
      finished.push(member)
      continue
    }
    if (id === root.summary.id) continue
    const parentId = member.summary.parentId
    if (!parentId || !primaryIds.has(parentId)) continue
    let list = primaryChildrenByParent.get(parentId)
    if (!list) {
      list = []
      primaryChildrenByParent.set(parentId, list)
    }
    list.push(member)
  }

  finished.sort(compareFinishedOrder)

  const priorityCache = new Map<string, SubtreePriority>()
  const computing = new Set<string>()
  const subtreePriority = (member: T): SubtreePriority => {
    const id = member.summary.id
    const cached = priorityCache.get(id)
    if (cached) return cached

    let best: SubtreePriority = {
      tier: ownMemberTier(member),
      latestUpdatedAt: member.summary.updatedAt,
      latestCreatedAt: member.summary.createdAt,
    }
    if (computing.has(id)) return best
    computing.add(id)

    const kids = primaryChildrenByParent.get(id)
    if (kids) {
      for (const child of kids) {
        const childPrio = subtreePriority(child)
        if (childPrio.tier < best.tier) {
          best = childPrio
        } else if (childPrio.tier === best.tier) {
          best = {
            tier: best.tier,
            latestUpdatedAt: Math.max(best.latestUpdatedAt, childPrio.latestUpdatedAt),
            latestCreatedAt: Math.max(best.latestCreatedAt, childPrio.latestCreatedAt),
          }
        }
      }
    }

    computing.delete(id)
    priorityCache.set(id, best)
    return best
  }

  const comparePrimarySiblings = (a: T, b: T): number => {
    const pa = subtreePriority(a)
    const pb = subtreePriority(b)
    if (pa.tier !== pb.tier) return pa.tier - pb.tier
    if (pa.tier < REGULAR_IDLE_TIER) {
      if (pb.latestUpdatedAt !== pa.latestUpdatedAt) {
        return pb.latestUpdatedAt - pa.latestUpdatedAt
      }
      if (pb.latestCreatedAt !== pa.latestCreatedAt) {
        return pb.latestCreatedAt - pa.latestCreatedAt
      }
      return a.summary.id.localeCompare(b.summary.id)
    }
    if (pa.tier === REGULAR_IDLE_TIER) {
      return compareSiblingOrder(a.summary, b.summary)
    }
    return compareFinishedOrder(a, b)
  }

  for (const kids of primaryChildrenByParent.values()) {
    if (kids.length > 1) kids.sort(comparePrimarySiblings)
  }

  const primary: T[] = []
  const visited = new Set<string>()
  const visit = (node: T): void => {
    const id = node.summary.id
    if (visited.has(id)) return
    visited.add(id)
    primary.push(node)
    const kids = primaryChildrenByParent.get(id)
    if (!kids) return
    for (const child of kids) {
      visit(child)
    }
  }
  visit(root)

  for (const member of members) {
    if (primaryIds.has(member.summary.id) && !visited.has(member.summary.id)) {
      primary.push(member)
    }
  }

  return { primary, finished, activeChildCount }
}

/** Filters finished members by case-insensitive substring match against title or description. */
export function filterFinishedSubagents<T extends Pick<SessionFamilyMemberLike, 'summary'>>(
  finished: readonly T[],
  query: string,
  getTitle: (summary: SessionSummary) => string,
): readonly T[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return finished
  return finished.filter((member) => {
    if (getTitle(member.summary).toLowerCase().includes(normalized)) return true
    const description = member.summary.description?.toLowerCase()
    return Boolean(description && description.includes(normalized))
  })
}

/** Slices a list of finished members to the current page limit and reports remaining count. */
export function paginateFinishedSubagents<T>(
  items: readonly T[],
  visibleLimit: number,
): { visible: readonly T[]; remainingCount: number } {
  const limit = Math.max(0, visibleLimit)
  if (items.length <= limit) {
    return { visible: items, remainingCount: 0 }
  }
  return {
    visible: items.slice(0, limit),
    remainingCount: items.length - limit,
  }
}
