// What the Overview page lists: the tasks and top-level sessions that have something to say, each
// in one of five states, with its steps as every view draws them.

import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  type SessionOutputs,
  type SessionSummary,
} from '@shared/agent-host'
import {
  botChatOfSession,
  botRequestChatSession,
  isBotRequestAwaitingApproval,
  isBotWorkProjectVisible,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import {
  OVERVIEW_ACTIVE_STATES,
  OVERVIEW_STATES,
  type OverviewActiveState,
  type OverviewState,
  type RecentOverviewCandidate,
} from '@shared/overview-sessions'
import { scopedRoutineBotId } from '@shared/routine-bot'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { latestActivityOf } from '@shared/session-pin'
import type { AgentId } from '@shared/thread'
import type { StepState, TaskSummary } from '@shared/workflow'
import { joinBackground, type Background } from '@renderer/features/sidebar/row-status'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { SessionNode } from '@renderer/stores/sessions'

/** Active Overview row states pinned ahead of recent history. */
export const ACTIVE_STATES = OVERVIEW_ACTIVE_STATES
export type { OverviewActiveState }

/** In the order the page lists them: active work first, then recent sessions. */
export const STATES = OVERVIEW_STATES
export type { OverviewState }

export type StepLook = 'done' | 'running' | 'you' | 'error' | 'waiting' | 'todo'

export interface OverviewStep {
  id: string
  name: string
  look: StepLook
  agentId: AgentId | null
  sessionId: string | null
  startedAt: number | null
  endedAt: number | null
}

interface RowBase {
  key: string
  state: OverviewState
  projectPath: string
  hostId: string | null
  updatedAt: number
}

export type OverviewRow =
  | (RowBase & { kind: 'task'; task: TaskSummary })
  | (RowBase & { kind: 'session'; node: SessionNode })
  | (RowBase & {
      kind: 'routine'
      routine: RoutineView
      run: RoutineRun
      /** 当本地 sessions store 已有该次运行的会话摘要时附带其节点，便于展示标题/计划与直达会话。 */
      node: SessionNode | null
    })

/** 总览行的来源标识（定时任务名或 Bot 名），用于在列表与详情中清晰标注后台任务归属。 */
export interface OverviewRowSource {
  kind: 'routine' | 'bot'
  /** 定时任务名或 Bot 名称；为空时由界面回退到通用类型名。 */
  name: string
  routineId?: string
  botId?: string
  botRole?: 'work' | 'main'
  /** 定时任务绑定了 Bot 时附带的 Bot 名称，便于补充感知归属。 */
  botName?: string | null
}

/** 点击或按快捷键打开总览行时解析出的目标动作。 */
export type OverviewRowOpenAction =
  | { kind: 'task'; taskId: string }
  | { kind: 'session'; sessionId: string; projectPath: string }
  | { kind: 'bot_chat'; botId: string; sessionId: string; entryId: string | null }
  | { kind: 'routine_active_run'; routine: RoutineView }
  | { kind: 'routine'; routineId: string }

function taskState(task: TaskSummary): OverviewState | null {
  if (task.archivedAt) return null
  if (task.status !== 'running') return task.unread ? 'ready' : null
  if (task.error) return 'stopped'
  if (task.needsYou) return 'you'
  return 'running'
}

function activeSubagentCount(node: SessionNode): number {
  let count = 0
  for (const agent of node.subagents) {
    if (agent.archivedAt) continue
    if (isActivelyRunning(agent) || agent.status === 'starting' || hasActiveBackgroundWork(agent)) {
      count++
    }
  }
  return count
}

/**
 * Background work still running on a session or its non-archived sub-sessions (monitors, commands,
 * schedules, sub-agents, or idle waiting_background), or null when none runs.
 */
export function sessionBackground(node: SessionNode): Background | null {
  const members = [node, ...node.children.filter((c) => !c.summary.archivedAt)]
  const joined = joinBackground(members.map((m) => m.summary.stillRunning))
  const liveSubagents = members.reduce((sum, m) => sum + activeSubagentCount(m), 0)
  const subagents = Math.max(joined?.subagents ?? 0, liveSubagents)
  const commands = joined?.commands ?? 0
  const monitors = joined?.monitors ?? 0
  const workflows = joined?.workflows ?? 0
  const scheduled = joined?.scheduled ?? 0
  if (commands + subagents + monitors + workflows + scheduled > 0) {
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(workflows > 0 ? { workflows } : {}),
      ...(scheduled > 0 ? { scheduled } : {}),
    }
  }
  const waitingBg =
    joined?.unnamed === true || members.some((m) => hasActiveBackgroundWork(m.summary))
  return waitingBg ? { commands: 0, subagents: 0, unnamed: true } : null
}

