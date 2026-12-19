// Cross-session and cross-host dispatch in the agent host: finds paired hosts and their projects,
// starts and messages sessions there, and keeps a persisted ledger that drives completion reports.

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
import { harnessOf, type AgentId } from '@shared/agents'
import { countHostWorkingSessions, type BotWorkVisibility } from '@shared/bots'
import {
  ACTIVE_DISPATCH_STATUSES,
  resolveToolAgentStatus,
  type HostBridgeAnswer,
  type HostBridgeCall,
  type HostBridgeCreateSessionParams,
  type HostBridgeEvent,
  type HostBridgeTarget,
  type HostTargetAgent,
  type RemoteAgentCatalog,
  type RemoteDispatchParams,
  type RemoteDispatchResult,
  type RemoteHistoryTurn,
  type RemoteSessionInspect,
  type RemoteToolDelivery,
  type RemoteToolMarkReadResult,
  type RemoteToolStopResult,
  type RemoteToolUnarchiveResult,
} from '@shared/host-dispatch'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { formatPortErrorMessage, type PortErrorCode } from '@shared/port-rpc'
import type { FromBot, FromSession, SessionStatus, StopReason, UserContent } from '@shared/thread'
import { HostError, invalidParams } from './errors'
import { isAbsolutePath, samePath } from './paths'
import { isRanked, normalizeModeAlias } from './started-mode'
import { writeFileAtomic, type LogFn } from './storage'

const LEDGER_VERSION = 1
const MAX_KEPT_DISPATCHES = 200
const MAX_PREVIEW_CHARS = 200
const MAX_SUMMARY_CHARS = 320
const MAX_ERROR_CHARS = 320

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
  settled: boolean
  settledAt?: number
  status: SessionStatus
  round: number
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
  projects(): readonly Project[]
  agents(): readonly AgentStatus[]
  localWorkingSessions(): number
  agentOptions?(agentId: AgentId): AgentOptions | null
  roles?(): Promise<KettuRole[]>
  /** Main's cross-host bridge; absent without a daemon, leaving only the local host. */
  bridge?(call: HostBridgeCall): Promise<HostBridgeAnswer>
  /** Tells main whether remote host and session events must keep being forwarded here. */
  onEventsNeeded?(needed: boolean): void
  sessionTitle(sessionId: string): string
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
  }): Promise<SessionSummary>
  log: LogFn
  now?(): number
}

