// The tools' answers as text and as data.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { RunningWork, TurnWaitState } from '@shared/agent-host'
import type { SessionGoal } from '@shared/session-goal'
import type {
  AgentLimitWindow,
  HostBridgeTarget,
  HostTargetProject,
  RemoteSessionSummary,
} from '@shared/host-dispatch'
import { effectiveContextWindow } from '@shared/context'
import { WORKTREE_DEFAULT_REPO_LIMIT } from '@shared/git'
import { hostStateText } from '@shared/host-reach'
import { isReadOnlyModeValue } from '@shared/permission-modes'
import type { SessionUsage } from '@shared/thread'
import type { OfferedModel, OfferedServiceTier } from '../started-options'
import type {
  SessionContextUsage,
  IdleChildSummary,
  ToolSession,
  ToolMode,
  ToolSessionPermission,
  ResolvedToolMode,
  ToolChoices,
  SessionActiveWork,
} from './types'
import { type SessionToolError, listed } from './errors'
import { WORKING, toolStatus } from './status'

export function contextUsageOf(usage: SessionUsage | null | undefined): SessionContextUsage | null {
  if (!usage || usage.pending || !Number.isFinite(usage.used)) return null
  const used = Math.max(0, Math.round(usage.used))
  const size = Math.round(effectiveContextWindow(usage))
  if (size > 0) return { used, size, percent: Math.min(100, Math.round((used / size) * 100)) }
  if (used > 0) return { used, size: null, percent: null }
  return null
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return `${tokens}`
}

export function formatContextUsage(usage: SessionContextUsage | null): string {
  if (!usage) return 'unknown'
  if (usage.size !== null && usage.percent !== null) {
    return `${usage.percent}% (${formatTokenCount(usage.used)}/${formatTokenCount(usage.size)} tokens)`
  }
  return `${formatTokenCount(usage.used)} tokens`
}

export function idleChildLine(child: IdleChildSummary): string {
  return (
    `- ${child.id} "${child.title}" ` +
    `(agent: ${child.agent}, status: ${child.status}, context: ${formatContextUsage(child.context_usage)})`
  )
}

export function titleOf(session: Pick<ToolSession, 'title'>): string {
  return session.title ?? 'Untitled session'
}

interface LimitOutput {
  window: string
  remaining_percent: number | null
  resets_at: string | null
  read_at: string | null
}

export function limitOutput(limit: AgentLimitWindow): LimitOutput {
  return {
    window: limit.window,
    remaining_percent: limit.remainingPercent,
    resets_at: limit.resetsAt === null ? null : iso(limit.resetsAt),
    read_at: limit.readAt === null ? null : iso(limit.readAt),
  }
}

export function limitText(limit: LimitOutput): string {
  const left = limit.remaining_percent === null ? 'unknown' : `${limit.remaining_percent}% left`
  const times = [
    limit.resets_at ? `resets ${limit.resets_at}` : null,
    limit.read_at ? `read ${limit.read_at}` : null,
  ].filter((part) => part !== null)
  return `${limit.window} ${left}${times.length > 0 ? ` (${times.join(', ')})` : ''}`
}

export function iso(ms: number): string {
  return new Date(ms).toISOString()
}

export function range(from: number, to: number): string {
  return from === to ? `Turn ${from}` : `Turns ${from} to ${to}`
}

export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

// Results.

export function result(text: string, value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: value }
}

export function failure(error: SessionToolError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message, ...(error.details ?? {}) },
    isError: true,
  }
}

export function modeText(mode: ToolMode | null): string {
  return mode ? ` in ${mode.name} (${mode.id})` : ''
}

/**
 * Reconciles a session's raw native harness mode with any Kettu-enforced Bot work permission
 * ceiling so `get_session` and `read_bot_work` report a consistent effective mode and precedence.
 */