/** State for an expanded sub-session row in Overview; null when idle. */
export function childSessionState(node: SessionNode): Exclude<OverviewActiveState, 'ready'> | null {
  const { summary } = node
  if (node.permissionCount > 0) return 'you'
  if (summary.attention === 'error' || summary.status === 'failed') return 'stopped'
  if (node.running || summary.status === 'starting') return 'running'
  if (sessionBackground(node) !== null) return 'waiting'
  return null
}

/** 总览行计算的可选上下文，用于过滤已归档 Bot 对话、对已上报工作会话去重并聚合运行中定时任务。 */
export interface OverviewRowsOptions {
  bots?: Record<string, BotView>
  requestsById?: Record<string, BotRequest>
  /** 已加载的定时任务表，用于在总览「运行中」聚合露出正在运行的定时任务。 */
  routines?: Record<string, RoutineView>
  /** 全量会话摘要表，用于关联定时任务运行会话、收集子会话以及防重。 */
  sessionsById?: Record<string, SessionSummary>
  /** Optional pre-filtered active sessions to avoid scanning all sessions for routine fallback. */
  routineSessions?: readonly SessionSummary[]
  /** Optional indexed child lookup to avoid scanning all sessions when building standalone nodes. */
  getChildren?: (parentId: string) => readonly SessionSummary[]
  /** 解析定时任务所属主机 ID，供无项目定时任务识别远端主机归属。 */
  routineHostOf?: (routineId: string) => string | null
}

/** Builds a `SessionNode` with its non-archived children and sub-agents. */
function buildStandaloneSessionNode(
  summary: SessionSummary,
  sessionsById: Readonly<Record<string, SessionSummary>> | undefined,
  getChildren?: (parentId: string) => readonly SessionSummary[],
  seen = new Set<string>(),
): SessionNode {
  seen.add(summary.id)
  const childrenOf = (id: string): readonly SessionSummary[] =>
    getChildren
      ? getChildren(id)
      : sessionsById
        ? Object.values(sessionsById).filter((item) => item.parentId === id)
        : []
  const direct = childrenOf(summary.id).filter((item) => !item.archivedAt && !seen.has(item.id))
  const subagents = direct.filter((item) => item.origin === 'subagent')
  const children = direct
    .filter((item) => item.origin !== 'subagent')
    .map((item) => buildStandaloneSessionNode(item, sessionsById, getChildren, seen))
  const ownRunning = isActivelyRunning(summary)
  const subagentWaiting = subagents.reduce((sum, item) => sum + item.permissionCount, 0)
  const subagentRunning = subagents.some((item) => isActivelyRunning(item))
  const permissionCount =
    summary.permissionCount +
    subagentWaiting +
    children.reduce((sum, child) => sum + child.permissionCount, 0)
  const running = ownRunning || subagentRunning || children.some((child) => child.running)
  return {
    summary,
    children,
    subagents,
    permissionCount,
    running,
    own: { permissionCount: summary.permissionCount, running: ownRunning },
    latestAt: latestActivityOf(childrenOf)(summary),
  }
}

/** 判断定时任务运行记录是否处于正在运行（不含排队、等待审批及已结束状态）。 */
function isRunningRoutineRun(run: RoutineRun | null | undefined): run is RoutineRun {
  return run != null && (run.status === 'starting' || run.status === 'running')
}

interface BotWorkOverviewContext {
  escalatedWorkIds?: ReadonlySet<string>
  waitingBotMainIds: ReadonlySet<string>
  waitingBotIds: ReadonlySet<string>
  botMainByWorkId: ReadonlyMap<string, string>
}

function childWaitingInNode(node: SessionNode): boolean {
  return node.children.some(
    (child) =>
      child.summary.archivedAt == null &&
      (child.permissionCount > 0 || child.summary.status === 'awaiting_permission'),
  )
}

