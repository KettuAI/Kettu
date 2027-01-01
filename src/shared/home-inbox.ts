// Shared pure domain model for the unified Home (Inbox + Running Now) workbench:
// multi-host `agentInbox` store reducer, blocking-only sidebar badge counter, open/done list
// ordering and grouping, Running Now task projection, and keyboard shortcut resolution.

import { hasActiveBackgroundWork, isActivelyRunning, type SessionSummary } from './agent-host'
import {
  AGENT_INBOX_ARCHIVED_LABEL,
  agentInboxToneOf,
  isArchivableInboxReport,
  shouldNotifySessionOnInboxAnswer,
  type AgentInboxAnswer,
  type AgentInboxItem,
  type AgentInboxKind,
  type AgentInboxSender,
  type AgentInboxTone,
} from './agent-inbox'
import { isBotDeliveryPendingDecision } from './bot-delivery'
import {
  botChatOfSession,
  isBotRequestAwaitingApproval,
  isBotWorkProjectVisible,
  type BotRequest,
  type BotView,
} from './bots'
import type { RoutineRun, RoutineView } from './routines'
import { userWaitingCount } from './session-groups'
import { keptSteps } from './task-steps'
import type { TaskStatus, TaskSummary } from './workflow'

export type HomeTab = 'open' | 'done'
export type HomeTagTone = AgentInboxTone

export interface AgentInboxChangedPayload {
  item?: AgentInboxItem
  removedId?: string
  allRead?: boolean
  muted?: AgentInboxSender[]
}

export interface AgentInboxStoreState {
  byId: Record<string, AgentInboxItem>
  /** Host each item lives on (`null` for local host). */
  hosts: Record<string, string | null>
  /** Loaded host keys (`'local'` or remote `hostId`). */
  loadedHosts: Record<string, boolean>
  /** Muted senders per host key (`'local'` or remote `hostId`). Present only for hosts supporting v2. */
  mutedByHost?: Record<string, AgentInboxSender[]>
}

export function agentInboxHostKey(hostId: string | null): string {
  return hostId === null ? 'local' : hostId
}

export function createEmptyAgentInboxState(): AgentInboxStoreState {
  return {
    byId: {},
    hosts: {},
    loadedHosts: {},
    mutedByHost: {},
  }
}

/**
 * Reads one host's list a page at a time. Live events go on while it reads, and a small one may
 * overtake a page sent before it, so a page never replaces what an event said since.
 */
export class AgentInboxPageLoad {
  private readonly seen = new Set<string>()
  private readonly removed = new Set<string>()
  private readonly changed = new Set<string>()
  /** Everything was marked read meanwhile, which the pages may not tell: read them again. */
  stale = false

  constructor(readonly hostId: string | null) {}

  /** A live event of the host, applied as well. */
  event(event: AgentInboxChangedPayload): void {
    if (event.allRead) this.stale = true
    else if (event.removedId) this.removed.add(event.removedId)
    else if (event.item) this.changed.add(event.item.id)
  }

  /** Adds a page. With the last one, the items of the host that no page had are gone. */
  page(
    state: AgentInboxStoreState,
    items: readonly AgentInboxItem[],
    last: boolean,
  ): AgentInboxStoreState {
    const byId = { ...state.byId }
    const hosts = { ...state.hosts }
    for (const item of items) {
      this.seen.add(item.id)
      if (this.removed.has(item.id)) continue
      const known = byId[item.id]
      if (known && this.changed.has(item.id) && known.updatedAt > item.updatedAt) continue
      byId[item.id] = item
      hosts[item.id] = this.hostId
    }
    if (!last) return { ...state, byId, hosts }
    for (const [id, hostId] of Object.entries(hosts)) {
      if (hostId !== this.hostId || this.seen.has(id) || this.changed.has(id)) continue
      delete byId[id]
      delete hosts[id]
    }
    const loadedHosts = { ...state.loadedHosts, [agentInboxHostKey(this.hostId)]: true }
    return { ...state, byId, hosts, loadedHosts }
  }
}

/** Applies one live `agentInbox.changed` event from `hostId`. */
export function applyAgentInboxEvent(
  state: AgentInboxStoreState,
  hostId: string | null,
  event: AgentInboxChangedPayload,
): AgentInboxStoreState {
  let nextState = state
  if (event.muted !== undefined) {
    const key = agentInboxHostKey(hostId)
    nextState = {
      ...nextState,
      mutedByHost: { ...(nextState.mutedByHost ?? {}), [key]: event.muted },
    }
  }
  if (event.allRead) {
    let changed = false
    const byId: Record<string, AgentInboxItem> = { ...nextState.byId }
    for (const [id, item] of Object.entries(nextState.byId)) {
      if (nextState.hosts[id] !== hostId || !item.unread) continue
      byId[id] = { ...item, unread: false }
      changed = true
    }
    return changed ? { ...nextState, byId } : nextState
  }

  if (event.removedId) {
    if (!(event.removedId in nextState.byId) && !(event.removedId in nextState.hosts)) {
      return nextState
    }
    const byId = { ...nextState.byId }
    const hosts = { ...nextState.hosts }
    delete byId[event.removedId]
    delete hosts[event.removedId]
    return { ...nextState, byId, hosts }
  }

  if (event.item) {
    const item = event.item
    return {
      ...nextState,
      byId: { ...nextState.byId, [item.id]: item },
      hosts: { ...nextState.hosts, [item.id]: hostId },
    }
  }

  return nextState
}

/** Removes every item belonging to a disconnected remote host. */
export function removeAgentInboxHost(
  state: AgentInboxStoreState,
  hostId: string,
): AgentInboxStoreState {
  let changed = false
  const byId: Record<string, AgentInboxItem> = {}
  const hosts: Record<string, string | null> = {}
  for (const [id, existingHost] of Object.entries(state.hosts)) {
    if (existingHost === hostId) {
      changed = true
      continue
    }
    const existing = state.byId[id]
    if (existing) {
      byId[id] = existing
      hosts[id] = existingHost
    }
  }
  const hostKey = agentInboxHostKey(hostId)
  const hadMuted = state.mutedByHost !== undefined && hostKey in state.mutedByHost
  if (!changed && !(hostKey in state.loadedHosts) && !hadMuted) return state
  const loadedHosts = { ...state.loadedHosts }
  delete loadedHosts[hostKey]
  const mutedByHost = state.mutedByHost ? { ...state.mutedByHost } : undefined
  if (mutedByHost) delete mutedByHost[hostKey]
  return { byId, hosts, loadedHosts, ...(mutedByHost ? { mutedByHost } : {}) }
}

/** Optimistically marks all unread items across all hosts (or a single host) as read. */
export function applyAgentInboxMarkAllRead(
  state: AgentInboxStoreState,
  hostId?: string | null,
): { state: AgentInboxStoreState; affectedHosts: Array<string | null> } {
  const hostSet = new Set<string | null>()
  let changed = false
  const byId: Record<string, AgentInboxItem> = { ...state.byId }
  for (const [id, item] of Object.entries(state.byId)) {
    if (!item.unread) continue
    const itemHost = state.hosts[id] ?? null
    if (hostId !== undefined && itemHost !== hostId) continue
    hostSet.add(itemHost)
    byId[id] = { ...item, unread: false }
    changed = true
  }
  return {
    state: changed ? { ...state, byId } : state,
    affectedHosts: [...hostSet],
  }
}

