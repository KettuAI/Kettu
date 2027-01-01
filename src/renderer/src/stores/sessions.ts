import { create } from 'zustand'
import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  type NoProject,
  type PinnedSessionSortMode,
  type Project,
  type ProjectGroup,
  type SessionSummary,
} from '@shared/agent-host'
import { botWorkBotId, botWorkGroupKey, botWorkGroups } from '@shared/bot-work-groups'
import { projectGroupCollapseKey } from '@shared/project-groups'
import {
  getProjectOwnershipIndex,
  normalizeProjectPathKey,
  ownedProjectFolders,
  sessionBelongsToProject,
  type ProjectOwnershipIndex,
} from '@shared/project-ownership'
import {
  orderHostSidebarItems,
  summarizeProjectActivity,
  type HostSidebarEntry,
  type ProjectSortMode,
} from '@shared/project-sort'
import { harnessOf, type HarnessId } from '@shared/thread'
import { userWaitingCount } from '@shared/session-groups'
import {
  compareSortableSidebarRows,
  isGloballyPinned,
  isProjectPinned,
  isSidebarPinned,
  latestActivityOf,
  type SortableSidebarRow,
} from '@shared/session-pin'
import {
  collectVisibleSidebarOrder,
  isStoppedWorkflowStepsExpanded,
} from '@shared/sidebar-collapsed'
import { prioritizeDraftRows } from '@shared/sidebar-drafts'
import {
  filterSidebarRowsByStatus,
  hasMatchingSidebarRow,
  matchesSidebarStatusFilters,
  orderSidebarRowsActiveFirst,
  type SidebarStatusFilter,
} from '@shared/sidebar-view'
import { hostOfSessionKey } from '@shared/session-keys'
import { hasMultiHostHeadings, pinsUnderHostHeadings } from '@shared/sidebar-pins'
import type { TaskSummary } from '@shared/workflow'
import { buildWorkflowStepRows } from '@shared/workflow-step-rows'
import { draftedIds as getDraftedIds } from '@renderer/features/session/composer/drafts'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { resolveStepTitleParts } from '@shared/workflow-step-title'
import {
  cancelPendingSummariesWhere,
  cancelPendingSummary,
  registerSummaryFrameHandlers,
} from './frame-batch'
import {
  activeProjects,
  findProjectForPath,
  findProjectForSession,
  hostProjectGroups,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  noProjectPinned,
  noProjectSessionOrder,
  noProjectSessionSort,
  pinnedFolders,
  pinnedSessionOrder,
  pinnedSessionSort,
  projectFolders,
  projectSessionSort,
  useProjectsStore,
} from './projects'
import { listedTasks, needingTasks, pinnedTasks, taskExpanded } from './tasks'
import {
  buildSidebarRows,
  latestAdoptingTask,
  type ListedRow,
  type SidebarRow,
} from './sidebar-rows'
export type { ListedRow, SidebarRow }
import {
  addSideActivityRoots,
  applySideIndexUpdate,
  collectSideChatsForSummaries,
  collectSubtrees,
  groupSideChatsByParent,
  hasActiveSideChat,
  inBotWorkTree,
  sameSideList,
  subtreeHasMatch,
  topRootOf,
  unarchivedSidesFor,
} from './session-sides'
import { NO_PROJECT_GROUP, PINNED_GROUP, THIS_COMPUTER, type MainView } from './view'

interface SessionsStore {
  byId: Record<string, SessionSummary>
  /** Session IDs currently regenerating their title with the lightweight model. */
  regeneratingTitles: Record<string, true>
  /** Whether this computer's list came; another host's sessions come with its connection. */
  loaded: boolean
  /** Why this computer's list could not be read, until it is. */
  error: string | null
  /** Replaces the sessions of one host, null being this computer, and leaves the others'. */
  setAll(
    summaries: SessionSummary[],
    hostId?: string | null,
    options?: { clearHydrated?: boolean },
  ): void
  upsert(summary: SessionSummary, options?: { hydrated?: boolean }): void
  /** Batch-applies session summaries in one state commit, paired with frame batching. */
  upsertMany(summaries: readonly SessionSummary[], options?: { hydrated?: boolean }): void
  remove(sessionId: string): void
  /** Evicts an archived session and any non-open descendants from `byId` without dropping host routing. */
  evictArchivedSubtree(sessionId: string): void
  setRegeneratingTitle(sessionId: string, active: boolean): void
  refresh(): Promise<void>
  /**
   * Shows the session archived before the host has closed it, with the sub-sessions it leaves in
   * the list on their own; the returned function says how the host's archive went, and one that
   * failed brings them back.
   */
  archiveNow(sessionId: string, leaving?: readonly string[]): (archived: boolean) => void
  /**
   * Optimistically archives multiple sessions in a single commit and returns a settle callback
   * that rolls back failures and evicts succeeded lazy-host archives in one commit.
   */
  archiveMany(
    entries: readonly { sessionId: string; leaving?: readonly string[] }[],
  ): (results: readonly { sessionId: string; archived: boolean }[]) => void
  /**
   * Removes the session and its descendants from the list before the host has deleted them; the
   * returned function says how the host's delete went, and one that failed brings them back.
   */
  deleteNow(sessionId: string): (deleted: boolean) => void
}

/** Sessions archived here that the host has not answered for yet, with when. */
const archiving = new Map<string, number>()

/** Whether an optimistic archive request is currently in flight for `sessionId`. */
export function isSessionArchiving(sessionId: string): boolean {
  return archiving.has(sessionId)
}

type OpenSessionIdsReader = () => ReadonlySet<string>
type ArchivedLazyBridge = {
  hostSupportsLazy(hostId: string | null): boolean
  refreshLocal(): Promise<SessionSummary[]>
  notePresent(sessionId: string): void
  scheduleStatsRefresh(hostId: string | null): void
}

let openSessionIdsReader: OpenSessionIdsReader | null = null
let archivedLazyBridge: ArchivedLazyBridge | null = null
let routineNameReader: ((routineId: string) => string | undefined) | null = null

/** Registers a reader returning session IDs currently open in the window layout. */
export function registerOpenSessionIdsReader(reader: OpenSessionIdsReader): void {
  openSessionIdsReader = reader
}

/** Registers a reader of Routines' names, which title the runs that have no title of their own. */
export function registerRoutineNameReader(reader: (routineId: string) => string | undefined): void {
  routineNameReader = reader
}

/** Registers the lazy archived-sessions bridge without introducing circular store imports. */
export function registerSessionsArchiveBridge(bridge: ArchivedLazyBridge): void {
  archivedLazyBridge = bridge
}

/** Sessions deleted here that the host has not answered for yet, with their restore snapshots. */
const deleting = new Map<string, { token: symbol; summary: SessionSummary }>()

/**
 * Sub-sessions an archive here leaves in the list, by that archive's time, with their parent, the
 * parent they move under while leaving (null for a top-level archive, the archived sub-session's
 * parent otherwise), and the parent the host last reported for them.
 */
const leaving = new Map<
  string,
  { at: number; parentId: string; targetParent: string | null; reported: string | null }
>()

/** Collects `sessionId` and all of its descendants currently present in `byId`. */
function collectSubtreeIdsFromParentMap(
  byId: Record<string, SessionSummary>,
  byParent: ReadonlyMap<string, SessionSummary[]>,
  sessionId: string,
): string[] {
  const first = byId[sessionId]
  if (!first) return []
  const direct = byParent.get(sessionId)
  if (!direct || direct.length === 0) return [sessionId]
  const ids: string[] = []
  const seen = new Set<string>()
  const stack = [sessionId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (seen.has(id) || !(id in byId)) continue
    seen.add(id)
    ids.push(id)
    const children = byParent.get(id)
    if (!children) continue
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!.id)
    }
  }
  return ids
}

function collectSubtreeIds(byId: Record<string, SessionSummary>, sessionId: string): string[] {
  return collectSubtreeIdsFromParentMap(byId, indexOf(byId).byParent, sessionId)
}

/**
 * A summary as the list shows it: one archived here stays archived, and a sub-session it leaves
 * stays on its own, until the host answers.
 */
function listed(summary: SessionSummary): SessionSummary {
  const at = archiving.get(summary.id)
  const shown = at === undefined || summary.archivedAt ? summary : { ...summary, archivedAt: at }
  const left = leaving.get(summary.id)
  if (!left) return shown
  left.reported = summary.parentId
  return shown.parentId === left.targetParent ? shown : { ...shown, parentId: left.targetParent }
}

/** 项目侧边栏默认收录的普通会话来源：定时任务、工作流步骤与 Bot 会话各自拥有独立视图。 */
export function listedOrigin(summary: Pick<SessionSummary, 'origin' | 'side'>): boolean {
  return (
    !summary.side &&
    summary.origin !== 'routine' &&
    summary.origin !== 'task' &&
    summary.origin !== 'bot_main' &&
    summary.origin !== 'bot_work'
  )
}

/**
 * Whether a session belongs in a project's sidebar list: ordinary project sessions plus Bot
 * work sessions (`origin === 'bot_work'`) whose effective visibility is `'project'` (explicit
 * `summary.bot.visibility === 'project'`, or absent `visibility` on a Bot in `shownBotIds`).
 */
