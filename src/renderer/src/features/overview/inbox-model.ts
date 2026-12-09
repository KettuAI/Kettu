// Request-to-row model, batch eligibility, and badge counting for the Overview Inbox.

import type { SessionSummary } from '@shared/agent-host'
import { botChatOfSession } from '@shared/bots'
import { userWaitingCount } from '@shared/session-groups'
import type {
  AgentId,
  PendingPermission,
  ThreadEntry,
  ThreadState,
  ToolEntry,
  ToolKind,
} from '@shared/thread'
import type { TaskSummary, WorkflowSuggestion } from '@shared/workflow'
import { relativePath } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { SessionNode } from '@renderer/stores/sessions'
import {
  countByState,
  overviewRows,
  replyLine,
  type OverviewRow,
  type OverviewRowsOptions,
} from './model'

export type InboxRequestKind =
  'permission' | 'decision' | 'question' | 'plan' | 'form' | 'workflow' | 'access' | 'step' | 'task'

export type InboxFilterKind =
  'all' | 'permission' | 'decision' | 'question' | 'plan' | 'form' | 'workflow' | 'task'

export type PermissionRiskLevel = 'safe' | 'risky' | 'destructive'

export interface BatchPermissionOptions {
  requestId: string
  allowOnceId: string
  denyId: string
}

interface InboxItemBase {
  key: string
  hostId: string | null
  requestKind: InboxRequestKind
  filterKind: Exclude<InboxFilterKind, 'all'>
  risk: PermissionRiskLevel | null
  batchEligible: boolean
  batchOptions: BatchPermissionOptions | null
  monoTitle: boolean
  title: string
  subtitleSession: string
  askedAt: number
}

export interface InboxEntryItem extends InboxItemBase {
  source: 'entry'
  sessionId: string
  entryId: string
  entry: ThreadEntry
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
  /** True when the detail pane should show the agent's last message above the card. */
  showLastMessage: boolean
}

export interface InboxSuggestionItem extends InboxItemBase {
  source: 'suggestion'
  sessionId: string
  suggestion: WorkflowSuggestion
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
}

export interface InboxTaskItem extends InboxItemBase {
  source: 'task'
  task: TaskSummary
  row: Extract<OverviewRow, { kind: 'task' }>
}

export interface InboxLoadingItem extends InboxItemBase {
  source: 'loading'
  sessionId: string
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
}

export type InboxRequestItem =
  InboxEntryItem | InboxSuggestionItem | InboxTaskItem | InboxLoadingItem

export interface OverviewBadgeCounts {
  waiting: number
  ready: number
}

export interface SettledOutcome {
  kind: 'allowed' | 'denied' | 'answered'
  deviceName: string | null
}

/** Resolves a permission's three-tier risk, preferring `risk` over legacy boolean `risky`. */
export function permissionRiskOf(
  toolKind: ToolKind,
  permission: PendingPermission | null | undefined,
): PermissionRiskLevel {
  if (permission?.risk) return permission.risk
  const legacyRisky = permission?.risky ?? (toolKind === 'execute' || toolKind === 'delete')
  return legacyRisky ? 'risky' : 'safe'
}

/** Whether a thread entry is still waiting for a user response. */
export function isEntryWaiting(entry: ThreadEntry): boolean {
  switch (entry.kind) {
    case 'tool':
    case 'bot_work_request':
      return entry.permission !== null
    case 'browser_origin':
    case 'device_access':
    case 'surface_access':
    case 'computer_app':
    case 'project_mcp':
    case 'project_hooks':
      return entry.decision === null
    case 'computer_setup':
    case 'control_ask':
    case 'problem_report':
    case 'market_publish':
    case 'settings_change':
    case 'routine_change':
    case 'mcp_change':
    case 'bot_change':
    case 'bot_target_access':
    case 'bot_ssh_access':
    case 'ssh_access':
    case 'ssh_exec':
      return entry.outcome === null
    case 'memory':
      return entry.status === 'proposed'
    case 'bot_channel_reply':
      return entry.state === 'waiting'
    case 'genui':
      return entry.status === 'waiting'
    case 'decision':
      return entry.status === 'waiting'
    case 'file_access':
      return entry.source === 'tool' && entry.outcome === null
    default:
      return false
  }
}