export function resolveToolSessionPermission(
  nativeMode: ToolMode | null,
  permission: ToolSessionPermission | null | undefined,
): ResolvedToolMode {
  if (!permission) {
    return {
      mode: nativeMode,
      nativeMode: null,
      permission: null,
      text: modeText(nativeMode),
    }
  }
  const isReadOnlyCapped =
    permission.level === 'read' && !isReadOnlyModeValue(nativeMode?.id) && nativeMode?.id !== 'plan'
  const effectiveMode: ToolMode | null = isReadOnlyCapped
    ? { id: 'read-only', name: 'Read-only' }
    : nativeMode
  const nativeModeOut = isReadOnlyCapped && nativeMode ? nativeMode : null
  const requestedMode =
    typeof permission.requestedMode === 'string' && permission.requestedMode.trim() !== ''
      ? permission.requestedMode.trim()
      : undefined
  const enforcedBy: 'kettu_ceiling' | 'harness_native' =
    permission.level === 'read' ||
    isReadOnlyCapped ||
    (permission.level !== 'full' && nativeMode?.id === 'default')
      ? 'kettu_ceiling'
      : 'harness_native'
  const effectiveModeId =
    effectiveMode?.id ?? (permission.level === 'read' ? 'read-only' : permission.level)
  const ceilingParts = [
    `level=${permission.level}`,
    `scope=${permission.scopeLevel}`,
    ...(requestedMode ? [`requested=${requestedMode}`] : []),
  ]
  const text = effectiveMode
    ? nativeModeOut
      ? ` in ${effectiveMode.name} (${effectiveMode.id}; Kettu Bot ceiling: ${ceilingParts.join(', ')}; native agent mode: ${nativeModeOut.name} / ${nativeModeOut.id})`
      : ` in ${effectiveMode.name} (${effectiveMode.id}; Kettu Bot ceiling: ${ceilingParts.join(', ')})`
    : ` (Kettu Bot ceiling: ${ceilingParts.join(', ')})`
  return {
    mode: effectiveMode,
    nativeMode: nativeModeOut,
    permission: {
      level: permission.level,
      scope_level: permission.scopeLevel,
      effective_mode: effectiveModeId,
      ...(requestedMode ? { requested_mode: requestedMode } : {}),
      enforced_by: enforcedBy,
    },
    text,
  }
}

export function choicesText(choices: ToolChoices | undefined): string {
  if (!choices) return ''
  const { model, effort } = choices
  return (
    (model ? ` on ${model.name} (${model.id})` : '') +
    (effort ? ` at ${effort.name} (${effort.id}) effort` : '')
  )
}

export function worktreeText(
  session: Pick<ToolSession, 'worktreePath' | 'worktreeBranch'>,
): string {
  if (!session.worktreePath) return ''
  return session.worktreeBranch
    ? ` in worktree ${session.worktreePath} (branch: ${session.worktreeBranch})`
    : ` in worktree ${session.worktreePath}`
}

const MAX_LIST_TARGETS_REPOS_SHOWN = 64

export function formatStructuredTargetProject(project: HostTargetProject): Record<string, unknown> {
  return {
    path: project.path,
    name: project.name,
    ...(project.multiRepo ? { multi_repo: true } : {}),
    ...(project.repositories && project.repositories.length > 0
      ? { repositories: project.repositories }
      : {}),
    ...(project.defaultWorktreeRepositories !== undefined
      ? { default_worktree_repositories: project.defaultWorktreeRepositories }
      : {}),
    ...(project.botsOnCurrentBranch ? { bots_on_current_branch: true } : {}),
  }
}