function sessionState(node: SessionNode, workCtx?: BotWorkOverviewContext): OverviewState | null {
  const { summary } = node
  if (summary.origin === 'bot_work') {
    const directWaiting = (summary.directPermissionCount ?? 0) > 0
    const childWaiting = childWaitingInNode(node)
    if (directWaiting || childWaiting) return 'you'

    const isEscalated = workCtx?.escalatedWorkIds
      ? workCtx.escalatedWorkIds.has(summary.id)
      : node.permissionCount > 0
    if (isEscalated) {
      const targetMain = workCtx?.botMainByWorkId.get(summary.id)
      const coveredByWaitingMain = targetMain
        ? (workCtx?.waitingBotMainIds.has(targetMain) ?? false)
        : Boolean(summary.bot?.botId && workCtx?.waitingBotIds.has(summary.bot.botId))
      if (!coveredByWaitingMain) return 'you'
      // 对应 bot_main 已在等你处理：避免同一上报审批在 Flow/Timeline 重复展示为两条「等你处理」行。
      const childRunning = node.children.some(
        (c) => !c.summary.archivedAt && (c.running || c.summary.status === 'starting'),
      )
      if (childRunning) return 'running'
      if (summary.attention === 'error' || summary.status === 'failed') return 'stopped'
      if (sessionBackground(node) !== null) return 'waiting'
      const unread =
        summary.attention === 'unread' ||
        node.children.some((c) => !c.summary.archivedAt && c.summary.attention === 'unread')
      return unread ? 'ready' : null
    }
    if (summary.attention === 'error' || summary.status === 'failed') return 'stopped'
    const starting =
      summary.status === 'starting' ||
      node.children.some((c) => !c.summary.archivedAt && c.summary.status === 'starting')
    if (node.running || starting || node.permissionCount > 0) return 'running'
    if (sessionBackground(node) !== null) return 'waiting'
    const unread =
      summary.attention === 'unread' ||
      node.children.some((c) => !c.summary.archivedAt && c.summary.attention === 'unread')
    return unread ? 'ready' : null
  }
  if (node.permissionCount > 0 || summary.status === 'awaiting_permission') return 'you'
  if (summary.attention === 'error' || summary.status === 'failed') return 'stopped'
  const starting =
    summary.status === 'starting' ||
    node.children.some((c) => !c.summary.archivedAt && c.summary.status === 'starting')
  if (node.running || starting) return 'running'
  if (sessionBackground(node) !== null) return 'waiting'
  const unread =
    summary.attention === 'unread' ||
    node.children.some((c) => !c.summary.archivedAt && c.summary.attention === 'unread')
  return unread ? 'ready' : null
}

/** 从 Bot 请求表解析上报待审批工作会话与目标 bot_main 的映射。 */
function resolveBotMainByWorkId(
  requestsById: Record<string, BotRequest> | undefined,
  bots: Record<string, BotView> | undefined,
): Map<string, string> {
  const map = new Map<string, string>()
  if (!requestsById) return map
  for (const req of Object.values(requestsById)) {
    if (!isBotRequestAwaitingApproval(req) || !req.sessionId) continue
    const bot = bots?.[req.botId]
    const targetMain = req.escalatedSessionId ?? (bot ? botRequestChatSession(bot, req) : null)
    // A webhook's work asks in its own session, whatever else the Bot's chats wait for.
    const asksItself = req.source.kind === 'webhook' ? req.sessionId : null
    const asksIn = targetMain ?? asksItself
    if (asksIn) map.set(req.sessionId, asksIn)
  }
  return map
}

