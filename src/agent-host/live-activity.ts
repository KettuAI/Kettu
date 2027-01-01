// 主机实时活动快照（`host:live-activity`）纯函数聚合模块：
// 将普通公开会话与工作流任务统一聚合成移动端灵动岛/锁屏实时活动所需的 `HostActivitySnapshot`，
// 保持普通会话列表（`isListedOrigin`）不暴露碎片化的 `origin === 'task'` 步骤会话，
// 同时让工作流在整段生命周期（运行、跨步骤切换、等待人工审核/交互、短时终态窗口）内稳定保活。

import path from 'node:path'
import {
  backgroundTaskCount,
  isActivelyRunning,
  isWaitingBackground,
  repliedWithBackgroundWork,
  sessionBackgroundWorkState,
  type SessionSummary,
} from '@shared/agent-host'
import type {
  HostActivityBackground,
  HostActivityFollowData,
  HostActivityFollowTask,
  HostActivityLimit,
  HostActivityRecent,
  HostActivityRunning,
  HostActivitySessionMeta,
  HostActivitySnapshot,
  HostActivityWaitingMeta,
} from '@shared/host-control'
import type { FollowStepState } from '@shared/remote/push'
import { keptSteps } from '@shared/task-steps'
import { cutText } from '@shared/whole-text'
import { formatStepTitle, type RoundView, type TaskNeed, type TaskView } from '@shared/workflow'
import { t } from './i18n'
import { endedBody } from './workflow/brought-about'
import { WORKING } from './workflow/views'

/** 失败状态在实时活动中的展示窗口（15 分钟）。 */
export const HOST_ACTIVITY_ERROR_WINDOW_MS = 15 * 60_000
/** 完成状态在实时活动中的展示窗口（2 分钟）。 */
export const HOST_ACTIVITY_ENDED_WINDOW_MS = 2 * 60_000
/** 套餐限额暂停状态在实时活动中的展示窗口（30 分钟）。 */
export const HOST_ACTIVITY_LIMIT_WINDOW_MS = 30 * 60_000

const MAX_RUNNING_ITEMS = 50
const MAX_RECENT_ITEMS = 10
const MAX_FOLLOW_ITEMS = 2000
const MAX_FOLLOW_LINE_CHARS = 300
const FALLBACK_WORKFLOW_AGENT_ID = 'kettu'

export interface HostActivitySnapshotInput {
  /** 当前主机时间戳（ms）。 */
  now: number
  /** `sessions.activitySummaries(now)` 返回的普通公开会话摘要。 */
  sessions: readonly SessionSummary[]
  /** 当前主机上活跃及近期结束的工作流任务视图。 */
  tasks: readonly TaskView[]
  /** 按需查询工作流本机步骤会话（或原发起会话）的实时摘要，用于提取实时工具活动与权限等待元数据。 */
  stepSessionSummary?: (sessionId: string) => SessionSummary | null
  /** When a session's last background task ended, if that was after its turn did. */
  backgroundEndedAt?: (session: SessionSummary) => number | undefined
  /** Local Bots currently living on this host (for followed-Bot liveness and names). */
  bots?: readonly { id: string; name: string; mainSessionId: string | null; paused: boolean }[]
  /** Unarchived projects registered on this host (for followed-project liveness and names). */
  projects?: readonly { path: string; name: string }[]
  /** All unarchived, non-prepared public session ids on this host (for followed-session liveness). */
  activeSessionIds?: readonly string[]
  /** All non-archived, non-cancelled, non-dropped task ids on this host (for followed-task liveness). */
  activeTaskIds?: readonly string[]
}

const VALID_STEP_STATES = new Set<FollowStepState>([
  'not_reached',
  'waiting',
  'running',
  'needs_you',
  'done',
  'error',
])

/** `ids` once each and in order, as the host keeps them, so a long list is seldom sorted here. */
function inOrder(ids: readonly string[]): string[] {
  const ordered = ids.every((id, i) => i === 0 || ids[i - 1]! < id)
  return ordered ? [...ids] : [...new Set(ids)].sort()
}

function sameIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return a?.length === b?.length && (a?.every((id, i) => id === b![i]) ?? true)
}

function openPullRequestOf(session: SessionSummary): number | undefined {
  if (session.prs) {
    const open = session.prs.find((pr) => pr.state === 'open' || pr.state === 'draft')
    if (open && open.number > 0) return open.number
  }
  if (session.pr && session.pr.state.toLowerCase() === 'open' && session.pr.number > 0) {
    return session.pr.number
  }
  return undefined
}

