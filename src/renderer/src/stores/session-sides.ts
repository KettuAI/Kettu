// Side-chat status indexing and tree attachment helpers for the renderer sessions store.

import { isActivelyRunning, showsFailure, type SessionSummary } from '@shared/agent-host'
import { normalizeProjectPathKey } from '@shared/project-ownership'
import { isGloballyPinned } from '@shared/session-pin'

const EMPTY_SIDES: readonly SessionSummary[] = []

/** Walks up `parentId` to the root session summary in `byId`, guarding against cycles. */
export function topRootOf(byId: Record<string, SessionSummary>, s: SessionSummary): SessionSummary {
  if (!s.parentId) return s
  const parent = byId[s.parentId]
  if (!parent || parent === s) return s
  if (!parent.parentId || !byId[parent.parentId]) return parent
  const seen = new Set<string>([s.id])
  let root = parent
  while (root.parentId && byId[root.parentId] && !seen.has(root.id)) {
    seen.add(root.id)
    root = byId[root.parentId]!
  }
  return root
}

/** Whether `s` or any ancestor in `byId` is a Bot work session. */
export function inBotWorkTree(byId: Record<string, SessionSummary>, s: SessionSummary): boolean {
  if (s.origin === 'bot_work' && Boolean(s.bot)) return true
  if (!s.parentId) return false
  let current: SessionSummary | undefined = byId[s.parentId]
  if (!current || current === s) return false
  if (current.origin === 'bot_work' && Boolean(current.bot)) return true
  if (!current.parentId || !byId[current.parentId]) return false
  const seen = new Set<string>([s.id, current.id])
  current = byId[current.parentId]
  while (current && !seen.has(current.id)) {
    if (current.origin === 'bot_work' && Boolean(current.bot)) return true
    seen.add(current.id)
    current = current.parentId ? byId[current.parentId] : undefined
  }
  return false
}

/** Whether any unarchived session in the subtree rooted at `rootId` matches `predicate`. */
export function subtreeHasMatch(
  byId: Record<string, SessionSummary>,
  byParent: ReadonlyMap<string, SessionSummary[]>,
  rootId: string,
  predicate: (summary: SessionSummary) => boolean,
): boolean {
  const seen = new Set<string>()
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const summary = byId[id]
    if (!summary || summary.archivedAt != null) continue
    if (predicate(summary)) return true
    const children = byParent.get(id)
    if (!children) continue
    for (const child of children) stack.push(child.id)
  }
  return false
}

/** Collects all sessions in the subtrees rooted at `rootIds`. */
export function collectSubtrees(
  byId: Record<string, SessionSummary>,
  byParent: ReadonlyMap<string, SessionSummary[]>,
  rootIds: ReadonlySet<string>,
): SessionSummary[] {
  const out: SessionSummary[] = []
  const seen = new Set<string>()
  const stack: string[] = []
  for (const rootId of rootIds) {
    if (byId[rootId] && !seen.has(rootId)) {
      seen.add(rootId)
      stack.push(rootId)
    }
  }
  while (stack.length > 0) {
    const id = stack.pop()!
    const summary = byId[id]
    if (!summary) continue
    out.push(summary)
    const children = byParent.get(id)
    if (!children) continue
    for (const child of children) {
      if (!seen.has(child.id)) {
        seen.add(child.id)
        stack.push(child.id)
      }
    }
  }
  return out
}

/** Whether an unarchived side chat has waiting, running, starting, or unread status for Activity. */
export function isSideActivityActive(summary: SessionSummary): boolean {
  if (summary.archivedAt != null) return false
  return (
    summary.permissionCount > 0 ||
    Boolean(summary.folderAsk) ||
    summary.attention === 'permission' ||
    summary.status === 'awaiting_permission' ||
    isActivelyRunning(summary) ||
    summary.status === 'starting' ||
    (summary.attention === 'unread' && !showsFailure(summary))
  )
}

/**
 * Whether a side chat summary transition can alter a parent session's Activity bucket or count, or
 * where a message from the side chat itself is counted.
 */