export function formatTargetProjectText(project: HostTargetProject): string {
  const branchHint = project.botsOnCurrentBranch ? ', Bots may pass worktree: false' : ''
  if (!project.multiRepo) return `${project.name} (${project.path}${branchHint})`
  const repos = project.repositories ?? []
  const count = repos.length
  const shown = repos.slice(0, MAX_LIST_TARGETS_REPOS_SHOWN)
  const remaining = count - shown.length
  const repoList =
    remaining > 0 ? `${shown.join(', ')}, ... (+${remaining} more)` : shown.join(', ')
  const defaultHint =
    project.defaultWorktreeRepositories === 'all'
      ? 'all'
      : project.defaultWorktreeRepositories === 'explicit_required'
        ? count > WORKTREE_DEFAULT_REPO_LIMIT
          ? `explicit repositories required (>${WORKTREE_DEFAULT_REPO_LIMIT} limit)`
          : 'explicit repositories required'
        : Array.isArray(project.defaultWorktreeRepositories) &&
            project.defaultWorktreeRepositories.length > 0
          ? project.defaultWorktreeRepositories.join(', ')
          : count > WORKTREE_DEFAULT_REPO_LIMIT
            ? `explicit repositories required (>${WORKTREE_DEFAULT_REPO_LIMIT} limit)`
            : 'all'
  const reposPart = repoList ? `; repos: ${repoList}` : ''
  return `${project.name} (${project.path}, multi-repo: ${count} repos, default worktree: ${defaultHint}${branchHint}${reposPart})`
}

export interface ListAgentModel {
  id: string
  name: string
  efforts: string[] | null
  service_tiers?: OfferedServiceTier[]
}

export function mapListAgentModels(
  models: readonly OfferedModel[] | null,
): ListAgentModel[] | null {
  if (!models) return null
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    efforts: model.efforts,
    ...(model.serviceTiers && model.serviceTiers.length > 0
      ? { service_tiers: model.serviceTiers }
      : {}),
  }))
}

export function modelsText(models: readonly ListAgentModel[]): string {
  const firstKey = models[0]?.service_tiers?.map((tier) => tier.id).join(',') ?? ''
  const hasVaryingTiers =
    models.some((model) => (model.service_tiers?.length ?? 0) > 0) &&
    models.some(
      (model) => (model.service_tiers?.map((tier) => tier.id).join(',') ?? '') !== firstKey,
    )
  return models
    .map((model) => {
      const name = model.name.replace(/\s+/g, ' ').trim()
      const label =
        name && name.toLowerCase() !== model.id.toLowerCase() ? `${model.id} (${name})` : model.id
      const details: string[] = []
      if (model.efforts) details.push(model.efforts.join(', '))
      if (hasVaryingTiers && model.service_tiers && model.service_tiers.length > 0) {
        details.push(`tiers: ${model.service_tiers.map((tier) => tier.id).join(', ')}`)
      }
      return details.length > 0 ? `${label} [${details.join('; ')}]` : label
    })
    .join(', ')
}

/**
 * Summarizes pending user requests and active background/descendant work for `get_session` and
 * `list_sessions`, matching `archive_session`'s `workNames` contract while omitting redundant
 * `'its turn'` when `session.status` already reports a working status.
 */