export function projectListedSession(
  summary: Pick<SessionSummary, 'origin' | 'bot' | 'side'>,
  shownBotIds?: ReadonlySet<string>,
): boolean {
  if (listedOrigin(summary)) return true
  if (summary.origin !== 'bot_work') return false
  if (summary.bot?.visibility === 'project') return true
  if (summary.bot?.visibility === 'bot_private') return false
  const botId = summary.bot?.botId
  return Boolean(botId && shownBotIds?.has(botId))
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const key in recA) {
    if (!Object.hasOwn(recA, key) || recA[key] === undefined) continue
    countA++
    if (!sameJsonValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

/** Structural equality for session summaries so identical `session.summary` pushes keep `byId` stable. */
export function sameSummary(a: SessionSummary, b: SessionSummary): boolean {
  return sameJsonValue(a, b)
}

export interface HarnessSessionCount {
  harnessId: HarnessId
  total: number
  running: number
}

interface CachedArchivedProjectActivity {
  project: Project
  allProjects: readonly Project[]
  shownBotIds: ReadonlySet<string> | undefined
  evictedVersion: number
  value: number
}

interface CachedArchivedScratchActivity {
  noProjectLastActivityAt: number | undefined
  evictedVersion: number
  value: number
}

interface SessionIndex {
  byProject: Map<string, SessionSummary[]>
  byOwner: Map<string, SessionSummary[]>
  byParent: Map<string, SessionSummary[]>
  /** Side chats and what runs in them, by parent: they are in none of the other lists. */
  asides: Map<string, SessionSummary[]>
  scratchByHost: Map<string | null, SessionSummary[]>
  hasListedScratchByHost: Set<string | null>
  pinnedRelated: SessionSummary[]
  pinnedIds: Set<string>
  needsYouRelated: SessionSummary[]
  needsYouIds: Set<string>
  waitingSessions: SessionSummary[]
  waitingSessionIds: Set<string>
  runningNowSessions: SessionSummary[]
  runningNowIds: Set<string>
  activeBotSessionsByBot: Map<string, SessionSummary[]>
  activeBotSessionIds: Set<string>
  botWorkRelated: SessionSummary[]
  botWorkRelatedIds: Set<string>
  activityRoots: Set<string>
  overviewActiveRoots: Set<string>
  runningByHost: Map<string | null, number>
  runningByHostKey: string
  activeBrowserIds: string[]
  remotePersisted: SessionSummary[]
  remotePersistedIds: Set<string>
  localHarnessCounts: HarnessSessionCount[]
  harnessCountsByHost: Map<string | null, HarnessSessionCount[]>
  harnessRunningKey: string
  projectTrees: Map<string, SessionNode[]>
  scratchTrees: Map<string | null, SessionNode[]>
  pinnedTree?: SessionNode[]
  needsYouTree?: SessionNode[]
  botWorkTrees?: Map<string, SessionNode[]>
  activityTree?: SessionNode[]
  activityTreePrev?: SessionNode[]
  activityDirtyRoots?: Set<string>
  activityBucketVersion: number
  archivedProjectActivity: Map<string, CachedArchivedProjectActivity>
  archivedScratchActivity: Map<string | null, CachedArchivedScratchActivity>
  activeOverviewTree?: SessionNode[]
}

const EMPTY_SUMMARIES: SessionSummary[] = []
const EMPTY_HARNESS_COUNTS: HarnessSessionCount[] = []
const sessionIndexes = new WeakMap<Record<string, SessionSummary>, SessionIndex>()
const harnessCountCache = new Map<string, HarnessSessionCount>()

function internHarnessCount(
  harnessId: HarnessId,
  total: number,
  running: number,
): HarnessSessionCount {
  const key = `${harnessId}:${total}:${running}`
  let entry = harnessCountCache.get(key)
  if (!entry) {
    if (harnessCountCache.size > 256) harnessCountCache.clear()
    entry = { harnessId, total, running }
    harnessCountCache.set(key, entry)
  }
  return entry
}

function isHostBusySession(summary: SessionSummary): boolean {
  return (
    summary.archivedAt === null &&
    summary.origin !== 'subagent' &&
    (summary.status === 'running' || summary.status === 'awaiting_permission')
  )
}

function formatRunningByHostKey(counts: ReadonlyMap<string | null, number>): string {
  const hostKeys = [...counts.keys()].sort((a, b) => {
    if (a === b) return 0
    if (a === null) return -1
    if (b === null) return 1
    return a < b ? -1 : 1
  })
  let key = ''
  for (const hostId of hostKeys) key += `${hostId ?? ''}=${counts.get(hostId)};`
  return key
}

function formatHarnessRunningKey(
  byHost: ReadonlyMap<string | null, readonly HarnessSessionCount[]>,
): string {
  const hostKeys = [...byHost.keys()].sort((a, b) => {
    if (a === b) return 0
    if (a === null) return -1
    if (b === null) return 1
    return a < b ? -1 : 1
  })
  let out = ''
  for (const hostId of hostKeys) {
    const entries = byHost.get(hostId)
    if (!entries) continue
    for (const entry of entries) {
      if (entry.running > 0) out += `${hostId ?? ''}:${entry.harnessId}=${entry.running};`
    }
  }
  return out
}

function isRemotePersistedSummary(summary: SessionSummary, hostId: string | null): boolean {
  return (
    hostId !== null &&
    !(summary.archivedAt !== null && archivedLazyBridge?.hostSupportsLazy(hostId)) &&
    (summary.scratch ? listedOrigin(summary) : projectListedSession(summary)) &&
    !summary.prepared
  )
}

/** 活动视图纳入的会话来源：普通用户/子代理会话、Bot 对话（bot_main）以及由 Bot 启动的工作会话（bot_work）。 */
function isActivityOrigin(summary: Pick<SessionSummary, 'origin' | 'side'>): boolean {
  return listedOrigin(summary) || summary.origin === 'bot_main' || summary.origin === 'bot_work'
}

function isLiveActiveNode(summary: SessionSummary): boolean {
  if (summary.archivedAt != null) return false
  return (
    summary.permissionCount > 0 ||
    summary.attention === 'permission' ||
    summary.attention === 'unread' ||
    summary.attention === 'error' ||
    summary.status === 'running' ||
    summary.status === 'starting' ||
    summary.status === 'awaiting_permission' ||
    summary.interrupted != null ||
    isActivelyRunning(summary) ||
    hasActiveBackgroundWork(summary)
  )
}

/**
 * Whether an unarchived session has completed a run and should remain in the sidebar Activity
 * view's persistent Completed section until explicitly archived or resumed.
 *
 * Restricted to archivable ordinary user sessions so permanent/non-archivable special rows
 * (`bot_main`, `bot_work`, `subagent`, `task`, `routine`) never clutter Completed permanently.
 */
export function isPersistentCompletedSummary(summary: SessionSummary): boolean {
  if (summary.archivedAt != null) return false
  if (summary.origin !== 'user') return false
  if (summary.prepared || summary.empty === true) return false
  if (
    summary.status === 'failed' ||
    summary.status === 'auth_required' ||
    summary.attention === 'error'
  ) {
    return false
  }
  return summary.lastTurn != null || summary.status === 'closed' || summary.attention === 'unread'
}

function isActivityActiveNode(summary: SessionSummary): boolean {
  return isLiveActiveNode(summary) || isPersistentCompletedSummary(summary)
}

function hasStillRunningWork(summary: SessionSummary): boolean {
  const still = summary.stillRunning
  if (!still) return false
  return (
    still.commands > 0 ||
    still.subagents > 0 ||
    (still.monitors ?? 0) > 0 ||
    (still.workflows ?? 0) > 0 ||
    (still.scheduled ?? 0) > 0 ||
    still.unnamed === true
  )
}

function activityBucketAffected(prev: SessionSummary, next: SessionSummary): boolean {
  return (
    prev.status !== next.status ||
    isActivelyRunning(prev) !== isActivelyRunning(next) ||
    hasActiveBackgroundWork(prev) !== hasActiveBackgroundWork(next) ||
    hasStillRunningWork(prev) !== hasStillRunningWork(next) ||
    prev.attention !== next.attention ||
    prev.manualUnread !== next.manualUnread ||
    prev.permissionCount !== next.permissionCount ||
    prev.directPermissionCount !== next.directPermissionCount ||
    prev.folderAsk !== next.folderAsk ||
    Boolean(prev.interrupted) !== Boolean(next.interrupted) ||
    Boolean(prev.empty) !== Boolean(next.empty) ||
    Boolean(prev.lastTurn) !== Boolean(next.lastTurn) ||
    prev.task?.taskId !== next.task?.taskId
  )
}

let nextActivityBucketVersion = 0
let lastActivityTree: readonly SessionNode[] = []

function isOverviewActiveNode(summary: SessionSummary): boolean {
  if (summary.archivedAt != null) return false
  return summary.origin === 'bot_work' || summary.status === 'failed' || isLiveActiveNode(summary)
}

function isUserWaitingSession(summary: SessionSummary): boolean {
  return summary.archivedAt === null && userWaitingCount(summary) > 0
}

function isRunningNowCandidate(summary: SessionSummary): boolean {
  if (summary.archivedAt != null) return false
  return (
    userWaitingCount(summary) > 0 ||
    summary.status === 'awaiting_permission' ||
    isActivelyRunning(summary) ||
    summary.status === 'starting' ||
    hasActiveBackgroundWork(summary) ||
    Boolean(summary.interrupted)
  )
}

function isActiveBotSession(summary: SessionSummary): boolean {
  if (!summary.bot?.botId || summary.archivedAt !== null) return false
  if (
    summary.origin !== 'bot_main' &&
    summary.origin !== 'bot_work' &&
    summary.origin !== 'routine'
  ) {
    return false
  }
  if (summary.status === 'awaiting_permission' || userWaitingCount(summary) > 0) return false
  return isActivelyRunning(summary) || summary.status === 'starting'
}

function indexOf(byId: Record<string, SessionSummary>): SessionIndex {
  let index = sessionIndexes.get(byId)
  if (index) return index

  const byProject = new Map<string, SessionSummary[]>()
  const byOwner = new Map<string, SessionSummary[]>()
  const byParent = new Map<string, SessionSummary[]>()
  const asides = new Map<string, SessionSummary[]>()
  const scratchByHost = new Map<string | null, SessionSummary[]>()
  const hasListedScratchByHost = new Set<string | null>()
  const pinnedRelated: SessionSummary[] = []
  const pinnedIds = new Set<string>()
  const needsYouSet = new Set<SessionSummary>()
  const needsYouIds = new Set<string>()
  const waitingSessions: SessionSummary[] = []
  const waitingSessionIds = new Set<string>()
  const runningNowSessions: SessionSummary[] = []
  const runningNowIds = new Set<string>()
  const activeBotSessionsByBot = new Map<string, SessionSummary[]>()
  const activeBotSessionIds = new Set<string>()
  const botWorkRelated: SessionSummary[] = []
  const botWorkRelatedIds = new Set<string>()
  const activityRoots = new Set<string>()
  const overviewActiveRoots = new Set<string>()
  const runningByHost = new Map<string | null, number>()
  const activeBrowserIds: string[] = []
  const remotePersisted: SessionSummary[] = []
  const remotePersistedIds = new Set<string>()
  const countsByHost = new Map<string | null, Map<HarnessId, { total: number; running: number }>>()
  const rootMemo = new Map<string, SessionSummary>()
  const botWorkMemo = new Map<string, boolean>()
  const archivedMemo = new Map<string, boolean>()
  const trail: SessionSummary[] = []

  const resolveRoot = (s: SessionSummary): SessionSummary => {
    if (!s.parentId) return s
    const firstParent = byId[s.parentId]
    if (!firstParent || firstParent === s) return s
    const cached = rootMemo.get(s.id)
    if (cached) return cached
    if (!firstParent.parentId || !byId[firstParent.parentId]) {
      rootMemo.set(s.id, firstParent)
      return firstParent
    }
    trail.length = 0
    let cur: SessionSummary = s
    while (cur.parentId) {
      const next = byId[cur.parentId]
      if (!next) break
      const hit = rootMemo.get(cur.id)
      if (hit) {
        for (const node of trail) rootMemo.set(node.id, hit)
        return hit
      }
      if (trail.includes(cur)) {
        return cur
      }
      trail.push(cur)
      cur = next
    }
    const resolved = rootMemo.get(cur.id) ?? cur
    for (const node of trail) rootMemo.set(node.id, resolved)
    return resolved
  }

  const resolveInBotWork = (s: SessionSummary): boolean => {
    if (s.origin === 'bot_work' && Boolean(s.bot)) return true
    if (!s.parentId || !byId[s.parentId]) return false
    const cached = botWorkMemo.get(s.id)
    if (cached !== undefined) return cached
    trail.length = 0
    let cur: SessionSummary | undefined = s
    let result = false
    while (cur) {
      if (cur.origin === 'bot_work' && Boolean(cur.bot)) {
        result = true
        break
      }
      const hit = botWorkMemo.get(cur.id)
      if (hit !== undefined) {
        result = hit
        break
      }
      if (trail.includes(cur)) break
      trail.push(cur)
      cur = cur.parentId ? byId[cur.parentId] : undefined
    }
    for (const node of trail) botWorkMemo.set(node.id, result)
    return result
  }

  const resolveArchived = (s: SessionSummary): boolean => {
    if (s.archivedAt) return true
    if (!s.parentId || !byId[s.parentId]) return false
    const cached = archivedMemo.get(s.id)
    if (cached !== undefined) return cached
    trail.length = 0
    let cur: SessionSummary | undefined = s
    let result = false
    while (cur) {
      if (cur.archivedAt) {
        result = true
        break
      }
      const hit = archivedMemo.get(cur.id)
      if (hit !== undefined) {
        result = hit
        break
      }
      if (trail.includes(cur)) break
      trail.push(cur)
      cur = cur.parentId ? byId[cur.parentId] : undefined
    }
    for (const node of trail) archivedMemo.set(node.id, result)
    return result
  }

  for (const s of Object.values(byId)) {
    if (s.side) {
      if (s.parentId) asides.set(s.parentId, [...(asides.get(s.parentId) ?? []), s])
      continue
    }
    const projectKey = normalizeProjectPathKey(s.projectPath)
    let list = byProject.get(projectKey)
    if (!list) byProject.set(projectKey, (list = []))
    list.push(s)

    if (s.projectOwner) {
      const ownerKey = normalizeProjectPathKey(s.projectOwner)
      let owned = byOwner.get(ownerKey)
      if (!owned) byOwner.set(ownerKey, (owned = []))
      owned.push(s)
    }

    if (s.parentId) {
      let children = byParent.get(s.parentId)
      if (!children) byParent.set(s.parentId, (children = []))
      children.push(s)
    }

    const hostId = hostOfSession(s)
    if (s.scratch) {
      let scratchList = scratchByHost.get(hostId)
      if (!scratchList) scratchByHost.set(hostId, (scratchList = []))
      scratchList.push(s)
      if (listedOrigin(s) && !s.archivedAt) hasListedScratchByHost.add(hostId)
    }

    const root = resolveRoot(s)
    if (isGloballyPinned(root) && !root.archivedAt) {
      pinnedRelated.push(s)
      pinnedIds.add(s.id)
    }

    if (resolveInBotWork(s)) {
      botWorkRelated.push(s)
      botWorkRelatedIds.add(s.id)
    }

    if (s.permissionCount > 0 || s.attention === 'error') {
      let at: SessionSummary | undefined = s
      while (at && !needsYouSet.has(at)) {
        needsYouSet.add(at)
        needsYouIds.add(at.id)
        at = at.parentId ? byId[at.parentId] : undefined
      }
    }

    if (isUserWaitingSession(s)) {
      waitingSessions.push(s)
      waitingSessionIds.add(s.id)
    }

    if (isRunningNowCandidate(s)) {
      runningNowSessions.push(s)
      runningNowIds.add(s.id)
    }

    if (isActiveBotSession(s)) {
      const botId = s.bot!.botId
      let botList = activeBotSessionsByBot.get(botId)
      if (!botList) activeBotSessionsByBot.set(botId, (botList = []))
      botList.push(s)
      activeBotSessionIds.add(s.id)
    }

    const archived = resolveArchived(s)
    if (!archived) {
      activeBrowserIds.push(s.id)
      if (!root.archivedAt) {
        if (isActivityOrigin(root) && isActivityActiveNode(s)) {
          activityRoots.add(root.id)
        }
        if (isActivityOrigin(root) && isOverviewActiveNode(s)) {
          overviewActiveRoots.add(root.id)
        }
      }
    }

    if (isHostBusySession(s)) {
      runningByHost.set(hostId, (runningByHost.get(hostId) ?? 0) + 1)
    }

    if (isRemotePersistedSummary(s, hostId)) {
      remotePersisted.push(s)
      remotePersistedIds.add(s.id)
    }

    const harnessId = harnessOf(s.agentId)
    let hostMap = countsByHost.get(hostId)
    if (!hostMap) countsByHost.set(hostId, (hostMap = new Map()))
    let counts = hostMap.get(harnessId)
    if (!counts) hostMap.set(harnessId, (counts = { total: 0, running: 0 }))
    counts.total++
    if (s.status === 'running' || s.status === 'awaiting_permission') counts.running++
  }

  addSideActivityRoots(byId, asides, activityRoots, {
    resolveRoot,
    resolveArchived,
    isActivityOrigin,
  })

  const harnessCountsByHost = new Map<string | null, HarnessSessionCount[]>()
  for (const [hostId, hostMap] of countsByHost) {
    harnessCountsByHost.set(
      hostId,
      [...hostMap.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([harnessId, { total, running }]) => internHarnessCount(harnessId, total, running)),
    )
  }
  const localHarnessCounts = harnessCountsByHost.get(null) ?? EMPTY_HARNESS_COUNTS
  const harnessRunningKey = formatHarnessRunningKey(harnessCountsByHost)

  index = {
    byProject,
    byOwner,
    byParent,
    asides,
    scratchByHost,
    hasListedScratchByHost,
    pinnedRelated,
    pinnedIds,
    needsYouRelated: [...needsYouSet],
    needsYouIds,
    waitingSessions,
    waitingSessionIds,
    runningNowSessions,
    runningNowIds,
    activeBotSessionsByBot,
    activeBotSessionIds,
    botWorkRelated,
    botWorkRelatedIds,
    activityRoots,
    overviewActiveRoots,
    runningByHost,
    runningByHostKey: formatRunningByHostKey(runningByHost),
    activeBrowserIds,
    remotePersisted,
    remotePersistedIds,
    localHarnessCounts,
    harnessCountsByHost,
    harnessRunningKey,
    projectTrees: new Map(),
    scratchTrees: new Map(),
    activityBucketVersion: ++nextActivityBucketVersion,
    archivedProjectActivity: new Map(),
    archivedScratchActivity: new Map(),
  }
  sessionIndexes.set(byId, index)
  return index
}

/** O(1) indexed lookup of a project's or host scratch group's sessions for sidebar selectors. */
export function projectSummaries(
  byId: Record<string, SessionSummary>,
  projectPath: string | null,
  hostId: string | null = null,
): SessionSummary[] {
  const index = indexOf(byId)
  return projectPath === null
    ? (index.scratchByHost.get(hostId) ?? EMPTY_SUMMARIES)
    : (index.byProject.get(normalizeProjectPathKey(projectPath)) ?? EMPTY_SUMMARIES)
}

/**
 * Sessions belonging to a project group: those in its folders that no other project with the same
 * folder has, and those started from it whose folder was later removed (unless another project now
 * directly owns that folder).
 */
export function projectGroupSummaries(
  byId: Record<string, SessionSummary>,
  project: Project | null,
  hostId: string | null = null,
  allProjects?: readonly Project[],
): SessionSummary[] {
  const index = indexOf(byId)
  if (project === null) return index.scratchByHost.get(hostId) ?? EMPTY_SUMMARIES
  const folders = projectFolders(project)
  const primaryKey = normalizeProjectPathKey(project.path)
  const owned = index.byOwner.get(primaryKey)
  const ownership = allProjects ? getProjectOwnershipIndex(allProjects) : null
  if (folders.length === 1 && (!owned || owned.length === 0)) {
    const direct = index.byProject.get(primaryKey) ?? EMPTY_SUMMARIES
    // The cached list stands while every session in the folder was started from its own project.
    const ownsPrimary = !ownership || ownership.byPrimary.has(primaryKey)
    if (ownsPrimary && !direct.some((s) => s.scratch || s.projectOwner)) return direct
  }
  const seen = new Set<string>()
  const out: SessionSummary[] = []
  for (const folder of folders) {
    for (const s of index.byProject.get(normalizeProjectPathKey(folder)) ?? EMPTY_SUMMARIES) {
      if (seen.has(s.id) || s.scratch) continue
      if (ownership && !ownership.sessionBelongsToProject(s, project)) continue
      seen.add(s.id)
      out.push(s)
    }
  }
  for (const s of owned ?? EMPTY_SUMMARIES) {
    if (seen.has(s.id) || s.scratch) continue
    if (ownership && !ownership.sessionBelongsToProject(s, project)) continue
    seen.add(s.id)
    out.push(s)
  }
  return out
}

/** O(1) indexed lookup of sessions belonging to pinned trees. */
export function pinnedSummaries(byId: Record<string, SessionSummary>): SessionSummary[] {
  return indexOf(byId).pinnedRelated
}

/** O(1) indexed lookup of sessions waiting for user action or errored, plus their ancestors. */
export function needsYouSummaries(byId: Record<string, SessionSummary>): SessionSummary[] {
  return indexOf(byId).needsYouRelated
}

/** O(1) indexed lookup of non-archived sessions currently waiting on user action. */
export function waitingSessionSummaries(
  byId: Record<string, SessionSummary>,
): readonly SessionSummary[] {
  return indexOf(byId).waitingSessions
}

/** O(1) indexed lookup of non-archived active, waiting, background, or interrupted sessions. */
export function runningNowSessionSummaries(
  byId: Record<string, SessionSummary>,
): readonly SessionSummary[] {
  return indexOf(byId).runningNowSessions
}

/** O(1) indexed map of actively executing bot sessions grouped by owning bot ID. */
export function activeBotSessionsByBotId(
  byId: Record<string, SessionSummary>,
): ReadonlyMap<string, readonly SessionSummary[]> {
  return indexOf(byId).activeBotSessionsByBot
}

/** O(1) indexed check for whether `hostId` has any visible No project session. */
export function hasNoProjectSessions(
  byId: Record<string, SessionSummary>,
  hostId: string | null,
): boolean {
  return indexOf(byId).hasListedScratchByHost.has(hostId)
}

/** Indexed subset of `hosts` that have visible No project sessions. */
export function hostsWithNoProjectSessions(
  byId: Record<string, SessionSummary>,
  hosts: readonly (string | null)[],
): (string | null)[] {
  const set = indexOf(byId).hasListedScratchByHost
  return hosts.filter((hostId) => set.has(hostId))
}

/** Per-harness total and running session counts on this computer, cached per `byId` reference. */
export function localHarnessCounts(byId: Record<string, SessionSummary>): HarnessSessionCount[] {
  return indexOf(byId).localHarnessCounts
}

/** Per-harness total and running session counts on one host (`null` = this computer). */
export function hostHarnessCounts(
  byId: Record<string, SessionSummary>,
  hostId: string | null,
): HarnessSessionCount[] {
  return indexOf(byId).harnessCountsByHost.get(hostId) ?? EMPTY_HARNESS_COUNTS
}

/** Map of per-harness total and running session counts across all hosts. */
export function allHostHarnessCounts(
  byId: Record<string, SessionSummary>,
): ReadonlyMap<string | null, HarnessSessionCount[]> {
  return indexOf(byId).harnessCountsByHost
}

/** Stable signature string that changes only when any host's per-harness running count changes. */
export function harnessRunningByHostKey(byId: Record<string, SessionSummary>): string {
  return indexOf(byId).harnessRunningKey
}

/** O(1) 按父会话 ID 查询直接子会话与子 Agent，避免各处独立全表遍历。 */
export function childSummaries(
  byId: Readonly<Record<string, SessionSummary>>,
  parentId: string,
): readonly SessionSummary[] {
  const { byParent, asides } = indexOf(byId as Record<string, SessionSummary>)
  return (byId[parentId]?.side ? asides : byParent).get(parentId) ?? EMPTY_SUMMARIES
}

/** The side chats of a session that this window knows, which none of its children's lists has. */
export function sideChatsOf(
  byId: Readonly<Record<string, SessionSummary>>,
  sessionId: string,
): readonly SessionSummary[] {
  return indexOf(byId as Record<string, SessionSummary>).asides.get(sessionId) ?? EMPTY_SUMMARIES
}

/** Collects side chats belonging to any session in `summaries` for sidebar tree builders. */
export function sideChatsForSummaries(
  byId: Readonly<Record<string, SessionSummary>>,
  summaries: readonly SessionSummary[],
): SessionSummary[] {
  return collectSideChatsForSummaries(
    indexOf(byId as Record<string, SessionSummary>).asides,
    summaries,
  )
}

/** A session's sub-agents with those they started, which belong to it too; no archived ones. */
export function sessionSubagents(
  childrenOf: (parentId: string) => readonly SessionSummary[],
  sessionId: string,
): SessionSummary[] {
  return childrenOf(sessionId).flatMap((child) =>
    child.origin === 'subagent' && !child.archivedAt
      ? [child, ...sessionSubagents(childrenOf, child.id)]
      : [],
  )
}

/** O(1) 获取各主机当前运行中（非归档、非子 Agent）的会话计数映射。 */
export function runningByHostCounts(
  byId: Record<string, SessionSummary>,
): ReadonlyMap<string | null, number> {
  return indexOf(byId).runningByHost
}

/** O(1) 获取各主机运行中会话计数稳定签名键，仅在数量变化时改变。 */
export function runningByHostKey(byId: Record<string, SessionSummary>): string {
  return indexOf(byId).runningByHostKey
}

/** O(1) 获取未归档的活跃浏览器会话 ID 列表，单条原地心跳更新时保持数组引用不变。 */
export function activeBrowserIdsOf(byId: Record<string, SessionSummary>): readonly string[] {
  return indexOf(byId).activeBrowserIds
}

/** O(1) 获取所有需持久化到远端缓存的跨主机列表会话，本地心跳更新时引用不变。 */
export function remotePersistedSummaries(
  byId: Record<string, SessionSummary>,
): readonly SessionSummary[] {
  return indexOf(byId).remotePersisted
}

function isRunningStatus(status: SessionSummary['status']): boolean {
  return status === 'running' || status === 'awaiting_permission'
}

function needsAttention(summary: SessionSummary): boolean {
  return summary.permissionCount > 0 || summary.attention === 'error'
}

interface IndexChanges {
  updated: readonly { prev: SessionSummary; next: SessionSummary }[]
  added: readonly SessionSummary[]
  removed: readonly SessionSummary[]
}

function updateGroupedMap<K>(
  prevMap: Map<K, SessionSummary[]>,
  keyOf: (summary: SessionSummary) => K | undefined,
  changes: IndexChanges,
): Map<K, SessionSummary[]> | null {
  let replacedByKey: Map<K, Map<string, SessionSummary>> | null = null
  let addedByKey: Map<K, SessionSummary[]> | null = null
  let removedByKey: Map<K, Set<string>> | null = null
  const touched = new Set<K>()

  for (const { next } of changes.updated) {
    const key = keyOf(next)
    if (key === undefined) continue
    touched.add(key)
    replacedByKey ??= new Map()
    let map = replacedByKey.get(key)
    if (!map) replacedByKey.set(key, (map = new Map()))
    map.set(next.id, next)
  }
  for (const next of changes.added) {
    const key = keyOf(next)
    if (key === undefined) continue
    touched.add(key)
    addedByKey ??= new Map()
    let list = addedByKey.get(key)
    if (!list) addedByKey.set(key, (list = []))
    list.push(next)
  }
  for (const prev of changes.removed) {
    const key = keyOf(prev)
    if (key === undefined) continue
    touched.add(key)
    removedByKey ??= new Map()
    let set = removedByKey.get(key)
    if (!set) removedByKey.set(key, (set = new Set()))
    set.add(prev.id)
  }

  if (touched.size === 0) return prevMap

  const nextMap = new Map(prevMap)
  for (const key of touched) {
    const prevList = prevMap.get(key)
    const replaced = replacedByKey?.get(key)
    const added = addedByKey?.get(key)
    const removed = removedByKey?.get(key)
    if (replaced && !prevList) return null
    const nextList: SessionSummary[] = []
    if (prevList) {
      for (const item of prevList) {
        if (removed?.has(item.id)) continue
        const replacement = replaced?.get(item.id)
        nextList.push(replacement ?? item)
      }
    }
    if (added) {
      for (const item of added) nextList.push(item)
    }
    if (nextList.length === 0) nextMap.delete(key)
    else nextMap.set(key, nextList)
  }
  return nextMap
}

function applyListChanges(
  prevList: readonly SessionSummary[],
  replaced: ReadonlyMap<string, SessionSummary>,
  added: readonly SessionSummary[],
  removed: ReadonlySet<string>,
): SessionSummary[] {
  if (replaced.size === 0 && added.length === 0 && removed.size === 0) {
    return prevList as SessionSummary[]
  }
  const out: SessionSummary[] = []
  for (const item of prevList) {
    if (removed.has(item.id)) continue
    out.push(replaced.get(item.id) ?? item)
  }
  for (const item of added) out.push(item)
  return out
}

function updatePredicateList(
  prevList: SessionSummary[],
  prevIds: Set<string>,
  predicate: (summary: SessionSummary) => boolean,
  changes: IndexChanges,
): { list: SessionSummary[]; ids: Set<string> } {
  const replaced = new Map<string, SessionSummary>()
  const added: SessionSummary[] = []
  const removed = new Set<string>()
  let nextIds = prevIds
  const ensureIds = () => {
    if (nextIds === prevIds) nextIds = new Set(prevIds)
    return nextIds
  }

  for (const { next } of changes.updated) {
    const was = prevIds.has(next.id)
    const is = predicate(next)
    if (was && is) {
      replaced.set(next.id, next)
    } else if (!was && is) {
      added.push(next)
      ensureIds().add(next.id)
    } else if (was && !is) {
      removed.add(next.id)
      ensureIds().delete(next.id)
    }
  }
  for (const next of changes.added) {
    if (predicate(next)) {
      added.push(next)
      ensureIds().add(next.id)
    }
  }
  for (const prev of changes.removed) {
    if (prevIds.has(prev.id)) {
      removed.add(prev.id)
      ensureIds().delete(prev.id)
    }
  }

  return {
    list: applyListChanges(prevList, replaced, added, removed),
    ids: nextIds,
  }
}

function collectUnarchivedSubtreeIds(
  byId: Record<string, SessionSummary>,
  byParent: ReadonlyMap<string, SessionSummary[]>,
  rootId: string,
  out: string[],
  seenOut: Set<string>,
): void {
  const stack = [rootId]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const id = stack.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const summary = byId[id]
    if (!summary || summary.archivedAt != null) continue
    if (!seenOut.has(id)) {
      seenOut.add(id)
      out.push(id)
    }
    const children = byParent.get(id)
    if (!children) continue
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!.id)
    }
  }
}

function canAffectProjectTree(summary: SessionSummary): boolean {
  return projectListedSession(summary) && !summary.archivedAt
}

function canAffectScratchTree(summary: SessionSummary): boolean {
  return summary.scratch && listedOrigin(summary) && !summary.archivedAt
}

/**
 * Incrementally derives a new `SessionIndex` for single or batched updates, additions, and
 * subtree/leaf removals (including `archivedAt` and `needsAttention` flips). Unrelated project
 * arrays, maps, and cached trees keep their exact object references so sidebar groups skip
 * rebuilding and re-rendering.
 */