export function sideActivityBucketAffected(prev: SessionSummary, next: SessionSummary): boolean {
  return (
    Boolean(prev.archivedAt) !== Boolean(next.archivedAt) ||
    prev.status !== next.status ||
    isActivelyRunning(prev) !== isActivelyRunning(next) ||
    prev.attention !== next.attention ||
    prev.manualUnread !== next.manualUnread ||
    prev.permissionCount !== next.permissionCount ||
    prev.directPermissionCount !== next.directPermissionCount ||
    prev.folderAsk !== next.folderAsk ||
    prev.parentId !== next.parentId ||
    prev.origin !== next.origin ||
    prev.scratch !== next.scratch ||
    prev.projectPath !== next.projectPath ||
    prev.projectOwner !== next.projectOwner ||
    prev.task?.taskId !== next.task?.taskId ||
    Boolean(prev.prepared) !== Boolean(next.prepared) ||
    Boolean(prev.empty) !== Boolean(next.empty)
  )
}

/** Resolves unarchived direct side chats of `sessionId`, folding any active subagent waits/runs. */
export function unarchivedSidesFor(
  asides: ReadonlyMap<string, SessionSummary[]> | undefined,
  sessionId: string,
): readonly SessionSummary[] {
  if (!asides || asides.size === 0) return EMPTY_SIDES
  const list = asides.get(sessionId)
  if (!list || list.length === 0) return EMPTY_SIDES
  const out: SessionSummary[] = []
  for (const s of list) {
    if (s.archivedAt != null || s.origin === 'subagent') continue
    const subagents = asides.get(s.id)
    if (subagents && subagents.length > 0) {
      let extraWaiting = 0
      let subRunning = false
      for (const sub of subagents) {
        if (sub.archivedAt != null) continue
        extraWaiting += sub.permissionCount
        if (isActivelyRunning(sub)) subRunning = true
      }
      if (extraWaiting > 0 || (subRunning && !isActivelyRunning(s))) {
        out.push({
          ...s,
          permissionCount: s.permissionCount + extraWaiting,
          ...(subRunning && !isActivelyRunning(s) ? { status: 'running' as const } : {}),
        })
        continue
      }
    }
    out.push(s)
  }
  return out.length > 0 ? out : EMPTY_SIDES
}

/** Collects all side chats (and their subagents) belonging to any session in `summaries`. */
export function collectSideChatsForSummaries(
  asides: ReadonlyMap<string, SessionSummary[]>,
  summaries: readonly SessionSummary[],
): SessionSummary[] {
  if (asides.size === 0 || summaries.length === 0) return EMPTY_SIDES as SessionSummary[]
  const out: SessionSummary[] = []
  const seen = new Set<string>()
  for (const summary of summaries) {
    const direct = asides.get(summary.id)
    if (!direct) continue
    for (const side of direct) {
      if (seen.has(side.id)) continue
      seen.add(side.id)
      out.push(side)
      const nested = asides.get(side.id)
      if (!nested) continue
      for (const sub of nested) {
        if (seen.has(sub.id)) continue
        seen.add(sub.id)
        out.push(sub)
      }
    }
  }
  return out.length > 0 ? out : (EMPTY_SIDES as SessionSummary[])
}

/** Builds a parentId -> side chats lookup map from a flat list of side summaries. */
export function groupSideChatsByParent(
  sideChats: readonly SessionSummary[] | undefined,
): ReadonlyMap<string, SessionSummary[]> | undefined {
  if (!sideChats || sideChats.length === 0) return undefined
  const map = new Map<string, SessionSummary[]>()
  for (const side of sideChats) {
    if (!side.parentId) continue
    let list = map.get(side.parentId)
    if (!list) map.set(side.parentId, (list = []))
    list.push(side)
  }
  return map.size > 0 ? map : undefined
}