export interface AgentInboxOptimisticChange {
  id: string
  hostId: string | null
  previous: AgentInboxItem
  optimistic: AgentInboxItem
}

export interface AgentInboxArchiveHostFailure {
  hostId: string | null
  error: string
  /** True when the follow-up `agentInbox.list` recovery read for this host also failed. */
  reloadFailed: boolean
  /** Number of optimistically archived items on this host restored locally via version-checked rollback. */
  rolledBackCount: number
}

export type AgentInboxArchiveReportsStatus = 'ok' | 'partial' | 'failed'

export interface AgentInboxArchiveReportsResult {
  status: AgentInboxArchiveReportsStatus
  /** Total reports confirmed archived by hosts that succeeded. */
  archived: number
  succeededHosts: Array<string | null>
  failedHosts: AgentInboxArchiveHostFailure[]
}

/**
 * Optimistically archives all open `report` items across all hosts (or scoped host(s)) without
 * touching blocking requests or other non-blocking kinds (`hand_off`, `default_chosen`, `failed`).
 */
export function applyAgentInboxArchiveReports(
  state: AgentInboxStoreState,
  options: {
    autoGeneratedOnly?: boolean
    hostId?: string | null
    hostIds?: ReadonlyArray<string | null>
    at?: number
  } = {},
): {
  state: AgentInboxStoreState
  affectedHosts: Array<string | null>
  count: number
  changes: AgentInboxOptimisticChange[]
} {
  const autoGeneratedOnly = options.autoGeneratedOnly === true
  const at = options.at ?? Date.now()
  const allowedHosts =
    options.hostIds !== undefined
      ? new Set<string | null>(options.hostIds)
      : options.hostId !== undefined
        ? new Set<string | null>([options.hostId])
        : null
  const hostSet = new Set<string | null>()
  const changes: AgentInboxOptimisticChange[] = []
  let count = 0
  const byId: Record<string, AgentInboxItem> = { ...state.byId }
  for (const [id, item] of Object.entries(state.byId)) {
    if (!isArchivableInboxReport(item, autoGeneratedOnly)) continue
    const itemHost = state.hosts[id] ?? null
    if (allowedHosts !== null && !allowedHosts.has(itemHost)) continue
    hostSet.add(itemHost)
    const optimistic: AgentInboxItem = {
      ...item,
      status: 'done',
      unread: false,
      laterAt: undefined,
      updatedAt: at,
      done: {
        answer: 'archive',
        at,
        label: AGENT_INBOX_ARCHIVED_LABEL,
        outcome: AGENT_INBOX_ARCHIVED_LABEL,
        ...(item.artifacts && item.artifacts.length > 0 ? { artifacts: item.artifacts } : {}),
      },
    }
    byId[id] = optimistic
    changes.push({ id, hostId: itemHost, previous: item, optimistic })
    count++
  }
  return {
    state: count > 0 ? { ...state, byId } : state,
    affectedHosts: [...hostSet],
    count,
    changes,
  }
}

/**
 * Reverts optimistic bulk-archive mutations for `failedHosts` when a follow-up reload failed or
 * did not replace the item. Restores an entry only if `state.byId[id]` still points to the exact
 * optimistic object on the same host, preserving succeeded hosts, freshly loaded snapshots,
 * removals, closed hosts, and newer live `agentInbox.changed` updates.
 */
export function rollbackAgentInboxArchiveReports<S extends AgentInboxStoreState>(
  state: S,
  changes: readonly AgentInboxOptimisticChange[],
  failedHosts: ReadonlySet<string | null>,
): { state: S; rolledBackByHost: Map<string | null, number> } {
  const rolledBackByHost = new Map<string | null, number>()
  if (changes.length === 0 || failedHosts.size === 0) {
    return { state, rolledBackByHost }
  }
  let byId: Record<string, AgentInboxItem> | null = null
  for (const entry of changes) {
    if (!failedHosts.has(entry.hostId)) continue
    if (state.byId[entry.id] !== entry.optimistic) continue
    if ((state.hosts[entry.id] ?? null) !== entry.hostId) continue
    if (!byId) byId = { ...state.byId }
    byId[entry.id] = entry.previous
    rolledBackByHost.set(entry.hostId, (rolledBackByHost.get(entry.hostId) ?? 0) + 1)
  }
  return {
    state: byId ? { ...state, byId } : state,
    rolledBackByHost,
  }
}

/** Whether an open non-blocking item is currently deferred via `Later`. */
export function isAgentInboxDeferred(item: Pick<AgentInboxItem, 'laterAt'>, now: number): boolean {
  return typeof item.laterAt === 'number' && item.laterAt > now
}

/**
 * Selects open non-blocking `agentInbox` items: non-deferred items first (newest `createdAt` first),
 * followed by items deferred with `Later` (earliest `laterAt` / oldest deferral first so newly
 * deferred items land at the very end of the Messages list).
 */
export function selectOpenAgentInboxItems(
  byId: Readonly<Record<string, AgentInboxItem>>,
  now: number,
  options?: {
    tasksById?: Readonly<Record<string, Pick<TaskSummary, 'archivedAt'>>>
    sessionsById?: Readonly<
      Record<string, { archivedAt: number | null; task?: { taskId: string } | null }>
    >
  },
): AgentInboxItem[] {
  const tasksById = options?.tasksById
  const sessionsById = options?.sessionsById
  const open = Object.values(byId).filter((item) => {
    if (item.status !== 'open') return false
    const session = sessionsById?.[item.sessionId]
    if (session?.archivedAt != null) return false
    const taskId = item.taskId ?? session?.task?.taskId
    if (taskId && tasksById?.[taskId]?.archivedAt != null) return false
    return true
  })
  return open.sort((a, b) => {
    const aDeferred = isAgentInboxDeferred(a, now)
    const bDeferred = isAgentInboxDeferred(b, now)
    if (aDeferred !== bDeferred) return aDeferred ? 1 : -1
    if (aDeferred && bDeferred) {
      return (
        (a.laterAt ?? 0) - (b.laterAt ?? 0) || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id)
      )
    }
    return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)
  })
}

/** Selects done non-blocking `agentInbox` items sorted by completion time descending. */
export function selectDoneAgentInboxItems(
  byId: Readonly<Record<string, AgentInboxItem>>,
): AgentInboxItem[] {
  return Object.values(byId)
    .filter((item) => item.status === 'done')
    .sort((a, b) => {
      const aAt = a.done?.at ?? a.updatedAt
      const bAt = b.done?.at ?? b.updatedAt
      return bAt - aAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)
    })
}

/** Counts unread open non-blocking messages (used for showing "Mark all read", never the badge). */
export function countUnreadOpenMessages(byId: Readonly<Record<string, AgentInboxItem>>): number {
  let count = 0
  for (const item of Object.values(byId)) {
    if (item.status === 'open' && item.unread) count += 1
  }
  return count
}

/**
 * Whether a running workflow task needs the user on its own (person step, review, or blocked)
 * rather than only because one of its step sessions already counts in `permissionCount`.
 */
