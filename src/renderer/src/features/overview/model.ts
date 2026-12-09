// What the Overview page lists: the tasks and top-level sessions that have something to say, each
// in one of five states, with its steps as every view draws them.

import { isActivelyRunning, isWaitingBackground, type SessionOutputs } from '@shared/agent-host'
import {
  botChatOfSession,
  botRequestChatSession,
  isBotRequestAwaitingApproval,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { AgentId } from '@shared/thread'
import type { StepState, TaskSummary } from '@shared/workflow'
import { joinBackground, type Background } from '@renderer/features/sidebar/row-status'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { SessionNode } from '@renderer/stores/sessions'

/** In the order the page lists them: what is done and waits to be taken comes first. */
export const STATES = ['ready', 'you', 'running', 'waiting', 'stopped'] as const
export type OverviewState = (typeof STATES)[number]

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
    if (
      isActivelyRunning(agent) ||
      agent.status === 'starting' ||
      isWaitingBackground(agent) ||
      Boolean(agent.stillRunning)
    ) {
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
  const scheduled = joined?.scheduled ?? 0
  if (commands + subagents + monitors + scheduled > 0) {
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(scheduled > 0 ? { scheduled } : {}),
    }
  }
  const waitingBg = joined?.unnamed === true || members.some((m) => isWaitingBackground(m.summary))
  return waitingBg ? { commands: 0, subagents: 0, unnamed: true } : null
}

/** State for an expanded sub-session row in Overview; null when idle. */
export function childSessionState(node: SessionNode): Exclude<OverviewState, 'ready'> | null {
  const { summary } = node
  if (node.permissionCount > 0) return 'you'
  if (summary.attention === 'error' || summary.status === 'failed') return 'stopped'
  if (node.running || summary.status === 'starting') return 'running'
  if (sessionBackground(node) !== null) return 'waiting'
  return null
}

/** 总览行计算的可选 Bot 上下文，用于过滤已归档对话及对已上报工作会话去重。 */
export interface OverviewRowsOptions {
  bots?: Record<string, BotView>
  requestsById?: Record<string, BotRequest>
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
    if (targetMain) map.set(req.sessionId, targetMain)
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
  return rows.sort(
    (a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || b.updatedAt - a.updatedAt,
  )
}

export function countByState(rows: readonly OverviewRow[]): Record<OverviewState, number> {
  const counts: Record<OverviewState, number> = {
    ready: 0,
    you: 0,
    running: 0,
    waiting: 0,
    stopped: 0,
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
  project: string | null
  by: string | null
  extra: string | null
  host: string | null
  fullText: string
}

/** Splits a row's subtitle into structured segments and builds its full tooltip text. */
export function rowSubParts(
  facts: { project: string; by: string; host: string | null },
  {
    project = true,
    extra = null,
    separator,
  }: { project?: boolean; extra?: string | null; separator: string },
): RowSubParts {
  const projectName = project && facts.project ? facts.project : null
  const by = facts.by || null
  const extraText = extra || null
  const host = facts.host || null
  const fullText = [projectName, by, extraText, host].filter(Boolean).join(separator)
  return { project: projectName, by, extra: extraText, host, fullText }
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