/** Structural equality for two optional `SessionNode.sides` arrays. */
export function sameSideList(
  a: readonly SessionSummary[] | undefined,
  b: readonly SessionSummary[] | undefined,
): boolean {
  const listA = a ?? EMPTY_SIDES
  const listB = b ?? EMPTY_SIDES
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    const x = listA[i]!
    const y = listB[i]!
    if (x === y) continue
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.phase !== y.phase ||
      x.attention !== y.attention ||
      x.manualUnread !== y.manualUnread ||
      x.permissionCount !== y.permissionCount ||
      x.folderAsk !== y.folderAsk ||
      x.archivedAt !== y.archivedAt ||
      x.updatedAt !== y.updatedAt
    ) {
      return false
    }
  }
  return true
}

/** Whether `summaryId` has any unarchived side chat (or subagent of one) active for Activity. */
export function hasActiveSideChat(
  asides: ReadonlyMap<string, SessionSummary[]>,
  summaryId: string,
): boolean {
  const list = asides.get(summaryId)
  if (!list || list.length === 0) return false
  for (const side of list) {
    if (isSideActivityActive(side)) return true
    const subagents = asides.get(side.id)
    if (subagents?.some(isSideActivityActive)) return true
  }
  return false
}

/** Adds roots of any unarchived active side chats into `activityRoots` during full index builds. */
export function addSideActivityRoots(
  byId: Record<string, SessionSummary>,
  asides: ReadonlyMap<string, SessionSummary[]>,
  activityRoots: Set<string>,
  helpers: {
    resolveRoot: (s: SessionSummary) => SessionSummary
    resolveArchived: (s: SessionSummary) => boolean
    isActivityOrigin: (s: Pick<SessionSummary, 'origin' | 'side'>) => boolean
  },
): void {
  if (asides.size === 0) return
  for (const list of asides.values()) {
    for (const side of list) {
      if (!isSideActivityActive(side)) continue
      const ownerId = side.side?.of ?? side.parentId
      const owner = ownerId ? byId[ownerId] : undefined
      if (!owner || owner.side || helpers.resolveArchived(owner)) continue
      const root = helpers.resolveRoot(owner)
      if (!root.archivedAt && helpers.isActivityOrigin(root)) {
        activityRoots.add(root.id)
      }
    }
  }
}

/** Minimal SessionIndex slice updated when side chats change incrementally. */
export interface SideIndexSlice<TNode> {
  byParent: Map<string, SessionSummary[]>
  asides: Map<string, SessionSummary[]>
  projectTrees: Map<string, TNode[]>
  scratchTrees: Map<string | null, TNode[]>
  pinnedTree?: TNode[]
  botWorkTrees?: Map<string, TNode[]>
  activityRoots: Set<string>
  activityTree?: TNode[]
  activityTreePrev?: TNode[]
  activityDirtyRoots?: Set<string>
  activityBucketVersion: number
}

/**
 * Applies incremental side-chat additions, updates, and removals onto an already-updated
 * `SessionIndex`, invalidating affected tree caches and keeping `activityRoots` and
 * `activityBucketVersion` in sync with a fresh full index build.
 */