function applyListedChanges(
  prevById: Record<string, SessionSummary>,
  nextById: Record<string, SessionSummary>,
  prevIndex: SessionIndex,
  changes: IndexChanges,
  asides: ReadonlyMap<string, SessionSummary[]> = prevIndex.asides,
): SessionIndex | null {
  const { updated, added, removed } = changes
  if (updated.length === 0 && added.length === 0 && removed.length === 0) return prevIndex

  for (const { prev, next } of updated) {
    if (
      prev.projectPath !== next.projectPath ||
      prev.projectOwner !== next.projectOwner ||
      prev.scratch !== next.scratch ||
      prev.parentId !== next.parentId ||
      prev.origin !== next.origin ||
      prev.bot?.visibility !== next.bot?.visibility ||
      projectListedSession(prev) !== projectListedSession(next) ||
      prev.pinnedAt !== next.pinnedAt ||
      prev.pinScope !== next.pinScope ||
      Boolean(prev.prepared) !== Boolean(next.prepared) ||
      prev.bot?.botId !== next.bot?.botId ||
      prev.agentId !== next.agentId
    ) {
      return null
    }
  }

  // Bail out when a removed session leaves surviving children or a newly added session adopts
  // already-existing children, because descendant roots/archived flags would change.
  for (const prev of removed) {
    const prevChildren = prevIndex.byParent.get(prev.id)
    if (!prevChildren) continue
    for (const child of prevChildren) {
      if (child.id in nextById) return null
    }
  }
  for (const next of added) {
    const prevChildren = prevIndex.byParent.get(next.id)
    if (!prevChildren) continue
    for (const child of prevChildren) {
      if (child.id in prevById && child.id in nextById) return null
    }
  }

  const byProject = updateGroupedMap(
    prevIndex.byProject,
    (s) => normalizeProjectPathKey(s.projectPath),
    changes,
  )
  if (!byProject) return null

  const byOwner = updateGroupedMap(
    prevIndex.byOwner,
    (s) => (s.projectOwner ? normalizeProjectPathKey(s.projectOwner) : undefined),
    changes,
  )
  if (!byOwner) return null

  const byParent = updateGroupedMap(prevIndex.byParent, (s) => s.parentId || undefined, changes)
  if (!byParent) return null

  // Invalidate only cached project trees whose project actually has a listed unarchived change.
  // Always detach from `prevIndex.projectTrees` on an affecting change so later lazy fills never
  // leak between `prevIndex` and `nextIndex`.
  let projectTrees = prevIndex.projectTrees
  const invalidateProjectTree = (folderPath: string | undefined) => {
    if (!folderPath) return
    if (projectTrees === prevIndex.projectTrees) projectTrees = new Map(prevIndex.projectTrees)
    projectTrees.delete(normalizeProjectPathKey(folderPath))
  }
  for (const { prev, next } of updated) {
    if (canAffectProjectTree(prev) || canAffectProjectTree(next)) {
      invalidateProjectTree(next.projectPath)
      invalidateProjectTree(next.projectOwner)
    }
  }
  for (const next of added) {
    if (canAffectProjectTree(next)) {
      invalidateProjectTree(next.projectPath)
      invalidateProjectTree(next.projectOwner)
    }
  }
  for (const prev of removed) {
    if (canAffectProjectTree(prev)) {
      invalidateProjectTree(prev.projectPath)
      invalidateProjectTree(prev.projectOwner)
    }
  }

  const scratchByHost = updateGroupedMap(
    prevIndex.scratchByHost,
    (s) => (s.scratch ? hostOfSession(s) : undefined),
    changes,
  )
  if (!scratchByHost) return null

  let scratchTrees = prevIndex.scratchTrees
  let hasListedScratchByHost = prevIndex.hasListedScratchByHost
  const scratchHostsToRecheck = new Set<string | null>()
  const invalidateScratchTree = (hostId: string | null) => {
    if (scratchTrees === prevIndex.scratchTrees) scratchTrees = new Map(prevIndex.scratchTrees)
    scratchTrees.delete(hostId)
  }
  for (const { prev, next } of updated) {
    if (!next.scratch) continue
    const hostId = hostOfSession(next)
    if (canAffectScratchTree(prev) || canAffectScratchTree(next)) {
      invalidateScratchTree(hostId)
    }
    if (listedOrigin(next) && Boolean(prev.archivedAt) !== Boolean(next.archivedAt)) {
      scratchHostsToRecheck.add(hostId)
    }
  }
  for (const next of added) {
    if (!next.scratch) continue
    const hostId = hostOfSession(next)
    if (canAffectScratchTree(next)) {
      invalidateScratchTree(hostId)
      scratchHostsToRecheck.add(hostId)
    }
  }
  for (const prev of removed) {
    if (!prev.scratch) continue
    const hostId = hostOfSession(prev)
    if (canAffectScratchTree(prev)) {
      invalidateScratchTree(hostId)
      scratchHostsToRecheck.add(hostId)
    }
  }
  for (const hostId of scratchHostsToRecheck) {
    const hasNow = (scratchByHost.get(hostId) ?? EMPTY_SUMMARIES).some(
      (item) => listedOrigin(item) && !item.archivedAt,
    )
    if (hasNow !== hasListedScratchByHost.has(hostId)) {
      if (hasListedScratchByHost === prevIndex.hasListedScratchByHost) {
        hasListedScratchByHost = new Set(prevIndex.hasListedScratchByHost)
      }
      if (hasNow) hasListedScratchByHost.add(hostId)
      else hasListedScratchByHost.delete(hostId)
    }
  }

  // Pinned related subtree membership and summary replacements.
  let pinnedIds = prevIndex.pinnedIds
  const ensurePinnedIds = () => {
    if (pinnedIds === prevIndex.pinnedIds) pinnedIds = new Set(prevIndex.pinnedIds)
    return pinnedIds
  }
  const pinnedReplaced = new Map<string, SessionSummary>()
  const pinnedAdded = new Map<string, SessionSummary>()
  const pinnedRemoved = new Set<string>()
  for (const { prev, next } of updated) {
    if (
      Boolean(prev.archivedAt) !== Boolean(next.archivedAt) &&
      (!next.parentId || !nextById[next.parentId]) &&
      isGloballyPinned(next)
    ) {
      const subtreeIds = collectSubtreeIdsFromParentMap(nextById, byParent, next.id)
      if (next.archivedAt != null) {
        for (const id of subtreeIds) {
          if (pinnedIds.has(id)) {
            ensurePinnedIds().delete(id)
            pinnedRemoved.add(id)
          }
        }
      } else {
        for (const id of subtreeIds) {
          const item = nextById[id]
          if (item && !pinnedIds.has(id)) {
            ensurePinnedIds().add(id)
            pinnedAdded.set(id, item)
          }
        }
      }
    }
  }
  for (const prev of removed) {
    if (pinnedIds.has(prev.id)) {
      ensurePinnedIds().delete(prev.id)
      pinnedRemoved.add(prev.id)
    }
  }
  for (const next of added) {
    const root = topRootOf(nextById, next)
    if (isGloballyPinned(root) && !root.archivedAt && !pinnedIds.has(next.id)) {
      ensurePinnedIds().add(next.id)
      pinnedAdded.set(next.id, next)
    }
  }
  for (const { next } of updated) {
    if (pinnedIds.has(next.id) && !pinnedAdded.has(next.id) && !pinnedRemoved.has(next.id)) {
      pinnedReplaced.set(next.id, next)
    }
  }
  const pinnedChanged = pinnedReplaced.size > 0 || pinnedAdded.size > 0 || pinnedRemoved.size > 0
  const pinnedRelated = pinnedChanged
    ? applyListChanges(
        prevIndex.pinnedRelated,
        pinnedReplaced,
        [...pinnedAdded.values()],
        pinnedRemoved,
      )
    : prevIndex.pinnedRelated
  const pinnedTree = pinnedChanged ? undefined : prevIndex.pinnedTree

  // Needs-you chain (sessions needing attention plus their ancestor chains).
  let needsYouIds = prevIndex.needsYouIds
  const ensureNeedsYouIds = () => {
    if (needsYouIds === prevIndex.needsYouIds) needsYouIds = new Set(prevIndex.needsYouIds)
    return needsYouIds
  }
  const needsYouReplaced = new Map<string, SessionSummary>()
  const needsYouAdded = new Map<string, SessionSummary>()
  const needsYouRemoved = new Set<string>()
  const recheckNeedsAncestors = new Set<string>()

  for (const prev of removed) {
    if (needsYouIds.has(prev.id)) {
      ensureNeedsYouIds().delete(prev.id)
      needsYouRemoved.add(prev.id)
      if (prev.parentId && nextById[prev.parentId]) {
        recheckNeedsAncestors.add(prev.parentId)
      }
    }
  }
  const addNeedsYouChain = (start: SessionSummary, isUpdatedSelf: boolean) => {
    const visited = new Set<string>()
    let at: SessionSummary | undefined = start
    while (at && !visited.has(at.id)) {
      visited.add(at.id)
      if (needsYouIds.has(at.id)) {
        if (isUpdatedSelf && at.id === start.id) {
          needsYouReplaced.set(at.id, at)
        }
        // Ancestors of a node already in needsYouIds are already present as well.
        if (at.id !== start.id) break
      } else {
        ensureNeedsYouIds().add(at.id)
        needsYouRemoved.delete(at.id)
        needsYouAdded.set(at.id, at)
      }
      at = at.parentId ? nextById[at.parentId] : undefined
    }
  }
  const needsFlippedOff: SessionSummary[] = []
  for (const { prev, next } of updated) {
    const wasNeeds = needsAttention(prev)
    const isNeeds = needsAttention(next)
    if (!wasNeeds && isNeeds) {
      addNeedsYouChain(next, true)
    } else if (wasNeeds && !isNeeds) {
      needsFlippedOff.push(next)
      recheckNeedsAncestors.add(next.id)
    } else if (needsYouIds.has(next.id)) {
      needsYouReplaced.set(next.id, next)
    }
  }
  for (const next of added) {
    if (needsAttention(next)) {
      addNeedsYouChain(next, false)
    }
  }
  for (const startId of recheckNeedsAncestors) {
    const visited = new Set<string>()
    let at: SessionSummary | undefined = nextById[startId]
    while (at && !visited.has(at.id)) {
      visited.add(at.id)
      if (!needsYouIds.has(at.id)) break
      if (needsAttention(at)) break
      const children = byParent.get(at.id)
      if (children?.some((child) => needsYouIds.has(child.id))) break
      ensureNeedsYouIds().delete(at.id)
      needsYouAdded.delete(at.id)
      needsYouReplaced.delete(at.id)
      if (prevIndex.needsYouIds.has(at.id)) needsYouRemoved.add(at.id)
      at = at.parentId ? nextById[at.parentId] : undefined
    }
  }
  for (const next of needsFlippedOff) {
    if (needsYouIds.has(next.id) && !needsYouAdded.has(next.id)) {
      needsYouReplaced.set(next.id, next)
    }
  }
  const needsYouChanged =
    needsYouReplaced.size > 0 || needsYouAdded.size > 0 || needsYouRemoved.size > 0
  const needsYouRelated = needsYouChanged
    ? applyListChanges(
        prevIndex.needsYouRelated,
        needsYouReplaced,
        [...needsYouAdded.values()],
        needsYouRemoved,
      )
    : prevIndex.needsYouRelated
  const needsYouTree = needsYouChanged ? undefined : prevIndex.needsYouTree

  const waitingResult = updatePredicateList(
    prevIndex.waitingSessions,
    prevIndex.waitingSessionIds,
    isUserWaitingSession,
    changes,
  )

  const runningNowResult = updatePredicateList(
    prevIndex.runningNowSessions,
    prevIndex.runningNowIds,
    isRunningNowCandidate,
    changes,
  )

  // Active Bot sessions grouped by botId.
  let activeBotSessionsByBot = prevIndex.activeBotSessionsByBot
  let activeBotSessionIds = prevIndex.activeBotSessionIds
  const botReplacedByBot = new Map<string, Map<string, SessionSummary>>()
  const botAddedByBot = new Map<string, SessionSummary[]>()
  const botRemovedByBot = new Map<string, Set<string>>()
  const touchedBots = new Set<string>()
  const ensureActiveBotIds = () => {
    if (activeBotSessionIds === prevIndex.activeBotSessionIds) {
      activeBotSessionIds = new Set(prevIndex.activeBotSessionIds)
    }
    return activeBotSessionIds
  }
  for (const { next } of updated) {
    const botId = next.bot?.botId
    if (!botId) continue
    const was = prevIndex.activeBotSessionIds.has(next.id)
    const is = isActiveBotSession(next)
    if (was && is) {
      touchedBots.add(botId)
      let map = botReplacedByBot.get(botId)
      if (!map) botReplacedByBot.set(botId, (map = new Map()))
      map.set(next.id, next)
    } else if (!was && is) {
      touchedBots.add(botId)
      let list = botAddedByBot.get(botId)
      if (!list) botAddedByBot.set(botId, (list = []))
      list.push(next)
      ensureActiveBotIds().add(next.id)
    } else if (was && !is) {
      touchedBots.add(botId)
      let set = botRemovedByBot.get(botId)
      if (!set) botRemovedByBot.set(botId, (set = new Set()))
      set.add(next.id)
      ensureActiveBotIds().delete(next.id)
    }
  }
  for (const next of added) {
    if (!isActiveBotSession(next)) continue
    const botId = next.bot!.botId
    touchedBots.add(botId)
    let list = botAddedByBot.get(botId)
    if (!list) botAddedByBot.set(botId, (list = []))
    list.push(next)
    ensureActiveBotIds().add(next.id)
  }
  for (const prev of removed) {
    if (!prevIndex.activeBotSessionIds.has(prev.id)) continue
    const botId = prev.bot?.botId
    if (!botId) continue
    touchedBots.add(botId)
    let set = botRemovedByBot.get(botId)
    if (!set) botRemovedByBot.set(botId, (set = new Set()))
    set.add(prev.id)
    ensureActiveBotIds().delete(prev.id)
  }
  if (touchedBots.size > 0) {
    activeBotSessionsByBot = new Map(prevIndex.activeBotSessionsByBot)
    for (const botId of touchedBots) {
      const prevList = prevIndex.activeBotSessionsByBot.get(botId) ?? EMPTY_SUMMARIES
      const nextList = applyListChanges(
        prevList,
        botReplacedByBot.get(botId) ?? new Map(),
        botAddedByBot.get(botId) ?? EMPTY_SUMMARIES,
        botRemovedByBot.get(botId) ?? new Set(),
      )
      if (nextList.length === 0) activeBotSessionsByBot.delete(botId)
      else activeBotSessionsByBot.set(botId, nextList)
    }
  }

  // Bot work tree related sessions.
  let botWorkRelatedIds = prevIndex.botWorkRelatedIds
  const ensureBotWorkIds = () => {
    if (botWorkRelatedIds === prevIndex.botWorkRelatedIds) {
      botWorkRelatedIds = new Set(prevIndex.botWorkRelatedIds)
    }
    return botWorkRelatedIds
  }
  const botWorkReplaced = new Map<string, SessionSummary>()
  const botWorkAdded: SessionSummary[] = []
  const botWorkRemoved = new Set<string>()
  for (const { next } of updated) {
    if (prevIndex.botWorkRelatedIds.has(next.id)) {
      botWorkReplaced.set(next.id, next)
    }
  }
  for (const next of added) {
    if (inBotWorkTree(nextById, next)) {
      botWorkAdded.push(next)
      ensureBotWorkIds().add(next.id)
    }
  }
  for (const prev of removed) {
    if (prevIndex.botWorkRelatedIds.has(prev.id)) {
      botWorkRemoved.add(prev.id)
      ensureBotWorkIds().delete(prev.id)
    }
  }
  const botWorkChanged =
    botWorkReplaced.size > 0 || botWorkAdded.length > 0 || botWorkRemoved.size > 0
  const botWorkRelated = botWorkChanged
    ? applyListChanges(prevIndex.botWorkRelated, botWorkReplaced, botWorkAdded, botWorkRemoved)
    : prevIndex.botWorkRelated
  const botWorkTrees = botWorkChanged ? undefined : prevIndex.botWorkTrees

  // Remote persisted sessions (track prior membership so host lazy-archive flips drop stale entries).
  const remotePersistedResult = updatePredicateList(
    prevIndex.remotePersisted,
    prevIndex.remotePersistedIds,
    (s) => isRemotePersistedSummary(s, hostOfSession(s)),
    changes,
  )

  // Running session counts per host.
  const hostBusyDeltas = new Map<string | null, number>()
  const addHostBusyDelta = (hostId: string | null, delta: number) => {
    if (delta === 0) return
    hostBusyDeltas.set(hostId, (hostBusyDeltas.get(hostId) ?? 0) + delta)
  }
  for (const { prev, next } of updated) {
    addHostBusyDelta(
      hostOfSession(next),
      (isHostBusySession(next) ? 1 : 0) - (isHostBusySession(prev) ? 1 : 0),
    )
  }
  for (const next of added) {
    if (isHostBusySession(next)) addHostBusyDelta(hostOfSession(next), 1)
  }
  for (const prev of removed) {
    if (isHostBusySession(prev)) addHostBusyDelta(hostOfSession(prev), -1)
  }
  let runningByHost = prevIndex.runningByHost
  let runningByHostKey = prevIndex.runningByHostKey
  let hostBusyChanged = false
  for (const [hostId, delta] of hostBusyDeltas) {
    if (delta === 0) continue
    if (!hostBusyChanged) {
      runningByHost = new Map(prevIndex.runningByHost)
      hostBusyChanged = true
    }
    const nextCount = Math.max(0, (runningByHost.get(hostId) ?? 0) + delta)
    if (nextCount === 0) runningByHost.delete(hostId)
    else runningByHost.set(hostId, nextCount)
  }
  if (hostBusyChanged) runningByHostKey = formatRunningByHostKey(runningByHost)

  // Active (unarchived) browser session IDs.
  const browserAdded: string[] = []
  const browserAddedSet = new Set<string>()
  const browserRemoved = new Set<string>()
  for (const { prev, next } of updated) {
    if (Boolean(prev.archivedAt) === Boolean(next.archivedAt)) continue
    if (next.parentId && sessionArchived(nextById, next.parentId)) continue
    if (next.archivedAt != null) {
      for (const id of collectSubtreeIdsFromParentMap(nextById, byParent, next.id)) {
        browserRemoved.add(id)
      }
    } else {
      collectUnarchivedSubtreeIds(nextById, byParent, next.id, browserAdded, browserAddedSet)
    }
  }
  for (const next of added) {
    if (!sessionArchived(nextById, next.id) && !browserAddedSet.has(next.id)) {
      browserAddedSet.add(next.id)
      browserAdded.push(next.id)
    }
  }
  for (const prev of removed) {
    if (!sessionArchived(prevById, prev.id)) {
      browserRemoved.add(prev.id)
    }
  }
  let activeBrowserIds = prevIndex.activeBrowserIds
  if (browserRemoved.size > 0 || browserAdded.length > 0) {
    const nextIds: string[] = []
    for (const id of prevIndex.activeBrowserIds) {
      if (!browserRemoved.has(id)) nextIds.push(id)
    }
    for (const id of browserAdded) nextIds.push(id)
    activeBrowserIds = nextIds
  }

  // Activity and overview active roots, plus incremental activity-tree and archived-activity caches.
  const checkActivityRoots = new Set<string>()
  const bucketCheckActivityRoots = new Set<string>()
  const checkOverviewRoots = new Set<string>()
  let anyBucketAffected = added.length > 0 || removed.length > 0
  let archivedProjectActivity = prevIndex.archivedProjectActivity
  let archivedScratchActivity = prevIndex.archivedScratchActivity

  const invalidateArchivedActivity = (summary: SessionSummary) => {
    if (summary.scratch) {
      const hostId = hostOfSession(summary)
      if (archivedScratchActivity === prevIndex.archivedScratchActivity) {
        archivedScratchActivity = new Map(prevIndex.archivedScratchActivity)
      }
      archivedScratchActivity.delete(hostId)
    } else if (archivedProjectActivity === prevIndex.archivedProjectActivity) {
      archivedProjectActivity = new Map()
    }
  }

  for (const { prev, next } of updated) {
    const root = topRootOf(nextById, next)
    const archivedFlipped = Boolean(prev.archivedAt) !== Boolean(next.archivedAt)
    const bucketAffected = archivedFlipped || activityBucketAffected(prev, next)
    if (bucketAffected) anyBucketAffected = true
    if (
      archivedFlipped ||
      next.archivedAt != null ||
      (next.parentId !== null && sessionArchived(nextById, next.id))
    ) {
      invalidateArchivedActivity(next)
    }
    if (!isActivityOrigin(root)) continue
    if (
      prevIndex.activityRoots.has(root.id) ||
      archivedFlipped ||
      (!root.archivedAt && isActivityActiveNode(next))
    ) {
      checkActivityRoots.add(root.id)
      if (bucketAffected) bucketCheckActivityRoots.add(root.id)
    }
    if (
      prevIndex.overviewActiveRoots.has(root.id) ||
      archivedFlipped ||
      (!root.archivedAt && isOverviewActiveNode(next))
    ) {
      checkOverviewRoots.add(root.id)
    }
  }
  for (const next of added) {
    if (next.archivedAt != null || (next.parentId !== null && sessionArchived(nextById, next.id))) {
      invalidateArchivedActivity(next)
    }
    const root = topRootOf(nextById, next)
    if (!isActivityOrigin(root) || root.archivedAt) continue
    if (prevIndex.activityRoots.has(root.id) || isActivityActiveNode(next)) {
      checkActivityRoots.add(root.id)
      bucketCheckActivityRoots.add(root.id)
    }
    if (prevIndex.overviewActiveRoots.has(root.id) || isOverviewActiveNode(next)) {
      checkOverviewRoots.add(root.id)
    }
  }
  for (const prev of removed) {
    if (prev.archivedAt != null || (prev.parentId !== null && sessionArchived(prevById, prev.id))) {
      invalidateArchivedActivity(prev)
    }
    const root = topRootOf(prevById, prev)
    if (prevIndex.activityRoots.has(root.id)) {
      checkActivityRoots.add(root.id)
      bucketCheckActivityRoots.add(root.id)
    }
    if (prevIndex.overviewActiveRoots.has(root.id)) checkOverviewRoots.add(root.id)
  }

  let activityBucketVersion = prevIndex.activityBucketVersion
  if (anyBucketAffected) activityBucketVersion = ++nextActivityBucketVersion
  let activityRoots = prevIndex.activityRoots
  let activityTree = prevIndex.activityTree
  let activityTreePrev = prevIndex.activityTreePrev
  let activityDirtyRoots = prevIndex.activityDirtyRoots
  for (const rootId of checkActivityRoots) {
    const root = nextById[rootId]
    const wasActive = activityRoots.has(rootId)
    let stillActive = wasActive
    if (bucketCheckActivityRoots.has(rootId)) {
      stillActive = Boolean(
        root &&
        !root.archivedAt &&
        isActivityOrigin(root) &&
        subtreeHasMatch(
          nextById,
          byParent,
          rootId,
          (s) => isActivityActiveNode(s) || hasActiveSideChat(asides, s.id),
        ),
      )
      if (stillActive !== wasActive) {
        if (activityRoots === prevIndex.activityRoots) {
          activityRoots = new Set(prevIndex.activityRoots)
        }
        if (stillActive) activityRoots.add(rootId)
        else activityRoots.delete(rootId)
      }
    }
    if (wasActive || stillActive) {
      const baseTree = activityTree ?? activityTreePrev
      if (baseTree) {
        activityTreePrev = baseTree
        if (!activityDirtyRoots || activityDirtyRoots === prevIndex.activityDirtyRoots) {
          activityDirtyRoots = new Set(prevIndex.activityDirtyRoots)
        }
        activityDirtyRoots.add(rootId)
        activityTree = undefined
      }
    }
  }

  let overviewActiveRoots = prevIndex.overviewActiveRoots
  let activeOverviewTree = prevIndex.activeOverviewTree
  for (const rootId of checkOverviewRoots) {
    const root = nextById[rootId]
    const wasActive = overviewActiveRoots.has(rootId)
    const stillActive = Boolean(
      root &&
      !root.archivedAt &&
      isActivityOrigin(root) &&
      subtreeHasMatch(nextById, byParent, rootId, isOverviewActiveNode),
    )
    if (stillActive !== wasActive) {
      if (overviewActiveRoots === prevIndex.overviewActiveRoots) {
        overviewActiveRoots = new Set(prevIndex.overviewActiveRoots)
      }
      if (stillActive) overviewActiveRoots.add(rootId)
      else overviewActiveRoots.delete(rootId)
    }
    if (wasActive || stillActive) activeOverviewTree = undefined
  }

  // Per-host per-harness total and running counts.
  const harnessDeltas = new Map<string | null, Map<HarnessId, { total: number; running: number }>>()
  let runningDeltaTouched = false
  const addHarnessDelta = (
    hostId: string | null,
    harnessId: HarnessId,
    dTotal: number,
    dRunning: number,
  ) => {
    if (dTotal === 0 && dRunning === 0) return
    if (dRunning !== 0) runningDeltaTouched = true
    let hostMap = harnessDeltas.get(hostId)
    if (!hostMap) harnessDeltas.set(hostId, (hostMap = new Map()))
    let delta = hostMap.get(harnessId)
    if (!delta) hostMap.set(harnessId, (delta = { total: 0, running: 0 }))
    delta.total += dTotal
    delta.running += dRunning
  }
  for (const { prev, next } of updated) {
    const dRunning = (isRunningStatus(next.status) ? 1 : 0) - (isRunningStatus(prev.status) ? 1 : 0)
    if (dRunning !== 0) addHarnessDelta(hostOfSession(next), harnessOf(next.agentId), 0, dRunning)
  }
  for (const next of added) {
    addHarnessDelta(
      hostOfSession(next),
      harnessOf(next.agentId),
      1,
      isRunningStatus(next.status) ? 1 : 0,
    )
  }
  for (const prev of removed) {
    addHarnessDelta(
      hostOfSession(prev),
      harnessOf(prev.agentId),
      -1,
      isRunningStatus(prev.status) ? -1 : 0,
    )
  }

  let localHarnessCounts = prevIndex.localHarnessCounts
  let harnessCountsByHost = prevIndex.harnessCountsByHost
  let harnessRunningKey = prevIndex.harnessRunningKey
  if (harnessDeltas.size > 0) {
    for (const [hostId, deltaMap] of harnessDeltas) {
      let hasNonZero = false
      for (const delta of deltaMap.values()) {
        if (delta.total !== 0 || delta.running !== 0) {
          hasNonZero = true
          break
        }
      }
      if (!hasNonZero) continue
      const prevList = prevIndex.harnessCountsByHost.get(hostId) ?? EMPTY_HARNESS_COUNTS
      const merged = new Map<HarnessId, { total: number; running: number }>()
      for (const entry of prevList) {
        merged.set(entry.harnessId, { total: entry.total, running: entry.running })
      }
      for (const [harnessId, delta] of deltaMap) {
        const cur = merged.get(harnessId) ?? { total: 0, running: 0 }
        const total = Math.max(0, cur.total + delta.total)
        const running = Math.max(0, cur.running + delta.running)
        if (total === 0) merged.delete(harnessId)
        else merged.set(harnessId, { total, running })
      }
      if (harnessCountsByHost === prevIndex.harnessCountsByHost) {
        harnessCountsByHost = new Map(prevIndex.harnessCountsByHost)
      }
      if (merged.size === 0) {
        harnessCountsByHost.delete(hostId)
        if (hostId === null) localHarnessCounts = EMPTY_HARNESS_COUNTS
      } else {
        const nextList = [...merged.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([harnessId, { total, running }]) => internHarnessCount(harnessId, total, running))
        harnessCountsByHost.set(hostId, nextList)
        if (hostId === null) localHarnessCounts = nextList
      }
    }
    if (runningDeltaTouched) {
      harnessRunningKey = formatHarnessRunningKey(harnessCountsByHost)
    }
  }

  return {
    byProject,
    byOwner,
    byParent,
    asides: prevIndex.asides,
    scratchByHost,
    hasListedScratchByHost,
    pinnedRelated,
    pinnedIds,
    needsYouRelated,
    needsYouIds,
    waitingSessions: waitingResult.list,
    waitingSessionIds: waitingResult.ids,
    runningNowSessions: runningNowResult.list,
    runningNowIds: runningNowResult.ids,
    activeBotSessionsByBot,
    activeBotSessionIds,
    botWorkRelated,
    botWorkRelatedIds,
    activityRoots,
    overviewActiveRoots,
    runningByHost,
    runningByHostKey,
    activeBrowserIds,
    remotePersisted: remotePersistedResult.list,
    remotePersistedIds: remotePersistedResult.ids,
    localHarnessCounts,
    harnessCountsByHost,
    harnessRunningKey,
    projectTrees,
    scratchTrees,
    pinnedTree,
    needsYouTree,
    botWorkTrees,
    activityTree,
    activityTreePrev,
    activityDirtyRoots,
    activityBucketVersion,
    archivedProjectActivity,
    archivedScratchActivity,
    activeOverviewTree,
  }
}

