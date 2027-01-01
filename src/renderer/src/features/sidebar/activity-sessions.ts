import type { TFunction } from 'i18next'
import { collectWorkflowStepSessions, hasWorkflowSessionWaiting } from '@shared/activity-workflow'
import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  isWaitingBackground,
  showsFailure,
  type Project,
  type SessionSummary,
} from '@shared/agent-host'
import { botWorkInActivity } from '@shared/bot-open-work'
import {
  botChatOfSession,
  botChats,
  botDefaultChat,
  botRequestChatSession,
  isBotRequestAwaitingApproval,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import {
  activityVisibleOrder,
  completedKey,
  type ActivityOrderNode,
} from '@shared/completed-selection'
import { canArchiveSession } from '@shared/session-archive'
import { resolveParentRowExpansion } from '@shared/sidebar-collapsed'
import { getProjectOwnershipIndex, type ProjectOwnershipIndex } from '@shared/project-ownership'
import type { TaskSummary } from '@shared/workflow'
import { projectNameHints } from '@renderer/features/session/project-names'
import { taskRowStatus } from '@renderer/features/tasks/model'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isProjectArchived } from '@renderer/stores/projects'
import { keepSameNodes } from '@renderer/stores/session-nodes'
import {
  activeActivityTree,
  childSummaries,
  hostOfSession,
  isPersistentCompletedSummary,
  listedOrigin,
  sessionSubagents,
  sideChatsOf,
  type SessionNode,
} from '@renderer/stores/sessions'
import { rowStatus, type Background, type RowStatus } from './row-status'

/**
 * Activity priority buckets for the sidebar Activity view:
 * - `waiting`: sessions awaiting user approval or input (always pinned to the top)
 * - `interrupted`: sessions interrupted while running by a restart, update, or crash
 * - `running`: sessions actively running a turn or starting up
 * - `background`: sessions idle between turns with background commands, sub-agents, monitors, or schedules
 * - `completed`: unarchived sessions and workflow tasks that finished a run, plus unread Bot chats
 */
export type ActivityBucket = 'waiting' | 'interrupted' | 'running' | 'background' | 'completed'

const BUCKET_RANK: Record<ActivityBucket, number> = {
  waiting: 0,
  interrupted: 1,
  running: 2,
  background: 3,
  completed: 4,
}

export interface ActivitySession {
  kind: 'session'
  id: string
  node: SessionNode
  bucket: ActivityBucket
  status: RowStatus
  hostId: string | null
  /** 所属项目展示名（重名时带目录消歧提示）；无项目或 Bot 对话（bot_main）时为 null。 */
  projectName: string | null
  /** 归属 Bot ID（仅 bot_main / bot_work 存在）。 */
  botId: string | null
  /** Bot 会话角色：主对话（main）、Bot 启动的工作会话（work）或普通会话（null）。 */
  botRole: 'main' | 'work' | null
  /** 归属 Bot 展示名称（优先取最新 BotView 名称，回退会话快照 botName）。 */
  botName: string | null
  /** 会话及其活跃子会话中最近一次更新时间戳。 */
  updatedAt: number
}

/** 活动视图中的 Workflow 任务条目（按单个任务计为一条顶层活动，不随并行步骤数重复计数）。 */
export interface ActivityTask {
  kind: 'task'
  id: string
  task: TaskSummary
  stepSessions: readonly SessionSummary[]
  bucket: ActivityBucket
  status: RowStatus
  hostId: string | null
  /** 所属项目展示名（重名时带目录消歧提示），无项目时为 null。 */
  projectName: string | null
  /** 任务自身与步骤会话中最近一次活跃时间戳。 */
  updatedAt: number
}

/** 活动视图统一条目：普通会话或 Workflow 任务。 */
export type ActivityItem = ActivitySession | ActivityTask

export interface ActivityCounts {
  waiting: number
  interrupted: number
  running: number
  background: number
  completed: number
  unreadCompleted: number
  /** True when unreadCompleted > 0 and every unread completed item comes strictly from sub-sessions. */
  unreadCompletedChildOnly?: boolean
  total: number
}

export interface ArchivableCompletedTargets {
  sessionIds: string[]
  taskIds: string[]
  total: number
}

function hasWaitingSummary(summary: SessionSummary): boolean {
  return hasWorkflowSessionWaiting(summary)
}

function hasRunningSubagent(node: SessionNode): boolean {
  if (
    node.subagents.some(
      (agent) => !agent.archivedAt && (isActivelyRunning(agent) || agent.status === 'starting'),
    )
  ) {
    return true
  }
  return node.children.some((child) => !child.summary.archivedAt && hasRunningSubagent(child))
}

function hasWaitingBackground(node: SessionNode): boolean {
  if (node.summary.archivedAt == null && isWaitingBackground(node.summary)) return true
  if (node.subagents.some((agent) => agent.archivedAt == null && isWaitingBackground(agent))) {
    return true
  }
  return node.children.some(
    (child) => child.summary.archivedAt == null && hasWaitingBackground(child),
  )
}

function activeUpdatedAt(node: SessionNode): number {
  let latest = Math.max(node.summary.updatedAt, node.summary.interrupted?.at ?? 0)
  if (node.sides) {
    for (const side of node.sides) {
      if (side.archivedAt == null && side.updatedAt > latest) latest = side.updatedAt
    }
  }
  for (const child of node.children) {
    if (child.summary.archivedAt != null) continue
    const childLatest = Math.max(child.summary.updatedAt, child.summary.interrupted?.at ?? 0)
    if (childLatest > latest) latest = childLatest
    if (child.sides) {
      for (const side of child.sides) {
        if (side.archivedAt == null && side.updatedAt > latest) latest = side.updatedAt
      }
    }
  }
  return latest
}

function pathLeafName(path: string): string | null {
  const clean = hostPath(path).replace(/[\\/]+$/, '')
  if (!clean) return null
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) || null : clean
}

interface ProjectPathIndex {
  ownership: ProjectOwnershipIndex<Project>
  visible: Project[]
  hints?: Map<string, string>
}

const projectPathIndexes = new WeakMap<readonly Project[], ProjectPathIndex>()

function projectPathIndexOf(projects: readonly Project[]): ProjectPathIndex {
  let index = projectPathIndexes.get(projects)
  if (index) return index

  const ownership = getProjectOwnershipIndex(projects)
  const visible: Project[] = []
  for (const project of projects) {
    if (!isProjectArchived(project)) visible.push(project)
  }
  index = { ownership, visible }
  projectPathIndexes.set(projects, index)
  return index
}

function projectNameHintsOf(index: ProjectPathIndex): ReadonlyMap<string, string> {
  index.hints ??= projectNameHints(index.visible)
  return index.hints
}

