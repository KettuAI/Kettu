import type { TFunction } from 'i18next'
import { collectWorkflowStepSessions, hasWorkflowSessionWaiting } from '@shared/activity-workflow'
import { isActivelyRunning, type Project, type SessionSummary } from '@shared/agent-host'
import {
  botChatOfSession,
  botChats,
  botDefaultChat,
  botRequestChatSession,
  isBotRequestAwaitingApproval,
  isBotWorkProjectVisible,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { canArchiveSession } from '@shared/session-archive'
import type { TaskSummary } from '@shared/workflow'
import { projectNameHints } from '@renderer/features/session/project-names'
import { taskRowStatus } from '@renderer/features/tasks/model'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import {
  activeProjects,
  findProjectForPath,
  findProjectForSession,
  isProjectArchived,
  isSessionInArchivedProject,
} from '@renderer/stores/projects'
import {
  activeActivityTree,
  hostOfSession,
  isPersistentCompletedSummary,
  type SessionNode,
} from '@renderer/stores/sessions'
import { rowStatus, type RowStatus } from './row-status'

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

function activeUpdatedAt(node: SessionNode): number {
  let latest = Math.max(node.summary.updatedAt, node.summary.interrupted?.at ?? 0)
  for (const child of node.children) {
    if (child.summary.archivedAt != null) continue
    const childLatest = Math.max(child.summary.updatedAt, child.summary.interrupted?.at ?? 0)
    if (childLatest > latest) latest = childLatest
  }
  return latest
}

function pathLeafName(path: string): string | null {
  const clean = hostPath(path).replace(/[\\/]+$/, '')
  if (!clean) return null
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) || null : clean
}

function resolveProjectName(
  summary: SessionSummary,
  projects: readonly Project[],
  hints: ReadonlyMap<string, string>,
): string | null {
  if (summary.scratch) return null
  const project = findProjectForSession(projects, summary)
  if (!project) return pathLeafName(summary.projectPath)
  const hint = hints.get(project.path)
  return hint ? `${project.name} · ${hint}` : project.name
}

/** 解析 Workflow 任务所属项目的展示名称。 */
function resolveTaskProjectName(
  task: TaskSummary,
  projects: readonly Project[],
  hints: ReadonlyMap<string, string>,
): string | null {
  const project = findProjectForPath(projects, task.projectPath)
  if (!project) return pathLeafName(task.projectPath)
  const hint = hints.get(project.path)
  return hint ? `${project.name} · ${hint}` : project.name
}

/** 判断 Workflow 任务所属项目是否已归档。 */
function isTaskInArchivedProject(task: TaskSummary, projects: readonly Project[]): boolean {
  const project = findProjectForPath(projects, task.projectPath)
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
}

function isUnreadCompletedSummary(
  summary: SessionSummary,
  subagents: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  // bot_work and subagent rows never emit independent unread completed items.
  if (summary.origin === 'bot_work' || summary.origin === 'subagent') return false
  if (summary.origin === 'bot_main' && summary.empty === true) return false
  return (
    summary.archivedAt == null &&
    summary.attention === 'unread' &&
    summary.status !== 'failed' &&
    !isNodeShown(summary, subagents, activeIds)
  )
}

