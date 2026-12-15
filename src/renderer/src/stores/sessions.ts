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
import { projectGroupCollapseKey } from '@shared/project-groups'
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
  type SortableSidebarRow,
} from '@shared/session-pin'
import { collectVisibleSidebarOrder } from '@shared/sidebar-collapsed'
import { prioritizeDraftRows } from '@shared/sidebar-drafts'
import type { TaskSummary } from '@shared/workflow'
import { buildWorkflowStepRows } from '@shared/workflow-step-rows'
import { draftedIds as getDraftedIds } from '@renderer/features/session/composer/drafts'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import {
  cancelPendingSummariesWhere,
  cancelPendingSummary,
  registerSummaryFrameHandlers,
} from './frame-batch'
import {
  activeProjects,
  findProjectForPath,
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
  projectOwnsPath,
  projectSessionSort,
} from './projects'
import { listedTasks, needingTasks, pinnedTasks, taskExpanded } from './tasks'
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

/** Registers a reader returning session IDs currently open in the window layout. */
export function registerOpenSessionIdsReader(reader: OpenSessionIdsReader): void {
  openSessionIdsReader = reader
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
function collectSubtreeIds(byId: Record<string, SessionSummary>, sessionId: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const walk = (id: string) => {
    if (seen.has(id) || !(id in byId)) return
    seen.add(id)
    ids.push(id)
    for (const s of childSummaries(byId, id)) {
      walk(s.id)
    }
  }
  walk(sessionId)
  return ids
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
export function listedOrigin(summary: Pick<SessionSummary, 'origin'>): boolean {
  return (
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
  summary: Pick<SessionSummary, 'origin' | 'bot'>,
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
  let key = ''
  for (const [hostId, count] of counts) key += `${hostId ?? ''}=${count};`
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
function isActivityOrigin(summary: Pick<SessionSummary, 'origin'>): boolean {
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
    prev.permissionCount !== next.permissionCount ||
    prev.directPermissionCount !== next.directPermissionCount ||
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

function topRootOf(byId: Record<string, SessionSummary>, s: SessionSummary): SessionSummary {
  const seen = new Set<string>()
  let root = s
  while (root.parentId && byId[root.parentId] && !seen.has(root.id)) {
    seen.add(root.id)
    root = byId[root.parentId]!
  }
  return root
}

function inBotWorkTree(byId: Record<string, SessionSummary>, s: SessionSummary): boolean {
  const seen = new Set<string>()
  let current: SessionSummary | undefined = s
  while (current && !seen.has(current.id)) {
    if (current.origin === 'bot_work' && Boolean(current.bot)) return true
    seen.add(current.id)
    current = current.parentId ? byId[current.parentId] : undefined
  }
  return false
}

function subtreeHasMatch(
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

function collectSubtrees(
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

function indexOf(byId: Record<string, SessionSummary>): SessionIndex {
  let index = sessionIndexes.get(byId)
  if (index) return index

  const byProject = new Map<string, SessionSummary[]>()
  const byOwner = new Map<string, SessionSummary[]>()
  const byParent = new Map<string, SessionSummary[]>()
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
  const countsByHost = new Map<string | null, Map<HarnessId, { total: number; running: number }>>()

  for (const s of Object.values(byId)) {
    let list = byProject.get(s.projectPath)
    if (!list) byProject.set(s.projectPath, (list = []))
    list.push(s)

    if (s.projectOwner) {
      let owned = byOwner.get(s.projectOwner)
      if (!owned) byOwner.set(s.projectOwner, (owned = []))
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

    const root = topRootOf(byId, s)
    if (isGloballyPinned(root) && !root.archivedAt) {
      pinnedRelated.push(s)
      pinnedIds.add(s.id)
    }

    if (inBotWorkTree(byId, s)) {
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

    const archived = sessionArchived(byId, s.id)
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
    }

    const harnessId = harnessOf(s.agentId)
    let hostMap = countsByHost.get(hostId)
    if (!hostMap) countsByHost.set(hostId, (hostMap = new Map()))
    let counts = hostMap.get(harnessId)
    if (!counts) hostMap.set(harnessId, (counts = { total: 0, running: 0 }))
    counts.total++
    if (s.status === 'running' || s.status === 'awaiting_permission') counts.running++
  }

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
    : (index.byProject.get(projectPath) ?? EMPTY_SUMMARIES)
}

/**
 * Sessions belonging to a project group: across its primary path, any additional source folders,
 * and historical sessions owned by it whose secondary folder was later removed (unless another
 * project now directly owns that folder).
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
  const owned = index.byOwner.get(project.path)
  if (folders.length === 1 && (!owned || owned.length === 0)) {
    return index.byProject.get(project.path) ?? EMPTY_SUMMARIES
  }
  const seen = new Set<string>()
  const out: SessionSummary[] = []
  for (const folder of folders) {
    for (const s of index.byProject.get(folder) ?? EMPTY_SUMMARIES) {
      if (seen.has(s.id)) continue
      seen.add(s.id)
      out.push(s)
    }
  }
  for (const s of owned ?? EMPTY_SUMMARIES) {
    if (seen.has(s.id) || s.scratch) continue
    if (allProjects) {
      const direct = findProjectForPath(allProjects, s.projectPath)
      if (direct && direct.path !== project.path) continue
    }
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
  return indexOf(byId as Record<string, SessionSummary>).byParent.get(parentId) ?? EMPTY_SUMMARIES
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

function replaceInList(
  list: readonly SessionSummary[],
  id: string,
  next: SessionSummary,
): SessionSummary[] {
  let replaced = false
  const out = list.map((item) => {
    if (item.id === id) {
      replaced = true
      return next
    }
    return item
  })
  if (!replaced) out.push(next)
  return out
}

/**
 * Incrementally derives a new `SessionIndex` when a single existing session updates in place
 * (status/phase/title/updatedAt/usage heartbeats). Unrelated project arrays and cached trees keep
 * their exact object references so sidebar groups skip rebuilding and re-rendering.
 */
function updateIndexForUpsert(
  nextById: Record<string, SessionSummary>,
  prevIndex: SessionIndex,
  prev: SessionSummary,
  next: SessionSummary,
): SessionIndex | null {
  if (
    prev.projectPath !== next.projectPath ||
    prev.projectOwner !== next.projectOwner ||
    prev.scratch !== next.scratch ||
    prev.parentId !== next.parentId ||
    prev.origin !== next.origin ||
    prev.bot?.visibility !== next.bot?.visibility ||
    projectListedSession(prev) !== projectListedSession(next) ||
    Boolean(prev.archivedAt) !== Boolean(next.archivedAt) ||
    prev.pinnedAt !== next.pinnedAt ||
    prev.pinScope !== next.pinScope ||
    Boolean(prev.prepared) !== Boolean(next.prepared) ||
    prev.bot?.botId !== next.bot?.botId ||
    prev.agentId !== next.agentId ||
    needsAttention(prev) !== needsAttention(next)
  ) {
    return null
  }

  const byProject = new Map(prevIndex.byProject)
  const prevProjectList = byProject.get(next.projectPath)
  if (!prevProjectList) return null
  byProject.set(next.projectPath, replaceInList(prevProjectList, next.id, next))

  let byOwner = prevIndex.byOwner
  if (next.projectOwner) {
    const prevOwnerList = byOwner.get(next.projectOwner)
    if (!prevOwnerList) return null
    byOwner = new Map(prevIndex.byOwner)
    byOwner.set(next.projectOwner, replaceInList(prevOwnerList, next.id, next))
  }

  let byParent = prevIndex.byParent
  if (next.parentId) {
    const prevChildren = byParent.get(next.parentId)
    if (!prevChildren) return null
    byParent = new Map(prevIndex.byParent)
    byParent.set(next.parentId, replaceInList(prevChildren, next.id, next))
  }

  const projectTrees = new Map(prevIndex.projectTrees)
  projectTrees.delete(next.projectPath)
  if (next.projectOwner) projectTrees.delete(next.projectOwner)

  let scratchByHost = prevIndex.scratchByHost
  let scratchTrees = prevIndex.scratchTrees
  const hostId = hostOfSession(next)
  if (next.scratch) {
    scratchByHost = new Map(prevIndex.scratchByHost)
    const prevScratchList = scratchByHost.get(hostId)
    if (!prevScratchList) return null
    scratchByHost.set(hostId, replaceInList(prevScratchList, next.id, next))
    scratchTrees = new Map(prevIndex.scratchTrees)
    scratchTrees.delete(hostId)
  }

  let pinnedRelated = prevIndex.pinnedRelated
  let pinnedTree = prevIndex.pinnedTree
  if (prevIndex.pinnedIds.has(next.id)) {
    pinnedRelated = replaceInList(pinnedRelated, next.id, next)
    pinnedTree = undefined
  }

  let needsYouRelated = prevIndex.needsYouRelated
  let needsYouTree = prevIndex.needsYouTree
  if (prevIndex.needsYouIds.has(next.id)) {
    needsYouRelated = replaceInList(needsYouRelated, next.id, next)
    needsYouTree = undefined
  }

  let waitingSessions = prevIndex.waitingSessions
  let waitingSessionIds = prevIndex.waitingSessionIds
  const wasWaiting = waitingSessionIds.has(next.id)
  const isWaiting = isUserWaitingSession(next)
  if (wasWaiting && isWaiting) {
    waitingSessions = replaceInList(waitingSessions, next.id, next)
  } else if (!wasWaiting && isWaiting) {
    waitingSessions = [...waitingSessions, next]
    waitingSessionIds = new Set(waitingSessionIds)
    waitingSessionIds.add(next.id)
  } else if (wasWaiting && !isWaiting) {
    waitingSessions = waitingSessions.filter((item) => item.id !== next.id)
    waitingSessionIds = new Set(waitingSessionIds)
    waitingSessionIds.delete(next.id)
  }

  let runningNowSessions = prevIndex.runningNowSessions
  let runningNowIds = prevIndex.runningNowIds
  const wasRunningNow = runningNowIds.has(next.id)
  const isRunningNow = isRunningNowCandidate(next)
  if (wasRunningNow && isRunningNow) {
    runningNowSessions = replaceInList(runningNowSessions, next.id, next)
  } else if (!wasRunningNow && isRunningNow) {
    runningNowSessions = [...runningNowSessions, next]
    runningNowIds = new Set(runningNowIds)
    runningNowIds.add(next.id)
  } else if (wasRunningNow && !isRunningNow) {
    runningNowSessions = runningNowSessions.filter((item) => item.id !== next.id)
    runningNowIds = new Set(runningNowIds)
    runningNowIds.delete(next.id)
  }

  let activeBotSessionsByBot = prevIndex.activeBotSessionsByBot
  let activeBotSessionIds = prevIndex.activeBotSessionIds
  const botId = next.bot?.botId
  if (botId) {
    const wasActiveBot = activeBotSessionIds.has(next.id)
    const isActiveBot = isActiveBotSession(next)
    if (wasActiveBot && isActiveBot) {
      const prevList = activeBotSessionsByBot.get(botId) ?? EMPTY_SUMMARIES
      activeBotSessionsByBot = new Map(activeBotSessionsByBot)
      activeBotSessionsByBot.set(botId, replaceInList(prevList, next.id, next))
    } else if (!wasActiveBot && isActiveBot) {
      const prevList = activeBotSessionsByBot.get(botId) ?? EMPTY_SUMMARIES
      activeBotSessionsByBot = new Map(activeBotSessionsByBot)
      activeBotSessionsByBot.set(botId, [...prevList, next])
      activeBotSessionIds = new Set(activeBotSessionIds)
      activeBotSessionIds.add(next.id)
    } else if (wasActiveBot && !isActiveBot) {
      const prevList = activeBotSessionsByBot.get(botId) ?? EMPTY_SUMMARIES
      const filtered = prevList.filter((item) => item.id !== next.id)
      activeBotSessionsByBot = new Map(activeBotSessionsByBot)
      if (filtered.length === 0) activeBotSessionsByBot.delete(botId)
      else activeBotSessionsByBot.set(botId, filtered)
      activeBotSessionIds = new Set(activeBotSessionIds)
      activeBotSessionIds.delete(next.id)
    }
  }

  let botWorkRelated = prevIndex.botWorkRelated
  let botWorkTrees = prevIndex.botWorkTrees
  if (prevIndex.botWorkRelatedIds.has(next.id)) {
    botWorkRelated = replaceInList(botWorkRelated, next.id, next)
    botWorkTrees = undefined
  }

  let remotePersisted = prevIndex.remotePersisted
  if (isRemotePersistedSummary(next, hostId)) {
    remotePersisted = replaceInList(remotePersisted, next.id, next)
  }

  let runningByHost = prevIndex.runningByHost
  let runningByHostKey = prevIndex.runningByHostKey
  const deltaHostBusy = (isHostBusySession(next) ? 1 : 0) - (isHostBusySession(prev) ? 1 : 0)
  if (deltaHostBusy !== 0) {
    runningByHost = new Map(prevIndex.runningByHost)
    const updated = Math.max(0, (runningByHost.get(hostId) ?? 0) + deltaHostBusy)
    if (updated === 0) runningByHost.delete(hostId)
    else runningByHost.set(hostId, updated)
    runningByHostKey = formatRunningByHostKey(runningByHost)
  }

  const root = topRootOf(nextById, next)
  const bucketAffected = activityBucketAffected(prev, next)
  let activityBucketVersion = prevIndex.activityBucketVersion
  if (bucketAffected) activityBucketVersion = ++nextActivityBucketVersion
  let activityRoots = prevIndex.activityRoots
  let activityTree = prevIndex.activityTree
  let activityTreePrev = prevIndex.activityTreePrev
  let activityDirtyRoots = prevIndex.activityDirtyRoots
  if (
    isActivityOrigin(root) &&
    !root.archivedAt &&
    (activityRoots.has(root.id) || isActivityActiveNode(next))
  ) {
    if (bucketAffected) {
      const stillActive = subtreeHasMatch(nextById, byParent, root.id, isActivityActiveNode)
      const wasActive = activityRoots.has(root.id)
      if (stillActive !== wasActive) {
        activityRoots = new Set(prevIndex.activityRoots)
        if (stillActive) activityRoots.add(root.id)
        else activityRoots.delete(root.id)
      }
    }
    const baseTree = activityTree ?? activityTreePrev
    if (baseTree) {
      activityTreePrev = baseTree
      activityDirtyRoots = new Set(activityDirtyRoots)
      activityDirtyRoots.add(root.id)
      activityTree = undefined
    }
  }

  let archivedProjectActivity = prevIndex.archivedProjectActivity
  let archivedScratchActivity = prevIndex.archivedScratchActivity
  const isInArchivedChain =
    next.archivedAt != null || (next.parentId !== null && sessionArchived(nextById, next.id))
  if (isInArchivedChain) {
    if (next.scratch) {
      if (archivedScratchActivity.has(hostId)) {
        archivedScratchActivity = new Map(archivedScratchActivity)
        archivedScratchActivity.delete(hostId)
      }
    } else if (archivedProjectActivity.size > 0) {
      archivedProjectActivity = new Map()
    }
  }

  let overviewActiveRoots = prevIndex.overviewActiveRoots
  let activeOverviewTree = prevIndex.activeOverviewTree
  if (
    isActivityOrigin(root) &&
    !root.archivedAt &&
    (overviewActiveRoots.has(root.id) || isOverviewActiveNode(next))
  ) {
    const stillActive = subtreeHasMatch(nextById, byParent, root.id, isOverviewActiveNode)
    const wasActive = overviewActiveRoots.has(root.id)
    if (stillActive !== wasActive) {
      overviewActiveRoots = new Set(prevIndex.overviewActiveRoots)
      if (stillActive) overviewActiveRoots.add(root.id)
      else overviewActiveRoots.delete(root.id)
    }
    activeOverviewTree = undefined
  }

  let localHarnessCounts = prevIndex.localHarnessCounts
  let harnessCountsByHost = prevIndex.harnessCountsByHost
  let harnessRunningKey = prevIndex.harnessRunningKey
  const deltaRunning =
    (isRunningStatus(next.status) ? 1 : 0) - (isRunningStatus(prev.status) ? 1 : 0)
  if (deltaRunning !== 0) {
    const harnessId = harnessOf(next.agentId)
    const prevList = prevIndex.harnessCountsByHost.get(hostId) ?? EMPTY_HARNESS_COUNTS
    const nextList = prevList.map((entry) =>
      entry.harnessId === harnessId
        ? internHarnessCount(harnessId, entry.total, Math.max(0, entry.running + deltaRunning))
        : entry,
    )
    harnessCountsByHost = new Map(prevIndex.harnessCountsByHost)
    harnessCountsByHost.set(hostId, nextList)
    if (hostId === null) localHarnessCounts = nextList
    harnessRunningKey = formatHarnessRunningKey(harnessCountsByHost)
  }

  return {
    byProject,
    byOwner,
    byParent,
    scratchByHost,
    hasListedScratchByHost: prevIndex.hasListedScratchByHost,
    pinnedRelated,
    pinnedIds: prevIndex.pinnedIds,
    needsYouRelated,
    needsYouIds: prevIndex.needsYouIds,
    waitingSessions,
    waitingSessionIds,
    runningNowSessions,
    runningNowIds,
    activeBotSessionsByBot,
    activeBotSessionIds,
    botWorkRelated,
    botWorkRelatedIds: prevIndex.botWorkRelatedIds,
    activityRoots,
    overviewActiveRoots,
    runningByHost,
    runningByHostKey,
    activeBrowserIds: prevIndex.activeBrowserIds,
    remotePersisted,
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

export const useSessionsStore = create<SessionsStore>()((set, get) => ({
  byId: {},
  regeneratingTitles: {},
  loaded: false,
  error: null,
  setAll(summaries, hostId = null, options) {
    // Cancel pending batched summaries for this host so stale events do not overwrite the refresh.
    cancelPendingSummariesWhere((summary) => hostOfPath(summary.projectPath) === hostId)
    const incoming: [string, SessionSummary][] = []
    for (const summary of summaries) {
      archivedLazyBridge?.notePresent(summary.id)
      const pending = deleting.get(summary.id)
      if (pending) {
        pending.summary = summary
        continue
      }
      incoming.push([summary.id, listed(summary)])
    }
    const openIds = options?.clearHydrated ? null : openSessionIdsReader?.()
    set((state) => {
      // Preserve archived sessions currently open in panes (plus their ancestor/family chain) so
      // host reconnects and refreshes do not blank out an open archived session view.
      let keepOpenIds: Set<string> | null = null
      if (openIds && openIds.size > 0) {
        for (const id of openIds) {
          const existing = state.byId[id]
          if (!existing || hostOfPath(existing.projectPath) !== hostId) continue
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
      // The list leaves out routine runs and task steps; ones already open stay for their view, and
      // their removal comes as a session.removed event.
      const kept = (summary: SessionSummary) =>
        hostOfPath(summary.projectPath) !== hostId ||
        (hostId === null && (summary.origin === 'routine' || summary.origin === 'task')) ||
        (keepOpenIds !== null && keepOpenIds.has(summary.id))
      return {
        byId: {
          ...Object.fromEntries(Object.entries(state.byId).filter(([, summary]) => kept(summary))),
          ...Object.fromEntries(incoming),
        },
        loaded: hostId === null ? true : state.loaded,
        error: hostId === null ? null : state.error,
      }
    })
  },
  upsert(summary, options) {
    get().upsertMany([summary], options)
  },
  upsertMany(summaries, options) {
    if (summaries.length === 0) return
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
      let nextIndex: SessionIndex | null | undefined = sessionIndexes.get(state.byId)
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
          if (!isOpen || (prev && !prev.archivedAt)) {
            toEvict.push(next.id)
          }
        } else if (lazyHost && next.archivedAt === null && (!prev || prev.archivedAt !== null)) {
          statsHosts.add(summaryHost)
        }
        if (prev && sameSummary(prev, next)) continue
        byId ??= { ...state.byId }
        byId[summary.id] = next
        if (prev && nextIndex) {
          nextIndex = updateIndexForUpsert(byId, nextIndex, prev, next)
        } else {
          nextIndex = null
        }
      }
      if (!byId) return state
      if (nextIndex) sessionIndexes.set(byId, nextIndex)
      return { byId }
    })
    for (const id of toEvict) {
      if (!archiving.has(id) && !openSessionIdsReader?.().has(id)) {
        get().evictArchivedSubtree(id)
      }
    }
    for (const hostId of statsHosts) {
      archivedLazyBridge?.scheduleStatsRefresh(hostId)
    }
  },
  evictArchivedSubtree(sessionId) {
    const current = get().byId
    if (!(sessionId in current)) return
    const openIds = openSessionIdsReader?.()
    const protectedIds = new Set<string>()
    if (openIds && openIds.size > 0) {
      for (const openId of openIds) {
        let cursor: SessionSummary | undefined = current[openId]
        while (cursor && !protectedIds.has(cursor.id)) {
          protectedIds.add(cursor.id)
          cursor = cursor.parentId ? current[cursor.parentId] : undefined
        }
      }
    }
    const ids = collectSubtreeIds(current, sessionId).filter((id) => !protectedIds.has(id))
    if (ids.length === 0) return
    for (const id of ids) {
      const summary = current[id]
      if (summary) recordEvictedArchivedActivity(summary)
    }
    for (const id of ids) cancelPendingSummary(id)
    set((state) => {
      let byId: Record<string, SessionSummary> | null = null
      let regeneratingTitles: Record<string, true> | null = null
      for (const id of ids) {
        if (id in state.byId) {
          byId ??= { ...state.byId }
          delete byId[id]
        }
        if (id in state.regeneratingTitles) {
          regeneratingTitles ??= { ...state.regeneratingTitles }
          delete regeneratingTitles[id]
        }
      }
      if (!byId && !regeneratingTitles) return state
      return {
        ...(byId ? { byId } : {}),
        ...(regeneratingTitles ? { regeneratingTitles } : {}),
      }
    })
  },
  remove(sessionId) {
    cancelPendingSummary(sessionId)
    deleting.delete(sessionId)
    set((state) => {
      const hasSummary = sessionId in state.byId
      const hasRegenerating = sessionId in state.regeneratingTitles
      if (!hasSummary && !hasRegenerating) return state
      const next: Partial<SessionsStore> = {}
      if (hasSummary) {
        const byId = { ...state.byId }
        delete byId[sessionId]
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
    cancelPendingSummary(sessionId)
    for (const id of leave) cancelPendingSummary(id)
    const at = Date.now()
    archiving.set(sessionId, at)
    const targetParent = get().byId[sessionId]?.parentId ?? null
    const parents = new Map<string, string>()
    for (const id of leave) {
      const parentId = get().byId[id]?.parentId
      if (!parentId) continue
      parents.set(id, parentId)
      leaving.set(id, { at, parentId, targetParent, reported: parentId })
    }
    const mark = (from: number | null, to: number | null) =>
      set((state) => {
        const summary = state.byId[sessionId]
        if (!summary || summary.archivedAt !== from) return state
        return { byId: { ...state.byId, [sessionId]: { ...summary, archivedAt: to } } }
      })
    const reparent = (ids: readonly string[], back: boolean) =>
      set((state) => {
        const byId = { ...state.byId }
        for (const id of ids) {
          const summary = byId[id]
          const parentId = parents.get(id)
          if (summary && parentId) {
            byId[id] = { ...summary, parentId: back ? parentId : targetParent }
          }
        }
        return { byId }
      })
    mark(null, at)
    reparent([...parents.keys()], false)
    return (archived) => {
      if (archiving.get(sessionId) !== at) return
      archiving.delete(sessionId)
      // A host from before archiving alone archives the whole tree, and says nothing of the
      // sub-sessions, which go back under the session.
      const back = [...parents.keys()].filter((id) => {
        const left = leaving.get(id)
        if (left?.at !== at) return false
        leaving.delete(id)
        return !archived || left.reported !== left.targetParent
      })
      if (!archived) mark(at, null)
      reparent(back, true)
      if (archived) {
        const current = get().byId[sessionId]
        const summaryHost = current ? hostOfSession(current) : null
        if (current && archivedLazyBridge?.hostSupportsLazy(summaryHost)) {
          if (!openSessionIdsReader?.().has(sessionId)) {
            get().evictArchivedSubtree(sessionId)
          }
          archivedLazyBridge.scheduleStatsRefresh(summaryHost)
        }
      }
    }
  },
  deleteNow(sessionId) {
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
      const byId = { ...state.byId }
      let changed = false
      for (const id of ids) {
        if (id in byId) {
          delete byId[id]
          changed = true
        }
      }
      return changed ? { byId } : state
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
      set((state) => {
        const byId = { ...state.byId }
        let changed = false
        for (const summary of restored) {
          if (summary.id in byId) continue
          byId[summary.id] = listed(summary)
          changed = true
        }
        return changed ? { byId } : state
      })
    }
  },
}))

registerSummaryFrameHandlers(
  (summaries) => useSessionsStore.getState().upsertMany(summaries),
  (id) => useSessionsStore.getState().byId[id],
)

/**
 * Updates a session's unread attention state optimistically in the local store and persists the
 * change through its owning host, rolling back only if the host request fails while the
 * optimistic value still stands.
 */
export async function markSessionUnread(sessionId: string, unread: boolean): Promise<void> {
  cancelPendingSummary(sessionId)
  const prev = useSessionsStore.getState().byId[sessionId]
  const target = unread ? 'unread' : 'none'
  const optimistic =
    prev !== undefined &&
    ((unread && prev.attention === 'none') || (!unread && prev.attention === 'unread'))
  if (optimistic) {
    useSessionsStore.getState().upsert({ ...prev, attention: target })
  }
  try {
    await host('sessions.markUnread', { sessionId, unread })
  } catch (error) {
    if (optimistic) {
      const current = useSessionsStore.getState().byId[sessionId]
      if (current && current.attention === target) {
        useSessionsStore.getState().upsert({ ...current, attention: prev.attention })
      }
    }
    throw error
  }
}

/** Marks multiple sessions as read in parallel, settling each host update independently. */
export async function markSessionsRead(sessionIds: readonly string[]): Promise<void> {
  const unique = [...new Set(sessionIds)]
  if (unique.length === 0) return
  await Promise.allSettled(unique.map((sessionId) => markSessionUnread(sessionId, false)))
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

/** Dismisses multiple interrupted sessions in parallel, settling each host update independently. */
export async function dismissInterruptedSessions(sessionIds: readonly string[]): Promise<void> {
  const unique = [...new Set(sessionIds)]
  if (unique.length === 0) return
  await Promise.allSettled(unique.map((sessionId) => dismissInterruptedSession(sessionId)))
}

/** Explicitly resumes an interrupted session on its owning host via a one-click user action. */
export async function resumeInterruptedSession(sessionId: string): Promise<{ resumed: boolean }> {
  return await host('sessions.resumeInterrupted', { sessionId })
}

/** Whether a folder is the scratch folder of a session started with No project. */
export function isScratchFolder(byId: Record<string, SessionSummary>, path: string): boolean {
  const list = indexOf(byId).byProject.get(path)
  return list ? list.some((s) => s.scratch) : false
}

export interface SessionNode {
  summary: SessionSummary
  /**
   * The sub-sessions the user started, one level deep: a sub-session's own sub-sessions list here
   * too, by when they were created.
   */
  children: SessionNode[]
  /** The agent's sub-agents of this session, which its row shows as a badge rather than as rows. */
  subagents: SessionSummary[]
  /** Pending permission requests here, in its sub-agents and in its sub-sessions. */
  permissionCount: number
  /** Whether this session or one of its sub-sessions is running; sub-agents run on its badge. */
  running: boolean
  /** The same two for the row alone, with its sub-agents' requests but not its sub-sessions'. */
  own: { permissionCount: number; running: boolean }
}

/** The host a session is on, null being this computer. */
export function hostOfSession(summary: Pick<SessionSummary, 'projectPath'>): string | null {
  return hostOfPath(summary.projectPath)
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
      ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
      index.scratchTrees.set(hostId, cached)
    }
    return cached
  }
  if (!shownBotIds || shownBotIds.size === 0) {
    let cached = index.projectTrees.get(projectPath)
    if (!cached) {
      cached = buildTree(
        byId,
        index.byProject.get(projectPath) ?? EMPTY_SUMMARIES,
        (s) => projectListedSession(s) && s.projectPath === projectPath,
        (s) => !isGloballyPinned(s) && !s.archivedAt,
      ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
      index.projectTrees.set(projectPath, cached)
    }
    return cached
  }
  return buildTree(
    byId,
    index.byProject.get(projectPath) ?? EMPTY_SUMMARIES,
    (s) => projectListedSession(s, shownBotIds) && s.projectPath === projectPath,
    (s) => !isGloballyPinned(s) && !s.archivedAt,
  ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
}

/**
 * Session tree for a sidebar project group, combining its primary folder, additional source
 * folders, and historical sessions owned by it whose secondary folder was later removed.
 */
export function projectSessionTree(
  byId: Record<string, SessionSummary>,
  project: Project,
  allProjects?: readonly Project[],
  shownBotIds?: ReadonlySet<string>,
): SessionNode[] {
  const index = indexOf(byId)
  const folders = projectFolders(project)
  const owned = index.byOwner.get(project.path)
  if (folders.length === 1 && (!owned || owned.length === 0)) {
    return sessionTree(byId, project.path, null, shownBotIds)
  }
  const candidates = projectGroupSummaries(byId, project, null, allProjects)
  return buildTree(
    byId,
    candidates,
    (s) =>
      projectListedSession(s, shownBotIds) &&
      !s.scratch &&
      (projectOwnsPath(project, s.projectPath) ||
        (s.projectOwner === project.path &&
          (!allProjects ||
            (findProjectForPath(allProjects, s.projectPath)?.path ?? project.path) ===
              project.path))),
    (s) => !isGloballyPinned(s) && !s.archivedAt,
  ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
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
  shownBotIds?: ReadonlySet<string>,
): SessionNode[] {
  if (
    project &&
    (projectFolders(project).length !== 1 || summaries.some((s) => s.projectOwner === project.path))
  ) {
    return projectSessionTree(
      Object.fromEntries(summaries.map((s) => [s.id, s])),
      project,
      allProjects,
      shownBotIds,
    )
  }
  const ids = new Set(summaries.map((s) => s.id))
  const path = project?.path ?? null
  return buildTree(
    ids,
    summaries,
    path === null
      ? (s) => listedOrigin(s) && s.scratch && hostOfSession(s) === hostId
      : (s) => projectListedSession(s, shownBotIds) && s.projectPath === path,
    (s) => !isGloballyPinned(s) && !s.archivedAt,
  ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
}

/** The globally pinned sessions across the projects as trees, in the order they were pinned. */
export function pinnedTree(byId: Record<string, SessionSummary>): SessionNode[] {
  const index = indexOf(byId)
  index.pinnedTree ??= buildTree(
    byId,
    index.pinnedRelated,
    (s) => listedOrigin(s),
    (s) => isGloballyPinned(s) && !s.archivedAt,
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
    const built: SessionNode = {
      summary: rootSummary,
      children: [],
      subagents: [],
      permissionCount: own.permissionCount,
      running: own.running,
      own,
    }
    return prevNode && sameNode(prevNode, built) ? prevNode : built
  }
  const candidates = collectSubtrees(byId, byParent, new Set([rootId]))
  const nodes = buildTree(
    byId,
    candidates,
    (s) => isActivityOrigin(s),
    (s) => !s.archivedAt,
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
        const rebuilt = buildActivityRootNode(byId, index.byParent, id, prevNode)
        if (rebuilt) next.push(rebuilt)
      }
    }
    for (const rootId of dirty) {
      if (seen.has(rootId) || !index.activityRoots.has(rootId)) continue
      const rebuilt = buildActivityRootNode(byId, index.byParent, rootId)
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
  ).sort((a, b) => b.summary.updatedAt - a.summary.updatedAt)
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
  const seen = new Set<string>()
  let current: SessionSummary | undefined = byId[sessionId]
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
  const row = (summary: SessionSummary, nested: SessionNode[]): SessionNode => {
    const own = {
      permissionCount: summary.permissionCount + agentWaits(summary.id),
      running: isActive(summary),
    }
    return {
      summary,
      children: nested,
      subagents: kids(summary.id).filter((child) => child.origin === 'subagent'),
      permissionCount: own.permissionCount + nested.reduce((n, k) => n + k.permissionCount, 0),
      running: own.running || nested.some((k) => k.running),
      own,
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
    a.own.permissionCount === b.own.permissionCount &&
    a.own.running === b.own.running &&
    a.subagents.length === b.subagents.length &&
    a.subagents.every((agent, i) => agent === b.subagents[i]) &&
    a.children.length === b.children.length &&
    a.children.every((child, i) => sameNode(child, b.children[i]!))
  )
}

/**
 * A row of a sidebar group: a session with its sub-sessions, or a task with its steps and, when a
 * suggestion card in it started the task, the conversation it started from, whose row it took.
 */
export type SidebarRow =
  | { kind: 'session'; id: string; node: SessionNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: SessionNode }

function buildSidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
): SidebarRow[] {
  const byId = new Map(nodes.map((node) => [node.summary.id, node]))
  const origins = new Map<string, SessionNode>()
  const taken = new Set<string>()
  for (const task of [...tasks].sort((a, b) => b.createdAt - a.createdAt)) {
    const id = task.from?.sessionId
    const node = id ? byId.get(id) : undefined
    if (!node || taken.has(node.summary.id)) continue
    origins.set(task.id, node)
    taken.add(node.summary.id)
  }
  return [
    ...nodes
      .filter((node) => !taken.has(node.summary.id))
      .map((node): SidebarRow => ({ kind: 'session', id: node.summary.id, node })),
    ...tasks.map((task): SidebarRow => {
      const origin = origins.get(task.id)
      return origin
        ? { kind: 'task', id: task.id, task, origin }
        : { kind: 'task', id: task.id, task }
    }),
  ]
}

/**
 * A group's sessions and tasks in one list, by `order` of each. A task started from a session of
 * the same list takes that session's row, the session hanging under it; one session goes under
 * one task, the latest.
 */
export function sidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
  order: (row: SidebarRow) => number,
): SidebarRow[] {
  return buildSidebarRows(nodes, tasks).sort((a, b) => order(a) - order(b))
}

/** Latest activity first, as a project's group lists its rows; a task counts its conversation's. */
export const byActivity = (row: SidebarRow): number => -rowUpdatedAt(row)

/** In the order they were pinned, as Pinned lists its rows. */
export const byPin = (row: SidebarRow): number => rowPinnedAt(row)

function rowUpdatedAt(row: SidebarRow): number {
  return row.kind === 'session'
    ? row.node.summary.updatedAt
    : Math.max(row.task.updatedAt, row.origin?.summary.updatedAt ?? 0)
}

function rowCreatedAt(row: SidebarRow): number {
  return row.kind === 'session' ? row.node.summary.createdAt : row.task.createdAt
}

function rowPinnedAt(row: SidebarRow): number {
  return (row.kind === 'session' ? row.node.summary.pinnedAt : row.task.pinnedAt) ?? 0
}

function rowTitle(row: SidebarRow): string {
  return row.kind === 'session'
    ? sessionTitle(row.node.summary)
    : row.task.title?.trim() || row.task.id
}

function toSortableRow(row: SidebarRow, needTitle = true): SortableSidebarRow {
  return {
    id: row.id,
    projectPinned: row.kind === 'session' && isProjectPinned(row.node.summary),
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
 * `customOrder`.
 */
export function sortedSidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
  mode: PinnedSessionSortMode,
  customOrder?: readonly string[],
  unlistedPlacement: 'top' | 'bottom' = 'top',
  locale?: string,
): SidebarRow[] {
  const rows = buildSidebarRows(nodes, tasks)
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
  /** Session IDs holding unsent composer drafts; defaults to live `draftedIds()` when omitted. */
  draftedIds?: ReadonlySet<string>
  /** Bot IDs whose project work sessions default to shown in the project sidebar. */
  shownBotIds?: ReadonlySet<string>
  /** Collect pinned items from all shown hosts into one top-level Pinned group. */
  globalPins?: boolean
}

/** The key of a host's No project group; this computer's is `NO_PROJECT_GROUP`. */
export function noProjectGroup(hostId: string | null): string {
  return hostId === null ? NO_PROJECT_GROUP : `${NO_PROJECT_GROUP}:${hostId}`
}

/** The key of a host's heading in `collapsedProjects`; no folder's path can take it. */
export function hostGroup(hostId: string | null): string {
  return `host:${hostId ?? THIS_COMPUTER}`
}

/** 仅在多机分组视图（展示 2 台及以上主机）时渲染可折叠的主机分组头。 */
function hasHostHeadings(view: SidebarView): boolean {
  return (view.hosts?.length ?? 0) > 1
}

function pinsUnderHost(view: SidebarView): boolean {
  return hasHostHeadings(view) && !view.globalPins
}

interface SessionProjectPathIndex {
  byPrimaryPath: Map<string, Project>
  byAnyPath: Map<string, Project>
}

const sessionProjectPathIndexes = new WeakMap<readonly Project[], SessionProjectPathIndex>()

function sessionProjectPathIndexOf(projects: readonly Project[]): SessionProjectPathIndex {
  let index = sessionProjectPathIndexes.get(projects)
  if (index) return index
  const byPrimaryPath = new Map<string, Project>()
  const byAnyPath = new Map<string, Project>()
  for (const project of projects) {
    if (!byPrimaryPath.has(project.path)) byPrimaryPath.set(project.path, project)
    if (!byAnyPath.has(project.path)) byAnyPath.set(project.path, project)
  }
  for (const project of projects) {
    const folders = project.folders
    if (!folders) continue
    for (const folder of folders) {
      if (!byAnyPath.has(folder)) byAnyPath.set(folder, project)
    }
  }
  index = { byPrimaryPath, byAnyPath }
  sessionProjectPathIndexes.set(projects, index)
  return index
}

function lookupProjectForSessionIndexed(
  index: SessionProjectPathIndex,
  session: Pick<SessionSummary, 'projectPath' | 'projectOwner'>,
): Project | undefined {
  return (
    index.byAnyPath.get(session.projectPath) ??
    (session.projectOwner ? index.byPrimaryPath.get(session.projectOwner) : undefined)
  )
}

function isSessionInArchivedProjectIndexed(
  session: Pick<SessionSummary, 'scratch' | 'projectPath' | 'projectOwner'>,
  index: SessionProjectPathIndex,
): boolean {
  if (session.scratch) return false
  const owner = lookupProjectForSessionIndexed(index, session)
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
    const prev = cached.get(task.projectPath) ?? 0
    if (candidate > prev) cached.set(task.projectPath, candidate)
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
  for (const target of [summary.projectPath, summary.projectOwner]) {
    if (!target) continue
    const prev = evictedArchivedProjectActivity.get(target) ?? 0
    if (activityAt > prev) {
      evictedArchivedProjectActivity.set(target, activityAt)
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
  const folders = projectFolders(project)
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
      for (const folder of folders) {
        const evicted = evictedArchivedProjectActivity.get(folder) ?? 0
        if (evicted > latest) latest = evicted
      }
    }
    const projectIndex = sessionProjectPathIndexOf(allProjects)
    const candidates = projectGroupSummaries(byId, project, null, allProjects)
    for (const summary of candidates) {
      if (summary.parentId === null) {
        if (summary.archivedAt == null) continue
        if (!projectListedSession(summary, shownBotIds) || summary.scratch) continue
        if (
          !projectOwnsPath(project, summary.projectPath) &&
          !(
            summary.projectOwner === project.path &&
            (projectIndex.byAnyPath.get(summary.projectPath)?.path ?? project.path) === project.path
          )
        ) {
          continue
        }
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
      if (
        !projectOwnsPath(project, root.projectPath) &&
        !(
          root.projectOwner === project.path &&
          (projectIndex.byAnyPath.get(root.projectPath)?.path ?? project.path) === project.path
        )
      ) {
        continue
      }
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
  for (const folder of folders) {
    const candidate = taskActivity.get(folder) ?? 0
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
  } = params
  const unpinned = projects.filter((project) => project.pinnedAt == null)
  const scratchTree = !pinned ? sessionTree(byId, null, hostId) : []
  const includeNoProject = !pinned && scratchTree.length > 0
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
              listedTasks(tasks, projectFolders(project)),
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
  const reachable = (path: string) => {
    const hostId = hostOfPath(path)
    return !(hostId !== null && view.away?.includes(hostId))
  }

  return collectVisibleSidebarOrder<Project, SessionNode, SidebarRow>(view, {
    needsYouRows: () =>
      sidebarRows(
        needsYouTree(byId).filter((n) => shown(n) && reachable(n.summary.projectPath)),
        needingTasks(tasks).filter((t) => shownTask(t) && reachable(t.projectPath)),
        byActivity,
      ),
    pinnedFolders: () => pinnedFolders(visibleProjects, noProjects, hosts),
    pinnedRows: (hostId) =>
      sortedSidebarRows(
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
      ),
    hostEntries: (hostId) => {
      const own = visibleProjects.filter((p) => p.pinnedAt == null && hostOfPath(p.path) === hostId)
      const groups = hostProjectGroups(projectGroups, hostId)
      return hostOrderedSidebarEntries({
        mode: view.projectSort ?? 'manual',
        hostId,
        projects: own,
        allProjects: projects,
        groups,
        noProjectPinned: noProjectPinned(noProjects, hostId),
        noProjectLastActivityAt: noProjects[noProjectKey(hostId)]?.lastActivityAt,
        away: hostId !== null && (view.away?.includes(hostId) ?? false),
        byId,
        tasks,
        shownBotIds: view.shownBotIds,
      })
    },
    projectRows: (project) => {
      const sortMode = projectSessionSort(project)
      return prioritizeDraftRows(
        sortedSidebarRows(
          projectSessionTree(byId, project, projects, view.shownBotIds),
          listedTasks(tasks, projectFolders(project)),
          sortMode,
          project.sessionOrder,
          'top',
        ),
        activeDraftedIds,
        { sortMode },
      )
    },
    noProjectRows: (hostId) => {
      const sortMode = noProjectSessionSort(noProjects, hostId)
      return prioritizeDraftRows(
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
    },
    isTaskExpanded: (row) => taskExpanded(view, row.id, byId, row.origin?.summary.id),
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

function latestAdoptingTask(
  groupTasks: readonly TaskSummary[],
  rootSessionId: string,
): TaskSummary | undefined {
  let latest: TaskSummary | undefined
  for (const task of groupTasks) {
    if (task.from?.sessionId !== rootSessionId) continue
    if (!latest || task.createdAt > latest.createdAt) latest = task
  }
  return latest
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
  const s = byId[sessionId]
  if (
    !s ||
    s.archivedAt ||
    !(s.scratch ? listedOrigin(s) : projectListedSession(s, view.shownBotIds)) ||
    s.origin === 'subagent' ||
    s.parentId
  ) {
    return false
  }
  const hosts = view.hosts ?? [null]
  const hostId = hostOfSession(s)
  if (!hosts.includes(hostId)) return false
  // If any task adopted this session as its origin, let the targeted group check handle it.
  for (const key in tasks) {
    if (tasks[key]?.from?.sessionId === sessionId) return false
  }
  // With host headings and per-host pins, pins sit under their host's heading; with globalPins on,
  // pins collect into the top-level Pinned group above the hosts.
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
  const isArchivedPath = (path: string) => {
    const owner = projectIndex.byAnyPath.get(path)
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
    if (task.pinnedAt != null) return !pinsHiddenFor(hostId)
    const project = projectIndex.byAnyPath.get(task.projectPath)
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
                if (front === root.id && taskExpanded(view, adopting.id, byId, root.id)) return true
              } else if (
                front === root.id ||
                (Boolean(view.expandedParents[root.id]) &&
                  rootNode.children.some((child) => child.summary.id === front))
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
            const rootNode = projectSessionTree(byId, project, projects, view.shownBotIds).find(
              (node) => node.summary.id === root.id,
            )
            if (rootNode) {
              const adopting = latestAdoptingTask(
                listedTasks(tasks, projectFolders(project)),
                root.id,
              )
              if (adopting) {
                if (front === root.id && taskExpanded(view, adopting.id, byId, root.id)) return true
              } else if (
                front === root.id ||
                (Boolean(view.expandedParents[root.id]) &&
                  rootNode.children.some((child) => child.summary.id === front))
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
    let originId: string | undefined
    if (task.pinnedAt != null) {
      if (pinsHiddenFor(hostId)) return false
      if (task.from?.sessionId) {
        const candidateOrigin = task.from.sessionId
        const groupTasks = pinnedTasks(tasks).filter(
          (t) => shownTask(t) && (!pinsUnderHost(view) || hostOfPath(t.projectPath) === hostId),
        )
        if (
          latestAdoptingTask(groupTasks, candidateOrigin)?.id === task.id &&
          pinnedTree(byId).some(
            (node) =>
              node.summary.id === candidateOrigin &&
              shownNode(node) &&
              (!pinsUnderHost(view) || hostOfSession(node.summary) === hostId),
          )
        ) {
          originId = candidateOrigin
        }
      }
    } else {
      const project = projectIndex.byAnyPath.get(task.projectPath)
      if (!project || isProjectArchived(project)) return false
      if (!isProjectFolderExpanded(view, project, hostId, projectGroups)) return false
      if (task.from?.sessionId) {
        const candidateOrigin = task.from.sessionId
        const groupTasks = listedTasks(tasks, projectFolders(project))
        if (
          latestAdoptingTask(groupTasks, candidateOrigin)?.id === task.id &&
          projectSessionTree(byId, project, projects, view.shownBotIds).some(
            (node) => node.summary.id === candidateOrigin,
          )
        ) {
          originId = candidateOrigin
        }
      }
    }
    if (!taskExpanded(view, task.id, byId, originId)) return false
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
 * step's; otherwise the first group header, then no stop at all while the list has no rows.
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
  const visibleProjects = activeProjects(projects)
  const isArchivedPath = (path: string) => {
    const owner = projectIndex.byAnyPath.get(path)
    return owner !== undefined && isProjectArchived(owner)
  }
  const shown = (node: SessionNode) =>
    hosts.includes(hostOfSession(node.summary)) &&
    !isSessionInArchivedProjectIndexed(node.summary, projectIndex)
  const shownTask = (task: TaskSummary) =>
    hosts.includes(hostOfPath(task.projectPath)) && !isArchivedPath(task.projectPath)
  // A pinned No project shows only while it has sessions; a pinned project shows without.
  const hasPins = (on: readonly (string | null)[]) =>
    pinnedFolders(visibleProjects, noProjects, on).some(
      (folder) => folder.project || sessionTree(byId, null, folder.hostId).length > 0,
    ) ||
    pinnedTree(byId).some((node) => shown(node) && on.includes(hostOfSession(node.summary))) ||
    pinnedTasks(tasks).some((task) => shownTask(task) && on.includes(hostOfPath(task.projectPath)))
  // With per-host pins under host headings, each host's heading takes the stop for its pins.
  if (!pinsUnderHost(view) && hasPins(hosts)) return { kind: 'group', key: PINNED_GROUP }
  let firstStopKey: string | undefined
  for (const hostId of hosts) {
    if (
      hasHostHeadings(view) &&
      (view.collapsedProjects[hostGroup(hostId)] || (pinsUnderHost(view) && hasPins([hostId])))
    ) {
      return { kind: 'group', key: hostGroup(hostId) }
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
      away: hostId !== null && (view.away?.includes(hostId) ?? false),
      byId,
      tasks,
      shownBotIds: view.shownBotIds,
    })
    for (const entry of entries) {
      if (entry.kind === 'no-project') {
        return { kind: 'group', key: entry.key }
      }
      if (entry.kind === 'project') {
        firstStopKey ??= entry.key
        if (
          projectSessionTree(byId, entry.project, projects, view.shownBotIds).length > 0 ||
          listedTasks(tasks, projectFolders(entry.project)).length > 0
        ) {
          return { kind: 'group', key: entry.key }
        }
        continue
      }
      firstStopKey ??= entry.key
      if (view.collapsedProjects[entry.key]) {
        const hasActivity = entry.projects.some(
          (p) =>
            projectSessionTree(byId, p, projects, view.shownBotIds).length > 0 ||
            listedTasks(tasks, projectFolders(p)).length > 0,
        )
        if (hasActivity) return { kind: 'group', key: entry.key }
        continue
      }
      const project = entry.projects.find(
        (p) =>
          projectSessionTree(byId, p, projects, view.shownBotIds).length > 0 ||
          listedTasks(tasks, projectFolders(p)).length > 0,
      )
      if (project) return { kind: 'group', key: project.path }
    }
  }
  return firstStopKey ? { kind: 'group', key: firstStopKey } : null
}

export function sessionTitle(summary: Pick<SessionSummary, 'title'>): string {
  return summary.title?.trim() || i18n.t('app:newSession')
}