/** The rows of every state, the latest first within each. */
export function overviewRows(
  tasks: Record<string, TaskSummary>,
  sessions: readonly SessionNode[],
  escalatedWorkIds?: ReadonlySet<string>,
  options?: OverviewRowsOptions,
): OverviewRow[] {
  const rows: OverviewRow[] = []
  for (const task of Object.values(tasks)) {
    const state = taskState(task)
    if (!state) continue
    rows.push({
      kind: 'task',
      key: `task:${task.id}`,
      state,
      task,
      projectPath: task.projectPath,
      hostId: hostOfPath(task.projectPath),
      updatedAt: task.updatedAt,
    })
  }
  const bots = options?.bots
  const waitingBotMainIds = new Set<string>()
  const waitingBotIds = new Set<string>()
  const botWorkNodes: SessionNode[] = []

  // 第一阶段：先分类普通会话与未归档的 bot_main，收集已在「等你处理」中的 Bot 主对话用于第二阶段防重。
  for (const node of sessions) {
    if (node.summary.origin === 'bot_work') {
      botWorkNodes.push(node)
      continue
    }
    if (node.summary.origin === 'bot_main') {
      const bot = node.summary.bot?.botId ? bots?.[node.summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, node.summary.id)?.archived) continue
    }
    const state = sessionState(node)
    if (!state) continue
    if (node.summary.origin === 'bot_main' && state === 'you') {
      waitingBotMainIds.add(node.summary.id)
      if (node.summary.bot?.botId) waitingBotIds.add(node.summary.bot.botId)
    }
    rows.push({
      kind: 'session',
      key: `session:${node.summary.id}`,
      state,
      node,
      projectPath: node.summary.projectPath,
      hostId: hostOfPath(node.summary.projectPath),
      updatedAt: node.summary.updatedAt,
    })
  }

  // 第二阶段：分类 bot_work 工作会话，已由对应 bot_main 承载的上报审批不再重复展示。
  const workCtx: BotWorkOverviewContext = {
    escalatedWorkIds,
    waitingBotMainIds,
    waitingBotIds,
    botMainByWorkId: resolveBotMainByWorkId(options?.requestsById, bots),
  }
  for (const node of botWorkNodes) {
    const state = sessionState(node, workCtx)
    if (!state) continue
    // `bot_private` 工作会话对外面总览隐藏（仅保留未被主对话覆盖的直审审批项，避免遗漏阻塞审批）。
    if (state !== 'you') {
      const bot = node.summary.bot?.botId ? bots?.[node.summary.bot.botId] : undefined
      if (!isBotWorkProjectVisible(node.summary, bot)) continue
    }
    rows.push({
      kind: 'session',
      key: `session:${node.summary.id}`,
      state,
      node,
      projectPath: node.summary.projectPath,
      hostId: hostOfPath(node.summary.projectPath),
      updatedAt: node.summary.updatedAt,
    })
  }

  // 第三阶段：将正在运行的定时任务聚合到「运行中」，优先复用已同步的实时会话并按 sessionId 防重，
  // 绝不向「等你处理」或「可交付」重复注入条目。
  const seenSessionIds = new Set<string>()
  for (const row of rows) {
    if (row.kind === 'session') seenSessionIds.add(row.node.summary.id)
  }
  const routines = options?.routines
  const sessionsById = options?.sessionsById
  if (routines) {
    for (const routine of Object.values(routines)) {
      const run = routine.activeRun
      if (!isRunningRoutineRun(run)) continue
      const summary = run.sessionId ? sessionsById?.[run.sessionId] : undefined
      if (summary?.archivedAt != null) continue
      // 若对应会话已进入审批等待态，交由审批队列呈现，不重复落入「运行中」。
      if (summary && (summary.permissionCount > 0 || summary.status === 'awaiting_permission')) {
        continue
      }
      if (run.sessionId && seenSessionIds.has(run.sessionId)) continue
      const node = summary
        ? buildStandaloneSessionNode(summary, sessionsById, options?.getChildren)
        : null
      const projectPath = summary?.projectPath ?? routine.projectPath ?? ''
      const hostId =
        (summary ? hostOfPath(summary.projectPath) : null) ??
        (routine.projectPath ? hostOfPath(routine.projectPath) : null) ??
        options?.routineHostOf?.(routine.id) ??
        null
      const updatedAt = Math.max(summary?.updatedAt ?? 0, run.startedAt ?? 0, routine.updatedAt)
      rows.push({
        kind: 'routine',
        key: `routine:${routine.id}:${run.id}`,
        state: 'running',
        routine,
        run,
        node,
        projectPath,
        hostId,
        updatedAt,
      })
      if (run.sessionId) seenSessionIds.add(run.sessionId)
    }
  }
  // 兜底：当定时任务列表尚未加载完毕，但本地已有正在运行的 `origin === 'routine'` 实时会话摘要时同样露出。
  if (sessionsById) {
    const routineCandidates = options?.routineSessions ?? Object.values(sessionsById)
    for (const summary of routineCandidates) {
      if (summary.origin !== 'routine' || summary.archivedAt != null) continue
      if (seenSessionIds.has(summary.id)) continue
      if (summary.permissionCount > 0 || summary.status === 'awaiting_permission') continue
      if (!isActivelyRunning(summary) && summary.status !== 'starting') continue
      const routineId = summary.routine?.routineId
      const matchedRoutine = routineId ? routines?.[routineId] : undefined
      // 若定时任务表已知该任务且其活动运行已结束或转为等待审批，以权威状态为准避免过期摘要滞留。
      if (matchedRoutine && !isRunningRoutineRun(matchedRoutine.activeRun)) continue
      const node = buildStandaloneSessionNode(summary, sessionsById, options?.getChildren)
      rows.push({
        kind: 'session',
        key: `session:${summary.id}`,
        state: 'running',
        node,
        projectPath: summary.projectPath,
        hostId: hostOfPath(summary.projectPath),
        updatedAt: summary.updatedAt,
      })
      seenSessionIds.add(summary.id)
    }
  }

  return rows.sort(
    (a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || b.updatedAt - a.updatedAt,
  )
}