function stepStatesOf(task: TaskView): FollowStepState[] | undefined {
  const out: FollowStepState[] = []
  for (const step of keptSteps(task)) {
    if (VALID_STEP_STATES.has(step.state as FollowStepState)) {
      out.push(step.state as FollowStepState)
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * How many background tasks a session that does not work waits on, 0 when its agent names none;
 * null when it waits on nothing but scheduled wake-ups, or on nothing at all.
 */
function backgroundWait(s: SessionSummary): number | null {
  if (!s.stillRunning || isActivelyRunning(s)) return null
  const count = backgroundTaskCount(s.stillRunning)
  return count > 0 || s.stillRunning.unnamed === true ? count : null
}

function firstNonEmptyLine(text: string | null | undefined): string | undefined {
  if (!text) return undefined
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  return line || undefined
}

function projectNameOf(projectPath: string): string | undefined {
  const trimmed = projectPath.trim()
  if (!trimmed) return undefined
  return path.basename(trimmed) || undefined
}

/** 选出最能代表该工作流任务的合法 `agentId`（始终返回非空标识以通过跨端协议校验）。 */
function resolveTaskAgentId(
  task: TaskView,
  focusRound: RoundView | undefined,
  stepSummary: SessionSummary | null,
  sessionById: ReadonlyMap<string, SessionSummary>,
  stepSessionSummary?: (sessionId: string) => SessionSummary | null,
): string {
  if (stepSummary?.agentId) return stepSummary.agentId
  if (focusRound?.by?.agentId) return focusRound.by.agentId
  for (let i = task.rounds.length - 1; i >= 0; i--) {
    const agentId = task.rounds[i]?.by?.agentId
    if (agentId) return agentId
  }
  if (task.agents[0]) return task.agents[0]
  for (const waiting of task.waiting) {
    if (waiting.pick?.by.agentId) return waiting.pick.by.agentId
    if (
      waiting.blocked &&
      (waiting.blocked.kind === 'limit' || waiting.blocked.kind === 'unusable')
    ) {
      return waiting.blocked.agentId
    }
  }
  const pinned = Object.values(task.pins)[0]
  if (pinned?.agentId) return pinned.agentId
  if (task.from?.sessionId) {
    const fromSummary =
      sessionById.get(task.from.sessionId) ?? stepSessionSummary?.(task.from.sessionId) ?? null
    if (fromSummary?.agentId) return fromSummary.agentId
  }
  return FALLBACK_WORKFLOW_AGENT_ID
}

/** 判断某轮次是否持有可用于本机深链跳转的真实本机会话 ID（排除远端步骤与已删除会话）。 */
function usableLocalSessionId(round: RoundView | undefined): string | null {
  if (!round || round.hostId || !round.sessionId) return null
  if (round.stuck?.reason === 'session_gone') return null
  return round.sessionId
}

/**
 * 为工作流任务级条目挑选稳定的 `sessionId`：
 * 1. 优先焦点轮次的本机会话 ID（已发布 iOS 客户端点击灵动岛可直接打开步骤并自动补全 Task 返回栈）；
 * 2. 跨步骤切换或远端/人工步骤时，回退至最近一个本机步骤会话，避免步骤间隙断连；
 * 3. 尚无任何本机步骤会话时回退至原发起会话（前提是未被同槽位其他条目占用）；
 * 4. 最终兜底使用任务级 `task.id`，保证去重唯一且符合跨端 ID 协议。
 */
function pickTaskSessionId(
  task: TaskView,
  preferredRound: RoundView | undefined,
  takenIds: ReadonlySet<string>,
): string {
  const preferred = usableLocalSessionId(preferredRound)
  if (preferred && !takenIds.has(preferred)) return preferred
  for (let i = task.rounds.length - 1; i >= 0; i--) {
    const candidate = usableLocalSessionId(task.rounds[i])
    if (candidate && !takenIds.has(candidate)) return candidate
  }
  const fromSessionId = task.from?.sessionId
  if (fromSessionId && !takenIds.has(fromSessionId)) return fromSessionId
  return task.id
}

function roundRecency(round: RoundView): number {
  return round.endedAt ?? round.startedAt ?? round.queuedAt
}

/** 从候选轮次集合中选出最新活跃的一轮（时间相同优先数组靠后的最新轮次）。 */
function pickLatestRound(rounds: readonly RoundView[]): RoundView | undefined {
  let best: RoundView | undefined
  let bestAt = -1
  for (const round of rounds) {
    const at = roundRecency(round)
    if (!best || at >= bestAt) {
      best = round
      bestAt = at
    }
  }
  return best
}

function stepNameMap(task: TaskView): Map<string, string> {
  const names = new Map<string, string>()
  for (const step of task.steps) {
    names.set(step.id, step.prefix?.trim() || step.name)
  }
  for (const step of task.workflow.steps) {
    if (!names.has(step.id)) names.set(step.id, step.prefix?.trim() || step.name)
  }
  return names
}

/**
 * Formats a Dynamic Island / waiting-card title with immutable workflow+step prefix when structured
 * v2 prefix metadata (`step.prefix` / `workflowShortName`) is populated on the task view.
 */
function liveStepTitle(
  task: TaskView,
  round: RoundView | undefined,
  fallbackTitle: string,
): string {
  if (!round) return fallbackTitle
  const stepMeta = task.steps.find((s) => s.id === round.stepId)
  const prefix = stepMeta?.prefix?.trim()
  const scope = task.workflowShortName?.trim()
  if (!prefix || !scope) return fallbackTitle
  const dynamic = round.generatedTitle?.trim() || stepMeta?.generatedTitle?.trim() || fallbackTitle
  return formatStepTitle({
    prefix,
    scopeLabel: scope,
    round: round.n,
    dynamicTitle: dynamic,
  }).full
}

/** 计算与 iOS `PlanStepTrailCard` 兼容的工作流总体进度对象。 */
function buildTaskPlan(
  task: TaskView,
  names: ReadonlyMap<string, string>,
  currentStepId: string | undefined,
): HostActivityRunning['plan'] {
  const steps = keptSteps(task)
  const total = steps.length
  if (total <= 0) return undefined
  let done = 0
  for (const step of steps) {
    if (step.state === 'done') done++
  }
  done = Math.min(done, total)

  const currentName =
    (currentStepId ? names.get(currentStepId)?.trim() : undefined) ??
    steps.find((s) => s.state === 'running')?.name.trim() ??
    steps.find((s) => s.state === 'needs_you')?.name.trim() ??
    steps.find((s) => s.state === 'waiting')?.name.trim() ??
    steps.find((s) => s.state === 'error')?.name.trim() ??
    steps.find((s) => s.state !== 'done')?.name.trim() ??
    undefined

  let lastCompleted: string | undefined
  for (let i = task.rounds.length - 1; i >= 0; i--) {
    const round = task.rounds[i]!
    if (round.state !== 'done') continue
    const name = names.get(round.stepId)?.trim()
    if (name && name !== currentName) {
      lastCompleted = name
      break
    }
  }
  if (!lastCompleted) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!
      if (step.state !== 'done') continue
      const name = step.name.trim()
      if (name && name !== currentName) {
        lastCompleted = name
        break
      }
    }
  }

  return {
    done,
    total,
    ...(currentName ? { current: currentName } : {}),
    ...(lastCompleted ? { lastCompleted } : {}),
  }
}

function isRoundActivelyWorking(round: RoundView, limitedStepIds: ReadonlySet<string>): boolean {
  return (
    WORKING.has(round.state) &&
    !round.awaitingUser &&
    !round.heldByUser &&
    !round.pausedByCircuitBreaker &&
    !limitedStepIds.has(round.stepId)
  )
}

function taskErrorNeed(
  task: TaskView,
): Extract<TaskNeed, { kind: 'stuck' | 'end_merge' }> | undefined {
  for (let i = task.needs.length - 1; i >= 0; i--) {
    const need = task.needs[i]!
    if (need.kind === 'stuck' || need.kind === 'end_merge') return need
  }
  return undefined
}

function taskErrorBody(
  task: TaskView,
  need: Extract<TaskNeed, { kind: 'stuck' | 'end_merge' }>,
  names: ReadonlyMap<string, string>,
): string {
  if (need.kind === 'end_merge') {
    const detail = firstNonEmptyLine(need.error)
    if (detail) return detail
    return t('tasks.liveMergeFailed')
  }
  const detail = firstNonEmptyLine(need.detail)
  if (detail) return detail
  const stepName = names.get(need.stepId)?.trim() || task.workflowName.trim() || task.title.trim()
  return t('tasks.liveStuck', { step: stepName || 'Step' })
}

/**
 * 聚合普通公开会话与工作流任务，生成发往父进程与 `remote-host` 的实时活动快照。
 */
export function buildHostActivitySnapshot(input: HostActivitySnapshotInput): HostActivitySnapshot {
  const { now, sessions, tasks, stepSessionSummary } = input

  const running: HostActivityRunning[] = []
  const error: HostActivityRecent[] = []
  const ended: HostActivityRecent[] = []
  const background: HostActivityBackground[] = []
  const followOnlyBackground: HostActivityBackground[] = []
  const waitingMeta: Record<string, HostActivityWaitingMeta> = {}
  const bySession: Record<string, HostActivitySessionMeta> = {}
  const followTasks: Record<string, HostActivityFollowTask> = {}
  const botNameById = new Map<string, string>()
  for (const bot of input.bots ?? []) botNameById.set(bot.id, bot.name)
  const sessionById = new Map<string, SessionSummary>()
  const runningIds = new Set<string>()
  const errorIds = new Set<string>()
  const endedIds = new Set<string>()
  const backgroundIds = new Set<string>()

  let limitPausedCount = 0
  let latestLimitSession: SessionSummary | null = null

  // 1. 聚合普通公开会话（保持既有过滤、窗口与字段语义完全不变）
  for (const s of sessions) {
    sessionById.set(s.id, s)
    const title = s.title?.trim() || 'Session'
    const project = s.scratch ? undefined : projectNameOf(s.projectPath)
    const localBotId = s.bot && s.bot.homeHostId == null ? s.bot.botId : undefined
    const botName = localBotId ? (botNameById.get(localBotId) ?? s.bot?.botName) : undefined
    const botMain = s.origin === 'bot_main' ? (true as const) : undefined
    const scratch = s.scratch ? (true as const) : undefined
    const primaryProjectPath =
      !s.scratch && !botMain ? (s.projectOwner ?? s.projectPath).trim() || undefined : undefined
    const openPr = openPullRequestOf(s)
    const files =
      s.lastTurn?.changedFiles !== undefined && s.lastTurn.changedFiles > 0
        ? s.lastTurn.changedFiles
        : undefined
    const rawLastLine =
      firstNonEmptyLine(s.lastTurn?.summary) ?? firstNonEmptyLine(s.lastTurn?.error) ?? undefined
    const lastLine = rawLastLine ? cutText(rawLastLine, MAX_FOLLOW_LINE_CHARS) : undefined
    const failed =
      (s.attention === 'error' || s.lastTurn?.reason === 'failed') && s.lastTurn?.reason !== 'limit'
        ? (true as const)
        : undefined
    const meta: HostActivitySessionMeta = {
      ...(localBotId ? { botId: localBotId } : {}),
      ...(botName ? { botName } : {}),
      ...(botMain ? { botMain } : {}),
      ...(primaryProjectPath ? { projectPath: primaryProjectPath } : {}),
      ...(scratch ? { scratch } : {}),
      ...(s.parentId ? { parentId: s.parentId } : {}),
      ...(s.task?.taskId ? { taskId: s.task.taskId } : {}),
      ...(openPr !== undefined ? { pullRequest: openPr } : {}),
      ...(files !== undefined ? { files } : {}),
      ...(lastLine ? { lastLine } : {}),
      ...(failed ? { failed } : {}),
      ...(s.lastTurn?.endedAt !== undefined ? { endedAt: s.lastTurn.endedAt } : {}),
      ...((s.stillRunning?.scheduled ?? 0) > 0 ? { scheduled: s.stillRunning!.scheduled } : {}),
      ...(typeof s.stillRunning?.nextScheduledAt === 'number' &&
      Number.isFinite(s.stillRunning.nextScheduledAt)
        ? { nextScheduledAt: s.stillRunning.nextScheduledAt }
        : {}),
    }
    if (Object.keys(meta).length > 0) bySession[s.id] = meta
    if (s.permissionCount > 0) {
      waitingMeta[s.id] = {
        agentId: s.agentId,
        title,
        since: s.updatedAt,
        ...(project ? { project } : {}),
      }
    }
    const heldOpen =
      isWaitingBackground(s) && !!s.stillRunning && sessionBackgroundWorkState(s) === 'running'
    const showInRunning =
      s.status === 'awaiting_permission' ||
      (s.status === 'running' && (!isWaitingBackground(s) || heldOpen))
    if (showInRunning) {
      if (!runningIds.has(s.id)) {
        runningIds.add(s.id)
        const activityBody = s.activity?.detail ? s.activity.detail : s.activity?.title || undefined
        running.push({
          sessionId: s.id,
          agentId: s.agentId,
          title,
          turnStartedAt: s.turnStartedAt ?? s.updatedAt,
          ...(project ? { project } : {}),
          ...(activityBody ? { body: activityBody } : {}),
          ...(s.phase ? { phase: s.phase } : {}),
          ...(s.activity?.toolKind ? { activityKind: s.activity.toolKind } : {}),
          ...(s.plan && s.plan.total > 0
            ? {
                plan: {
                  done: s.plan.done,
                  total: s.plan.total,
                  ...(s.plan.current?.text ? { current: s.plan.current.text } : {}),
                  ...(s.plan.lastCompleted?.text
                    ? { lastCompleted: s.plan.lastCompleted.text }
                    : {}),
                },
              }
            : {}),
          parentId: s.parentId,
          ...(heldOpen ? { waitsOnBackground: true as const } : {}),
        })
      }
    }
    const recent = {
      sessionId: s.id,
      agentId: s.agentId,
      title,
      ...(s.lastTurn?.summary ? { body: s.lastTurn.summary } : {}),
      ...(s.lastTurn?.workedMs !== undefined ? { workedMs: s.lastTurn.workedMs } : {}),
      ...(s.lastTurn?.changedFiles !== undefined ? { changedFiles: s.lastTurn.changedFiles } : {}),
      ...(project ? { project } : {}),
    }
    const tasksLeft = backgroundWait(s)
    const counted = tasksLeft ? { backgroundTasks: tasksLeft } : {}
    if (tasksLeft !== null && heldOpen && !s.lastTurn && !backgroundIds.has(s.id)) {
      backgroundIds.add(s.id)
      background.push({ ...recent, endedAt: s.updatedAt, ...counted, turnOpen: true })
    }
    if (
      s.lastTurn?.reason === 'limit' &&
      now - s.lastTurn.endedAt <= HOST_ACTIVITY_LIMIT_WINDOW_MS
    ) {
      limitPausedCount++
      if (!latestLimitSession || s.lastTurn.endedAt > (latestLimitSession.lastTurn?.endedAt ?? 0)) {
        latestLimitSession = s
      }
    } else if (
      s.attention === 'error' &&
      s.lastTurn?.reason !== 'limit' &&
      now - (s.lastTurn?.endedAt ?? s.updatedAt) <= HOST_ACTIVITY_ERROR_WINDOW_MS
    ) {
      if (!errorIds.has(s.id)) {
        errorIds.add(s.id)
        error.push({
          sessionId: s.id,
          agentId: s.agentId,
          title,
          endedAt: s.lastTurn?.endedAt ?? s.updatedAt,
          ...(s.lastTurn?.error ? { body: s.lastTurn.error } : {}),
          ...(s.lastTurn?.exitCode !== undefined ? { exitCode: s.lastTurn.exitCode } : {}),
          ...(project ? { project } : {}),
        })
      }
    } else if (
      s.attention === 'unread' &&
      // A Bot reports its work itself, so the end of a work session raises no alert of its own.
      s.origin !== 'bot_work' &&
      s.lastTurn &&
      s.lastTurn.reason !== 'failed' &&
      s.lastTurn.reason !== 'limit' &&
      s.lastTurn.reason !== 'cancelled'
    ) {
      const endedAt = input.backgroundEndedAt?.(s) ?? s.lastTurn.endedAt
      if (tasksLeft !== null) {
        if (!backgroundIds.has(s.id)) {
          backgroundIds.add(s.id)
          background.push({ ...recent, endedAt: s.lastTurn.endedAt, ...counted })
        }
      } else if (
        !repliedWithBackgroundWork(s) &&
        now - endedAt <= HOST_ACTIVITY_ENDED_WINDOW_MS &&
        !endedIds.has(s.id)
      ) {
        endedIds.add(s.id)
        ended.push({ ...recent, endedAt })
      }
    }
    // Followed cards keep showing active background tasks even after the reply is read on desktop
    // or for bot_work sessions, while the general background list preserves notification filtering.
    if (tasksLeft !== null && !backgroundIds.has(s.id)) {
      const allowFollowBackground =
        heldOpen ||
        !s.lastTurn ||
        (s.attention !== 'error' &&
          s.lastTurn.reason !== 'failed' &&
          s.lastTurn.reason !== 'limit' &&
          s.lastTurn.reason !== 'cancelled')
      if (allowFollowBackground) {
        backgroundIds.add(s.id)
        followOnlyBackground.push({
          ...recent,
          endedAt: heldOpen ? s.updatedAt : (s.lastTurn?.endedAt ?? s.updatedAt),
          ...counted,
          ...(heldOpen ? { turnOpen: true as const } : {}),
        })
      }
    }
  }

  // 2. 以整个工作流任务为单位聚合活跃、待人工介入、出错与近期完成的工作流
  for (const task of tasks) {
    // 已归档、已取消或已丢弃的任务不纳入实时活动，立即退出保活。
    if (task.archivedAt !== null) continue
    if (task.status === 'cancelled' || task.status === 'dropped') continue

    const title = task.title.trim() || task.workflowName.trim() || 'Workflow'
    const project = projectNameOf(task.projectPath)
    const taskProjectPath = task.projectPath.trim() || undefined
    const names = stepNameMap(task)
    const steps = stepStatesOf(task)
    const stepSessionIds = [
      ...new Set(
        task.rounds
          .map((round) => usableLocalSessionId(round))
          .filter((sid): sid is string => sid !== null),
      ),
    ]
    const attachTaskMeta = (sid: string, includeTaskId: boolean): void => {
      const existing = bySession[sid]
      bySession[sid] = {
        ...existing,
        ...(taskProjectPath && !existing?.projectPath ? { projectPath: taskProjectPath } : {}),
        ...(includeTaskId && !existing?.taskId ? { taskId: task.id } : {}),
        ...(steps && !existing?.steps ? { steps } : {}),
      }
    }
    for (const sid of stepSessionIds) attachTaskMeta(sid, true)

    // 2a. 工作流正常完成（done）：纳入 2 分钟短时结束展示窗口（未读时展示）
    if (task.status === 'done') {
      const endedAt = task.endedAt ?? task.updatedAt
      const lastDoneRound = pickLatestRound(task.rounds.filter((r) => r.state === 'done'))
      // Ended early with a step halfway, it came to nothing the step before could tell.
      const cutShort = task.endedEarly === true && !task.result
      const doneBody =
        (cutShort ? undefined : firstNonEmptyLine(lastDoneRound?.note)) ??
        (task.workflowName.trim() ? endedBody(task.workflowName.trim(), task.steps) : undefined)
      const donePlan = buildTaskPlan(task, names, undefined)
      followTasks[task.id] = {
        title,
        ...(taskProjectPath ? { projectPath: taskProjectPath } : {}),
        status: 'done',
        ...(steps ? { steps } : {}),
        ...(donePlan ? { done: donePlan.done, total: donePlan.total } : {}),
        ...(doneBody ? { line: cutText(doneBody, MAX_FOLLOW_LINE_CHARS) } : {}),
        since: task.createdAt,
        endedAt,
        sessionIds: [...new Set([...stepSessionIds, task.id])],
      }
      if (!task.unread || now - endedAt > HOST_ACTIVITY_ENDED_WINDOW_MS) continue
      const sessionId = pickTaskSessionId(task, lastDoneRound, endedIds)
      if (endedIds.has(sessionId)) continue
      endedIds.add(sessionId)
      const localStepSummary =
        usableLocalSessionId(lastDoneRound) && stepSessionSummary
          ? stepSessionSummary(lastDoneRound!.sessionId!)
          : null
      const agentId = resolveTaskAgentId(
        task,
        lastDoneRound,
        localStepSummary,
        sessionById,
        stepSessionSummary,
      )
      attachTaskMeta(sessionId, sessionId === task.id || stepSessionIds.includes(sessionId))
      ended.push({
        sessionId,
        agentId,
        title,
        endedAt,
        workedMs: Math.max(0, endedAt - task.createdAt),
        ...(doneBody ? { body: doneBody } : {}),
        ...(project ? { project } : {}),
      })
      continue
    }

    // 2b. 以下均为 `task.status === 'running'`：先盘点各步骤状态（执行中 / 切换排队 / 待人工介入 / 错误）
    const limitedStepIds = new Set(
      task.needs
        .filter((need) => need.kind === 'blocked' && need.reason.kind === 'limit')
        .map((need) => need.stepId),
    )
    const circuitBreakerNeed = task.needs.find((need) => need.kind === 'circuit_breaker')
    const workingRounds = circuitBreakerNeed
      ? []
      : task.rounds.filter((r) => isRoundActivelyWorking(r, limitedStepIds))
    const queuedRounds = circuitBreakerNeed ? [] : task.rounds.filter((r) => r.state === 'queued')
    const transitionWaitings = circuitBreakerNeed
      ? []
      : task.waiting.filter((w) => w.blocked === null || w.blocked.kind === 'picking')
    const blockedWaitings = task.waiting.filter(
      (w) => w.blocked !== null && w.blocked.kind !== 'picking',
    )
    const askingRounds = task.rounds.filter((r) => {
      if (!WORKING.has(r.state) || r.heldByUser) return false
      if (r.asking) return true
      const localSid = usableLocalSessionId(r)
      if (!localSid || !stepSessionSummary) return false
      return (stepSessionSummary(localSid)?.permissionCount ?? 0) > 0
    })
    const reviewingRounds = task.rounds.filter((r) => r.state === 'reviewing')
    const personRounds = task.rounds.filter((r) => r.state === 'person')
    const awaitingUserRounds = task.rounds.filter(
      (r) => WORKING.has(r.state) && r.awaitingUser === true,
    )
    const limitedWorkingRounds = task.rounds.filter(
      (r) => WORKING.has(r.state) && limitedStepIds.has(r.stepId),
    )

    const hasActiveWork =
      workingRounds.length > 0 || queuedRounds.length > 0 || transitionWaitings.length > 0
    const hasHumanOrBlockedWait =
      Boolean(circuitBreakerNeed) ||
      askingRounds.length > 0 ||
      reviewingRounds.length > 0 ||
      personRounds.length > 0 ||
      awaitingUserRounds.length > 0 ||
      limitedWorkingRounds.length > 0 ||
      blockedWaitings.length > 0
    const errNeed = taskErrorNeed(task)

    // A task held by the user with no active work, pending wait, or error stays out of live activity.
    if (!hasActiveWork && !hasHumanOrBlockedWait && !errNeed) continue

    // 2c. 纯失败卡死态（无任何活跃运行或人工审核/交互步骤，仅有 stuck / end_merge 错误）：
    // 按与普通会话一致的 15 分钟窗口纳入 `error`，避免卡死任务永久伪装为运行中。
    if (errNeed && !hasActiveWork && !hasHumanOrBlockedWait) {
      const stuckRound =
        errNeed.kind === 'stuck'
          ? task.rounds.find((r) => r.id === errNeed.roundId)
          : pickLatestRound(task.rounds.filter((r) => r.stepId === errNeed.stepId))
      const errorAt = stuckRound?.endedAt ?? task.updatedAt
      const errBody = taskErrorBody(task, errNeed, names)
      const errPlan = buildTaskPlan(task, names, stuckRound?.stepId)
      followTasks[task.id] = {
        title,
        ...(taskProjectPath ? { projectPath: taskProjectPath } : {}),
        status: 'running',
        error: true,
        ...(steps ? { steps } : {}),
        ...(errPlan ? { done: errPlan.done, total: errPlan.total } : {}),
        line: cutText(errBody, MAX_FOLLOW_LINE_CHARS),
        since: task.createdAt,
        endedAt: errorAt,
        sessionIds: [...new Set([...stepSessionIds, task.id])],
      }
      if (!task.unread || now - errorAt > HOST_ACTIVITY_ERROR_WINDOW_MS) continue
      const sessionId = pickTaskSessionId(task, stuckRound, errorIds)
      if (errorIds.has(sessionId)) continue
      errorIds.add(sessionId)
      const localStepSummary =
        usableLocalSessionId(stuckRound) && stepSessionSummary
          ? stepSessionSummary(stuckRound!.sessionId!)
          : null
      const agentId = resolveTaskAgentId(
        task,
        stuckRound,
        localStepSummary,
        sessionById,
        stepSessionSummary,
      )
      attachTaskMeta(sessionId, sessionId === task.id || stepSessionIds.includes(sessionId))
      error.push({
        sessionId,
        agentId,
        title,
        endedAt: errorAt,
        body: errBody,
        ...(project ? { project } : {}),
      })
      continue
    }

    // 2d. 活跃运行 / 跨步骤切换间隙 / 等待人工审核或输入：以稳定任务级条目写入 `running` 保活
    const focusRound =
      pickLatestRound(workingRounds) ??
      pickLatestRound(queuedRounds) ??
      pickLatestRound(askingRounds) ??
      pickLatestRound(reviewingRounds) ??
      pickLatestRound(awaitingUserRounds) ??
      pickLatestRound(personRounds) ??
      pickLatestRound(limitedWorkingRounds)
    const focusWaiting =
      focusRound === undefined ? (transitionWaitings.at(-1) ?? blockedWaitings.at(-1)) : undefined
    const currentStepId = focusRound?.stepId ?? focusWaiting?.stepId
    const focusLocalSid = usableLocalSessionId(focusRound)
    const focusStepSummary =
      focusLocalSid && stepSessionSummary ? stepSessionSummary(focusLocalSid) : null

    const taskSessionId = pickTaskSessionId(task, focusRound, runningIds)
    const taskAgentId = resolveTaskAgentId(
      task,
      focusRound,
      focusStepSummary,
      sessionById,
      stepSessionSummary,
    )
    const plan = buildTaskPlan(task, names, currentStepId)

    let phase: string | undefined = 'working'
    let activityKind: string | undefined
    let body: string | undefined

    if (circuitBreakerNeed) {
      body = t('tasks.liveCircuitBreaker')
    } else if (focusRound && workingRounds.includes(focusRound)) {
      if (focusRound.hostId) {
        phase = 'working'
        if (focusRound.hostName?.trim()) {
          body = t('tasks.liveRemote', { host: focusRound.hostName.trim() })
        }
      } else if (focusStepSummary) {
        phase = focusStepSummary.phase || 'working'
        activityKind = focusStepSummary.activity?.toolKind || undefined
        body = focusStepSummary.activity?.detail
          ? focusStepSummary.activity.detail
          : focusStepSummary.activity?.title || undefined
        if (!body && (focusRound.asking || focusStepSummary.permissionCount > 0)) {
          body = t('tasks.liveAsking')
        }
      } else if (focusRound.asking) {
        body = t('tasks.liveAsking')
      }
    } else if (focusRound && askingRounds.includes(focusRound)) {
      body = t(focusRound.question ? 'tasks.liveAwaitingUser' : 'tasks.liveAsking')
    } else if (focusRound?.state === 'reviewing') {
      body = t('tasks.liveReviewing')
    } else if (focusRound?.state === 'person') {
      body = t('tasks.livePerson')
    } else if (focusRound?.awaitingUser) {
      body = t('tasks.liveAwaitingUser')
    } else if (focusRound && limitedWorkingRounds.includes(focusRound)) {
      body = t('tasks.liveLimit')
    } else if (focusWaiting?.blocked) {
      body = focusWaiting.blocked.kind === 'limit' ? t('tasks.liveLimit') : t('tasks.liveBlocked')
    }

    const taskLine = body || plan?.current || undefined
    followTasks[task.id] = {
      title,
      ...(taskProjectPath ? { projectPath: taskProjectPath } : {}),
      status: 'running',
      ...(hasHumanOrBlockedWait ? { needsYou: true as const } : {}),
      ...(steps ? { steps } : {}),
      ...(plan ? { done: plan.done, total: plan.total } : {}),
      ...(taskLine ? { line: cutText(taskLine, MAX_FOLLOW_LINE_CHARS) } : {}),
      since: task.createdAt,
      sessionIds: [...new Set([...stepSessionIds, task.id])],
    }

    if (!runningIds.has(taskSessionId)) {
      runningIds.add(taskSessionId)
      attachTaskMeta(
        taskSessionId,
        taskSessionId === task.id || stepSessionIds.includes(taskSessionId),
      )
      running.push({
        sessionId: taskSessionId,
        agentId: taskAgentId,
        title,
        turnStartedAt: task.createdAt,
        ...(project ? { project } : {}),
        ...(body ? { body } : {}),
        ...(phase ? { phase } : {}),
        ...(activityKind ? { activityKind } : {}),
        ...(plan ? { plan } : {}),
        parentId: null,
      })
    }

    // 2e. 为所有待权限审批、提问、人工审核、交互回复或受阻等待的步骤同步补齐 `waitingMeta`，
    // 使 `host:waiting` 命中步骤会话时灵动岛能展示完整的任务标题、智能体、项目与等待时长。
    const waitingRounds = [
      ...askingRounds,
      ...reviewingRounds,
      ...awaitingUserRounds,
      ...limitedWorkingRounds,
    ]
    let hasSessionlessWait =
      Boolean(circuitBreakerNeed) || personRounds.length > 0 || blockedWaitings.length > 0
    for (const round of waitingRounds) {
      const localSid = usableLocalSessionId(round)
      if (!localSid) {
        hasSessionlessWait = true
        continue
      }
      const roundSummary = stepSessionSummary?.(localSid) ?? null
      const roundAgentId = roundSummary?.agentId ?? round.by?.agentId ?? taskAgentId
      const since =
        roundSummary?.updatedAt ??
        round.endedAt ??
        round.startedAt ??
        round.queuedAt ??
        task.updatedAt
      // 步骤会话不在普通 `sessions` 中；若已有同 ID 键（例如多次遍历同一轮次），避免重复覆盖。
      if (!waitingMeta[localSid]) {
        waitingMeta[localSid] = {
          agentId: roundAgentId,
          title: liveStepTitle(task, round, title),
          since,
          ...(project ? { project } : {}),
        }
      }
    }
    if (hasSessionlessWait && !waitingMeta[taskSessionId]) {
      const waitingSince =
        focusStepSummary?.updatedAt ??
        focusRound?.endedAt ??
        focusRound?.startedAt ??
        focusWaiting?.since ??
        task.updatedAt
      waitingMeta[taskSessionId] = {
        agentId: taskAgentId,
        title: liveStepTitle(task, focusRound, title),
        since: waitingSince,
        ...(project ? { project } : {}),
      }
    }
  }

  // 3. 与既有规则一致的稳定排序与条数上限裁剪
  running.sort((a, b) => {
    const aTop = a.parentId ? 1 : 0
    const bTop = b.parentId ? 1 : 0
    if (aTop !== bTop) return aTop - bTop
    return b.turnStartedAt - a.turnStartedAt
  })
  error.sort((a, b) => b.endedAt - a.endedAt)
  ended.sort((a, b) => b.endedAt - a.endedAt)
  background.sort((a, b) => b.endedAt - a.endedAt)

  // 仅当存在近期因套餐限额暂停的会话时才在实时活动展示限额卡片。
  let limit: HostActivityLimit | null = null
  if (latestLimitSession?.lastTurn?.limit && limitPausedCount > 0) {
    const lim = latestLimitSession.lastTurn.limit
    limit = {
      agentId: latestLimitSession.agentId,
      label: lim.label,
      ...(lim.account ? { planLabel: lim.account } : {}),
      ...(lim.resetsAt !== null ? { resetsAt: lim.resetsAt } : {}),
      pausedSessions: limitPausedCount,
      pausedAt: latestLimitSession.lastTurn.endedAt,
    }
  }

  if (input.activeTaskIds) {
    for (const taskId of input.activeTaskIds) {
      if (!Object.hasOwn(followTasks, taskId)) {
        followTasks[taskId] = { title: '', status: 'done' }
      }
    }
  }

  const visibleRunning = running.slice(0, MAX_RUNNING_ITEMS)
  const followRunning = running.slice(MAX_RUNNING_ITEMS, MAX_RUNNING_ITEMS + MAX_FOLLOW_ITEMS)
  const visibleBackground = background.slice(0, MAX_RECENT_ITEMS)
  const followBackground = [...background.slice(MAX_RECENT_ITEMS), ...followOnlyBackground]
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, MAX_FOLLOW_ITEMS)

  let follow: HostActivityFollowData | undefined
  const hasFollowMeta =
    Object.keys(bySession).length > 0 ||
    Object.keys(followTasks).length > 0 ||
    followRunning.length > 0 ||
    followBackground.length > 0 ||
    input.activeSessionIds !== undefined ||
    input.bots !== undefined ||
    input.projects !== undefined ||
    input.activeTaskIds !== undefined
  if (hasFollowMeta) {
    const botsRecord: NonNullable<HostActivityFollowData['bots']> = {}
    if (input.bots !== undefined) {
      for (const bot of input.bots) {
        botsRecord[bot.id] = {
          name: bot.name,
          ...(bot.mainSessionId !== null ? { mainSessionId: bot.mainSessionId } : {}),
          ...(bot.paused ? { paused: true as const } : {}),
        }
      }
    }
    const projectsRecord: NonNullable<HostActivityFollowData['projects']> = {}
    if (input.projects !== undefined) {
      for (const proj of input.projects) {
        if (proj.path) projectsRecord[proj.path] = { name: proj.name }
      }
    }
    follow = {
      bySession,
      ...(followRunning.length > 0 ? { running: followRunning } : {}),
      ...(followBackground.length > 0 ? { background: followBackground } : {}),
      ...(input.activeSessionIds !== undefined
        ? { sessions: inOrder(input.activeSessionIds) }
        : {}),
      ...(input.bots !== undefined ? { bots: botsRecord } : {}),
      ...(input.projects !== undefined ? { projects: projectsRecord } : {}),
      ...(Object.keys(followTasks).length > 0 || input.activeTaskIds !== undefined
        ? { tasks: followTasks }
        : {}),
    }
  }

  return {
    running: visibleRunning,
    error: error.slice(0, MAX_RECENT_ITEMS),
    ended: ended.slice(0, MAX_RECENT_ITEMS),
    background: visibleBackground,
    limit,
    waitingMeta,
    ...(follow ? { follow } : {}),
  }
}

