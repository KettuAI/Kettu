// Shared remote missing-session fallback and stop_session result formatting.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { RemoteStoppedSession } from '@shared/host-dispatch'
import { isExplicitRemoteSessionMissingError } from '../bots/remote-work-reconcile'
import { count, result } from './text'
import type { SessionToolsDeps, ToolSessionStatus, ToolStopResult } from './types'

/**
 * When a remote stop or archive call fails because the online remote host explicitly reports the
 * session does not exist, reconciles any matching Bot work record through the same missing-work
 * probe and returns a structured result instead of leaving the ledger stuck as running.
 */
export async function maybeReconcileMissingRemoteToolTarget(
  deps: SessionToolsDeps,
  error: unknown,
  remoteHost: { hostId: string; name: string },
  sessionId: string,
  callerBotId: string | null,
  archive: boolean,
): Promise<CallToolResult | null> {
  if (!deps.reconcileMissingRemoteWork) return null
  if (!isExplicitRemoteSessionMissingError(error)) return null
  const outcome = await deps.reconcileMissingRemoteWork(remoteHost.hostId, sessionId, {
    callerBotId,
    archive,
  })
  if (outcome.reconciled === 0) return null
  if (archive) {
    return result(
      `Session ${sessionId} on "${remoteHost.name}" no longer exists; marked its Bot work record failed and archived it.`,
      {
        id: sessionId,
        archived: 'now',
        missing_session_reconciled: true,
        request_ids: outcome.requestIds,
      },
    )
  }
  return result(
    `Session ${sessionId} on "${remoteHost.name}" no longer exists; marked its Bot work record failed and freed its slot.`,
    {
      id: sessionId,
      status: 'failed',
      missing_session_reconciled: true,
      request_ids: outcome.requestIds,
    },
  )
}

/** Formats the MCP `stop_session` tool response for local and remote targets. */
export function formatStopToolResult(
  id: string,
  title: string,
  status: ToolSessionStatus,
  cascade: boolean,
  outcome: ToolStopResult,
  hostName?: string,
): CallToolResult {
  const label = hostName ? `"${title}" (id: ${id} on "${hostName}")` : `"${title}" (id: ${id})`
  const remoteStopped = outcome.remoteStopped ?? []
  const remoteFailed = outcome.remoteFailed ?? []
  const summaryParts: string[] = []
  if (outcome.stoppedTurn) summaryParts.push('stopped its active turn')
  if (outcome.clearedQueue > 0) {
    summaryParts.push(`cleared ${count(outcome.clearedQueue, 'queued turn', 'queued turns')}`)
  }
  if (outcome.stoppedSubagents.length > 0) {
    summaryParts.push(
      `stopped ${count(outcome.stoppedSubagents.length, 'nested subagent', 'nested subagents')} ` +
        `(${outcome.stoppedSubagents.map((item) => `"${item.title}" [${item.id}]`).join(', ')})`,
    )
  }
  if (outcome.stoppedSessions.length > 0) {
    summaryParts.push(
      `stopped ${count(outcome.stoppedSessions.length, 'descendant session', 'descendant sessions')} ` +
        `(${outcome.stoppedSessions.map((item) => `"${item.title}" [${item.id}]`).join(', ')})`,
    )
  }
  if (outcome.stoppedTasks.length > 0) {
    summaryParts.push(
      `stopped ${count(outcome.stoppedTasks.length, 'background task', 'background tasks')} ` +
        `(${outcome.stoppedTasks.map((name) => `"${name}"`).join(', ')})`,
    )
  }
  if (remoteStopped.length > 0) {
    summaryParts.push(
      `stopped ${count(remoteStopped.length, 'session', 'sessions')} on other computers ` +
        `(${remoteStopped.map((item) => `"${item.title}" [${item.id} on "${item.hostName}"]`).join(', ')})`,
    )
  }
  const failed =
    remoteFailed.length > 0
      ? ` NOT stopped, and Kettu will not try again: ${remoteFailed
          .map((item) => `"${item.title}" [${item.id} on "${item.hostName}"]: ${item.reason}`)
          .join('; ')}`
      : ''
  const message =
    outcome.alreadyIdle || summaryParts.length === 0
      ? `${label} was already idle (status: ${status}; cascade: ${cascade ? 'on' : 'off'}).`
      : `Stopped ${label} (status: ${status}; cascade: ${cascade ? 'on' : 'off'}): ${summaryParts.join('; ')}.`
  const elsewhere = ({
    id: rid,
    title: rtitle,
    hostId,
    hostName: rhost,
  }: RemoteStoppedSession) => ({
    id: rid,
    title: rtitle,
    host_id: hostId,
    host_name: rhost,
  })
  return result(`${message}${failed}`, {
    id,
    title,
    status,
    cascade,
    stopped_turn: outcome.stoppedTurn,
    cleared_queue: outcome.clearedQueue,
    stopped_subagents: outcome.stoppedSubagents,
    stopped_sessions: [...outcome.stoppedSessions, ...remoteStopped.map(elsewhere)],
    ...(remoteFailed.length > 0
      ? {
          failed_sessions: remoteFailed.map((item) => ({
            ...elsewhere(item),
            reason: item.reason,
          })),
        }
      : {}),
    stopped_tasks: outcome.stoppedTasks,
    already_idle: outcome.alreadyIdle,
  })
}