export function hasOwnBlockingTaskNeed(
  task: TaskSummary,
  sessionsById?: Readonly<Record<string, SessionSummary>>,
): boolean {
  if (task.archivedAt !== null || task.status !== 'running' || task.error || !task.needsYou) {
    return false
  }
  if (task.needKinds && task.needKinds.length > 0) {
    return task.needKinds.some((kind) => kind !== 'asking')
  }
  if (sessionsById) {
    const coveredByStep = task.steps.some(
      (step) => step.sessionId !== null && (sessionsById[step.sessionId]?.permissionCount ?? 0) > 0,
    )
    if (coveredByStep) return false
  }
  return true
}

/**
 * Sidebar Home badge count across all connected hosts.
 * Counts ONLY blocking items ("Needs you"): waiting session requests plus
 * workflow tasks waiting directly on the user. Non-blocking `agentInbox` messages and ready
 * sessions NEVER increment this count.
 */
export function countBlockingHomeBadge(
  tasks: Readonly<Record<string, TaskSummary>>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  bots?: Readonly<Record<string, BotView>>,
  waitingSessions?: Iterable<SessionSummary>,
): number {
  let blocking = 0
  const candidates = waitingSessions ?? Object.values(sessionsById)
  for (const summary of candidates) {
    if (summary.archivedAt !== null) continue
    if (summary.origin === 'bot_main') {
      const bot = summary.bot?.botId ? bots?.[summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, summary.id)?.archived) continue
    }
    const count = userWaitingCount(summary)
    if (count > 0) blocking += count
  }
  for (const task of Object.values(tasks)) {
    if (hasOwnBlockingTaskNeed(task, sessionsById)) blocking += 1
  }
  return blocking
}

/** Formats the sidebar Home badge count with a 99+ cap. */
export function formatHomeBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/** Semantic tag tone for a blocking request or non-blocking agentInbox item. */
export function blockingTagToneOf(
  requestKind:
    | 'permission'
    | 'decision'
    | 'question'
    | 'plan'
    | 'form'
    | 'workflow'
    | 'access'
    | 'step'
    | 'task',
  risk: 'safe' | 'risky' | 'destructive' | null,
): HomeTagTone {
  if (requestKind === 'permission' && risk === 'destructive') return 'danger'
  return 'wait'
}

export function messageTagToneOf(item: Pick<AgentInboxItem, 'kind'>): HomeTagTone {
  return agentInboxToneOf(item.kind)
}

export type HomeMessageViewMode = 'report' | 'approval' | 'question' | 'pick' | 'decision'

/**
 * Classifies how a non-blocking `agentInbox` item renders and responds in the Overview detail pane.
 * Automatic completion reports (including legacy persisted items carrying `renderKind: 'approval'`)
 * and plain `renderKind: 'report'` items without options use quiet `'report'` semantics rather
 * than Decline / Approve.
 */
export function homeMessageViewModeOf(
  item: Pick<AgentInboxItem, 'kind' | 'renderKind' | 'options' | 'autoGenerated'>,
): HomeMessageViewMode {
  if (item.options && item.options.length > 0) {
    return item.renderKind === 'pick' ? 'pick' : 'decision'
  }
  if (item.renderKind === 'report' || (item.kind === 'report' && item.autoGenerated === true)) {
    return 'report'
  }
  if (item.renderKind === 'approval') {
    return 'approval'
  }
  if (item.renderKind === 'question' || item.kind === 'hand_off') {
    return 'question'
  }
  return 'decision'
}

export type HomeMessagePrimaryAction = 'archive' | 'approve' | 'keep_default' | 'send'

export interface HomeMessagePrimaryResolution {
  action: HomeMessagePrimaryAction
  ready: boolean
  /** Answer payload to submit when invoked, or `null` if user input is still required. */
  answer: AgentInboxAnswer | null
  /** Nudge reason when `answer === null`. */
  nudge?: 'write_answer' | 'pick_option'
}

/**
 * Resolves the primary button state and submitted answer payload for a non-blocking inbox item.
 * Plain completion reports archive silently while the reply input is empty, and switch to sending
 * a wake-up follow-up as soon as the user types text.
 */
export function resolveHomeMessagePrimary(
  item: Pick<AgentInboxItem, 'kind' | 'renderKind' | 'options' | 'autoGenerated'>,
  draft: { option?: string; text: string },
): HomeMessagePrimaryResolution {
  const mode = homeMessageViewModeOf(item)
  const text = draft.text.trim()

  if (mode === 'report') {
    if (text.length > 0) {
      return { action: 'send', ready: true, answer: { text } }
    }
    return { action: 'archive', ready: true, answer: 'archive' }
  }

  if (mode === 'approval') {
    if (text.length > 0) {
      return { action: 'send', ready: true, answer: { text } }
    }
    return { action: 'approve', ready: true, answer: 'approve' }
  }

  if (mode === 'question') {
    if (text.length === 0) {
      return { action: 'send', ready: false, answer: null, nudge: 'write_answer' }
    }
    return { action: 'send', ready: true, answer: { text } }
  }

  const option = draft.option
  if (!option && text.length === 0) {
    return { action: 'send', ready: false, answer: null, nudge: 'pick_option' }
  }

  const recommendedOpt = item.options?.find((o) => o.recommended)
  const keepingRecommendedDefault =
    item.kind === 'default_chosen' &&
    Boolean(recommendedOpt) &&
    option === recommendedOpt?.id &&
    text.length === 0

  return {
    action: keepingRecommendedDefault ? 'keep_default' : 'send',
    ready: true,
    answer: {
      ...(option ? { option } : {}),
      ...(text.length > 0 ? { text } : {}),
    },
  }
}

export type HomeMessageSentFeedback = 'sent' | 'archived' | 'kept_default' | 'declined'

/**
 * Chooses the confirmation headline after answering or archiving a non-blocking inbox item.
 * Only actions that actually wake the session per `shouldNotifySessionOnInboxAnswer` use `'sent'`.
 */
export function resolveHomeMessageSentFeedback(
  item: Pick<AgentInboxItem, 'kind' | 'options' | 'renderKind' | 'autoGenerated'>,
  answer: AgentInboxAnswer,
): HomeMessageSentFeedback {
  if (shouldNotifySessionOnInboxAnswer(item, answer)) {
    return 'sent'
  }
  if (answer === 'archive') return 'archived'
  if (answer === 'decline') return 'declined'
  if (item.kind === 'default_chosen') return 'kept_default'
  return 'archived'
}

/** Orders blocking items: non-deferred newest first, deferred (Later) items appended at the end. */
export function orderBlockingItems<T extends { key: string; askedAt: number }>(
  items: readonly T[],
  deferredAt: Readonly<Record<string, number>>,
): T[] {
  return [...items].sort((a, b) => {
    const aDef = deferredAt[a.key]
    const bDef = deferredAt[b.key]
    const aIsDef = aDef !== undefined
    const bIsDef = bDef !== undefined
    if (aIsDef !== bIsDef) return aIsDef ? 1 : -1
    if (aIsDef && bIsDef) return aDef - bDef || a.key.localeCompare(b.key)
    return b.askedAt - a.askedAt || a.key.localeCompare(b.key)
  })
}

/* ---------- Running Now Projection ---------- */

export type RunningNowState = 'needs-you' | 'running' | 'paused' | 'done'