export function sessionActiveWork(
  session: Pick<ToolSession, 'id' | 'status' | 'waitingRequests' | 'stillRunning' | 'goal'>,
  work?: readonly RunningWork[],
): SessionActiveWork {
  const skipOwnTurn = WORKING.has(session.status)
  if (work !== undefined) {
    let ownWaitingFromWork = 0
    let descendantWaiting = 0
    const runningWork: string[] = []
    for (const item of work) {
      const own = item.sessionId === session.id
      const where = own ? '' : ` in "${item.title ?? 'Untitled session'}"`
      if (item.turn && !(own && skipOwnTurn)) runningWork.push(own ? 'its turn' : `a turn${where}`)
      if (item.waiting > 0) {
        if (own) ownWaitingFromWork += item.waiting
        else descendantWaiting += item.waiting
        runningWork.push(
          `${count(item.waiting, 'request', 'requests')} waiting for the user${where}`,
        )
      }
      for (const name of item.commands) runningWork.push(`background command "${name}"${where}`)
      for (const name of item.tasks) runningWork.push(`background task "${name}"${where}`)
      for (const name of item.subagents) runningWork.push(`subagent "${name}"${where}`)
      if (item.scheduled > 0) {
        runningWork.push(`${count(item.scheduled, 'scheduled job', 'scheduled jobs')}${where}`)
      }
      if (item.unnamed) runningWork.push(`background work${where}`)
    }
    const extraOwnWaiting = Math.max(0, (session.waitingRequests ?? 0) - ownWaitingFromWork)
    if (extraOwnWaiting > 0) {
      if (ownWaitingFromWork === 0) {
        runningWork.unshift(`${count(extraOwnWaiting, 'request', 'requests')} waiting for the user`)
      } else {
        const totalOwn = ownWaitingFromWork + extraOwnWaiting
        const idx = runningWork.findIndex((entry) => entry.endsWith(' waiting for the user'))
        if (idx >= 0) {
          runningWork[idx] = `${count(totalOwn, 'request', 'requests')} waiting for the user`
        }
      }
    }
    const waitingRequests =
      Math.max(ownWaitingFromWork, session.waitingRequests ?? 0) + descendantWaiting
    if (session.goal?.status === 'active') runningWork.push('active goal')
    return { waitingRequests, runningWork }
  }
  const waitingRequests = Math.max(0, session.waitingRequests ?? 0)
  const runningWork: string[] = []
  if (waitingRequests > 0) {
    runningWork.push(`${count(waitingRequests, 'request', 'requests')} waiting for the user`)
  }
  const still = session.stillRunning
  if (still) {
    if (still.commands > 0) {
      runningWork.push(count(still.commands, 'background command', 'background commands'))
    }
    if ((still.monitors ?? 0) > 0) {
      runningWork.push(count(still.monitors!, 'background monitor', 'background monitors'))
    }
    if ((still.workflows ?? 0) > 0) {
      runningWork.push(count(still.workflows!, 'background workflow', 'background workflows'))
    }
    if (still.subagents > 0) {
      runningWork.push(count(still.subagents, 'running subagent', 'running subagents'))
    }
    if ((still.scheduled ?? 0) > 0) {
      runningWork.push(count(still.scheduled!, 'scheduled job', 'scheduled jobs'))
    }
    if (still.unnamed) {
      runningWork.push('background work')
    }
  }
  if (session.goal?.status === 'active') runningWork.push('active goal')
  return { waitingRequests, runningWork }
}

export function goalHeaderText(goal: SessionGoal | null | undefined): string {
  if (!goal) return ''
  const parts: string[] = [goal.status]
  if (goal.inherited) parts.push('inherited')
  if (goal.actor) parts.push(`by ${goal.actor}`)
  if (goal.terminalReason) parts.push(goal.terminalReason)
  return `, goal: ${parts.join(', ')}`
}

function goalInfoOf(goal: SessionGoal): Record<string, unknown> {
  return {
    ...(goal.goalId ? { goal_id: goal.goalId } : {}),
    objective: goal.objective,
    ...(goal.completionCriterion ? { completion_criterion: goal.completionCriterion } : {}),
    status: goal.status,
    turns_used: goal.turnsUsed,
    tokens_used: goal.tokensUsed,
    wall_clock_ms: goal.wallClockMs,
    budget: {
      token_budget: goal.budget.tokenBudget,
      turn_budget: goal.budget.turnBudget,
      wall_clock_budget_ms: goal.budget.wallClockBudgetMs,
      over_budget: goal.budget.overBudget,
    },
    ...(goal.terminalReason ? { terminal_reason: goal.terminalReason } : {}),
    ...(goal.actor ? { actor: goal.actor } : {}),
    ...(goal.inherited ? { inherited: true } : {}),
  }
}