function applyIndexChanges(
  prevById: Record<string, SessionSummary>,
  nextById: Record<string, SessionSummary>,
  prevIndex: SessionIndex,
  { updated, added, removed }: IndexChanges,
): SessionIndex | null {
  const beside = (s: SessionSummary): boolean => Boolean(s.side)
  // One kept as a session of its own joins every list.
  if (updated.some(({ prev, next }) => beside(prev) !== beside(next))) return null
  const ofKind = (side: boolean): IndexChanges => ({
    updated: updated.filter(({ next }) => beside(next) === side),
    added: added.filter((s) => beside(s) === side),
    removed: removed.filter((s) => beside(s) === side),
  })
  const sideChanges = ofKind(true)
  const asides = updateGroupedMap(prevIndex.asides, (s) => s.parentId || undefined, sideChanges)
  const index = asides && applyListedChanges(prevById, nextById, prevIndex, ofKind(false), asides)
  if (!index) return null
  return applySideIndexUpdate(prevById, nextById, index, asides, sideChanges, {
    hostOfSession,
    isActivityOrigin,
    isActivityActiveNode,
    bumpActivityVersion: () => ++nextActivityBucketVersion,
  })
}

interface PendingSetAllEntry {
  summaries: SessionSummary[]
  clearHydrated: boolean
}

const pendingSetAll = new Map<string | null, PendingSetAllEntry>()
let pendingSetAllScheduled = false

function collectProtectedOpenIds(
  byId: Record<string, SessionSummary>,
  openIds: ReadonlySet<string> | null | undefined,
): Set<string> {
  const protectedIds = new Set<string>()
  if (!openIds || openIds.size === 0) return protectedIds
  for (const openId of openIds) {
    let cursor: SessionSummary | undefined = byId[openId]
    while (cursor && !protectedIds.has(cursor.id)) {
      protectedIds.add(cursor.id)
      cursor = cursor.parentId ? byId[cursor.parentId] : undefined
    }
  }
  return protectedIds
}

const flushingListHosts = new Set<string | null>()
const activeListedRemoteHosts = new Set<string>()
const listFlushListeners = new Set<(hosts: ReadonlySet<string | null>) => void>()
export const flushingSessionListHosts = (): ReadonlySet<string | null> => flushingListHosts
export const listedRemoteSessionHosts = (): ReadonlySet<string> => activeListedRemoteHosts
export const subscribeSessionListFlush = (fn: (hosts: ReadonlySet<string | null>) => void) => {
  listFlushListeners.add(fn)
  return () => void listFlushListeners.delete(fn)
}
export const useSessionsStore = create<SessionsStore>()((set, get) => {
  const flushPendingSetAll = () => {
    if (pendingSetAll.size === 0) return
    const entries = [...pendingSetAll.entries()]
    pendingSetAll.clear()
    pendingSetAllScheduled = false

    const replacedHosts = new Set<string | null>()
    const incomingById = new Map<string, SessionSummary>()
    const openIds = openSessionIdsReader?.() ?? null
    let includesLocal = false

    for (const [hostId, entry] of entries) {
      replacedHosts.add(hostId)
      if (entry.clearHydrated) {
        if (hostId !== null) activeListedRemoteHosts.delete(hostId)
      } else {
        flushingListHosts.add(hostId)
        if (hostId !== null) activeListedRemoteHosts.add(hostId)
      }
      if (hostId === null) includesLocal = true
      for (const summary of entry.summaries) {
        archivedLazyBridge?.notePresent(summary.id)
        const pending = deleting.get(summary.id)
        if (pending) {
          pending.summary = summary
          continue
        }
        incomingById.set(summary.id, listed(summary))
      }
    }

    try {
      set((state) => {
        // Preserve archived sessions currently open in panes (plus their ancestor/family chain) so
        // host reconnects and refreshes do not blank out an open archived session view.
        let keepOpenIds: Set<string> | null = null
        if (openIds && openIds.size > 0) {
          for (const [hostId, entry] of entries) {
            if (entry.clearHydrated) continue
            for (const id of openIds) {
              const existing = state.byId[id]
              if (!existing || hostOfSession(existing) !== hostId) continue
              if (!sessionArchived(state.byId, id)) continue
              keepOpenIds ??= new Set<string>()
              let cursor: SessionSummary | undefined = existing
              while (cursor && !keepOpenIds.has(cursor.id)) {
                keepOpenIds.add(cursor.id)
                cursor = cursor.parentId ? state.byId[cursor.parentId] : undefined
              }
              for (const descendantId of collectSubtreeIds(state.byId, existing.id)) {
                keepOpenIds.add(descendantId)
              }
            }
          }
        }

        const nextById: Record<string, SessionSummary> = {}
        const updated: { prev: SessionSummary; next: SessionSummary }[] = []
        const added: SessionSummary[] = []
        const removed: SessionSummary[] = []

        // The list leaves out side chats, routine runs and task steps; ones already open stay for
        // their view, and their removal comes as a session.removed event.
        for (const key in state.byId) {
          if (!Object.hasOwn(state.byId, key)) continue
          const summary = state.byId[key]!
          const summaryHost = hostOfSession(summary)
          const keepExisting =
            !replacedHosts.has(summaryHost) ||
            summary.side ||
            (summaryHost === null && (summary.origin === 'routine' || summary.origin === 'task')) ||
            (keepOpenIds !== null && keepOpenIds.has(summary.id))
          if (incomingById.has(summary.id)) continue
          if (keepExisting) {
            nextById[key] = summary
          } else {
            removed.push(summary)
          }
        }

        for (const [id, summary] of incomingById) {
          const prev = state.byId[id]
          if (!prev) {
            nextById[id] = summary
            added.push(summary)
          } else if (sameSummary(prev, summary)) {
            nextById[id] = prev
          } else {
            nextById[id] = summary
            updated.push({ prev, next: summary })
          }
        }

        if (updated.length === 0 && added.length === 0 && removed.length === 0) {
          if (!includesLocal || (state.loaded && state.error === null)) return state
          return { loaded: true, error: null }
        }

        const prevIndex = sessionIndexes.get(state.byId)
        if (prevIndex) {
          const nextIndex = applyIndexChanges(state.byId, nextById, prevIndex, {
            updated,
            added,
            removed,
          })
          if (nextIndex) sessionIndexes.set(nextById, nextIndex)
        }

        return {
          byId: nextById,
          loaded: includesLocal ? true : state.loaded,
          error: includesLocal ? null : state.error,
        }
      })
      if (flushingListHosts.size > 0) {
        for (const fn of [...listFlushListeners]) fn(flushingListHosts)
      }
    } finally {
      flushingListHosts.clear()
    }
  }

  const evictArchivedSubtrees = (sessionIds: readonly string[]) => {
    if (sessionIds.length === 0) return
    flushPendingSetAll()
    const current = get().byId
    const present = sessionIds.filter((id) => id in current)
    if (present.length === 0) return
    const protectedIds = collectProtectedOpenIds(current, openSessionIdsReader?.())
    const evictSet = new Set<string>()
    for (const sessionId of present) {
      for (const id of collectSubtreeIds(current, sessionId)) {
        if (!protectedIds.has(id)) evictSet.add(id)
      }
    }
    if (evictSet.size === 0) return
    for (const id of evictSet) {
      const summary = current[id]
      if (summary) recordEvictedArchivedActivity(summary)
      cancelPendingSummary(id)
    }
    set((state) => {
      let byId: Record<string, SessionSummary> | null = null
      let regeneratingTitles: Record<string, true> | null = null
      const removed: SessionSummary[] = []
      for (const id of evictSet) {
        const prev = state.byId[id]
        if (prev) {
          byId ??= { ...state.byId }
          delete byId[id]
          removed.push(prev)
        }
        if (id in state.regeneratingTitles) {
          regeneratingTitles ??= { ...state.regeneratingTitles }
          delete regeneratingTitles[id]
        }
      }
      if (!byId && !regeneratingTitles) return state
      if (byId) {
        const prevIndex = sessionIndexes.get(state.byId)
        if (prevIndex) {
          const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
            updated: [],
            added: [],
            removed,
          })
          if (nextIndex) sessionIndexes.set(byId, nextIndex)
        }
      }
      return {
        ...(byId ? { byId } : {}),
        ...(regeneratingTitles ? { regeneratingTitles } : {}),
      }
    })
  }

  return {
    byId: {},
    regeneratingTitles: {},
    loaded: false,
    error: null,
    setAll(summaries, hostId = null, options) {
      // Cancel pending batched summaries for this host so stale events do not overwrite the refresh.
      cancelPendingSummariesWhere((summary) => hostOfSession(summary) === hostId)
      const prevEntry = pendingSetAll.get(hostId)
      pendingSetAll.set(hostId, {
        summaries,
        clearHydrated: Boolean(prevEntry?.clearHydrated || options?.clearHydrated),
      })
      if (!pendingSetAllScheduled) {
        pendingSetAllScheduled = true
        queueMicrotask(flushPendingSetAll)
      }
    },
    upsert(summary, options) {
      get().upsertMany([summary], options)
    },
    upsertMany(summaries, options) {
      if (summaries.length === 0) return
      flushPendingSetAll()
      const hydrated = options?.hydrated === true
      const eligible: SessionSummary[] = []
      for (const summary of summaries) {
        archivedLazyBridge?.notePresent(summary.id)
        const pending = deleting.get(summary.id)
        if (pending) {
          pending.summary = summary
          continue
        }
        eligible.push(summary)
      }
      if (eligible.length === 0) return
      const openIds = hydrated ? null : openSessionIdsReader?.()
      const toEvict: string[] = []
      const statsHosts = new Set<string | null>()
      set((state) => {
        let byId: Record<string, SessionSummary> | null = null
        const touchedIds = new Set<string>()
        for (const summary of eligible) {
          const curById = byId ?? state.byId
          const next = listed(summary)
          const prev = curById[summary.id]
          const summaryHost = hostOfSession(next)
          const lazyHost = !hydrated && archivedLazyBridge?.hostSupportsLazy(summaryHost) === true
          if (lazyHost && next.archivedAt !== null && !archiving.has(next.id)) {
            statsHosts.add(summaryHost)
            const isOpen = openIds?.has(next.id) === true
            if (!prev && !isOpen) {
              // Do not pollute `byId` with live updates for non-open archived sessions.
              continue
            }
            if (!isOpen || (prev && !prev.archivedAt && !next.autoArchived)) {
              toEvict.push(next.id)
            }
          } else if (lazyHost && next.archivedAt === null && (!prev || prev.archivedAt !== null)) {
            statsHosts.add(summaryHost)
          }
          if (prev && sameSummary(prev, next)) continue
          byId ??= { ...state.byId }
          byId[summary.id] = next
          touchedIds.add(summary.id)
        }
        if (!byId || touchedIds.size === 0) return state
        const updated: { prev: SessionSummary; next: SessionSummary }[] = []
        const added: SessionSummary[] = []
        for (const id of touchedIds) {
          const orig = state.byId[id]
          const final = byId[id]!
          if (!orig) {
            added.push(final)
          } else if (sameSummary(orig, final)) {
            byId[id] = orig
          } else {
            updated.push({ prev: orig, next: final })
          }
        }
        if (updated.length === 0 && added.length === 0) return state
        const prevIndex = sessionIndexes.get(state.byId)
        if (prevIndex) {
          const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
            updated,
            added,
            removed: [],
          })
          if (nextIndex) sessionIndexes.set(byId, nextIndex)
        }
        return { byId }
      })
      if (toEvict.length > 0) {
        const liveOpenIds = openSessionIdsReader?.()
        const evictable = toEvict.filter((id) => !archiving.has(id) && !liveOpenIds?.has(id))
        if (evictable.length > 0) evictArchivedSubtrees(evictable)
      }
      for (const hostId of statsHosts) {
        archivedLazyBridge?.scheduleStatsRefresh(hostId)
      }
    },
    evictArchivedSubtree(sessionId) {
      evictArchivedSubtrees([sessionId])
    },
    remove(sessionId) {
      flushPendingSetAll()
      cancelPendingSummary(sessionId)
      deleting.delete(sessionId)
      set((state) => {
        const prev = state.byId[sessionId]
        const hasRegenerating = sessionId in state.regeneratingTitles
        if (!prev && !hasRegenerating) return state
        const next: Partial<SessionsStore> = {}
        if (prev) {
          const byId = { ...state.byId }
          delete byId[sessionId]
          const prevIndex = sessionIndexes.get(state.byId)
          if (prevIndex) {
            const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
              updated: [],
              added: [],
              removed: [prev],
            })
            if (nextIndex) sessionIndexes.set(byId, nextIndex)
          }
          next.byId = byId
        }
        if (hasRegenerating) {
          const regeneratingTitles = { ...state.regeneratingTitles }
          delete regeneratingTitles[sessionId]
          next.regeneratingTitles = regeneratingTitles
        }
        return next
      })
    },
    setRegeneratingTitle(sessionId, active) {
      set((state) => {
        const current = Boolean(state.regeneratingTitles[sessionId])
        if (current === active) return state
        const regeneratingTitles = { ...state.regeneratingTitles }
        if (active) regeneratingTitles[sessionId] = true
        else delete regeneratingTitles[sessionId]
        return { regeneratingTitles }
      })
    },
    async refresh() {
      try {
        if (archivedLazyBridge) {
          await archivedLazyBridge.refreshLocal()
          return
        }
        const summaries = await host('sessions.list', {})
        useSessionsStore.getState().setAll(summaries)
      } catch (error) {
        set({ error: errorMessage(error) })
        throw error
      }
    },
    archiveNow(sessionId, leave = []) {
      const settle = get().archiveMany([{ sessionId, leaving: leave }])
      return (archived) => settle([{ sessionId, archived }])
    },
    archiveMany(entries) {
      if (entries.length === 0) return () => {}
      flushPendingSetAll()
      const at = Date.now()
      const snapshot = get().byId
      const records = new Map<
        string,
        { targetParent: string | null; parents: Map<string, string> }
      >()

      for (const entry of entries) {
        const { sessionId, leaving: leave = [] } = entry
        cancelPendingSummary(sessionId)
        for (const id of leave) cancelPendingSummary(id)
        archiving.set(sessionId, at)
        const targetParent = snapshot[sessionId]?.parentId ?? null
        const parents = new Map<string, string>()
        for (const id of leave) {
          const parentId = snapshot[id]?.parentId
          if (!parentId) continue
          parents.set(id, parentId)
          leaving.set(id, { at, parentId, targetParent, reported: parentId })
        }
        records.set(sessionId, { targetParent, parents })
      }

      // Apply all optimistic archive marks and reparents in one commit.
      set((state) => {
        let byId: Record<string, SessionSummary> | null = null
        const touchedIds = new Set<string>()
        for (const [sessionId, record] of records) {
          const curById = byId ?? state.byId
          const summary = curById[sessionId]
          if (summary && summary.archivedAt === null) {
            byId ??= { ...state.byId }
            byId[sessionId] = { ...summary, archivedAt: at }
            touchedIds.add(sessionId)
          }
          for (const [id, parentId] of record.parents) {
            const child = (byId ?? state.byId)[id]
            if (child && parentId && child.parentId !== record.targetParent) {
              byId ??= { ...state.byId }
              byId[id] = { ...child, parentId: record.targetParent }
              touchedIds.add(id)
            }
          }
        }
        if (!byId || touchedIds.size === 0) return state
        const updated: { prev: SessionSummary; next: SessionSummary }[] = []
        for (const id of touchedIds) {
          const orig = state.byId[id]
          const final = byId[id]
          if (orig && final && orig !== final) updated.push({ prev: orig, next: final })
        }
        if (updated.length === 0) return state
        const prevIndex = sessionIndexes.get(state.byId)
        if (prevIndex) {
          const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
            updated,
            added: [],
            removed: [],
          })
          if (nextIndex) sessionIndexes.set(byId, nextIndex)
        }
        return { byId }
      })

      return (results) => {
        if (results.length === 0) return
        flushPendingSetAll()
        const rollbackIds = new Set<string>()
        const reparentBack = new Map<string, string>()
        const succeededIds: string[] = []

        for (const { sessionId, archived } of results) {
          const record = records.get(sessionId)
          if (!record || archiving.get(sessionId) !== at) continue
          archiving.delete(sessionId)
          // A host from before archiving alone archives the whole tree, and says nothing of the
          // sub-sessions, which go back under the session.
          for (const [id, parentId] of record.parents) {
            const left = leaving.get(id)
            if (left?.at !== at) continue
            leaving.delete(id)
            if (!archived || left.reported !== left.targetParent) {
              reparentBack.set(id, parentId)
            }
          }
          if (!archived) rollbackIds.add(sessionId)
          else succeededIds.push(sessionId)
        }

        const current = get().byId
        const openIds = openSessionIdsReader?.()
        const statsHosts = new Set<string | null>()
        const lazyEvictRoots: string[] = []
        for (const sessionId of succeededIds) {
          const summary = current[sessionId]
          const summaryHost = summary ? hostOfSession(summary) : null
          if (summary && archivedLazyBridge?.hostSupportsLazy(summaryHost)) {
            statsHosts.add(summaryHost)
            if (!openIds?.has(sessionId)) lazyEvictRoots.push(sessionId)
          }
        }

        const evictSet = new Set<string>()
        if (lazyEvictRoots.length > 0) {
          const protectedIds = collectProtectedOpenIds(current, openIds)
          for (const sessionId of lazyEvictRoots) {
            for (const id of collectSubtreeIds(current, sessionId)) {
              if (!protectedIds.has(id)) evictSet.add(id)
            }
          }
          for (const id of evictSet) {
            const summary = current[id]
            if (summary) recordEvictedArchivedActivity(summary)
            cancelPendingSummary(id)
          }
        }

        if (rollbackIds.size > 0 || reparentBack.size > 0 || evictSet.size > 0) {
          set((state) => {
            let byId: Record<string, SessionSummary> | null = null
            let regeneratingTitles: Record<string, true> | null = null
            const touchedUpdated = new Set<string>()
            const removed: SessionSummary[] = []

            for (const id of rollbackIds) {
              const summary = (byId ?? state.byId)[id]
              if (summary && summary.archivedAt === at) {
                byId ??= { ...state.byId }
                byId[id] = { ...summary, archivedAt: null }
                touchedUpdated.add(id)
              }
            }
            for (const [id, parentId] of reparentBack) {
              const summary = (byId ?? state.byId)[id]
              if (summary && summary.parentId !== parentId) {
                byId ??= { ...state.byId }
                byId[id] = { ...summary, parentId }
                touchedUpdated.add(id)
              }
            }
            for (const id of evictSet) {
              const orig = state.byId[id]
              if (orig) {
                byId ??= { ...state.byId }
                delete byId[id]
                touchedUpdated.delete(id)
                removed.push(orig)
              }
              if (id in state.regeneratingTitles) {
                regeneratingTitles ??= { ...state.regeneratingTitles }
                delete regeneratingTitles[id]
              }
            }
            if (!byId && !regeneratingTitles) return state
            if (byId) {
              const updated: { prev: SessionSummary; next: SessionSummary }[] = []
              for (const id of touchedUpdated) {
                const orig = state.byId[id]
                const final = byId[id]
                if (orig && final && orig !== final) updated.push({ prev: orig, next: final })
              }
              if (updated.length === 0 && removed.length === 0) {
                return regeneratingTitles ? { regeneratingTitles } : state
              }
              const prevIndex = sessionIndexes.get(state.byId)
              if (prevIndex) {
                const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
                  updated,
                  added: [],
                  removed,
                })
                if (nextIndex) sessionIndexes.set(byId, nextIndex)
              }
            }
            return {
              ...(byId ? { byId } : {}),
              ...(regeneratingTitles ? { regeneratingTitles } : {}),
            }
          })
        }

        for (const hostId of statsHosts) {
          archivedLazyBridge?.scheduleStatsRefresh(hostId)
        }
      }
    },
    deleteNow(sessionId) {
      flushPendingSetAll()
      const current = get().byId
      const ids = collectSubtreeIds(current, sessionId)
      for (const id of ids) cancelPendingSummary(id)
      if (ids.length === 0) return () => {}
      const token = Symbol('deleteNow')
      for (const id of ids) {
        const summary = current[id]
        if (summary) deleting.set(id, { token, summary })
      }
      set((state) => {
        let byId: Record<string, SessionSummary> | null = null
        const removed: SessionSummary[] = []
        for (const id of ids) {
          const prev = state.byId[id]
          if (prev) {
            byId ??= { ...state.byId }
            delete byId[id]
            removed.push(prev)
          }
        }
        if (!byId) return state
        const prevIndex = sessionIndexes.get(state.byId)
        if (prevIndex) {
          const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
            updated: [],
            added: [],
            removed,
          })
          if (nextIndex) sessionIndexes.set(byId, nextIndex)
        }
        return { byId }
      })
      return (deleted) => {
        const restored: SessionSummary[] = []
        for (const id of ids) {
          const entry = deleting.get(id)
          if (entry?.token !== token) continue
          deleting.delete(id)
          if (!deleted) restored.push(entry.summary)
        }
        if (restored.length === 0) return
        flushPendingSetAll()
        set((state) => {
          let byId: Record<string, SessionSummary> | null = null
          const added: SessionSummary[] = []
          for (const summary of restored) {
            if (summary.id in (byId ?? state.byId)) continue
            const next = listed(summary)
            byId ??= { ...state.byId }
            byId[summary.id] = next
            added.push(next)
          }
          if (!byId) return state
          const prevIndex = sessionIndexes.get(state.byId)
          if (prevIndex) {
            const nextIndex = applyIndexChanges(state.byId, byId, prevIndex, {
              updated: [],
              added,
              removed: [],
            })
            if (nextIndex) sessionIndexes.set(byId, nextIndex)
          }
          return { byId }
        })
      }
    },
  }
})