function lookupProjectForSession(
  index: ProjectPathIndex,
  summary: Pick<SessionSummary, 'projectPath' | 'projectOwner'> & { scratch?: boolean },
): Project | undefined {
  return index.ownership.ownerForSession(summary)
}

function isSessionInArchivedProjectIndexed(
  summary: Pick<SessionSummary, 'scratch' | 'projectPath' | 'projectOwner'>,
  index: ProjectPathIndex,
): boolean {
  if (summary.scratch) return false
  const owner = lookupProjectForSession(index, summary)
  return owner !== undefined && isProjectArchived(owner)
}

function resolveProjectName(
  summary: SessionSummary,
  index: ProjectPathIndex,
  hints: ReadonlyMap<string, string>,
): string | null {
  if (summary.scratch) return null
  const project = lookupProjectForSession(index, summary)
  if (!project) return pathLeafName(summary.projectPath)
  const hint = hints.get(project.path)
  return hint ? `${project.name} · ${hint}` : project.name
}

/** Resolves the display name of the project owning a workflow task. */
function resolveTaskProjectName(
  task: TaskSummary,
  index: ProjectPathIndex,
  hints: ReadonlyMap<string, string>,
): string | null {
  const project = index.ownership.ownerForPath(task.projectPath)
  if (!project) return pathLeafName(task.projectPath)
  const hint = hints.get(project.path)
  return hint ? `${project.name} · ${hint}` : project.name
}

/** Returns true when a workflow task belongs to an archived project. */
function isTaskInArchivedProject(task: TaskSummary, index: ProjectPathIndex): boolean {
  const project = index.ownership.ownerForPath(task.projectPath)
  return project !== undefined && isProjectArchived(project)
}

/** 收集与该 Workflow 任务关联的所有未归档步骤会话及其嵌套子会话（按 sessionId 去重）。 */
function collectTaskStepSessions(
  task: TaskSummary,
  byId: Record<string, SessionSummary>,
): SessionSummary[] {
  return collectWorkflowStepSessions(task, byId)
}

/** 计算 Workflow 任务及所属步骤会话中的最近活跃时间。 */
function activeTaskUpdatedAt(task: TaskSummary, stepSessions: readonly SessionSummary[]): number {
  let latest = task.updatedAt
  for (const session of stepSessions) {
    const at = Math.max(session.updatedAt, session.interrupted?.at ?? 0)
    if (at > latest) latest = at
  }
  return latest
}

/**
 * Classifies a workflow task into its Activity view priority bucket:
 * - manual approval, review, error, or waiting step sessions go to `waiting`;
 * - active execution goes to `running`;
 * - interrupted step sessions go to `interrupted`;
 * - background work goes to `background`;
 * - ended unarchived tasks stay in `completed` until explicitly archived.
 */
export function classifyActivityTask(
  task: TaskSummary,
  stepSessions: readonly SessionSummary[],
  activeTaskIds?: ReadonlySet<string>,
  activeSessionIds?: ReadonlySet<string>,
): { bucket: ActivityBucket; status: RowStatus } | null {
  if (task.archivedAt !== null) return null
  const status = taskRowStatus(task, stepSessions, true)
  const live = task.status === 'running'
  if (live) {
    const waitingStep = task.steps.some((s) => s.state === 'needs_you' || s.state === 'error')
    const waitingSession = stepSessions.some((s) => hasWaitingSummary(s))
    if (
      status.waiting > 0 ||
      task.needsYou ||
      task.error ||
      status.failed ||
      waitingStep ||
      waitingSession
    ) {
      return { bucket: 'waiting', status }
    }
    if (status.running || status.starting || task.running) {
      return { bucket: 'running', status }
    }
    if (status.interrupted || stepSessions.some((s) => s.interrupted != null)) {
      return { bucket: 'interrupted', status }
    }
    if (status.background !== null) {
      return { bucket: 'background', status }
    }
    // 运行态任务处于步骤交接/排队过渡期时仍保留在运行中，避免短暂从活动视图消失。
    return { bucket: 'running', status }
  }

  // Ended unarchived workflow tasks remain in Completed until explicitly archived.
  void activeTaskIds
  void activeSessionIds
  return { bucket: 'completed', status }
}

function isNodeShown(
  summary: SessionSummary,
  subagents: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  if (!activeIds || activeIds.size === 0) return false
  if (activeIds.has(summary.id)) return true
  return subagents?.some((agent) => activeIds.has(agent.id)) ?? false
}

/** 解析某 Bot 页面当前正在查看的开放对话会话 ID（未选定或已归档时回退默认对话）。 */
export function shownBotChatSessionId(
  bot: Pick<BotView, 'id' | 'chats' | 'mainSessionId' | 'createdAt'> | undefined,
  chatShown: Record<string, string> | undefined,
): string | null {
  if (!bot) return null
  const openChats = botChats(bot).filter((chat) => !chat.archived)
  const shownId = chatShown?.[bot.id]
  if (shownId) {
    const matched = openChats.find((chat) => chat.id === shownId)
    if (matched) return matched.sessionId
  }
  return botDefaultChat(bot)?.sessionId ?? openChats[0]?.sessionId ?? bot.mainSessionId
}

/** Bot 活动分类时的上下文：用于区分上报审批与 Bot 自主审批并防止重复计数。 */
export interface ClassifyActivityNodeOptions {
  /** 已上报给用户等待审批的 bot_work 会话 ID 集合。 */
  escalatedWorkIds?: ReadonlySet<string>
  /** 本轮已落入「等你处理」桶的 bot_main 会话 ID 集合。 */
  waitingBotMainIds?: ReadonlySet<string>
  /** 本轮已有 bot_main 落入「等你处理」桶的 Bot ID 集合。 */
  waitingBotIds?: ReadonlySet<string>
  /** 每个上报中的 bot_work 会话 ID 对应的目标 bot_main 会话 ID。 */
  botMainByWorkId?: ReadonlyMap<string, string>
  visitedIds?: ReadonlySet<string>
}

function isUnreadCompletedSummary(
  summary: SessionSummary,
  subagents: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  // bot_work and subagent rows never emit independent unread completed items.
  if (summary.origin === 'bot_work' || summary.origin === 'subagent') return false
  if (summary.origin === 'bot_main' && summary.empty === true && !summary.manualUnread) return false
  return (
    summary.archivedAt == null &&
    summary.attention === 'unread' &&
    !showsFailure(summary) &&
    (summary.manualUnread === true || !isNodeShown(summary, subagents, activeIds))
  )
}

function isUnreadCompletedTask(task: TaskSummary, activeTaskIds?: ReadonlySet<string>): boolean {
  const shown = !task.manualUnread && activeTaskIds?.has(task.id)
  return task.archivedAt === null && task.unread && !shown
}

function hasUnreadSide(
  sides: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  return Boolean(sides?.some((side) => isUnreadCompletedSummary(side, undefined, activeIds)))
}