export function sessionLine(
  session: ToolSession,
  callerId: string,
  extra?: { hostName?: string; showProject?: boolean; activeWork?: SessionActiveWork },
): string {
  const activeWork = extra?.activeWork
  const nonWaitingWork = activeWork
    ? activeWork.runningWork.filter((item) => !item.includes('waiting for the user'))
    : []
  const details = [
    `agent: ${session.agentId}`,
    `status: ${toolStatus(session.status)}`,
    ...(activeWork && activeWork.waitingRequests > 0
      ? [`waiting: ${count(activeWork.waitingRequests, 'request', 'requests')}`]
      : []),
    ...(nonWaitingWork.length > 0 ? [`running: ${listed(nonWaitingWork)}`] : []),
    ...(session.goal
      ? [`goal: ${session.goal.status}${session.goal.actor ? ` (${session.goal.actor})` : ''}`]
      : []),
    ...(extra?.hostName ? [`host: ${extra.hostName}`] : []),
    ...(extra?.showProject && session.projectPath
      ? [`project: ${basenameOf(session.projectPath)}`]
      : []),
    ...(session.id === callerId && !extra?.hostName ? ['you'] : []),
    ...(session.startedBy === callerId ? ['started by you'] : []),
    ...(session.parentId ? [`parent: ${session.parentId}`] : []),
    ...(session.pinned ? ['pinned'] : []),
    ...(session.archived ? ['archived'] : []),
    `updated: ${iso(session.updatedAt)}`,
  ]
  return `- ${session.id} "${titleOf(session)}" (${details.join(', ')})`
}

function formatModelWaitDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1_000))
  const hours = Math.floor(secs / 3_600)
  const mins = Math.floor((secs % 3_600) / 60)
  const rem = secs % 60
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  if (mins > 0) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
  return `${rem}s`
}

export function modelWaitHeaderText(wait: TurnWaitState, now: number): string {
  const parts: string[] = [`idle ${formatModelWaitDuration(now - wait.since)}`]
  if (wait.attempt !== undefined) {
    const label =
      wait.maxAttempts !== undefined
        ? `retry ${wait.attempt}/${wait.maxAttempts}`
        : `retry ${wait.attempt}`
    parts.push(wait.error ? `${label}: ${wait.error}` : label)
  } else if (wait.error) {
    parts.push(wait.error)
  }
  return `, waiting for model response (${parts.join(', ')})`
}

/** What list_sessions and get_session add of the pin: nothing when the host did not say. */
export function pinnedInfo(session: ToolSession): { pinned?: boolean } {
  return session.pinned === undefined ? {} : { pinned: session.pinned }
}

export function infoOf(
  session: ToolSession,
  callerId: string,
  lastReply?: string | null,
  mode?: ToolMode | null,
  choices?: ToolChoices,
  remote?: { hostId: string | null; hostName: string },
  now = Date.now(),
  resolvedPermission?: Pick<ResolvedToolMode, 'nativeMode' | 'permission'>,
  activeWork?: SessionActiveWork,
): Record<string, unknown> {
  const isRemote = remote !== undefined && remote.hostId !== null
  const wait = session.status === 'running' ? (session.modelWait ?? null) : null
  const effectiveWork = activeWork ?? sessionActiveWork(session)
  return {
    id: session.id,
    title: titleOf(session),
    agent: session.agentId,
    status: toolStatus(session.status),
    ...(effectiveWork.waitingRequests > 0
      ? { waiting_requests: effectiveWork.waitingRequests }
      : {}),
    ...(effectiveWork.runningWork.length > 0 ? { running_work: effectiveWork.runningWork } : {}),
    ...(wait
      ? {
          model_wait: {
            since: iso(wait.since),
            idle_ms: Math.max(0, Math.round(now - wait.since)),
            ...(wait.attempt !== undefined ? { attempt: wait.attempt } : {}),
            ...(wait.maxAttempts !== undefined ? { max_attempts: wait.maxAttempts } : {}),
            ...(wait.error ? { error: wait.error } : {}),
            ...(wait.nextRetryAt !== undefined ? { next_retry_at: iso(wait.nextRetryAt) } : {}),
          },
        }
      : {}),
    ...(session.error ? { error: session.error } : {}),
    ...(session.goal ? { goal: goalInfoOf(session.goal) } : {}),
    ...(session.worktreeGone ? { worktree_gone: true } : {}),
    ...(session.worktreePath ? { worktree_path: session.worktreePath } : {}),
    ...(session.worktreeBranch ? { branch: session.worktreeBranch } : {}),
    updated_at: iso(session.updatedAt),
    parent_id: session.parentId,
    started_by_you: session.startedBy === callerId,
    is_you: !isRemote && session.id === callerId,
    archived: session.archived,
    ...(remote ? { host_id: remote.hostId, host_name: remote.hostName } : {}),
    ...(session.projectPath ? { project: session.projectPath } : {}),
    ...(mode ? { mode } : {}),
    ...(resolvedPermission?.nativeMode ? { native_mode: resolvedPermission.nativeMode } : {}),
    ...(resolvedPermission?.permission ? { permission: resolvedPermission.permission } : {}),
    ...(choices?.model ? { model: choices.model } : {}),
    ...(choices?.effort ? { effort: choices.effort } : {}),
    ...(lastReply ? { last_reply: lastReply } : {}),
  }
}