registerSummaryFrameHandlers(
  (summaries) => useSessionsStore.getState().upsertMany(summaries),
  (id) => useSessionsStore.getState().byId[id],
)

/** Whether the session's menu offers to mark it read: it is unread, or marked so under a failure. */
export function isMarkedUnread(
  summary: Pick<SessionSummary, 'attention' | 'manualUnread'>,
): boolean {
  return summary.attention === 'unread' || summary.manualUnread === true
}

/** `summary` with the user's unread mark set or taken back; a wait or a failure still shows first. */
function withUnreadMark(summary: SessionSummary, unread: boolean): SessionSummary {
  const next = { ...summary }
  if (unread) {
    next.manualUnread = true
    if (next.attention === 'none') next.attention = 'unread'
  } else {
    delete next.manualUnread
    if (next.attention === 'unread') next.attention = 'none'
  }
  return next
}

/**
 * Shows sessions the user just opened as read at once. The host takes back the marks itself, by the
 * `opened` of `sessions.show`, and like it this keeps one that a wait or a failure hides.
 */
export function clearOpenedMarks(sessionIds: readonly string[]): void {
  const { byId, upsert } = useSessionsStore.getState()
  for (const id of sessionIds) {
    const summary = byId[id]
    if (summary?.manualUnread && summary.attention === 'unread') {
      upsert(withUnreadMark(summary, false))
    }
  }
}

/**
 * Updates a session's unread mark optimistically in the local store and persists the change
 * through its owning host, rolling back only if the host request fails while the optimistic value
 * still stands.
 */
export async function markSessionUnread(sessionId: string, unread: boolean): Promise<void> {
  cancelPendingSummary(sessionId)
  const prev = useSessionsStore.getState().byId[sessionId]
  const next = prev && isMarkedUnread(prev) !== unread ? withUnreadMark(prev, unread) : null
  if (next) useSessionsStore.getState().upsert(next)
  try {
    await host('sessions.markUnread', { sessionId, unread })
  } catch (error) {
    const current = useSessionsStore.getState().byId[sessionId]
    if (prev && next && current && current.attention === next.attention) {
      const restored = { ...current, attention: prev.attention }
      delete restored.manualUnread
      if (prev.manualUnread) restored.manualUnread = true
      useSessionsStore.getState().upsert(restored)
    }
    throw error
  }
}

/** Marks multiple sessions as read in parallel, committing optimistic updates and rollbacks in batches. */
export async function markSessionsRead(sessionIds: readonly string[]): Promise<void> {
  const unique = [...new Set(sessionIds)]
  if (unique.length === 0) return
  for (const sessionId of unique) cancelPendingSummary(sessionId)
  const { byId } = useSessionsStore.getState()
  const optimisticUpdates: SessionSummary[] = []
  const optimisticPrev = new Map<string, SessionSummary>()
  for (const sessionId of unique) {
    const prev = byId[sessionId]
    if (prev && prev.attention === 'unread') {
      optimisticPrev.set(sessionId, prev)
      optimisticUpdates.push(withUnreadMark(prev, false))
    }
  }
  if (optimisticUpdates.length > 0) {
    useSessionsStore.getState().upsertMany(optimisticUpdates)
  }
  const results = await Promise.allSettled(
    unique.map((sessionId) => host('sessions.markUnread', { sessionId, unread: false })),
  )
  const rollbacks: SessionSummary[] = []
  const latestById = useSessionsStore.getState().byId
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return
    const sessionId = unique[index]!
    const prev = optimisticPrev.get(sessionId)
    if (!prev) return
    const current = latestById[sessionId]
    if (current && current.attention === 'none') {
      rollbacks.push({
        ...current,
        attention: prev.attention,
        ...(prev.manualUnread ? { manualUnread: true as const } : {}),
      })
    }
  })
  if (rollbacks.length > 0) {
    useSessionsStore.getState().upsertMany(rollbacks)
  }
}

/**
 * Dismisses a session's persisted interrupted-by-restart marker optimistically and persists the
 * dismissal through its owning host, rolling back only if the request fails while the optimistic
 * dismissal still stands.
 */
export async function dismissInterruptedSession(sessionId: string): Promise<void> {
  cancelPendingSummary(sessionId)
  const prev = useSessionsStore.getState().byId[sessionId]
  const prevInterrupted = prev?.interrupted ?? null
  if (prev && prevInterrupted) {
    const next = { ...prev }
    delete next.interrupted
    useSessionsStore.getState().upsert(next)
  }
  try {
    await host('sessions.dismissInterrupted', { sessionId })
  } catch (error) {
    if (prevInterrupted) {
      const current = useSessionsStore.getState().byId[sessionId]
      if (current && !current.interrupted) {
        useSessionsStore.getState().upsert({ ...current, interrupted: prevInterrupted })
      }
    }
    throw error
  }
}

/** Dismisses multiple interrupted sessions in parallel, committing optimistic updates and rollbacks in batches. */
export async function dismissInterruptedSessions(sessionIds: readonly string[]): Promise<void> {
  const unique = [...new Set(sessionIds)]
  if (unique.length === 0) return
  for (const sessionId of unique) cancelPendingSummary(sessionId)
  const { byId } = useSessionsStore.getState()
  const optimisticUpdates: SessionSummary[] = []
  const optimisticInterrupted = new Map<string, NonNullable<SessionSummary['interrupted']>>()
  for (const sessionId of unique) {
    const prev = byId[sessionId]
    if (prev?.interrupted) {
      optimisticInterrupted.set(sessionId, prev.interrupted)
      const next = { ...prev }
      delete next.interrupted
      optimisticUpdates.push(next)
    }
  }
  if (optimisticUpdates.length > 0) {
    useSessionsStore.getState().upsertMany(optimisticUpdates)
  }
  const results = await Promise.allSettled(
    unique.map((sessionId) => host('sessions.dismissInterrupted', { sessionId })),
  )
  const rollbacks: SessionSummary[] = []
  const latestById = useSessionsStore.getState().byId
  results.forEach((result, index) => {
    if (result.status !== 'rejected') return
    const sessionId = unique[index]!
    const prevInterrupted = optimisticInterrupted.get(sessionId)
    if (!prevInterrupted) return
    const current = latestById[sessionId]
    if (current && !current.interrupted) {
      rollbacks.push({ ...current, interrupted: prevInterrupted })
    }
  })
  if (rollbacks.length > 0) {
    useSessionsStore.getState().upsertMany(rollbacks)
  }
}

/** Explicitly resumes an interrupted session on its owning host via a one-click user action. */
export async function resumeInterruptedSession(sessionId: string): Promise<{ resumed: boolean }> {
  return await host('sessions.resumeInterrupted', { sessionId })
}

/** Whether a folder is the scratch folder of a session started with No project. */
export function isScratchFolder(byId: Record<string, SessionSummary>, path: string): boolean {
  const list = indexOf(byId).byProject.get(normalizeProjectPathKey(path))
  return list ? list.length > 0 && list.every((s) => s.scratch) : false
}

export interface SessionNode {
  summary: SessionSummary
  /**
   * The sub-sessions the user started, one level deep: a sub-session's own sub-sessions list here
   * too, by when they were created.
   */
  children: SessionNode[]
  /** The agent's sub-agents of this session, theirs included, shown as a badge, not as rows. */
  subagents: SessionSummary[]
  /** Unarchived side chats of this session (never shown as rows; used to aggregate row status). */
  sides?: readonly SessionSummary[]
  /** Pending permission requests here, in its sub-agents and in its sub-sessions. */
  permissionCount: number
  /** Whether this session or one of its sub-sessions is running; sub-agents run on its badge. */
  running: boolean
  /** The same two for the row alone, with its sub-agents' requests but not its sub-sessions'. */
  own: { permissionCount: number; running: boolean }
  /** When this session or anything under it was last active, which "Last active" sorts by. */
  latestAt: number
}

const byLatest = (a: SessionNode, b: SessionNode): number => b.latestAt - a.latestAt

/** The host a session is on, null being this computer. */
export function hostOfSession(
  summary: Pick<SessionSummary, 'projectPath'> & { id?: string },
): string | null {
  return (summary.id ? hostOfSessionKey(summary.id) : null) ?? hostOfPath(summary.projectPath)
}

/**
 * The project's sessions as a tree, newest first, with attention summed up from descendants;
 * null for the sessions started with No project on `hostId`, across their scratch folders. Pinned
 * and archived sessions are listed elsewhere, with their sub-sessions. Routine runs keep their own
 * lists.
 */
export function sessionTree(
  byId: Record<string, SessionSummary>,
  projectPath: string | null,
  hostId: string | null = null,
  shownBotIds?: ReadonlySet<string>,
): SessionNode[] {
  const index = indexOf(byId)
  if (projectPath === null) {
    let cached = index.scratchTrees.get(hostId)
    if (!cached) {
      cached = buildTree(
        byId,
        index.scratchByHost.get(hostId) ?? EMPTY_SUMMARIES,
        (s) => listedOrigin(s) && s.scratch && hostOfSession(s) === hostId,
        (s) => !isGloballyPinned(s) && !s.archivedAt,
        index.asides,
      ).sort(byLatest)
      index.scratchTrees.set(hostId, cached)
    }
    return cached
  }
  const projectKey = normalizeProjectPathKey(projectPath)
  if (!shownBotIds || shownBotIds.size === 0) {
    let cached = index.projectTrees.get(projectKey)
    if (!cached) {
      cached = buildTree(
        byId,
        index.byProject.get(projectKey) ?? EMPTY_SUMMARIES,
        (s) =>
          projectListedSession(s) &&
          !s.scratch &&
          normalizeProjectPathKey(s.projectPath) === projectKey,
        (s) => !isGloballyPinned(s) && !s.archivedAt,
        index.asides,
      ).sort(byLatest)
      index.projectTrees.set(projectKey, cached)
    }
    return cached
  }
  return buildTree(
    byId,
    index.byProject.get(projectKey) ?? EMPTY_SUMMARIES,
    (s) =>
      projectListedSession(s, shownBotIds) &&
      !s.scratch &&
      normalizeProjectPathKey(s.projectPath) === projectKey,
    (s) => !isGloballyPinned(s) && !s.archivedAt,
    index.asides,
  ).sort(byLatest)
}

/**
 * Session tree for a sidebar project group, combining its primary folder, additional source
 * folders not owned by another project, and historical sessions owned by it whose secondary
 * folder was later removed.
 */
export function projectSessionTree(
  byId: Record<string, SessionSummary>,
  project: Project,
  allProjects?: readonly Project[],
  shownBotIds?: ReadonlySet<string>,
): SessionNode[] {
  const index = indexOf(byId)
  const folders = projectFolders(project)
  const primaryKey = normalizeProjectPathKey(project.path)
  const owned = index.byOwner.get(primaryKey)
  const guests = index.byProject.get(primaryKey)?.some((s) => s.projectOwner)
  if (folders.length === 1 && (!owned || owned.length === 0) && !guests) {
    return sessionTree(byId, project.path, null, shownBotIds)
  }
  const candidates = projectGroupSummaries(byId, project, null, allProjects)
  return buildTree(
    byId,
    candidates,
    (s) =>
      projectListedSession(s, shownBotIds) &&
      !s.scratch &&
      sessionBelongsToProject(s, project, allProjects),
    (s) => !isGloballyPinned(s) && !s.archivedAt,
    index.asides,
  ).sort(byLatest)
}