export interface RunningNowTaskItem {
  id: string
  kind: 'task' | 'session' | 'routine'
  targetId: string
  sessionId: string | null
  runId: string | null
  projectPath: string
  hostId: string | null
  title: string
  step: string
  done: number
  total: number
  state: RunningNowState
  updatedAt: number
  canCancel: boolean
  canPause: boolean
  canResume: boolean
}

const RUNNING_NOW_RANK: Record<RunningNowState, number> = {
  'needs-you': 0,
  running: 1,
  paused: 2,
  done: 3,
}

export function sortRunningNowTasks<
  T extends { state: RunningNowState; updatedAt: number; id: string },
>(tasks: readonly T[]): T[] {
  return [...tasks].sort(
    (a, b) =>
      RUNNING_NOW_RANK[a.state] - RUNNING_NOW_RANK[b.state] ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  )
}

function isRunningRoutineRun(run: RoutineRun | null | undefined): run is RoutineRun {
  return run != null && (run.status === 'starting' || run.status === 'running')
}

export interface RunningNowProjectionInput {
  tasks: Readonly<Record<string, TaskSummary>>
  sessionsById: Readonly<Record<string, SessionSummary>>
  /** Optional pre-filtered active/waiting/paused sessions to avoid scanning all sessions. */
  candidateSessions?: readonly SessionSummary[]
  routines?: Readonly<Record<string, RoutineView>>
  bots?: Readonly<Record<string, BotView>>
  requestsById?: Readonly<Record<string, BotRequest>>
  hostOfPath: (path: string) => string | null
  routineHostOf?: (routineId: string) => string | null
  sessionTitleOf: (summary: SessionSummary) => string
  labels: {
    waitingNeedsYou: string
    runningStep: string
    startingStep: string
    pausedStep: string
    waitingBgStep: string
    untitledRoutine: string
    /** The step of an idle session whose sub-sessions run, such as "2 sub-sessions running". */
    subSessionsRunning: (count: number) => string
  }
}

/**
 * Projects active workflow tasks, active top-level sessions, and active routines into the docked
 * Running Now popover list, with `needs-you` sorted first, then `running`, then `paused`.
 */
export function buildRunningNowTasks(input: RunningNowProjectionInput): RunningNowTaskItem[] {
  const { tasks, sessionsById, routines, bots, requestsById, hostOfPath, routineHostOf, labels } =
    input
  const out: RunningNowTaskItem[] = []
  const seenSessionIds = new Set<string>()

  // 1. Running workflow tasks (step sessions belong to the task, so don't duplicate them below).
  for (const task of Object.values(tasks)) {
    if (task.archivedAt !== null || task.status !== 'running') continue
    const steps = keptSteps(task)
    const done = steps.filter((s) => s.state === 'done').length
    const total = steps.length
    const front =
      steps.find((s) => s.state === 'needs_you' || s.state === 'running' || s.state === 'error') ??
      steps.find((s) => s.state !== 'done')
    const state: RunningNowState = task.error ? 'paused' : task.needsYou ? 'needs-you' : 'running'
    const step =
      state === 'needs-you'
        ? front?.name || labels.waitingNeedsYou
        : state === 'paused'
          ? front?.name || labels.pausedStep
          : front?.name || labels.runningStep
    for (const s of task.steps) {
      if (s.sessionId) seenSessionIds.add(s.sessionId)
    }
    out.push({
      id: `task:${task.id}`,
      kind: 'task',
      targetId: task.id,
      sessionId: front?.sessionId ?? null,
      runId: null,
      projectPath: task.projectPath,
      hostId: hostOfPath(task.projectPath),
      title: task.title,
      step,
      done,
      total,
      state,
      updatedAt: task.updatedAt,
      canCancel: state === 'running',
      canPause: false,
      canResume: false,
    })
  }

  // Track escalated bot_work sessions already represented by waiting bot_main chats.
  const waitingBotMainIds = new Set<string>()
  const escalatedWorkIds = new Set<string>()
  if (requestsById) {
    for (const req of Object.values(requestsById)) {
      if (!isBotRequestAwaitingApproval(req) || !req.sessionId) continue
      escalatedWorkIds.add(req.sessionId)
    }
  }
  const titleOf = (summary: SessionSummary): string => {
    const botPrefix =
      (summary.origin === 'bot_work' || summary.origin === 'bot_main') && summary.bot?.botId
        ? (bots?.[summary.bot.botId]?.name ?? summary.bot.botName ?? null)
        : null
    const baseTitle = input.sessionTitleOf(summary)
    return botPrefix && !baseTitle.startsWith(botPrefix) ? `${botPrefix} · ${baseTitle}` : baseTitle
  }
  const runningChildren = new Map<string, number>()
  const sessionCandidates = input.candidateSessions ?? Object.values(sessionsById)
  for (const summary of sessionCandidates) {
    if (summary.archivedAt !== null || summary.origin !== 'bot_main') continue
    if (userWaitingCount(summary) > 0) waitingBotMainIds.add(summary.id)
  }

  // 2. Active sessions (needs-you, actively running, starting, waiting background, or interrupted).
  for (const summary of sessionCandidates) {
    if (summary.archivedAt !== null || summary.prepared) continue
    if (summary.origin === 'subagent') continue
    if (summary.parentId && sessionsById[summary.parentId] && userWaitingCount(summary) === 0) {
      // Bot work, task steps and routine runs have rows of their own.
      if (
        summary.origin === 'user' &&
        !seenSessionIds.has(summary.id) &&
        (isActivelyRunning(summary) ||
          summary.status === 'starting' ||
          hasActiveBackgroundWork(summary))
      ) {
        runningChildren.set(summary.parentId, (runningChildren.get(summary.parentId) ?? 0) + 1)
      }
      continue
    }
    if (seenSessionIds.has(summary.id)) continue
    if (summary.origin === 'bot_main') {
      const bot = summary.bot?.botId ? bots?.[summary.bot.botId] : undefined
      if (bot && botChatOfSession(bot, summary.id)?.archived) continue
    }
    if (
      summary.origin === 'bot_work' &&
      escalatedWorkIds.has(summary.id) &&
      (summary.directPermissionCount ?? 0) === 0 &&
      waitingBotMainIds.size > 0
    ) {
      continue
    }

    const waiting = userWaitingCount(summary) > 0 || summary.status === 'awaiting_permission'
    if (summary.origin === 'bot_work' && !waiting) {
      const bot = summary.bot?.botId ? bots?.[summary.bot.botId] : undefined
      if (!isBotWorkProjectVisible(summary, bot)) continue
    }
    const running = isActivelyRunning(summary) || summary.status === 'starting'
    const bg = !running && !waiting && hasActiveBackgroundWork(summary)
    const paused = !waiting && !running && !bg && Boolean(summary.interrupted)
    if (!waiting && !running && !bg && !paused) continue

    seenSessionIds.add(summary.id)
    const state: RunningNowState = waiting ? 'needs-you' : running || bg ? 'running' : 'paused'
    const step = waiting
      ? labels.waitingNeedsYou
      : summary.status === 'starting'
        ? labels.startingStep
        : bg
          ? labels.waitingBgStep
          : paused
            ? labels.pausedStep
            : labels.runningStep

    out.push({
      id: `session:${summary.id}`,
      kind: 'session',
      targetId: summary.id,
      sessionId: summary.id,
      runId: null,
      projectPath: summary.projectPath,
      hostId: hostOfPath(summary.projectPath),
      title: titleOf(summary),
      step,
      done: 0,
      total: 0,
      state,
      updatedAt: summary.updatedAt,
      canCancel: false,
      canPause: running,
      canResume: paused,
    })
  }

  // 3. Running routines whose session isn't already represented above.
  if (routines) {
    for (const routine of Object.values(routines)) {
      const run = routine.activeRun
      if (!isRunningRoutineRun(run)) continue
      if (run.sessionId && seenSessionIds.has(run.sessionId)) continue
      if (run.sessionId) seenSessionIds.add(run.sessionId)
      const hostId =
        (routine.projectPath ? hostOfPath(routine.projectPath) : null) ??
        routineHostOf?.(routine.id) ??
        null
      out.push({
        id: `routine:${routine.id}:${run.id}`,
        kind: 'routine',
        targetId: routine.id,
        sessionId: run.sessionId ?? null,
        runId: run.id,
        projectPath: routine.projectPath ?? '',
        hostId,
        title: routine.name.trim() || labels.untitledRoutine,
        step: run.status === 'starting' ? labels.startingStep : labels.runningStep,
        done: 0,
        total: 0,
        state: 'running',
        updatedAt: Math.max(run.startedAt ?? 0, routine.updatedAt),
        canCancel: false,
        canPause: true,
        canResume: false,
      })
    }
  }

  // 4. Idle sessions whose sub-sessions run, which would otherwise show nowhere in the list.
  for (const [parentId, count] of runningChildren) {
    const parent = sessionsById[parentId]
    if (!parent || seenSessionIds.has(parentId)) continue
    if (parent.archivedAt !== null || parent.prepared || parent.origin === 'subagent') continue
    const bot = parent.bot?.botId ? bots?.[parent.bot.botId] : undefined
    if (parent.origin === 'bot_main' && bot && botChatOfSession(bot, parentId)?.archived) continue
    if (parent.origin === 'bot_work' && !isBotWorkProjectVisible(parent, bot)) continue
    out.push({
      id: `session:${parentId}`,
      kind: 'session',
      targetId: parentId,
      sessionId: parentId,
      runId: null,
      projectPath: parent.projectPath,
      hostId: hostOfPath(parent.projectPath),
      title: titleOf(parent),
      step: labels.subSessionsRunning(count),
      done: 0,
      total: 0,
      state: 'running',
      updatedAt: parent.updatedAt,
      canCancel: false,
      canPause: false,
      canResume: false,
    })
  }

  return sortRunningNowTasks(out)
}

