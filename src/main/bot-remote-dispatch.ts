// 桌面端主进程与 Headless Daemon 共用的 Bot 跨主机调度与远端桥接分发器：
// 统一路由全部 BotRemoteCall 变体，透传权限范围与归属元数据，对旧版远端主机安全降级，
// 并借助 TypeScript 穷尽检查防止桌面端与 Daemon 再次出现分支漂移。

import path from 'node:path'
import {
  MAX_ARCHIVED_LIST_LIMIT,
  type AgentStatus,
  type ArchivedSessionsPage,
  type ArchivedSessionsStats,
  type Project,
  type SessionSummary,
  type SessionSummaryResult,
} from '@shared/agent-host'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import {
  botProjectBasename,
  checkBotExtraFolderSafety,
  countHostWorkingSessions,
  isHomeRelativeBotFolderPath,
  isRestrictedBotScope,
  lastTurnError,
  type BotAccountContextData,
  type BotCheckFolderResult,
  type BotGrantLevel,
  type BotHostTarget,
  type BotList,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRemoteEvent,
  type BotRemoteRequestSessionMatch,
  type BotWorkSessionState,
} from '@shared/bots'
import type { RemoteHostBots } from '@shared/bot-remote-handoff'
import {
  botWorktreeForLevel,
  grantLevelOfScope,
  grantLevelOfWorkflowPermission,
  isTrustedBotWorkSource,
  minGrantLevel,
  requestedModeGrantLevel,
  scopeLevelOf,
  workflowPermissionOfGrantLevel,
} from '@shared/bot-grants'
import { workerOfSummary } from '@shared/bot-worker'
import { EMPTY_TURN, endedEmpty } from '@shared/empty-reply'
import {
  messageContent,
  resolveRemoteHostTargetProjects,
  resolveToolAgentStatus,
} from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import { isBotWorkRulesContext } from '@shared/prompt-headers'
import { formatPortErrorMessage, isPortError } from '@shared/port-rpc'
import type { PathCompletion } from '@shared/remote/host-admin'
import { hostDisplayName, isHostOnDemandStandby, type HostStatus } from '@shared/remote/hosts'
import {
  ARCHIVED_SESSIONS_LAZY_FEATURE,
  SESSION_AUTHORIZED_ROOT_FEATURE,
  SESSION_SCOPE_FEATURE,
} from '@shared/remote/protocol'
import type { SessionSnapshot, ThreadEntry } from '@shared/thread'
import {
  ATTACHMENT_UPDATE_HINT,
  messageNeedsUpdate,
  moveNeedsUpdate,
  resumeUnsure,
  supportsVerifiedBotMove,
  tellsRepeats,
} from './outdated-host'

export type BotDispatchRemoteCall = Extract<BotRemoteCall, { kind: 'dispatch_session' }>
export type BotCheckFolderRemoteCall = Extract<BotRemoteCall, { kind: 'check_folder' }>

/**
 * Per-host probe timeout for remote target discovery (well under the 10s bridge timeout) so one
 * hung or reconnecting peer degrades only itself without dropping healthy paired hosts.
 */
export const REMOTE_HOST_DISCOVERY_TIMEOUT_MS = 3_500

function settleWithinTimeout<T extends readonly unknown[]>(
  tasks: { [K in keyof T]: () => Promise<T[K]> },
  timeoutMs: number,
): Promise<{ [K in keyof T]: PromiseSettledResult<T[K]> }> {
  const count = tasks.length
  if (count === 0) {
    return Promise.resolve([] as unknown as { [K in keyof T]: PromiseSettledResult<T[K]> })
  }
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REMOTE_HOST_DISCOVERY_TIMEOUT_MS
  return new Promise((resolve) => {
    const timeoutError = new Error(`Remote host discovery timed out after ${effectiveTimeoutMs} ms`)
    const results: PromiseSettledResult<unknown>[] = Array.from({ length: count }, () => ({
      status: 'rejected' as const,
      reason: timeoutError,
    }))
    let remaining = count
    let finished = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (finished) return
      finished = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      resolve(results as { [K in keyof T]: PromiseSettledResult<T[K]> })
    }
    timer = setTimeout(finish, effectiveTimeoutMs)
    timer.unref?.()

    for (let i = 0; i < count; i++) {
      let promise: Promise<unknown>
      try {
        promise = Promise.resolve(tasks[i]!())
      } catch (error) {
        promise = Promise.reject(error)
      }
      promise.then(
        (value) => {
          if (finished) return
          results[i] = { status: 'fulfilled', value }
          remaining -= 1
          if (remaining === 0) finish()
        },
        (reason: unknown) => {
          if (finished) return
          results[i] = { status: 'rejected', reason }
          remaining -= 1
          if (remaining === 0) finish()
        },
      )
    }
  })
}

/**
 * Builds live `BotHostTarget` snapshots for paired remote hosts. `load.workingSessions` uses
 * `countHostWorkingSessions` so local and remote hosts report the same active session count
 * (listed non-routine/non-task sessions in starting, running, or awaiting_permission status).
 */