function isCompletedNode(node: SessionNode, activeIds?: ReadonlySet<string>): boolean {
  if (node.summary.origin === 'bot_work') return false
  if (isPersistentCompletedSummary(node.summary)) return true
  if (node.children.some((child) => isPersistentCompletedSummary(child.summary))) return true
  if (isUnreadCompletedSummary(node.summary, node.subagents, activeIds)) return true
  return node.children.some((child) =>
    isUnreadCompletedSummary(child.summary, child.subagents, activeIds),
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
    if (directWaitingCount > 0 || waitingChild) {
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
      if (status.background !== null || hasRunningSubagent(node)) {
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
    if (status.background !== null || hasRunningSubagent(node)) {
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
  if (status.background !== null || hasRunningSubagent(node)) {
    return { bucket: 'background', status }
  }
  if (isCompletedNode(node, activeIds)) {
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
      const targetMain = bot ? botRequestChatSession(bot, req) : null
      if (targetMain) botMainByWorkId.set(req.sessionId, targetMain)
    }
  }
  return { escalatedWorkIds, botMainByWorkId }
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
  const bots = options?.bots
  const activeIds = options?.activeIds
    ? options.activeIds instanceof Set
      ? options.activeIds
      : new Set(options.activeIds)
    : undefined
  const visible = activeProjects(projects)
  const hints = projectNameHints(visible)
  const { escalatedWorkIds, botMainByWorkId } = resolveEscalatedBotWork(
    options?.requestsById,
    bots,
    options?.escalatedWorkIds,
  )

  const candidates: Array<{ node: SessionNode; hostId: string | null }> = []
  for (const node of activeActivityTree(byId)) {
    const hostId = hostOfSession(node.summary)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    // bot_main 位于 Bot 独立工作目录，不归属侧边栏项目；若对应对话记录已归档则跳过。
    if (node.summary.origin === 'bot_main') {
      const bot = node.summary.bot?.botId ? bots?.[node.summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, node.summary.id)?.archived) continue
    } else if (isSessionInArchivedProject(node.summary, projects)) {
      continue
    }
    candidates.push({ node, hostId })
  }

  const items: ActivitySession[] = []
  const waitingBotMainIds = new Set<string>()
  const waitingBotIds = new Set<string>()
  const botWorkCandidates: Array<{ node: SessionNode; hostId: string | null }> = []

  const buildItem = (
    node: SessionNode,
    hostId: string | null,
    classified: { bucket: ActivityBucket; status: RowStatus },
  ): ActivitySession => {
    const summary = node.summary
    const isBotMain = summary.origin === 'bot_main'
    const isBotWork = summary.origin === 'bot_work'
    const botId = isBotMain || isBotWork ? (summary.bot?.botId ?? null) : null
    const botRole = isBotMain ? 'main' : isBotWork ? 'work' : null
    const botName = botId
      ? (bots?.[botId]?.name ?? summary.bot?.botName ?? null)
      : (summary.bot?.botName ?? null)
    return {
      kind: 'session',
      id: summary.id,
      node,
      bucket: classified.bucket,
      status: classified.status,
      hostId,
      projectName: isBotMain ? null : resolveProjectName(summary, projects, hints),
      botId,
      botRole,
      botName,
      updatedAt: activeUpdatedAt(node),
    }
  }

  // 第一阶段：先分类普通会话与 bot_main，收集已在 waiting 桶中的 Bot 主对话，确保第二阶段 bot_work 精准防重。
  for (const entry of candidates) {
    if (entry.node.summary.origin === 'bot_work') {
      botWorkCandidates.push(entry)
      continue
    }
    const classified = classifyActivityNode(entry.node, activeIds)
    if (!classified) continue
    if (entry.node.summary.origin === 'bot_main' && classified.bucket === 'waiting') {
      waitingBotMainIds.add(entry.node.summary.id)
      if (entry.node.summary.bot?.botId) waitingBotIds.add(entry.node.summary.bot.botId)
    }
    items.push(buildItem(entry.node, entry.hostId, classified))
  }

  // 第二阶段：分类由 Bot 启动的工作会话（bot_work）。
  for (const entry of botWorkCandidates) {
    const classified = classifyActivityNode(entry.node, activeIds, {
      escalatedWorkIds,
      waitingBotMainIds,
      waitingBotIds,
      botMainByWorkId,
    })
    if (!classified) continue
    if (classified.bucket !== 'waiting') {
      const bot = entry.node.summary.bot?.botId ? bots?.[entry.node.summary.bot.botId] : undefined
      if (!isBotWorkProjectVisible(entry.node.summary, bot)) continue
    }
    items.push(buildItem(entry.node, entry.hostId, classified))
  }

  return items.sort(
    (a, b) =>
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

/**
 * 统一汇集普通会话、Bot 对话、Bot 启动的工作会话与 Workflow 任务到活动视图：
 * 共享同一套主机可见性、离线过滤、项目/任务归档过滤、优先级分桶与排序规则。
 */
export function activityItems(
  byId: Record<string, SessionSummary>,
  tasks: Record<string, TaskSummary>,
  projects: readonly Project[],
  options?: {
    hosts?: readonly (string | null)[] | null
    away?: readonly string[]
    activeIds?: ReadonlySet<string> | readonly string[]
    activeTaskIds?: ReadonlySet<string> | readonly string[]
    taskHosts?: Record<string, string | null>
    bots?: Record<string, BotView>
    requestsById?: Record<string, BotRequest>
    escalatedWorkIds?: ReadonlySet<string>
  },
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
  const visible = activeProjects(projects)
  const hints = projectNameHints(visible)

  const taskItems: ActivityTask[] = []
  const claimedStepSessionIds = new Set<string>()

  for (const task of Object.values(tasks)) {
    const hostId = options?.taskHosts?.[task.id] ?? hostOfPath(task.projectPath)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    if (isTaskInArchivedProject(task, projects)) continue

    const stepSessions = collectTaskStepSessions(task, byId)
    for (const stepSession of stepSessions) {
      claimedStepSessionIds.add(stepSession.id)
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
      projectName: resolveTaskProjectName(task, projects, hints),
      updatedAt: activeTaskUpdatedAt(task, stepSessions),
    })
  }

  // 双重防重：步骤会话及其派生子会话全部聚合进对应工作流主条目，绝不在活动视图单独刷屏或重复计数。
  const sessionItems = activitySessions(byId, projects, {
    hosts,
    away,
    activeIds,
    bots: options?.bots,
    requestsById: options?.requestsById,
    escalatedWorkIds: options?.escalatedWorkIds,
  })
    .filter((item) => !claimedStepSessionIds.has(item.id))
    .map((item) =>
      item.node.children.some((child) => claimedStepSessionIds.has(child.summary.id))
        ? {
            ...item,
            node: {
              ...item.node,
              children: item.node.children.filter(
                (child) => !claimedStepSessionIds.has(child.summary.id),
              ),
            },
          }
        : item,
    )

  const items: ActivityItem[] = [...sessionItems, ...taskItems]

  return items.sort(
    (a, b) =>
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

/** Collects all non-archived unread session IDs (top-level, sub-sessions, and task step sessions) across `items`. */
export function collectUnreadSessionIds(
  items: readonly (Pick<ActivitySession, 'node'> | ActivityItem)[],
  activeIds?: ReadonlySet<string>,
): string[] {
  const ids: string[] = []
  for (const item of items) {
    if ('kind' in item && item.kind === 'task') {
      for (const session of item.stepSessions) {
        if (isUnreadCompletedSummary(session, undefined, activeIds)) {
          ids.push(session.id)
        }
      }
      continue
    }
    const { node } = item
    if (isUnreadCompletedSummary(node.summary, node.subagents, activeIds)) {
      ids.push(node.summary.id)
    }
    for (const child of node.children) {
      if (isUnreadCompletedSummary(child.summary, child.subagents, activeIds)) {
        ids.push(child.summary.id)
      }
    }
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
    if (item.task.archivedAt === null && item.task.unread && !activeTaskIds?.has(item.task.id)) {
      ids.push(item.task.id)
    }
  }
  return ids
}

/**
 * Session IDs to mark read when opening a row in the Recently completed section: clears the opened
 * session itself when unread, or falls back to unread sub-sessions if a collapsed parent rolled
 * them up while already read itself.
 */
export function unreadIdsForOpen(
  item: Pick<ActivitySession, 'node'>,
  opened: Pick<SessionSummary, 'id' | 'attention'>,
  activeIds?: ReadonlySet<string>,
): string[] {
  if (opened.attention === 'unread') return [opened.id]
  if (opened.id === item.node.summary.id) {
    return collectUnreadSessionIds([item], activeIds)
  }
  return []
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
 * Never includes running, waiting, interrupted, background, or non-archivable rows (such as
 * `bot_main`).
 */
export function collectArchivableCompletedTargets(
  items: readonly ActivityItem[],
): ArchivableCompletedTargets {
  const sessionIds: string[] = []
  const taskIds: string[] = []
  for (const item of items) {
    if (item.bucket !== 'completed') continue
    if (item.kind === 'task') {
      if (item.task.archivedAt === null && item.task.status !== 'running') {
        taskIds.push(item.task.id)
      }
      continue
    }
    if (canArchiveSession(item.node.summary)) {
      sessionIds.push(item.node.summary.id)
    }
  }
  return {
    sessionIds,
    taskIds,
    total: sessionIds.length + taskIds.length,
  }
}

/** Counts activity items (sessions + workflow tasks) per bucket and overall. */
export function countActivitySessions(
  items: readonly (Pick<ActivityItem, 'bucket'> & { status?: Pick<RowStatus, 'unread'> })[],
): ActivityCounts {
  let waiting = 0
  let interrupted = 0
  let running = 0
  let background = 0
  let completed = 0
  let unreadCompleted = 0
  for (const item of items) {
    if (item.bucket === 'waiting') waiting++
    else if (item.bucket === 'interrupted') interrupted++
    else if (item.bucket === 'running') running++
    else if (item.bucket === 'background') background++
    else {
      completed++
      if (item.status?.unread) unreadCompleted++
    }
  }
  return {
    waiting,
    interrupted,
    running,
    background,
    completed,
    unreadCompleted,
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
  if (counts.completed > 0) parts.push(t('activity.completedCount', { count: counts.completed }))
  return parts.length > 0 ? parts.join(t('activity.separator')) : null
}

/** Accessible label combining the localized Search action name with the platform shortcut. */
export function searchButtonLabel(searchLabel: string, shortcut: string): string {
  return shortcut ? `${searchLabel} ${shortcut}` : searchLabel
}