/* ---------- Task Panel Status Rule ---------- */

export type HomeTaskPanelStatus = 'waiting' | 'running' | 'paused' | 'done'

/**
 * Resolves the Right Task Panel status for the selected item:
 * - `'waiting'` ("Waiting on you") ONLY when the selected item is blocking.
 * - Otherwise the real underlying task/session status (`running` / `paused` / `done`).
 */
export function resolveTaskPanelStatus(input: {
  selectedBlocking: boolean
  taskStatus?: TaskStatus | null
  taskError?: boolean
  sessionStatus?: SessionSummary['status'] | null
  sessionInterrupted?: boolean
  sessionWaitingBg?: boolean
  itemDone?: boolean
}): HomeTaskPanelStatus {
  if (input.selectedBlocking) return 'waiting'
  if (input.taskStatus) {
    if (input.taskStatus === 'running') return input.taskError ? 'paused' : 'running'
    if (input.taskStatus === 'done') return 'done'
    return 'paused'
  }
  if (input.sessionStatus) {
    if (
      input.sessionStatus === 'running' ||
      input.sessionStatus === 'starting' ||
      input.sessionWaitingBg
    ) {
      return 'running'
    }
    if (input.sessionStatus === 'failed' || input.sessionInterrupted) return 'paused'
    return 'done'
  }
  return input.itemDone ? 'done' : 'running'
}

/* ---------- Keyboard Shortcut Resolution ---------- */

export type HomeKeyAction =
  | { type: 'undo' }
  | { type: 'toggle-enlarge' }
  | { type: 'close-enlarge' }
  | { type: 'toggle-drawer' }
  | { type: 'close-drawer' }
  | { type: 'primary' }
  | { type: 'move'; delta: 1 | -1 }
  | { type: 'pick-option'; index: number }
  | { type: 'later' }
  | { type: 'focus-reply' }
  | { type: 'open-session' }
  | { type: 'clear-batch' }
  | { type: 'decline' }
  | { type: 'blur-reply' }

export interface HomeKeyInput {
  key: string
  mod: boolean
  shift: boolean
  alt: boolean
  meta: boolean
  ctrl: boolean
  isComposing: boolean
  typing: boolean
  inReplyInput: boolean
  onInteractiveControl: boolean
  tab: HomeTab | OverviewTab
  hasSelected: boolean
  hasUndoHold: boolean
  isEnlarged: boolean
  canEnlarge: boolean
  drawerOpen?: boolean
  isBatching: boolean
  hasOptions: boolean
  isSentAnimation: boolean
}

/**
 * Pure keyboard shortcut resolver for the Overview workbench.
 * Handles: J/K (Up/Down), 1-4, Enter / Mod+Enter, L, R or /, E, F, I, layered Esc, Mod+Z.
 */