const isVisited = (s: SessionSummary, v?: ReadonlySet<string>) =>
  Boolean(v?.has(s.id) && !s.archivedAt && !showsFailure(s) && s.origin !== 'bot_work') &&
  s.origin !== 'subagent'

function isCompletedNode(
  node: SessionNode,
  activeIds?: ReadonlySet<string>,
  visitedIds?: ReadonlySet<string>,
): boolean {
  if (node.summary.origin === 'bot_work') return false
  if (isPersistentCompletedSummary(node.summary)) return true
  if (node.children.some((child) => isPersistentCompletedSummary(child.summary))) return true
  if (isUnreadCompletedSummary(node.summary, node.subagents, activeIds)) return true
  if (hasUnreadSide(node.sides, activeIds)) return true
  const rowVisited = (n: Pick<SessionNode, 'summary' | 'sides'>) =>
    isVisited(n.summary, visitedIds) || Boolean(n.sides?.some((s) => isVisited(s, visitedIds)))
  if (visitedIds?.size && (rowVisited(node) || node.children.some(rowVisited))) return true
  return node.children.some(
    (child) =>
      isUnreadCompletedSummary(child.summary, child.subagents, activeIds) ||
      hasUnreadSide(child.sides, activeIds),
  )
}

function hasInterrupted(node: SessionNode): boolean {
  if (node.summary.archivedAt == null && node.summary.interrupted != null) return true
  return node.children.some(
    (child) => child.summary.archivedAt == null && child.summary.interrupted != null,
  )
}

/** 计算非归档直接子会话中的总待审批请求数。 */
function childWaitingCount(node: SessionNode): number {
  return node.children.reduce(
    (sum, child) => (child.summary.archivedAt == null ? sum + child.permissionCount : sum),
    0,
  )
}

/**
 * 将顶层会话树节点归类到活动视图优先级桶：
 * - 普通会话与 `bot_main` 按 waiting > running > interrupted > background > completed 分类；
 * - `bot_work` 遵循只读审批规则：已上报到 `bot_main` 且对应 `bot_main` 已在 waiting 时防重不重复列；
 *   尚未上报、正由 Bot 自主审批的 `bot_work` 归入 running（行尾展示运行点阵）；不进入 completed 未读。
 */
export function classifyActivityNode(
  node: SessionNode,
  activeIds?: ReadonlySet<string>,
  options?: ClassifyActivityNodeOptions,
): { bucket: ActivityBucket; status: RowStatus } | null {
  if (node.summary.archivedAt != null) return null
  const status = rowStatus(node, true)
  const waitingChild = node.children.some(
    (child) => child.summary.archivedAt == null && hasWaitingSummary(child.summary),
  )
  const startingChild = node.children.some(
    (child) => child.summary.archivedAt == null && child.summary.status === 'starting',
  )

  if (node.summary.origin === 'bot_work') {
    const directWaitingCount = node.summary.directPermissionCount ?? 0
    const isEscalated = options?.escalatedWorkIds?.has(node.summary.id) ?? false
    const targetMainId = options?.botMainByWorkId?.get(node.summary.id)
    const botId = node.summary.bot?.botId
    const coveredByWaitingMain =
      targetMainId != null
        ? (options?.waitingBotMainIds?.has(targetMainId) ?? false)
        : botId != null && (options?.waitingBotIds?.has(botId) ?? false)
    const ownWaiting = node.own.permissionCount > 0 || hasWaitingSummary(node.summary)

    // 1. bot_work 存在不经 Bot 上报的直审非工具等待项，或其普通子会话在等用户审批时，直接进入 waiting。
    if (directWaitingCount > 0 || waitingChild || node.summary.folderAsk) {
      return {
        bucket: 'waiting',
        status: {
          ...status,
          waiting: Math.max(1, directWaitingCount + childWaitingCount(node)),
        },
      }
    }

    // 2. bot_work 已上报给用户：若对应 bot_main 已在 waiting 中，跳过自身避免同一审批重复计数；
    // 仅当目标 bot_main 不在当前可见列表中时兜底展示在 waiting。
    if (isEscalated) {
      if (!coveredByWaitingMain) {
        return {
          bucket: 'waiting',
          status: { ...status, waiting: Math.max(1, status.waiting) },
        }
      }
      // 对应 bot_main 已在等你处理：仅保留子会话若有独立运行/中断/后台状态的情形。
      const childRunning = node.children.some(
        (child) =>
          child.summary.archivedAt == null &&
          (child.running || child.summary.status === 'starting'),
      )
      if (childRunning)
        return { bucket: 'running', status: { ...status, waiting: 0, running: true } }
      const childInterrupted = node.children.some(
        (child) => child.summary.archivedAt == null && child.summary.interrupted != null,
      )
      if (childInterrupted) {
        return { bucket: 'interrupted', status: { ...status, waiting: 0, interrupted: true } }
      }
      const childWaitingBackground = node.children.some(
        (child) => child.summary.archivedAt == null && hasWaitingBackground(child),
      )
      if (status.background !== null || hasRunningSubagent(node) || childWaitingBackground) {
        return { bucket: 'background', status: { ...status, waiting: 0 } }
      }
      return null
    }

    // 3. bot_work 尚未上报、正由 Bot 自主审阅权限时，归入 running 且行尾显示运行点阵。
    if (status.running || status.starting || startingChild || ownWaiting) {
      return {
        bucket: 'running',
        status: ownWaiting ? { ...status, waiting: 0, running: true } : status,
      }
    }
    if (status.interrupted || hasInterrupted(node)) {
      return { bucket: 'interrupted', status: { ...status, waiting: 0 } }
    }
    if (status.background !== null || hasRunningSubagent(node) || hasWaitingBackground(node)) {
      return { bucket: 'background', status: { ...status, waiting: 0 } }
    }
    return null
  }

  if (status.waiting > 0 || hasWaitingSummary(node.summary) || waitingChild) {
    return { bucket: 'waiting', status }
  }
  if (status.running || status.starting || startingChild) {
    return { bucket: 'running', status }
  }
  if (status.interrupted || hasInterrupted(node)) {
    return { bucket: 'interrupted', status }
  }
  if (status.background !== null || hasRunningSubagent(node) || hasWaitingBackground(node)) {
    return { bucket: 'background', status }
  }
  if (isCompletedNode(node, activeIds, options?.visitedIds)) {
    return { bucket: 'completed', status }
  }
  return null
}

