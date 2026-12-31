// The tools' errors, and the host's errors as theirs.

import type { RunningWork } from '@shared/agent-host'
import { mayHaveArrived } from '@shared/pending-send'
import { formatPortErrorMessage, isPortError } from '@shared/port-rpc'
import { HostError } from '../errors'
import type { ToolSession, StartLimitInfo } from './types'
import { titleOf, count } from './text'
import { toolStatus } from './status'

export type SessionToolErrorCode =
  'not_found' | 'not_allowed' | 'busy' | 'limit' | 'invalid' | 'unavailable' | 'failed'

/** A refusal, returned as a tool error whose text says what to do next. */
export class SessionToolError extends Error {
  constructor(
    readonly code: SessionToolErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly unsent?: boolean,
  ) {
    super(message)
    this.name = 'SessionToolError'
  }
}

export function invalid(message: string): SessionToolError {
  return new SessionToolError('invalid', message)
}

/** After dispatch, a lost acknowledgement leaves the peer free to consume the uploads. */
export function deliveryUncertain(error: unknown): boolean {
  if (typeof error !== 'object' || !error || !('code' in error)) return true
  if ('unsent' in error && error.unsent === true) return false
  return mayHaveArrived(error) || error.code === 'offline' || error.code === 'unsure'
}

/** A disconnected peer cannot clean up even when the dispatch definitely never left. */
export function skipRemoteCleanup(error: unknown): boolean {
  // The peer answered and rejected the request before handing it to the agent.
  if (error instanceof SessionToolError && error.details?.remote_code === 'agent_unavailable')
    return false
  return (
    deliveryUncertain(error) ||
    mayHaveArrived(error) ||
    (typeof error === 'object' && error !== null && 'code' in error && error.code === 'offline')
  )
}

export function notFound(sessionId: string): SessionToolError {
  return new SessionToolError(
    'not_found',
    `No session ${sessionId} found. list_sessions shows the ones you can use.`,
  )
}

export function ambiguousAcpSession(
  acpSessionId: string,
  matches: readonly ToolSession[],
): SessionToolError {
  const sorted = [...matches].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  )
  const items = sorted.map((item) => `- ${item.id} "${titleOf(item)}" (agent: ${item.agentId})`)
  return new SessionToolError(
    'invalid',
    `Multiple sessions share agent session ID ${acpSessionId}. Pass the exact Kettu session id instead:\n${items.join('\n')}`,
  )
}

export function notAllowed(
  message = 'You cannot perform this action on that session.',
): SessionToolError {
  return new SessionToolError('not_allowed', message)
}

export function busy(session: ToolSession): SessionToolError {
  return new SessionToolError(
    'busy',
    `"${titleOf(session)}" is ${toolStatus(session.status)}. ` +
      'Stop it with stop_session or wait for its turn to end.',
  )
}

/** The caller's own work stops archiving it; its running turn and what that waits on do not. */
export function stillRunningHere(running: string[]): SessionToolError {
  return new SessionToolError(
    'busy',
    `Not archived: this session still runs ${listed(running)}. ` +
      'Stop that work or wait for it to end, then archive again.',
  )
}

export function stillRunning(session: ToolSession, running: string[]): SessionToolError {
  return new SessionToolError(
    'busy',
    `"${titleOf(session)}" still runs ${listed(running)}. ` +
      'Stop it with stop_session (cascade: true) or wait for it to end, then archive it.',
  )
}

export function workNames(
  work: readonly RunningWork[],
  targetId: string,
  ownTurn: boolean,
): string[] {
  const out: string[] = []
  for (const item of work) {
    const own = item.sessionId === targetId
    const where = own ? '' : ` in "${item.title ?? 'Untitled session'}"`
    if (item.turn && !(own && ownTurn)) out.push(own ? 'its turn' : `a turn${where}`)
    if (item.waiting > 0 && !(own && ownTurn)) {
      out.push(`${count(item.waiting, 'request', 'requests')} waiting for the user${where}`)
    }
    for (const name of item.commands) out.push(`background command "${name}"${where}`)
    for (const name of item.tasks) out.push(`background task "${name}"${where}`)
    for (const name of item.subagents) out.push(`subagent "${name}"${where}`)
    if (item.scheduled > 0) {
      out.push(`${count(item.scheduled, 'scheduled job', 'scheduled jobs')}${where}`)
    }
    if (item.unnamed) out.push(`background work${where}`)
  }
  return out
}