export async function listRemoteBotTargets(params: {
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  /** Per-host timeout (ms) for discovery probes; defaults to `REMOTE_HOST_DISCOVERY_TIMEOUT_MS`. */
  perHostTimeoutMs?: number
}): Promise<BotHostTarget[]> {
  const {
    hosts,
    openHostIds,
    callHost,
    perHostTimeoutMs = REMOTE_HOST_DISCOVERY_TIMEOUT_MS,
  } = params
  const known = hosts.filter((h) => !h.removed)
  return Promise.all(
    known.map(async (h): Promise<BotHostTarget> => {
      const online = openHostIds.has(h.id)
      if (!online) {
        return {
          hostId: h.id,
          name: hostDisplayName(h),
          platform: h.platform,
          ...(h.version ? { version: h.version } : {}),
          online: false,
          ...(isHostOnDemandStandby(h) ? { onDemand: true as const } : {}),
          self: false,
          projects: [],
          agents: [],
          load: null,
        }
      }
      const startedAt = Date.now()
      const [projRes, agentRes, sessRes] = await settleWithinTimeout(
        [
          () => callHost(h.id, 'projects.list', undefined) as Promise<Project[]>,
          () => callHost(h.id, 'agents.list', undefined) as Promise<AgentStatus[]>,
          () =>
            callHost(
              h.id,
              'sessions.list',
              remoteHostSupportsArchivedSessionsLazy(h) ? { excludeArchived: true } : {},
            ) as Promise<SessionSummary[]>,
        ] as const,
        perHostTimeoutMs,
      )
      const anyProbeSucceeded =
        projRes.status === 'fulfilled' ||
        agentRes.status === 'fulfilled' ||
        sessRes.status === 'fulfilled'
      if (!anyProbeSucceeded) {
        return {
          hostId: h.id,
          name: hostDisplayName(h),
          platform: h.platform,
          ...(h.version ? { version: h.version } : {}),
          online: false,
          ...(isHostOnDemandStandby(h) ? { onDemand: true as const } : {}),
          self: false,
          projects: [],
          agents: [],
          load: null,
        }
      }
      const rawProjects =
        projRes.status === 'fulfilled' && Array.isArray(projRes.value)
          ? projRes.value.filter((p) => !p.missing)
          : []
      const remainingTimeoutMs = Math.max(0, perHostTimeoutMs - (Date.now() - startedAt))
      const projects = await resolveRemoteHostTargetProjects({
        hostId: h.id,
        platform: h.platform,
        projects: rawProjects,
        callHost,
        timeoutMs: remainingTimeoutMs,
      })
      const agents =
        agentRes.status === 'fulfilled' && Array.isArray(agentRes.value)
          ? agentRes.value
              .filter((a) => !a.disabled && !a.uninstalled)
              .map((a) => ({
                id: a.id,
                name: a.name,
                ready:
                  (a.state === 'ready' || a.state === 'available') &&
                  resolveToolAgentStatus(a) === 'ready',
                mcp: a.kettuServer?.runs !== false && a.capabilities?.mcpHttp !== false,
              }))
          : []
      const workingSessions =
        sessRes.status === 'fulfilled' && Array.isArray(sessRes.value)
          ? countHostWorkingSessions(sessRes.value)
          : 0
      return {
        hostId: h.id,
        name: hostDisplayName(h),
        platform: h.platform,
        ...(h.version ? { version: h.version } : {}),
        online: true,
        self: false,
        projects,
        agents,
        load: { cpuPct: null, memPct: null, workingSessions },
      }
    }),
  )
}

/** Whether the connected remote host advertises `sessions.create` scope enforcement support. */
export function remoteHostSupportsSessionScope(host: HostStatus | undefined): boolean {
  return (
    host?.connection.state === 'online' &&
    host.connection.features?.includes(SESSION_SCOPE_FEATURE) === true
  )
}

/** Whether the connected remote host advertises `sessions.create` authorized-root containment support. */
export function remoteHostSupportsAuthorizedRoot(host: HostStatus | undefined): boolean {
  return (
    host?.connection.state === 'online' &&
    host.connection.features?.includes(SESSION_AUTHORIZED_ROOT_FEATURE) === true
  )
}

/** Whether the connected remote host advertises lazy archived session RPC support. */
export function remoteHostSupportsArchivedSessionsLazy(host: HostStatus | undefined): boolean {
  return (
    host?.connection.state === 'online' &&
    host.connection.features?.includes(ARCHIVED_SESSIONS_LAZY_FEATURE) === true
  )
}

function remoteDispatchResult(created: SessionSummary): {
  sessionId: string
  branch: string | null
  worktree?: boolean
  baseBranch?: string | null
  missingTools?: string[]
} {
  const wt = created.worktree
  const worktree =
    wt !== undefined
      ? wt.path !== '' && wt.state !== 'gone' && wt.state !== 'removed'
      : 'origin' in created
        ? false
        : undefined
  const baseBranch = wt ? normalizeWorktreeBaseBranch(wt.base) : undefined
  return {
    sessionId: created.id,
    branch: created.branch,
    ...(worktree !== undefined ? { worktree } : {}),
    ...(baseBranch !== undefined && baseBranch !== null ? { baseBranch } : {}),
    ...(created.missingBotTools?.length ? { missingTools: created.missingBotTools } : {}),
  }
}

/**
 * Dispatches a Bot work session to an online remote host, forwarding `scope`, `bot`, and `title`.
 * Refuses the dispatch (fail-closed) if the Bot requires permission scope enforcement and the
 * remote host runs an older Kettu version without `SESSION_SCOPE_FEATURE` support.
 */
