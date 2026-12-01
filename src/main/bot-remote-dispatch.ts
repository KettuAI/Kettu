// Cross-host Bot work dispatch and target discovery helpers for Electron main: propagates Bot
// permission scope and ownership metadata to remote `sessions.create`, fails closed when an older
// remote host does not advertise `SESSION_SCOPE_FEATURE`, and builds remote `BotHostTarget`
// snapshots with the same `load.workingSessions` semantics as the local Home Host.

import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import {
  countHostWorkingSessions,
  isRestrictedBotScope,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
} from '@shared/bots'
import { isPortError } from '@shared/port-rpc'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'

export type BotDispatchRemoteCall = Extract<BotRemoteCall, { kind: 'dispatch_session' }>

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
  const hostLabel = host?.name ?? call.hostId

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
  if (call.bot.sourceKind === 'main' && call.mode) options.mode = call.mode
  if (call.serviceTier) options.service_tier = call.serviceTier

  try {
    const created = (await callHost(call.hostId, 'sessions.create', {
      agentId: call.agentId,
      projectPath: call.projectPath,
      prompt: [{ type: 'text', text: call.prompt }],
      title: call.title,
      scope: call.scope,
      ...(ownerTier ? { permissionMode: ownerTier } : {}),
      bot: call.bot,
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(call.worktree ? { worktree: { base: 'HEAD' } } : {}),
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