/**
 * A sidebar group's tree from its own sessions, `projectGroupSummaries`' list: what
 * `projectSessionTree` or `sessionTree` give for a record of just those sessions, without indexing
 * them first, since that list changes with every update of one of them.
 */
export function groupSessionTree(
  summaries: readonly SessionSummary[],
  project: Project | null,
  hostId: string | null,
  allProjects?: readonly Project[],
  shownBotIds?: readonly string[] | ReadonlySet<string>,
  sideChats?: readonly SessionSummary[],
): SessionNode[] {
  const shownSet =
    shownBotIds instanceof Set || shownBotIds === undefined ? shownBotIds : new Set(shownBotIds)
  if (
    project &&
    (projectFolders(project).length !== 1 || summaries.some((s) => s.projectOwner !== undefined))
  ) {
    const combined = sideChats && sideChats.length > 0 ? [...summaries, ...sideChats] : summaries
    return projectSessionTree(
      Object.fromEntries(combined.map((s) => [s.id, s])),
      project,
      allProjects,
      shownSet,
    )
  }
  const ids = new Set(summaries.map((s) => s.id))
  const path = project?.path ?? null
  const projectKey = path === null ? null : normalizeProjectPathKey(path)
  return buildTree(
    ids,
    summaries,
    projectKey === null
      ? (s) => listedOrigin(s) && s.scratch && hostOfSession(s) === hostId
      : (s) =>
          projectListedSession(s, shownSet) &&
          !s.scratch &&
          normalizeProjectPathKey(s.projectPath) === projectKey,
    (s) => !isGloballyPinned(s) && !s.archivedAt,
    groupSideChatsByParent(sideChats),
  ).sort(byLatest)
}

/** The globally pinned sessions across the projects as trees, in the order they were pinned. */
export function pinnedTree(byId: Record<string, SessionSummary>): SessionNode[] {
  const index = indexOf(byId)
  index.pinnedTree ??= buildTree(
    byId,
    index.pinnedRelated,
    (s) => listedOrigin(s),
    (s) => isGloballyPinned(s) && !s.archivedAt,
    index.asides,
  ).sort((a, b) => (a.summary.pinnedAt ?? 0) - (b.summary.pinnedAt ?? 0))
  return index.pinnedTree
}

/**
 * The sessions on any host that wait for a permission answer, here or in a sub-session, or that
 * failed: the top-level ones, the latest first. They stay listed in their projects as well.
 */
export function needsYouTree(byId: Record<string, SessionSummary>): SessionNode[] {
  const index = indexOf(byId)
  index.needsYouTree ??= buildTree(
    byId,
    index.needsYouRelated,
    (s) => listedOrigin(s) || s.origin === 'bot_work' || s.origin === 'bot_main',
    (s) => !s.archivedAt,
  )
    .filter((node) => {
      // Bot work session permissions are handled by the Bot or escalated into its main chat, so
      // only escalated main chats (and failed work sessions) surface in Needs you.
      if (node.summary.origin === 'bot_work') return node.summary.attention === 'error'
      return node.permissionCount > 0 || node.summary.attention === 'error'
    })
    // The row stands for the whole tree, so it shows what its sub-sessions wait for as its own.
    .map((node) => ({
      ...node,
      children: [],
      own: { permissionCount: node.permissionCount, running: node.running },
    }))
    .sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
  return index.needsYouTree
}

/** Monotonic version that advances only when a session's activity bucket or membership can change. */
export function activityBucketVersion(byId: Record<string, SessionSummary>): number {
  return indexOf(byId).activityBucketVersion
}

function buildActivityRootNode(
  byId: Record<string, SessionSummary>,
  byParent: ReadonlyMap<string, SessionSummary[]>,
  asides: ReadonlyMap<string, SessionSummary[]>,
  rootId: string,
  prevNode?: SessionNode,
): SessionNode | null {
  const rootSummary = byId[rootId]
  if (
    !rootSummary ||
    !isActivityOrigin(rootSummary) ||
    rootSummary.archivedAt ||
    rootSummary.origin === 'subagent' ||
    (rootSummary.parentId && byId[rootSummary.parentId])
  ) {
    return null
  }
  const directChildren = byParent.get(rootId)
  if (!directChildren || directChildren.length === 0) {
    const own = {
      permissionCount: rootSummary.permissionCount,
      running: isActive(rootSummary),
    }
    const sides = unarchivedSidesFor(asides, rootId)
    const built: SessionNode = {
      summary: rootSummary,
      children: [],
      subagents: [],
      ...(sides.length > 0 ? { sides } : {}),
      permissionCount: own.permissionCount,
      running: own.running,
      own,
      latestAt: rootSummary.updatedAt,
    }
    return prevNode && sameNode(prevNode, built) ? prevNode : built
  }
  const candidates = collectSubtrees(byId, byParent, new Set([rootId]))
  const nodes = buildTree(
    byId,
    candidates,
    (s) => isActivityOrigin(s),
    (s) => !s.archivedAt,
    asides,
  )
  const built = nodes.find((node) => node.summary.id === rootId) ?? null
  if (!built) return null
  if (!prevNode) return built
  if (sameNode(prevNode, built)) return prevNode
  if (prevNode.children.length > 0 && built.children.length > 0) {
    built.children = keepSameNodes(prevNode.children, built.children)
  }
  return built
}

/** 仅针对当前处于活跃/待办/未读状态的非归档会话子树（含 Bot 对话与 Bot 工作会话）建树，避免每次更新全表扫描。 */
export function activeActivityTree(byId: Record<string, SessionSummary>): readonly SessionNode[] {
  const index = indexOf(byId)
  if (index.activityTree) return index.activityTree
  if (
    index.activityTreePrev &&
    index.activityDirtyRoots &&
    index.activityDirtyRoots.size < index.activityRoots.size
  ) {
    const dirty = index.activityDirtyRoots
    const next: SessionNode[] = []
    const seen = new Set<string>()
    for (const prevNode of index.activityTreePrev) {
      const id = prevNode.summary.id
      if (!index.activityRoots.has(id)) continue
      seen.add(id)
      if (!dirty.has(id)) {
        next.push(prevNode)
      } else {
        const rebuilt = buildActivityRootNode(byId, index.byParent, index.asides, id, prevNode)
        if (rebuilt) next.push(rebuilt)
      }
    }
    for (const rootId of dirty) {
      if (seen.has(rootId) || !index.activityRoots.has(rootId)) continue
      const rebuilt = buildActivityRootNode(byId, index.byParent, index.asides, rootId)
      if (rebuilt) next.push(rebuilt)
    }
    index.activityTree = next
    index.activityTreePrev = undefined
    index.activityDirtyRoots = undefined
    lastActivityTree = next
    return next
  }
  const candidates = collectSubtrees(byId, index.byParent, index.activityRoots)
  const built = buildTree(
    byId,
    candidates,
    (s) => isActivityOrigin(s),
    (s) => !s.archivedAt,
    index.asides,
  )
  const prevNodes = index.activityTreePrev ?? lastActivityTree
  index.activityTree = prevNodes.length > 0 ? keepSameNodes(prevNodes, built) : built
  index.activityTreePrev = undefined
  index.activityDirtyRoots = undefined
  lastActivityTree = index.activityTree
  return index.activityTree
}

/** 仅针对 Overview 关心的活跃会话、Bot 主对话与 Bot 工作会话子树建树，避免每次心跳全表遍历。 */
export function activeOverviewTree(byId: Record<string, SessionSummary>): readonly SessionNode[] {
  const index = indexOf(byId)
  if (!index.activeOverviewTree) {
    const candidates = collectSubtrees(byId, index.byParent, index.overviewActiveRoots)
    index.activeOverviewTree = buildTree(
      byId,
      candidates,
      (s) => isActivityOrigin(s),
      (s) => !s.archivedAt,
    )
  }
  return index.activeOverviewTree
}

/**
 * Each Bot's work sessions on any host as trees, the latest first, by the Bot's id; they hang
 * under the Bot in the sidebar instead of under a project.
 */
export function botWorkTrees(byId: Record<string, SessionSummary>): Map<string, SessionNode[]> {
  const index = indexOf(byId)
  if (index.botWorkTrees) return index.botWorkTrees
  const cached = new Map<string, SessionNode[]>()
  const nodes = buildTree(
    byId,
    index.botWorkRelated,
    (s) => s.origin === 'bot_work' || s.origin === 'subagent' || listedOrigin(s),
    (s) => s.origin === 'bot_work' && !!s.bot,
  ).sort(byLatest)
  for (const node of nodes) {
    const botId = node.summary.bot!.botId
    cached.set(botId, [...(cached.get(botId) ?? []), node])
  }
  index.botWorkTrees = cached
  return cached
}

/** Whether the session is a globally pinned top-level session not archived, or one of its sub-sessions. */
export function inPinnedTree(byId: Record<string, SessionSummary>, s: SessionSummary): boolean {
  let root = s
  while (root.parentId && byId[root.parentId]) root = byId[root.parentId]!
  return isGloballyPinned(root) && !root.archivedAt
}

/**
 * The sub-sessions right under a session that the list shows, reached through its subagents,
 * which belong to it: the ones archiving it alone leaves in the list. One a window prepared and
 * never sent goes with it.
 */
export function listedSubSessions(
  byId: Record<string, SessionSummary>,
  sessionId: string,
): SessionSummary[] {
  const under = (id: string): SessionSummary[] =>
    childSummaries(byId, id).flatMap((s) =>
      s.origin === 'subagent' ? under(s.id) : s.archivedAt || s.prepared ? [] : [s],
    )
  return under(sessionId)
}

/** Archived itself, or under a session that is. A missing parent is not treated as archived. */
export function sessionArchived(byId: Record<string, SessionSummary>, sessionId: string): boolean {
  let current: SessionSummary | undefined = byId[sessionId]
  if (!current) return false
  if (current.archivedAt) return true
  if (!current.parentId) return false
  current = byId[current.parentId]
  if (!current) return false
  if (current.archivedAt) return true
  if (!current.parentId || !byId[current.parentId]) return false
  const seen = new Set<string>([sessionId, current.id])
  current = byId[current.parentId]
  while (current && !seen.has(current.id)) {
    if (current.archivedAt) return true
    seen.add(current.id)
    current = current.parentId ? byId[current.parentId] : undefined
  }
  return false
}

/**
 * A host's archived sessions, this computer's by default, latest archived first: the top-level
 * ones, and sub-sessions archived on their own while their parent is not. One archived with its
 * parent stays inside the parent's entry.
 */
export function archivedSessions(
  byId: Record<string, SessionSummary>,
  hostId: string | null = null,
): SessionSummary[] {
  return Object.values(byId)
    .filter(
      (s) =>
        (listedOrigin(s) ||
          s.origin === 'bot_work' ||
          (s.origin === 'bot_main' && s.empty !== true)) &&
        s.origin !== 'subagent' &&
        !!s.archivedAt &&
        hostOfSession(s) === hostId &&
        !(s.parentId && sessionArchived(byId, s.parentId)),
    )
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
}

/** Archived non-empty main conversations owned by a Bot, newest archived first. */
export function archivedBotMainSessions(
  byId: Record<string, SessionSummary>,
  botId: string,
): SessionSummary[] {
  return Object.values(byId)
    .filter(
      (s) =>
        s.origin === 'bot_main' && s.bot?.botId === botId && !!s.archivedAt && s.empty !== true,
    )
    .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt))
}

function buildTree(
  byId: Record<string, SessionSummary> | Set<string>,
  candidates: readonly SessionSummary[],
  within: (s: SessionSummary) => boolean,
  rootKept: (s: SessionSummary) => boolean,
  asides?: ReadonlyMap<string, SessionSummary[]>,
): SessionNode[] {
  const listed = byId instanceof Set ? (id: string) => byId.has(id) : (id: string) => !!byId[id]
  const children = new Map<string, SessionSummary[]>()
  const roots: SessionSummary[] = []
  for (const s of candidates) {
    if (!within(s) || s.archivedAt) continue
    if (s.parentId && listed(s.parentId)) {
      const list = children.get(s.parentId) ?? []
      list.push(s)
      children.set(s.parentId, list)
    } else if (rootKept(s) && s.origin !== 'subagent') {
      roots.push(s)
    }
  }
  const kids = (id: string) =>
    (children.get(id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt)
  // A sub-agent's requests wait on the row that shows its badge, its own sub-agents' too; their
  // runs show on the badge, not as the row's.
  const agentWaits = (id: string): number =>
    kids(id).reduce(
      (n, child) =>
        child.origin === 'subagent' ? n + child.permissionCount + agentWaits(child.id) : n,
      0,
    )
  // Sub-sessions at any depth, sub-agents' included, as one level.
  const subSessions = (id: string): SessionSummary[] =>
    kids(id).flatMap((child) =>
      child.origin === 'subagent' ? subSessions(child.id) : [child, ...subSessions(child.id)],
    )
  const latestAt = latestActivityOf<SessionSummary>((id) => children.get(id))
  const row = (summary: SessionSummary, nested: SessionNode[]): SessionNode => {
    const own = {
      permissionCount: summary.permissionCount + agentWaits(summary.id),
      running: isActive(summary),
    }
    const sides = unarchivedSidesFor(asides, summary.id)
    return {
      summary,
      children: nested,
      subagents: sessionSubagents(kids, summary.id),
      ...(sides.length > 0 ? { sides } : {}),
      permissionCount: own.permissionCount + nested.reduce((n, k) => n + k.permissionCount, 0),
      running: own.running || nested.some((k) => k.running),
      own,
      latestAt: latestAt(summary),
    }
  }
  return roots.map((root) =>
    row(
      root,
      subSessions(root.id)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((child) => row(child, [])),
    ),
  )
}

function isActive(summary: SessionSummary): boolean {
  return isActivelyRunning(summary)
}

/**
 * `next` with every node that shows the same as in `previous` taken from there, so a row whose
 * session did not change keeps its node and skips its render.
 */
export function keepSameNodes(
  previous: readonly SessionNode[],
  next: readonly SessionNode[],
): SessionNode[] {
  const before = new Map(previous.map((node) => [node.summary.id, node]))
  return next.map((node) => {
    const old = before.get(node.summary.id)
    return old && sameNode(old, node) ? old : node
  })
}

function sameNode(a: SessionNode, b: SessionNode): boolean {
  return (
    a.summary === b.summary &&
    a.permissionCount === b.permissionCount &&
    a.running === b.running &&
    a.latestAt === b.latestAt &&
    a.own.permissionCount === b.own.permissionCount &&
    a.own.running === b.own.running &&
    a.subagents.length === b.subagents.length &&
    a.subagents.every((agent, i) => agent === b.subagents[i]) &&
    sameSideList(a.sides, b.sides) &&
    a.children.length === b.children.length &&
    a.children.every((child, i) => sameNode(child, b.children[i]!))
  )
}

/**
 * A group's sessions and tasks in one list, by `order` of each. A task started from a session of
 * the same list takes that session's row, the session hanging under it; one session goes under
 * one task, the latest. Stopped workflows fold under their origin conversation instead.
 */
export function sidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
  order: (row: SidebarRow) => number,
): ListedRow[] {
  return buildSidebarRows(nodes, tasks).sort((a, b) => order(a) - order(b))
}

/** Latest activity first, as a project's group lists its rows; a task counts its conversation's. */
export const byActivity = (row: SidebarRow): number => -rowUpdatedAt(row)

/** In the order they were pinned, as Pinned lists its rows. */
export const byPin = (row: SidebarRow): number => rowPinnedAt(row)

const newestOf = (nodes: readonly SessionNode[], at: (node: SessionNode) => number): number =>
  nodes.reduce((latest, node) => Math.max(latest, at(node)), 0)

/** A Bot's row sorts by the newest of its sessions, whatever the sort. */
function rowUpdatedAt(row: SidebarRow): number {
  if (row.kind === 'session') {
    if (!row.stoppedTasks || row.stoppedTasks.length === 0) return row.node.latestAt
    return Math.max(row.node.latestAt, ...row.stoppedTasks.map((task) => task.updatedAt))
  }
  if (row.kind === 'bot-work') return newestOf(row.nodes, (node) => node.latestAt)
  return Math.max(row.task.updatedAt, row.origin?.latestAt ?? 0)
}

function rowCreatedAt(row: SidebarRow): number {
  if (row.kind === 'session') return row.node.summary.createdAt
  if (row.kind === 'bot-work') return newestOf(row.nodes, (node) => node.summary.createdAt)
  return row.task.createdAt
}

function rowPinnedAt(row: SidebarRow): number {
  if (row.kind === 'bot-work') return 0
  return (row.kind === 'session' ? row.node.summary.pinnedAt : row.task.pinnedAt) ?? 0
}

function rowTitle(row: SidebarRow): string {
  if (row.kind === 'session') return sessionTitle(row.node.summary)
  if (row.kind === 'bot-work') return row.nodes[0]?.summary.bot?.botName?.trim() || row.botId
  return row.task.title?.trim() || row.task.id
}

const newestFirst = (a: SessionNode, b: SessionNode): number =>
  byLatest(a, b) || (a.summary.id < b.summary.id ? -1 : 1)

/**
 * `rows` with the work sessions of each Bot that has two or more among them folded into one row,
 * in the place of the first of them, newest first inside. `projectKey` is the project's, which
 * with the Bot's id makes the row's own.
 */
function foldBotWork(rows: SidebarRow[], projectKey: string): SidebarRow[] {
  const sessionRows = rows.filter(
    (row): row is Extract<SidebarRow, { kind: 'session' }> => row.kind === 'session',
  )
  const groups = botWorkGroups(sessionRows, (row) => botWorkBotId(row.node.summary))
  if (groups.size === 0) return rows
  const folded: SidebarRow[] = []
  for (const row of rows) {
    const botId = row.kind === 'session' ? botWorkBotId(row.node.summary) : null
    const group = botId ? groups.get(botId) : undefined
    if (!botId || !group) {
      folded.push(row)
    } else if (group[0] === row) {
      folded.push({
        kind: 'bot-work',
        id: botWorkGroupKey(botId, projectKey),
        botId,
        nodes: group.map((member) => member.node).sort(newestFirst),
      })
    }
  }
  return folded
}

function toSortableRow(row: SidebarRow, needTitle = true): SortableSidebarRow {
  return {
    id: row.id,
    projectPinned:
      (row.kind === 'session' && isProjectPinned(row.node.summary)) ||
      (row.kind === 'task' && isProjectPinned(row.task)),
    sidebarPinned:
      (row.kind === 'session' && isSidebarPinned(row.node.summary)) ||
      (row.kind === 'task' && isSidebarPinned(row.task)),
    pinnedAt: rowPinnedAt(row),
    updatedAt: rowUpdatedAt(row),
    createdAt: rowCreatedAt(row),
    title: needTitle ? rowTitle(row) : '',
  }
}

/**
 * Comparator for sidebar group rows under a chosen sort mode.
 *
 * Project-pinned sessions always sort above unpinned rows regardless of sort mode; see
 * `compareSortableSidebarRows` for exact tie-breaking and custom order rules.
 */
export function compareSidebarRows(
  mode: PinnedSessionSortMode,
  customOrder?: readonly string[],
  unlistedPlacement: 'top' | 'bottom' = 'top',
  locale?: string,
): (a: SidebarRow, b: SidebarRow) => number {
  const compare = compareSortableSidebarRows(
    mode,
    customOrder,
    unlistedPlacement,
    locale ?? (i18n.language || undefined),
  )
  const needTitle = mode === 'name'
  const cache = new WeakMap<SidebarRow, SortableSidebarRow>()
  const keyOf = (row: SidebarRow): SortableSidebarRow => {
    let key = cache.get(row)
    if (!key) {
      key = toSortableRow(row, needTitle)
      cache.set(row, key)
    }
    return key
  }
  return (a, b) => compare(keyOf(a), keyOf(b))
}

/**
 * Builds a sidebar group's combined session and task rows sorted by `mode` and optional
 * `customOrder`. With a project's key, the Bot work sessions of each Bot with two or more fold
 * into one row.
 */
export function sortedSidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
  mode: PinnedSessionSortMode,
  customOrder?: readonly string[],
  unlistedPlacement: 'top' | 'bottom' = 'top',
  locale?: string,
  projectKey?: string,
): SidebarRow[] {
  const built = buildSidebarRows(nodes, tasks)
  const rows: SidebarRow[] = projectKey === undefined ? built : foldBotWork(built, projectKey)
  if (rows.length <= 1) return rows
  const compare = compareSortableSidebarRows(
    mode,
    customOrder,
    unlistedPlacement,
    locale ?? (i18n.language || undefined),
  )
  const needTitle = mode === 'name'
  const decorated = rows.map((row) => ({ row, key: toSortableRow(row, needTitle) }))
  decorated.sort((a, b) => compare(a.key, b.key))
  return decorated.map((entry) => entry.row)
}