/** Extracts batch allow-once and deny option ids when a plain permission is unflagged (`safe`). */
export function batchOptionsOf(
  toolKind: ToolKind,
  permission: PendingPermission | null | undefined,
  isPlainPermission: boolean,
): BatchPermissionOptions | null {
  if (!isPlainPermission || !permission) return null
  if (permissionRiskOf(toolKind, permission) !== 'safe') return null
  const allowOnce = permission.options.find((option) => option.kind === 'allow_once')
  const deny =
    permission.options.find((option) => option.kind === 'reject_once') ??
    permission.options.find((option) => option.kind === 'reject_always')
  if (!allowOnce || !deny) return null
  return {
    requestId: permission.requestId,
    allowOnceId: allowOnce.id,
    denyId: deny.id,
  }
}

/** Whether an Inbox item is eligible for batch Allow once / Deny. */
export function isBatchEligible(item: InboxRequestItem): boolean {
  return item.batchEligible && item.batchOptions !== null
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  )
}

function planTitle(markdown: string, fallback: string): string {
  for (const raw of markdown.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const heading = trimmed
      .replace(/^#+\s*/, '')
      .replace(/[*_`]/g, '')
      .trim()
    if (heading) return heading
  }
  return fallback
}

function plainSessionName(summary: SessionSummary): string {
  const title = summary.title?.trim()
  return title || summary.id
}

function toolDisplayTitle(
  entry: Pick<ToolEntry, 'toolKind' | 'title' | 'locations' | 'rawInput'>,
  projectPath: string,
): { title: string; mono: boolean } {
  if (entry.toolKind === 'execute') {
    const raw = entry.rawInput ?? entry.title.replace(/^run\s+/i, '')
    return { title: firstLine(raw) || entry.title, mono: true }
  }
  const location = entry.locations[0]?.path
  if (
    location &&
    (entry.toolKind === 'read' ||
      entry.toolKind === 'edit' ||
      entry.toolKind === 'delete' ||
      entry.toolKind === 'move')
  ) {
    return { title: relativePath(location, projectPath) || entry.title, mono: false }
  }
  if (entry.toolKind === 'delete' && entry.rawInput) {
    return { title: firstLine(entry.rawInput) || entry.title, mono: true }
  }
  return { title: firstLine(entry.title) || entry.title, mono: false }
}

/** Converts a waiting `ThreadEntry` into an Inbox request row, or null if not waiting. */
export function entryToInboxItem(
  entry: ThreadEntry,
  summary: SessionSummary,
  askedAt: number | undefined,
  workSummary?: SessionSummary,
): InboxEntryItem | null {
  if (!isEntryWaiting(entry)) return null
  const hostId = hostOfPath(summary.projectPath)
  const waitAt = askedAt ?? summary.updatedAt
  const sessionName = plainSessionName(summary)

  if (entry.kind === 'tool' && entry.permission) {
    const { permission } = entry
    if (permission.plan) {
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId,
        agentId: summary.agentId,
        agentHostId: hostId,
        projectPath: summary.projectPath,
        requestKind: 'plan',
        filterKind: 'plan',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: planTitle(permission.plan.markdown, sessionName),
        subtitleSession: sessionName,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    if (permission.elicitation) {
      const title = firstLine(permission.elicitation.message) || permission.elicitation.server
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId,
        agentId: summary.agentId,
        agentHostId: hostId,
        projectPath: summary.projectPath,
        requestKind: 'form',
        filterKind: 'form',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title,
        subtitleSession: sessionName,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    if (permission.questions || entry.question !== undefined) {
      const q = permission.questions?.[0]?.question ?? entry.question ?? entry.title
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId,
        agentId: summary.agentId,
        agentHostId: hostId,
        projectPath: summary.projectPath,
        requestKind: 'question',
        filterKind: 'question',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: firstLine(q) || entry.title,
        subtitleSession: sessionName,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    const risk = permissionRiskOf(entry.toolKind, permission)
    const batchOptions = batchOptionsOf(entry.toolKind, permission, true)
    const display = toolDisplayTitle(entry, summary.projectPath)
    return {
      source: 'entry',
      key: `${summary.id}:${entry.id}`,
      sessionId: summary.id,
      entryId: entry.id,
      entry,
      summary,
      hostId,
      agentId: summary.agentId,
      agentHostId: hostId,
      projectPath: summary.projectPath,
      requestKind: 'permission',
      filterKind: 'permission',
      risk,
      batchEligible: batchOptions !== null,
      batchOptions,
      monoTitle: display.mono,
      title: display.title,
      subtitleSession: sessionName,
      askedAt: waitAt,
      showLastMessage: true,
    }
  }

  if (entry.kind === 'bot_work_request' && entry.permission) {
    const { permission } = entry
    const workPath = workSummary?.projectPath ?? summary.projectPath
    const sub = entry.workSessionTitle || sessionName
    if (permission.plan) {
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId: entry.workHostId ?? hostId,
        agentId: entry.workAgentId,
        agentHostId: entry.workHostId,
        projectPath: workPath,
        requestKind: 'plan',
        filterKind: 'plan',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: planTitle(permission.plan.markdown, sub),
        subtitleSession: sub,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    if (permission.elicitation) {
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId: entry.workHostId ?? hostId,
        agentId: entry.workAgentId,
        agentHostId: entry.workHostId,
        projectPath: workPath,
        requestKind: 'form',
        filterKind: 'form',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: firstLine(permission.elicitation.message) || permission.elicitation.server,
        subtitleSession: sub,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    if (permission.questions) {
      const q = permission.questions[0]?.question ?? entry.toolTitle
      return {
        source: 'entry',
        key: `${summary.id}:${entry.id}`,
        sessionId: summary.id,
        entryId: entry.id,
        entry,
        summary,
        hostId: entry.workHostId ?? hostId,
        agentId: entry.workAgentId,
        agentHostId: entry.workHostId,
        projectPath: workPath,
        requestKind: 'question',
        filterKind: 'question',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: firstLine(q) || entry.toolTitle,
        subtitleSession: sub,
        askedAt: waitAt,
        showLastMessage: false,
      }
    }
    const risk = permissionRiskOf(entry.toolKind, permission)
    const batchOptions = batchOptionsOf(entry.toolKind, permission, true)
    const display = toolDisplayTitle(
      {
        toolKind: entry.toolKind,
        title: entry.toolTitle,
        locations: entry.locations,
        rawInput: entry.rawInput,
      },
      workPath,
    )
    return {
      source: 'entry',
      key: `${summary.id}:${entry.id}`,
      sessionId: summary.id,
      entryId: entry.id,
      entry,
      summary,
      hostId: entry.workHostId ?? hostId,
      agentId: entry.workAgentId,
      agentHostId: entry.workHostId,
      projectPath: workPath,
      requestKind: 'permission',
      filterKind: 'permission',
      risk,
      batchEligible: batchOptions !== null,
      batchOptions,
      monoTitle: display.mono,
      title: display.title,
      subtitleSession: sub,
      askedAt: waitAt,
      showLastMessage: true,
    }
  }

  if (entry.kind === 'decision') {
    return {
      source: 'entry',
      key: `${summary.id}:${entry.id}`,
      sessionId: summary.id,
      entryId: entry.id,
      entry,
      summary,
      hostId,
      agentId: summary.agentId,
      agentHostId: hostId,
      projectPath: summary.projectPath,
      requestKind: 'decision',
      filterKind: 'decision',
      risk: null,
      batchEligible: false,
      batchOptions: null,
      monoTitle: false,
      title: entry.title || sessionName,
      subtitleSession: sessionName,
      askedAt: waitAt,
      showLastMessage: false,
    }
  }

  if (entry.kind === 'genui') {
    return {
      source: 'entry',
      key: `${summary.id}:${entry.id}`,
      sessionId: summary.id,
      entryId: entry.id,
      entry,
      summary,
      hostId,
      agentId: summary.agentId,
      agentHostId: hostId,
      projectPath: summary.projectPath,
      requestKind: 'form',
      filterKind: 'form',
      risk: null,
      batchEligible: false,
      batchOptions: null,
      monoTitle: false,
      title: entry.title || sessionName,
      subtitleSession: sessionName,
      askedAt: waitAt,
      showLastMessage: false,
    }
  }

  const meta = accessEntryMeta(entry, sessionName)
  return {
    source: 'entry',
    key: `${summary.id}:${entry.id}`,
    sessionId: summary.id,
    entryId: entry.id,
    entry,
    summary,
    hostId,
    agentId: summary.agentId,
    agentHostId: hostId,
    projectPath: summary.projectPath,
    requestKind: meta.requestKind,
    filterKind: 'permission',
    risk: null,
    batchEligible: false,
    batchOptions: null,
    monoTitle: meta.mono,
    title: meta.title,
    subtitleSession: sessionName,
    askedAt: waitAt,
    showLastMessage: false,
  }
}

function accessEntryMeta(
  entry: ThreadEntry,
  fallback: string,
): { requestKind: 'access' | 'step'; title: string; mono: boolean } {
  switch (entry.kind) {
    case 'browser_origin':
      return { requestKind: 'access', title: entry.origin, mono: false }
    case 'computer_app':
      return { requestKind: 'access', title: entry.appName, mono: false }
    case 'computer_setup':
      return { requestKind: 'access', title: fallback, mono: false }
    case 'file_access': {
      const first = entry.paths[0]
      const name = first ? first.replace(/\/+$/, '').split('/').pop() || first : fallback
      return { requestKind: 'access', title: name, mono: false }
    }
    case 'control_ask':
      return {
        requestKind: 'step',
        title: entry.target || firstLine(entry.reason) || fallback,
        mono: false,
      }
    case 'device_access':
      return { requestKind: 'access', title: entry.deviceName || fallback, mono: false }
    case 'surface_access':
      return { requestKind: 'access', title: entry.targetName || fallback, mono: false }
    case 'project_mcp':
      return {
        requestKind: 'access',
        title: entry.servers.map((s) => s.name).join(', ') || fallback,
        mono: false,
      }
    case 'project_hooks':
      return { requestKind: 'access', title: fallback, mono: false }
    case 'problem_report':
      return { requestKind: 'access', title: entry.title || fallback, mono: false }
    case 'memory':
      return { requestKind: 'access', title: entry.title || fallback, mono: false }
    case 'market_publish':
      return { requestKind: 'access', title: entry.item.name || fallback, mono: false }
    case 'settings_change':
      return {
        requestKind: 'access',
        title: entry.items.map((item) => item.name).join(', ') || fallback,
        mono: false,
      }
    case 'routine_change':
      return { requestKind: 'access', title: entry.routine.name || fallback, mono: false }
    case 'mcp_change':
      return {
        requestKind: 'access',
        title: entry.server?.name ?? fallback,
        mono: false,
      }
    case 'bot_change':
      return { requestKind: 'access', title: entry.bot.name || fallback, mono: false }
    case 'bot_target_access':
      return {
        requestKind: 'access',
        title: entry.requestedProjectName
          ? `${entry.botName} · ${entry.requestedProjectName}`
          : `${entry.botName} · ${entry.hostName}`,
        mono: false,
      }
    case 'bot_ssh_access':
      return {
        requestKind: 'access',
        title: `${entry.botName} · ${entry.alias || entry.endpoint}`,
        mono: false,
      }
    case 'bot_channel_reply':
      return {
        requestKind: 'access',
        title: entry.chatTitle ?? entry.channelTitle,
        mono: false,
      }
    case 'ssh_access':
      return {
        requestKind: 'access',
        title: entry.targets.map((t) => t.alias || t.endpoint).join(', ') || fallback,
        mono: false,
      }
    case 'ssh_exec':
      return {
        requestKind: 'access',
        title: firstLine(entry.command) || fallback,
        mono: Boolean(entry.command),
      }
    default:
      return { requestKind: 'access', title: fallback, mono: false }
  }
}

/** Converts a waiting `WorkflowSuggestion` into an Inbox request row. */
export function suggestionToInboxItem(
  suggestion: WorkflowSuggestion,
  summary: SessionSummary,
  language?: string,
): InboxSuggestionItem | null {
  if (suggestion.answer.kind !== 'waiting') return null
  const hostId = hostOfPath(summary.projectPath)
  const title =
    (language ? suggestion.workflow.locales[language]?.name : undefined) ?? suggestion.workflow.name
  return {
    source: 'suggestion',
    key: `suggestion:${suggestion.id}`,
    sessionId: summary.id,
    suggestion,
    summary,
    hostId,
    agentId: summary.agentId,
    agentHostId: hostId,
    projectPath: summary.projectPath,
    requestKind: 'workflow',
    filterKind: 'workflow',
    risk: null,
    batchEligible: false,
    batchOptions: null,
    monoTitle: false,
    title,
    subtitleSession: plainSessionName(summary),
    askedAt: suggestion.createdAt ?? summary.updatedAt,
  }
}

/**
 * Whether a running task needs the user on its own (person step, review, or blocked) rather than
 * only because a step session has `permissionCount > 0` (whose requests are listed individually).
 */
export function hasOwnTaskNeed(
  task: TaskSummary,
  sessionsById?: Record<string, SessionSummary>,
): boolean {
  if (task.archivedAt !== null || task.status !== 'running' || task.error || !task.needsYou) {
    return false
  }
  if (task.needKinds && task.needKinds.length > 0) {
    return task.needKinds.some((kind) => kind !== 'asking')
  }
  // Older hosts omit `needKinds`; avoid double-counting when a step session already reports waits.
  if (sessionsById) {
    const coveredByStep = task.steps.some(
      (step) => step.sessionId !== null && (sessionsById[step.sessionId]?.permissionCount ?? 0) > 0,
    )
    if (coveredByStep) return false
  }
  return true
}

/**
 * 侧边栏总览角标计数（覆盖所有已连接宿主）：
 * - `waiting`：所有未归档会话直接需要用户处理的等待项总数（`bot_work` 仅计直审非工具请求，不与 `bot_main` 上报卡重复）
 *   加上仅由工作流任务自身阻塞的人工/审阅步骤；
 * - `ready`：无等待项时回退展示的可交付条目数。
 */
export function overviewBadgeCounts(
  tasks: Record<string, TaskSummary>,
  sessionsById: Record<string, SessionSummary>,
  overviewTree: readonly SessionNode[],
  escalatedWorkIds?: ReadonlySet<string>,
  options?: OverviewRowsOptions,
): OverviewBadgeCounts {
  let waiting = 0
  const bots = options?.bots
  for (const summary of Object.values(sessionsById)) {
    if (summary.archivedAt !== null) continue
    if (summary.origin === 'bot_main') {
      const bot = summary.bot?.botId ? bots?.[summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, summary.id)?.archived) continue
    }
    const count = userWaitingCount(summary)
    if (count > 0) waiting += count
  }
  for (const task of Object.values(tasks)) {
    if (hasOwnTaskNeed(task, sessionsById)) waiting += 1
  }
  const ready = countByState(overviewRows(tasks, overviewTree, escalatedWorkIds, options)).ready
  return { waiting, ready }
}

/** Formats a sidebar badge count with a 99+ cap. */
export function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/** Counts Inbox waiting items by filter bucket. */
export function countInboxByFilter(
  items: readonly InboxRequestItem[],
): Record<InboxFilterKind, number> {
  const counts: Record<InboxFilterKind, number> = {
    all: items.length,
    permission: 0,
    decision: 0,
    question: 0,
    plan: 0,
    form: 0,
    workflow: 0,
    task: 0,
  }
  for (const item of items) counts[item.filterKind] += 1
  return counts
}

/** Orders waiting items oldest-waiting or newest-waiting consistently (newest first, stable by key). */
export function sortInboxItems(items: readonly InboxRequestItem[]): InboxRequestItem[] {
  return [...items].sort((a, b) => b.askedAt - a.askedAt || a.key.localeCompare(b.key))
}

/**
 * Returns the agent's last message before `entryId` within the current turn, for context above a
 * permission card. Returns null when the agent spoke nothing before asking.
 */
export function lastAgentMessageBefore(
  state: ThreadState | null | undefined,
  entryId: string,
): string | null {
  if (!state) return null
  const idx = state.order.indexOf(entryId)
  const start = idx >= 0 ? idx - 1 : state.order.length - 1
  for (let i = start; i >= 0; i--) {
    const id = state.order[i]!
    const entry = state.byId[id]
    if (!entry) continue
    if (entry.kind === 'user' && !entry.approval && !entry.kettu) break
    if (entry.kind === 'agent') {
      const text = entry.markdown.trim()
      if (text) return text
    }
  }
  return null
}

/** Summarizes a settled thread entry for the post-answer result banner and dimmed list row. */
export function settledOutcomeOf(entry: ThreadEntry): SettledOutcome | null {
  if (isEntryWaiting(entry)) return null
  switch (entry.kind) {
    case 'tool':
    case 'bot_work_request': {
      const result = entry.permissionResult
      if (!result) return null
      if (typeof result !== 'object') return { kind: 'denied', deviceName: null }
      const deviceName = result.device?.name ?? null
      if (result.questions) return { kind: 'answered', deviceName }
      if (result.kind === 'allow_once' || result.kind === 'allow_always') {
        return { kind: 'allowed', deviceName }
      }
      return { kind: 'denied', deviceName }
    }
    case 'browser_origin':
    case 'device_access':
    case 'surface_access':
    case 'computer_app':
    case 'project_mcp':
    case 'project_hooks': {
      const d = entry.decision
      if (!d) return null
      const allowed = d === 'session' || d === 'always' || d === 'allow'
      return { kind: allowed ? 'allowed' : 'denied', deviceName: entry.device?.name ?? null }
    }
    case 'control_ask': {
      if (!entry.outcome) return null
      return {
        kind: entry.outcome === 'done' ? 'allowed' : 'denied',
        deviceName: entry.device?.name ?? null,
      }
    }
    case 'genui':
      return entry.status === 'submitted'
        ? { kind: 'answered', deviceName: null }
        : entry.status === 'dismissed'
          ? { kind: 'denied', deviceName: null }
          : null
    case 'decision':
      if (entry.status === 'answered' && entry.answer) {
        return {
          kind: entry.answer.kind === 'none' ? 'denied' : 'answered',
          deviceName: entry.answer.device?.name ?? null,
        }
      }
      return entry.status === 'withdrawn' || entry.status === 'expired'
        ? { kind: 'denied', deviceName: null }
        : null
    case 'bot_channel_reply':
      return entry.state === 'sent'
        ? { kind: 'allowed', deviceName: null }
        : { kind: 'denied', deviceName: null }
    case 'memory':
      return entry.status === 'accepted' || entry.status === 'written'
        ? { kind: 'allowed', deviceName: null }
        : { kind: 'denied', deviceName: null }
    case 'file_access':
      if (!entry.outcome) return null
      return {
        kind: entry.outcome === 'granted' || entry.outcome === 'copied' ? 'allowed' : 'denied',
        deviceName: null,
      }
    default:
      return { kind: 'answered', deviceName: null }
  }
}

/** Extracts a concise live status line for a session that just resumed after an answer. */
export function liveActivityOf(
  state: ThreadState | null | undefined,
  projectPath: string,
): string | null {
  if (!state) return null
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'tool' && (entry.status === 'in_progress' || entry.status === 'pending')) {
      return toolDisplayTitle(entry, projectPath).title
    }
    if (entry.kind === 'agent' && entry.streaming) {
      return replyLine(entry.markdown)
    }
  }
  return null
}