/** "a", "a and b", "a, b and c". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

export function limitError(limit: Extract<StartLimitInfo, { kind: 'working' }>): SessionToolError {
  return new SessionToolError(
    'limit',
    `You have ${limit.limit} sessions working, the most at once. ` +
      'You can start another when one of them ends.',
  )
}

export function mapHostError(
  error: unknown,
  context?: {
    worktreeGone?: boolean
    sessionError?: string | null
    host?: { hostId: string | null; name: string }
  },
): never {
  if (error instanceof SessionToolError) throw error
  if (error instanceof HostError || isPortError(error)) {
    const data =
      error.data !== null && typeof error.data === 'object' && !Array.isArray(error.data)
        ? (error.data as Record<string, unknown>)
        : null
    const worktreeGone = data?.worktreeGone === true || context?.worktreeGone === true
    const dataError =
      typeof data?.error === 'string' && data.error.trim() !== '' ? data.error.trim() : null
    const dataReason =
      typeof data?.reason === 'string' && data.reason.trim() !== '' ? data.reason.trim() : null
    const fallbackError =
      context?.sessionError && context.sessionError.trim() !== ''
        ? context.sessionError.trim()
        : null
    const hostId =
      (context?.host?.hostId && context.host.hostId.trim() !== '' ? context.host.hostId : null) ??
      (typeof data?.hostId === 'string' && data.hostId.trim() !== '' ? data.hostId : null)
    const hostName =
      (context?.host?.name && context.host.name.trim() !== '' ? context.host.name : null) ??
      (typeof data?.hostName === 'string' && data.hostName.trim() !== '' ? data.hostName : null)
    const remoteCode =
      typeof data?.remoteCode === 'string' && data.remoteCode.trim() !== ''
        ? data.remoteCode
        : hostId !== null
          ? error.code
          : null
    const rawMessage = formatPortErrorMessage(error)
    const baseMessage =
      rawMessage.trim() === '' || rawMessage === '[object Object]'
        ? (dataError ??
          dataReason ??
          fallbackError ??
          (remoteCode ? `Remote request failed (${remoteCode}).` : 'Host request failed.'))
        : rawMessage
    const extraError = dataError ?? dataReason ?? fallbackError
    const combinedMessage =
      extraError && !baseMessage.includes(extraError)
        ? `${baseMessage}: ${extraError}`
        : baseMessage
    const mentionsHost =
      (hostName !== null && combinedMessage.toLowerCase().includes(hostName.toLowerCase())) ||
      (hostId !== null && combinedMessage.toLowerCase().includes(hostId.toLowerCase()))
    const hostLabel =
      hostName && hostId && hostName !== hostId
        ? `"${hostName}" (${hostId})`
        : hostName || hostId
          ? `"${hostName ?? hostId}"`
          : null
    const message =
      hostLabel !== null && !mentionsHost
        ? `Remote host ${hostLabel}: ${combinedMessage}`
        : combinedMessage
    const reason = extraError ?? (hostId !== null ? baseMessage : null)
    const details: Record<string, unknown> = {
      ...(reason ? { reason } : {}),
      ...(hostId ? { host_id: hostId } : {}),
      ...(hostName ? { host_name: hostName } : {}),
      ...(remoteCode ? { remote_code: remoteCode } : {}),
      ...(worktreeGone ? { worktree_gone: true } : {}),
    }
    const extra = Object.keys(details).length > 0 ? details : undefined
    const mapped = (code: SessionToolErrorCode) =>
      new SessionToolError(code, message, extra, data?.unsent === true)
    if (error.code === 'not_found') throw mapped('not_found')
    if (error.code === 'invalid_params' || error.code === 'git_error') {
      throw mapped('invalid')
    }
    if (error.code === 'conflict' || error.code === 'busy') {
      throw mapped('busy')
    }
    if (
      error.code === 'restricted' ||
      error.code === 'forbidden' ||
      error.code === 'terminal_not_allowed'
    ) {
      throw mapped('not_allowed')
    }
    if (
      error.code === 'unavailable' ||
      error.code === 'host_offline' ||
      error.code === 'host_restarted' ||
      error.code === 'agent_unavailable' ||
      error.code === 'timeout'
    ) {
      throw mapped('unavailable')
    }
    throw mapped('failed')
  }
  throw error
}

const NON_STORM_HOST_CODES: ReadonlySet<string> = new Set([
  'invalid_params',
  'not_found',
  'restricted',
  'forbidden',
  'terminal_not_allowed',
  'git_error',
  'busy',
  'conflict',
])

const NON_STORM_TOOL_CODES: ReadonlySet<SessionToolErrorCode> = new Set([
  'invalid',
  'not_found',
  'not_allowed',
  'busy',
  'limit',
])

export function isStartupStormFailure(error: unknown): boolean {
  if (error instanceof SessionToolError) return !NON_STORM_TOOL_CODES.has(error.code)
  if (error instanceof HostError) return !NON_STORM_HOST_CODES.has(error.code)
  if (isPortError(error)) return !NON_STORM_HOST_CODES.has(error.code)
  return true
}

export function summarizeStartFailure(error: unknown): string {
  const raw = formatPortErrorMessage(error).trim()
  if (!raw || raw === '[object Object]') return ''
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw
}