/**
 * Computes the next ordered ID list after moving `movedId` before or after `targetId`.
 * Returns null when the move is invalid or leaves the order unchanged.
 */
export function reorderRowIds(
  currentIds: readonly string[],
  movedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] | null {
  if (movedId === targetId) return null
  const from = currentIds.indexOf(movedId)
  if (from < 0 || !currentIds.includes(targetId)) return null
  const next = currentIds.filter((id) => id !== movedId)
  const targetAt = next.indexOf(targetId)
  if (targetAt < 0) return null
  const insertAt = position === 'after' ? targetAt + 1 : targetAt
  next.splice(insertAt, 0, movedId)
  if (next.length === currentIds.length && next.every((id, i) => id === currentIds[i])) return null
  return next
}

/** The sessions in sidebar order, flattened, for Mod+Shift+[ and ]. */
export function flattenTree(nodes: SessionNode[], expanded: (id: string) => boolean): string[] {
  const out: string[] = []
  const walk = (list: SessionNode[]) => {
    for (const node of list) {
      out.push(node.summary.id)
      if (node.children.length && expanded(node.summary.id)) walk(node.children)
    }
  }
  walk(nodes)
  return out
}

/** What the sidebar's list reads from the view store. */
export interface SidebarView {
  main: MainView
  collapsedProjects: Record<string, true>
  expandedParents: Record<string, boolean>
  /**
   * With other hosts added, the hosts the list shows in its order, null being this computer, and
   * Needs you above them; without, the list is this computer's alone.
   */
  hosts?: readonly (string | null)[] | null
  /** Other hosts not connected now, whose sessions Needs you leaves out: none can be answered. */
  away?: readonly string[]
  /** How each host's non-pinned projects and No project group are ordered. */
  projectSort?: ProjectSortMode
  /** Whether active sessions (waiting, running, starting) float to the top inside projects and No project. */
  activeSessionsFirst?: boolean
  /** Active multi-select OR status filters in the sidebar. */
  sessionStatusFilters?: readonly SidebarStatusFilter[]
  /** Session IDs holding unsent composer drafts; defaults to live `draftedIds()` when omitted. */
  draftedIds?: ReadonlySet<string>
  /** Bot IDs whose project work sessions default to shown in the project sidebar. */
  shownBotIds?: ReadonlySet<string>
  /** Flat arrangement: no host headings; every shown host's pins sit together above the projects. */
  flat?: boolean
}

/** The key of a host's No project group; this computer's is `NO_PROJECT_GROUP`. */
export function noProjectGroup(hostId: string | null): string {
  return hostId === null ? NO_PROJECT_GROUP : `${NO_PROJECT_GROUP}:${hostId}`
}

/** The key of a host's heading in `collapsedProjects`; no folder's path can take it. */
export function hostGroup(hostId: string | null): string {
  return `host:${hostId ?? THIS_COMPUTER}`
}

/** Render collapsible host headings only in multi-host views (2 or more shown hosts). */
function hasHostHeadings(view: SidebarView): boolean {
  return hasMultiHostHeadings(view.hosts, view.flat)
}

function pinsUnderHost(view: SidebarView): boolean {
  return pinsUnderHostHeadings(view.hosts, view.flat)
}

type SessionProjectPathIndex = ProjectOwnershipIndex<Project>

function sessionProjectPathIndexOf(projects: readonly Project[]): SessionProjectPathIndex {
  return getProjectOwnershipIndex(projects)
}

function lookupProjectForSessionIndexed(
  index: SessionProjectPathIndex,
  session: Pick<SessionSummary, 'projectPath' | 'projectOwner'> & { scratch?: boolean },
): Project | undefined {
  return index.ownerForSession(session)
}

function isSessionInArchivedProjectIndexed(
  session: Pick<SessionSummary, 'scratch' | 'projectPath' | 'projectOwner'>,
  index: SessionProjectPathIndex,
): boolean {
  if (session.scratch) return false
  const owner = index.ownerForSession(session)
  return owner !== undefined && isProjectArchived(owner)
}

const archivedTaskActivityCache = new WeakMap<Record<string, TaskSummary>, Map<string, number>>()

function archivedTaskActivityByPath(tasks: Record<string, TaskSummary>): Map<string, number> {
  let cached = archivedTaskActivityCache.get(tasks)
  if (cached) return cached
  cached = new Map<string, number>()
  for (const key in tasks) {
    const task = tasks[key]
    if (!task || task.archivedAt == null) continue
    const candidate = task.updatedAt || 0
    const pathKey = normalizeProjectPathKey(task.projectPath)
    const prev = cached.get(pathKey) ?? 0
    if (candidate > prev) cached.set(pathKey, candidate)
  }
  archivedTaskActivityCache.set(tasks, cached)
  return cached
}

/**
 * Fallback archived activity timestamps per project path / host scratch key for older lazy-archive
 * hosts that do not yet emit `Project.lastActivityAt` / `NoProject.lastActivityAt`.
 */
const evictedArchivedProjectActivity = new Map<string, number>()
const evictedArchivedScratchActivity = new Map<string, number>()
let evictedActivityVersion = 0

function recordEvictedArchivedActivity(summary: SessionSummary): void {
  const activityAt = Math.max(summary.updatedAt || 0, summary.interrupted?.at ?? 0)
  if (!(activityAt > 0)) return
  if (summary.origin === 'routine' || summary.origin === 'task' || summary.origin === 'bot_main') {
    return
  }
  if (summary.origin === 'bot_work' && summary.bot?.visibility === 'bot_private') return
  if (summary.scratch) {
    const key = noProjectKey(hostOfSession(summary))
    const prev = evictedArchivedScratchActivity.get(key) ?? 0
    if (activityAt > prev) {
      evictedArchivedScratchActivity.set(key, activityAt)
      evictedActivityVersion++
    }
    return
  }
  const owner = findProjectForSession(useProjectsStore.getState().projects, summary)
  if (owner) {
    const key = normalizeProjectPathKey(owner.path)
    const prev = evictedArchivedProjectActivity.get(key) ?? 0
    if (activityAt > prev) {
      evictedArchivedProjectActivity.set(key, activityAt)
      evictedActivityVersion++
    }
    return
  }
  for (const target of [summary.projectPath, summary.projectOwner]) {
    if (!target) continue
    const key = normalizeProjectPathKey(target)
    const prev = evictedArchivedProjectActivity.get(key) ?? 0
    if (activityAt > prev) {
      evictedArchivedProjectActivity.set(key, activityAt)
      evictedActivityVersion++
    }
  }
}

/**
 * Latest original activity timestamp (ms) across archived sessions still in `byId`, archived tasks
 * in `tasks`, and (for legacy hosts without `Project.lastActivityAt`) evicted archived sessions.
 * Never reads `archivedAt`, so archiving an old item cannot bump project recency.
 */
function projectArchivedActivityAt(
  byId: Record<string, SessionSummary>,
  project: Project,
  allProjects: readonly Project[],
  tasks: Record<string, TaskSummary>,
  shownBotIds?: ReadonlySet<string>,
): number {
  const index = indexOf(byId)
  const ownedFolders = ownedProjectFolders(project, allProjects)
  const cached = index.archivedProjectActivity.get(project.path)
  let latest: number
  if (
    cached &&
    cached.project === project &&
    cached.allProjects === allProjects &&
    cached.shownBotIds === shownBotIds &&
    cached.evictedVersion === evictedActivityVersion
  ) {
    latest = cached.value
  } else {
    latest = project.lastActivityAt ?? 0
    if (project.lastActivityAt === undefined) {
      for (const folder of ownedFolders) {
        const evicted = evictedArchivedProjectActivity.get(normalizeProjectPathKey(folder)) ?? 0
        if (evicted > latest) latest = evicted
      }
    }
    const projectIndex = sessionProjectPathIndexOf(allProjects)
    const candidates = projectGroupSummaries(byId, project, null, allProjects)
    for (const summary of candidates) {
      if (summary.parentId === null) {
        if (summary.archivedAt == null) continue
        if (!projectListedSession(summary, shownBotIds) || summary.scratch) continue
        if (!projectIndex.sessionBelongsToProject(summary, project)) continue
        const candidate = Math.max(summary.updatedAt || 0, summary.interrupted?.at ?? 0)
        if (candidate > latest) latest = candidate
        continue
      }
      let root = summary
      if (root.origin === 'subagent' && root.parentId && byId[root.parentId]) {
        const visited = new Set<string>([root.id])
        while (root.origin === 'subagent' && root.parentId && byId[root.parentId]) {
          if (visited.has(root.parentId)) break
          visited.add(root.parentId)
          root = byId[root.parentId]!
        }
      }
      if (
        summary.archivedAt == null &&
        root.archivedAt == null &&
        !sessionArchived(byId, summary.id)
      ) {
        continue
      }
      if (!projectListedSession(root, shownBotIds) || root.scratch) continue
      if (!projectIndex.sessionBelongsToProject(root, project)) continue
      const candidate = Math.max(summary.updatedAt || 0, summary.interrupted?.at ?? 0)
      if (candidate > latest) latest = candidate
    }
    index.archivedProjectActivity.set(project.path, {
      project,
      allProjects,
      shownBotIds,
      evictedVersion: evictedActivityVersion,
      value: latest,
    })
  }
  const taskActivity = archivedTaskActivityByPath(tasks)
  for (const folder of ownedFolders) {
    const candidate = taskActivity.get(normalizeProjectPathKey(folder)) ?? 0
    if (candidate > latest) latest = candidate
  }
  return latest
}

function scratchArchivedActivityAt(
  byId: Record<string, SessionSummary>,
  hostId: string | null,
  noProjectLastActivityAt?: number,
): number {
  const index = indexOf(byId)
  const cached = index.archivedScratchActivity.get(hostId)
  if (
    cached &&
    cached.noProjectLastActivityAt === noProjectLastActivityAt &&
    cached.evictedVersion === evictedActivityVersion
  ) {
    return cached.value
  }
  let latest = noProjectLastActivityAt ?? 0
  if (noProjectLastActivityAt === undefined) {
    const evicted = evictedArchivedScratchActivity.get(noProjectKey(hostId)) ?? 0
    if (evicted > latest) latest = evicted
  }
  const candidates = index.scratchByHost.get(hostId) ?? EMPTY_SUMMARIES
  for (const summary of candidates) {
    if (summary.parentId === null) {
      if (summary.archivedAt == null) continue
    } else if (summary.archivedAt == null && !sessionArchived(byId, summary.id)) {
      continue
    }
    if (!listedOrigin(summary) || !summary.scratch || hostOfSession(summary) !== hostId) continue
    const candidate = Math.max(summary.updatedAt || 0, summary.interrupted?.at ?? 0)
    if (candidate > latest) latest = candidate
  }
  index.archivedScratchActivity.set(hostId, {
    noProjectLastActivityAt,
    evictedVersion: evictedActivityVersion,
    value: latest,
  })
  return latest
}

/** The list's one Tab stop: a row by its id, as `visibleOrder` names it, or a group's header. */
export type SidebarTabStop = { kind: 'session'; id: string } | { kind: 'group'; key: string }

/**
 * Orders a host's unpinned No project group, named project groups, and projects according to
 * `mode`, using live session trees and workflow tasks when sorting by activity.
 */
export function hostOrderedSidebarEntries(params: {
  mode: ProjectSortMode
  hostId: string | null
  projects: readonly Project[]
  allProjects: readonly Project[]
  groups: readonly ProjectGroup[]
  noProjectPinned: boolean
  noProjectLastActivityAt?: number
  away: boolean
  byId: Record<string, SessionSummary>
  tasks: Record<string, TaskSummary>
  shownBotIds?: ReadonlySet<string>
  hasNoProjectDraft?: boolean
}): HostSidebarEntry<Project>[] {
  const {
    mode,
    hostId,
    projects,
    allProjects,
    groups,
    noProjectPinned: pinned,
    noProjectLastActivityAt,
    away,
    byId,
    tasks,
    shownBotIds,
    hasNoProjectDraft,
  } = params
  const unpinned = projects.filter((project) => project.pinnedAt == null)
  const scratchTree = !pinned ? sessionTree(byId, null, hostId) : []
  const includeNoProject = !pinned && (scratchTree.length > 0 || Boolean(hasNoProjectDraft))
  return orderHostSidebarItems({
    mode,
    projects: unpinned,
    groups,
    includeNoProject,
    noProjectKey: noProjectGroup(hostId),
    groupKey: (groupId) => projectGroupCollapseKey(hostId, groupId),
    projectActivity:
      mode === 'activity'
        ? (project) =>
            summarizeProjectActivity(
              projectSessionTree(byId, project, allProjects, shownBotIds),
              listedTasks(tasks, ownedProjectFolders(project, allProjects)),
              {
                away,
                baselineActivityAt: projectArchivedActivityAt(
                  byId,
                  project,
                  allProjects,
                  tasks,
                  shownBotIds,
                ),
              },
            )
        : undefined,
    noProjectActivity:
      mode === 'activity'
        ? () =>
            summarizeProjectActivity(scratchTree, [], {
              away,
              baselineActivityAt: scratchArchivedActivityAt(byId, hostId, noProjectLastActivityAt),
            })
        : undefined,
  })
}

/**
 * The rows the sidebar lists, in its order: Pinned, then each host's No project and projects
 * (in manual or activity order). A collapsed group, folder, parent or task leaves out the rows it
 * hides. A row is a session's id, a task's, or a task's step: its session's id, or `taskId/stepId`
 * for a person's step.
 */
export function visibleOrder(
  view: SidebarView,
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  tasks: Record<string, TaskSummary> = {},
  noProjects: Readonly<Record<string, NoProject>> = {},
  projectGroups: Readonly<Record<string, ProjectGroup[]>> = {},
): string[] {
  const hosts = view.hosts ?? [null]
  const activeDraftedIds = view.draftedIds ?? getDraftedIds()
  const activeFirst = view.activeSessionsFirst === true
  const statusFilters = view.sessionStatusFilters ?? []
  const hasFilters = statusFilters.length > 0
  const awaySet = new Set(view.away ?? [])
  const isHostAway = (hostId: string | null) => hostId !== null && awaySet.has(hostId)
  const isRowAway = (row: SidebarRow) => {
    if (row.kind === 'session') return isHostAway(hostOfSession(row.node.summary))
    if (row.kind === 'task') return isHostAway(hostOfPath(row.task.projectPath))
    if (row.kind === 'bot-work') {
      const first = row.nodes[0]
      return first ? isHostAway(hostOfSession(first.summary)) : false
    }
    return false
  }
  const visibleProjects = activeProjects(projects)
  const isArchivedPath = (path: string) => {
    const owner = findProjectForPath(projects, path)
    return owner !== undefined && isProjectArchived(owner)
  }
  const shown = (node: SessionNode) =>
    hosts.includes(hostOfSession(node.summary)) &&
    !isSessionInArchivedProject(node.summary, projects)
  const shownTask = (task: TaskSummary) =>
    hosts.includes(hostOfPath(task.projectPath)) && !isArchivedPath(task.projectPath)
  const computeProjectRows = (project: Project): SidebarRow[] => {
    const sortMode = projectSessionSort(project)
    const away = isHostAway(hostOfPath(project.path))
    const prioritized = prioritizeDraftRows(
      sortedSidebarRows(
        projectSessionTree(byId, project, projects, view.shownBotIds),
        listedTasks(tasks, ownedProjectFolders(project, projects)),
        sortMode,
        project.sessionOrder,
        'top',
        undefined,
        project.path,
      ),
      activeDraftedIds,
      { sortMode },
    )
    const ordered = orderSidebarRowsActiveFirst(prioritized, { enabled: activeFirst, away }).rows
    return hasFilters ? filterSidebarRowsByStatus(ordered, statusFilters, { away }) : ordered
  }
  const computeNoProjectRows = (hostId: string | null): SidebarRow[] => {
    const sortMode = noProjectSessionSort(noProjects, hostId)
    const away = isHostAway(hostId)
    const prioritized = prioritizeDraftRows(
      sortedSidebarRows(
        sessionTree(byId, null, hostId),
        [],
        sortMode,
        noProjectSessionOrder(noProjects, hostId),
        'top',
      ),
      activeDraftedIds,
      { sortMode },
    )
    const ordered = orderSidebarRowsActiveFirst(prioritized, { enabled: activeFirst, away }).rows
    return hasFilters ? filterSidebarRowsByStatus(ordered, statusFilters, { away }) : ordered
  }

  return collectVisibleSidebarOrder<Project, SessionNode, SidebarRow>(view, {
    pinnedFolders: () => {
      const folders = pinnedFolders(visibleProjects, noProjects, hosts)
      if (!hasFilters) return folders
      return folders.filter((folder) =>
        folder.project
          ? computeProjectRows(folder.project).length > 0
          : computeNoProjectRows(folder.hostId).length > 0,
      )
    },
    pinnedRows: (hostId) => {
      const rows = sortedSidebarRows(
        pinnedTree(byId).filter(
          (node) => shown(node) && (hostId === undefined || hostOfSession(node.summary) === hostId),
        ),
        pinnedTasks(tasks).filter(
          (task) =>
            shownTask(task) && (hostId === undefined || hostOfPath(task.projectPath) === hostId),
        ),
        pinnedSessionSort(noProjects),
        pinnedSessionOrder(noProjects),
        'bottom',
      )
      return hasFilters ? filterSidebarRowsByStatus(rows, statusFilters, { away: isRowAway }) : rows
    },
    hostEntries: (hostId) => {
      const own = visibleProjects.filter((p) => p.pinnedAt == null && hostOfPath(p.path) === hostId)
      const groups = hostProjectGroups(projectGroups, hostId)
      const entries = hostOrderedSidebarEntries({
        mode: view.projectSort ?? 'manual',
        hostId,
        projects: own,
        allProjects: projects,
        groups,
        noProjectPinned: noProjectPinned(noProjects, hostId),
        noProjectLastActivityAt: noProjects[noProjectKey(hostId)]?.lastActivityAt,
        away: isHostAway(hostId),
        byId,
        tasks,
        shownBotIds: view.shownBotIds,
      })
      if (!hasFilters) return entries
      const filtered: HostSidebarEntry<Project>[] = []
      for (const entry of entries) {
        if (entry.kind === 'no-project') {
          if (computeNoProjectRows(hostId).length > 0) filtered.push(entry)
        } else if (entry.kind === 'project') {
          if (computeProjectRows(entry.project).length > 0) filtered.push(entry)
        } else {
          const matchingProjects = entry.projects.filter((p) => computeProjectRows(p).length > 0)
          if (matchingProjects.length > 0) {
            filtered.push({ ...entry, projects: matchingProjects })
          }
        }
      }
      return filtered
    },
    projectRows: computeProjectRows,
    noProjectRows: computeNoProjectRows,
    isTaskExpanded: (row) =>
      taskExpanded(view, row.id, byId, row.origin?.summary.id, row.task.status),
    hostOfPath,
    keys: {
      pinnedGroup: PINNED_GROUP,
      noProjectGroup,
      hostGroup,
    },
  })
}

function isProjectFolderExpanded(
  view: SidebarView,
  project: Project,
  hostId: string | null,
  projectGroups: Readonly<Record<string, ProjectGroup[]>>,
): boolean {
  const hostHidden = hasHostHeadings(view) && !!view.collapsedProjects[hostGroup(hostId)]
  const pinsHidden = pinsUnderHost(view) ? hostHidden : !!view.collapsedProjects[PINNED_GROUP]
  if (project.pinnedAt != null) {
    if (pinsHidden) return false
  } else {
    if (hostHidden) return false
    if (
      project.groupId &&
      hostProjectGroups(projectGroups, hostId).some((group) => group.id === project.groupId) &&
      view.collapsedProjects[projectGroupCollapseKey(hostId, project.groupId)]
    ) {
      return false
    }
  }
  return !view.collapsedProjects[project.path]
}

/**
 * The row folding a Bot's work in a project's group that lists the tree `rootId` roots, if it is
 * folded there: the Bot has two or more such sessions and no task took this one's row.
 */
function botWorkRowOf(
  tree: readonly SessionNode[],
  groupTasks: readonly TaskSummary[],
  projectKey: string,
  rootId: string,
): Extract<SidebarRow, { kind: 'bot-work' }> | undefined {
  return foldBotWork(buildSidebarRows(tree, groupTasks), projectKey).find(
    (row): row is Extract<SidebarRow, { kind: 'bot-work' }> =>
      row.kind === 'bot-work' && row.nodes.some((node) => node.summary.id === rootId),
  )
}