/** 从 Bot 请求表提取上报待用户审批的 bot_work 会话集合，以及每个工作会话对应的上报目标 bot_main 会话 ID。 */
function resolveEscalatedBotWork(
  requestsById: Record<string, BotRequest> | undefined,
  bots: Record<string, BotView> | undefined,
  explicitEscalated?: ReadonlySet<string>,
): {
  escalatedWorkIds: ReadonlySet<string>
  botMainByWorkId: ReadonlyMap<string, string>
} {
  const escalatedWorkIds = new Set<string>(explicitEscalated ?? [])
  const botMainByWorkId = new Map<string, string>()
  if (requestsById) {
    for (const req of Object.values(requestsById)) {
      if (!isBotRequestAwaitingApproval(req) || !req.sessionId) continue
      escalatedWorkIds.add(req.sessionId)
      const bot = bots?.[req.botId]
      const targetMain = req.escalatedSessionId ?? (bot ? botRequestChatSession(bot, req) : null)
      // A webhook's work asks in its own session, whatever else the Bot's chats wait for.
      const asksItself = req.source.kind === 'webhook' ? req.sessionId : null
      const asksIn = targetMain ?? asksItself
      if (asksIn) botMainByWorkId.set(req.sessionId, asksIn)
    }
  }
  return { escalatedWorkIds, botMainByWorkId }
}

const isRootOrigin = (s: SessionSummary) =>
  s.origin !== 'subagent' && (listedOrigin(s) || s.origin === 'bot_main' || s.origin === 'bot_work')
const byCreated = (a: SessionSummary, b: SessionSummary) => a.createdAt - b.createdAt
let prevVisitedNodes: readonly SessionNode[] = []

function forEachClassifiedActivitySession(
  byId: Record<string, SessionSummary>,
  projectIndex: ProjectPathIndex,
  options: {
    hosts: readonly (string | null)[] | null
    away: readonly string[]
    activeIds: ReadonlySet<string> | undefined
    bots?: Record<string, BotView>
    requestsById?: Record<string, BotRequest>
    escalatedWorkIds?: ReadonlySet<string>
    visitedIds?: ReadonlySet<string>
  },
  visit: (
    node: SessionNode,
    hostId: string | null,
    classified: { bucket: ActivityBucket; status: RowStatus },
  ) => void,
): void {
  const { hosts, away, activeIds, bots } = options
  const { escalatedWorkIds, botMainByWorkId } = resolveEscalatedBotWork(
    options.requestsById,
    bots,
    options.escalatedWorkIds,
  )

  let roots = activeActivityTree(byId)
  if (options.visitedIds?.size) {
    const kidsOf = (id: string, seen: Set<string>): SessionSummary[] => {
      const kids = childSummaries(byId, id).filter((c) => !c.archivedAt && !seen.has(c.id))
      for (const k of kids) seen.add(k.id)
      return kids.sort(byCreated)
    }
    const subSessions = (id: string, seen: Set<string>): SessionSummary[] =>
      kidsOf(id, seen).flatMap((c) => [
        ...(isRootOrigin(c) ? [c] : []),
        ...(c.origin === 'subagent' || isRootOrigin(c) ? subSessions(c.id, seen) : []),
      ])
    const row = (s: SessionSummary, children: SessionNode[]): SessionNode => {
      const subSeen = new Set([s.id])
      const subagents = sessionSubagents((id) => kidsOf(id, subSeen), s.id)
      const sides = sideChatsOf(byId, s.id).filter((c) => !c.archivedAt)
      const ownCount = s.permissionCount + subagents.reduce((n, a) => n + a.permissionCount, 0)
      const subTimes = subagents.map((a) => a.updatedAt)
      return {
        summary: s,
        children,
        subagents,
        ...(sides.length > 0 ? { sides } : {}),
        permissionCount: ownCount + children.reduce((n, c) => n + c.permissionCount, 0),
        running: isActivelyRunning(s) || children.some((c) => c.running),
        own: { permissionCount: ownCount, running: isActivelyRunning(s) },
        latestAt: Math.max(s.updatedAt, ...subTimes, ...children.map((c) => c.latestAt)),
      }
    }
    const seen = new Set(roots.map((n) => n.summary.id))
    const built: SessionNode[] = []
    for (const id of options.visitedIds) {
      let r = byId[id]
      for (const chain = new Set<string>(); r?.parentId && byId[r.parentId] && !chain.has(r.id);) {
        chain.add(r.id)
        r = byId[r.parentId]
      }
      if (r && !seen.has(r.id) && !r.archivedAt && !r.side && isRootOrigin(r)) {
        seen.add(r.id)
        const kids = subSessions(r.id, new Set([r.id])).sort(byCreated)
        const rows = kids.map((c) => row(c, []))
        built.push(row(r, rows))
      }
    }
    if (built.length > 0)
      roots = [...roots, ...(prevVisitedNodes = keepSameNodes(prevVisitedNodes, built))]
  }
  const candidates: Array<{ node: SessionNode; hostId: string | null }> = []
  for (const node of roots) {
    const hostId = hostOfSession(node.summary)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    // bot_main lives in the Bot's own directory rather than a sidebar project; skip archived chats.
    if (node.summary.origin === 'bot_main') {
      const bot = node.summary.bot?.botId ? bots?.[node.summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, node.summary.id)?.archived) continue
    } else if (isSessionInArchivedProjectIndexed(node.summary, projectIndex)) {
      continue
    }
    candidates.push({ node, hostId })
  }

  const waitingBotMainIds = new Set<string>()
  const waitingBotIds = new Set<string>()
  const botWorkCandidates: Array<{ node: SessionNode; hostId: string | null }> = []

  const visitedOpts = { visitedIds: options.visitedIds }
  // Phase 1: classify ordinary sessions and bot_main first so bot_work dedup sees waiting main chats.
  for (const entry of candidates) {
    if (entry.node.summary.origin === 'bot_work') {
      botWorkCandidates.push(entry)
      continue
    }
    const classified = classifyActivityNode(entry.node, activeIds, visitedOpts)
    if (!classified) continue
    if (entry.node.summary.origin === 'bot_main' && classified.bucket === 'waiting') {
      waitingBotMainIds.add(entry.node.summary.id)
      if (entry.node.summary.bot?.botId) waitingBotIds.add(entry.node.summary.bot.botId)
    }
    visit(entry.node, entry.hostId, classified)
  }

  // Phase 2: classify bot_work sessions.
  for (const entry of botWorkCandidates) {
    const classified = classifyActivityNode(entry.node, activeIds, {
      escalatedWorkIds,
      waitingBotMainIds,
      waitingBotIds,
      botMainByWorkId,
    })
    if (!classified) continue
    const bot = entry.node.summary.bot?.botId ? bots?.[entry.node.summary.bot.botId] : undefined
    if (!botWorkInActivity(classified.bucket, entry.node.summary, bot)) continue
    visit(entry.node, entry.hostId, classified)
  }
}