/** The snapshots one after another, which tell when background tasks ended and what is no news. */
export class LiveActivityReport {
  /** The last snapshot without the ids of all sessions, and those ids. */
  private lastJson = ''
  private lastIds: string[] | undefined
  /** By session that waits on background tasks, when the turn that left them ended. */
  private waiting = new Map<string, number>()
  /** By session whose tasks are over, that turn's end and when they ended. */
  private over = new Map<string, { turnEndedAt: number; at: number }>()

  /** The snapshot now, or null when it says what the last one did. */
  next(input: Omit<HostActivitySnapshotInput, 'backgroundEndedAt'>): HostActivitySnapshot | null {
    this.note(input.sessions, input.now)
    const activity = buildHostActivitySnapshot({
      ...input,
      backgroundEndedAt: (s) => this.over.get(s.id)?.at,
    })
    // The ids seldom change and are most of the text, so they are compared on their own.
    const { sessions: ids, ...follow } = activity.follow ?? {}
    const json = JSON.stringify({ ...activity, follow })
    if (json === this.lastJson && sameIds(ids, this.lastIds)) return null
    this.lastJson = json
    this.lastIds = ids
    return activity
  }

  /** The next snapshot is news again, and nothing is known of the time until then. */
  reset(): void {
    this.lastJson = ''
    this.waiting.clear()
    this.over.clear()
  }

  private note(sessions: readonly SessionSummary[], now: number): void {
    const waiting = new Map<string, number>()
    const over = new Map<string, { turnEndedAt: number; at: number }>()
    for (const s of sessions) {
      const turnEndedAt = s.lastTurn?.endedAt
      if (turnEndedAt === undefined || isActivelyRunning(s)) continue
      if (backgroundWait(s) !== null) {
        waiting.set(s.id, turnEndedAt)
        continue
      }
      const known = this.over.get(s.id)
      if (known?.turnEndedAt === turnEndedAt) over.set(s.id, known)
      else if (this.waiting.get(s.id) === turnEndedAt) over.set(s.id, { turnEndedAt, at: now })
    }
    this.waiting = waiting
    this.over = over
  }
}
