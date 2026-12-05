// Cross-host Bot work dispatch and target discovery helpers for Electron main: propagates Bot
// permission scope and ownership metadata to remote `sessions.create`, fails closed when an older
// remote host does not advertise `SESSION_SCOPE_FEATURE`, and builds remote `BotHostTarget`
// snapshots with the same `load.workingSessions` semantics as the local Home Host.

import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import {
  botProjectBasename,
  checkBotExtraFolderSafety,
  countHostWorkingSessions,
  isHomeRelativeBotFolderPath,
  isRestrictedBotScope,
  lastTurnError,
  type BotCheckFolderResult,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotWorkSessionState,
} from '@shared/bots'
import { botWorktreeForLevel, grantLevelOfScope } from '@shared/bot-grants'
import type { Platform } from '@shared/platform'
import { isPortError } from '@shared/port-rpc'
import type { PathCompletion } from '@shared/remote/host-admin'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'

export type BotDispatchRemoteCall = Extract<BotRemoteCall, { kind: 'dispatch_session' }>
export type BotCheckFolderRemoteCall = Extract<BotRemoteCall, { kind: 'check_folder' }>

/**
 * Builds live `BotHostTarget` snapshots for paired remote hosts. `load.workingSessions` uses
 * `countHostWorkingSessions` so local and remote hosts report the same active session count
 * (listed non-routine/non-task sessions in starting, running, or awaiting_permission status).
 */