export function resolveHomeKeyAction(input: HomeKeyInput): HomeKeyAction | null {
  if (input.isComposing) return null
  const lower = input.key.length === 1 ? input.key.toLowerCase() : input.key
  const isReviewTab = input.tab === 'open' || input.tab === 'review'

  // Cmd/Ctrl+Z: undo during the 1.2s hold window.
  if (
    input.hasUndoHold &&
    !input.typing &&
    input.mod &&
    !input.shift &&
    !input.alt &&
    lower === 'z'
  ) {
    return { type: 'undo' }
  }

  // Layered Escape closing: fullscreen compare -> blur reply -> context drawer -> clear batch -> decline.
  if (input.key === 'Escape') {
    if (input.isEnlarged) return { type: 'close-enlarge' }
    if (input.typing) return { type: 'blur-reply' }
    if (input.drawerOpen) return { type: 'close-drawer' }
    if (isReviewTab && input.isBatching) return { type: 'clear-batch' }
    if (isReviewTab && input.hasSelected && !input.isSentAnimation) {
      return { type: 'decline' }
    }
    return null
  }

  // Mod+Enter submits from anywhere (including the reply input or batch mode).
  if (input.key === 'Enter' && input.mod && !input.alt && !input.isSentAnimation) {
    if (isReviewTab && input.isBatching) return { type: 'primary' }
    if (isReviewTab && input.hasSelected && !input.isEnlarged) return { type: 'primary' }
    return null
  }

  // Plain Enter inside the reply input (without Shift) sends the answer.
  if (
    isReviewTab &&
    input.typing &&
    input.inReplyInput &&
    input.key === 'Enter' &&
    !input.shift &&
    !input.meta &&
    !input.ctrl &&
    !input.alt &&
    !input.isSentAnimation
  ) {
    return { type: 'primary' }
  }

  if (input.typing || input.meta || input.ctrl || input.alt) return null

  // Non-review views (Panorama and Resolved/done) do not bind review desk shortcuts so native
  // keyboard scrolling works and hidden Review items are never mutated or navigated to.
  if (!isReviewTab) return null

  // F: toggle enlarge visual decision/pick comparison.
  if (lower === 'f') {
    if (input.isEnlarged) return { type: 'toggle-enlarge' }
    if (isReviewTab && !input.isBatching && !input.hasUndoHold && input.canEnlarge) {
      return { type: 'toggle-enlarge' }
    }
    return null
  }

  // While enlarged, other shortcuts belong to the enlarged comparison card.
  if (input.isEnlarged) {
    return null
  }

  // I: toggle on-demand right context preview drawer on the review desk.
  if (lower === 'i') {
    if (isReviewTab && input.hasSelected && !input.isSentAnimation && !input.isBatching) {
      return { type: 'toggle-drawer' }
    }
    return null
  }

  // J / K / ArrowDown / ArrowUp: navigate items.
  if (lower === 'j' || input.key === 'ArrowDown') {
    return input.isSentAnimation ? null : { type: 'move', delta: 1 }
  }
  if (lower === 'k' || input.key === 'ArrowUp') {
    return input.isSentAnimation ? null : { type: 'move', delta: -1 }
  }

  // E: open selected item's session / task.
  if (lower === 'e' && input.hasSelected) {
    return { type: 'open-session' }
  }

  if (!isReviewTab || !input.hasSelected || input.isSentAnimation) return null

  // 1-4: pick an option.
  if (/^[1-4]$/.test(input.key) && input.hasOptions) {
    return { type: 'pick-option', index: Number(input.key) - 1 }
  }

  // L: Later.
  if (lower === 'l') {
    return { type: 'later' }
  }

  // R or /: focus reply input.
  if (lower === 'r' || input.key === '/') {
    return { type: 'focus-reply' }
  }

  // Enter: trigger primary action (when not focused on a separate button/link/tab).
  if (input.key === 'Enter' && !input.onInteractiveControl) {
    return { type: 'primary' }
  }

  return null
}

/* ---------- Overview Stage 2 Shared Contracts: Bot Deliveries, 3-Tier Grouping, Default Tab ---------- */

export type OverviewTab = 'review' | 'panorama' | 'done'

/** Host filter sentinel for filtering Overview strictly to the local computer (`hostId === null`). */
export const OVERVIEW_THIS_COMPUTER = 'this-computer'

/** Whether an item on `itemHostId` (`null` = local host) passes Overview's host scope filter. */
export function matchesOverviewHostFilter(
  itemHostId: string | null,
  hostFilter: string | null,
): boolean {
  if (hostFilter === null) return true
  if (hostFilter === OVERVIEW_THIS_COMPUTER) return itemHostId === null
  return itemHostId === hostFilter
}

/**
 * Translates Overview's host filter (`null` = all computers, `'this-computer'` = local computer,
 * or a remote host id) into the scoped `hostId` option expected by multi-host store actions:
 * `undefined` for all hosts, `null` for the local host only, or a remote host id string.
 */
export function overviewHostFilterTarget(hostFilter: string | null): string | null | undefined {
  if (hostFilter === null) return undefined
  if (hostFilter === OVERVIEW_THIS_COMPUTER) return null
  return hostFilter
}

/**
 * Resolves the target host ids (`null` = local host, `string` = online remote host id) that an
 * Overview manual refresh should query under `hostFilter`.
 */
export function resolveOverviewRefreshHosts(
  hostFilter: string | null,
  remoteHosts: readonly { id: string; online: boolean }[],
): Array<string | null> {
  const targets: Array<string | null> = []
  if (matchesOverviewHostFilter(null, hostFilter)) {
    targets.push(null)
  }
  for (const remote of remoteHosts) {
    if (!remote.online) continue
    if (matchesOverviewHostFilter(remote.id, hostFilter)) {
      targets.push(remote.id)
    }
  }
  return targets
}

/** Result of loading a single Overview data source on one host. */
export type OverviewLoadResult = { ok: true } | { ok: false; error: string }

/** Data sources refreshed together by Overview's manual refresh action. */
export type OverviewRefreshSource = 'agentInbox' | 'routines' | 'bots'

/** Settled outcome of refreshing one `(hostId, source)` pair. */
export interface OverviewRefreshCheck {
  hostId: string | null
  source: OverviewRefreshSource
  result: OverviewLoadResult
}

/** Aggregated refresh failures for a single host (`null` = local host). */
export interface OverviewHostRefreshFailure {
  hostId: string | null
  sources: OverviewRefreshSource[]
  errors: string[]
}

/** Overall outcome of an Overview manual refresh across target hosts. */
export type OverviewRefreshStatus = 'ok' | 'partial' | 'failed'

export interface OverviewRefreshSummary {
  status: OverviewRefreshStatus
  totalHosts: number
  succeededHosts: Array<string | null>
  failedHosts: OverviewHostRefreshFailure[]
  totalChecks: number
  succeededChecks: number
  failedChecks: number
}

export interface OverviewRefreshLoaders {
  loadAgentInbox(hostId: string | null): Promise<OverviewLoadResult>
  loadRoutines(hostId: string | null): Promise<OverviewLoadResult>
  loadBots(hostId: string | null): Promise<OverviewLoadResult>
}

/** Error thrown inside `useRefresh().run()` when Overview refresh fails partially or completely. */
export class OverviewRefreshError extends Error {
  readonly summary: OverviewRefreshSummary

  constructor(summary: OverviewRefreshSummary) {
    super(`Overview refresh ${summary.status}`)
    this.name = 'OverviewRefreshError'
    this.summary = summary
  }
}

/**
 * Aggregates per-(host, source) load outcomes from an Overview manual refresh into `'ok'`,
 * `'partial'`, or `'failed'`, preserving host order and deduplicating per-host error messages.
 */
export function summarizeOverviewRefresh(
  checks: readonly OverviewRefreshCheck[],
): OverviewRefreshSummary {
  const perHost = new Map<string | null, { sources: OverviewRefreshSource[]; errors: string[] }>()
  let succeededChecks = 0
  let failedChecks = 0

  for (const check of checks) {
    let record = perHost.get(check.hostId)
    if (!record) {
      record = { sources: [], errors: [] }
      perHost.set(check.hostId, record)
    }
    if (check.result.ok) {
      succeededChecks += 1
      continue
    }
    failedChecks += 1
    if (!record.sources.includes(check.source)) {
      record.sources.push(check.source)
    }
    const message = check.result.error.trim()
    if (message && !record.errors.includes(message)) {
      record.errors.push(message)
    }
  }

  const succeededHosts: Array<string | null> = []
  const failedHosts: OverviewHostRefreshFailure[] = []
  for (const [hostId, record] of perHost) {
    if (record.sources.length === 0) {
      succeededHosts.push(hostId)
    } else {
      failedHosts.push({
        hostId,
        sources: record.sources,
        errors: record.errors,
      })
    }
  }

  const totalChecks = succeededChecks + failedChecks
  const status: OverviewRefreshStatus =
    totalChecks === 0
      ? 'failed'
      : failedChecks === 0
        ? 'ok'
        : succeededChecks === 0
          ? 'failed'
          : 'partial'

  return {
    status,
    totalHosts: perHost.size,
    succeededHosts,
    failedHosts,
    totalChecks,
    succeededChecks,
    failedChecks,
  }
}