/** Converts selected non-active recent candidates into Overview rows with state `recent`. */
export function recentOverviewRows(
  candidates: readonly RecentOverviewCandidate[],
  sessionsById: Readonly<Record<string, SessionSummary>>,
  getChildren?: (parentId: string) => readonly SessionSummary[],
): OverviewRow[] {
  return candidates.map((candidate): OverviewRow => {
    if (candidate.kind === 'task') {
      return {
        kind: 'task',
        key: `task:${candidate.task.id}`,
        state: 'recent',
        task: candidate.task,
        projectPath: candidate.task.projectPath,
        hostId: hostOfPath(candidate.task.projectPath),
        updatedAt: candidate.task.updatedAt,
      }
    }
    const node = buildStandaloneSessionNode(candidate.summary, sessionsById, getChildren)
    return {
      kind: 'session',
      key: `session:${candidate.summary.id}`,
      state: 'recent',
      node,
      projectPath: candidate.summary.projectPath,
      hostId: hostOfPath(candidate.summary.projectPath),
      updatedAt: candidate.summary.updatedAt,
    }
  })
}

/** 解析总览行的来源标签元信息（定时任务名 / Bot 名），普通会话与工作流任务返回 null。 */
export function overviewRowSource(
  row: OverviewRow,
  context?: {
    bots?: Record<string, BotView>
    routines?: Record<string, RoutineView>
  },
): OverviewRowSource | null {
  if (row.kind === 'routine') {
    const botId =
      scopedRoutineBotId(row.hostId, row.routine.botId) ?? row.node?.summary.bot?.botId ?? undefined
    const botName =
      (botId ? context?.bots?.[botId]?.name : undefined) ?? row.node?.summary.bot?.botName ?? null
    return {
      kind: 'routine',
      name: row.routine.name.trim(),
      routineId: row.routine.id,
      ...(botId ? { botId } : {}),
      botName,
    }
  }
  if (row.kind !== 'session') return null
  const { summary } = row.node
  if (summary.origin === 'routine') {
    const routineId = summary.routine?.routineId
    const routine = routineId ? context?.routines?.[routineId] : undefined
    const botId = scopedRoutineBotId(row.hostId, routine?.botId) ?? summary.bot?.botId ?? undefined
    const botName =
      (botId ? context?.bots?.[botId]?.name : undefined) ?? summary.bot?.botName ?? null
    return {
      kind: 'routine',
      name: routine?.name?.trim() ?? '',
      ...(routineId ? { routineId } : {}),
      ...(botId ? { botId } : {}),
      botName,
    }
  }
  if ((summary.origin === 'bot_work' || summary.origin === 'bot_main') && summary.bot) {
    const botId = summary.bot.botId
    const botName = context?.bots?.[botId]?.name?.trim() ?? summary.bot.botName?.trim() ?? ''
    return {
      kind: 'bot',
      name: botName,
      botId,
      botRole: summary.origin === 'bot_main' ? 'main' : 'work',
    }
  }
  return null
}

/**
 * 解析点击/快捷键打开某条总览行时的统一导航动作：
 * - 运行中的定时任务：有本地会话摘要直接打开会话，有 sessionId 走 `openActiveRun`，尚未分配时打开定时任务页；
 * - Bot 主对话：打开对应 Bot 对话；
 * - Bot 工作会话：上报待审批时跳主对话对应卡片，其余（含运行中）直接打开实时工作会话。
 */