export async function dispatchRemoteBotSession(params: {
  call: BotDispatchRemoteCall
  host: HostStatus | undefined
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, host, callHost } = params
  const hostLabel = host ? hostDisplayName(host) : call.hostId

  const isTrustedBotSource =
    call.from?.outside !== true && isTrustedBotWorkSource(call.bot.sourceKind)
  const modeLevel = isTrustedBotSource ? requestedModeGrantLevel(call.agentId, call.mode) : null
  const explicitReadOnly = modeLevel === 'read'
  const rawOwnerTier = explicitReadOnly
    ? null
    : isTrustedBotSource
      ? (call.permissionMode ?? null)
      : null
  const ownerTier =
    rawOwnerTier !== null && modeLevel !== null
      ? workflowPermissionOfGrantLevel(
          minGrantLevel(grantLevelOfWorkflowPermission(rawOwnerTier), modeLevel),
        )
      : rawOwnerTier
  const narrowedScopeLevel =
    modeLevel !== null
      ? minGrantLevel(
          grantLevelOfScope(call.scope.level),
          modeLevel === 'full' ? 'commands' : modeLevel,
        )
      : null
  const effectiveScope =
    narrowedScopeLevel !== null
      ? {
          level: scopeLevelOf(narrowedScopeLevel as Exclude<BotGrantLevel, 'full'>),
          web: explicitReadOnly ? true : call.scope.web,
        }
      : call.scope
  const needsScopeGuard = ownerTier !== 'full-access' && isRestrictedBotScope(effectiveScope)
  if (needsScopeGuard && !remoteHostSupportsSessionScope(host)) {
    return {
      ok: false,
      code: 'failed',
      message: `Remote computer "${hostLabel}" is running an older version of Kettu that does not enforce Bot permission scopes. Upgrade Kettu on "${hostLabel}" before dispatching work there.`,
    }
  }
  let authorizedRoots: string[] | undefined
  if (call.authorizedRoots !== undefined) {
    if (!Array.isArray(call.authorizedRoots) || call.authorizedRoots.length === 0) {
      return {
        ok: false,
        code: 'failed',
        message: 'Remote Bot dispatch requires at least one authorized root path.',
      }
    }
    if (!remoteHostSupportsAuthorizedRoot(host)) {
      return {
        ok: false,
        code: 'failed',
        message: `Remote computer "${hostLabel}" is running an older version of Kettu that does not verify Bot authorized root containment for subdirectories. Upgrade Kettu on "${hostLabel}" before dispatching work there.`,
      }
    }
    authorizedRoots = call.authorizedRoots
  }

  const options: Record<string, string | boolean> = {}
  if (call.model) options.model = call.model
  if (call.effort) options.thought_level = call.effort
  if (isTrustedBotSource && call.mode) options.mode = call.mode
  if (call.serviceTier) options.service_tier = call.serviceTier
  const effectiveLevel = explicitReadOnly
    ? 'read'
    : ownerTier !== null
      ? grantLevelOfWorkflowPermission(ownerTier)
      : grantLevelOfScope(effectiveScope.level)
  const useWorktree = botWorktreeForLevel(effectiveLevel, { extraFolder: call.extraFolder })
  const targetPlatform: Platform = host?.platform ?? 'linux'
  const resolvedRepositories =
    useWorktree && call.repositories && call.repositories.length > 0
      ? (() => {
          const targetPath = targetPlatform === 'win32' ? path.win32 : path.posix
          return call.repositories.map((repo) =>
            targetPath.isAbsolute(repo) ? repo : targetPath.resolve(call.projectPath, repo),
          )
        })()
      : undefined

  const createPayload: Record<string, unknown> = {
    agentId: call.agentId,
    projectPath: call.projectPath,
    prompt: messageContent(call.prompt),
    title: call.title,
    scope: effectiveScope,
    ...(ownerTier ? { permissionMode: ownerTier } : {}),
    bot: call.bot,
    // Hosts before it ignore it, and older hosts that reject `from` are retried without it below.
    ...(call.from ? { from: call.from } : {}),
    // Hosts before it ignore it, and their work just has no delivery card.
    ...((useWorktree || isBotWorkRulesContext(call.context)) && call.context
      ? { botContext: call.context }
      : {}),
    ...(useWorktree && call.currentBranch ? { currentBranch: true } : {}),
    // Hosts before it ignore it, and give the session everything they have for all sessions.
    ...(call.tools ? { botTools: call.tools } : {}),
    ...(call.extraFolder ? { registerProject: false } : {}),
    ...(authorizedRoots !== undefined ? { authorizedRoots } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
    ...(call.role ? { role: call.role } : {}),
    ...(useWorktree
      ? {
          worktree: {
            base: call.baseBranch ?? 'HEAD',
            ...(resolvedRepositories ? { repositories: resolvedRepositories } : {}),
          },
        }
      : {}),
  }

  try {
    const created = (await callHost(
      call.hostId,
      'sessions.create',
      createPayload,
    )) as SessionSummary
    return { ok: true, data: remoteDispatchResult(created) }
  } catch (error) {
    if (
      call.from &&
      // Someone else's text must not start work that no longer says so.
      !call.from.outside &&
      isPortError(error) &&
      error.code === 'invalid_params' &&
      /from|session origin/i.test(error.message)
    ) {
      try {
        const retryPayload = { ...createPayload }
        delete retryPayload.from
        const created = (await callHost(
          call.hostId,
          'sessions.create',
          retryPayload,
        )) as SessionSummary
        return { ok: true, data: remoteDispatchResult(created) }
      } catch (retryError) {
        return botRemoteErrorAnswer(retryError)
      }
    }
    if (
      isPortError(error) &&
      error.code === 'invalid_params' &&
      authorizedRoots !== undefined &&
      /authorizedRoot/i.test(error.message) &&
      !/traversal|\.\./i.test(error.message)
    ) {
      return {
        ok: false,
        code: 'failed',
        message: `Remote computer "${hostLabel}" rejected Bot authorized root parameters (${error.message}). Upgrade Kettu on "${hostLabel}" to enforce Bot directory containment.`,
      }
    }
    if (
      isPortError(error) &&
      error.code === 'invalid_params' &&
      isRestrictedBotScope(call.scope) &&
      !/worktree|repositor|role|base|branch|ref|commit|traversal|\.\.|工作树|仓库|角色|基准|分支|提交/i.test(
        error.message,
      )
    ) {
      return {
        ok: false,
        code: 'failed',
        message: `Remote computer "${hostLabel}" rejected Bot scope parameters (${error.message}). Upgrade Kettu on "${hostLabel}" to enforce Bot permissions.`,
      }
    }
    return botRemoteErrorAnswer(error)
  }
}

/** Extracts a readable message from an Error, plain PortError object, or structured error value. */
function remoteErrorMessage(error: unknown): string {
  return formatPortErrorMessage(error)
}

/** 判断远端异常是否代表目标主机离线、连接断开或不可达。 */
export function isRemoteOfflineError(error: unknown, message: string): boolean {
  if (isPortError(error)) {
    if (error.code === 'host_offline' || error.code === 'host_restarted') return true
    // Explicit non-transport application errors must not be misclassified as host-offline.
    if (
      error.code === 'invalid_params' ||
      error.code === 'agent_unavailable' ||
      error.code === 'forbidden' ||
      error.code === 'restricted' ||
      error.code === 'conflict' ||
      error.code === 'not_found' ||
      error.code === 'timeout'
    ) {
      return false
    }
  }
  // A closed stream or named peer is a transport failure. A missing store alone is not.
  return (
    /^(?:offline|disconnected|not connected|stream (?:is )?closed)\.?$/i.test(message) ||
    /\b(?:host(?: "[^"]+"| \S+)?|stream \S+|peer|transport|channel) (?:is |was )?(?:currently )?(?:offline|disconnect(?:ed)?|closed|not open|not connected|not running)\b/i.test(
      message,
    ) ||
    /\b(?:host(?: service)?|connection|(?:web)?socket|link|port|data lane) (?:is |was )?(?:offline|disconnected|closed|unavailable|not open|not connected|not running)\b/i.test(
      message,
    )
  )
}

/** 将远端 RPC 异常统一映射为结构化 BotRemoteAnswer 错误码。 */
export function botRemoteErrorAnswer(error: unknown): BotRemoteAnswer {
  if (isPortError(error) && error.code === 'not_found') {
    return { ok: false, code: 'not_found', message: error.message }
  }
  const message = remoteErrorMessage(error)
  if (isPortError(error) && error.code === 'timeout') {
    return { ok: false, code: 'timeout', message }
  }
  return {
    ok: false,
    code: isRemoteOfflineError(error, message) ? 'offline' : 'failed',
    message,
  }
}

function isUnknownRemoteMethod(error: unknown): boolean {
  if (isPortError(error)) {
    return error.code === 'unknown_method' || /unknown method/i.test(error.message)
  }
  const message = formatPortErrorMessage(error)
  return /unknown method|not implemented|no handler/i.test(message)
}

function ensureTrailingSeparator(value: string, platform: Platform): string {
  const sep = platform === 'win32' ? '\\' : '/'
  return value.endsWith('/') || (platform === 'win32' && value.endsWith('\\'))
    ? value
    : `${value}${sep}`
}

/**
 * Validates that a remote folder exists, is a directory, and passes Bot extra-folder safety rules.
 * Prefers the remote host's `bots.checkFolder` RPC (which checks `realpath`, remote home dir, and
 * remote Kettu data path), falling back to `paths.complete` on older remote hosts.
 */
export async function checkRemoteBotFolder(params: {
  call: BotCheckFolderRemoteCall
  host: HostStatus | undefined
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, host, callHost } = params
  const platform: Platform = host?.platform ?? 'linux'
  const trimmed = call.path.trim()

  const preCheck = checkBotExtraFolderSafety(trimmed, platform, { allowHomePrefix: true })
  if (!preCheck.ok) {
    const denied: BotCheckFolderResult = {
      ok: false,
      code: preCheck.code,
      reason: preCheck.reason,
    }
    return { ok: true, data: denied }
  }

  try {
    const remoteResult = (await callHost(call.hostId, 'bots.checkFolder', {
      hostId: null,
      path: trimmed,
    })) as BotCheckFolderResult
    if (remoteResult && typeof remoteResult === 'object' && 'ok' in remoteResult) {
      if (remoteResult.ok) {
        const finalSafety = checkBotExtraFolderSafety(remoteResult.path, platform)
        if (!finalSafety.ok) {
          return {
            ok: true,
            data: {
              ok: false,
              code: finalSafety.code,
              reason: finalSafety.reason,
            } satisfies BotCheckFolderResult,
          }
        }
      }
      return { ok: true, data: remoteResult }
    }
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) {
      return botRemoteErrorAnswer(error)
    }
  }

  // Fallback for older remote hosts that do not yet expose `bots.checkFolder`: probe via `paths.complete`.
  try {
    const completion = (await callHost(call.hostId, 'paths.complete', {
      path: trimmed,
    })) as PathCompletion
    if (!completion?.exact) {
      const hostLabel = host ? hostDisplayName(host) : call.hostId
      return {
        ok: true,
        data: {
          ok: false,
          code: 'not_found',
          reason: `Folder "${trimmed}" does not exist on "${hostLabel}".`,
        } satisfies BotCheckFolderResult,
      }
    }
    if (completion.exact.kind !== 'folder') {
      return {
        ok: true,
        data: {
          ok: false,
          code: 'not_directory',
          reason: `Path "${trimmed}" is not a folder.`,
        } satisfies BotCheckFolderResult,
      }
    }
    let resolvedPath = trimmed
    if (isHomeRelativeBotFolderPath(trimmed, platform)) {
      const expanded = (await callHost(call.hostId, 'paths.complete', {
        path: ensureTrailingSeparator(trimmed, platform),
      })) as PathCompletion
      if (expanded?.folder) resolvedPath = expanded.folder
    }
    const finalSafety = checkBotExtraFolderSafety(resolvedPath, platform)
    if (!finalSafety.ok) {
      return {
        ok: true,
        data: {
          ok: false,
          code: finalSafety.code,
          reason: finalSafety.reason,
        } satisfies BotCheckFolderResult,
      }
    }
    return {
      ok: true,
      data: {
        ok: true,
        path: resolvedPath,
        name: botProjectBasename(resolvedPath, platform),
      } satisfies BotCheckFolderResult,
    }
  } catch (error) {
    return botRemoteErrorAnswer(error)
  }
}

