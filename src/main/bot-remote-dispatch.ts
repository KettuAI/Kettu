// Cross-host Bot work dispatch helper for Electron main: propagates Bot permission scope and
// ownership metadata to remote `sessions.create` and fails closed when an older remote host does
// not advertise `SESSION_SCOPE_FEATURE` enforcement.

import type { SessionSummary } from '@shared/agent-host'
import { isRestrictedBotScope, type BotRemoteAnswer, type BotRemoteCall } from '@shared/bots'
import { isPortError } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'

export type BotDispatchRemoteCall = Extract<BotRemoteCall, { kind: 'dispatch_session' }>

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

  if (isRestrictedBotScope(call.scope) && !remoteHostSupportsSessionScope(host)) {
    return {
      ok: false,
      code: 'failed',
      message: `Remote computer "${hostLabel}" is running an older version of Kettu that does not enforce Bot permission scopes. Upgrade Kettu on "${hostLabel}" before dispatching work there.`,
    }
  }

  try {
    const created = (await callHost(call.hostId, 'sessions.create', {
      agentId: call.agentId,
      projectPath: call.projectPath,
      prompt: [{ type: 'text', text: call.prompt }],
      title: call.title,
      scope: call.scope,
      bot: call.bot,
      ...(call.model ? { options: { model: call.model } } : {}),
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