export function applySideIndexUpdate<TNode, TIndex extends SideIndexSlice<TNode>>(
  prevById: Record<string, SessionSummary>,
  nextById: Record<string, SessionSummary>,
  base: TIndex,
  asides: Map<string, SessionSummary[]>,
  sideChanges: {
    updated: readonly { prev: SessionSummary; next: SessionSummary }[]
    added: readonly SessionSummary[]
    removed: readonly SessionSummary[]
  },
  helpers: {
    hostOfSession: (s: SessionSummary) => string | null
    isActivityOrigin: (s: Pick<SessionSummary, 'origin' | 'side'>) => boolean
    isActivityActiveNode: (s: SessionSummary) => boolean
    bumpActivityVersion: () => number
  },
): TIndex {
  const { updated, added, removed } = sideChanges
  if (updated.length === 0 && added.length === 0 && removed.length === 0) {
    return asides === base.asides ? base : { ...base, asides }
  }

  let projectTrees = base.projectTrees
  let scratchTrees = base.scratchTrees
  let pinnedTree = base.pinnedTree
  let botWorkTrees = base.botWorkTrees
  let activityRoots = base.activityRoots
  let activityTree = base.activityTree
  let activityTreePrev = base.activityTreePrev
  let activityDirtyRoots = base.activityDirtyRoots
  let activityBucketVersion = base.activityBucketVersion

  const affectedOwners = new Set<string>()
  let bucketAffected = added.length > 0 || removed.length > 0
  for (const { prev, next } of updated) {
    if (sideActivityBucketAffected(prev, next)) bucketAffected = true
    const ownerId = next.side?.of ?? next.parentId
    if (ownerId) affectedOwners.add(ownerId)
  }
  for (const next of added) {
    const ownerId = next.side?.of ?? next.parentId
    if (ownerId) affectedOwners.add(ownerId)
  }
  for (const prev of removed) {
    const ownerId = prev.side?.of ?? prev.parentId
    if (ownerId) affectedOwners.add(ownerId)
  }

  const checkRoots = new Set<string>()
  const invalidateOwner = (
    owner: SessionSummary | undefined,
    sourceById: Record<string, SessionSummary>,
  ) => {
    if (!owner || owner.side) return
    if (owner.scratch) {
      const hostId = helpers.hostOfSession(owner)
      if (scratchTrees.has(hostId)) {
        if (scratchTrees === base.scratchTrees) scratchTrees = new Map(base.scratchTrees)
        scratchTrees.delete(hostId)
      }
    } else {
      const key = normalizeProjectPathKey(owner.projectPath)
      if (projectTrees.has(key)) {
        if (projectTrees === base.projectTrees) projectTrees = new Map(base.projectTrees)
        projectTrees.delete(key)
      }
      if (owner.projectOwner) {
        const ownerKey = normalizeProjectPathKey(owner.projectOwner)
        if (projectTrees.has(ownerKey)) {
          if (projectTrees === base.projectTrees) projectTrees = new Map(base.projectTrees)
          projectTrees.delete(ownerKey)
        }
      }
    }
    const root = topRootOf(sourceById, owner)
    if (isGloballyPinned(root)) pinnedTree = undefined
    if (inBotWorkTree(sourceById, owner)) botWorkTrees = undefined
    if (helpers.isActivityOrigin(root)) checkRoots.add(root.id)
  }

  for (const ownerId of affectedOwners) {
    invalidateOwner(nextById[ownerId], nextById)
    if (!nextById[ownerId]) invalidateOwner(prevById[ownerId], prevById)
  }

  if (bucketAffected) activityBucketVersion = helpers.bumpActivityVersion()

  for (const rootId of checkRoots) {
    const root = nextById[rootId]
    const wasActive = activityRoots.has(rootId)
    const stillActive = Boolean(
      root &&
      !root.archivedAt &&
      helpers.isActivityOrigin(root) &&
      subtreeHasMatch(
        nextById,
        base.byParent,
        rootId,
        (s) => helpers.isActivityActiveNode(s) || hasActiveSideChat(asides, s.id),
      ),
    )
    if (stillActive !== wasActive) {
      if (activityRoots === base.activityRoots) activityRoots = new Set(base.activityRoots)
      if (stillActive) activityRoots.add(rootId)
      else activityRoots.delete(rootId)
    }
    if (wasActive || stillActive) {
      const baseTree = activityTree ?? activityTreePrev
      if (baseTree) {
        activityTreePrev = baseTree
        if (!activityDirtyRoots || activityDirtyRoots === base.activityDirtyRoots) {
          activityDirtyRoots = new Set(base.activityDirtyRoots)
        }
        activityDirtyRoots.add(rootId)
        activityTree = undefined
      }
    }
  }

  return {
    ...base,
    asides,
    projectTrees,
    scratchTrees,
    pinnedTree,
    botWorkTrees,
    activityRoots,
    activityTree,
    activityTreePrev,
    activityDirtyRoots,
    activityBucketVersion,
  }
}
