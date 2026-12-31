// Cross-session and cross-host dispatch in the agent host: finds paired hosts and their projects,
// starts and messages sessions there, and keeps a persisted ledger that drives completion reports.

import type { BotToolSet } from '@shared/bot-tools'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentOptions,
  AgentStatus,
  KettuRole,
  Project,
  RemoteDelegationRecordParams,
  SessionSummary,
} from '@shared/agent-host'
import { harnessOf, isExternalAgent, type AgentId } from '@shared/agents'
import { countHostWorkingSessions, type BotWorkVisibility } from '@shared/bots'
import {
  ACTIVE_DISPATCH_STATUSES,
  resolveToolAgentStatus,
  summarizeReportPendingWork,
  toHostTargetProject,
  type HostBridgeAnswer,
  type HostBridgeCall,
  type HostBridgeCreateSessionParams,
  type HostBridgeEvent,
  type HostBridgeRef,
  type HostBridgeTarget,
  type HostTargetAgent,
  type RemoteAgentCatalog,
  type RemoteDispatchParams,
  type RemoteDispatchResult,
  type RemoteHistoryTurn,
  type RemoteSessionInspect,
  type RemoteStoppedSession,
  type RemoteToolDelivery,
  type RemoteToolMarkReadResult,
  type RemoteToolStopResult,
  type RemoteToolSwitchAgentResult,
  type RemoteToolUnarchiveResult,
  type ReportPendingWork,
} from '@shared/host-dispatch'
import { hostStateText, seenHost, staleHost } from '@shared/host-reach'
import type { ModeRank, WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { mayHaveArrived } from '@shared/pending-send'
import { formatPortErrorMessage, type PortErrorCode } from '@shared/port-rpc'
import type { SessionEndedFailure, SessionFailureReason } from '@shared/session-failure'
import type { FromBot, FromSession, SessionStatus, StopReason, UserContent } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import { HostError, invalidParams } from './errors'
import { isAbsolutePath, samePath } from './paths'
import { classifyRemoteSessionFailure } from './session-failure'
import { isRanked, normalizeModeAlias } from './started-mode'
import type { CliSessionEvent } from './cli-agents'
import { writeFileAtomic, type LogFn } from './storage'
import {
  activeTurnDispatchGroup,
  assignDispatchQueueOrder,
  awaitingIdleDispatches,
  maybeRearmDispatchAwaitingIdle,
  orderedTurnDispatches,
  prunePersistedDispatches,
  RemoteIdleCoordinator,
  supersedeAwaitingIdleForOrigin,
} from './sessions/remote-idle-reports'
import { hostsUnanswered, requireReachable, wakeStandbyTarget } from './unreachable-host'

const LEDGER_VERSION = 1
const MAX_KEPT_DISPATCHES = 200
const MAX_PREVIEW_CHARS = 200
const MAX_SUMMARY_CHARS = 320
const MAX_ERROR_CHARS = 320
/** A dispatch that started its session, and the follow-ups to it, whose ids add a round. */
const STARTED_ID_PREFIX = 'rdisp-'

/** One cross-host dispatch in the ledger the host persists. */
export interface PersistedRemoteDispatch {
  id: string
  kind: 'agent' | 'manual'
  originSessionId: string
  targetHostId: string
  targetHostName: string
  targetHostPlatform?: Platform
  targetSessionId: string
  targetProjectPath: string | null
  targetProjectName: string | null
  targetAgentId: AgentId
  targetAgentName: string
  targetTitle: string
  report: boolean
  startedAt: number
  sawActive: boolean
  /** Target's last turn end before the dispatch, to tell a new turn of an existing session. */
  baseLastTurnAt: number | null
  /** Execution order among unsettled dispatches targeting the same remote session. */
  queueOrder?: number
  /** Head dispatch id whose running turn absorbed this steered follow-up. */
  steeredIntoDispatchId?: string
  /** True for an interrupted dispatch until the cancelled prior turn snapshot passes. */
  skipPriorCancel?: boolean
  /** Interrupted turn start timestamp, to detect a new turn if the cancel snapshot was dropped. */
  baseTurnStartedAt?: number | null
  settled: boolean
  settledAt?: number
  /** True after a "not idle" report was delivered and one final idle/terminal report is owed. */
  awaitingIdle?: boolean
  status: SessionStatus
  round: number
  /** Whether someone else's text set off the turn that sent it; absent before 0.1.97. */
  outside?: boolean
}

interface PersistedLedgerFile {
  version: number
  dispatches: PersistedRemoteDispatch[]
}

export interface SessionDispatcherDeps {
  userDataPath: string
  platform: Platform
  hostId(): string
  hostName(): string
  /** The skills and servers of the Bot a session belongs to, null for an ordinary one. */
  toolsOf?(sessionId: string): BotToolSet | null
  projects(): readonly Project[]
  /** Optional scanned project list (ensures local multi-repo discovery before first list_targets). */
  projectsScanned?(): Promise<readonly Project[]>
  agents(): readonly AgentStatus[]
  localWorkingSessions(): number
  agentOptions?(agentId: AgentId): AgentOptions | null
  roles?(): Promise<KettuRole[]>
  /** Main's cross-host bridge; absent without a daemon, leaving only the local host. */
  bridge?(call: HostBridgeCall): Promise<HostBridgeAnswer>
  /** Tells main whether remote host and session events must keep being forwarded here. */
  onEventsNeeded?(needed: boolean): void
  sessionTitle(sessionId: string): string
  /** Whether someone else's text set off the session's turn, which what it sends keeps. */
  turnFromOutside?(sessionId: string): boolean
  /** Records a dispatch's started or report card in the local origin session. */
  recordDelegation(params: RemoteDelegationRecordParams): Promise<{ entryId: string }>
  /** Delivers a remote completion or failure report to the local origin session, waking it. */
  deliverRemoteReport(params: {
    originSessionId: string
    targetHostId: string
    targetHostName: string
    targetSessionId: string
    targetTitle: string
    targetAgentName: string
    stopReason: StopReason | null
    round: number
    failureReason?: SessionFailureReason
    retryAt?: number
    pendingWork?: ReportPendingWork | null
    /** The report counts as someone else's text, as the turn it reports on did. */
    outside?: boolean
  }): Promise<void>
  /** Creates a local session, for a manual delegation to another local project. */
  createLocalSession(params: {
    agentId: AgentId
    projectPath: string | null
    options?: Record<string, string | boolean>
    prompt: UserContent[]
    worktree?: { base: string; branch?: string }
    title?: string
    language?: string
    from?: FromSession
    requestId?: string
  }): Promise<SessionSummary>
  log: LogFn
  now?(): number
}

function clampLine(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cutText(cleaned, maxChars - 1).trimEnd()}…`
}

function localAgentStatus(status: AgentStatus): HostTargetAgent['status'] | null {
  return resolveToolAgentStatus(status)
}

function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

function isLocalHostRef(value: string | null | undefined, localName: string): boolean {
  if (value === undefined || value === null) return true
  const norm = value.trim().toLowerCase()
  if (norm === '' || norm === 'local' || norm === 'self' || norm === 'this') return true
  return localName.trim() !== '' && norm === localName.trim().toLowerCase()
}

function dispatchRootId(id: string): string {
  return id.replace(/(?:-r\d+)+$/, '') || id
}

function normalizedDispatchRound(round: number): number {
  return Number.isFinite(round) && round >= 1 ? Math.floor(round) : 1
}

function maxTimestamp(...values: (number | null | undefined)[]): number | null {
  let max: number | null = null
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      max = max === null ? value : Math.max(max, value)
    }
  }
  return max
}

export class SessionDispatcher {
  private readonly now: () => number
  private readonly ledgerFile: string
  private readonly dispatches = new Map<string, PersistedRemoteDispatch>()
  /** Short-lived cache of recent remote summaries to avoid create/send vs session_update races. */
  private readonly recentSummaries = new Map<
    string,
    {
      summary: SessionSummary
      at: number
      seq: number
      lastActiveSeq: number
      lastCancelledSeq: number
      lastCancelledEndedAt: number | null
    }
  >()
  /** High-water settled summary seq and turn timestamp per remote session. */
  private readonly lastSettledSummary = new Map<
    string,
    { seq: number; turnEndedAt: number | null }
  >()
  /** Monotonic sequence for cached summaries so pre-send cache entries cannot settle new dispatches. */
  private summarySeq = 0
  /** In-flight create/send calls that need bridge events enabled before their bridge ack returns. */
  private pendingDispatches = 0
  /** In-flight `stopRemoteSession` guards keyed by `${originSessionId ?? '*'}\0${hostId}\0${sessionId}`. */
  private readonly stoppingRemote = new Map<string, number>()
  private readonly idleWatch: RemoteIdleCoordinator
  /** Last known paired remote hosts, kept as stale while the bridge does not answer. */
  private remoteTargetsCache: HostBridgeTarget[] = []
  private remoteTargetsInFlight: Promise<HostBridgeTarget[]> | null = null
  /** Whether the last question about the paired hosts got no answer, so some may be missing. */
  targetsUnanswered = false
  /** It got none because macOS paused the app. */
  appPaused = false
  private loaded = false
  private eventsNeeded = false
  private readonly sessionEventListeners = new Set<(event: CliSessionEvent) => void>()
  private saveChain: Promise<void> = Promise.resolve()

  /** Subscribes to live remote session/host updates (keeps bridge event forwarding active). */
  subscribeSessionEvents(listener: (event: CliSessionEvent) => void): () => void {
    this.sessionEventListeners.add(listener)
    this.syncEventsNeeded()
    return () => {
      this.sessionEventListeners.delete(listener)
      this.syncEventsNeeded()
    }
  }

  private emitSessionEvent(event: CliSessionEvent): void {
    for (const listener of [...this.sessionEventListeners]) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber failures from dispatcher state updates.
      }
    }
  }

  /** Marks what a session sends to another computer when someone else's text set off its turn. */
  private outsideMark(sessionId: string): { outside?: true } {
    return this.deps.turnFromOutside?.(sessionId) ? { outside: true } : {}
  }

  private summaryCacheKey(hostId: string, sessionId: string): string {
    return `${hostId}\0${sessionId}`
  }

  private stoppingRemoteKey(
    originSessionId: string | null,
    hostId: string,
    sessionId: string,
  ): string {
    return `${originSessionId ?? '*'}\0${hostId}\0${sessionId}`
  }

  private isStoppingRemote(originSessionId: string, hostId: string, sessionId: string): boolean {
    return (
      (this.stoppingRemote.get(this.stoppingRemoteKey(originSessionId, hostId, sessionId)) ?? 0) >
        0 || (this.stoppingRemote.get(this.stoppingRemoteKey(null, hostId, sessionId)) ?? 0) > 0
    )
  }

  private replayCachedSummary(hostId: string, sessionId: string, minSeq = 0): void {
    const key = this.summaryCacheKey(hostId, sessionId)
    const cached = this.recentSummaries.get(key)
    if (!cached) return
    if (this.now() - cached.at > 15_000) {
      this.recentSummaries.delete(key)
      return
    }
    if (cached.seq <= minSeq) return
    void this.handleRemoteSessionSummary(hostId, cached.summary, cached.seq)
  }

  /** Whether work the session started on another computer has not ended yet. */
  hasOpenDispatchFrom(originSessionId: string): boolean {
    for (const item of this.dispatches.values()) {
      if (!item.settled && item.originSessionId === originSessionId) return true
    }
    return false
  }

  /**
   * The sessions these started on other computers whose work has not ended. One they only sent a
   * message to, or that the user handed over there by hand, is someone else's and left out.
   */
  async openSessionsStartedBy(
    originSessionIds: ReadonlySet<string>,
  ): Promise<(RemoteStoppedSession & { originSessionId: string })[]> {
    await this.load()
    const open = new Map<string, RemoteStoppedSession & { originSessionId: string }>()
    for (const item of this.dispatches.values()) {
      if (item.settled || item.kind !== 'agent' || !item.id.startsWith(STARTED_ID_PREFIX)) continue
      if (!originSessionIds.has(item.originSessionId)) continue
      open.set(this.summaryCacheKey(item.targetHostId, item.targetSessionId), {
        id: item.targetSessionId,
        title: item.targetTitle,
        hostId: item.targetHostId,
        hostName: item.targetHostName,
        originSessionId: item.originSessionId,
      })
    }
    return [...open.values()]
  }

  private orderedUnsettledDispatches(hostId: string, sessionId: string): PersistedRemoteDispatch[] {
    return orderedTurnDispatches(this.dispatches.values(), hostId, sessionId)
  }

  private activeTurnDispatches(hostId: string, sessionId: string): PersistedRemoteDispatch[] {
    return activeTurnDispatchGroup(this.dispatches.values(), hostId, sessionId)
  }

  private assignQueueOrder(
    hostId: string,
    sessionId: string,
    placement: 'tail' | 'after_head' | 'front' | 'with_head',
    headTarget?: PersistedRemoteDispatch,
  ): number {
    return assignDispatchQueueOrder(
      this.dispatches.values(),
      hostId,
      sessionId,
      placement,
      headTarget,
    )
  }

  private recordSettledSummary(
    hostId: string,
    sessionId: string,
    summarySeq: number,
    turnEndedAt: number | null,
  ): void {
    const key = this.summaryCacheKey(hostId, sessionId)
    const prev = this.lastSettledSummary.get(key)
    const nextSeq = Math.max(prev?.seq ?? 0, summarySeq)
    const nextTurnEndedAt = maxTimestamp(prev?.turnEndedAt, turnEndedAt)
    this.lastSettledSummary.delete(key)
    this.lastSettledSummary.set(key, { seq: nextSeq, turnEndedAt: nextTurnEndedAt })
    if (this.lastSettledSummary.size > 256) {
      const oldest = this.lastSettledSummary.keys().next().value
      if (oldest !== undefined) this.lastSettledSummary.delete(oldest)
    }
  }

  constructor(private readonly deps: SessionDispatcherDeps) {
    this.now = deps.now ?? Date.now
    this.ledgerFile = path.join(deps.userDataPath, 'state', 'dispatches.json')
    this.idleWatch = new RemoteIdleCoordinator({
      dispatches: () => this.dispatches.values(),
      now: () => this.now(),
      isStoppingRemote: (originSessionId, hostId, sessionId) =>
        this.isStoppingRemote(originSessionId, hostId, sessionId),
      inspectRemoteSession: (hostId, sessionId) => this.inspectRemoteSession(hostId, sessionId),
      commitSettleDispatch: (item, outcome) => this.commitSettleDispatch(item, outcome),
      persistAndSync: () => {
        this.pruneAndPersist()
        this.syncEventsNeeded()
      },
      notifyFinal: (item, outcome, stopReason, errorText, options) =>
        this.notifySettledDispatch(item, outcome, stopReason, errorText, {
          ...options,
          allowRearmIdle: false,
        }),
    })
  }

  /** Loads the ledger; remote events are subscribed to only while a dispatch is unsettled. */
  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.ledgerFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedLedgerFile>
      if (parsed && Array.isArray(parsed.dispatches)) {
        for (const item of parsed.dispatches) {
          if (
            item &&
            typeof item.id === 'string' &&
            typeof item.originSessionId === 'string' &&
            typeof item.targetHostId === 'string' &&
            typeof item.targetSessionId === 'string'
          ) {
            this.dispatches.set(item.id, item)
          }
        }
      }
    } catch {
      // No ledger yet on first start.
    }
    this.syncEventsNeeded()
  }

  private applyRemoteTargets(rawRemotes: HostBridgeTarget[]): HostBridgeTarget[] {
    const prevById = new Map(this.remoteTargetsCache.map((target) => [target.hostId, target]))
    const remotes = rawRemotes.map((remote) => {
      if (!remote.online && remote.projects.length === 0) {
        const cached = prevById.get(remote.hostId)
        if (cached && cached.projects.length > 0) {
          return { ...remote, projects: cached.projects }
        }
      }
      return remote
    })
    this.remoteTargetsCache = remotes
    return remotes
  }

  private degradeCachedRemoteTargets(): HostBridgeTarget[] {
    this.remoteTargetsCache = this.remoteTargetsCache.map((host) => staleHost(host, this.appPaused))
    return this.remoteTargetsCache
  }

  /** The bridge's answer to a list that had timed out: it is there again, and so are the hosts. */
  lateTargets(data: unknown, hostsOnly: boolean): void {
    if (!this.targetsUnanswered || !Array.isArray(data)) return
    this.targetsUnanswered = false
    if (hostsOnly) this.applyRemoteHosts(data as HostBridgeTarget[])
    else this.applyRemoteTargets(data as HostBridgeTarget[])
  }

  /** The local host as a target, with its projects and agents. */
  async localTarget(): Promise<HostBridgeTarget> {
    const rawLocalProjects = this.deps.projectsScanned
      ? await this.deps.projectsScanned()
      : this.deps.projects()
    const localProjects = rawLocalProjects
      .filter((project) => !project.missing && !project.archivedAt)
      .map((project) => toHostTargetProject(project, this.deps.platform))
    const localAgents: HostTargetAgent[] = this.deps.agents().flatMap((agent) => {
      const status = localAgentStatus(agent)
      if (!status) return []
      return [
        {
          id: agent.id,
          name: agent.name,
          harnessId: agent.harnessId,
          harnessName: agent.harnessName,
          ready: status === 'ready',
          status,
          mcp: agent.kettuServer?.runs !== false && agent.capabilities?.mcpHttp !== false,
        },
      ]
    })
    return {
      hostId: null,
      name: this.deps.hostName(),
      platform: this.deps.platform,
      online: true,
      self: true,
      projects: localProjects,
      agents: localAgents,
      load: {
        cpuPct: null,
        memPct: null,
        workingSessions: this.deps.localWorkingSessions(),
      },
    }
  }

  private localRef(): HostBridgeRef {
    return {
      hostId: null,
      name: this.deps.hostName(),
      platform: this.deps.platform,
      online: true,
      self: true,
    }
  }

  /**
   * The local host and every paired host; pairing grants access, so nothing is hidden. It asks each
   * computer for its projects, agents and sessions, so a call that only has to reach one uses
   * `resolveHost`. Calls made at once share one round.
   */
  async listTargets(): Promise<HostBridgeTarget[]> {
    this.remoteTargetsInFlight ??= this.fetchRemoteTargets().finally(() => {
      this.remoteTargetsInFlight = null
    })
    const [local, remotes] = await Promise.all([this.localTarget(), this.remoteTargetsInFlight])
    return [local, ...remotes]
  }

  private async fetchRemoteTargets(): Promise<HostBridgeTarget[]> {
    const listed = await this.askTargets({ kind: 'list_targets' })
    return listed ? this.applyRemoteTargets(listed) : this.degradeCachedRemoteTargets()
  }

  /** The paired hosts by name, without asking any of them; what was last seen on each is kept. */
  private async remoteHosts(): Promise<HostBridgeRef[]> {
    const listed = await this.askTargets({ kind: 'list_targets', hostsOnly: true })
    return listed ? this.applyRemoteHosts(listed) : this.degradeCachedRemoteTargets()
  }

  private applyRemoteHosts(listed: HostBridgeTarget[]): HostBridgeTarget[] {
    const known = new Map(this.remoteTargetsCache.map((target) => [target.hostId, target]))
    this.remoteTargetsCache = listed.map((host) => {
      const { projects, agents } = known.get(host.hostId) ?? host
      return { ...host, projects, agents }
    })
    return this.remoteTargetsCache
  }

  /** The bridge's targets: none without a bridge, null when it failed to answer. */
  private async askTargets(
    call: Extract<HostBridgeCall, { kind: 'list_targets' }>,
  ): Promise<HostBridgeTarget[] | null> {
    if (!this.deps.bridge) return []
    const answer = await this.deps.bridge(call).catch(() => null)
    const listed = answer?.ok && Array.isArray(answer.data) ? answer.data : null
    this.targetsUnanswered = listed === null
    this.appPaused = answer?.ok === false && answer.paused === true
    return listed as HostBridgeTarget[] | null
  }

  /** Resolves a host reference (id, display name, `local` or null) to the computer it names. */
  async resolveHost(hostRef: string | null | undefined): Promise<HostBridgeRef> {
    const local = this.localRef()
    if (hostRef === undefined || hostRef === null) return local
    return this.pickHost(hostRef, [local, ...(await this.remoteHosts())])
  }

  /** `resolveHost` with the computer's projects and agents, which it is asked for. */
  async resolveTarget(hostRef: string | null | undefined): Promise<HostBridgeTarget> {
    if (hostRef === undefined || hostRef === null) return this.localTarget()
    const picked = this.pickHost(hostRef, await this.listTargets())
    return wakeStandbyTarget(picked, this.deps.bridge, this.remoteTargetsCache)
  }

  /** Finds a reference among the hosts, whose first is the local one. */
  private pickHost<T extends HostBridgeRef>(hostRef: string, hosts: readonly T[]): T {
    const local = hosts[0]!
    const clean = hostRef.trim()
    const exactId = clean !== '' ? hosts.find((item) => item.hostId === clean) : undefined
    if (exactId) return exactId
    if (isLocalHostRef(clean, local.name)) return local
    const lower = clean.toLowerCase()
    const byName = hosts.find((item) => item.name.trim().toLowerCase() === lower)
    if (byName) return byName
    // A host it never got to know may well be paired.
    if (this.targetsUnanswered && hosts.length === 1) throw hostsUnanswered(clean, this.appPaused)
    const available = hosts
      .map((item) => `${item.name} (${item.hostId ?? 'local'}, ${hostStateText(item)})`)
      .join(', ')
    throw new HostError(
      'not_found',
      `Unknown host "${clean}". Available hosts: ${available || 'local'}. Call list_targets to inspect hosts.`,
    )
  }

  /** Resolves a project reference (path, name or null) to an absolute path on the host, or null. */
  resolveProject(
    host: HostBridgeTarget,
    projectRef: string | null | undefined,
    fallbackLocalPath: string | null,
  ): { path: string | null; name: string | null } {
    if (projectRef === null) return { path: null, name: null }
    if (projectRef === undefined) {
      if (host.self) {
        if (fallbackLocalPath === null) return { path: null, name: null }
        const matched = host.projects.find((p) =>
          samePath(p.path, fallbackLocalPath, host.platform),
        )
        return {
          path: matched?.path ?? fallbackLocalPath,
          name: matched?.name ?? basenameOf(fallbackLocalPath),
        }
      }
      if (host.projects.length === 1) {
        return { path: host.projects[0]!.path, name: host.projects[0]!.name }
      }
      throw invalidParams(
        `Specify project (path or project name, or null for no project) when targeting remote host "${host.name}".`,
      )
    }
    const clean = projectRef.trim()
    if (clean === '') return { path: null, name: null }
    // 按目标主机平台规则比较路径，兼顾 Windows 大小写、分隔符与尾斜杠差异。
    const exactPath = isAbsolutePath(clean, host.platform)
      ? host.projects.find((p) => samePath(p.path, clean, host.platform))
      : host.projects.find((p) => p.path === clean)
    if (exactPath) return exactPath
    const lower = clean.toLowerCase()
    const byName = host.projects.find(
      (p) => p.name.trim().toLowerCase() === lower || basenameOf(p.path).toLowerCase() === lower,
    )
    if (byName) return byName
    // An absolute path on the target host is accepted even when it is not a registered project.
    if (clean.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith('\\\\')) {
      return { path: clean, name: basenameOf(clean) }
    }
    const known = host.projects.map((p) => `${p.name} (${p.path})`).join(', ') || '(none)'
    throw new HostError(
      'not_found',
      `Project "${clean}" was not found on "${host.name}". Registered projects: ${known}.`,
    )
  }

  /**
   * An agent's name on a paired host, as last listed there; before any listing it is the name its
   * harness has here.
   */
  private remoteAgentName(hostId: string | null, agentId: AgentId | undefined): string | undefined {
    if (!agentId) return undefined
    const listed = this.remoteTargetsCache
      .find((target) => target.hostId === hostId)
      ?.agents.find((agent) => agent.id === agentId)
    if (listed) return listed.name
    const harness = harnessOf(agentId)
    return this.deps.agents().find((agent) => agent.harnessId === harness)?.harnessName ?? agentId
  }

  private remoteHostContext(hostId: string): { hostId: string; hostName?: string } {
    const cached = this.remoteTargetsCache.find((target) => target.hostId === hostId)
    return cached?.name ? { hostId, hostName: cached.name } : { hostId }
  }

  /** Turns a missing bridge or a failed answer into a HostError. */
  /** `callBridge` for an agent's tool: a failure that may have run all the same says so. */
  private async callForTool<T>(
    call: Extract<HostBridgeCall, { kind: 'create_session' | 'send_session' }>,
  ): Promise<T> {
    try {
      return await this.callBridge<T>(call)
    } catch (error) {
      if (!(error instanceof HostError) || !mayHaveArrived(error)) throw error
      // Only a call that went names the code it failed with.
      if ((error.data as { remoteCode?: string } | undefined)?.remoteCode === undefined) throw error
      const check =
        call.kind === 'send_session'
          ? 'The message may still have arrived. Check with read_session_history before you send it again, or the session may get it twice.'
          : 'The session may still have been started. Check with list_sessions before you start it again, or the work may run twice.'
      throw new HostError(error.code, `${error.message} ${check}`, error.data)
    }
  }

  private async callBridge<T>(call: HostBridgeCall): Promise<T> {
    if (!this.deps.bridge) {
      throw new HostError(
        'unavailable',
        'Cross-host dispatch bridge is not available on this host.',
      )
    }
    const answer = await this.deps.bridge(call)
    if (!answer.ok) {
      const code: PortErrorCode =
        answer.remoteCode ??
        (answer.code === 'not_found'
          ? 'not_found'
          : answer.code === 'conflict'
            ? 'conflict'
            : answer.code === 'invalid'
              ? 'invalid_params'
              : answer.code === 'offline'
                ? 'unavailable'
                : 'internal')
      const targetHost = 'hostId' in call ? this.remoteHostContext(call.hostId) : null
      const baseData =
        answer.data !== null && typeof answer.data === 'object' && !Array.isArray(answer.data)
          ? (answer.data as Record<string, unknown>)
          : {}
      const data =
        targetHost || Object.keys(baseData).length > 0 || answer.remoteCode
          ? {
              ...baseData,
              ...(targetHost
                ? {
                    hostId: targetHost.hostId,
                    ...(targetHost.hostName ? { hostName: targetHost.hostName } : {}),
                  }
                : {}),
              ...(answer.remoteCode ? { remoteCode: answer.remoteCode } : {}),
            }
          : undefined
      const rawMessage = formatPortErrorMessage(answer.message)
      const message =
        rawMessage.trim() === '' || rawMessage === '[object Object]'
          ? targetHost
            ? `Remote host "${targetHost.hostName ?? targetHost.hostId}" failed (${code}).`
            : `Remote bridge call failed (${code}).`
          : rawMessage
      throw new HostError(code, message, data)
    }
    return answer.data as T
  }

  async listRemoteAgents(
    hostId: string,
    agentId?: AgentId,
    limits = false,
  ): Promise<RemoteAgentCatalog> {
    return this.callBridge<RemoteAgentCatalog>({
      kind: 'list_agents',
      hostId,
      ...(agentId ? { agentId } : {}),
      ...(limits ? { limits: true as const } : {}),
    })
  }

  async listRemoteSessions(hostId: string, projectPath?: string): Promise<SessionSummary[]> {
    const all = await this.callBridge<SessionSummary[]>({
      kind: 'list_sessions',
      hostId,
      ...(projectPath ? { projectPath } : {}),
    })
    return all.filter(({ agentId }) => !isExternalAgent(agentId))
  }

  async inspectRemoteSession(hostId: string, sessionId: string): Promise<RemoteSessionInspect> {
    return this.callBridge<RemoteSessionInspect>({
      kind: 'inspect_session',
      hostId,
      sessionId,
    })
  }

  async readRemoteHistory(hostId: string, sessionId: string): Promise<RemoteHistoryTurn[]> {
    return this.callBridge<RemoteHistoryTurn[]>({
      kind: 'read_history',
      hostId,
      sessionId,
    })
  }

  /** 该发起会话派发的远端智能体会话，计入同时工作数上限。 */
  remoteStartedCandidates(
    originSessionId: string,
  ): { status: SessionStatus; startedBy: string | null }[] {
    const out: { status: SessionStatus; startedBy: string | null }[] = []
    for (const item of this.dispatches.values()) {
      if (item.kind !== 'agent' || item.originSessionId !== originSessionId) continue
      out.push({
        status: item.settled ? 'ready' : item.status,
        startedBy: originSessionId,
      })
    }
    return out
  }

  isRemoteStartedBy(originSessionId: string, hostId: string, sessionId: string): boolean {
    for (const item of this.dispatches.values()) {
      if (
        item.originSessionId === originSessionId &&
        item.targetHostId === hostId &&
        item.targetSessionId === sessionId
      ) {
        return true
      }
    }
    return false
  }

  /** Starts a session on a paired host from an agent's tool call and tracks it in the ledger. */
  async startRemoteFromTool(params: {
    originSessionId: string
    targetHost: HostBridgeTarget
    targetProjectPath: string | null
    targetProjectName: string | null
    agentId: AgentId
    agentName: string
    prompt: string
    title?: string
    options?: Record<string, string | boolean>
    permissionMode?: WorkflowPermissionMode
    role?: string
    worktree?: boolean
    repositories?: string[]
    baseBranch?: string
    /** Start an independent top-level session with no `remoteStartedBy` link or dispatch tracking. */
    detach?: boolean
    report: boolean
  }): Promise<{ summary: SessionSummary; delegationId: string }> {
    await this.load()
    if (!params.targetHost.hostId) {
      throw invalidParams('startRemoteFromTool requires a remote hostId.')
    }
    requireReachable(params.targetHost)
    const detached = params.detach === true
    const report = detached ? false : params.report
    const localHostId = this.deps.hostId().trim() || 'local'
    const localHostName = this.deps.hostName().trim()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const tools = this.deps.toolsOf?.(params.originSessionId)
    const from: FromSession = {
      sessionId: params.originSessionId,
      title: originTitle,
      ...this.outsideMark(params.originSessionId),
      hostId: localHostId,
      ...(localHostName ? { hostName: localHostName } : {}),
      ...(report ? {} : { report: false }),
    }
    const resolvedRepositories =
      params.repositories && params.repositories.length > 0 && params.targetProjectPath !== null
        ? (() => {
            const targetPath = params.targetHost.platform === 'win32' ? path.win32 : path.posix
            return params.repositories.map((repo) =>
              targetPath.isAbsolute(repo)
                ? repo
                : targetPath.resolve(params.targetProjectPath!, repo),
            )
          })()
        : undefined
    const createParams: HostBridgeCreateSessionParams = {
      agentId: params.agentId,
      projectPath: params.targetProjectPath,
      prompt: [{ type: 'text', text: params.prompt }],
      ...(params.options && Object.keys(params.options).length > 0
        ? { options: params.options }
        : {}),
      ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
      ...(params.role ? { role: params.role } : {}),
      ...(params.title ? { title: params.title } : {}),
      ...(params.worktree && params.targetProjectPath !== null
        ? {
            worktree: {
              base: params.baseBranch ?? 'HEAD',
              ...(resolvedRepositories ? { repositories: resolvedRepositories } : {}),
            },
          }
        : {}),
      from,
      ...(detached
        ? {}
        : {
            remoteStartedBy: {
              hostId: localHostId,
              ...(localHostName ? { hostName: localHostName } : {}),
              sessionId: params.originSessionId,
              ...(tools ? { tools } : {}),
            },
          }),
    }
    if (detached) {
      const created = await this.callForTool<SessionSummary>({
        kind: 'create_session',
        hostId: params.targetHost.hostId,
        params: createParams,
      })
      return { summary: created, delegationId: '' }
    }
    const minSummarySeq = this.summarySeq
    this.pendingDispatches++
    this.syncEventsNeeded()
    let created: SessionSummary
    let delegationId: string
    let now: number
    let resolvedProjectPath: string | null
    let resolvedProjectName: string | null
    let entry: PersistedRemoteDispatch
    try {
      created = await this.callForTool<SessionSummary>({
        kind: 'create_session',
        hostId: params.targetHost.hostId,
        params: createParams,
      })

      delegationId = `${STARTED_ID_PREFIX}${randomUUID()}`
      now = this.now()
      // 远端若将未注册的 linked worktree 解析回其所属逻辑项目，以远端实际逻辑项目记录账本与卡片。
      resolvedProjectPath =
        params.targetProjectPath === null || created.scratch
          ? null
          : created.projectPath || params.targetProjectPath
      resolvedProjectName =
        resolvedProjectPath === null
          ? null
          : (params.targetHost.projects.find((p) =>
              samePath(p.path, resolvedProjectPath!, params.targetHost.platform),
            )?.name ??
            (params.targetProjectPath !== null &&
            samePath(params.targetProjectPath, resolvedProjectPath, params.targetHost.platform)
              ? params.targetProjectName
              : basenameOf(resolvedProjectPath)))
      const cachedAfter = this.recentSummaries.get(
        this.summaryCacheKey(params.targetHost.hostId, created.id),
      )
      entry = {
        id: delegationId,
        kind: 'agent',
        originSessionId: params.originSessionId,
        targetHostId: params.targetHost.hostId,
        targetHostName: params.targetHost.name,
        targetHostPlatform: params.targetHost.platform,
        targetSessionId: created.id,
        targetProjectPath: resolvedProjectPath,
        targetProjectName: resolvedProjectName,
        targetAgentId: params.agentId,
        targetAgentName: params.agentName,
        targetTitle: created.title ?? params.title ?? clampLine(params.prompt, 80),
        report: params.report,
        startedAt: now,
        sawActive:
          ACTIVE_DISPATCH_STATUSES.has(created.status) ||
          (cachedAfter?.lastActiveSeq ?? 0) > minSummarySeq,
        baseLastTurnAt: created.lastTurn?.endedAt ?? null,
        queueOrder: this.assignQueueOrder(params.targetHost.hostId, created.id, 'tail'),
        settled: false,
        status: created.status,
        round: 1,
        outside: from.outside === true,
      }
      this.dispatches.set(entry.id, entry)
      this.pruneAndPersist()
      this.syncEventsNeeded()
    } finally {
      this.pendingDispatches--
      this.syncEventsNeeded()
    }

    // The dispatch card in the origin session lets the user jump to the target session.
    await this.deps
      .recordDelegation({
        sessionId: params.originSessionId,
        delegationId,
        phase: 'started',
        targetHostId: params.targetHost.hostId,
        targetHostName: params.targetHost.name,
        targetHostPlatform: params.targetHost.platform,
        targetSessionId: created.id,
        targetProjectPath: resolvedProjectPath,
        targetProjectName: resolvedProjectName,
        targetAgentId: params.agentId,
        targetAgentName: params.agentName,
        targetTitle: entry.targetTitle,
        promptPreview: clampLine(params.prompt, MAX_PREVIEW_CHARS),
        at: now,
      })
      .catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Failed to record remote dispatch notice: ${formatPortErrorMessage(error)}`,
        )
      })

    this.replayCachedSummary(params.targetHost.hostId, created.id, minSummarySeq)
    return { summary: created, delegationId }
  }

  private findLatestAgentDispatch(
    originSessionId: string,
    targetHostId: string,
    targetSessionId: string,
  ): PersistedRemoteDispatch | undefined {
    let latest: PersistedRemoteDispatch | undefined
    let latestRound = 0
    for (const item of this.dispatches.values()) {
      if (
        item.kind !== 'agent' ||
        item.originSessionId !== originSessionId ||
        item.targetHostId !== targetHostId ||
        item.targetSessionId !== targetSessionId
      ) {
        continue
      }
      const round = normalizedDispatchRound(item.round)
      if (
        !latest ||
        round > latestRound ||
        (round === latestRound && item.startedAt >= latest.startedAt)
      ) {
        latest = item
        latestRound = round
      }
    }
    return latest
  }

  /** Sends to a session on a paired host, now or queued; tracks its next turn for a report. */
  async sendRemoteFromTool(params: {
    originSessionId: string
    targetHost: HostBridgeRef
    targetSessionId: string
    text: string
    now: boolean
    report: boolean
    /** Set when a Bot writes into one of the user's sessions there, at most at its level. */
    bot?: FromBot
    /** True when `bot` only attributes a follow-up to the Bot's own `bot_work` session. */
    ownBotWork?: boolean
    refuseIfStopped?: () => void
  }): Promise<RemoteToolDelivery> {
    await this.load()
    if (!params.targetHost.hostId) {
      throw invalidParams('sendRemoteFromTool requires a remote hostId.')
    }
    requireReachable(params.targetHost)
    const localHostId = this.deps.hostId()
    const localHostName = this.deps.hostName()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const from: FromSession = {
      sessionId: params.originSessionId,
      title: originTitle,
      ...this.outsideMark(params.originSessionId),
      hostId: localHostId,
      hostName: localHostName,
      ...(params.report ? {} : { report: false }),
      ...(params.bot ? { bot: params.bot } : {}),
    }
    let inspectBefore: RemoteSessionInspect | null = null
    if (params.report) {
      inspectBefore = await this.inspectRemoteSession(
        params.targetHost.hostId,
        params.targetSessionId,
      ).catch(() => null)
    }
    params.refuseIfStopped?.()
    const cacheKey = this.summaryCacheKey(params.targetHost.hostId, params.targetSessionId)
    const cachedBefore = params.report ? this.recentSummaries.get(cacheKey) : undefined
    const minSummarySeq = this.summarySeq
    const headBeforeSend = params.report
      ? this.orderedUnsettledDispatches(params.targetHost.hostId, params.targetSessionId)[0]
      : undefined
    if (params.report) {
      // Enable bridge event forwarding before sending so a `running` or fast terminal summary
      // emitted before the send ack is captured instead of dropped.
      this.pendingDispatches++
      this.syncEventsNeeded()
    }
    let delivery: RemoteToolDelivery
    try {
      delivery = await this.callForTool<RemoteToolDelivery>({
        kind: 'send_session',
        hostId: params.targetHost.hostId,
        sessionId: params.targetSessionId,
        text: params.text,
        from,
        now: params.now,
        ...(params.ownBotWork ? { ownBotWork: true } : {}),
      })

      if (params.report) {
        const latest = this.findLatestAgentDispatch(
          params.originSessionId,
          params.targetHost.hostId,
          params.targetSessionId,
        )
        const now = this.now()
        const rootId = latest ? dispatchRootId(latest.id) : null
        let nextRound = latest ? normalizedDispatchRound(latest.round) + 1 : 1
        let recordId = rootId ? `${rootId}-r${nextRound}` : `rsend-${randomUUID()}`
        while (this.dispatches.has(recordId)) {
          nextRound++
          recordId = rootId ? `${rootId}-r${nextRound}` : `rsend-${randomUUID()}`
        }
        const targetSummary = inspectBefore?.summary
        const inspectTurnAt = targetSummary?.lastTurn?.endedAt ?? null
        const cachedTurnAt = cachedBefore?.summary.lastTurn?.endedAt ?? null
        const lastSettled = this.lastSettledSummary.get(cacheKey)
        const settledDuringSend = lastSettled !== undefined && lastSettled.seq > minSummarySeq
        const preSendBaseLastTurnAt = maxTimestamp(
          inspectTurnAt,
          cachedTurnAt,
          settledDuringSend ? null : lastSettled?.turnEndedAt,
        )
        const cachedAfter = this.recentSummaries.get(cacheKey)
        const currentUnsettled = this.orderedUnsettledDispatches(
          params.targetHost.hostId,
          params.targetSessionId,
        )
        const hasPriorUnsettled = currentUnsettled.length > 0
        const isSteered = delivery.delivered === 'steered'
        const isInterrupted = delivery.delivered === 'interrupted'

        let queueOrder: number
        let steeredIntoDispatchId: string | undefined
        let baseLastTurnAt: number | null
        let sawActive: boolean
        let skipPriorCancel = false
        let baseTurnStartedAt: number | null | undefined
        let replayMinSeq: number | null = null

        if (isSteered) {
          const steeredTarget =
            headBeforeSend && !headBeforeSend.settled
              ? headBeforeSend
              : !headBeforeSend
                ? currentUnsettled[0]
                : undefined
          if (steeredTarget) {
            queueOrder = this.assignQueueOrder(
              params.targetHost.hostId,
              params.targetSessionId,
              'with_head',
              steeredTarget,
            )
            steeredIntoDispatchId = steeredTarget.steeredIntoDispatchId ?? steeredTarget.id
            baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, steeredTarget.baseLastTurnAt)
            sawActive = true
          } else {
            queueOrder = this.assignQueueOrder(
              params.targetHost.hostId,
              params.targetSessionId,
              headBeforeSend?.settled ? 'front' : 'tail',
            )
            baseLastTurnAt = preSendBaseLastTurnAt
            sawActive = true
            replayMinSeq = minSummarySeq
          }
        } else if (hasPriorUnsettled) {
          // Queued behind an active unsettled turn; do not inherit the prior turn's active state
          // or replay its summary onto the new record.
          queueOrder = this.assignQueueOrder(
            params.targetHost.hostId,
            params.targetSessionId,
            isInterrupted || params.now ? 'after_head' : 'tail',
          )
          baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, lastSettled?.turnEndedAt)
          sawActive = false
          if (isInterrupted) {
            skipPriorCancel = true
            baseTurnStartedAt =
              targetSummary?.turnStartedAt ?? cachedBefore?.summary.turnStartedAt ?? null
          }
        } else if (isInterrupted) {
          queueOrder = this.assignQueueOrder(
            params.targetHost.hostId,
            params.targetSessionId,
            'tail',
          )
          if (settledDuringSend) {
            baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, lastSettled.turnEndedAt)
            sawActive = (cachedAfter?.lastActiveSeq ?? 0) > lastSettled.seq
            replayMinSeq = lastSettled.seq
          } else {
            const cancelledDuringSend =
              (cachedAfter?.lastCancelledSeq ?? 0) > minSummarySeq &&
              (preSendBaseLastTurnAt === null ||
                (cachedAfter?.lastCancelledEndedAt != null &&
                  cachedAfter.lastCancelledEndedAt > preSendBaseLastTurnAt))
            if (cancelledDuringSend && cachedAfter) {
              baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, cachedAfter.lastCancelledEndedAt)
              sawActive = cachedAfter.lastActiveSeq > cachedAfter.lastCancelledSeq
              replayMinSeq = cachedAfter.lastCancelledSeq
            } else {
              baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, lastSettled?.turnEndedAt)
              sawActive = false
              skipPriorCancel = true
              baseTurnStartedAt =
                targetSummary?.turnStartedAt ?? cachedBefore?.summary.turnStartedAt ?? null
              replayMinSeq = minSummarySeq
            }
          }
        } else {
          queueOrder = this.assignQueueOrder(
            params.targetHost.hostId,
            params.targetSessionId,
            'tail',
          )
          const activeSinceSeq = settledDuringSend ? lastSettled.seq : minSummarySeq
          baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, lastSettled?.turnEndedAt)
          sawActive = (cachedAfter?.lastActiveSeq ?? 0) > activeSinceSeq
          replayMinSeq = activeSinceSeq
        }

        const record: PersistedRemoteDispatch = {
          id: recordId,
          kind: 'agent',
          originSessionId: params.originSessionId,
          targetHostId: params.targetHost.hostId,
          targetHostName: params.targetHost.name,
          targetHostPlatform: params.targetHost.platform,
          targetSessionId: params.targetSessionId,
          targetProjectPath: targetSummary?.projectPath ?? latest?.targetProjectPath ?? null,
          targetProjectName:
            latest?.targetProjectName ??
            (targetSummary?.projectPath ? basenameOf(targetSummary.projectPath) : null),
          targetAgentId:
            targetSummary?.agentId ?? latest?.targetAgentId ?? ('claude-code' as AgentId),
          targetAgentName:
            latest?.targetAgentName ??
            this.remoteAgentName(params.targetHost.hostId, targetSummary?.agentId) ??
            'Agent',
          targetTitle: targetSummary?.title ?? latest?.targetTitle ?? 'Untitled session',
          report: true,
          startedAt: now,
          sawActive,
          baseLastTurnAt,
          queueOrder,
          ...(steeredIntoDispatchId ? { steeredIntoDispatchId } : {}),
          ...(skipPriorCancel ? { skipPriorCancel: true } : {}),
          ...(skipPriorCancel && baseTurnStartedAt != null ? { baseTurnStartedAt } : {}),
          settled: false,
          status: 'running',
          round: nextRound,
          outside: from?.outside === true,
        }
        this.dispatches.set(record.id, record)
        this.pruneAndPersist()
        this.syncEventsNeeded()
        if (replayMinSeq !== null) {
          this.replayCachedSummary(params.targetHost.hostId, params.targetSessionId, replayMinSeq)
        }
      }
    } finally {
      if (params.report) {
        this.pendingDispatches--
        this.syncEventsNeeded()
      }
    }

    return delivery
  }

  async stopRemoteSession(
    hostId: string,
    sessionId: string,
    cascade: boolean,
    originSessionId?: string,
  ): Promise<RemoteToolStopResult> {
    await this.load()
    const stopKey = this.stoppingRemoteKey(originSessionId ?? null, hostId, sessionId)
    this.stoppingRemote.set(stopKey, (this.stoppingRemote.get(stopKey) ?? 0) + 1)
    try {
      const outcome = await this.callBridge<RemoteToolStopResult>({
        kind: 'stop_session',
        hostId,
        sessionId,
        cascade,
      })
      const stoppedIds = new Set<string>([
        sessionId,
        ...outcome.stoppedSessions.map((item) => item.id),
      ])
      for (const id of stoppedIds) {
        this.recentSummaries.delete(this.summaryCacheKey(hostId, id))
        this.idleWatch.bumpTeardownEpoch(hostId, id)
      }
      // Settle matching unsettled dispatches as stopped without waking the caller that initiated
      // `stop_session`, preventing late or racing remote completion reports.
      const matching = [...this.dispatches.values()].filter(
        (item) =>
          !item.settled &&
          item.targetHostId === hostId &&
          stoppedIds.has(item.targetSessionId) &&
          (originSessionId === undefined || item.originSessionId === originSessionId),
      )
      for (const item of matching) {
        await this.settleDispatch(item, 'stopped', 'cancelled', 'The remote turn was stopped.', {
          deliverReport: false,
        })
      }
      return outcome
    } finally {
      const next = (this.stoppingRemote.get(stopKey) ?? 1) - 1
      if (next > 0) this.stoppingRemote.set(stopKey, next)
      else this.stoppingRemote.delete(stopKey)
    }
  }

  async archiveRemoteSession(
    originSessionId: string,
    hostId: string,
    sessionId: string,
    byAgent: string,
  ): Promise<void> {
    await this.callBridge<null>({
      kind: 'archive_session',
      hostId,
      sessionId,
      byAgent,
    })
    // An archived target settles its open dispatches, so the origin is not woken.
    this.idleWatch.bumpTeardownEpoch(hostId, sessionId)
    let changed = false
    for (const item of this.dispatches.values()) {
      if (
        !item.settled &&
        item.originSessionId === originSessionId &&
        item.targetHostId === hostId &&
        item.targetSessionId === sessionId
      ) {
        item.settled = true
        item.settledAt = this.now()
        delete item.awaitingIdle
        changed = true
      }
    }
    if (changed) {
      this.pruneAndPersist()
      this.syncEventsNeeded()
    }
  }

  /** 取消归档已配对远端主机上的目标会话（幂等，返回是否发生状态变更）。 */
  async unarchiveRemoteSession(
    hostId: string,
    sessionId: string,
  ): Promise<RemoteToolUnarchiveResult> {
    const outcome = await this.callBridge<RemoteToolUnarchiveResult>({
      kind: 'unarchive_session',
      hostId,
      sessionId,
    })
    this.recentSummaries.delete(this.summaryCacheKey(hostId, sessionId))
    return outcome
  }

  async renameRemoteSession(hostId: string, sessionId: string, title: string): Promise<void> {
    await this.callBridge<null>({
      kind: 'rename_session',
      hostId,
      sessionId,
      title,
    })
  }

  /** 原地切换远端主机上 Bot 工作会话的可见性（`bot_private` ↔ `project`）。 */
  async setRemoteSessionVisibility(
    hostId: string,
    sessionId: string,
    visibility: BotWorkVisibility,
  ): Promise<void> {
    await this.callBridge<null>({
      kind: 'set_session_visibility',
      hostId,
      sessionId,
      visibility,
    })
    this.recentSummaries.delete(this.summaryCacheKey(hostId, sessionId))
  }

  /** 安全清除已配对远端主机目标会话的未读标记。 */
  async markRemoteSessionRead(
    hostId: string,
    sessionId: string,
  ): Promise<RemoteToolMarkReadResult> {
    return this.callBridge<RemoteToolMarkReadResult>({
      kind: 'mark_session_read',
      hostId,
      sessionId,
    })
  }

  /**
   * Switches a session on a paired host to another agent, model, effort, speed tier, or mode in
   * place, optionally sending a follow-up prompt and tracking its turn for a completion report.
   */
  async switchRemoteSessionAgentFromTool(params: {
    originSessionId: string
    targetHost: HostBridgeRef
    targetSessionId: string
    agentId: AgentId
    agentName: string
    options?: Record<string, string | boolean>
    mode?: string
    maxRank?: ModeRank
    summarize?: boolean
    text?: string
    report: boolean
    bot?: FromBot
    botUserSession?: boolean
    refuseIfStopped?: () => void
  }): Promise<RemoteToolSwitchAgentResult> {
    await this.load()
    if (!params.targetHost.hostId) {
      throw invalidParams('switchRemoteSessionAgentFromTool requires a remote hostId.')
    }
    requireReachable(params.targetHost)
    const sendsFollowUp = params.text !== undefined
    const trackReport = sendsFollowUp && params.report
    const localHostId = this.deps.hostId()
    const localHostName = this.deps.hostName()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const from: FromSession | undefined =
      sendsFollowUp || params.bot
        ? {
            sessionId: params.originSessionId,
            title: originTitle,
            ...this.outsideMark(params.originSessionId),
            hostId: localHostId,
            hostName: localHostName,
            ...(trackReport ? {} : { report: false }),
            ...(params.bot ? { bot: params.bot } : {}),
          }
        : undefined
    let inspectBefore: RemoteSessionInspect | null = null
    if (trackReport) {
      inspectBefore = await this.inspectRemoteSession(
        params.targetHost.hostId,
        params.targetSessionId,
      ).catch(() => null)
    }
    if (sendsFollowUp) params.refuseIfStopped?.()
    const cacheKey = this.summaryCacheKey(params.targetHost.hostId, params.targetSessionId)
    const cachedBefore = trackReport ? this.recentSummaries.get(cacheKey) : undefined
    const minSummarySeq = this.summarySeq
    if (trackReport) {
      this.pendingDispatches++
      this.syncEventsNeeded()
    }
    let outcome: RemoteToolSwitchAgentResult
    try {
      outcome = await this.callBridge<RemoteToolSwitchAgentResult>({
        kind: 'switch_session_agent',
        hostId: params.targetHost.hostId,
        sessionId: params.targetSessionId,
        agentId: params.agentId,
        ...(params.options && Object.keys(params.options).length > 0
          ? { options: params.options }
          : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(params.maxRank !== undefined ? { maxRank: params.maxRank } : {}),
        ...(params.summarize === true ? { summarize: true } : {}),
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(params.botUserSession === true ? { botUserSession: true } : {}),
      })
      if (!trackReport) {
        this.recentSummaries.delete(cacheKey)
      } else {
        const latest = this.findLatestAgentDispatch(
          params.originSessionId,
          params.targetHost.hostId,
          params.targetSessionId,
        )
        const now = this.now()
        const rootId = latest ? dispatchRootId(latest.id) : null
        let nextRound = latest ? normalizedDispatchRound(latest.round) + 1 : 1
        let recordId = rootId ? `${rootId}-r${nextRound}` : `rsend-${randomUUID()}`
        while (this.dispatches.has(recordId)) {
          nextRound++
          recordId = rootId ? `${rootId}-r${nextRound}` : `rsend-${randomUUID()}`
        }
        const inspectTurnAt = inspectBefore?.summary.lastTurn?.endedAt ?? null
        const cachedTurnAt = cachedBefore?.summary.lastTurn?.endedAt ?? null
        const lastSettled = this.lastSettledSummary.get(cacheKey)
        const settledDuringSend = lastSettled !== undefined && lastSettled.seq > minSummarySeq
        const preSendBaseLastTurnAt = maxTimestamp(
          inspectTurnAt,
          cachedTurnAt,
          settledDuringSend ? null : lastSettled?.turnEndedAt,
        )
        const cachedAfter = this.recentSummaries.get(cacheKey)
        const activeSinceSeq = settledDuringSend ? lastSettled.seq : minSummarySeq
        const baseLastTurnAt = maxTimestamp(preSendBaseLastTurnAt, lastSettled?.turnEndedAt)
        const sawActive =
          ACTIVE_DISPATCH_STATUSES.has(outcome.summary.status) ||
          (cachedAfter?.lastActiveSeq ?? 0) > activeSinceSeq
        const queueOrder = this.assignQueueOrder(
          params.targetHost.hostId,
          params.targetSessionId,
          'tail',
        )
        const record: PersistedRemoteDispatch = {
          id: recordId,
          kind: 'agent',
          originSessionId: params.originSessionId,
          targetHostId: params.targetHost.hostId,
          targetHostName: params.targetHost.name,
          targetHostPlatform: params.targetHost.platform,
          targetSessionId: params.targetSessionId,
          targetProjectPath: outcome.summary.projectPath ?? latest?.targetProjectPath ?? null,
          targetProjectName:
            latest?.targetProjectName ??
            (outcome.summary.projectPath ? basenameOf(outcome.summary.projectPath) : null),
          targetAgentId: outcome.summary.agentId,
          targetAgentName:
            params.agentName ||
            this.remoteAgentName(params.targetHost.hostId, outcome.summary.agentId) ||
            outcome.summary.agentId,
          targetTitle: outcome.summary.title ?? latest?.targetTitle ?? 'Untitled session',
          report: true,
          startedAt: now,
          sawActive,
          baseLastTurnAt,
          queueOrder,
          settled: false,
          status: outcome.summary.status,
          round: nextRound,
          outside: from?.outside === true,
        }
        this.dispatches.set(record.id, record)
        this.pruneAndPersist()
        this.syncEventsNeeded()
        this.replayCachedSummary(params.targetHost.hostId, params.targetSessionId, activeSinceSeq)
      }
    } finally {
      if (trackReport) {
        this.pendingDispatches--
        this.syncEventsNeeded()
      }
    }
    return outcome
  }

  /**
   * Manual cross-host delegation, run on the host. Takes every permission mode, Full access
   * included, and a worktree of its own; tracking and reports persist on the host.
   */
  async dispatchRemoteManual(params: RemoteDispatchParams): Promise<RemoteDispatchResult> {
    await this.load()
    const taskText = params.taskText.trim()
    const promptText = params.promptText.trim() || taskText
    if (!promptText) {
      throw invalidParams('Task description cannot be empty.')
    }
    const localHostId = this.deps.hostId()
    const localHostName = this.deps.hostName()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const from: FromSession = {
      sessionId: params.originSessionId,
      title: originTitle,
      ...this.outsideMark(params.originSessionId),
      hostId: localHostId,
      hostName: localHostName,
    }
    const harness = harnessOf(params.targetAgentId)
    const normalizedMode =
      params.mode && isRanked(harness) ? normalizeModeAlias(harness, params.mode) : params.mode
    const options = normalizedMode ? { mode: normalizedMode } : undefined
    const worktree =
      params.worktree && params.targetProjectPath !== null ? { base: 'HEAD' } : undefined

    const now = this.now()
    const delegationId = `rdel-${randomUUID()}`

    if (params.targetHostId === null) {
      const created = await this.deps.createLocalSession({
        agentId: params.targetAgentId,
        projectPath: params.targetProjectPath,
        ...(options ? { options } : {}),
        prompt: [{ type: 'text', text: promptText }],
        ...(worktree ? { worktree } : {}),
        ...(params.language ? { language: params.language } : {}),
        from,
        ...(params.requestId ? { requestId: params.requestId } : {}),
      })
      await this.deps.recordDelegation({
        sessionId: params.originSessionId,
        delegationId,
        phase: 'started',
        targetHostId: null,
        targetHostName: params.targetHostName ?? localHostName,
        targetHostPlatform: params.targetHostPlatform ?? this.deps.platform,
        targetSessionId: created.id,
        targetProjectPath: params.targetProjectPath,
        targetProjectName:
          params.targetProjectName ??
          (params.targetProjectPath ? basenameOf(params.targetProjectPath) : null),
        targetAgentId: params.targetAgentId,
        targetAgentName: params.targetAgentName ?? params.targetAgentId,
        targetTitle: created.title ?? clampLine(taskText || promptText, 80),
        promptPreview: clampLine(taskText || promptText, MAX_PREVIEW_CHARS),
        at: now,
      })
      return { delegationId, summary: created }
    }

    const host = await this.resolveHost(params.targetHostId)
    if (!host.hostId) {
      throw invalidParams(
        `Target host "${params.targetHostId}" resolves to the origin host itself; pass targetHostId: null for same-host delegation.`,
      )
    }
    requireReachable({ ...host, name: params.targetHostName ?? host.name })
    const minSummarySeq = this.summarySeq
    this.pendingDispatches++
    this.syncEventsNeeded()
    let created: SessionSummary
    let targetHostName: string
    let targetProjectName: string | null
    let targetAgentName: string
    let targetTitle: string
    let record: PersistedRemoteDispatch
    try {
      created = await this.callBridge<SessionSummary>({
        kind: 'create_session',
        hostId: host.hostId,
        params: {
          agentId: params.targetAgentId,
          projectPath: params.targetProjectPath,
          prompt: [{ type: 'text', text: promptText }],
          ...(options ? { options } : {}),
          ...(worktree ? { worktree } : {}),
          ...(params.language ? { language: params.language } : {}),
          from,
        },
        ...(params.requestId ? { requestId: params.requestId } : {}),
      })

      targetHostName = params.targetHostName?.trim() || host.name
      targetProjectName =
        params.targetProjectName ??
        (params.targetProjectPath ? basenameOf(params.targetProjectPath) : null)
      targetAgentName =
        params.targetAgentName ??
        this.remoteAgentName(host.hostId, params.targetAgentId) ??
        params.targetAgentId
      targetTitle = created.title ?? clampLine(taskText || promptText, 80)
      const cachedAfter = this.recentSummaries.get(this.summaryCacheKey(host.hostId, created.id))

      record = {
        id: delegationId,
        kind: 'manual',
        originSessionId: params.originSessionId,
        targetHostId: host.hostId,
        targetHostName,
        targetHostPlatform: params.targetHostPlatform ?? host.platform,
        targetSessionId: created.id,
        targetProjectPath: params.targetProjectPath,
        targetProjectName,
        targetAgentId: params.targetAgentId,
        targetAgentName,
        targetTitle,
        report: false,
        startedAt: now,
        sawActive:
          ACTIVE_DISPATCH_STATUSES.has(created.status) ||
          (cachedAfter?.lastActiveSeq ?? 0) > minSummarySeq,
        // Any turn it has is this task's: one sent again may find it over.
        baseLastTurnAt: null,
        queueOrder: this.assignQueueOrder(host.hostId, created.id, 'tail'),
        settled: false,
        status: created.status,
        round: 1,
        outside: from.outside === true,
      }
      this.dispatches.set(record.id, record)
      this.pruneAndPersist()
      this.syncEventsNeeded()
    } finally {
      this.pendingDispatches--
      this.syncEventsNeeded()
    }

    await this.deps.recordDelegation({
      sessionId: params.originSessionId,
      delegationId,
      phase: 'started',
      targetHostId: host.hostId,
      targetHostName,
      targetHostPlatform: record.targetHostPlatform,
      targetSessionId: created.id,
      targetProjectPath: params.targetProjectPath,
      targetProjectName,
      targetAgentId: params.targetAgentId,
      targetAgentName,
      targetTitle,
      promptPreview: clampLine(taskText || promptText, MAX_PREVIEW_CHARS),
      at: now,
    })

    this.replayCachedSummary(host.hostId, created.id, minSummarySeq)
    if (!ACTIVE_DISPATCH_STATUSES.has(created.status)) {
      void this.handleRemoteSessionSummary(host.hostId, created)
    }

    return { delegationId, summary: created }
  }

  /** Host online/offline and remote session events forwarded by main's HostSessions. */
  async onHostBridgeEvent(event: HostBridgeEvent): Promise<void> {
    await this.load()
    if (event.kind === 'session_update') {
      const now = this.now()
      const key = this.summaryCacheKey(event.hostId, event.summary.id)
      const prev = this.recentSummaries.get(key)
      const seq = ++this.summarySeq
      const isActive = ACTIVE_DISPATCH_STATUSES.has(event.summary.status)
      const lastActiveSeq = isActive ? seq : (prev?.lastActiveSeq ?? 0)
      const isCancelledSummary = !isActive && event.summary.lastTurn?.reason === 'cancelled'
      const lastCancelledSeq = isCancelledSummary ? seq : (prev?.lastCancelledSeq ?? 0)
      const lastCancelledEndedAt = isCancelledSummary
        ? (event.summary.lastTurn?.endedAt ?? null)
        : (prev?.lastCancelledEndedAt ?? null)
      this.recentSummaries.set(key, {
        summary: event.summary,
        at: now,
        seq,
        lastActiveSeq,
        lastCancelledSeq,
        lastCancelledEndedAt,
      })
      if (this.recentSummaries.size > 128) {
        for (const [k, v] of this.recentSummaries) {
          if (now - v.at > 15_000) this.recentSummaries.delete(k)
        }
      }
      await this.handleRemoteSessionSummary(event.hostId, event.summary, seq)
      this.emitSessionEvent({
        hostId: event.hostId,
        sessionId: event.summary.id,
        kind: 'update',
      })
      return
    }
    if (event.kind === 'session_removed') {
      const key = this.summaryCacheKey(event.hostId, event.sessionId)
      this.idleWatch.bumpTeardownEpoch(event.hostId, event.sessionId)
      this.recentSummaries.delete(key)
      this.lastSettledSummary.delete(key)
      const affected = [...this.dispatches.values()].filter(
        (item) =>
          !item.settled &&
          item.targetHostId === event.hostId &&
          item.targetSessionId === event.sessionId,
      )
      for (const item of affected) {
        await this.settleDispatch(
          item,
          'failed',
          null,
          'The delegated session was removed on the target host.',
        )
      }
      this.emitSessionEvent({
        hostId: event.hostId,
        sessionId: event.sessionId,
        kind: 'removed',
      })
      return
    }
    if (event.kind === 'host_offline') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((target) =>
        target.hostId === event.hostId ? { ...seenHost(target, false), load: null } : target,
      )
      this.emitSessionEvent({
        hostId: event.hostId,
        sessionId: '',
        kind: 'host_offline',
      })
      return
    }
    if (event.kind === 'host_online') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((target) =>
        target.hostId === event.hostId
          ? { ...seenHost(target, true), name: event.hostName.trim() || target.name }
          : target,
      )
      this.emitSessionEvent({
        hostId: event.hostId,
        sessionId: '',
        kind: 'host_online',
      })
      // Reconcile open dispatches on reconnect, in case one ended while the host was offline.
      const pending = [...this.dispatches.values()].filter(
        (item) => !item.settled && item.targetHostId === event.hostId,
      )
      if (pending.length === 0) return
      const sessions = await this.listRemoteSessions(event.hostId).catch(() => null)
      if (!sessions) return
      const byId = new Map(sessions.map((s) => [s.id, s]))
      const reconciledSessionIds = new Set<string>()
      for (const item of pending) {
        const live = byId.get(item.targetSessionId)
        if (!live) {
          await this.settleDispatch(
            item,
            'failed',
            null,
            'The delegated session is no longer present on the target host.',
          )
        } else if (!reconciledSessionIds.has(item.targetSessionId)) {
          reconciledSessionIds.add(item.targetSessionId)
          await this.handleRemoteSessionSummary(event.hostId, live, ++this.summarySeq)
        }
      }
    }
  }

  private async handleRemoteSessionSummary(
    hostId: string,
    summary: SessionSummary,
    summarySeq = ++this.summarySeq,
  ): Promise<void> {
    const activeGroup = this.activeTurnDispatches(hostId, summary.id)
    const awaitingGroup = awaitingIdleDispatches(this.dispatches.values(), hostId, summary.id)
    if (activeGroup.length === 0 && awaitingGroup.length === 0) return

    let dirty = false
    const turnEndedAt = summary.lastTurn?.endedAt ?? null
    const turnReason = summary.lastTurn?.reason
    const toNotify: {
      item: PersistedRemoteDispatch
      outcome: 'completed' | 'failed' | 'stopped'
      stopReason: StopReason | null
      errorText: string | null
      failure: SessionEndedFailure | null
    }[] = []

    for (const item of activeGroup) {
      if (this.isStoppingRemote(item.originSessionId, hostId, summary.id)) {
        continue
      }
      if (summary.title && summary.title !== item.targetTitle) {
        item.targetTitle = summary.title
        dirty = true
      }
      if (summary.status !== item.status) {
        item.status = summary.status
        dirty = true
      }
      if (ACTIVE_DISPATCH_STATUSES.has(summary.status)) {
        if (item.skipPriorCancel) {
          // A turn being cancelled can still emit `running` updates before its `cancelled`
          // snapshot lands; only advance once `turnStartedAt` proves the new turn began.
          const turnStartedAt = summary.turnStartedAt ?? null
          if (
            turnStartedAt !== null &&
            item.baseTurnStartedAt != null &&
            turnStartedAt > item.baseTurnStartedAt
          ) {
            delete item.skipPriorCancel
            delete item.baseTurnStartedAt
            if (!item.sawActive) item.sawActive = true
            dirty = true
          }
          continue
        }
        if (!item.sawActive) {
          item.sawActive = true
          dirty = true
        }
        continue
      }
      const hasNewTurn =
        summary.lastTurn != null &&
        (item.baseLastTurnAt === null ||
          (turnEndedAt !== null && turnEndedAt > item.baseLastTurnAt))
      if (item.skipPriorCancel && !item.sawActive && turnReason === 'cancelled' && hasNewTurn) {
        delete item.skipPriorCancel
        delete item.baseTurnStartedAt
        if (turnEndedAt !== null) {
          item.baseLastTurnAt = maxTimestamp(item.baseLastTurnAt, turnEndedAt)
        }
        dirty = true
        continue
      }
      const turnProgressed = item.sawActive || hasNewTurn
      if (
        summary.status === 'failed' ||
        summary.status === 'auth_required' ||
        (turnProgressed &&
          (summary.attention === 'error' || turnReason === 'failed' || turnReason === 'limit'))
      ) {
        const sessionError = summary.error?.trim() || undefined
        const turnError = summary.lastTurn?.error?.trim() || undefined
        const errorText =
          summary.status === 'auth_required'
            ? `${item.targetAgentName} needs sign-in on ${item.targetHostName}.`
            : summary.status === 'failed'
              ? sessionError || (hasNewTurn ? turnError : undefined) || 'The remote turn failed.'
              : turnReason === 'limit'
                ? turnError || sessionError || 'The remote turn reached a plan limit.'
                : turnError || sessionError || 'The remote turn failed.'
        const failure = classifyRemoteSessionFailure(summary, hasNewTurn, this.now())
        if (this.commitSettleDispatch(item, 'failed')) {
          toNotify.push({ item, outcome: 'failed', stopReason: null, errorText, failure })
        }
        continue
      }
      if (turnReason === 'cancelled' && turnProgressed) {
        if (this.commitSettleDispatch(item, 'stopped')) {
          toNotify.push({
            item,
            outcome: 'stopped',
            stopReason: 'cancelled',
            errorText: 'The remote turn was stopped.',
            failure: null,
          })
        }
        continue
      }
      if ((summary.status === 'ready' || summary.status === 'closed') && turnProgressed) {
        const stopReason: StopReason =
          turnReason === 'max_tokens' ||
          turnReason === 'max_turn_requests' ||
          turnReason === 'refusal'
            ? turnReason
            : 'end_turn'
        if (this.commitSettleDispatch(item, 'completed')) {
          toNotify.push({ item, outcome: 'completed', stopReason, errorText: null, failure: null })
        }
      }
    }

    if (toNotify.length > 0) {
      this.recordSettledSummary(hostId, summary.id, summarySeq, turnEndedAt)
      for (const settled of toNotify) {
        if (settled.item.kind === 'agent' && settled.item.report) {
          supersedeAwaitingIdleForOrigin(
            this.dispatches.values(),
            settled.item.originSessionId,
            hostId,
            summary.id,
            this.now(),
            settled.item.id,
          )
        }
      }
      const remaining = this.orderedUnsettledDispatches(hostId, summary.id)
      for (const follower of remaining) {
        if (turnEndedAt !== null) {
          const nextBase = maxTimestamp(follower.baseLastTurnAt, turnEndedAt)
          if (nextBase !== follower.baseLastTurnAt) {
            follower.baseLastTurnAt = nextBase
          }
        }
        if (follower.skipPriorCancel) {
          delete follower.skipPriorCancel
          delete follower.baseTurnStartedAt
        }
      }
      this.pruneAndPersist()
      this.syncEventsNeeded()
      for (const settled of toNotify) {
        await this.notifySettledDispatch(
          settled.item,
          settled.outcome,
          settled.stopReason,
          settled.errorText,
          { failure: settled.failure, summary },
        )
      }
      await this.idleWatch.processSummary(hostId, summary)
      return
    }

    const handledAwaiting = await this.idleWatch.processSummary(hostId, summary)
    if (dirty && !handledAwaiting) {
      this.pruneAndPersist()
    }
  }

  private commitSettleDispatch(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
  ): boolean {
    if (item.settled) return false
    item.settled = true
    item.settledAt = this.now()
    item.status = outcome === 'failed' ? 'failed' : 'ready'
    delete item.awaitingIdle
    delete item.skipPriorCancel
    delete item.baseTurnStartedAt
    return true
  }

  private async settleDispatch(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
    stopReason: StopReason | null,
    errorText: string | null,
    options?: { deliverReport?: boolean },
  ): Promise<void> {
    if (!this.commitSettleDispatch(item, outcome)) return
    this.pruneAndPersist()
    this.syncEventsNeeded()
    await this.notifySettledDispatch(item, outcome, stopReason, errorText, {
      ...options,
      allowRearmIdle: false,
    })
  }

  private async notifySettledDispatch(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
    stopReason: StopReason | null,
    errorText: string | null,
    options?: {
      deliverReport?: boolean
      failure?: SessionEndedFailure | null
      summary?: SessionSummary | null
      inspected?: RemoteSessionInspect | null
      allowRearmIdle?: boolean
    },
  ): Promise<void> {
    const teardownEpoch = this.idleWatch.epochOf(item.targetHostId, item.targetSessionId)
    let excerpt: string | undefined
    let inspected: RemoteSessionInspect | null = options?.inspected ?? null
    if (outcome === 'completed' && inspected === null) {
      inspected = await this.inspectRemoteSession(item.targetHostId, item.targetSessionId).catch(
        () => null,
      )
    }
    if (inspected?.lastReply) {
      excerpt = clampLine(inspected.lastReply, MAX_SUMMARY_CHARS)
    }
    const latestSummary = inspected?.summary ?? options?.summary ?? null
    const pendingWork = summarizeReportPendingWork(item.targetSessionId, inspected?.runningWork, {
      waitingRequests: latestSummary?.permissionCount,
      stillRunning: latestSummary?.stillRunning,
    })
    if (
      maybeRearmDispatchAwaitingIdle({
        item,
        allowRearmIdle: options?.allowRearmIdle,
        deliverReport: options?.deliverReport,
        pendingWork,
        teardownEpochMatches:
          this.idleWatch.epochOf(item.targetHostId, item.targetSessionId) === teardownEpoch,
        isStoppingRemote: this.isStoppingRemote(
          item.originSessionId,
          item.targetHostId,
          item.targetSessionId,
        ),
        turnEndedAt:
          latestSummary?.lastTurn?.endedAt ?? options?.summary?.lastTurn?.endedAt ?? null,
      })
    ) {
      this.pruneAndPersist()
      this.syncEventsNeeded()
    }

    // 1. Write or update the origin's completion or failure card, for manual and agent dispatches.
    if (item.kind === 'manual' || item.id.startsWith(STARTED_ID_PREFIX)) {
      await this.deps
        .recordDelegation({
          sessionId: item.originSessionId,
          delegationId: item.id,
          phase: 'report',
          targetHostId: item.targetHostId,
          targetHostName: item.targetHostName,
          targetHostPlatform: item.targetHostPlatform,
          targetSessionId: item.targetSessionId,
          targetProjectPath: item.targetProjectPath,
          targetProjectName: item.targetProjectName,
          targetAgentId: item.targetAgentId,
          targetAgentName: item.targetAgentName,
          targetTitle: item.targetTitle,
          outcome,
          ...(excerpt ? { summary: excerpt } : {}),
          ...(errorText ? { error: clampLine(errorText, MAX_ERROR_CHARS) } : {}),
          at: item.settledAt,
        })
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Failed to record remote dispatch report: ${formatPortErrorMessage(error)}`,
          )
        })
    }

    // 2. Wake the originating agent session with a structured report unless suppressed by stop_session.
    if (options?.deliverReport !== false && item.kind === 'agent' && item.report) {
      const failure = stopReason === null ? (options?.failure ?? null) : null
      const outside = await this.reportsOutside(item, inspected)
      await this.deps
        .deliverRemoteReport({
          originSessionId: item.originSessionId,
          targetHostId: item.targetHostId,
          targetHostName: item.targetHostName,
          targetSessionId: item.targetSessionId,
          targetTitle: item.targetTitle,
          targetAgentName: item.targetAgentName,
          stopReason,
          round: item.round,
          ...(failure
            ? {
                failureReason: failure.reason,
                ...(failure.retryAt !== undefined ? { retryAt: failure.retryAt } : {}),
              }
            : {}),
          ...(pendingWork ? { pendingWork } : {}),
          ...(outside ? { outside: true } : {}),
        })
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Failed to deliver remote report to ${item.originSessionId}: ${formatPortErrorMessage(error)}`,
          )
        })
    }
  }

  /**
   * Whether a report counts as someone else's text: the turn that sent the work did, or the target
   * says its own turn does. What an earlier version on either side leaves out counts as if it did.
   */
  private async reportsOutside(
    item: PersistedRemoteDispatch,
    inspected: RemoteSessionInspect | null,
  ): Promise<boolean> {
    if (item.outside !== false) return true
    const target =
      inspected ??
      (await this.inspectRemoteSession(item.targetHostId, item.targetSessionId).catch(() => null))
    return target?.outside !== false
  }

  private syncEventsNeeded(): void {
    const needed =
      this.pendingDispatches > 0 ||
      this.sessionEventListeners.size > 0 ||
      [...this.dispatches.values()].some((item) => !item.settled)
    if (needed === this.eventsNeeded) return
    this.eventsNeeded = needed
    this.deps.onEventsNeeded?.(needed)
  }

  private pruneAndPersist(): void {
    prunePersistedDispatches(this.dispatches, MAX_KEPT_DISPATCHES)
    const payload: PersistedLedgerFile = {
      version: LEDGER_VERSION,
      dispatches: [...this.dispatches.values()],
    }
    this.saveChain = this.saveChain
      .then(async () => {
        await mkdir(path.dirname(this.ledgerFile), { recursive: true })
        await writeFileAtomic(this.ledgerFile, JSON.stringify(payload, null, 2))
      })
      .catch((error: unknown) => {
        this.deps.log('warn', `Failed to persist dispatch ledger: ${formatPortErrorMessage(error)}`)
      })
  }

  /** Waits for pending ledger writes, for tests and shutdown. */
  async flush(): Promise<void> {
    await this.saveChain
  }
}

export { countHostWorkingSessions }