export async function listRemoteBotTargets(params: {
  hosts: readonly HostStatus[]
  openHostIds: ReadonlySet<string>
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotHostTarget[]> {
  const { hosts, openHostIds, callHost } = params
  const known = hosts.filter((h) => !h.removed)
  return Promise.all(
    known.map(async (h): Promise<BotHostTarget> => {
      const online = openHostIds.has(h.id)
      if (!online) {
        return {
          hostId: h.id,
          name: hostDisplayName(h),
          platform: h.platform,
          online: false,
          self: false,
          projects: [],
          agents: [],
          load: null,
        }
      }
      const [projRes, agentRes, sessRes] = await Promise.allSettled([
        callHost(h.id, 'projects.list', undefined) as Promise<Project[]>,
        callHost(h.id, 'agents.list', undefined) as Promise<AgentStatus[]>,
        callHost(h.id, 'sessions.list', {}) as Promise<SessionSummary[]>,
      ])
      const projects =
        projRes.status === 'fulfilled' && Array.isArray(projRes.value)
          ? projRes.value.filter((p) => !p.missing).map((p) => ({ path: p.path, name: p.name }))
          : []
      const agents =
        agentRes.status === 'fulfilled' && Array.isArray(agentRes.value)
          ? agentRes.value
              .filter((a) => !a.disabled && !a.uninstalled)
              .map((a) => ({
                id: a.id,
                name: a.name,
                ready: a.state === 'ready' || a.state === 'available',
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

  const ownerTier = call.bot.sourceKind === 'main' ? (call.permissionMode ?? null) : null
  const needsScopeGuard = ownerTier === null && isRestrictedBotScope(call.scope)
  if (needsScopeGuard && !remoteHostSupportsSessionScope(host)) {
    return {
      ok: false,
      code: 'failed',
      message: `Remote computer "${hostLabel}" is running an older version of Kettu that does not enforce Bot permission scopes. Upgrade Kettu on "${hostLabel}" before dispatching work there.`,
    }
  }

  const options: Record<string, string | boolean> = {}
  if (call.model) options.model = call.model
  if (call.effort) options.thought_level = call.effort
  if (call.bot.sourceKind === 'main' && call.mode) options.mode = call.mode
  if (call.serviceTier) options.service_tier = call.serviceTier
  const effectiveLevel = ownerTier !== null ? 'full' : grantLevelOfScope(call.scope.level)
  const useWorktree = botWorktreeForLevel(effectiveLevel, { extraFolder: call.extraFolder })

  try {
    const created = (await callHost(call.hostId, 'sessions.create', {
      agentId: call.agentId,
      projectPath: call.projectPath,
      prompt: [{ type: 'text', text: call.prompt }],
      title: call.title,
      scope: call.scope,
      ...(ownerTier ? { permissionMode: ownerTier } : {}),
      bot: call.bot,
      // Hosts before it ignore it, and their work just has no delivery card.
      ...(useWorktree && call.context ? { botContext: call.context } : {}),
      ...(call.extraFolder ? { registerProject: false } : {}),
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(useWorktree ? { worktree: { base: 'HEAD' } } : {}),
    })) as SessionSummary
    return { ok: true, data: { sessionId: created.id, branch: created.branch } }
  } catch (error) {
    if (isPortError(error) && error.code === 'invalid_params' && isRestrictedBotScope(call.scope)) {
      return {
        ok: false,
        code: 'failed',
        message: `Remote computer "${hostLabel}" rejected Bot scope parameters (${error.message}). Upgrade Kettu on "${hostLabel}" to enforce Bot permissions.`,
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    const offline = /offline|closed|disconnect|unavailable|not open/i.test(message)
    return { ok: false, code: offline ? 'offline' : 'failed', message }
  }
}

function isUnknownRemoteMethod(error: unknown): boolean {
  if (isPortError(error)) {
    return error.code === 'unknown_method' || /unknown method/i.test(error.message)
  }
  const message = error instanceof Error ? error.message : String(error)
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
      const message = error instanceof Error ? error.message : String(error)
      const offline = /offline|closed|disconnect|unavailable|not open/i.test(message)
      return { ok: false, code: offline ? 'offline' : 'failed', message }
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
    const message = error instanceof Error ? error.message : String(error)
    const offline = /offline|closed|disconnect|unavailable|not open/i.test(message)
    return { ok: false, code: offline ? 'offline' : 'failed', message }
  }
}

export type BotStopRemoteCall = Extract<BotRemoteCall, { kind: 'stop_session' }>
export type BotSendRemoteCall = Extract<BotRemoteCall, { kind: 'send_session' }>
export type BotArchiveRemoteCall = Extract<BotRemoteCall, { kind: 'archive_session' }>
export type BotDeleteRemoteCall = Extract<BotRemoteCall, { kind: 'delete_session' }>
export type BotDetachRemoteCall = Extract<BotRemoteCall, { kind: 'detach_session' }>
export type BotSessionStateRemoteCall = Extract<BotRemoteCall, { kind: 'session_state' }>
export type BotReadWorkRequestsRemoteCall = Extract<BotRemoteCall, { kind: 'read_work_requests' }>
export type BotRespondPermissionRemoteCall = Extract<BotRemoteCall, { kind: 'respond_permission' }>
export type BotCopyWorkRemoteCall = Extract<BotRemoteCall, { kind: 'copy_work_session' }>
export type BotWorkDeliveryRemoteCall = Extract<BotRemoteCall, { kind: 'work_delivery' }>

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

/** Sends a follow-up message from a Bot to its remote work session, falling back on older hosts. */
export async function sendRemoteBotSession(params: {
  call: BotSendRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  try {
    await callHost(call.hostId, 'sessions.toolSend', {
      sessionId: call.sessionId,
      text: call.text,
      ...(call.from ? { from: call.from } : {}),
      now: false,
    })
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) throw error
    await callHost(call.hostId, 'sessions.queue', {
      sessionId: call.sessionId,
      content: [{ type: 'text', text: call.text }],
    })
  }
  return { ok: true, data: null }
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
    })
  } catch (error) {
    if (!isUnknownRemoteMethod(error)) throw error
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
    await callHost(call.hostId, 'sessions.cancel', { sessionId: call.sessionId })
  }
  return { ok: true, data: null }
}

/** Reads a Bot work session's state on another computer, as its summary says it. */
export async function readRemoteBotSessionState(params: {
  call: BotSessionStateRemoteCall
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
}): Promise<BotRemoteAnswer> {
  const { call, callHost } = params
  const list = (await callHost(call.hostId, 'sessions.list', {})) as SessionSummary[]
  const summary = Array.isArray(list) ? list.find((s) => s.id === call.sessionId) : undefined
  if (!summary) return { ok: false, code: 'not_found', message: 'Session not found.' }
  const state: BotWorkSessionState = {
    status: summary.status,
    permissionCount: summary.permissionCount,
    error: lastTurnError(summary.lastTurn),
    lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
    lastTurnReason: summary.lastTurn?.reason ?? null,
    workPending: summary.workPending === true,
    ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
    ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
  }
  return { ok: true, data: state }
}
