// Request-to-item projection for the Request Bar, Swarm approvals, and waiting-card pauses.

import type { SessionSummary } from '@shared/agent-host'
import { formatHomeBadgeCount, hasOwnBlockingTaskNeed } from '@shared/home-inbox'
import type { AgentId, PendingPermission, ThreadEntry, ToolEntry, ToolKind } from '@shared/thread'
import type { TaskSummary, WorkflowSuggestion } from '@shared/workflow'
import { relativePath } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'

export type InboxRequestKind =
  'permission' | 'decision' | 'question' | 'plan' | 'form' | 'workflow' | 'access' | 'step' | 'task'

export type PermissionRiskLevel = 'safe' | 'risky' | 'destructive'

interface InboxRequestBase {
  key: string
  hostId: string | null
  requestKind: InboxRequestKind
  risk: PermissionRiskLevel | null
  monoTitle: boolean
  title: string
  subtitleSession: string
  askedAt: number
}

export interface InboxEntryItem extends InboxRequestBase {
  source: 'entry'
  sessionId: string
  entryId: string
  entry: ThreadEntry
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
}

export interface InboxSuggestionItem extends InboxRequestBase {
  source: 'suggestion'
  sessionId: string
  suggestion: WorkflowSuggestion
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
}

export interface InboxTaskItem extends InboxRequestBase {
  source: 'task'
  task: TaskSummary
  projectPath: string
}

export interface InboxLoadingItem extends InboxRequestBase {
  source: 'loading'
  sessionId: string
  summary: SessionSummary
  agentId: AgentId
  agentHostId: string | null
  projectPath: string
  /** Non-null when fetching the session's pending requests failed transiently. */
  error?: string | null
}

export type InboxRequestItem =
  InboxEntryItem | InboxSuggestionItem | InboxTaskItem | InboxLoadingItem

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
    case 'extension_change':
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

function firstLine(text: string): string {
  if (typeof text !== 'string') return ''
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
      return { requestKind: 'access', title: entry.server?.name ?? fallback, mono: false }
    case 'extension_change':
      return {
        requestKind: 'access',
        title:
          entry.install?.title ?? (entry.items.map((item) => item.title).join(', ') || fallback),
        mono: false,
      }
    case 'bot_change':
      return { requestKind: 'access', title: entry.bot.name || fallback, mono: false }
    case 'bot_target_access':
      return {
        requestKind: 'access',
        title: entry.requestedProjectName
          ? `${entry.botName} · ${entry.requestedProjectName}`
          : entry.unregisterProjectOnly && entry.availableProjects.length > 0
            ? `${entry.botName} · ${entry.availableProjects.map((p) => p.name).join(', ')}`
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
      return { requestKind: 'access', title: entry.chatTitle ?? entry.channelTitle, mono: false }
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

/** Converts a waiting `ThreadEntry` into a request item, or null if not waiting. */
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
        risk: null,
        monoTitle: false,
        title: planTitle(permission.plan.markdown, sessionName),
        subtitleSession: sessionName,
        askedAt: waitAt,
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
        hostId,
        agentId: summary.agentId,
        agentHostId: hostId,
        projectPath: summary.projectPath,
        requestKind: 'form',
        risk: null,
        monoTitle: false,
        title: firstLine(permission.elicitation.message) || permission.elicitation.server,
        subtitleSession: sessionName,
        askedAt: waitAt,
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
        risk: null,
        monoTitle: false,
        title: firstLine(q) || entry.title,
        subtitleSession: sessionName,
        askedAt: waitAt,
      }
    }
    const risk = permissionRiskOf(entry.toolKind, permission)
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
      risk,
      monoTitle: display.mono,
      title: display.title,
      subtitleSession: sessionName,
      askedAt: waitAt,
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
        risk: null,
        monoTitle: false,
        title: planTitle(permission.plan.markdown, sub),
        subtitleSession: sub,
        askedAt: waitAt,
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
        risk: null,
        monoTitle: false,
        title: firstLine(permission.elicitation.message) || permission.elicitation.server,
        subtitleSession: sub,
        askedAt: waitAt,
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
        risk: null,
        monoTitle: false,
        title: firstLine(q) || entry.toolTitle,
        subtitleSession: sub,
        askedAt: waitAt,
      }
    }
    const risk = permissionRiskOf(entry.toolKind, permission)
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
      risk,
      monoTitle: display.mono,
      title: display.title,
      subtitleSession: sub,
      askedAt: waitAt,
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
      risk: null,
      monoTitle: false,
      title: entry.title || sessionName,
      subtitleSession: sessionName,
      askedAt: waitAt,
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
      risk: null,
      monoTitle: false,
      title: entry.title || sessionName,
      subtitleSession: sessionName,
      askedAt: waitAt,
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
    risk: null,
    monoTitle: meta.mono,
    title: meta.title,
    subtitleSession: sessionName,
    askedAt: waitAt,
  }
}

/** Converts a waiting `WorkflowSuggestion` into a request item. */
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
    risk: null,
    monoTitle: false,
    title,
    subtitleSession: plainSessionName(summary),
    askedAt: suggestion.createdAt ?? summary.updatedAt,
  }
}

export function hasOwnTaskNeed(
  task: TaskSummary,
  sessionsById?: Record<string, SessionSummary>,
): boolean {
  return hasOwnBlockingTaskNeed(task, sessionsById)
}

export function formatBadgeCount(count: number): string {
  return formatHomeBadgeCount(count)
}

export function sortInboxItems(items: readonly InboxRequestItem[]): InboxRequestItem[] {
  return [...items].sort((a, b) => b.askedAt - a.askedAt || a.key.localeCompare(b.key))
}