function buildActivitySessionItems(
  byId: Record<string, SessionSummary>,
  projectIndex: ProjectPathIndex,
  hints: ReadonlyMap<string, string>,
  options: {
    hosts: readonly (string | null)[] | null
    away: readonly string[]
    activeIds: ReadonlySet<string> | undefined
    bots?: Record<string, BotView>
    requestsById?: Record<string, BotRequest>
    escalatedWorkIds?: ReadonlySet<string>
    visitedIds?: ReadonlySet<string>
  },
  claimedStepSessionIds?: ReadonlySet<string>,
): ActivitySession[] {
  const { bots } = options
  const items: ActivitySession[] = []
  forEachClassifiedActivitySession(byId, projectIndex, options, (node, hostId, classified) => {
    const summary = node.summary
    if (claimedStepSessionIds?.has(summary.id)) return
    const effectiveNode =
      claimedStepSessionIds &&
      claimedStepSessionIds.size > 0 &&
      node.children.some((child) => claimedStepSessionIds.has(child.summary.id))
        ? {
            ...node,
            children: node.children.filter((child) => !claimedStepSessionIds.has(child.summary.id)),
          }
        : node
    const isBotMain = summary.origin === 'bot_main'
    const isBotWork = summary.origin === 'bot_work'
    const botId = isBotMain || isBotWork ? (summary.bot?.botId ?? null) : null
    const botRole = isBotMain ? 'main' : isBotWork ? 'work' : null
    const botName = botId
      ? (bots?.[botId]?.name ?? summary.bot?.botName ?? null)
      : (summary.bot?.botName ?? null)
    items.push({
      kind: 'session',
      id: summary.id,
      node: effectiveNode,
      bucket: classified.bucket,
      status: classified.status,
      hostId,
      projectName: isBotMain ? null : resolveProjectName(summary, projectIndex, hints),
      botId,
      botRole,
      botName,
      updatedAt: activeUpdatedAt(node),
    })
  })
  return items
}

/**
 * 筛选并排序本机与已连接远端主机上的非归档活跃会话（含普通项目会话、Bot 对话与 Bot 启动的工作会话）。
 */