function clampLine(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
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

export class SessionDispatcher {
  private readonly now: () => number
  private readonly ledgerFile: string
  private readonly dispatches = new Map<string, PersistedRemoteDispatch>()
  /** Short-lived cache of recent remote summaries to avoid create/send vs session_update races. */
  private readonly recentSummaries = new Map<
    string,
    { summary: SessionSummary; at: number; seq: number; lastActiveSeq: number }
  >()
  /** Monotonic sequence for cached summaries so pre-send cache entries cannot settle new dispatches. */
  private summarySeq = 0
  /** In-flight create/send calls that need bridge events enabled before their bridge ack returns. */
  private pendingDispatches = 0
  /** In-flight `stopRemoteSession` guards keyed by `${originSessionId ?? '*'}\0${hostId}\0${sessionId}`. */
  private readonly stoppingRemote = new Map<string, number>()
  /** Last known paired remote hosts, preserved as offline on bridge discovery timeouts. */
  private remoteTargetsCache: HostBridgeTarget[] = []
  private loaded = false
  private eventsNeeded = false
  private saveChain: Promise<void> = Promise.resolve()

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
    void this.handleRemoteSessionSummary(hostId, cached.summary)
  }

  constructor(private readonly deps: SessionDispatcherDeps) {
    this.now = deps.now ?? Date.now
    this.ledgerFile = path.join(deps.userDataPath, 'state', 'dispatches.json')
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
    const degraded = this.remoteTargetsCache.map((target) => ({
      ...target,
      online: false,
      load: null,
    }))
    this.remoteTargetsCache = degraded
    return degraded
  }

  /** The local host and every paired host; pairing grants access, so nothing is hidden. */
  async listTargets(): Promise<HostBridgeTarget[]> {
    const localProjects = this.deps
      .projects()
      .filter((project) => !project.missing && !project.archivedAt)
      .map((project) => ({ path: project.path, name: project.name }))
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
    const localTarget: HostBridgeTarget = {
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
    if (!this.deps.bridge) return [localTarget]
    let answer: HostBridgeAnswer
    try {
      answer = await this.deps.bridge({ kind: 'list_targets' })
    } catch {
      return [localTarget, ...this.degradeCachedRemoteTargets()]
    }
    if (!answer.ok || !Array.isArray(answer.data)) {
      return [localTarget, ...this.degradeCachedRemoteTargets()]
    }
    const remotes = this.applyRemoteTargets(answer.data as HostBridgeTarget[])
    return [localTarget, ...remotes]
  }

  /** Resolves a host reference (id, display name, `local` or null) to a target. */
  async resolveHost(hostRef: string | null | undefined): Promise<HostBridgeTarget> {
    const targets = await this.listTargets()
    const local = targets[0]!
    if (isLocalHostRef(hostRef, local.name)) return local
    const clean = hostRef!.trim()
    const exactId = targets.find((item) => item.hostId === clean)
    if (exactId) return exactId
    const lower = clean.toLowerCase()
    const byName = targets.find((item) => item.name.trim().toLowerCase() === lower)
    if (byName) return byName
    const available = targets
      .map(
        (item) => `${item.name} (${item.hostId ?? 'local'}, ${item.online ? 'online' : 'offline'})`,
      )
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

  private remoteHostContext(hostId: string): { hostId: string; hostName?: string } {
    const cached = this.remoteTargetsCache.find((target) => target.hostId === hostId)
    return cached?.name ? { hostId, hostName: cached.name } : { hostId }
  }

  /** Turns a missing bridge or a failed answer into a HostError. */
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

  async listRemoteAgents(hostId: string, agentId?: AgentId): Promise<RemoteAgentCatalog> {
    return this.callBridge<RemoteAgentCatalog>({
      kind: 'list_agents',
      hostId,
      ...(agentId ? { agentId } : {}),
    })
  }

  async listRemoteSessions(hostId: string, projectPath?: string): Promise<SessionSummary[]> {
    return this.callBridge<SessionSummary[]>({
      kind: 'list_sessions',
      hostId,
      ...(projectPath ? { projectPath } : {}),
    })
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
    report: boolean
  }): Promise<{ summary: SessionSummary; delegationId: string }> {
    await this.load()
    if (!params.targetHost.hostId) {
      throw invalidParams('startRemoteFromTool requires a remote hostId.')
    }
    if (!params.targetHost.online) {
      throw new HostError('unavailable', `Host "${params.targetHost.name}" is offline.`)
    }
    const localHostId = this.deps.hostId().trim() || 'local'
    const localHostName = this.deps.hostName().trim()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const from: FromSession = {
      sessionId: params.originSessionId,
      title: originTitle,
      hostId: localHostId,
      ...(localHostName ? { hostName: localHostName } : {}),
      ...(params.report ? {} : { report: false }),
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
              base: 'HEAD',
              ...(resolvedRepositories ? { repositories: resolvedRepositories } : {}),
            },
          }
        : {}),
      from,
      remoteStartedBy: {
        hostId: localHostId,
        ...(localHostName ? { hostName: localHostName } : {}),
        sessionId: params.originSessionId,
      },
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
      created = await this.callBridge<SessionSummary>({
        kind: 'create_session',
        hostId: params.targetHost.hostId,
        params: createParams,
      })

      delegationId = `rdisp-${randomUUID()}`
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
        settled: false,
        status: created.status,
        round: 1,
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
    targetHost: HostBridgeTarget
    targetSessionId: string
    text: string
    now: boolean
    report: boolean
    /** Set when a Bot writes into one of the user's sessions there, at most at its level. */
    bot?: FromBot
    /** True when `bot` only attributes a follow-up to the Bot's own `bot_work` session. */
    ownBotWork?: boolean
  }): Promise<RemoteToolDelivery> {
    await this.load()
    if (!params.targetHost.hostId) {
      throw invalidParams('sendRemoteFromTool requires a remote hostId.')
    }
    if (!params.targetHost.online) {
      throw new HostError('unavailable', `Host "${params.targetHost.name}" is offline.`)
    }
    const localHostId = this.deps.hostId()
    const localHostName = this.deps.hostName()
    const originTitle = this.deps.sessionTitle(params.originSessionId)
    const from: FromSession = {
      sessionId: params.originSessionId,
      title: originTitle,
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
    const cacheKey = this.summaryCacheKey(params.targetHost.hostId, params.targetSessionId)
    const cachedBefore = params.report ? this.recentSummaries.get(cacheKey) : undefined
    const minSummarySeq = this.summarySeq
    if (params.report) {
      // Enable bridge event forwarding before sending so a `running` or fast terminal summary
      // emitted before the send ack is captured instead of dropped.
      this.pendingDispatches++
      this.syncEventsNeeded()
    }
    let delivery: RemoteToolDelivery
    try {
      delivery = await this.callBridge<RemoteToolDelivery>({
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
        const baseLastTurnAt =
          inspectTurnAt !== null && cachedTurnAt !== null
            ? Math.max(inspectTurnAt, cachedTurnAt)
            : (inspectTurnAt ?? cachedTurnAt)
        const cachedAfter = this.recentSummaries.get(cacheKey)
        const sawActiveAfterSend = (cachedAfter?.lastActiveSeq ?? 0) > minSummarySeq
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
            params.targetHost.agents.find((a) => a.id === targetSummary?.agentId)?.name ??
            targetSummary?.agentId ??
            'Agent',
          targetTitle: targetSummary?.title ?? latest?.targetTitle ?? 'Untitled session',
          report: true,
          startedAt: now,
          sawActive: sawActiveAfterSend,
          baseLastTurnAt,
          settled: false,
          status: 'running',
          round: nextRound,
        }
        this.dispatches.set(record.id, record)
        this.pruneAndPersist()
        this.syncEventsNeeded()
        this.replayCachedSummary(params.targetHost.hostId, params.targetSessionId, minSummarySeq)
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
    if (!host.online || !host.hostId) {
      throw new HostError('unavailable', `Host "${params.targetHostName ?? host.name}" is offline.`)
    }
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
      })

      targetHostName = params.targetHostName?.trim() || host.name
      targetProjectName =
        params.targetProjectName ??
        (params.targetProjectPath ? basenameOf(params.targetProjectPath) : null)
      targetAgentName =
        params.targetAgentName ??
        host.agents.find((a) => a.id === params.targetAgentId)?.name ??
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
        baseLastTurnAt: created.lastTurn?.endedAt ?? null,
        settled: false,
        status: created.status,
        round: 1,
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
      const lastActiveSeq = ACTIVE_DISPATCH_STATUSES.has(event.summary.status)
        ? seq
        : (prev?.lastActiveSeq ?? 0)
      this.recentSummaries.set(key, {
        summary: event.summary,
        at: now,
        seq,
        lastActiveSeq,
      })
      if (this.recentSummaries.size > 128) {
        for (const [k, v] of this.recentSummaries) {
          if (now - v.at > 15_000) this.recentSummaries.delete(k)
        }
      }
      await this.handleRemoteSessionSummary(event.hostId, event.summary)
      return
    }
    if (event.kind === 'session_removed') {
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
      return
    }
    if (event.kind === 'host_offline') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((target) =>
        target.hostId === event.hostId ? { ...target, online: false, load: null } : target,
      )
      return
    }
    if (event.kind === 'host_online') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((target) =>
        target.hostId === event.hostId
          ? { ...target, online: true, name: event.hostName.trim() || target.name }
          : target,
      )
      // Reconcile open dispatches on reconnect, in case one ended while the host was offline.
      const pending = [...this.dispatches.values()].filter(
        (item) => !item.settled && item.targetHostId === event.hostId,
      )
      if (pending.length === 0) return
      const sessions = await this.listRemoteSessions(event.hostId).catch(() => null)
      if (!sessions) return
      const byId = new Map(sessions.map((s) => [s.id, s]))
      for (const item of pending) {
        const live = byId.get(item.targetSessionId)
        if (!live) {
          await this.settleDispatch(
            item,
            'failed',
            null,
            'The delegated session is no longer present on the target host.',
          )
        } else {
          await this.handleRemoteSessionSummary(event.hostId, live)
        }
      }
    }
  }

  private async handleRemoteSessionSummary(hostId: string, summary: SessionSummary): Promise<void> {
    const matched = [...this.dispatches.values()].filter(
      (item) =>
        !item.settled && item.targetHostId === hostId && item.targetSessionId === summary.id,
    )
    if (matched.length === 0) return

    let dirty = false
    for (const item of matched) {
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
        if (!item.sawActive) {
          item.sawActive = true
          dirty = true
        }
        continue
      }
      const turnEndedAt = summary.lastTurn?.endedAt ?? null
      const hasNewTurn =
        summary.lastTurn != null &&
        (item.baseLastTurnAt === null ||
          (turnEndedAt !== null && turnEndedAt > item.baseLastTurnAt))
      if (
        summary.status === 'failed' ||
        summary.status === 'auth_required' ||
        summary.attention === 'error' ||
        (summary.lastTurn?.reason === 'failed' && (item.sawActive || hasNewTurn))
      ) {
        const errorText =
          summary.status === 'auth_required'
            ? `${item.targetAgentName} needs sign-in on ${item.targetHostName}.`
            : 'The remote turn failed.'
        await this.settleDispatch(item, 'failed', null, errorText)
        continue
      }
      if (summary.lastTurn?.reason === 'cancelled' && (item.sawActive || hasNewTurn)) {
        await this.settleDispatch(item, 'stopped', 'cancelled', 'The remote turn was stopped.')
        continue
      }
      if (
        (summary.status === 'ready' || summary.status === 'closed') &&
        (item.sawActive || hasNewTurn)
      ) {
        await this.settleDispatch(item, 'completed', 'end_turn', null)
      }
    }
    if (dirty) {
      this.pruneAndPersist()
    }
  }

  private async settleDispatch(
    item: PersistedRemoteDispatch,
    outcome: 'completed' | 'failed' | 'stopped',
    stopReason: StopReason | null,
    errorText: string | null,
    options?: { deliverReport?: boolean },
  ): Promise<void> {
    if (item.settled) return
    item.settled = true
    item.settledAt = this.now()
    item.status = outcome === 'failed' ? 'failed' : 'ready'
    this.pruneAndPersist()
    this.syncEventsNeeded()

    let excerpt: string | undefined
    if (outcome === 'completed') {
      const inspected = await this.inspectRemoteSession(
        item.targetHostId,
        item.targetSessionId,
      ).catch(() => null)
      if (inspected?.lastReply) {
        excerpt = clampLine(inspected.lastReply, MAX_SUMMARY_CHARS)
      }
    }

    // 1. Write or update the origin's completion or failure card, for manual and agent dispatches.
    if (item.kind === 'manual' || item.id.startsWith('rdisp-')) {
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
        })
        .catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Failed to deliver remote report to ${item.originSessionId}: ${formatPortErrorMessage(error)}`,
          )
        })
    }
  }

  private syncEventsNeeded(): void {
    const needed =
      this.pendingDispatches > 0 || [...this.dispatches.values()].some((item) => !item.settled)
    if (needed === this.eventsNeeded) return
    this.eventsNeeded = needed
    this.deps.onEventsNeeded?.(needed)
  }

  private pruneAndPersist(): void {
    if (this.dispatches.size > MAX_KEPT_DISPATCHES) {
      const sorted = [...this.dispatches.values()].sort((a, b) => b.startedAt - a.startedAt)
      const keep = new Set(
        sorted
          .filter((item) => !item.settled)
          .concat(sorted.filter((item) => item.settled).slice(0, MAX_KEPT_DISPATCHES))
          .slice(0, MAX_KEPT_DISPATCHES)
          .map((item) => item.id),
      )
      for (const id of [...this.dispatches.keys()]) {
        if (!keep.has(id)) this.dispatches.delete(id)
      }
    }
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