export function summaryToToolSession(
  summary: RemoteSessionSummary,
  startedByCaller: boolean,
  callerId: string,
): ToolSession {
  const worktreeGone = summary.worktree?.state === 'gone'
  const activeWorktree =
    summary.worktree && summary.worktree.path !== '' && summary.worktree.state !== 'gone'
      ? summary.worktree
      : null
  const turnError =
    summary.lastTurn?.reason === 'failed' || summary.lastTurn?.reason === 'limit'
      ? (summary.lastTurn.error ?? null)
      : null
  const error =
    summary.error ??
    turnError ??
    (worktreeGone
      ? "This session's worktree and its branch were removed, so it can't continue."
      : null)
  return {
    id: summary.id,
    ...(summary.acpSessionId ? { acpSessionId: summary.acpSessionId } : {}),
    title: summary.title,
    agentId: summary.agentId,
    status: summary.status,
    ...(summary.status === 'running' && summary.modelWait ? { modelWait: summary.modelWait } : {}),
    ...(summary.permissionCount > 0 ? { waitingRequests: summary.permissionCount } : {}),
    ...(summary.stillRunning ? { stillRunning: summary.stillRunning } : {}),
    ...(summary.goal ? { goal: summary.goal } : {}),
    ...(error ? { error } : {}),
    ...(worktreeGone ? { worktreeGone: true } : {}),
    ...(activeWorktree ? { worktreePath: activeWorktree.cwd ?? activeWorktree.path } : {}),
    ...(activeWorktree?.branch ? { worktreeBranch: activeWorktree.branch } : {}),
    updatedAt: summary.updatedAt,
    createdAt: summary.createdAt,
    parentId: summary.parentId,
    startedBy: startedByCaller ? callerId : null,
    archived: summary.archivedAt !== null && summary.archivedAt !== undefined,
    ...(summary.pinnedAt !== undefined ? { pinned: summary.pinnedAt !== null } : {}),
    projectPath: summary.projectPath,
    ...(summary.projectOwner ? { projectOwner: summary.projectOwner } : {}),
    ...(summary.scratch ? { scratch: true } : {}),
    botId: summary.bot?.botId ?? null,
    ...(summary.bot?.visibility ? { botVisibility: summary.bot.visibility } : {}),
    origin: summary.origin,
  }
}

/** A computer as `list_targets` lists it, with its projects and agents. */
export function targetLine(target: HostBridgeTarget): string {
  const tag = target.self ? 'this computer' : 'paired remote'
  const load = target.load ? `, working: ${target.load.workingSessions}` : ''
  const projects = target.projects.map(formatTargetProjectText).join(', ') || '(none)'
  const agents =
    target.agents.map((a) => `${a.id}${a.status === 'ready' ? '' : ` [${a.status}]`}`).join(', ') ||
    '(none)'
  return (
    `- ${target.name} [host: ${target.hostId ?? 'local'}, ${tag}, ${target.platform}, ${hostStateText(target)}${load}]\n` +
    `  projects: ${projects}\n` +
    `  agents: ${agents}`
  )
}