/**
 * Refreshes Agent Inbox, Routines, and Bots across every host in `targetHosts` and aggregates
 * both structured `{ ok: false }` store results and unexpected rejections.
 */
export async function refreshOverviewHosts(
  targetHosts: readonly (string | null)[],
  loaders: OverviewRefreshLoaders,
  formatError: (error: unknown) => string = (error) =>
    error instanceof Error ? error.message : String(error),
): Promise<OverviewRefreshSummary> {
  if (targetHosts.length === 0) {
    return summarizeOverviewRefresh([])
  }
  const tasks: Array<{
    hostId: string | null
    source: OverviewRefreshSource
    promise: Promise<OverviewLoadResult>
  }> = []
  for (const hostId of targetHosts) {
    tasks.push(
      { hostId, source: 'agentInbox', promise: loaders.loadAgentInbox(hostId) },
      { hostId, source: 'routines', promise: loaders.loadRoutines(hostId) },
      { hostId, source: 'bots', promise: loaders.loadBots(hostId) },
    )
  }
  const settled = await Promise.allSettled(tasks.map((task) => task.promise))
  const checks: OverviewRefreshCheck[] = settled.map((outcome, index) => {
    const task = tasks[index]!
    const result: OverviewLoadResult =
      outcome.status === 'fulfilled'
        ? outcome.value
        : { ok: false, error: formatError(outcome.reason) }
    return { hostId: task.hostId, source: task.source, result }
  })
  return summarizeOverviewRefresh(checks)
}

export interface OverviewSignInAgent<T = { id: string }> {
  hostId: string | null
  agent: T
}

/**
 * Collects active agents requiring sign-in across hosts matching Overview's host scope filter.
 * Respects local sidebar sign-in dismissals only for the local host (`null`) and skips offline
 * remote hosts.
 */
export function selectOverviewSignInAgents<
  T extends { id: string; registered?: boolean; disabled?: boolean; signIn?: string },
>(input: {
  hostFilter: string | null
  hosts: readonly { hostId: string | null; online?: boolean; agents: readonly T[] }[]
  dismissedLocalAgentIds?: readonly string[]
}): OverviewSignInAgent<T>[] {
  const dismissed = new Set(input.dismissedLocalAgentIds ?? [])
  const out: OverviewSignInAgent<T>[] = []
  for (const host of input.hosts) {
    if (!matchesOverviewHostFilter(host.hostId, input.hostFilter)) continue
    if (host.hostId !== null && host.online === false) continue
    for (const agent of host.agents) {
      if (agent.registered === false || agent.disabled) continue
      if (agent.signIn !== 'required') continue
      if (host.hostId === null && dismissed.has(agent.id)) continue
      out.push({ hostId: host.hostId, agent })
    }
  }
  return out
}

/**
 * Resolves the smart default landing tab when opening Overview:
 * - `'review'` whenever there is at least one open review item needing attention;
 * - `'panorama'` when the review queue is clear (`<= 0`).
 */
export function resolveDefaultOverviewTab(openReviewCount: number): 'review' | 'panorama' {
  return Number.isFinite(openReviewCount) && openReviewCount > 0 ? 'review' : 'panorama'
}

/**
 * Whether a Bot worktree request is waiting on the user to decide how to deliver its changes
 * (Merge / Push & PR / Discard / Continue). Archived, superseded, non-delivered, empty, already
 * merged/discarded/cleaned, or completed auto-rule deliveries return `false`.
 */
export function isPendingBotWorktreeDelivery(
  request:
    Pick<BotRequest, 'status' | 'archivedAt' | 'supersededBy' | 'delivery'> | null | undefined,
): boolean {
  if (!request) return false
  if (request.archivedAt !== null || Boolean(request.supersededBy)) return false
  if (request.status !== 'delivered') return false
  return isBotDeliveryPendingDecision(request.delivery)
}

/**
 * Whether a Bot request belongs in Overview's Recent deliveries: delivered, decided, and not thrown
 * away, since a discarded change delivered nothing.
 */
export function isRecentBotDelivery(
  request: Pick<BotRequest, 'status' | 'archivedAt' | 'supersededBy' | 'delivery'>,
): boolean {
  if (request.archivedAt !== null || request.status !== 'delivered') return false
  return request.delivery?.choice !== 'discard' && !isPendingBotWorktreeDelivery(request)
}

/**
 * The work sessions whose change was only ever discarded, so that a pull request one of them
 * opened is left out of Recent deliveries too. A session that also delivered something else stays.
 */
export function discardedDeliverySessions(
  requests: Iterable<Pick<BotRequest, 'status' | 'sessionId' | 'delivery'>>,
): Set<string> {
  const discarded = new Set<string>()
  const kept = new Set<string>()
  for (const { status, sessionId, delivery } of requests) {
    if (!sessionId || status !== 'delivered' || !delivery) continue
    if (delivery.choice === 'discard') discarded.add(sessionId)
    else kept.add(sessionId)
  }
  for (const id of kept) discarded.delete(id)
  return discarded
}

/**
 * Selects pending Bot worktree delivery requests ordered newest-first by delivery report time.
 */
export function selectPendingBotWorktreeDeliveries<
  T extends Pick<
    BotRequest,
    'id' | 'status' | 'archivedAt' | 'supersededBy' | 'delivery' | 'endedAt' | 'updatedAt'
  >,
>(requests: Iterable<T>): T[] {
  const pending: T[] = []
  for (const request of requests) {
    if (isPendingBotWorktreeDelivery(request)) pending.push(request)
  }
  return pending.sort((a, b) => {
    const aAt = a.delivery?.reportedAt ?? a.endedAt ?? a.updatedAt
    const bAt = b.delivery?.reportedAt ?? b.endedAt ?? b.updatedAt
    return bAt - aAt || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
  })
}

/**
 * Three-tier decision grouping for Overview's Review queue:
 * - `'blocking'`: actively blocks an agent turn or workflow step (strictly matches sidebar badge).
 * - `'delivery'`: non-blocking deliverable review, hand-off, default choice, or pending Bot worktree delivery.
 * - `'failure'`: unattended task failure awaiting recovery or dismissal.
 */
export const OVERVIEW_DECISION_GROUPS = ['blocking', 'delivery', 'failure'] as const
export type OverviewDecisionGroup = (typeof OVERVIEW_DECISION_GROUPS)[number]

export type OverviewDecisionSource =
  | { source: 'blocking' }
  | { source: 'bot_delivery' }
  | { source: 'inbox'; kind: AgentInboxKind }
  | { source: 'failure' }

/** Classifies an Overview review item into one of the three decision tiers. */
export function classifyOverviewDecisionGroup(item: OverviewDecisionSource): OverviewDecisionGroup {
  switch (item.source) {
    case 'blocking':
      return 'blocking'
    case 'bot_delivery':
      return 'delivery'
    case 'failure':
      return 'failure'
    case 'inbox':
      return item.kind === 'failed' ? 'failure' : 'delivery'
  }
}

export interface OverviewDecisionGroups<T> {
  blocking: T[]
  delivery: T[]
  failure: T[]
  counts: {
    /** Strictly counts only `'blocking'` items; never inflated by deliveries or failures. */
    blocking: number
    delivery: number
    failure: number
    total: number
  }
}