export function resolveOverviewRowOpenAction(
  row: OverviewRow,
  context?: {
    requestsById?: Record<string, BotRequest>
  },
): OverviewRowOpenAction {
  if (row.kind === 'task') return { kind: 'task', taskId: row.task.id }
  if (row.kind === 'routine') {
    if (row.node) {
      return {
        kind: 'session',
        sessionId: row.node.summary.id,
        projectPath: row.node.summary.projectPath,
      }
    }
    if (row.run.sessionId) {
      return { kind: 'routine_active_run', routine: row.routine }
    }
    return { kind: 'routine', routineId: row.routine.id }
  }
  const { summary } = row.node
  if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
    return {
      kind: 'bot_chat',
      botId: summary.bot.botId,
      sessionId: summary.id,
      entryId: null,
    }
  }
  if (
    summary.origin === 'bot_work' &&
    row.state === 'you' &&
    summary.bot?.botId &&
    !(summary.directPermissionCount && summary.directPermissionCount > 0)
  ) {
    const req = context?.requestsById
      ? Object.values(context.requestsById).find((r) => r.sessionId === summary.id)
      : undefined
    // 仅当工作会话已将权限上报到主对话时跳转主对话；未上报直审项或运行中直接打开工作会话。
    if (req?.escalatedSessionId) {
      return {
        kind: 'bot_chat',
        botId: summary.bot.botId,
        sessionId: req.escalatedSessionId,
        entryId: req.escalatedEntryId ?? null,
      }
    }
  }
  return { kind: 'session', sessionId: summary.id, projectPath: summary.projectPath }
}

/** 总览来源标签使用到的 i18n 键集合。 */
export type OverviewSourceKey =
  | 'source.routine'
  | 'source.routineNamed'
  | 'source.routineBot'
  | 'source.routineNamedBot'
  | 'source.bot'
  | 'source.botNamed'

/** 格式化总览行的来源徽标文案，确保定时任务名与 Bot 名清晰可见且不与标题冗余重复。 */
export function formatOverviewSourceLabel(
  source: OverviewRowSource | null,
  title: string,
  t: (key: OverviewSourceKey, params?: Record<string, string>) => string,
): string | null {
  if (!source) return null
  if (source.kind === 'routine') {
    const routineName = source.name.trim()
    const botName = source.botName?.trim() || ''
    if (routineName && routineName !== title.trim()) {
      return botName
        ? t('source.routineNamedBot', { name: routineName, bot: botName })
        : t('source.routineNamed', { name: routineName })
    }
    return botName ? t('source.routineBot', { bot: botName }) : t('source.routine')
  }
  const botName = source.name.trim()
  if (source.botRole === 'main') {
    return botName && !title.startsWith(botName)
      ? t('source.botNamed', { name: botName })
      : t('source.bot')
  }
  return botName ? t('source.botNamed', { name: botName }) : t('source.bot')
}

/**
 * 判断总览收件箱下方状态分组（运行中 / 等待中 / 已停下）是否展开：
 * - 用户手动切换过时始终尊重用户记录；
 * - 未切换过时，「运行中」在全部筛选视图下默认直接展开，便于一眼跟进运行中的定时任务、Bot 与普通会话。
 */
export function isInboxRestSectionOpen(
  state: OverviewState,
  unfolded: Readonly<Record<string, boolean>>,
  kindFilter: string,
): boolean {
  if (state in unfolded) return unfolded[state] === true
  return state === 'running' && kindFilter === 'all'
}

export function countByState(rows: readonly OverviewRow[]): Record<OverviewState, number> {
  const counts: Record<OverviewState, number> = {
    ready: 0,
    you: 0,
    running: 0,
    waiting: 0,
    stopped: 0,
    recent: 0,
  }
  for (const row of rows) counts[row.state]++
  return counts
}

const TASK_LOOK: Record<StepState, StepLook> = {
  done: 'done',
  running: 'running',
  needs_you: 'you',
  error: 'error',
  waiting: 'waiting',
  not_reached: 'todo',
}

/** A task's steps in its workflow's order. */
export function taskSteps(task: TaskSummary, name: (id: string, fallback: string) => string) {
  return task.steps.map((step): OverviewStep => ({
    id: step.id,
    name: name(step.id, step.name),
    look: TASK_LOOK[step.state],
    agentId: step.agentId,
    sessionId: step.sessionId,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
  }))
}