export type BotStopRemoteCall = Extract<BotRemoteCall, { kind: 'stop_session' }>
export type BotSendRemoteCall = Extract<BotRemoteCall, { kind: 'send_session' }>
export type BotArchiveRemoteCall = Extract<BotRemoteCall, { kind: 'archive_session' }>
export type BotDeleteRemoteCall = Extract<BotRemoteCall, { kind: 'delete_session' }>
export type BotDetachRemoteCall = Extract<BotRemoteCall, { kind: 'detach_session' }>
export type BotSessionStateRemoteCall = Extract<BotRemoteCall, { kind: 'session_state' }>
export type BotFindRequestSessionRemoteCall = Extract<
  BotRemoteCall,
  { kind: 'find_request_session' }
>
export type BotReadWorkRequestsRemoteCall = Extract<BotRemoteCall, { kind: 'read_work_requests' }>
export type BotRespondPermissionRemoteCall = Extract<BotRemoteCall, { kind: 'respond_permission' }>
export type BotCopyWorkRemoteCall = Extract<BotRemoteCall, { kind: 'copy_work_session' }>
export type BotWorkDeliveryRemoteCall = Extract<BotRemoteCall, { kind: 'work_delivery' }>
export type BotMoveRemoteCall = Extract<BotRemoteCall, { kind: 'move_bot' }>
export type BotReadSessionReplyRemoteCall = Extract<BotRemoteCall, { kind: 'read_session_reply' }>