/**
 * Fast O(1) check for the common case where the active top-level session is directly visible
 * under its project or scratch group, avoiding a full `visibleOrder` build on every summary tick.
 */
function isFastVisibleSession(
  view: SidebarView,
  byId: Record<string, SessionSummary>,
  projectIndex: SessionProjectPathIndex,
  tasks: Record<string, TaskSummary>,
  noProjects: Readonly<Record<string, NoProject>>,
  sessionId: string,
  projectGroups: Readonly<Record<string, ProjectGroup[]>> = {},
): boolean {
  if (view.sessionStatusFilters && view.sessionStatusFilters.length > 0) return false
  const s = byId[sessionId]
  if (
    !s ||
    s.archivedAt ||
    !(s.scratch ? listedOrigin(s) : projectListedSession(s, view.shownBotIds)) ||
    s.origin === 'subagent' ||
    // A Bot's work may be folded into its row, which only the targeted group check knows.
    s.origin === 'bot_work' ||
    s.parentId
  ) {
    return false
  }
  const hosts = view.hosts ?? [null]
  const hostId = hostOfSession(s)
  if (!hosts.includes(hostId)) return false
  // If any non-cancelled task adopted this session as its origin, let the targeted group check handle it.
  for (const key in tasks) {
    const task = tasks[key]
    if (task && task.status !== 'cancelled' && task.from?.sessionId === sessionId) return false
  }
  // With host headings and per-host pins, pins sit under their host's heading; with flat on,
  // pins sit together above the projects.
  const hostHidden = hasHostHeadings(view) && !!view.collapsedProjects[hostGroup(hostId)]
  const pinsHidden = pinsUnderHost(view) ? hostHidden : !!view.collapsedProjects[PINNED_GROUP]
  if (isGloballyPinned(s)) {
    return !isSessionInArchivedProjectIndexed(s, projectIndex) && !pinsHidden
  }
  if (s.scratch) {
    if (noProjectPinned(noProjects, hostId) ? pinsHidden : hostHidden) return false
    return !view.collapsedProjects[noProjectGroup(hostId)]
  }
  const project = lookupProjectForSessionIndexed(projectIndex, s)
  if (!project || isProjectArchived(project)) return false
  return isProjectFolderExpanded(view, project, hostId, projectGroups)
}

/**
 * Checks whether `front` (a session, task, or workflow step ID) is currently visible in the
 * sidebar by inspecting only Needs you (when multi-host) and the single group `front` belongs to,
 * without sorting or flattening every expanded project.
 */
function isFrontVisibleInSidebar(
  view: SidebarView,
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  projectIndex: SessionProjectPathIndex,
  tasks: Record<string, TaskSummary>,
  noProjects: Readonly<Record<string, NoProject>>,
  projectGroups: Readonly<Record<string, ProjectGroup[]>>,
  front: string,
): boolean {
  const hosts = view.hosts ?? [null]
  const statusFilters = view.sessionStatusFilters ?? []
  const hasFilters = statusFilters.length > 0
  const isHostAway = (hostId: string | null) =>
    hostId !== null && Boolean(view.away?.includes(hostId))
  const rowMatches = (row: SidebarRow, hostId: string | null) =>
    !hasFilters || matchesSidebarStatusFilters(row, statusFilters, { away: isHostAway(hostId) })
  const isArchivedPath = (path: string) => {
    const owner = projectIndex.ownerForPath(path)
    return owner !== undefined && isProjectArchived(owner)
  }
  const shownNode = (node: SessionNode) =>
    hosts.includes(hostOfSession(node.summary)) &&
    !isSessionInArchivedProjectIndexed(node.summary, projectIndex)
  const shownTask = (task: TaskSummary) =>
    hosts.includes(hostOfPath(task.projectPath)) && !isArchivedPath(task.projectPath)
  const reachable = (path: string) => {
    const hostId = hostOfPath(path)
    return !(hostId !== null && view.away?.includes(hostId))
  }
  const hostHiddenFor = (hostId: string | null) =>
    hasHostHeadings(view) && !!view.collapsedProjects[hostGroup(hostId)]
  const pinsHiddenFor = (hostId: string | null) =>
    pinsUnderHost(view) ? hostHiddenFor(hostId) : !!view.collapsedProjects[PINNED_GROUP]
  /** The session whose row `task` took in its group, as `buildSidebarRows` joins them. */
  const originOf = (task: TaskSummary): SessionNode | undefined => {
    if (task.status === 'cancelled') return undefined
    const originId = task.from?.sessionId
    if (!originId) return undefined
    if (task.pinnedAt != null) {
      const hostId = hostOfPath(task.projectPath)
      const inGroup = (host: string | null) => !pinsUnderHost(view) || host === hostId
      const groupTasks = pinnedTasks(tasks).filter(
        (t) => shownTask(t) && inGroup(hostOfPath(t.projectPath)),
      )
      if (latestAdoptingTask(groupTasks, originId)?.id !== task.id) return undefined
      return pinnedTree(byId).find(
        (node) =>
          node.summary.id === originId && shownNode(node) && inGroup(hostOfSession(node.summary)),
      )
    }
    const project = projectIndex.ownerForPath(task.projectPath)
    if (!project) return undefined
    const groupTasks = listedTasks(tasks, ownedProjectFolders(project, projects))
    if (latestAdoptingTask(groupTasks, originId)?.id !== task.id) return undefined
    return projectSessionTree(byId, project, projects, view.shownBotIds).find(
      (node) => node.summary.id === originId,
    )
  }

  // 1. Needs you (multi-host only; top-level rows only, open = false).
  if (view.hosts) {
    if (view.main.kind === 'task') {
      const task = tasks[front]
      if (
        task &&
        !task.archivedAt &&
        task.status === 'running' &&
        task.needsYou &&
        shownTask(task) &&
        reachable(task.projectPath)
      ) {
        return true
      }
    } else {
      const node = needsYouTree(byId).find((n) => n.summary.id === front)
      if (node && shownNode(node) && reachable(node.summary.projectPath)) {
        const adopted = needingTasks(tasks).some(
          (task) =>
            task.from?.sessionId === front && shownTask(task) && reachable(task.projectPath),
        )
        if (!adopted) return true
      }
    }
  }

  // 2. Active task row: check its own pinned or project group.
  if (view.main.kind === 'task') {
    const task = tasks[front]
    if (!task || task.archivedAt != null || !shownTask(task)) return false
    const hostId = hostOfPath(task.projectPath)
    if (!rowMatches({ kind: 'task', id: task.id, task, origin: originOf(task) }, hostId)) {
      return false
    }
    if (task.pinnedAt != null) return !pinsHiddenFor(hostId)
    const project = projectIndex.ownerForPath(task.projectPath)
    if (!project || isProjectArchived(project)) return false
    return isProjectFolderExpanded(view, project, hostId, projectGroups)
  }

  // 3. Active session row (sub-session, adopted origin, pinned, scratch, or project).
  const s = byId[front]
  if (s && !s.archivedAt && s.origin !== 'subagent') {
    const root = topRootOf(byId, s)
    if (!root.archivedAt && root.origin !== 'subagent') {
      const hostId = hostOfSession(root)
      if (hosts.includes(hostId)) {
        if (isGloballyPinned(root)) {
          if (!isSessionInArchivedProjectIndexed(root, projectIndex) && !pinsHiddenFor(hostId)) {
            const rootNode = pinnedTree(byId).find((node) => node.summary.id === root.id)
            if (rootNode) {
              const groupTasks = pinnedTasks(tasks).filter(
                (task) =>
                  shownTask(task) &&
                  (!pinsUnderHost(view) || hostOfPath(task.projectPath) === hostId),
              )
              const adopting = latestAdoptingTask(groupTasks, root.id)
              if (adopting) {
                if (
                  rowMatches(
                    { kind: 'task', id: adopting.id, task: adopting, origin: rootNode },
                    hostId,
                  ) &&
                  front === root.id &&
                  taskExpanded(view, adopting.id, byId, root.id)
                ) {
                  return true
                }
              } else if (
                rowMatches({ kind: 'session', id: rootNode.summary.id, node: rootNode }, hostId) &&
                (front === root.id ||
                  (Boolean(view.expandedParents[root.id]) &&
                    rootNode.children.some((child) => child.summary.id === front)))
              ) {
                return true
              }
            }
          }
        } else if (root.scratch) {
          const containerOpen =
            (noProjectPinned(noProjects, hostId)
              ? !pinsHiddenFor(hostId)
              : !hostHiddenFor(hostId)) && !view.collapsedProjects[noProjectGroup(hostId)]
          if (containerOpen) {
            const rootNode = sessionTree(byId, null, hostId).find(
              (node) => node.summary.id === root.id,
            )
            if (
              rootNode &&
              rowMatches({ kind: 'session', id: rootNode.summary.id, node: rootNode }, hostId) &&
              (front === root.id ||
                (Boolean(view.expandedParents[root.id]) &&
                  rootNode.children.some((child) => child.summary.id === front)))
            ) {
              return true
            }
          }
        } else {
          const project = lookupProjectForSessionIndexed(projectIndex, root)
          if (
            project &&
            !isProjectArchived(project) &&
            isProjectFolderExpanded(view, project, hostId, projectGroups)
          ) {
            const projectTree = projectSessionTree(byId, project, projects, view.shownBotIds)
            const rootNode = projectTree.find((node) => node.summary.id === root.id)
            if (rootNode) {
              const groupTasks = listedTasks(tasks, ownedProjectFolders(project, projects))
              const adopting = latestAdoptingTask(groupTasks, root.id)
              // A Bot's work folded into its row shows no session until the row opens.
              const folded = botWorkRowOf(projectTree, groupTasks, project.path, root.id)
              const filteredFolded =
                folded && hasFilters
                  ? filterSidebarRowsByStatus([folded], statusFilters, {
                      away: isHostAway(hostId),
                    })[0]
                  : folded
              const hiddenInFold =
                filteredFolded !== undefined &&
                filteredFolded.kind === 'bot-work' &&
                !view.expandedParents[filteredFolded.id]
              if (hiddenInFold) return false
              if (adopting) {
                if (
                  rowMatches(
                    { kind: 'task', id: adopting.id, task: adopting, origin: rootNode },
                    hostId,
                  ) &&
                  front === root.id &&
                  taskExpanded(view, adopting.id, byId, root.id)
                ) {
                  return true
                }
              } else if (
                rowMatches({ kind: 'session', id: rootNode.summary.id, node: rootNode }, hostId) &&
                (front === root.id ||
                  (Boolean(view.expandedParents[root.id]) &&
                    rootNode.children.some((child) => child.summary.id === front)))
              ) {
                return true
              }
            }
          }
        }
      }
    }
  }

  // 4. Active workflow step row (step session or human step id under an expanded visible task).
  const isStepVisibleOnTask = (task: TaskSummary): boolean => {
    if (task.archivedAt != null || !shownTask(task)) return false
    const hostId = hostOfPath(task.projectPath)
    if (task.pinnedAt != null) {
      if (pinsHiddenFor(hostId)) return false
    } else {
      const project = projectIndex.ownerForPath(task.projectPath)
      if (!project || isProjectArchived(project)) return false
      if (!isProjectFolderExpanded(view, project, hostId, projectGroups)) return false
    }
    const origin = originOf(task)
    if (task.status === 'cancelled' && task.from?.sessionId) {
      const nestedOrigin =
        task.pinnedAt != null
          ? pinnedTree(byId).find((node) => node.summary.id === task.from!.sessionId)
          : (() => {
              const project = projectIndex.ownerForPath(task.projectPath)
              return project
                ? projectSessionTree(byId, project, projects, view.shownBotIds).find(
                    (node) => node.summary.id === task.from!.sessionId,
                  )
                : undefined
            })()
      if (nestedOrigin) {
        if (
          !rowMatches(
            {
              kind: 'session',
              id: nestedOrigin.summary.id,
              node: nestedOrigin,
              stoppedTasks: [task],
            },
            hostId,
          )
        ) {
          return false
        }
        const stepsExpanded = isStoppedWorkflowStepsExpanded(view.expandedParents, task.id)
        if (!stepsExpanded) return false
        return buildWorkflowStepRows(task).some((step) => step.id === front)
      }
    }
    if (!rowMatches({ kind: 'task', id: task.id, task, origin }, hostId)) return false
    if (!taskExpanded(view, task.id, byId, origin?.summary.id, task.status)) return false
    return buildWorkflowStepRows(task).some((step) => step.id === front)
  }

  const hintTaskId = s?.task?.taskId
  if (hintTaskId) {
    const hinted = tasks[hintTaskId]
    if (hinted && isStepVisibleOnTask(hinted)) return true
  }
  for (const key in tasks) {
    if (key === hintTaskId) continue
    const task = tasks[key]
    if (task && isStepVisibleOnTask(task)) return true
  }
  return false
}

/**
 * The list's one Tab stop: the row in front while the list shows it, a session's, a task's or a
 * step's; otherwise the first pinned row or group header, then no stop at all while the list has
 * no rows.
 */
export function sidebarTabStop(
  view: SidebarView,
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  tasks: Record<string, TaskSummary> = {},
  noProjects: Readonly<Record<string, NoProject>> = {},
  projectGroups: Readonly<Record<string, ProjectGroup[]>> = {},
): SidebarTabStop | null {
  const projectIndex = sessionProjectPathIndexOf(projects)
  if (
    view.main.kind === 'session' &&
    isFastVisibleSession(
      view,
      byId,
      projectIndex,
      tasks,
      noProjects,
      view.main.sessionId,
      projectGroups,
    )
  ) {
    return { kind: 'session', id: view.main.sessionId }
  }
  const front =
    view.main.kind === 'session'
      ? view.main.sessionId
      : view.main.kind === 'task'
        ? view.main.taskId
        : null
  if (
    front !== null &&
    isFrontVisibleInSidebar(
      view,
      byId,
      projects,
      projectIndex,
      tasks,
      noProjects,
      projectGroups,
      front,
    )
  ) {
    return { kind: 'session', id: front }
  }
  const hosts = view.hosts ?? [null]
  const statusFilters = view.sessionStatusFilters ?? []
  const hasFilters = statusFilters.length > 0
  const isHostAway = (hostId: string | null) =>
    hostId !== null && Boolean(view.away?.includes(hostId))
  const visibleProjects = activeProjects(projects)
  const isArchivedPath = (path: string) => {
    const owner = projectIndex.ownerForPath(path)
    return owner !== undefined && isProjectArchived(owner)
  }
  const shown = (node: SessionNode) =>
    hosts.includes(hostOfSession(node.summary)) &&
    !isSessionInArchivedProjectIndexed(node.summary, projectIndex)
  const shownTask = (task: TaskSummary) =>
    hosts.includes(hostOfPath(task.projectPath)) && !isArchivedPath(task.projectPath)
  const projectHasRows = (project: Project): boolean => {
    const tree = projectSessionTree(byId, project, projects, view.shownBotIds)
    const projectTasks = listedTasks(tasks, ownedProjectFolders(project, projects))
    if (!hasFilters) return tree.length > 0 || projectTasks.length > 0
    return hasMatchingSidebarRow(buildSidebarRows(tree, projectTasks), statusFilters, {
      away: isHostAway(hostOfPath(project.path)),
    })
  }
  const noProjectHasRows = (hostId: string | null): boolean => {
    const tree = sessionTree(byId, null, hostId)
    if (!hasFilters) return tree.length > 0
    return hasMatchingSidebarRow(buildSidebarRows(tree, []), statusFilters, {
      away: isHostAway(hostId),
    })
  }
  // A pinned No project shows only while it has sessions; a pinned project shows without (unless filtered).
  const hasPins = (on: readonly (string | null)[]) =>
    pinnedFolders(visibleProjects, noProjects, on).some((folder) =>
      folder.project
        ? !hasFilters || projectHasRows(folder.project)
        : noProjectHasRows(folder.hostId),
    ) ||
    pinnedTree(byId).some(
      (node) =>
        shown(node) &&
        on.includes(hostOfSession(node.summary)) &&
        (!hasFilters ||
          matchesSidebarStatusFilters(
            { kind: 'session', id: node.summary.id, node },
            statusFilters,
            { away: isHostAway(hostOfSession(node.summary)) },
          )),
    ) ||
    pinnedTasks(tasks).some(
      (task) =>
        shownTask(task) &&
        on.includes(hostOfPath(task.projectPath)) &&
        (!hasFilters ||
          matchesSidebarStatusFilters({ kind: 'task', id: task.id, task }, statusFilters, {
            away: isHostAway(hostOfPath(task.projectPath)),
          })),
    )
  // With per-host pins under host headings, each host's heading takes the stop for its pins;
  // otherwise the pins have no heading, so their first folder takes it, or without one their first row.
  if (!pinsUnderHost(view) && hasPins(hosts)) {
    const folder = pinnedFolders(visibleProjects, noProjects, hosts).find((entry) =>
      entry.project ? !hasFilters || projectHasRows(entry.project) : noProjectHasRows(entry.hostId),
    )
    if (folder) {
      return { kind: 'group', key: folder.project?.path ?? noProjectGroup(folder.hostId) }
    }
    const row = sortedSidebarRows(
      pinnedTree(byId).filter(shown),
      pinnedTasks(tasks).filter(shownTask),
      pinnedSessionSort(noProjects),
      pinnedSessionOrder(noProjects),
      'bottom',
    ).find((entry) => {
      const host =
        entry.kind === 'session'
          ? hostOfSession(entry.node.summary)
          : entry.kind === 'task'
            ? hostOfPath(entry.task.projectPath)
            : null
      return (
        !hasFilters || matchesSidebarStatusFilters(entry, statusFilters, { away: isHostAway(host) })
      )
    })
    if (row) return { kind: 'session', id: row.id }
  }
  let firstStopKey: string | undefined
  for (const hostId of hosts) {
    if (
      hasHostHeadings(view) &&
      (view.collapsedProjects[hostGroup(hostId)] || (pinsUnderHost(view) && hasPins([hostId])))
    ) {
      if (!hasFilters || (pinsUnderHost(view) && hasPins([hostId]))) {
        return { kind: 'group', key: hostGroup(hostId) }
      }
    }
    const own = visibleProjects.filter((p) => p.pinnedAt == null && hostOfPath(p.path) === hostId)
    const groups = hostProjectGroups(projectGroups, hostId)
    const entries = hostOrderedSidebarEntries({
      mode: view.projectSort ?? 'manual',
      hostId,
      projects: own,
      allProjects: projects,
      groups,
      noProjectPinned: noProjectPinned(noProjects, hostId),
      noProjectLastActivityAt: noProjects[noProjectKey(hostId)]?.lastActivityAt,
      away: isHostAway(hostId),
      byId,
      tasks,
      shownBotIds: view.shownBotIds,
    })
    for (const entry of entries) {
      if (entry.kind === 'no-project') {
        if (noProjectHasRows(hostId)) return { kind: 'group', key: entry.key }
        continue
      }
      if (entry.kind === 'project') {
        if (hasFilters && !projectHasRows(entry.project)) continue
        firstStopKey ??= entry.key
        if (projectHasRows(entry.project)) return { kind: 'group', key: entry.key }
        continue
      }
      const matchingInGroup = hasFilters ? entry.projects.filter(projectHasRows) : entry.projects
      if (hasFilters && matchingInGroup.length === 0) continue
      firstStopKey ??= entry.key
      if (view.collapsedProjects[entry.key]) {
        const hasActivity = matchingInGroup.some(projectHasRows)
        if (hasActivity) return { kind: 'group', key: entry.key }
        continue
      }
      const project = matchingInGroup.find(projectHasRows)
      if (project) return { kind: 'group', key: project.path }
    }
  }
  return firstStopKey ? { kind: 'group', key: firstStopKey } : null
}

export function sessionTitle(
  summary: Pick<SessionSummary, 'title' | 'task'> & Partial<Pick<SessionSummary, 'routine'>>,
): string {
  if (summary.task && (summary.task.stepPrefix || summary.task.stepId)) {
    const resolved = resolveStepTitleParts({
      density: 'flat',
      locale: i18n.language,
      summary,
      workingLabel: i18n.t('tasks:stepTitle.working'),
      waitingInputLabel: i18n.t('tasks:stepTitle.waitingInput'),
    })
    if (resolved.full) return resolved.full
  }
  const title = summary.title?.trim()
  if (title) return title
  const routine = summary.routine && routineNameReader?.(summary.routine.routineId)
  return routine?.trim() || i18n.t('app:newSession')
}