export function activitySessions(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  options?: {
    hosts?: readonly (string | null)[] | null
    away?: readonly string[]
    activeIds?: ReadonlySet<string> | readonly string[]
    bots?: Record<string, BotView>
    requestsById?: Record<string, BotRequest>
    escalatedWorkIds?: ReadonlySet<string>
  },
): ActivitySession[] {
  const hosts = options?.hosts ?? null
  const away = options?.away ?? []
  const activeIds = options?.activeIds
    ? options.activeIds instanceof Set
      ? options.activeIds
      : new Set(options.activeIds)
    : undefined
  const projectIndex = projectPathIndexOf(projects)
  const hints = projectNameHintsOf(projectIndex)
  const items = buildActivitySessionItems(byId, projectIndex, hints, {
    hosts,
    away,
    activeIds,
    bots: options?.bots,
    requestsById: options?.requestsById,
    escalatedWorkIds: options?.escalatedWorkIds,
  })
  return items.sort(
    (a, b) =>
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

export interface ActivityItemsOptions {
  hosts?: readonly (string | null)[] | null
  away?: readonly string[]
  activeIds?: ReadonlySet<string> | readonly string[]
  activeTaskIds?: ReadonlySet<string> | readonly string[]
  taskHosts?: Record<string, string | null>
  bots?: Record<string, BotView>
  requestsById?: Record<string, BotRequest>
  escalatedWorkIds?: ReadonlySet<string>
  visitedIds?: ReadonlySet<string>
}

/**
 * Lightweight path for toolbar Activity counts: classifies sessions and workflow tasks directly
 * into bucket counts without building item objects, resolving project names/hints, or sorting.
 */
export function countActivityItems(
  byId: Record<string, SessionSummary>,
  tasks: Record<string, TaskSummary>,
  projects: readonly Project[],
  options?: ActivityItemsOptions,
): ActivityCounts {
  const hosts = options?.hosts ?? null
  const away = options?.away ?? []
  const activeIds = options?.activeIds
    ? options.activeIds instanceof Set
      ? options.activeIds
      : new Set(options.activeIds)
    : undefined
  const activeTaskIds = options?.activeTaskIds
    ? options.activeTaskIds instanceof Set
      ? options.activeTaskIds
      : new Set(options.activeTaskIds)
    : undefined
  const projectIndex = projectPathIndexOf(projects)

  let waiting = 0
  let interrupted = 0
  let running = 0
  let background = 0
  let completed = 0
  let unreadCompleted = 0
  let hasNonChildUnread = false
  const tally = (bucket: ActivityBucket, unreadCount = 0, childOnly = false) => {
    if (bucket === 'waiting') waiting++
    else if (bucket === 'interrupted') interrupted++
    else if (bucket === 'running') running++
    else if (bucket === 'background') background++
    else {
      completed++
      if (unreadCount > 0) {
        unreadCompleted += unreadCount
        if (!childOnly) hasNonChildUnread = true
      }
    }
  }

  let claimedStepSessionIds: Set<string> | null = null
  for (const key in tasks) {
    const task = tasks[key]
    if (!task || task.archivedAt !== null) continue
    const hostId = options?.taskHosts?.[task.id] ?? hostOfPath(task.projectPath)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    if (isTaskInArchivedProject(task, projectIndex)) continue

    const stepSessions = collectTaskStepSessions(task, byId)
    if (stepSessions.length > 0) {
      claimedStepSessionIds ??= new Set<string>()
      for (const stepSession of stepSessions) {
        claimedStepSessionIds.add(stepSession.id)
      }
    }
    const classified = classifyActivityTask(task, stepSessions, activeTaskIds, activeIds)
    if (!classified) continue
    if (classified.bucket === 'completed') {
      const taskUnread = isUnreadCompletedTask(task, activeTaskIds)
      if (taskUnread) {
        tally('completed', 1, false)
      } else {
        const stepUnread = countUnreadStepSessions(stepSessions, activeIds)
        tally('completed', stepUnread, stepUnread > 0)
      }
    } else {
      tally(classified.bucket)
    }
  }

  forEachClassifiedActivitySession(
    byId,
    projectIndex,
    {
      hosts,
      away,
      activeIds,
      bots: options?.bots,
      requestsById: options?.requestsById,
      escalatedWorkIds: options?.escalatedWorkIds,
    },
    (node, _hostId, classified) => {
      if (claimedStepSessionIds?.has(node.summary.id)) return
      if (classified.bucket === 'completed') {
        const unread = summarizeNodeUnread(node, activeIds, claimedStepSessionIds ?? undefined)
        tally('completed', unread.count, unread.childOnly)
      } else {
        tally(classified.bucket)
      }
    },
  )

  return {
    waiting,
    interrupted,
    running,
    background,
    completed,
    unreadCompleted,
    unreadCompletedChildOnly: unreadCompleted > 0 && !hasNonChildUnread,
    total: waiting + interrupted + running + background + completed,
  }
}

/**
 * 统一汇集普通会话、Bot 对话、Bot 启动的工作会话与 Workflow 任务到活动视图：
 * 共享同一套主机可见性、离线过滤、项目/任务归档过滤、优先级分桶与排序规则。
 */
export function activityItems(
  byId: Record<string, SessionSummary>,
  tasks: Record<string, TaskSummary>,
  projects: readonly Project[],
  options?: ActivityItemsOptions,
): ActivityItem[] {
  const hosts = options?.hosts ?? null
  const away = options?.away ?? []
  const activeIds = options?.activeIds
    ? options.activeIds instanceof Set
      ? options.activeIds
      : new Set(options.activeIds)
    : undefined
  const activeTaskIds = options?.activeTaskIds
    ? options.activeTaskIds instanceof Set
      ? options.activeTaskIds
      : new Set(options.activeTaskIds)
    : undefined
  const projectIndex = projectPathIndexOf(projects)
  const hints = projectNameHintsOf(projectIndex)

  const taskItems: ActivityTask[] = []
  let claimedStepSessionIds: Set<string> | undefined

  for (const key in tasks) {
    const task = tasks[key]
    if (!task || task.archivedAt !== null) continue
    const hostId = options?.taskHosts?.[task.id] ?? hostOfPath(task.projectPath)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    if (isTaskInArchivedProject(task, projectIndex)) continue

    const stepSessions = collectTaskStepSessions(task, byId)
    if (stepSessions.length > 0) {
      claimedStepSessionIds ??= new Set<string>()
      for (const stepSession of stepSessions) {
        claimedStepSessionIds.add(stepSession.id)
      }
    }
    const classified = classifyActivityTask(task, stepSessions, activeTaskIds, activeIds)
    if (!classified) continue

    taskItems.push({
      kind: 'task',
      id: task.id,
      task,
      stepSessions,
      bucket: classified.bucket,
      status: classified.status,
      hostId,
      projectName: resolveTaskProjectName(task, projectIndex, hints),
      updatedAt: activeTaskUpdatedAt(task, stepSessions),
    })
  }

  // Deduplicate step sessions and their descendants against top-level session entries.
  const sessionItems = buildActivitySessionItems(
    byId,
    projectIndex,
    hints,
    {
      hosts,
      away,
      activeIds,
      bots: options?.bots,
      requestsById: options?.requestsById,
      escalatedWorkIds: options?.escalatedWorkIds,
      visitedIds: options?.visitedIds,
    },
    claimedStepSessionIds,
  )

  const items: ActivityItem[] =
    taskItems.length > 0 ? [...sessionItems, ...taskItems] : sessionItems

  return items.sort(
    (a, b) =>
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

export function collectAllUnread(...args: Parameters<typeof activityItems>) {
  const [byId, , projects, scope = {}] = args
  const active = new Set(scope.activeIds)
  const items = activityItems(...args)
  const rows = items.filter((item) => item.kind === 'session' || item.bucket === 'completed')
  const ids = new Set(collectUnreadSessionIds(rows, active))
  for (const s of Object.values(byId)) {
    if (s.origin !== 'routine' || !isUnreadCompletedSummary(s, undefined, active)) continue
    const host = hostOfSession(s)
    if (!(scope.hosts ?? [null]).includes(host) || (host && scope.away?.includes(host))) continue
    if (!isSessionInArchivedProjectIndexed(s, projectPathIndexOf(projects))) ids.add(s.id)
  }
  for (const item of items) {
    if (item.kind !== 'task' || item.bucket === 'completed') continue
    for (const step of item.stepSessions) ids.delete(step.id)
  }
  const waiting = (s: SessionSummary) =>
    hasWaitingSummary(s) || isWaitingBackground(s) || hasActiveBackgroundWork(s)
  const sessionIds = [...ids].filter((id) => {
    const s = byId[id]
    if (!s || s.prepared || s.interrupted || waiting(s)) return false
    if (s.status !== 'ready' && s.status !== 'closed') return false
    const agents = sessionSubagents((parent) => childSummaries(byId, parent), id)
    return !agents.some((a) => waiting(a) || isActivelyRunning(a) || a.status === 'starting')
  })
  return { sessionIds, taskIds: collectUnreadTaskIds(rows, new Set(scope.activeTaskIds)) }
}

function sameBackground(a: Background | null, b: Background | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.commands === b.commands &&
    a.subagents === b.subagents &&
    (a.monitors ?? 0) === (b.monitors ?? 0) &&
    (a.workflows ?? 0) === (b.workflows ?? 0) &&
    (a.scheduled ?? 0) === (b.scheduled ?? 0) &&
    Boolean(a.unnamed) === Boolean(b.unnamed)
  )
}

function sameRowStatus(a: RowStatus, b: RowStatus): boolean {
  return (
    a.waiting === b.waiting &&
    a.failed === b.failed &&
    a.running === b.running &&
    a.interrupted === b.interrupted &&
    a.starting === b.starting &&
    a.unread === b.unread &&
    a.sideOrigin === b.sideOrigin &&
    sameBackground(a.background, b.background)
  )
}

function sameActivityItem(a: ActivityItem, b: ActivityItem): boolean {
  if (
    a.kind !== b.kind ||
    a.id !== b.id ||
    a.bucket !== b.bucket ||
    a.hostId !== b.hostId ||
    a.projectName !== b.projectName ||
    a.updatedAt !== b.updatedAt ||
    !sameRowStatus(a.status, b.status)
  ) {
    return false
  }
  if (a.kind === 'session' && b.kind === 'session') {
    return (
      a.node === b.node && a.botId === b.botId && a.botRole === b.botRole && a.botName === b.botName
    )
  }
  if (a.kind === 'task' && b.kind === 'task') {
    return (
      a.task === b.task &&
      a.stepSessions.length === b.stepSessions.length &&
      a.stepSessions.every((session, index) => session === b.stepSessions[index])
    )
  }
  return false
}

/**
 * Reuses item object references from `previous` whenever an activity item's underlying node/task
 * and derived fields did not change, so memoized ActivityView rows skip re-renders.
 */
export function keepSameActivityItems(
  previous: readonly ActivityItem[],
  next: ActivityItem[],
): ActivityItem[] {
  if (previous.length === 0) return next
  const prevByKey = new Map<string, ActivityItem>()
  for (const item of previous) {
    prevByKey.set(`${item.kind}:${item.id}`, item)
  }
  let allSame = previous.length === next.length
  const out = next.map((item, index) => {
    const old = prevByKey.get(`${item.kind}:${item.id}`)
    const kept = old && sameActivityItem(old, item) ? old : item
    if (allSame && previous[index] !== kept) allSame = false
    return kept
  })
  return allSame ? (previous as ActivityItem[]) : out
}

/** Structural equality for ActivityCounts so shared toolbar subscribers skip unchanged commits. */
export function sameActivityCounts(a: ActivityCounts, b: ActivityCounts): boolean {
  return (
    a.waiting === b.waiting &&
    a.interrupted === b.interrupted &&
    a.running === b.running &&
    a.background === b.background &&
    a.completed === b.completed &&
    a.unreadCompleted === b.unreadCompleted &&
    Boolean(a.unreadCompletedChildOnly) === Boolean(b.unreadCompletedChildOnly) &&
    a.total === b.total
  )
}

interface NodeUnreadIds {
  selfIds: string[]
  childIds: string[]
  sideIds: string[]
}

function collectNodeUnreadIds(
  node: SessionNode,
  activeIds: ReadonlySet<string> | undefined,
  keepMarked: boolean,
  includeSides: boolean,
  claimedStepSessionIds?: ReadonlySet<string>,
): NodeUnreadIds {
  const selfIds: string[] = []
  const childIds: string[] = []
  const sideIds: string[] = []
  const seen = new Set<string>()
  const matches = (summary: SessionSummary, subagents?: readonly SessionSummary[]): boolean =>
    !seen.has(summary.id) &&
    isUnreadCompletedSummary(summary, subagents, activeIds) &&
    !(keepMarked && summary.manualUnread === true)

  if (matches(node.summary, node.subagents)) {
    seen.add(node.summary.id)
    selfIds.push(node.summary.id)
  }
  if (includeSides && node.sides) {
    for (const side of node.sides) {
      if (matches(side)) {
        seen.add(side.id)
        sideIds.push(side.id)
      }
    }
  }
  const walkChildren = (children: readonly SessionNode[]) => {
    for (const child of children) {
      if (claimedStepSessionIds?.has(child.summary.id)) continue
      if (matches(child.summary, child.subagents)) {
        seen.add(child.summary.id)
        childIds.push(child.summary.id)
      }
      if (includeSides && child.sides) {
        for (const side of child.sides) {
          if (matches(side)) {
            seen.add(side.id)
            childIds.push(side.id)
          }
        }
      }
      if (child.children.length > 0) walkChildren(child.children)
    }
  }
  walkChildren(node.children)
  return { selfIds, childIds, sideIds }
}

function summarizeNodeUnread(
  node: SessionNode,
  activeIds: ReadonlySet<string> | undefined,
  claimedStepSessionIds?: ReadonlySet<string>,
): { count: number; childOnly: boolean } {
  const { selfIds, childIds, sideIds } = collectNodeUnreadIds(
    node,
    activeIds,
    false,
    true,
    claimedStepSessionIds,
  )
  const count = selfIds.length + childIds.length + sideIds.length
  return {
    count,
    childOnly: count > 0 && selfIds.length === 0 && sideIds.length === 0 && childIds.length > 0,
  }
}

function countUnreadStepSessions(
  stepSessions: readonly SessionSummary[],
  activeIds?: ReadonlySet<string>,
): number {
  const seen = new Set<string>()
  let count = 0
  for (const session of stepSessions) {
    if (seen.has(session.id)) continue
    seen.add(session.id)
    if (isUnreadCompletedSummary(session, undefined, activeIds)) count++
  }
  return count
}

/**
 * Collects all non-archived unread session IDs (top-level, sub-sessions, side chats, and task step
 * sessions) across `items`; `keepMarked` leaves out those the user marked unread themselves.
 */
export function collectUnreadSessionIds(
  items: readonly (Pick<ActivitySession, 'node'> | ActivityItem)[],
  activeIds?: ReadonlySet<string>,
  keepMarked = false,
  options?: { includeSides?: boolean },
): string[] {
  const includeSides = options?.includeSides ?? true
  const ids: string[] = []
  const seen = new Set<string>()
  const push = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    ids.push(id)
  }
  for (const item of items) {
    if ('kind' in item && item.kind === 'task') {
      for (const session of item.stepSessions) {
        if (
          isUnreadCompletedSummary(session, undefined, activeIds) &&
          !(keepMarked && session.manualUnread === true)
        ) {
          push(session.id)
        }
      }
      continue
    }
    const { selfIds, childIds, sideIds } = collectNodeUnreadIds(
      item.node,
      activeIds,
      keepMarked,
      includeSides,
    )
    for (const id of selfIds) push(id)
    for (const id of childIds) push(id)
    for (const id of sideIds) push(id)
  }
  return ids
}

/** 收集活动条目中仍带有未读标记的 Workflow 任务 ID。 */
export function collectUnreadTaskIds(
  items: readonly ActivityItem[],
  activeTaskIds?: ReadonlySet<string>,
): string[] {
  const ids: string[] = []
  for (const item of items) {
    if (item.kind !== 'task') continue
    if (isUnreadCompletedTask(item.task, activeTaskIds)) {
      ids.push(item.task.id)
    }
  }
  return ids
}

/**
 * Session IDs to mark read when opening a row in the Recently completed section: the opened session
 * itself, and with `rolledUp`, a collapsed parent whose dot stands for its sub-sessions as well,
 * the unread ones among them (leaving closed side chats unread until opened).
 */
export function unreadIdsForOpen(
  item: Pick<ActivitySession, 'node'>,
  opened: Pick<SessionSummary, 'id' | 'attention'>,
  rolledUp: boolean,
  activeIds?: ReadonlySet<string>,
): string[] {
  const ids = new Set<string>()
  if (opened.attention === 'unread') ids.add(opened.id)
  if (rolledUp && opened.id === item.node.summary.id) {
    for (const id of collectUnreadSessionIds([item], activeIds, true, { includeSides: false })) {
      ids.add(id)
    }
  }
  return [...ids]
}

/** 收集可由用户忽略的非归档已中断会话 ID（跳过对用户只读的 bot_work 会话）。 */
export function collectInterruptedSessionIds(
  items: readonly (Pick<ActivitySession, 'node'> | ActivityItem)[],
): string[] {
  const ids: string[] = []
  for (const item of items) {
    if ('kind' in item && item.kind === 'task') {
      for (const session of item.stepSessions) {
        if (
          session.archivedAt == null &&
          session.interrupted != null &&
          session.origin !== 'bot_work'
        ) {
          ids.push(session.id)
        }
      }
      continue
    }
    const { node } = item
    if (
      node.summary.archivedAt == null &&
      node.summary.interrupted != null &&
      node.summary.origin !== 'bot_work'
    ) {
      ids.push(node.summary.id)
    }
    for (const child of node.children) {
      if (
        child.summary.archivedAt == null &&
        child.summary.interrupted != null &&
        child.summary.origin !== 'bot_work'
      ) {
        ids.push(child.summary.id)
      }
    }
  }
  return ids
}

/**
 * Collects archivable top-level session IDs and ended workflow task IDs currently in the
 * `completed` bucket for the "Archive all completed" bulk action.
 *
 * Never includes running, waiting, interrupted, background, pinned, or non-archivable rows (such
 * as `bot_main`).
 */
export function collectArchivableCompletedTargets(
  items: readonly ActivityItem[],
): ArchivableCompletedTargets {
  const sessionIds: string[] = []
  const taskIds: string[] = []
  for (const item of items) {
    if (item.bucket !== 'completed') continue
    if (item.kind === 'task') {
      if (
        item.task.archivedAt === null &&
        item.task.status !== 'running' &&
        item.task.pinnedAt == null
      ) {
        taskIds.push(item.task.id)
      }
      continue
    }
    if (item.node.summary.pinnedAt == null && canArchiveSession(item.node.summary)) {
      sessionIds.push(item.node.summary.id)
    }
  }
  return {
    sessionIds,
    taskIds,
    total: sessionIds.length + taskIds.length,
  }
}

/** The keys of the rows Completed's selection may pick: the ones Archive all takes, as listed. */
export function completedPickOrder(items: readonly ActivityItem[]): string[] {
  const { sessionIds, taskIds } = collectArchivableCompletedTargets(items)
  const keys = new Set([
    ...sessionIds.map((id) => completedKey('session', id)),
    ...taskIds.map((id) => completedKey('task', id)),
  ])
  return items.map((item) => completedKey(item.kind, item.id)).filter((key) => keys.has(key))
}

/**
 * The session rows of Activity's list as shown, with the sub-sessions of expanded ones. Rows that
 * Completed's own selection picks, and Bot chats, stay out: a session row's menu never acts on
 * them together with others.
 */
export function activityRangeOrder(
  items: readonly ActivityItem[],
  expandedParents: Readonly<Record<string, boolean>>,
): string[] {
  const picks = new Set(completedPickOrder(items))
  const toNode = (node: SessionNode): ActivityOrderNode => {
    const { expanded } = resolveParentRowExpansion({
      hasChildren: node.children.length > 0,
      userExpanded: expandedParents[node.summary.id],
      childActive: node.children.some((child) => child.running || child.permissionCount > 0),
      swarmActive: false,
    })
    return { id: node.summary.id, children: expanded ? node.children.map(toNode) : [] }
  }
  return activityVisibleOrder(
    items.flatMap((item) =>
      item.kind === 'session' &&
      item.botRole !== 'main' &&
      !picks.has(completedKey('session', item.id))
        ? [toNode(item.node)]
        : [],
    ),
  )
}

/** Counts activity items (sessions + workflow tasks) per bucket and exact markable-unread set. */
export function countActivitySessions(
  items: readonly (
    ActivityItem | (Pick<ActivityItem, 'bucket'> & { status?: Pick<RowStatus, 'unread'> })
  )[],
  activeIds?: ReadonlySet<string>,
  activeTaskIds?: ReadonlySet<string>,
): ActivityCounts {
  let waiting = 0
  let interrupted = 0
  let running = 0
  let background = 0
  let completed = 0
  let unreadCompleted = 0
  let hasNonChildUnread = false
  for (const item of items) {
    if (item.bucket === 'waiting') waiting++
    else if (item.bucket === 'interrupted') interrupted++
    else if (item.bucket === 'running') running++
    else if (item.bucket === 'background') background++
    else {
      completed++
      if ('kind' in item && item.kind === 'task') {
        if (isUnreadCompletedTask(item.task, activeTaskIds)) {
          unreadCompleted += 1
          hasNonChildUnread = true
        } else {
          unreadCompleted += countUnreadStepSessions(item.stepSessions, activeIds)
        }
      } else if ('node' in item) {
        const unread = summarizeNodeUnread(item.node, activeIds)
        if (unread.count > 0) {
          unreadCompleted += unread.count
          if (!unread.childOnly) hasNonChildUnread = true
        }
      } else if (item.status?.unread) {
        unreadCompleted += 1
        hasNonChildUnread = true
      }
    }
  }
  return {
    waiting,
    interrupted,
    running,
    background,
    completed,
    unreadCompleted,
    unreadCompletedChildOnly: unreadCompleted > 0 && !hasNonChildUnread,
    total: waiting + interrupted + running + background + completed,
  }
}

/** Strongest indicator tone for the sidebar Activity button dot, or null when idle. */
export function activityButtonTone(counts: ActivityCounts): ActivityBucket | null {
  if (counts.waiting > 0) return 'waiting'
  if (counts.interrupted > 0) return 'interrupted'
  if (counts.running > 0) return 'running'
  if (counts.unreadCompleted > 0) return 'completed'
  if (counts.background > 0) return 'background'
  return null
}

/** 格式化活动视图条目的次要上下文副标题：区分普通项目会话、工作流进度、Bot 对话（含外部渠道）与 Bot 工作会话。 */
export function activityContextText(
  item: Pick<ActivitySession, 'projectName'> &
    Partial<Pick<ActivitySession, 'botRole' | 'botName'>>,
  options: {
    noProjectLabel: string
    botLabel?: string
    channelLabel?: string | null
    progressText?: string | null
    hostName?: string | null
    showHost: boolean
    separator: string
  },
): string {
  const parts: string[] = []
  if (item.botRole === 'main') {
    if (options.channelLabel) parts.push(options.channelLabel)
    parts.push(options.botLabel ?? 'Bot')
  } else if (item.botRole === 'work') {
    if (item.botName) parts.push(item.botName)
    parts.push(item.projectName ?? options.noProjectLabel)
  } else {
    parts.push(item.projectName ?? options.noProjectLabel)
  }
  if (options.progressText) {
    parts.push(options.progressText)
  }
  if (options.showHost && options.hostName) {
    parts.push(options.hostName)
  }
  return parts.join(options.separator)
}

/** Concise localized summary of active and completed items for tooltips and a11y. */
export function activitySummaryText(
  t: TFunction<'sidebar'>,
  counts: ActivityCounts,
): string | null {
  const parts: string[] = []
  if (counts.waiting > 0) parts.push(t('activity.waitingCount', { count: counts.waiting }))
  if (counts.interrupted > 0) {
    parts.push(t('activity.interruptedCount', { count: counts.interrupted }))
  }
  if (counts.running > 0) parts.push(t('activity.runningCount', { count: counts.running }))
  if (counts.background > 0) parts.push(t('activity.backgroundCount', { count: counts.background }))
  if (counts.unreadCompleted > 0) {
    parts.push(
      t(
        counts.unreadCompletedChildOnly ? 'activity.unreadSubsessionCount' : 'activity.unreadCount',
        { count: counts.unreadCompleted },
      ),
    )
  }
  if (counts.completed > 0) parts.push(t('activity.completedCount', { count: counts.completed }))
  return parts.length > 0 ? parts.join(t('activity.separator')) : null
}

/** Accessible label combining the localized Search action name with the platform shortcut. */
export function searchButtonLabel(searchLabel: string, shortcut: string): string {
  return shortcut ? `${searchLabel} ${shortcut}` : searchLabel
}