/** A session's latest plan as steps; the item in progress takes the session's state. */
export function planSteps(
  outputs: SessionOutputs | null,
  state: OverviewState,
): OverviewStep[] | null {
  const plan = outputs?.plan
  if (!plan || plan.length === 0) return null
  const front: StepLook =
    state === 'you'
      ? 'you'
      : state === 'running'
        ? 'running'
        : state === 'stopped'
          ? 'error'
          : 'waiting'
  return plan.map((item, i) => ({
    id: String(i),
    name: item.content,
    look: item.status === 'completed' ? 'done' : item.status === 'in_progress' ? front : 'todo',
    agentId: null,
    sessionId: null,
    startedAt: null,
    endedAt: null,
  }))
}

/** The step in front: the first that is neither done nor still to come. */
export function frontStep(steps: readonly OverviewStep[] | null): OverviewStep | null {
  return steps?.find((step) => step.look !== 'done' && step.look !== 'todo') ?? null
}

/** How many steps are done, as "3/5". */
export function doneOf(steps: readonly OverviewStep[]): string {
  return `${steps.filter((step) => step.look === 'done').length}/${steps.length}`
}

/** The first line of a reply without its Markdown marks, for a row. */
export function replyLine(reply: string | null | undefined): string | null {
  const line = reply
    ?.split('\n')
    .map((l) =>
      l
        .replace(/^[#>\-*\s]+/, '')
        .replace(/[*_`]/g, '')
        .trim(),
    )
    .find((l) => l.length > 0)
  return line || null
}

/** Structured subtitle segments for an Overview row and its full tooltip string. */
export interface RowSubParts {
  source: string | null
  project: string | null
  by: string | null
  extra: string | null
  host: string | null
  fullText: string
}

/** Splits a row's subtitle into structured segments and builds its full tooltip text. */
export function rowSubParts(
  facts: { sourceText?: string | null; project: string; by: string; host: string | null },
  {
    project = true,
    extra = null,
    separator,
  }: { project?: boolean; extra?: string | null; separator: string },
): RowSubParts {
  const source = facts.sourceText || null
  const projectName = project && facts.project ? facts.project : null
  const by = facts.by || null
  const extraText = extra || null
  const host = facts.host || null
  const fullText = [source, projectName, by, extraText, host].filter(Boolean).join(separator)
  return { source, project: projectName, by, extra: extraText, host, fullText }
}

/** Builds a row hover tooltip that exposes full truncated title and subtitle metadata. */
export function rowTooltip(title: string, subtitle: string): string {
  return subtitle ? `${title}\n${subtitle}` : title
}

// The timeline.

export interface TimelineBar {
  key: string
  name: string
  look: StepLook
  from: number
  to: number
  /** Still going at `to`, which is now. */
  open: boolean
}

/** A task's steps that started, as bars; one at work or waiting runs to now. */
export function taskBars(steps: readonly OverviewStep[], now: number): TimelineBar[] {
  return steps.flatMap((step) => {
    if (step.startedAt === null) return []
    const open = step.endedAt === null && (step.look === 'running' || step.look === 'you')
    return [
      {
        key: step.id,
        name: step.name,
        look: step.look,
        from: step.startedAt,
        to: step.endedAt ?? (open ? now : step.startedAt),
        open,
      },
    ]
  })
}

/** A session's running or waiting period, or its last ended turn, as a bar. */
export function sessionBars(
  state: OverviewState,
  updatedAt: number,
  outputs: SessionOutputs | null,
  name: string,
  now: number,
): TimelineBar[] {
  if (state === 'running' || state === 'you' || state === 'waiting') {
    const from = state === 'waiting' ? updatedAt : (outputs?.turnStartedAt ?? updatedAt)
    const look: StepLook = state === 'you' ? 'you' : state === 'running' ? 'running' : 'waiting'
    return [{ key: 'turn', name, look, from, to: now, open: true }]
  }
  const ms = outputs?.turnMs ?? 0
  return [
    {
      key: 'turn',
      name,
      look: state === 'stopped' ? 'error' : 'done',
      from: updatedAt - ms,
      to: updatedAt,
      open: false,
    },
  ]
}