/**
 * Partitions Overview review items into the three decision tiers (`blocking`, `delivery`,
 * `failure`) while preserving relative order inside each tier.
 */
export function groupOverviewDecisions<T>(
  items: readonly T[],
  classify: (item: T) => OverviewDecisionGroup,
): OverviewDecisionGroups<T> {
  const blocking: T[] = []
  const delivery: T[] = []
  const failure: T[] = []
  for (const item of items) {
    const group = classify(item)
    if (group === 'blocking') blocking.push(item)
    else if (group === 'delivery') delivery.push(item)
    else failure.push(item)
  }
  return {
    blocking,
    delivery,
    failure,
    counts: {
      blocking: blocking.length,
      delivery: delivery.length,
      failure: failure.length,
      total: blocking.length + delivery.length + failure.length,
    },
  }
}

/* ---------- Overview Blocking Answer Undo Settlement ---------- */

/** A single session target that an Overview undo notice needs to reach. */
export interface OverviewUndoTarget {
  sessionId: string
  sessionTitle: string
  hostId: string | null
}

/** A session that failed to receive an Overview undo notice. */
export interface OverviewUndoFailure {
  target: OverviewUndoTarget
  error: string
}

/** Overall outcome of sending an Overview undo notice across target sessions. */
export type OverviewUndoStatus = 'ok' | 'partial' | 'failed'

/** Settled summary of one Overview undo attempt across deduplicated target sessions. */
export interface OverviewUndoSummary {
  status: OverviewUndoStatus
  total: number
  succeeded: OverviewUndoTarget[]
  failed: OverviewUndoFailure[]
  /** Failed targets ready to be retained for a follow-up retry. */
  remainingTargets: OverviewUndoTarget[]
}

/** Retained failure state on an Overview undo hold after a partial or failed undo attempt. */
export interface OverviewUndoHoldFailure {
  status: 'partial' | 'failed'
  failed: OverviewUndoFailure[]
  /** Number of unique sessions from this hold that have been notified across attempts. */
  notifiedCount: number
  /** Total unique sessions originally targeted by this hold. */
  totalCount: number
}

/** Minimal hold shape needed to transition an Overview undo hold after an attempt settles. */
export interface OverviewUndoableHold {
  targets: OverviewUndoTarget[]
  /** Original number of unique sessions in the hold before any partial retries. */
  initialTargetCount?: number
  /** Sessions already notified on earlier partial attempts (never retried again). */
  notifiedSessionIds?: string[]
  /** Present when the last undo attempt failed for one or more sessions. */
  undoFailure?: OverviewUndoHoldFailure | null
}

/** Deduplicates undo targets by `sessionId` while preserving first-seen order. */
export function dedupeOverviewUndoTargets(
  targets: readonly OverviewUndoTarget[],
): OverviewUndoTarget[] {
  const seen = new Set<string>()
  const unique: OverviewUndoTarget[] = []
  for (const target of targets) {
    if (seen.has(target.sessionId)) continue
    seen.add(target.sessionId)
    unique.push(target)
  }
  return unique
}

/**
 * Sends an Overview undo notice to every unique session in `targets` and aggregates the settled
 * results into `'ok'`, `'partial'`, or `'failed'`.
 *
 * - `'ok'`: every target session succeeded (and at least one target was provided).
 * - `'partial'`: at least one target succeeded and at least one failed; `remainingTargets` holds
 *   only the failed targets so retrying never re-notifies sessions that already succeeded.
 * - `'failed'`: no target succeeded (including when `targets` is empty).
 */
export async function undoOverviewSessions(
  targets: readonly OverviewUndoTarget[],
  sendPrompt: (sessionId: string) => Promise<unknown>,
  formatError: (error: unknown) => string = (error) =>
    error instanceof Error ? error.message : String(error),
): Promise<OverviewUndoSummary> {
  const uniqueTargets = dedupeOverviewUndoTargets(targets)
  if (uniqueTargets.length === 0) {
    return {
      status: 'failed',
      total: 0,
      succeeded: [],
      failed: [],
      remainingTargets: [],
    }
  }

  const settled = await Promise.allSettled(
    uniqueTargets.map((target) => {
      try {
        return Promise.resolve(sendPrompt(target.sessionId))
      } catch (error) {
        return Promise.reject(error)
      }
    }),
  )

  const succeeded: OverviewUndoTarget[] = []
  const failed: OverviewUndoFailure[] = []
  const remainingTargets: OverviewUndoTarget[] = []

  settled.forEach((outcome, index) => {
    const target = uniqueTargets[index]!
    if (outcome.status === 'fulfilled') {
      succeeded.push(target)
      return
    }
    failed.push({ target, error: formatError(outcome.reason).trim() })
    remainingTargets.push(target)
  })

  const status: OverviewUndoStatus =
    failed.length === 0 ? 'ok' : succeeded.length === 0 ? 'failed' : 'partial'

  return {
    status,
    total: uniqueTargets.length,
    succeeded,
    failed,
    remainingTargets,
  }
}

/**
 * Computes the next hold state after an Overview undo attempt settles:
 * - Returns `null` when every remaining session succeeded (or no retryable sessions remain),
 *   signaling the caller to clear the undo entry.
 * - Returns an updated hold containing only the failed sessions and their failure metadata when
 *   one or more sessions still need to be retried.
 */
export function applyOverviewUndoResult<T extends OverviewUndoableHold>(
  hold: T,
  summary: OverviewUndoSummary,
):
  | (T & {
      initialTargetCount: number
      notifiedSessionIds: string[]
      undoFailure: OverviewUndoHoldFailure
    })
  | null {
  if (summary.status === 'ok' || summary.remainingTargets.length === 0) {
    return null
  }
  const notifiedSet = new Set(hold.notifiedSessionIds ?? [])
  for (const target of summary.succeeded) {
    notifiedSet.add(target.sessionId)
  }
  const notifiedSessionIds = [...notifiedSet]
  const totalCount =
    hold.initialTargetCount ??
    Math.max(
      dedupeOverviewUndoTargets(hold.targets).length,
      notifiedSessionIds.length + summary.remainingTargets.length,
    )
  const overallStatus: 'partial' | 'failed' = notifiedSessionIds.length > 0 ? 'partial' : 'failed'

  return {
    ...hold,
    targets: summary.remainingTargets,
    initialTargetCount: totalCount,
    notifiedSessionIds,
    undoFailure: {
      status: overallStatus,
      failed: summary.failed,
      notifiedCount: notifiedSessionIds.length,
      totalCount,
    },
  }
}

/**
 * Formats failed undo targets for toast descriptions and retained undo banners:
 * - Single failed target with a non-empty error: `<target><separator><error>`
 * - Single failed target without error, or multiple failed targets: `<target1><separator><target2>...`
 */
export function formatOverviewUndoFailures(
  failed: readonly OverviewUndoFailure[],
  formatTarget: (target: OverviewUndoTarget) => string,
  separator = ', ',
): string {
  if (failed.length === 0) return ''
  if (failed.length === 1) {
    const only = failed[0]!
    const label = formatTarget(only.target)
    const error = only.error.trim()
    return error ? `${label}${separator}${error}` : label
  }
  return failed.map((entry) => formatTarget(entry.target)).join(separator)
}