/** Reads, answers or cleans up the delivery of a Bot's work session on another computer. */
export async function remoteBotWorkDelivery(params: {
  call: BotWorkDeliveryRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const payload: Partial<BotWorkDeliveryRemoteCall> = { ...call }
  delete payload.kind
  delete payload.hostId
  return { ok: true, data: await callHost(call.hostId, 'sessions.botWorkDelivery', payload) }
}

/**
 * Sends a follow-up message from a Bot to its remote work session. A host that cannot take who it
 * comes from and its level gets nothing: its plain queue would run the text as the user's own.
 */
export async function sendRemoteBotSession(params: {
  call: BotSendRemoteCall
  hosts: readonly HostStatus[]
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, hosts, callHost } = params
  const { requestId } = call
  if (call.again && requestId !== undefined) {
    const unsure = (): BotRemoteAnswer => ({
      ok: false,
      code: 'unsure',
      message: resumeUnsure(hosts, call.hostId),
    })
    if (!tellsRepeats(hosts, call.hostId)) return unsure()
    try {
      const { sent } = (await callHost(call.hostId, 'sessions.checkSend', {
        scope: call.sessionId,
        requestId,
      })) as { sent: boolean }
      if (sent) return { ok: true, data: { delivered: 'queued', arrived: true } }
    } catch (error) {
      if (!isUnknownRemoteMethod(error)) throw error
      return unsure()
    }
  }
  try {
    const delivery = await callHost(call.hostId, 'sessions.toolSend', {
      sessionId: call.sessionId,
      text: call.text,
      ...(call.from ? { from: call.from } : {}),
      now: call.now === true,
      ...(requestId !== undefined ? { requestId } : {}),
    })
    return { ok: true, data: delivery ?? null }
  } catch (error) {
    if (Array.isArray(call.text) && isPortError(error) && error.code === 'invalid_params') {
      return { ok: false, code: 'outdated', message: `${ATTACHMENT_UPDATE_HINT} ${error.message}` }
    }
    if (!isUnknownRemoteMethod(error)) throw error
    return { ok: false, code: 'outdated', message: messageNeedsUpdate(hosts, call.hostId) }
  }
}

/** Archives a remote Bot work session through the tool RPC, falling back on older hosts. */
export async function archiveRemoteBotSession(params: {
  call: BotArchiveRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  try {
    await callHost(call.hostId, 'sessions.toolArchive', {
      sessionId: call.sessionId,
      subSessions: true,
      ...(call.summary ? { summary: call.summary } : {}),
    })
  } catch (error) {
    if (call.summary || !isUnknownRemoteMethod(error)) throw error
    await callHost(call.hostId, 'sessions.archive', {
      sessionId: call.sessionId,
      subSessions: true,
    })
  }
  return { ok: true, data: null }
}

/** Permanently deletes a remote Bot work session, falling back to archiving on older hosts. */
export async function deleteRemoteBotSession(params: {
  call: BotDeleteRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  try {
    await callHost(call.hostId, 'sessions.deleteBotWork', {
      sessionId: call.sessionId,
    })
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) throw error
    return archiveRemoteBotSession({
      call: { kind: 'archive_session', hostId: call.hostId, sessionId: call.sessionId },
      callHost,
    })
  }
  return { ok: true, data: null }
}

/** Hands a deleted Bot's work session on another computer to the user there, as their own. */
export async function detachRemoteBotSession(params: {
  call: BotDetachRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  await callHost(call.hostId, 'bots.detachSession', { sessionId: call.sessionId })
  return { ok: true, data: null }
}

/** Reads pending permission/question/plan entries of a remote Bot work session. */
export async function readRemoteBotWorkRequests(params: {
  call: BotReadWorkRequestsRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const res = (await callHost(call.hostId, 'sessions.requests', {
    sessionId: call.sessionId,
  })) as { entries?: unknown[] }
  return { ok: true, data: Array.isArray(res?.entries) ? res.entries : [] }
}

/** Answers a pending permission request on a remote Bot work session. */
export async function respondRemoteBotPermission(params: {
  call: BotRespondPermissionRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const payload = {
    sessionId: call.sessionId,
    requestId: call.requestId,
    ...call.answer,
  }
  try {
    const res = await callHost(call.hostId, 'sessions.toolRespondPermission', payload)
    return { ok: true, data: res }
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) throw error
    await callHost(call.hostId, 'permissions.respond', payload)
    return { ok: true, data: null }
  }
}

/** Stops a remote Bot work session if active and creates a separate user-owned copy there. */
export async function copyRemoteBotWorkSession(params: {
  call: BotCopyWorkRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const raw = await callHost(call.hostId, 'sessions.copyBotWork', {
    sessionId: call.sessionId,
  })
  const session =
    raw && typeof raw === 'object' && 'session' in raw ? (raw as { session: unknown }).session : raw
  return { ok: true, data: session }
}

/**
 * Stops a Bot work session on another computer together with every sub-session and subagent it
 * started there, as a local stop does; an older host without the tool stop only cancels the turn.
 */
export async function stopRemoteBotSession(params: {
  call: BotStopRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  try {
    await callHost(call.hostId, 'sessions.toolStop', { sessionId: call.sessionId, cascade: true })
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) throw error
    await callHost(call.hostId, 'sessions.cancelContinue', { sessionId: call.sessionId }).catch(
      () => {},
    )
    await callHost(call.hostId, 'sessions.cancel', { sessionId: call.sessionId })
  }
  return { ok: true, data: null }
}

function summaryContinuesAt(summary: SessionSummary): number | null {
  if (summary.lastTurn?.reason !== 'limit') return null
  const at = summary.lastTurn.continuesAt
  return typeof at === 'number' && Number.isFinite(at) ? at : null
}

function remoteSessionState(summary: SessionSummary): BotWorkSessionState {
  const continuesAt = summaryContinuesAt(summary)
  const visibility = summary.bot?.role === 'work' ? summary.bot.visibility : undefined
  return {
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    ...(continuesAt !== null ? { lastTurnContinuesAt: continuesAt } : {}),
    workPending: summary.workPending === true,
    ...workerOfSummary(summary),
    ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
    ...(summary.botOutsideTurns ? { outsideTurns: true as const } : {}),
    ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
    ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
    ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
    ...(visibility ? { visibility } : {}),
  }
}

const MAX_ARCHIVED_REQUEST_SCAN_PAGES = 100

function pickBestBotRequestSession(
  summaries: readonly (SessionSummary | null | undefined)[],
  call: BotFindRequestSessionRemoteCall,
  excluded: ReadonlySet<string> | null,
): SessionSummary | undefined {
  let best: SessionSummary | undefined
  for (const summary of summaries) {
    if (!summary || typeof summary.id !== 'string' || summary.id.length === 0) continue
    if (excluded?.has(summary.id)) continue
    if (
      summary.bot?.role !== 'work' ||
      summary.bot.requestId !== call.requestId ||
      summary.bot.botId !== call.botId
    ) {
      continue
    }
    if (
      !best ||
      (summary.createdAt ?? 0) > (best.createdAt ?? 0) ||
      ((summary.createdAt ?? 0) === (best.createdAt ?? 0) &&
        (summary.updatedAt ?? 0) >= (best.updatedAt ?? 0))
    ) {
      best = summary
    }
  }
  return best
}

function toRemoteRequestSessionMatch(best: SessionSummary): BotRemoteRequestSessionMatch {
  const dispatch = remoteDispatchResult(best)
  return {
    sessionId: dispatch.sessionId,
    branch: dispatch.branch,
    ...(dispatch.worktree !== undefined ? { worktree: dispatch.worktree } : {}),
    ...(dispatch.baseBranch !== undefined ? { baseBranch: dispatch.baseBranch } : {}),
    createdAt: typeof best.createdAt === 'number' ? best.createdAt : 0,
    state: remoteSessionState(best),
    ...(best.botDeliveryAt !== undefined ? { deliveryAt: best.botDeliveryAt } : {}),
  }
}

/** Reads a Bot work session's state on another computer, as its summary says it. */
export async function readRemoteBotSessionState(params: {
  call: BotSessionStateRemoteCall
  host?: HostStatus
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, host, callHost } = params
  if (remoteHostSupportsArchivedSessionsLazy(host)) {
    try {
      const res = (await callHost(call.hostId, 'sessions.summary', {
        sessionId: call.sessionId,
      })) as SessionSummaryResult | null
      if (!res || typeof res !== 'object' || !('summary' in res)) {
        return {
          ok: false,
          code: 'failed',
          message: 'Invalid sessions.summary response from remote host.',
        }
      }
      if (!res.summary) return { ok: false, code: 'not_found', message: 'Session not found.' }
      return { ok: true, data: remoteSessionState(res.summary) }
    } catch (error) {
      if (!isUnknownRemoteMethod(error)) throw error
    }
  }
  const list = (await callHost(call.hostId, 'sessions.list', {})) as SessionSummary[]
  if (!Array.isArray(list)) {
    return {
      ok: false,
      code: 'failed',
      message: 'Invalid sessions.list response from remote host.',
    }
  }
  const summary = list.find((s) => s.id === call.sessionId)
  if (!summary) return { ok: false, code: 'not_found', message: 'Session not found.' }
  return { ok: true, data: remoteSessionState(summary) }
}

/**
 * Finds an existing remote Bot work session created for `(botId, requestId)`.
 * On hosts advertising `ARCHIVED_SESSIONS_LAZY_FEATURE`, queries active sessions first and only
 * paginates archived sessions when this Bot has archived work, avoiding oversized full-list frames.
 */
export async function findRemoteBotRequestSession(params: {
  call: BotFindRequestSessionRemoteCall
  host?: HostStatus
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, host, callHost } = params
  const excluded =
    Array.isArray(call.excludeSessionIds) && call.excludeSessionIds.length > 0
      ? new Set(call.excludeSessionIds)
      : null

  if (remoteHostSupportsArchivedSessionsLazy(host)) {
    const activeList = (await callHost(call.hostId, 'sessions.list', {
      excludeArchived: true,
    })) as SessionSummary[]
    if (!Array.isArray(activeList)) {
      return {
        ok: false,
        code: 'failed',
        message: 'Invalid sessions.list response from remote host.',
      }
    }
    const activeMatch = pickBestBotRequestSession(activeList, call, excluded)
    if (activeMatch) {
      return { ok: true, data: toRemoteRequestSessionMatch(activeMatch) }
    }

    // Skip archived pagination when archivedStats proves this Bot has no archived work sessions.
    try {
      const stats = (await callHost(
        call.hostId,
        'sessions.archivedStats',
        undefined,
      )) as ArchivedSessionsStats | null
      if (
        stats &&
        typeof stats === 'object' &&
        typeof stats.total === 'number' &&
        stats.byBot &&
        typeof stats.byBot === 'object' &&
        !Array.isArray(stats.byBot)
      ) {
        const botEntry = (stats.byBot as Record<string, { workSessions?: unknown } | undefined>)[
          call.botId
        ]
        if (
          botEntry === undefined ||
          (typeof botEntry.workSessions === 'number' &&
            Number.isFinite(botEntry.workSessions) &&
            botEntry.workSessions <= 0)
        ) {
          return { ok: true, data: null }
        }
      }
    } catch (error) {
      if (!isUnknownRemoteMethod(error)) throw error
    }

    let cursor: string | undefined
    const seenCursors = new Set<string>()
    for (let pageIdx = 0; pageIdx < MAX_ARCHIVED_REQUEST_SCAN_PAGES; pageIdx += 1) {
      const page = (await callHost(call.hostId, 'sessions.listArchived', {
        includeDescendants: true,
        limit: MAX_ARCHIVED_LIST_LIMIT,
        ...(cursor ? { cursor } : {}),
      })) as ArchivedSessionsPage | null
      if (!page || typeof page !== 'object' || !Array.isArray(page.items)) {
        return {
          ok: false,
          code: 'failed',
          message: 'Invalid sessions.listArchived response from remote host.',
        }
      }
      const match = pickBestBotRequestSession(
        page.items.map((item) => item?.summary),
        call,
        excluded,
      )
      if (match) {
        return { ok: true, data: toRemoteRequestSessionMatch(match) }
      }
      if (page.nextCursor === null || page.nextCursor === undefined) {
        return { ok: true, data: null }
      }
      if (
        typeof page.nextCursor !== 'string' ||
        page.nextCursor.length === 0 ||
        seenCursors.has(page.nextCursor)
      ) {
        return {
          ok: false,
          code: 'failed',
          message: 'Invalid sessions.listArchived cursor from remote host.',
        }
      }
      seenCursors.add(page.nextCursor)
      cursor = page.nextCursor
    }
    return {
      ok: false,
      code: 'failed',
      message: 'Archived session scan exceeded page limit while probing remote Bot request.',
    }
  }

  const list = (await callHost(call.hostId, 'sessions.list', {})) as SessionSummary[]
  if (!Array.isArray(list)) {
    return {
      ok: false,
      code: 'failed',
      message: 'Invalid sessions.list response from remote host.',
    }
  }
  const best = pickBestBotRequestSession(list, call, excluded)
  if (!best) return { ok: true, data: null }
  return { ok: true, data: toRemoteRequestSessionMatch(best) }
}

/** 将 Bot 迁移包发送到目标远端主机的 `bots.moveIn`，旧版主机在发送前即拒绝。 */
export async function moveRemoteBot(params: {
  call: BotMoveRemoteCall
  hosts?: readonly HostStatus[]
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, hosts, callHost } = params
  if (hosts && !supportsVerifiedBotMove(hosts, call.hostId)) {
    return {
      ok: false,
      code: 'outdated',
      message: moveNeedsUpdate(hosts, call.hostId),
      unsent: true,
    }
  }
  const data = await callHost(call.hostId, 'bots.moveIn', call.bundle)
  return { ok: true, data: data ?? null }
}

const opensTurn = (entry: ThreadEntry): boolean => entry.kind === 'user' && !entry.steered

/** 读取远端 Bot 工作会话快照中最近一轮的最后一条非空 Agent 回复文本。 */
export async function readRemoteBotSessionReply(params: {
  call: BotReadSessionReplyRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const snap = (await callHost(call.hostId, 'sessions.snapshot', {
    sessionId: call.sessionId,
  })) as SessionSnapshot
  const entries = snap.entries ?? []
  if (endedEmpty(entries)) return { ok: true, data: EMPTY_TURN }
  // Only of the latest turn that ended, since an earlier one's reply was sent back before.
  const end = entries.findLastIndex((entry) => entry.kind === 'turn_end')
  const next = end < 0 ? -1 : entries.findIndex((entry, at) => at > end && opensTurn(entry))
  const turn = next < 0 ? entries : entries.slice(0, next)
  const reply = turn
    .slice(Math.max(0, turn.findLastIndex(opensTurn)))
    .findLast((entry) => entry.kind === 'agent' && entry.markdown.trim().length > 0)
  return { ok: true, data: reply?.kind === 'agent' ? reply.markdown : null }
}

/** 将远端主机推送的 `session.summary` 统一转换为 Bot 桥的 `session_update` 事件。 */
export function botRemoteSessionUpdateEvent(
  hostId: string,
  summary: SessionSummary,
): Extract<BotRemoteEvent, { kind: 'session_update' }> {
  const wt = summary.worktree
  const worktree =
    wt !== undefined ? wt.path !== '' && wt.state !== 'gone' && wt.state !== 'removed' : undefined
  const baseBranch = wt ? normalizeWorktreeBaseBranch(wt.base) : undefined
  const continuesAt = summaryContinuesAt(summary)
  const visibility = summary.bot?.role === 'work' ? summary.bot.visibility : undefined
  return {
    kind: 'session_update',
    hostId,
    sessionId: summary.id,
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
    title: summary.title,
    branch: summary.branch,
    archivedAt: summary.archivedAt,
    workPending: summary.workPending === true,
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    ...(continuesAt !== null ? { lastTurnContinuesAt: continuesAt } : {}),
    ...workerOfSummary(summary),
    ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
    ...(summary.botDeliveryAt !== undefined ? { deliveryAt: summary.botDeliveryAt } : {}),
    ...(summary.botResumedAt !== undefined ? { resumedAt: summary.botResumedAt } : {}),
    ...(summary.botSeen ? { seen: true as const } : {}),
    ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
    ...(summary.bot?.role === 'work' && summary.bot.requestId
      ? { botId: summary.bot.botId, botRequestId: summary.bot.requestId }
      : {}),
    ...(visibility ? { visibility } : {}),
    ...(typeof summary.createdAt === 'number' ? { createdAt: summary.createdAt } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(baseBranch !== undefined && baseBranch !== null ? { baseBranch } : {}),
  }
}

/** Lists Bots hosted on paired online hosts without waking sleeping on-demand hosts unless targeted. */
export async function listRemoteHostBots(params: {
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  hostId?: string
  perHostTimeoutMs?: number
  ensureHostOnline?: (hostId: string) => Promise<boolean>
}): Promise<RemoteHostBots[]> {
  const {
    hosts,
    openHostIds,
    callHost,
    hostId,
    perHostTimeoutMs = REMOTE_HOST_DISCOVERY_TIMEOUT_MS,
    ensureHostOnline,
  } = params
  const known = hosts.filter((h) => !h.removed && (hostId === undefined || h.id === hostId))
  return Promise.all(
    known.map(async (h): Promise<RemoteHostBots> => {
      let online = openHostIds.has(h.id)
      if (
        !online &&
        hostId !== undefined &&
        ensureHostOnline &&
        (isHostOnDemandStandby(h) || h.connection.state === 'connecting')
      ) {
        online = await ensureHostOnline(h.id)
      }
      if (!online) {
        return {
          hostId: h.id,
          hostName: hostDisplayName(h),
          platform: h.platform,
          online: false,
          bots: [],
        }
      }
      const [listRes] = await settleWithinTimeout(
        [() => callHost(h.id, 'bots.list', undefined) as Promise<BotList>] as const,
        perHostTimeoutMs,
      )
      if (listRes.status !== 'fulfilled' || !listRes.value || !Array.isArray(listRes.value.bots)) {
        return {
          hostId: h.id,
          hostName: hostDisplayName(h),
          platform: h.platform,
          online: false,
          bots: [],
        }
      }
      return {
        hostId: h.id,
        hostName: hostDisplayName(h),
        platform: h.platform,
        online: true,
        bots: listRes.value.bots.filter((b) => !b.relocatedTo),
      }
    }),
  )
}

function remoteHandoffNeedsUpdate(hosts: readonly HostStatus[], hostId: string): string {
  const target = hosts.find((item) => item.id === hostId)
  const hostLabel = target ? hostDisplayName(target) : hostId
  return `Remote computer "${hostLabel}" is running an older version of Kettu that does not support cross-host Bot handoffs. Upgrade Kettu on "${hostLabel}" and try again.`
}

/** 穷尽检查兜底：保证编译期已覆盖全部 BotRemoteCall 分支，运行期遇未知形态安全返回失败。 */
function unknownBotRemoteCall(call: never): BotRemoteAnswer {
  void call
  return { ok: false, code: 'failed', message: 'Unknown remote Bot call' }
}

/**
 * 统一分发全部 `BotRemoteCall`（桌面端主进程与 Headless Daemon 共用）。
 * 通过 `switch (call.kind)` 与 `never` 穷尽检查，确保未来新增任何 `BotRemoteCall` 变体都在编译期强制补齐。
 */
export async function handleBotRemoteCall(params: {
  call: BotRemoteCall
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  getAccountContext(): Promise<BotAccountContextData>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  /** Optional per-host discovery timeout override (ms) forwarded to `listRemoteBotTargets`. */
  perHostTimeoutMs?: number
  /** Transparently wakes a standby `on_demand` host and waits until its session port is open. */
  ensureHostOnline?: (hostId: string) => Promise<boolean>
}): Promise<BotRemoteAnswer> {
  const {
    call,
    hosts,
    openHostIds,
    getAccountContext,
    callHost,
    perHostTimeoutMs,
    ensureHostOnline,
  } = params
  try {
    if (call.kind === 'account_context') {
      return { ok: true, data: await getAccountContext() }
    }
    if (call.kind === 'list_targets') {
      const targets = await listRemoteBotTargets({ hosts, openHostIds, callHost, perHostTimeoutMs })
      return { ok: true, data: targets }
    }
    if (call.kind === 'list_remote_bots') {
      const listed = await listRemoteHostBots({
        hosts,
        openHostIds,
        callHost,
        hostId: call.hostId,
        perHostTimeoutMs,
        ensureHostOnline,
      })
      return { ok: true, data: listed }
    }
    if (!openHostIds.has(call.hostId)) {
      const known = hosts.find((host) => host.id === call.hostId)
      const mayWake =
        call.kind !== 'session_state' &&
        call.kind !== 'find_request_session' &&
        call.kind !== 'read_remote_handoff'
      let woke = false
      if (
        mayWake &&
        known &&
        ensureHostOnline &&
        (isHostOnDemandStandby(known) || known.connection.state === 'connecting')
      ) {
        woke = await ensureHostOnline(call.hostId)
      }
      if (!woke) {
        return {
          ok: false,
          code: 'offline',
          message: `Host ${call.hostId} is offline.`,
          ...(call.kind === 'send_session' ||
          call.kind === 'dispatch_session' ||
          call.kind === 'agent_handoff_follow_up'
            ? { unsent: true as const }
            : {}),
        }
      }
    }
    switch (call.kind) {
      case 'dispatch_session': {
        const targetHost = hosts.find((host) => host.id === call.hostId)
        return await dispatchRemoteBotSession({ call, host: targetHost, callHost })
      }
      case 'check_folder': {
        const targetHost = hosts.find((host) => host.id === call.hostId)
        return await checkRemoteBotFolder({ call, host: targetHost, callHost })
      }
      case 'send_session':
        return await sendRemoteBotSession({ call, hosts, callHost })
      case 'stop_session':
        return await stopRemoteBotSession({ call, callHost })
      case 'move_bot':
        return await moveRemoteBot({ call, hosts, callHost })
      case 'session_state': {
        const targetHost = hosts.find((host) => host.id === call.hostId)
        return await readRemoteBotSessionState({ call, host: targetHost, callHost })
      }
      case 'find_request_session': {
        const targetHost = hosts.find((host) => host.id === call.hostId)
        return await findRemoteBotRequestSession({ call, host: targetHost, callHost })
      }
      case 'read_work_requests':
        return await readRemoteBotWorkRequests({ call, callHost })
      case 'respond_permission':
        return await respondRemoteBotPermission({ call, callHost })
      case 'work_delivery':
        return await remoteBotWorkDelivery({ call, callHost })
      case 'copy_work_session':
        return await copyRemoteBotWorkSession({ call, callHost })
      case 'archive_session':
        return await archiveRemoteBotSession({ call, callHost })
      case 'delete_session':
        return await deleteRemoteBotSession({ call, callHost })
      case 'detach_session':
        return await detachRemoteBotSession({ call, callHost })
      case 'read_session_reply':
        return await readRemoteBotSessionReply({ call, callHost })
      case 'agent_handoff':
        try {
          return { ok: true, data: await callHost(call.hostId, 'bots.agentHandoff', call.payload) }
        } catch (error) {
          if (isUnknownRemoteMethod(error)) {
            return {
              ok: false,
              code: 'outdated',
              message: remoteHandoffNeedsUpdate(hosts, call.hostId),
            }
          }
          throw error
        }
      case 'read_remote_handoff':
        try {
          return {
            ok: true,
            data: await callHost(call.hostId, 'bots.agentHandoffResult', {
              handoffId: call.handoffId,
            }),
          }
        } catch (error) {
          if (isUnknownRemoteMethod(error)) {
            return {
              ok: false,
              code: 'outdated',
              message: remoteHandoffNeedsUpdate(hosts, call.hostId),
            }
          }
          throw error
        }
      case 'agent_handoff_follow_up':
        try {
          return {
            ok: true,
            data: await callHost(call.hostId, 'bots.agentHandoffFollowUp', call.payload),
          }
        } catch (error) {
          if (
            Array.isArray(call.payload.text) &&
            isPortError(error) &&
            error.code === 'invalid_params'
          ) {
            return {
              ok: false,
              code: 'outdated',
              message: `${ATTACHMENT_UPDATE_HINT} ${error.message}`,
            }
          }
          if (isUnknownRemoteMethod(error)) {
            return {
              ok: false,
              code: 'outdated',
              message: remoteHandoffNeedsUpdate(hosts, call.hostId),
            }
          }
          throw error
        }
      default: {
        const _exhaustive: never = call
        return unknownBotRemoteCall(_exhaustive)
      }
    }
  } catch (error) {
    return botRemoteErrorAnswer(error)
  }
}
