// What needs the user across sessions, as the menu bar panel and the notch island list it: the
// groups of sessions, the plan limits worth a line, and the window that holds a session back.

import {
  isActivelyRunning,
  isWaitingBackground,
  repliedWithBackgroundWork,
  type AgentOptions,
  type AgentStatus,
  type PlanLimit,
  type SessionSummary,
} from './agent-host'
import { limitsHoldingModel, modelOptionForValue, selectActiveModelLimit } from './plan-limits'
import type { AgentId, ConfigOption } from './thread'

/** Finished sessions the menu bar panel lists, the latest first. */
const FINISHED_ROWS = 3
/** Sessions the menu bar panel's Recent lists while nothing goes on. */
const RECENT_ROWS = 2

export interface SessionGroups {
  needsYou: SessionSummary[]
  running: SessionSummary[]
  finished: SessionSummary[]
  /** Replied, with background work still going on: neither running nor finished. */
  background: SessionSummary[]
  /** The latest sessions, while none of the other groups has one. */
  recent: SessionSummary[]
}

const newestFirst = (a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt

/** Whether a session is listed at all: the user's own and routines' runs, not sub-agents. */
export function listed(summary: SessionSummary): boolean {
  return summary.archivedAt === null && summary.origin !== 'subagent' && !summary.prepared
}

/** A Bot reports its work in its own chat, so the work session needs no separate unread signal. */
export function hasUnreadReply(summary: Pick<SessionSummary, 'origin' | 'attention'>): boolean {
  return (
    summary.attention === 'unread' && summary.origin !== 'bot_work' && summary.origin !== 'subagent'
  )
}

/**
 * 返回某会话需要直接呈现给用户的待处理请求数：
 * - 普通会话与 `bot_main` 直接使用 `permissionCount`；
 * - `bot_work` 的工具权限由所属 Bot 接管或上报到 `bot_main` 展示，此处仅计入无法上报的直审等待项
 *   （`directPermissionCount`，如站点/应用/设备授权与控制交接），避免重复计数并防止非工具请求漏审。
 */
export function userWaitingCount(
  summary: Pick<SessionSummary, 'origin' | 'permissionCount' | 'directPermissionCount'>,
): number {
  return summary.origin === 'bot_work'
    ? (summary.directPermissionCount ?? 0)
    : summary.permissionCount
}

export function needsYou(summary: SessionSummary): boolean {
  // Bot 工作会话的工具权限由所属 Bot 接管或上报到 bot_main 审批；仅直审非工具等待项直接提示用户。
  if (summary.origin === 'bot_work') return (summary.directPermissionCount ?? 0) > 0
  return summary.attention === 'permission' || summary.status === 'awaiting_permission'
}

/** Whether a sub-agent is at work: starting, running or waiting for an answer. */
export function subagentRunning(child: Pick<SessionSummary, 'status'>): boolean {
  return (
    child.status === 'running' ||
    child.status === 'awaiting_permission' ||
    child.status === 'starting'
  )
}

/** How many of a session's own sub-agents are at work; archived ones are not counted. */
export function runningSubagents(summaries: Iterable<SessionSummary>, parentId: string): number {
  let running = 0
  for (const s of summaries) {
    if (s.origin === 'subagent' && s.parentId === parentId && !s.archivedAt && subagentRunning(s)) {
      running++
    }
  }
  return running
}

/** Counts running non-archived sub-agents per `parentId` in a single pass. */
export function runningSubagentCounts(summaries: Iterable<SessionSummary>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const s of summaries) {
    if (s.origin === 'subagent' && s.parentId && !s.archivedAt && subagentRunning(s)) {
      counts.set(s.parentId, (counts.get(s.parentId) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Active sub-agent count for a parent session, combining live child sub-agent summaries and
 * `stillRunning.subagents` so older hosts (without `stillRunning`) and Swarm/nested delegation
 * stay consistent while pure background commands, monitors, and timers remain at 0.
 */
export function activeSubagentCount(
  summary: Pick<SessionSummary, 'stillRunning'>,
  listedSubagents: number,
): number {
  const listedCount =
    Number.isFinite(listedSubagents) && listedSubagents > 0 ? Math.floor(listedSubagents) : 0
  const reportedRaw = summary.stillRunning?.subagents
  const reportedCount =
    typeof reportedRaw === 'number' && Number.isFinite(reportedRaw) && reportedRaw > 0
      ? Math.floor(reportedRaw)
      : 0
  return Math.max(listedCount, reportedCount)
}

/**
 * Whether a session counts as running in session groups, Dynamic Island, and island snapshots:
 * either its own turn is actively running, or it is in `waiting_background` while explicitly
 * waiting on active sub-agents (keeping pure background daemon commands, monitors, and timers
 * idle).
 */
export function isGroupRunning(
  summary: Pick<SessionSummary, 'status' | 'phase'>,
  subagentCount = 0,
): boolean {
  if (isActivelyRunning(summary)) return true
  return isWaitingBackground(summary) && subagentCount > 0
}

/**
 * Whether a session has replied and only waits for its background work. A failed turn stays a
 * failure, whatever it left running.
 */
export function waitsForBackground(summary: SessionSummary, subagentCount = 0): boolean {
  if (summary.status !== 'ready' && !isWaitingBackground(summary)) return false
  if (summary.attention === 'error' || needsYou(summary)) return false
  return !isGroupRunning(summary, subagentCount) && repliedWithBackgroundWork(summary)
}

/**
 * The groups: what waits for the user, what runs, what only waits for its background work, what
 * finished out of view, and while none of these has a session, the latest sessions. `finished` and
 * `recent` cap their groups.
 */
export function groupSessions(
  summaries: readonly SessionSummary[],
  rows: {
    finished?: number
    recent?: number
    /** Optional host-scoped / offline-aware active sub-agent count override. */
    subagentCount?: (summary: SessionSummary) => number
    /** Whether what a session last said still holds, as an offline host's does not. */
    current?: (summary: SessionSummary) => boolean
  } = {},
): SessionGroups {
  const subagentCounts = rows.subagentCount ? null : runningSubagentCounts(summaries)
  const countOf = (summary: SessionSummary): number =>
    rows.subagentCount
      ? rows.subagentCount(summary)
      : activeSubagentCount(summary, subagentCounts!.get(summary.id) ?? 0)
  const isRunning = (summary: SessionSummary): boolean => isGroupRunning(summary, countOf(summary))
  const shown = summaries.filter(listed).sort(newestFirst)
  const waiting = shown.filter(needsYou)
  const running = shown.filter((s) => !needsYou(s) && isRunning(s))
  const background = shown.filter(
    (s) => (rows.current?.(s) ?? true) && waitsForBackground(s, countOf(s)),
  )
  const inBackground = new Set(background)
  const finished = shown
    .filter((s) => !needsYou(s) && !isRunning(s) && !inBackground.has(s))
    .filter((s) => hasUnreadReply(s) || s.attention === 'error')
    .slice(0, rows.finished ?? FINISHED_ROWS)
  const busy = waiting.length + running.length + finished.length + background.length > 0
  return {
    needsYou: waiting,
    running,
    finished,
    background,
    recent: busy
      ? []
      : shown.filter((s) => s.parentId === null).slice(0, rows.recent ?? RECENT_ROWS),
  }
}

/**
 * The window to show for an agent: a reached one first, then the fullest. A window whose reset
 * time has passed is skipped, because its percentage is from before the reset.
 */
export function tightestLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  return selectActiveModelLimit(limits, now)
}

/**
 * The agents whose plan limits are worth reading when a surface that lists them opens: added,
 * already running and able to report them, so that no agent starts just for the read.
 */
export function limitReaders(agents: readonly AgentStatus[]): AgentId[] {
  return agents
    .filter(
      (a) =>
        a.registered !== false &&
        !a.disabled &&
        a.officialDisabled !== true &&
        a.state === 'ready' &&
        a.capabilities.reports,
    )
    .map((a) => a.id)
}

/** The plan beside the agent, without the word they share: "Claude Max" for Claude Code is "Max". */
export function planName(agentName: string, label: string): string {
  const [first] = agentName.split(/\s+/)
  const words = label.split(/\s+/)
  if (words.length > 1 && first && words[0]!.toLowerCase() === first.toLowerCase()) {
    return words.slice(1).join(' ')
  }
  return label
}

export interface LimitRow {
  agent: AgentStatus
  /** The plan's name, null while the agent names no account. */
  plan: string | null
  limit: PlanLimit
}

/** One row per added agent on a plan: its tightest window that reports how full it is. */
export function limitRows(agents: readonly AgentStatus[], now: number): LimitRow[] {
  const rows: LimitRow[] = []
  for (const agent of agents) {
    // A removed, turned-off, or official-disabled agent keeps no active official limits to show.
    if (
      agent.hidden ||
      agent.disabled ||
      agent.registered === false ||
      agent.officialDisabled === true ||
      agent.limits.length === 0
    ) {
      continue
    }
    const limit = tightestLimit(agent.limits, now)
    if (!limit || limit.usedPercent === null) continue
    const plan = agent.account ? planName(agent.name, agent.account.label) : null
    rows.push({ agent, plan, limit })
  }
  return rows
}

/** The agent's model option at the model a session chose, for its name and its own limits. */
export function sessionModel(
  options: AgentOptions | undefined,
  model: string | null,
): ConfigOption | undefined {
  const option = options?.config.find((o) => o.category === 'model')
  return modelOptionForValue(option, model)
}

/**
 * The used-up window that holds a session back: one of its agent's that counts on the session's
 * model and has not reset yet, unless extra usage covers it; null when none does.
 */
export function reachedLimit(
  agent: AgentStatus | undefined,
  model: ConfigOption | undefined,
  now: number,
): PlanLimit | null {
  if (!agent || agent.officialDisabled === true) return null
  return (
    limitsHoldingModel(agent.limits, model).find(
      (l) => l.state === 'reached' && !l.extraUsage && (l.resetsAt === null || l.resetsAt > now),
    ) ?? null
  )
}

/** A turn's time so far in whole minutes, at least one: "4", or hours and minutes past an hour. */
export function elapsed(ms: number): { h: number; m: number } {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  return { h: Math.floor(minutes / 60), m: minutes % 60 }
}
